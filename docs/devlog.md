# 开发记录

按周记录，补充 commit 历史无法表达的背景与结论。

## 2026-12-17（立项）

### 立项

- 报名赛道：AI Agent 赛道
- 选题：跨手册电气安全裕量审查 Agent（只读分析 + 可选补丁写回 + ERC 复核）
- 仓库：公开仓库，从立项当日起保留连续 commit

### 环境实测结论

客户端路径 `E:/嘉立创eda专业版/lceda-pro/lceda-pro.exe`，版本 `JLCEDA Pro 4.1.128.eafc08c8`，满足官方 v4.1.70+ 要求与 v4.1.118+ 推荐。

实测得到的命令清单：

```
activate / open / stop / doctor
session list | close | abort
mode switch | query
invoke / functions
doc api | external | format
format validate
全局：--search <关键词>、--mcp stdio|http
```

关键发现：

1. **没有独立的 export 命令。** 导出必须通过 `invoke` 调用扩展 API：`SCH_ManufactureData.getNetlistFile` / `getBomFile` / `getSimulationNetlistFile` / `getExportDocumentFile`；网表读写为 `SCH_Netlist.getNetlist` / `setNetlist`。
2. **拓扑数据有现成通道。** `doc api --search netlist` 可查到 `ISCH_SourceNetlistNet`、`ISCH_SourceNetlistNetPin`、`ISCH_SourceNetlistGetNetlistInRegionOptions`，可直接获得「网络 → 连接引脚」结构。
3. **官方自带网表对比。** `SYS_Tool.netlistComparison`，可用于改版后的等价性核验。
4. **`.eprj3` 是解包文本格式。** V3 日志文档，每行由 `{"type","id","ticket"}||{原子数据}|` 组成；增删改均为追加记录，同 `type`+`id` 取 `ticket` 大者，`ticket` 相同取文档头 `client` 小者；删除是把内层数据置空或追加 `DELETE_DOC`。原理图文档坐标单位为 `10 mil`，PCB 文档为 `mil`。
5. **存在离线校验器。** `format validate --file` 无需会话即可校验 `.esch2` / `.epcb2` / `.epan2` 完整记录流的结构、JSON、文档头、必填字段与跨图元引用，并给出文件行号、字段与修复提示；可用 `--fail-on-problem` 作为门禁，`--lenient` 兼容旧版编辑器文件。
6. **CLI 自带 MCP 模式**，见 `--mcp --help`。

### 踩坑清单

| 坑 | 后果 | 对策 |
| --- | --- | --- |
| `invoke` 的 `ok:true` 仅表示代码已执行 | 业务失败被误判为成功 | 在源码内自校验业务结果，不成立即抛出 |
| Windows 命令行长度上限约 32 KB | 超长 `--code` 在进程启动阶段失败，且不返回 JSON | 大脚本一律用 `--code-file` |
| `--timeout` 默认 60 000 ms，超时后代码不中断 | 迟到结果被丢弃，编辑器内仍在执行 | 单次 invoke 只做一件事，长任务拆分 |
| `.eprj3` 与编辑器双向同步 | 保存即落盘、改盘即重载，无安全网 | 用 git 做快照与回滚 |
| PowerShell 无法捕获该程序 stdout | 赋值或重定向得到空 | 用 Git Bash，或管道 / `Start-Process -RedirectStandardOutput` |

### 工具链

GitHub 连接器可读但无写权限（`create_repository` 与 `contents` 写入均返回 403 Resource not accessible by integration），因此改为本地 `git` + `gh` 推送。

### 待办

- 确认参赛话题的唯一官方写法
- ~~跑通最小闭环~~ → 已完成，见下节
- 准备 3 个测试工程（case1 候选：官方 `示例工程_快速入门`）
- 先搭评测骨架（ground truth + 召回率/误报统计），再写推理逻辑
- 验证 `.eprj3` 在干净目录中可打开，不依赖本机绝对路径或本地库

## 2026-12-17（最小闭环跑通）

编辑器由用户手动启动后，`doctor` 返回 `connected: true`、`versionMatch: true`，模式 `ONLINE`。

### 推翻上一轮的三个判断

**1. 「拓扑数据有现成通道」不成立。** 上一轮据 `doc api` 查到 `ISCH_SourceNetlistNet` 等类型，
推断可直接拿到「网络 → 引脚」。实际运行时：`sch_Net.getAllNets()` / `getAllNetsName()` /
`getCurrentProjectAllNets()` 全部返回**空数组**，而网表里明确有 16 个网络。
`sch_SourceNet.getConnections` 与 `sch_SourceNetlist.getNetlistInRegion` 存在但标记 `@alpha`，
`doc api` 明确回复「不下发给 help，无法查到签名」。
**结论：可靠的拓扑来源只有 `getNetlistFile` 导出的网表 JSON。**

**2. 网表 JSON 的结构与文档描述不符。** 文档说「连接关系在 `components[].pins` 里」，实测：

- `components` 是**对象**（键为 `Unique ID` 如 `gge1`），不是数组；
- 没有任何 `pins` 字段，连接关系在 `components[uid].pinInfoMap[pinNumber].net`；
- **没有顶层 `nets`**，必须由 `pinInfoMap[].net` 反向聚合。

**3. `netlistType` 参数不起作用。** 传 `'JLCEDA'` 与 `'Protel2'` 得到的文件**逐字节相同**
（都是 JSON，`File.name` 均为 `[object Object].enet`）。不要依赖它切换格式。

### 关键前置条件（踩坑后确认）

**所有画布侧读取接口与网表导出都要求先激活图页。** 未激活时：

- `sch_PrimitiveComponent.getAllPrimitiveId()` 等抛出「请先调用 `dmt_EditorControl.openDocument(<原理图图页 uuid>)` 激活目标图页」；
- `getNetlistFile` 静默返回 `undefined`（不报错，最容易误判成「工程没有网表」）。

正确顺序：`getAllSchematicPagesInfo()` → `openDocument(pageUuid)` → `waitForDocumentReady(pageUuid)`
→ `waitForAllDocsConsistent()` → 读取。

### 运行时能力探测的必要性

`eda` 命名空间实际有 **119 个对象**，而 `doc api` 只下发稳定接口。
`sch_SourceNet` / `sch_SourceNetlist` / `sch_SourceDrc` / `sch_Net` 在 `doc api` 中**完全查不到**，
但运行时存在且可调用。**判断能力是否存在必须以运行时探测为准，不能以「help 查不到」推断不可用。**

探测脚本 `scripts/probe_runtime.js` 第一版用 `Object.keys` 得到全空 —— 方法挂在原型链上，
必须用 `Object.getOwnPropertyNames` 逐层向上收集。

### 实测跑通的流程

```
lceda-pro open --path "<本地 .eprj2 文件>"        # 返回 sessionId
lceda-pro invoke --session <id> --code-file scripts/extract_topology.js \
  --args '{"outPath":"..."}'
node src/topology/analyze.js topology.json          # 纯离线，不依赖客户端
```

`open --path` 可直接打开本地 `.eprj2`，这是取真实测试数据最省事的入口。

### 官方示例工程的实测数据

用 `example-projects/示例工程_快速入门.eprj2`（波形变换电路）跑通：

| 指标 | 数值 |
| --- | --- |
| 器件（网表） | 33 |
| 引脚 | 82（已连网 79，悬空 3） |
| 网络 | 16（具名 5，自动生成 11） |
| 带 Datasheet 链接 | **33 / 33**（域名均为 `atta.szlcsc.com`） |
| 自带额定值参数 | 26 / 33 |
| 画布侧图元 | 58 = part 34 + netflag 18 + netport 5 + sheet 1 |

器件构成：NE555DR、TL072CP、1N4148×3、DC005 电源座、2.54 排母×6、电位器×3、阻容若干。

**两点重要利好：**

1. **Datasheet 链接覆盖率 100%** —— 手册获取不需要人工找。
2. **器件属性自带额定值参数**（`Voltage Rated`、`Current Rating (Max)`、`Power(Watts)`、
   `Reverse Voltage (Vr)`、`Forward Voltage (Vf@If)`、`Operating Temperature Range` 等），
   **26/33 个器件可直接从 props 拿到部分额定值，不必读 PDF**。
   这改变了方案：先用语料参数判定，props 缺失时才回落手册；也意味着「依据不足」是常态输出而非例外。

### 交叉校验的坑

画布侧 `getAll()` 返回 58 个图元而网表只有 33 个器件。原因是画布含 `netflag` / `netport` / `sheet`，
且多部件器件在画布上是多个图元、网表里合并为一个。**校验前必须按 `componentType === 'part'` 过滤。**

### `saveFileToFileSystem` 的三个坑

| 坑 | 现象 | 对策 |
| --- | --- | --- |
| 参数顺序 | 误用 `saveFile(fileData, fileName)`（数据在前、走浏览器下载） | 用 `saveFileToFileSystem(uri, fileData, fileName?)`，**路径在前** |
| 数据类型 | 传 `Uint8Array` 报 `Cannot use 'in' operator to search for 'name'` | 必须传 `File` 或 `Blob` |
| 目录 | 不创建目录，返回 `false` | 父目录须先存在 |

通过 CLI `open` 启动的会话不受客户端路径白名单限制，可写任意绝对路径。

### 运行模式的限制

当前 `ONLINE` 模式下 `getProjectsPaths()` / `getLibrariesPaths()` 直接报错（要求半离线/离线），
且 `mode switch` 被锁（`MODE_SWITCH_LOCKED, reason: online-mode`），只能在线下与半离线之间互切。
**这意味着 ONLINE 下工程在云端、不会落盘为 `.eprj3`。**
若要让测试工程进 GitHub 仓库供评委复现，需要在客户端界面手动切到半离线；否则只能以导出的
`topology.json` 作为可复现的中间产物（当前方案按此推进，不阻塞）。

### 交付物

| 文件 | 作用 |
| --- | --- |
| `scripts/probe_runtime.js` | 运行时能力全量探测（原型链版） |
| `scripts/probe_paths.js` | 文件系统路径与模式探测 |
| `scripts/probe_project.js` | 工程文档树读取（含 `waitForReady`） |
| `scripts/probe_read_paths.js` | 多通道读取探测（含图页激活前置） |
| `scripts/dump_netlist.js` | 网表 / BOM / 画布器件落盘 |
| `scripts/extract_topology.js` | **拓扑提取器**，输出 `topology.json` |
| `src/topology/analyze.js` | **离线分析器**，产出电源轨 / 电压域 / IC 引脚映射 / 额定值覆盖 |
| `docs/api-map.md` | 按实测重写的 API 地图 |

### 下一步

- 电源轨识别目前靠网络名启发式，`VCC` / `VCC_IN` 都拿不到标称电压 —— 需要结合稳压器型号与手册推断，
  拿不到时必须输出「依据不足」而非猜测。
- 搭建评测骨架：ground truth JSON + 召回率/误报统计脚本（先做到全 0 也能出报告）。
- 设计 case2 隐患板（跨电压域直连、DC-Bias 不足、SOA 越限、缺端接、电源时序冲突）。


---

## 2026-12-17（续）：审查引擎第一类隐患打通

### 做了什么

评测骨架（尺子）已就绪，本轮实现审查引擎本体（被测对象）的第一类隐患：**跨电压域直连**。
链路：topology.json → 电源轨推断 → 规则判定 → findings.json → eval 打分。

### 三个实测发现（都改变了设计）

**1. `U1` 不是稳压器，是接线端子。**
`DB301V-5.0-2P-BU-P` 是 2P 端子。整板**没有任何稳压器件**，`VCC` 经 `D1` 直接来自外部电源座 `DC1`，
标称电压在工程里根本不存在 —— 它由外部供电决定。
→ 结论：「依据不足」是这类板子的常态输出，不是异常分支。引擎架构必须围绕证据等级设计，而不是围绕判断逻辑。

**2. 器件库 props 里的 `Supply Voltage` 是推荐工作条件，不是绝对最大额定值。**
`U3`（TL072CP）的 `Supply Voltage（Single）: 7V~36V` 是推荐范围；绝对最大额定值是另一组数字，props 里没有。
→ 结论：知识库必须严格区分 `abs_max` / `recommended` / `characteristic`。
混淆这两者是最危险的错误：把 recommended 当 abs_max 会漏报，反之会误报。
规则要求 abs_max 时，recommended 不得顶替（`getParam(..., { requireClass: 'abs_max' })` 强制）。

**3. 网络名与引脚名属于 verified，不属于 inferred。**
初版把「从网络名 3V3 推出 3.3V」标为 inferred，导致 confirmed 在真实工程里几乎无法达成。
但 `3V3` 是设计者写在工程里的显式声明，评审打开原理图即可核验 —— 它不是引擎推断出来的。
→ 结论：等级划分标准改为**「评审能否打开工程或手册核验到它」**，而不是「它有多可信」。
  inferred 只留给真正的引擎推断（从型号字符串猜它是 LDO、拿常见值补数字）。
  所有来自网络名/引脚名的证据仍在 note 里注明依据来源，让评审知道强度。

### 两个自己发现并修掉的 bug

- **无源器件被当成电压域来源**：电阻/电容接了电源轨就被认为"有电压域"，产出 38 条假条目。
  修正：只有 IC 定义电压域。
- **双向配对产生噪声**：对 (A,B) 判完再判 (B,A)，反向那一对必然找不到输出引脚，
  报出"无法确定驱动方向"——而方向其实已由引脚功能确定。
  修正：先在整条网络上确定驱动侧与接收侧，只判这一个方向。

### 一个被纠正的解析 bug

`parseRange("100nF")` 初版返回 `100`，丢了 SI 词头 —— 量级差 10^9，会直接导致电容类判定错误。
修正后返回 `1e-7`；`4.7k`（无基本单位）返回 `null` —— 无法确定量级就不猜。

### 规则的三态设计

| 状态 | 含义 | 进 findings |
| --- | --- | --- |
| confirmed | 证据充分且确实越限 | 是，计入召回 |
| cleared | 证据充分且未越限，**或规则不适用** | 否，只记入 checks |
| insufficient_evidence | 证据缺口 | 是，评测时单独统计 |

**「先判是否适用，再判是否违规」是关键**：所有器件同处一条轨时，跨电压域问题在拓扑上不存在，
结论是 cleared 而非 insufficient_evidence。否则单电源板会产出大量依据不足条目淹没报告。

### 验证结果

| 案例 | 结果 |
| --- | --- |
| case2（合成） | 召回 100%、精确 100%、依据可核验 100%；同域对照组正确 cleared |
| case1（官方示例） | 0 结论、0 误报；coverage 显示 16 个网络中 12 个无 IC、1 个单器件、3 个是电源轨 |

**负向测试 15 条断言全过**（`eval/negtest.js`）：删手册、放宽阈值、改掉轨名、清空引脚名、改成同域
五种破坏下，评测分数都如实下降。这证明 100% 召回不是"自己考自己"——
GT 与规则虽由同一人构造，但规则坏掉时分数确实会掉。

### 本轮新增文件

| 文件 | 作用 |
| --- | --- |
| `src/engine/evidence.js` | 证据等级模型（verified/extracted/inferred/unknown） |
| `src/engine/rails.js` | 电源轨与电压域推断，带证据链 |
| `src/engine/knowledge.js` | 器件知识库，区分参数语义类别 |
| `src/engine/rules/cross_domain.js` | 跨电压域直连规则 |
| `src/engine/review.js` | 审查主流程与 CLI |
| `scripts/make_synthetic_case.js` | 合成案例生成器 |
| `cases/case2-synthetic-cross-domain/` | 合成案例 + ground truth + 手册参数 |
| `eval/negtest.js` | 引擎负向测试 |

### 下一步

- 铺开其余隐患类别（超绝对最大额定值、电容 DC-Bias、SOA、热降额、缺端接、电源时序）。
- 手册参数抽取：从 `atta.szlcsc.com` 的 PDF 抽取参数，产出 `datasheets.json`。
  当前 case2 的手册参数是构造值，真实手册抽取尚未实现 —— 这是"跨手册"能力的关键缺口。
- case2 目前是合成拓扑。真实隐患板需自行绘制（不能用学校资料），GT 需人工确认。

---

## 2026-12-18：手册参数抽取链路打通（模型接入点确定）

### 做了什么

上一轮的缺口是"跨手册"能力：case2 的手册参数是构造值，真实手册抽取尚未实现。
本轮打通：`手册 PDF → 分页文本 → 模型抽取 → 六道机器校验 → datasheets.json → 知识库 → 规则判定`。

CLI：`node scripts/extract_datasheets.js <case-dir> --provider <厂商>`。
`review.js` 本就自动发现 `<case-dir>/datasheets.json`，因此抽取产物直接进入判定链路，无需改引擎。

### 模型在本项目中的位置（这是本轮最重要的架构决定）

**模型只做抽取，不做判定。**

| 环节 | 由谁做 | 理由 |
| --- | --- | --- |
| 读手册找参数值 | 模型 | 表格版式千变万化，规则写不出 |
| 判断是否构成隐患 | 确定性规则 | 判定要可复现；交给模型则同一工程两次结论可能不同，召回率失去意义 |
| 量级换算 | `parseRange` | 让模型做换算等于把 10^9 级错误交给概率系统 |
| 参数语义类别 | 受控词表 | 模型无权指定，防止把 recommended 标成 abs_max |

这条边界让"模型兼容性加分"与"结论可核验"两个要求不冲突：
换厂商只影响抽取覆盖率，不影响判定逻辑的确定性。

### 六道机器校验

| # | 校验 | 拦什么 |
| --- | --- | --- |
| 1 | 参数名须在受控词表内 | 模型自创参数名（规则不会读，等于没抽到还制造"已覆盖"假象） |
| 2 | parameterClass 由词表决定 | 模型声称的类别与词表冲突 |
| 3a | 声称章节须与词表类别相符 | 张冠李戴（从电气特性取值当绝对最大额定值用） |
| 3b | 声称章节不得同时命中多个类别 | 类别歧义（把两类章节混报） |
| 4a | 声称章节须真的出现在该页 | 编造章节名 |
| 4b | 该页须含对应类别的章节关键词 | 页面根本不是该类参数的出处 |
| 5 | **verbatim 须真的出现在该页** | **编造数值（防幻觉核心）** |

另加数值解析（解析不出即拒绝，不猜）与引脚级参数必须给 pin。

第 5 条是防幻觉的关键：模型若编造数值，它引用的原文必然不存在于手册中。
这条校验完全机器可判定，不依赖对模型输出的信任。

自检 27 条断言全过（`test/datasheet_extract.test.js`），覆盖放行与各类拦截。

### 三个实测发现

**1. 手册文本抽取可行，且表格可按行还原。**
`workbuddy-pdf --format structure` 提供 block 级页码，表格单元格带 row/column，
可还原成 `VRRM | Maximum Repetitive Reverse Voltage | 100 | V` 这样的行。
比平铺文本准确得多 —— 平铺会把相邻列挤在一起，模型容易配错列。
1N4148（7 页）与 NE555DR（19 页）实测均无截断。

**2. 章节关键词必须按词元匹配，不能整串匹配。**
实测 1N4148 的 "Absolute Maximum Ratings" 标题被抽取成
`extended absolute maximum | Maximum Ratings the absolute ...` ——
词序与分隔符都变了，整串 `"absolute maximum ratings"` 并不作为连续子串出现。
整串匹配会**误拒合法参数**。改为词元 AND 匹配后放行。
（代价是匹配强度略降，故配合 4a/4b/5 三道校验补足。）

**3. 嘉立创器件库的 `@条件` 后缀会让数值静默解析失败。**
`-55~+175@(Tj)`、`1V@10mA`、`5A@75V` 这类写法，`@` 之后是测试条件，
混在数值里导致 `parseRange` 整段返回 null —— **值明明在，却用不上**。
这比解析失败更隐蔽：表现为"依据不足"，实际是解析器缺陷。已修（剥离 `@` 后缀，条件保留在 raw）。

### 两个自己发现并修掉的问题

- **`classify` 有两份实现**（`analyze.js` 与 `rails.js` 各一份，逻辑已有差异）。
  分类结果决定"哪些器件定义电压域""哪些器件参与电源轨溯源"，两份漂移会让同一器件
  在不同模块得到不同结论。已收敛到 `src/engine/classify.js`。
- **超限手册原为静默截断。** 大型手册（如 200 页 MCU）超单次输入上限时，
  后半本的参数会被丢掉，而丢掉的参数在下游表现为"依据不足" ——
  **把实现缺陷伪装成设计上的诚实**。已改为按页分块，逐块抽取后跨块去重；
  并加断言验证分块覆盖全部页、无重复无遗漏。

### 已验证 / 未验证（必须如实区分）

**已验证（不依赖模型）**

- 手册下载、分页文本抽取、页码归属：实测 1N4148 / NE555DR
- 六道校验的放行与拦截：27 条断言
- 抽取产物格式可被知识库消费：5 条 1N4148 参数经校验后进入知识库，
  单位换算正确（300 mA → 0.3、500 mW → 0.5），出处带页码与章节
- 语义类别隔离：`requireClass:'abs_max'` 取 `r_theta_ja`（characteristic）返回 null
- 全链路管道（用离线桩 mock）：下载 → 分页 → 调用 → 校验 → 写盘 跑通

**未验证（缺模型密钥，无法在本机完成）**

- **真实模型的抽取效果完全未测。** 提示词是否有效、模型是否按 JSON schema 返回、
  抽取覆盖率与准确率是多少，目前都是未知数。
- 多厂商横向对比表（赛事加分项）需要至少 2–3 家密钥才能产出。
- `mock` 厂商只验证管道，不产生真实参数；产物 `generatedBy.provider` 会标注 mock，
  README 与报告都不得把它当实测数据。

### 一个已知的词表精度问题（留待后续）

`forward_current_abs_max` 的查找提示同时列了 `IF`（DC 正向电流）与 `IO`（平均整流电流）。
实测 1N4148 手册里两者分别是 300 mA 与 200 mA，器件库 props 给的是 IO。
同一参数名可能因模型选了不同符号而代表不同物理量。
当前靠 `verbatim` 与 `conditions` 字段让报告可辨识，但严格说应拆成两个参数。暂记为待办。

### 下一步

1. 拿到至少一家模型密钥，实测抽取效果并迭代提示词（这是当前最高优先级）。
2. 用同一组手册横向跑多家，产出召回/误报对比表。
3. 铺开其余隐患类别（超绝对最大额定值、电容 DC-Bias、SOA、热降额、缺端接、电源时序）。
4. 自绘真实隐患板并人工确认 ground truth。

## 2026-12-21（首次真实模型抽取）

### 接入

拿到百炼兼容端点密钥，模型 `deepseek-v4.1-flash-1017`。登记为 `bailian-deepseek` 厂商条目
（`src/llm/provider.js`）。baseURL 与 `qwen` 完全相同，单独登记的原因：复用 `qwen` + `--model`
覆盖会让产物 `generatedBy.vendor` 写成"通义千问"，多家横向实测的厂商记录就错了。

密钥只从环境变量 `DASHSCOPE_API_KEY` 读，不进仓库、不进日志。

### 真实模型一跑就暴露的四个缺陷

此前 27 条断言全绿，但那些 fixture 是我照着 1N4148 手册手写的，只覆盖了"我以为会出的错"。
真实模型跑 TI 手册，暴露了四个此前完全没考虑到的问题：

**1. 推理模型把 token 预算吃光，表现为"输出不是 JSON"**

`maxTokens=4096` 时正文返回空串、`finish_reason=length`，`reasoning_tokens=4096`、
`text_tokens=0`。初版把它报成"模型输出不是合法 JSON" —— 方向完全指错：看起来像模型不听话，
实际是预算不够，参数一个都没丢，只是没机会输出。

对策：默认提到 16384（实测 U4 用掉 7100 推理 + 653 正文），并在调用后显式检查
`finishReason === 'length'`，明确报"预算耗尽"而不是伪装成格式错。同时给 CLI 补了 `--max-tokens`。

**2. 单位量纲从未被校验（最严重）**

模型若把 VRRM（电压）报成 `unit="mA"`，`parseRange` 算出 0.1，词表再把输出单位强制写成 `V`
—— 一个 100V 的额定值变成 0.1V，跨电压域规则直接漏报，且产物看起来完全合法。
这类错误无法靠"原文回查"拦截：原文是真的，只是被配错了单位。

对策：新增第六道校验 `vocab.unitCompatible`，剥离 SI 词头后基本单位必须与词表一致。

**3. `value` 配 `unit` 错配，展示成 300A**

产物里 `value=300` + `unit=A`（实际 300 mA），`max=0.3` 是对的，但评审照着 `value`+`unit`
核验会得出相反结论。对"可核验"这个卖点是硬伤。

对策：明确两套配对 —— `value`+`rawUnit`（手册原始写法，恒写出），
`min/max`+`unit`（基本单位，规则比对用）。知识库证据层改用 `rawUnit` 展示。

**4. 文本层把 MIN/MAX 两列合并，区间参数被系统性拒掉**

TI 手册表头是 `MIN MAX`，PDF 结构化输出把两列并成一个单元格，值形如 `"4.5 16"`、`"–65 150"`。
模型只能照抄，`parseRange` 不认无分隔符的两个数，于是所有区间型参数（工作电压、存储温度）
被拒 —— 表现为"引擎诚实地说依据不足"，实际是文本层把可读的值弄丢了。

对策：`totext.tableToLines` 识别 MIN/MAX 表头列并拆成两列。拆列后归一化回查仍成立
（`normalize` 去掉空白与竖线，`"4.5 16"` 与 `"4.5 | 16"` 归一化后都是 `4.516`）。

顺带修了排版负号：手册写 `–65`（en dash），`parseQuantity` 只认 ASCII `-`，
会把存储温度下限解析成正数或直接失败 —— 前者更危险，报告里看不出异常。

### 词表的三处修正（都是厂商惯例 vs 词表假设的冲突）

| 参数 | 问题 | 修正 |
| --- | --- | --- |
| `pin_function` | 归 characteristic，要求章节含 "electrical characteristic"；但引脚功能写在引脚图里 | 新增 `ENTRY_SECTION_KEYWORDS` 专属章节，含 `APPLICATION INFORMATION` / `FUNCTIONAL BLOCK DIAGRAM` / `Terminal Out Drawings` |
| `tstg_range` 等 | TI 把存储温度单列在 `6.2 Handling Ratings` | abs_max 章节关键词补 `handling rating` |
| `input_voltage_abs_max` | 强制要求 pin，但 TI/ST 普遍给器件级 `VI \| ±15 \| V` | scope 改为 `pin_or_device`，省略 pin 即器件级 |

第三条影响最直接：`cross_domain` 规则正是靠这个参数判定，若强制 pin，
真实手册上几乎永远抽不到，规则会退化成"依据不足"。

### 实测结果

| 器件 | 手册 | 接受 | 拒绝 | 关键收获 |
| --- | --- | --- | --- | --- |
| D1 1N4148 | 7 页 | 10 | 0 | 全部通过六道校验 |
| U4 NE555DR | 19 页 | 13 | 3 | 8 个引脚功能全部拿到；`tstg_range` `-65~150`、`supply_voltage_range` `4.5~16` 从被拒变正确 |
| U3 TL072CP | 30 页 | 4 | 3 | **`input_voltage_abs_max = ±15V` 首次从真实手册抽到** |

剩余拒绝逐条核实过，都合理：符号值 `VCC` 作数值（手册确实写符号）、
模型把两行拼成一句"原文"（回查拦得对）、`r_theta_ja` 出自 abs_max 章节（词表归类冲突，未动）。

### 一个必须如实记录的发现：抽取不幂等

`temperature=0` 下同一份手册两次运行，`quiescent_current` 一次被接受、一次因 verbatim
被拒。**抽取结果不保证可复现。** 这不影响"模型只抽取、不判定"的架构（判定仍确定性），
但意味着 `datasheets.json` 一旦提交就是快照，重跑可能得到不同结果。
横向评测时必须固定同一份产物再比引擎，不能每次重抽。

### 状态变化

- 此前"未验证"里的"真实模型抽取效果"已解除，但只覆盖一家厂商、三个器件。
- 多厂商横向对比仍缺 2–3 家密钥。
- 抽取校验断言从 27 条增至 48 条。

### 下一步

1. 用真实抽取产物跑一遍完整审查链路，看 `cross_domain` 在 case1 上是否改变结论。
2. 补齐其余 IC 类器件抽取，评估覆盖率。
3. 视情况拆分 `forward_current_abs_max`（IF 与 IO 是不同物理量，仍是待办）。

## 2026-12-22（多厂商横向评测 + 一个漏报缺陷）

### 阻塞解除：同一个百炼 key 覆盖四家厂商

此前"多厂商横向对比缺 2–3 家密钥"这条阻塞，今天发现并不成立 ——
阿里云百炼托管了 197 个模型，其中文本类 144 个，覆盖 DeepSeek / 通义千问 /
智谱 GLM / 月之暗面 Kimi / MiniMax / 阶跃星辰 / 小米 MiMo 等多家。

实测可用（`response_format: json_object` 均支持）：

| 模型 | 厂商 | 状态 |
| --- | --- | --- |
| `deepseek-v4.1-flash-1017` | DeepSeek | 可用 |
| `qwen3.8-flash` | 通义千问 | 可用 |
| `glm-5.4` | 智谱 GLM | 可用 |
| `kimi-k3` / `kimi-k3.1-pro` | 月之暗面 Kimi | 可用 |

不可用的两类，都如实记录而不是跳过：
- `qwen-max` / `qwen-plus` / `qwen3.7-max` / `deepseek-v4-pro` / `MiniMax-M2.5`：
  **403 Free quota exhausted** —— 账户免费额度用尽，需充值。
- `MiniMax/MiniMax-M4` / `stepfun/step-5` / `xiaomi/mimo-v2.6-pro-ultraspeed` /
  `ZHIPU/GLM-5.4` / `kimi/kimi-k3.1-pro`：**400 product is not activated** —— 需单独开通。

注意 `ZHIPU/GLM-5.4` 与 `kimi/kimi-k3.1-pro` 不可用，但不带命名空间前缀的
`glm-5.4`、`kimi-k3` 可用 —— 同一模型的两条接入路径状态不同，逐个实测才知道。

### 厂商标注缺陷（横向评测的前提）

动手写评测脚本时才发现：`scripts/extract_datasheets.js` 顶层的 `generatedBy.vendor`
与抽取器的 `meta.vendor` 都直接取 `REGISTRY[provider].vendor`，**完全不看 `--model`**。
百炼这类聚合平台用同一端点托管多家模型，于是
`--provider qwen --model glm-5.4` 会把智谱的模型记成"通义千问"。

横向评测的厂商维度就是假的 —— 而"多厂商实测"正是赛事的加分项。
产物里写着错误的厂商，评审照着它根本核不出用了谁家的模型。

新增 `vendorForModel(model, baseURL, fallback)`：
- 聚合平台（百炼 / OpenRouter）下按模型族判定厂商
- 非聚合端点保留预设（DeepSeek 官方端点下的 `deepseek-chat` 不必绕一圈）
- 无法识别的模型退回预设，**不猜** —— 猜错厂商比标"未知"更糟
- `vanchin/`、`siliconflow/`、`ZHIPU/`、`kimi/` 这类托管方命名空间仍按模型族判定

### 一个漏报缺陷：由新写的测试暴露

为评测脚本补指标测试时，第一条就失败了。查下去不是测试写错，是真缺陷。

`pinFunction` 的引脚名回退正则写成 `^(IN|VI|I\d*|...)\d*$`，
**尾部的极性符号被 `$` 挡住**。实测 case1 的 TL072（U3）八个引脚里六个落进 unknown：

| 引脚 | 修复前 | 修复后 |
| --- | --- | --- |
| `IN1-` `IN1+` `IN2+` `IN2-` | unknown | input |
| `VCC-` `VCC+` | unknown | power |
| `OUT1` `OUT2` | output | output |

**运放恰恰是跨电压域最典型的受检器件** —— 它有明确的 `input_voltage_abs_max`
（±15V，昨天刚从真实手册抽到），却因方向判不出永远不成对检查。
这是漏报，不是保守。同一块板上 U4（NE555）靠手册 `pin_function` 补上了五个引脚，
而 U3 连手册都救不了，因为它手册里也写着 `IN1-` 这种名字。

修正则放行尾部极性后缀（`[+-]` 与 `_P`/`_N`），主干白名单不动。
验证不引入误判：`PA0` / `PA1` / `IO` / `IO1` / `A` / `C` / 裸数字 / `CLK` 仍报 unknown；
NE555 的 `TRIG` / `THRES` / `CONT` / `RST` / `DISCH` 仍报 unknown ——
这些从名字推不出方向，加进白名单就是凭空猜测电气事实。

### 修复顺带消掉一条假阳性

修复后 case1 的"已排除"从 1 项变 0 项。核实为正当后果而非副作用：

`U3.4(VCC-)` 挂在 GND、`U3.8(VCC+)` 挂在 VCC，修复前被判 unknown 而**误当信号引脚**，
与 U1（`GND`）、U4（`VCC`）凑成"跨器件连接"，再因同域而 `cleared` ——
一条毫无意义的检查项。电源轨本就不该参与信号判定。

已补回归测试固化这一行为，防止有人把正则"修正"回去却没人发现。

### 评测指标分两层（设计时踩的坑）

首次冒烟就跑出"规则可用=否"，但那是我指标误用：D1 是防反接二极管
（阳极 `VCC_IN`、阴极 `VCC`），**本来就没有 `input_voltage_abs_max`**。
把它算进规则可用性，得到的是虚假的"模型不行"。

改成两层：
- **层 1 规则可用性** —— 只对有信号输入引脚的器件统计，适用性按拓扑引脚名判定
  （不按器件类别硬编码，否则换一块板就要改脚本）。不适用时标"—（不适用）"而不是"否"。
- **层 2 额定值覆盖** —— 对所有器件统计，`abs_max` 是安全裕量的基础数据。

之所以不用"接受参数数"排名：多报几条封装尺寸也能把数字撑上去，
而规则真正消费的只有 `input_voltage_abs_max` 与 `pin_function_*`。

### 测试

新增 `test/vendor_and_bench.test.js` 20 条。**直接测规则模块导出的 `pinFunction`**，
不复刻正则 —— 复刻品与实现脱节时测试仍会绿，那样测到的只是"我的副本没变"。

selftest 23、negtest 15、extract 48 无回归；case2 仍 100% 召回零误报。

### 一个方法论教训

这轮两个缺陷都是"为了做某件事而写测试时顺带发现的"，不是靠 review 代码看出来的：

- 厂商标注：写评测脚本时才想起"产物里 vendor 怎么写的"
- 引脚正则：写指标测试时第一条就失败

昨天四个抽取缺陷是真实模型跑出来的，今天这两个是写配套代码时暴露的。
**共用一点：都必须真的把链路跑起来，静态看代码看不出来。**

### 状态变化

- "多厂商横向对比缺密钥"这条阻塞解除（改用百炼托管的四家）。
- 评测框架已就绪，正式评测 4 家 × 3 器件 × 2 轮进行中，结果待补。

### 正式评测结果与第二个词表缺陷

4 家 × 3 器件 × 2 轮跑完（1 小时 1 分），第一版指标立刻暴露我的设计错误。

#### 指标第一版是错的

原指标要求单个器件同时具备 `input_voltage_abs_max` 与 `pin_function`，
且适用性按引脚名正则判定。跑完暴露两个错误：

1. **U3（TL072）被误判"规则不可用"** —— 它靠引脚名（今天修的正则）就能判出
   8/8 方向，手册根本不必抽 `pin_function`。按原指标四家全被判不可用。
2. **U4（NE555）被判"不适用"** —— 理由是它没有 `IN*` 命名的引脚。
   但它的 TRIG/THRES/CONT/RST/DISCH 正是靠手册补上方向的，
   用引脚名判适用性等于把这个核心价值排除在指标外。

改为端到端测：把抽取产物喂给真实的知识库与 `pinFunction`，
统计方向可判定的引脚数。**指标必须来自规则的实际行为，
对"规则需要什么"的二次猜测会出错。**

#### 第二个词表缺陷：章节白名单无法穷举

U4 的 `pin_function` 在 R2 轮四家**集体失败**，R1 轮却成功。
四家不同厂商同一轮集体失败，不像随机波动 —— 查下去是词表问题。

NE555 的引脚表印在 `APPLICATION INFORMATION` 下的 **`Monostable Operation`**
小节里（第 9 页，含 `2 Input TRIG` / `3 OUT Output` / `GND 1`）。
R1 轮模型报的是顶层章节名（白名单有），R2 轮如实报了子章节名（白名单没有）。

**引脚表可以印在引脚定义表、功能框图、封装图、乃至任何应用电路图里，
章节名无法穷举。每遇到一份新手册补一个词，永远补不完。**

改用更本质的判据 —— **声明引脚 N 的功能，原文里必须出现引脚号 N**：
- 不依赖章节命名，直接堵住"从无关页面抄一段话报成某个引脚的功能"
- 实测在 56 条真实条目（24 条已接受 + 32 条被拒）上 100% 成立，零误伤
- 数字边界：pin `1` 不得被 `11` 命中
- 只查引脚号是否出现，不要求与功能名同行 —— 手册常把编号与名称排到相邻行
  （实测原文形如 `3\nOUT\tOutput`）

章节白名单保留作快速放行路径；"章节须真实存在"与"原文回查"两道防线不动。

**效果：32 条被误拒的 `pin_function` 里 31 条转正**，U4 方向判定从 R2 轮的
3/8 提升到 8/8，DeepSeek / Qwen / Kimi 三家两轮全部稳定 8/8。
唯一仍拒的是 kimi 一条 `verbatim` 过短（11 字符）—— 另一道校验正常工作。

#### 最终结果

| 模型 | 厂商 | 方向已判 | 手册补上 | abs_max | 接受 | 拒绝 | 平均耗时 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `deepseek-v4.1-flash-1017` | DeepSeek | 32/36 | 10 | 24 | 55 | 11 | **52.4s** |
| `qwen3.8-flash` | 通义千问 | 32/36 | 10 | 24 | 54 | 11 | 178.1s |
| `glm-5.4` | 智谱 GLM | 27/36 | 5 | 8 | 23 | 7 | 201.0s |
| `kimi-k3` | 月之暗面 Kimi | 32/36 | 10 | 15 | 42 | 11 | 175.9s |

要点：
- **DeepSeek 快 3.4 倍**（52s vs 176–201s）且质量不逊，是当前最优选。
- **U3 的 `input_voltage_abs_max=±15V`** 只有 DeepSeek 与 Qwen 抽到，
  GLM / Kimi 全丢 —— 这是跨电压域判定的关键参数。
- **U3 手册贡献为 0**（基线就 8/8），**U4 才是手册抽取的真正用武之地**（基线 3/8）。
  这印证了今天修引脚名正则的价值：它把 U3 从"必须靠手册"变成"手册无关"。
- **glm-5.4 最弱**：R2 轮 U4 `finish_reason=length` 预算耗尽（推理模型吃光 16384 token），
  D1/U3 也有整轮零产出。

#### 抽取不幂等，量化了

同一模型两轮，U4 的方向判定数会出现 8 ↔ 3 的差异（修复前）。
`datasheets.json` 只能是快照，横向评测必须固定产物再比引擎。

### 状态变化

- 评测指标改为端到端，`eval/model_bench.js` 定型。
- 抽取校验断言 48 → 54 条。
- 多厂商横向评测从"未做"变为"已产出对比表"，四家厂商均有实测数字。

## 2026-12-23（case3：增量与异常）

### 做了什么

补上验收表里缺的两个硬条目：**case3 增量与异常**。

case3 由 `scripts/make_case3.js` 从 case2 派生，唯一改动是新增器件 U4（1.8V 域），
其输入引脚 U4.3 并入网络 `SIG_TO_1V8`，且 `datasheets.json` 里刻意不给 U4 条目。
派生而不是手画，是为了让「相对 case2 只改一处」这件事可核验 ——
两个 `topology.json` 的差异完全由脚本决定。

新增 `src/engine/incremental.js`（影响面计算 + 基线一致性校验），
`review.js` 增加 `--baseline`，报告增加「增量范围」与「预期核对」两节。

### 关键设计取舍：影响面判错只会多报，不会漏报

增量审查最危险的失败模式不是冗余，而是**影响面算错 → 该报的当成没受影响 → 漏报**。
因此没有采用「只重算受影响部分」这种省事做法：

1. 规则仍在**完整拓扑**上跑一遍 —— 结论正确性不依赖影响面判定；
2. 影响面只用于**分区**：哪些结论进本轮报告、哪些归入继承；
3. 继承部分与基线**逐条比对签名**，不一致就升级为 `escalated` 重新报出来。

第 3 条是保险丝。`test/incremental.test.js` 人为清空影响面做了验证：
新增的 U1→U4 结论被升级并告警，而与基线一字未改的 U1→U2 结论被正确继承、不误升级。
后者同样重要 —— 若一律升级，增量就退化成全量，失去意义。

影响面含四类，其中**电源轨电压变化**最隐蔽：信号网络一个引脚都没动，
但供电轨电压变了，跨域结论就可能翻转。测试里用 `1V8 → 1V2` 单独覆盖了这一条。

### 两条测试前提写错了

写完第一版测试有 4 条失败，其中两条是**测试本身的前提错了**，不是实现问题：

- 断言"清空影响面后结论应全部落入未受影响范围"——错。U4 仍在 `affectedComponents` 里，
  U1→U4 那条凭器件就能判定为受影响。真正该测的是把两者都清空。
- 断言"升级条数应等于全部结论数"——错。与基线一致的结论本就该被继承，
  升级的只应是**基线没有的**新结论。这条错的前提如果当时顺手改实现去"满足"它，
  就会把增量退化成全量。

改的是测试，不是实现。另外两条是真实缺陷：继承范围没统计检查项所在的网络、
测试里把 `evidence` 当成数组（实际是带 `chain` 的对象）。

### 实测结果

| 案例 | 模式 | 结论 | 命中 | 误报 | 召回 |
| --- | --- | --- | --- | --- | --- |
| case1 | 全量 | 0 | — | 0 | 无定义（GT 待确认） |
| case2 | 全量 | 1 | 1 | 0 | 100% |
| case3 | 增量 | 2（1 确认 / 1 依据不足） | 1 | 0 | 100% |

case3 的「预期核对」三项全过：未改动的 `SIG_TO_3V3` 不出现在报告里、
升级 0 条、U4 报依据不足并点名 `U4.3 绝对最大输入电压`。

断言数：抽取 54 / vendor+bench 20 / 匹配器自检 23 / 负向 15 / 增量 17。

### 未决

- **case1 的 ground truth 已人工确认**（`review.status = approved`）。三个疑点的定性：
  - Q1 U3 第二通道悬空 —— 判为**范围外**，不计入 hazards。它不会使任何引脚超绝对最大额定值，
    不属于安全裕量审查范畴，taxonomy 也无对应类别。
  - Q2 轨电压未知 —— 保持 unknown，不从型号字符串反推。**本板跨域结论恒为 0**：
    U3 与 U4 同挂 VCC 属同一电压域，U1 只接 VCC_IN 与 GND、不参与任何信号网络，
    D1 作为二极管不定义独立电压域。
  - Q3 C6/C8 额定 250V —— 判为非隐患，属裕量充裕。

  至此三个案例的 GT 全部 approved，`node eval/run_eval.js --strict` 通过，
  case1 的「0 结论 / 0 误报」可作为正式误报基线。

## 2026-12-23（Agent Skill 与工具集）

### 做了什么

补上验收表第 3 节原本空着的一条：**对外暴露为 Agent Skill 与工具集，模型不直接拼 CLI 参数**。

- `skill/SKILL.md`：给模型看的操作规范 —— 能力边界、五条硬约束、推荐工作流、汇报规范。
- `skill/tools.json`：工具清单，条目形状与 MCP `tools/list` 一致。
- `src/agent/tools.js`：8 个工具 + 调度入口 + 清单生成。
- `src/agent/schema.js`：JSON Schema 最小子集校验器（零依赖，评审 clone 即可跑）。
- `src/agent/sandbox.js`：路径沙箱。

8 个工具：`list_cases` / `describe_rules` / `inspect_topology` / `review_board` /
`trace_finding` / `evaluate_case` / `export_topology` / `extract_datasheets`。
其中只有 3 个会写文件，且都需要显式开关。

### 关键设计取舍

**1. 没有通用命令执行工具。** 这是本层存在的理由。嘉立创的 `invoke --code-file` 一旦允许模型
指定脚本路径，就等于允许它在宿主客户端里执行任意代码；因此脚本路径写死在代码里，
模型只能给结构化参数。子进程一律 `execFile`，不启用 shell。

**2. 未声明的参数拒绝，而不是忽略。** 所有 schema 都是 `additionalProperties: false`。
忽略未知参数比拒绝更危险：模型会以为 `shell: true` 生效了，实际没有，
而它后续的推理建立在一个不存在的事实上。

**3. 路径沙箱是「不读仓库外」的可执行形式。** 本项目的前提是独立参赛、不得读取其他项目文件与
学校涉密资源。靠提示词自觉约束不住，必须由代码强制：越界、`.git`、符号链接逃逸全部拒绝。
符号链接这条容易被漏 —— 目标文件尚待创建时 `realpath` 会失败，
所以实现是「向上找到第一个存在的祖先取真实路径，再把剩余片段拼回去」。

**4. 不暴露写回工程的入口。** 修复补丁与 Dry-Run 尚未实现，与其暴露一个没验证过的写回能力，
不如先不给。工具层只暴露已验证的能力。

**5. 清单不含时间戳。** 这样 `skill/tools.json` 可以被测试逐字节比对，防止与代码漂移 ——
手改清单是这类文件最常见的失效方式。

**6. 输出脱敏。** 任何 `*_API_KEY` / `*_TOKEN` 的环境变量值都不进工具输出；
子进程 stdout/stderr 与异常信息都过一遍。密钥只从环境变量读，本层不新增任何存放位置。

**7. `trace_finding` 把证据翻译成「怎么核验」。** 证据等级模型已保证结论不建立在推测上，
但工具层还要保证模型能把核验方法讲给人听。依据不足的结论返回的 `verdict` 明确写着
「不得当作已确认的隐患」。

### 两条测试失败

第一版 48 条里有 2 条失败：

- **`/^(run|exec|shell|bash|cmd|eval)/i` 误伤 `evaluate_case`。** 这是测试前提写错了：
  它想拦的是「整名就是通用执行入口」的工具，而 `evaluate_case` 是领域工具。
  改成要求 `exec`/`eval` 后面紧跟下划线或结束。同时补了一条更有意义的静态断言：
  `tools.js` 里不得出现 `shell: true`、`execSync`、`spawnSync`、`child_process.exec` ——
  「不经过 shell」这条约束本来就该有直接断言，而不只是靠工具名间接推断。
- **清单的 `guarantees` 文案里没有「沙箱」二字**，测试断言 `/沙箱/` 失败。
  改的是实现：清单是给模型看的边界声明，确实应该写明「路径沙箱」而不是只给一个文件路径。

### 实测

49 条断言全过；原有 54 / 20 / 23 / 15 / 17 条无回归；`node eval/run_eval.js --strict` 通过。

边界实测（全部被拒且错误可解释）：`../eda比赛`、`E:/Windows`、`cases/../../..`、`.git`、
junction 指向仓库外、`shell: true`、未实现的规则名、`limit` 传字符串、未知工具、
未知厂商、缺 `confirm`、位号里夹带 `; rm -rf /`、模型名里夹带 `&& calc`。

### 未决

- **未在真实 Agent 宿主里端到端挂载。** 目前只以 `node src/agent/tools.js call ...` 验证过。
  `tools.json` 形状与 MCP `tools/list` 一致，但没有实测过 MCP 客户端加载。
- **`export_topology` 的 `execute=true` 只验证了「CLI 不存在」分支**（结构化错误 `cli_not_found`），
  真实 EDA 会话下的执行未在工具层回归。
- `extract_datasheets` 的子进程超时设为 30 分钟，未做并发与配额上限。

### 补一条：清单比对必须归一化换行

`skill/tools.json` 与代码生成结果做逐字节比对，是为了防手改漂移。但 Windows 上 git 检出常为 CRLF
（`core.autocrlf`），而 `--write-schema` 写出的是 LF —— 不归一化的话，这条断言会在别的机器上假失败，
而假失败会诱使人去「重新生成清单」，反而把真实漂移一起覆盖掉。
已在测试里归一化 `\r\n`，并实测把文件改成 CRLF 后 49 条仍全过。

## 2026-12-23（两条纯拓扑规则：去耦不足与缺端接）

### 做了什么

把隐患覆盖从 1/8 提到 3/8。新增的两条规则**故意不读手册**：

- `src/engine/rules/decoupling.js` —— 去耦不足
- `src/engine/rules/termination.js` —— 缺端接
- `scripts/make_case4.js` + `cases/case4-synthetic-termination-decoupling/` —— 这两条规则的召回基准
- `test/rules_topology_only.test.js` —— 26 条断言，重点是防误报

选这两类的原因：它们在 `eval/taxonomy.js` 里本来就标着 `needsDatasheet: false`，
纯拓扑可判，不必碰那条已被实测证明**不幂等**的模型抽取链路（同模型两轮结果会波动）。

### 关键设计取舍

**1. 只判「完全没有」，不判「够不够」。**
"去耦不足"字面上包含容量不足与摆得不够近，"缺端接"包含阻值选错与位置不对。
这四样都需要原理图里没有的信息 —— 手册给的推荐容量/频段，以及 PCB 布局给的距离。
所以两条规则只覆盖拓扑上可判定的最强情形：**一颗都没有**。
这不是能力不足的托词，是把判定边界钉在证据能支撑的地方。

**2. 有效去耦的判据里，磁珠隔离必须排除。**
电容确实存在、确实对地，但它在磁珠另一侧 —— 而磁珠的作用正是隔离两侧，
下游的电容服务不了上游的引脚。把它算进来就是漏报。
0Ω 跳线相反：电气上等同导线，视同同网络。测试里这两种各有一条断言。

**3. 缺端接的降级阀是这条规则最吃重的地方。**
链路上有连接器引脚时报 `insufficient_evidence`，只有链路完全在板内才报 `confirmed`。
理由：CAN 中间节点本来就不装终端电阻，报 confirmed 就是误报 —— 而误报会让人不再相信报告。
这条约束做进了 case4 的 `expected.insufficient`，由报告的「预期核对」机器核对，不是只写在文档里。

**4. 差分对只认网络名，且白名单之外还要黑名单。**
只靠白名单会误伤 `SPI_CLK_P` / `SPI_CLK_N` —— 它的基名同样含 `CLK`，但 SPI 时钟是单端的，
成对只是命名巧合。这条是实测出来的（见下）。黑名单挡已知的单端总线，
白名单负责"只认必须端接的总线"，两者方向不同，缺一不可。

### 两条实现缺陷（实测抓出来的）

第一版测试有 3 条失败，其中两条是实现缺陷：

- **`SPI_CLK_P/N` 被当成差分时钟。** 白名单含 `CLK`，`SPI_CLK` 的基名命中。
  修法是加单端总线黑名单（SPI / I2C / I2S / UART / SDIO / QSPI / SDMMC / JTAG / SWD / GPIO / PWM）。
- **极性词元表不对称。** 词元有 `DP`/`DM` 却没有 `DN`，于是 `USB_DN` 走了"词元直接粘在末尾"
  那条写法、拆成基名 `USB_D`，而 `USB_DP`/`USB_DM` 拆成基名 `USB` ——
  同一个总线被拆成两组，凑对结果取决于命名习惯。补上 `DN` 后命名混乱时不再硬凑一对。

第三条是测试前提写错：`X9` 我以为是"无法识别类别"，实际 `X` 开头是晶振（`classify` 认得）。
改成 `CX9`。

### 三条测试前提写错（改的是测试，不是实现）

- **增量测试断言「继承检查项恰好 1 条」。** 加了去耦规则后，case3 未受影响的检查项变成 2 条
  （跨电压域在 `SIG_TO_3V3` 上的 cleared + 去耦在未改动 `3V3` 轨上的 cleared）。
  改成按内容核对而不是按条数，避免下次加规则又假失败。
- **增量测试断言「增量结论 == 全量结论」。** 那在只有一条规则时恰好成立（所有结论都受影响）。
  加了去耦规则后，`miniTopo` 的轨上会多出未受影响且与基线一字不差的去耦结论 ——
  按设计就该被继承、不进本轮报告。拿它们比"增量与全量是否一致"，比的是错的东西。
  改成只比跨电压域这一类，并反过来断言继承确实发生、没有被误升级。
- **negtest 破坏 10 断言「依据不足应降为 0」。** 实测为 2 —— 那两条来自**跨电压域**规则：
  摘掉连接器后新增的 U5 没接任何供电轨，与 U4 的域签名不同，CAN_H / CAN_L 上各报一条
  "无法确定驱动方向"。那是引擎如实上报，与降级阀无关。断言看错了指标，
  改成直接看 CAN 那条端接结论的状态。

### 合成板补了两颗电容（需要说明白）

新规则在 case2 上立刻报了两条「去耦缺失」。**那不是误报** —— case2 原本只有三颗 IC、
零无源器件，一颗电容都没有。但 case2 的定位是跨电压域召回基准，让夹具自身的缺陷混进基准，
会把误报基线从 0 搅成 2。

因此给 case2 补了 `C1`（3V3 对地）与 `C2`（1V8 对地），case3 用脚本重新派生。
**隐患数与 ground truth 语义都没变**（case2 仍 1 条、case3 仍 1 条），
去耦规则的召回改由 case4 负责。经过记在 `scripts/make_synthetic_case.js` 的文件头。

### negtest 必须分两部分

第一部分那几条「破坏手册 → confirmed 归零」在 case2 上成立，
是因为 case2 恰好不含纯拓扑隐患，**不是因为所有规则都依赖手册**。
拿同一套破坏去考纯拓扑规则，一条都不会降分。所以加了第二部分，
按它们自己的失效方式破坏：补电容、补端接、改网络名、改电源引脚名、绕过降级阀。

### 实测

| 案例 | GT | TP | FN | FP | 召回 | 依据可核验 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| case1 | 0 | 0 | 0 | 0 | 无定义 | 无定义 |
| case2 | 1 | 1 | 0 | 0 | 100% | 100% |
| case3（增量） | 1 | 1 | 0 | 0 | 100% | 100% |
| case4 | 2 | 2 | 0 | 0 | 100% | 100% |

case1 在新增两条规则后**仍是 0 结论 / 0 误报**，误报基线没有被破坏。
case4 的「预期核对」通过：CAN 链路出板那条报依据不足并点名"对端设备或线缆"。

断言数：抽取 54 / vendor+bench 20 / 匹配器 23 / 增量 17 / 工具层 49 / 纯拓扑规则 26 / 负向 29。
`node eval/run_eval.js --strict` 通过。

### 未决

- **缺端接只认网络名与白名单**：命名不规范的差分对会被漏掉，白名单外的总线一律不判。
  这是为避免误报做的保守取舍。
- **去耦与端接都只判「完全没有」**：容量、距离、阻值、位置是否合适，需要手册与布局信息。
- **两条规则都只在合成案例上验证过**，真实工程的命名习惯与连接方式未实测。

## 2026-12-24：真实板语料跑测与三类误报修复

### 为什么必须上真实板

两条纯拓扑规则（去耦不足、缺端接）此前只在合成案例上验证过。合成板的命名与结构是
按规则自己的假设构造的，恰好不会触发规则的盲区 —— 它证明的是「规则与假设一致」，
不是「规则在真实工程上成立」。这一轮改用嘉立创开源广场的**公开工程**做跑测，
不使用任何非公开资料。

### 怎么拿到真实拓扑

1. 从合集页（`/recommend/<slug>`）的 flight payload 里取工程 uuid；
2. `GET /api/project/<uuid>` 取名称、许可与 `origin`（只跑 `origin=pro` 的专业版工程）；
3. 客户端已登录时，`eda.dmt_Project.openProject(uuid)` 可**直接打开公开工程**（约 25s，不 fork、
   不改动工程）。克隆接口 `POST /api/project/<uuid>/fork` 匿名返回 401，所以走 openProject；
4. `scripts/extract_topology.js` 导出 `topology.json`；用户窗口会话只能写
   `Documents/LCEDA-Pro` 与 `Downloads`，先落客户端可写目录再移入 `tmp/`；
5. `node src/engine/review.js <dir>` 跑审查。

跑测与逐条初筛脚本是临时工具（`tmp/corpus/run_corpus.js`、`tmp/corpus/triage.js`），**未入库**；
拓扑产物也只留在 `tmp/`，仓库里没有放入任何第三方工程的拓扑。

### 第一块板就暴露 23 条 confirmed 误报

立创·泰山派 4M（RK3588，1497 器件 / 6032 引脚 / 1010 网络）上，缺端接规则报出 23 条 confirmed，
逐条追链路后**全部是误报**，根因三类：

| 根因 | 条数 | 说明 |
| --- | --- | --- |
| A/B 被当成极性词元 | 2 | `DDR_CH0_CLKN_A` 与 `DDR_CH0_CLKN_B` 是同一极性的两路（A/B 是通道），真实差分对是 `CLKP_A`/`CLKN_A`；同时 4 对真实 DDR 时钟一对都没检查 |
| 串联电容断链 | 17 | 差分对网络上只有「SoC 引脚 + 串联电容」，电容另一端才接电阻、IC 与连接器；旧实现只看本网络，判成「完全在板内」 |
| 板内 IC↔IC、接收端内建端接 | 4 | PCIe RX 直连，无电容无电阻；接收端内部有 50Ω，板载本不需要端接 |

附带发现：`classify` 不认 `CN` / `USB` 位号前缀，`CN2`/`CN3`/`USB2`/`USB4`/`USB5` 全被判成 `unknown`。

### 三轮修复（全部只降级、不放行）

1. **缺端接**（`src/engine/rules/termination.js`）
   - A/B 在「基名尾部已带极性词元、且去掉后仍命中白名单」时不再当极性（`CAN_A`/`CAN_B` 不受影响）；
   - 新增 `traceChain`：从差分对出发沿二端无源件穿透最多 4 跳，碰到连接器 / 未知类别器件 / 电阻
     即降级 `insufficient_evidence`；新增 `coverage.pairsDowngradedByChain`。
2. **分类器**（`src/engine/classify.js`）
   - 新增 `CN` / `USB` 连接器前缀；
   - 器件库强信号优先于位号前缀：3D 标题 `CONN-*`、型号/描述以类别词开头、描述含「连接器类型」、
     `N×M P` 排针写法。**判据必须锚定位置** —— 第一版「文本里出现连接器就判连接器」把负向测试里
     描述含「连接器」的合成 IC 判成连接器，negtest 掉到 27/29，收紧后恢复。
   - 关键纠正：泰山派 `U95` 是 **M.2 连接器**（描述写明、3D 标题 `CONN-SMD_`），此前被当成 IC，
     才得出「PCIe 板内 IC↔IC」的结论。分类修好后泰山派 confirmed 归零。
3. **去耦**（`src/engine/rules/decoupling.js`）
   - 板内无电源来源 → 降级：轨上没有连接器 / 电感 / 磁珠 / 二极管 / 晶体管 / 保险丝 / 开关供电，
     也未经二端电阻连到其它电源轨，且轨上 IC 数 < 2（`coverage.railsWithoutOnBoardSource`）；
   - 采样路径 → 降级：轨经采样电阻（器件库写明采样 / 分流电阻，或阻值 ≤ 0.1Ω）与另一条轨相连时，
     轨上的 IC 引脚可能是采样输入（INA226 的 `VIN+`/`VIN-`/`VBUS`）而非电源引脚
     （`coverage.railsDowngradedByShunt`）。**没有放宽到「任意非零电阻」**：10k 的 RC 滤波电阻隔离出去的
     电容仍必须判缺失，那是本规则最吃重的防漏报用例。

### 测试与评测

`test/rules_topology_only.test.js` 26 → 37 条断言（4 条旧去耦断言补上电源来源，新增 7 条，
其中一条明确锁住「串联电容后只接 IC 仍 confirmed」这条已知边界）。
全部自检：纯拓扑规则 37 / 负向 29 / 匹配器 23 / 增量 17 / 工具层 49 / 抽取 54 / vendor+bench 20，
`node eval/run_eval.js --strict` 通过（case1–4 召回 100%、FP 0，case1 仍是 0 结论 0 误报）。

### 50 块真实板的结果

2014 器件 / 1815 网络 / 202 条结论；15 块零结论。

| 类别 | 状态 | 条数 |
| --- | --- | --- |
| 跨电压域直连 | insufficient_evidence | 190 |
| 去耦不足 | confirmed | 5 |
| 去耦不足 | insufficient_evidence | 6 |
| 缺端接 | insufficient_evidence | 1 |
| 缺端接 | confirmed | **0** |

5 条去耦 confirmed 已逐条核实为事实成立（`+5V`/TL074、`VCC`/LM2904、`VCC`/XC6206 的 VIN、
`12V`/MP1584 的 VIN、`3V3`/HS96L03 —— 对应轨上确实一颗对地电容都没有）。
**这批数据只说明「规则在真板上不乱报」，不是召回率证据**：真实板没有人工 ground truth。

许可分布：GPL 3.0 ×32、Public Domain ×5、MIT ×4、CC BY-NC 3.0 ×3、CC BY-NC-SA 3.0 ×3、
CC BY-NC 4.0 ×1、LGPL 3.0 ×1、CC BY 3.0 ×1 —— 可作为入库候选的宽松许可板 10 块。

### 未决

- **板内 IC↔IC 直连仍判 confirmed**，而 LVDS / PCIe / DDR / USB 高速的接收端普遍内建端接；
  要区分「真缺端接」与「接收端内建」必须读手册，而这两条规则刻意不读手册。
- **`pinFunction` 只看引脚名**，分不清电源引脚与采样输入；没有采样电阻的采样路径仍可能误报。
- **真实板未做 ground truth 标注**，因此还不能给出真实工程上的召回率；5 条 confirmed 也只是
  「事实成立」，是否构成实际隐患需要硬件工程师判断。
- **跑测工具与拓扑产物未入库**；若要把真实板做成正式案例，需先解决许可与可复现性
  （拓扑只以 `topology.json` 形式入库，不放原工程文件）。
- **A/B 通道后缀修好后，真实 DDR 差分对仍不被检查**（配对逻辑不认通道后缀），属漏报而非误报。
