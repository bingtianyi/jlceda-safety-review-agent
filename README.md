# jlceda-safety-review-agent

基于嘉立创EDA CLI 的跨手册电气安全裕量审查 Agent。

> 参赛话题：`#嘉立创EDA AI生态热身赛` `#嘉立创EDA CLI API AI硬件开发工具生态热身赛`

## 这是什么

面向首板投板前的电气安全审查环节。现有 ERC 只能检查语法与连接性错误，查不出需要跨器件知识才能发现的隐患；本项目把工程的实际连接关系与器件手册中的额定值、降额曲线、安全工作区数据做联合推理，输出可逐条核验的审查报告。

**当前状态：进行中。** 已实现拓扑提取、评测骨架、四类隐患的完整闭环 ——
跨电压域直连（读手册）、去耦不足与缺端接（纯拓扑，不读手册）、
原理图↔PCB 一致性对账与去耦摆放距离（读 PCB 坐标，不读手册）——
以及增量复核（只报告改动影响面）、手册缺失的异常路径、对外的 Agent Skill 与工具集；
纯拓扑规则已在 50 块真实开源板上跑过并据此修掉三类误报（缺端接 confirmed 归零）；
PCB 阶段的两条规则已在真实工程上跑通（对账零差异、摆放距离零误报）；
其余隐患类别、修复补丁写回尚未实现；多模型横向评测已产出四家对比表。
详见「现有限制」与 `docs/devlog.md`。

## 核心设计：证据等级

本项目与通用大模型问答的根本差异是**结论必须绑定到可核验的证据**。证据分四级：

| 等级 | 含义 | 能否支撑 confirmed |
| --- | --- | --- |
| `verified` | 来自工程文件本身（网络名、引脚名、器件属性） | 是 |
| `extracted` | 来自器件手册，必须带页码/表格名 | 是 |
| `inferred` | 引擎推断（从型号猜功能、拿常见值补数字） | **否** |
| `unknown` | 取不到，是证据缺口而非证据 | **否** |

**只有 verified / extracted 能支撑 confirmed 结论。** 证据不足时输出 `insufficient_evidence`，
不猜、不用推测填补。这是评审逐条核验时最容易被验证的一点。

另外，`abs_max`（绝对最大额定值）与 `recommended`（推荐工作条件）严格区分、不得互相顶替 ——
混淆这两者会直接导致漏报或误报。实测已确认器件库属性里的 `Supply Voltage` 是推荐工作条件。

## 目标用户与场景

硬件工程师在原理图定稿、打样投板之前做最后一道安全审查，替代目前靠人工翻器件手册逐项核对的做法。

## 计划能力

1. **工程拓扑提取**：读取器件清单、引脚定义与网络连接，构建电源树与信号电压域图。
2. **手册参数抽取**：从器件 PDF 手册抽取绝对最大额定值、推荐工作条件、电容 DC-Bias 降额曲线、MOS 安全工作区边界与热阻参数。
3. **跨手册联合推理**：判定跨电压域直连、电源树时序冲突、电容直流偏置裕量不足、MOS 安全工作区越限、热降额不足、差分总线缺端接等隐患；每条结论给出涉事器件与网络、依据的手册条款与参数值、风险等级及修改建议。
4. **修复补丁与 Dry-Run 复核**：生成补丁后先输出 diff 预览，确认后写回工程并重跑 ERC；写回前后用 git 做快照，可回滚。
5. **多模型横向评测**：同一作品版本、同一组基准，切换模型厂商运行，输出召回率与误报数对比表。

## 环境要求

| 项目 | 要求 |
| --- | --- |
| 嘉立创EDA 专业版桌面客户端 | v4.1.70+（推荐 v4.1.118+）；浏览器版不支持 CLI |
| 实测验证版本 | JLCEDA Pro 4.1.128.eafc08c8 |
| 脚本运行环境 | Bash（Git Bash / WSL）或 Windows PowerShell |

## 安装步骤

审查与评测**纯离线运行，只需 Node.js**（实测 v22），不依赖嘉立创EDA 客户端：

```bash
git clone https://github.com/bingtianyi/jlceda-safety-review-agent.git
cd jlceda-safety-review-agent
# 无需 npm install —— 引擎与评测器只用 Node 内置模块
```

只有**重新导出拓扑**时才需要嘉立创EDA 专业版（见下文「从 EDA 导出拓扑」）；
只有**重新抽取手册参数**时才需要模型密钥与 PDF 文本工具（见下文「抽取手册参数」）。

## 运行命令

```bash
# 1. 匹配器自检（23 条断言，不过则不出报告）
node eval/selftest.js

# 2. 引擎负向测试（29 条断言，验证分数会随规则破坏而下降）
node eval/negtest.js

# 3. 抽取校验器自检（54 条断言，覆盖放行与各类拦截）
node test/datasheet_extract.test.js

# 3b. 增量审查与异常路径自检（17 条断言，重点是防漏报的负向验证）
node test/incremental.test.js

# 3c. Agent 工具层自检（49 条断言，重点是边界：越界路径、未声明参数、密钥脱敏）
node test/agent_tools.test.js

# 3d. 两条纯拓扑规则自检（37 条断言，重点是防误报：磁珠隔离、跳线等效、单端总线命名、
#     链路穿透、采样路径、板内无电源来源）
node test/rules_topology_only.test.js

# 3e. PCB 阶段自检：索引与工艺边界 28 条 / 原理图↔PCB 对账 17 条 /
#     去耦摆放距离 19 条（重点是「经验阈值不得支撑 confirmed」与 mil/mm 量级）
node test/pcb_index.test.js
node test/sch_pcb_sync.test.js
node test/decoupling_placement.test.js

# 4. 审查一个案例
node src/engine/review.js cases/case2-synthetic-cross-domain --out tmp/findings.json

# 4b. 增量审查：只报告相对基线改动影响到的部分
node src/engine/review.js cases/case3-incremental-missing-datasheet \
  --baseline cases/case2-synthetic-cross-domain --out tmp/findings-inc.json

# 4c. 通过工具层调用（Agent 用法，参数是结构化 JSON）
node src/agent/tools.js --list
node src/agent/tools.js call review_board \
  --json '{"caseDir":"cases/case2-synthetic-cross-domain"}'

# 5. 评测（findings + ground truth → 召回率/误报报告）
node eval/report.js cases/case2-synthetic-cross-domain --findings tmp/findings.json --out tmp/report

# 6. 一键跑全部案例
node eval/run_eval.js
```

### 抽取手册参数

模型在本项目中**只负责从手册里抽取参数值，不负责判断隐患** —— 判定由确定性规则完成。
因此换厂商只影响抽取覆盖率，不影响判定逻辑的可复现性。

```bash
# 查看可用厂商与密钥配置状态
node scripts/extract_datasheets.js --list-providers

# 设置密钥（只从环境变量读，仓库里不出现任何密钥）
export DASHSCOPE_API_KEY="你的密钥"

# 抽取（结果写入 <case-dir>/datasheets.json，review.js 会自动读取）
node scripts/extract_datasheets.js cases/case1-quickstart-baseline \
  --provider bailian-deepseek --klass ic,diode,transistor
```

产物 `datasheets.json` 记录 `generatedBy`（厂商 / 模型 / 时间）。
用 `--provider mock` 跑的是离线桩，**只验证管道、不产生真实参数，不得当作实测数据**。

抽取器对模型输出做六道机器校验，任何一道不过即拒绝该参数并记入 `rejected`：
参数名须在受控词表内、`parameterClass` 由词表决定、声称章节须与类别相符、
章节不得类别歧义、章节须真实存在于该页、**引用的原文必须真的出现在该页**（防幻觉）、
**单位量纲须与词表一致**（剥离 SI 词头后比对）。

> 单位量纲这道校验是实测后才补的：模型若把电压参数报成 `mA`，数值会被解析成 0.1，
> 而词表又把输出单位强制写成 `V` —— 一个 100V 的额定值变成 0.1V，规则直接漏报，
> 且产物看起来完全合法。这类错误原文回查拦不住：原文是真的，只是配错了单位。

**抽取结果不保证幂等。** 实测 `temperature=0` 下同一份手册两次运行，
个别参数一次被接受、一次因原文回查被拒。判定环节是确定性的，但 `datasheets.json`
一旦提交就是快照 —— 横向评测时必须固定同一份产物再比引擎，不能每次重抽。

**推理模型需要足够的输出预算。** 默认 `--max-tokens 16384`；预算不足时正文返回空串、
`finish_reason=length`，抽取器会明确报"预算耗尽"而不是伪装成格式错。

抽取与校验本身不依赖模型密钥，可离线验证：

```bash
node test/datasheet_extract.test.js
```

### 从 EDA 导出拓扑

需要嘉立创EDA 专业版已启动且 CLI 可桥接（`lceda-pro doctor` 显示 `connected: true`）：

```bash
EXE="/path/to/lceda-pro/lceda-pro.exe"
"$EXE" open --path <工程.eprj2>          # 返回 session id
"$EXE" invoke --session <id> \
  --code-file scripts/extract_topology.js \
  --args '{"outPath":"<绝对路径>/topology.json"}'
```

**前置条件**：必须先激活图页（`openDocument` → `waitForDocumentReady` → `waitForAllDocsConsistent`），
否则 `getNetlistFile` 会**静默返回 undefined**。`extract_topology.js` 已内置该流程。

## 测试案例

| 案例 | 来源 | 用途 | 实测结果 |
| --- | --- | --- | --- |
| case1 | 官方示例工程_快速入门（波形变换电路） | 误报基线 | 0 结论 / 0 误报；GT 已人工确认（0 隐患） |
| case2 | **合成拓扑**（`scripts/make_synthetic_case.js` 生成） | 跨电压域召回基准 | 召回 100%、精确 100%、依据可核验 100% |
| case3 | **合成拓扑**（`scripts/make_case3.js` 从 case2 派生） | 增量与异常 | 增量报告 2 条、升级 0 条；未改动的 `SIG_TO_3V3` 不出现在报告里；手册缺失的 U4 报依据不足 |
| case4 | **合成拓扑**（`scripts/make_case4.js` 生成） | 两条纯拓扑规则的召回基准 | 召回 100%、零误报；CAN 链路出板那条按预期报依据不足而非 confirmed |

**case2 / case3 / case4 是合成案例，不是真实工程**，器件型号 `SYN-*` 为虚构。它们存在的唯一目的是验证规则逻辑 ——
因为 case1 实测不存在跨电压域连接，只能测误报、测不了召回。
真实隐患板需自行绘制，尚未完成（见「现有限制」）。

### 两条纯拓扑规则：只判「完全没有」，不判「够不够」

去耦不足与缺端接都不读手册 —— 它们的证据全部来自工程拓扑（网络连接、器件位号、器件库属性），
等级 `verified`，评审打开原理图即可核验。测试里专门断言这两条规则的证据链里不得出现 `datasheet`。

但它们只覆盖拓扑上可判定的**最强情形**，这条边界必须说清楚：

| 规则 | 判什么 | 不判什么（需要手册或布局，原理图里没有） |
| --- | --- | --- |
| 去耦不足 | 该电源轨上有 IC 电源引脚，却**一颗对地电容都没有** | 容量够不够、摆得够不够近 |
| 缺端接 | 差分对上**一颗端接电阻都没有**，且链路完全在板内 | 阻值选得对不对、摆在哪里 |

「有效去耦」的判据里有一个容易漏的方向：**磁珠 / 电感 / 非零电阻隔离出去的电容不算本轨去耦** ——
它们的作用正是隔离两侧，下游的电容服务不了上游的引脚。0Ω 跳线则相反，电气上等同导线，视同同网络。

缺端接的降级阀是这条规则最吃重的地方：**链路上有连接器引脚时报依据不足，而不是 confirmed**。
CAN 中间节点本来就不装终端电阻，报 confirmed 就是误报；而误报会让人不再相信报告。
`case4` 的 `expected.insufficient` 把这条约束做成了报告里机器核对的「预期核对」项。

差分对只按网络名识别，且基名必须命中必须端接的总线白名单、不得命中单端总线黑名单 ——
`SPI_CLK_P` / `SPI_CLK_N` 的基名同样含 `CLK`，但 SPI 时钟是单端的，成对只是命名巧合。

2026-12-24 在 50 块真实开源板上跑测后，这条边界又补了三道降级阀（全部**只降级、不放行**）：

- **链路穿透**：差分对的两条网络上只有「源端 + 串联电容」时，电容另一端才接着电阻、IC 与连接器。
  规则沿二端无源件穿透最多 4 跳，碰到连接器 / 类别无法识别的器件 / 电阻即降级为依据不足 ——
  真板上 HDMI、PCIe、USB3 的差分对全是这种结构，旧实现只看本网络，报出 17 条 confirmed 误报。
- **板内无电源来源**：电源轨上没有连接器 / 电感 / 磁珠 / 二极管 / 晶体管供电，也未经二端电阻与其它
  电源轨相连，且轨上 IC 数 < 2 时，电源与去耦可能由板外或其它图页提供 → 降级为依据不足。
- **采样路径**：电源轨经采样电阻（器件库写明采样 / 分流电阻，或阻值 ≤ 0.1Ω）与另一条轨相连时，
  轨上的 IC 引脚可能是采样输入（INA226 的 `VIN+` / `VIN-` / `VBUS`）而非电源引脚 → 降级为依据不足。

同时修了两处判定前提：

- **A/B 不再无条件当极性**：基名尾部已带极性词元、且去掉后仍命中白名单时，A/B 是通道或分段后缀
  （真板 DDR 时钟叫 `DDR_CH0_CLKP_A` / `DDR_CH0_CLKN_A`，旧实现把同一极性的两路配成一对）。
- **器件库类别优先于位号前缀**：器件库明确声明是连接器 / 排针 / 变压器时以器件库为准
  （真板上电源插座与 2x17P 排针都被命名为 `U`）。判据必须锚定位置 —— 只在文本里**提到**「连接器」
  不算，否则会把描述里带这个词的 IC 判错。

### PCB 阶段：两条只读工程文件的规则

原理图定稿后、投板前还有两件事是 ERC 与 DRC 各自都查不出的，本项目用 PCB 拓扑补上：

| 规则 | 判什么 | 结论强度 |
| --- | --- | --- |
| 原理图↔PCB 一致性对账（`sch_pcb_mismatch`） | 两侧的器件集合、引脚↔焊盘映射、实名网络连接是否一致 | 可 `confirmed` |
| 去耦摆放距离（`decoupling_placement_far`） | IC 电源引脚到该轨最近对地电容的直线距离是否超出经验范围 | **永远只能 `insufficient_evidence`** |

**对账规则的第一道闸是「两侧必须确实是同一块板」。** 2026-12-24 实测踩过这个坑：
多板工程里原理图导出若取了"工程第一个图页"，会拿到**另一块板**的网表（59 器件 vs PCB 81 器件），
直接对账产出上百条假差异。因此先校验工程 UUID 与图页交集，对不上就只报一条「无法对账」。
第二道闸是**匿名网络不按名字比**：`$1Nxxxx` 的编号在两次导出间会漂移，
只有两侧都是实名网络且名字不同才判不一致。

**摆放距离规则刻意不给 confirmed。** 有效去耦半径是工程经验值（约 3–5 mm），
不是任何手册里的参数；它实际取决于回路电感、层叠结构与电容的 ESL/ESR，本项目不做 SI/PI 仿真。
因此规则只把「实测距离 + 阈值 + 阈值来源」摆出来，阈值那条证据固定为 `inferred`，
`weakestLevel` 必然低于 `extracted` —— 结论等级是被证据模型**结构性挡住**的，不靠调用方自觉。
`test/decoupling_placement.test.js` 的第一条断言就是「任何距离下都不得出现 confirmed」。

距离只量**直线**，不量走线长度（走线长度要沿铜皮追踪，本项目的 tracks 是分段图元，没有可靠的连通重建）。
直线距离系统性低估实际回路长度，方向是保守的 —— 会少报，不会多报。

### 电源轨识别：漏认一条轨 = 整条轨上的检查全部不执行

2026-12-25 在 50 块语料上扫出 13 种「看着是电源轨、却没被识别」的网络名，
其中 `+3V3` 出现 4 次、`VEE` 出现 4 次。漏识别不是少报一条，而是这条轨上的
去耦、跨压、端接检查**全部不执行** —— 属于系统性漏检。

补进去的只有语义无歧义的写法（`+3V3` / `+5VCC` / `+7.5VCC` / `+3V3VCC` / `+VIN` / `VEE` / `VUSB`）。
语料里同时出现的 `VCM` / `VSA` / `VSB` / `VSC` / `VBIN` / `+5VKEY` **故意不加** ——
它们是共模电压、电机相采样一类的信号名，把信号网当电源轨会制造新的误报。
**宁可少认一条轨，不可认错一条轨。**

改动后在同一批语料上复跑：新增 1 条 confirmed（LM2904 的 `VEE` 轨确实没有任何对地电容，
逐条核过网表属实）、新增 6 条跨压提示（3.3V MCU 对 5V 蓝牙模块的 `BLE_EN` / `USART2_TX` 等接口，
此前因 `+3V3` 不被识别而完全隐形），**没有任何一条既有结论消失**。

### 增量复核：改一处，只看一处

原理图改动是常态，全量重审会让真正要看的那一条被旧结论淹没。
`--baseline` 给出基线案例后，引擎只报告本轮改动影响到的部分：

```bash
node src/engine/review.js cases/case3-incremental-missing-datasheet \
  --baseline cases/case2-synthetic-cross-domain
```

影响面包含四类：网络引脚集合变化、器件增删改、手册参数变化、
**电源轨电压变化**（最后一种最隐蔽 —— 信号网络一个引脚都没动，但供电轨电压变了，
跨域结论就可能翻转）。

**设计上的关键取舍：规则永远在完整拓扑上跑，影响面只用于分区。**
这样影响面判错的后果是"多报几条"，而不是"漏报"——
安全审查里漏报比冗余严重得多。在此之上还有一道保险：
未受影响范围内的结论会与基线**逐条比对签名**，不一致就升级为 `escalated` 重新报出来。
`test/incremental.test.js` 里人为清空影响面，验证新结论确实被升级、而未变化的结论不被误升级。

`case3` 同时验证异常路径：U4 刻意不提供手册参数，引擎必须报「依据不足」并点名缺的是
`U4.3 绝对最大输入电压`，不得用网络名、常见值或器件库推荐工作条件顶替。

### 负向测试为什么必要

case2 的 ground truth 与引擎规则由同一人构造，100% 召回存在「自己考自己」的风险。
`eval/negtest.js` 故意破坏规则的关键环节，验证评测分数确实下降。

**第一部分：跨电压域（case2）**

| 破坏方式 | 期望 | 实测 |
| --- | --- | --- |
| 删除手册参数 | 不得输出 confirmed，应报依据不足 | 通过 |
| 把输入上限放宽到 5.5V | 不再报隐患 | 通过 |
| 把 `3V3` 轨改名为 `VCC` | 电压未知，不得输出 confirmed | 通过 |
| 清空引脚名 | 方向未知，不得输出 confirmed | 通过 |
| 让两器件同域 | 不应报跨域隐患 | 通过 |

**第二部分：两条纯拓扑规则（case4）**

| 破坏方式 | 期望 | 实测 |
| --- | --- | --- |
| 给 `3V3` 轨补一颗对地电容 | 不再报去耦缺失，召回降到 50% | 通过 |
| 给 LVDS 对补一颗跨接电阻 | 不再报缺端接，召回降到 50% | 通过 |
| 把 `LVDS_0P/N` 改名为 `SIG_A/B` | 白名单失效，缺端接不再被识别 | 通过 |
| 把 `VDD` 改名为 `P1` | 电源引脚识别失效，去耦规则不适用 | 通过 |
| 把出板连接器换成本板节点 | 降级阀不再触发，CAN 变成 confirmed，误报上升 | 通过 |

**为什么必须分两部分**：第一部分那几条「破坏手册 → confirmed 归零」在 case2 上成立，
是因为 case2 恰好不含纯拓扑隐患，**不是因为所有规则都依赖手册**。
去耦不足与缺端接是故意不读手册的，拿同一套破坏去考它们，一条都不会降分。
所以第二部分按它们自己的失效方式破坏。

29 条断言全过，说明评测链路在真正判定，而不是「引擎输出什么都说对」。

## Agent Skill 与工具集

模型不直接拼 CLI 参数 —— 这不是风格偏好，而是安全边界：CLI 参数拼错一个引号就可能变成另一条命令，
而嘉立创的 `invoke --code-file` 一旦允许模型指定脚本路径，等于允许它在宿主客户端里执行任意代码。

因此工具层（`src/agent/`）给出三条硬规则：

1. **没有通用命令执行工具。** 工具名是枚举，参数是封闭 schema（`additionalProperties: false`），
   未声明的参数一律拒绝，而不是静默忽略 —— 忽略会让模型以为自己的参数生效了。
2. **命令行由代码拼装。** 需要子进程的两个工具（导出拓扑、抽取手册）脚本路径写死在代码里，
   模型只能给结构化参数；子进程一律 `execFile`，不启用 shell。
3. **路径必须落在本仓库内。** `src/agent/sandbox.js` 拒绝越界、`.git` 与符号链接逃逸。
   这是「不读取其他项目文件」这条约束的可执行形式 —— 靠提示词自觉是约束不住的。

| 工具 | 用途 | 写文件 |
| --- | --- | --- |
| `list_cases` | 案例清单、数据齐备情况、GT 确认状态 | 否 |
| `describe_rules` | 隐患类别全表 + 已实现哪些 | 否 |
| `inspect_topology` | 读拓扑（summary / components / nets / pins） | 否 |
| `review_board` | 跑审查规则，`baseline` 走增量 | 仅 `saveFindings=true` |
| `trace_finding` | 把一条结论追溯到证据链、引脚、网络与手册条目 | 否 |
| `evaluate_case` | 内存中评测召回率 / 误报 / 依据可核验率 | 否 |
| `export_topology` | 从 EDA 导出拓扑（默认只规划不执行） | `execute=true` 时 |
| `extract_datasheets` | 抽取手册参数（需 `confirm=true`） | 是 |

```bash
node src/agent/tools.js --list          # 工具清单
node src/agent/tools.js --schema        # 全部入参 schema
node src/agent/tools.js --write-schema  # 重新生成 skill/tools.json

# 追溯一条结论：返回证据链 + 每条证据「怎么核验」+ 拓扑原始记录 + 手册条目
node src/agent/tools.js call trace_finding \
  --json '{"caseDir":"cases/case2-synthetic-cross-domain","findingId":"F1"}'
```

`skill/SKILL.md` 是给模型看的操作规范（能力边界、五条硬约束、推荐工作流、汇报规范）；
`skill/tools.json` 是工具清单，条目形状与 MCP `tools/list` 一致（`name` / `description` / `inputSchema`）。
清单由 `--write-schema` 生成、不含时间戳，因此可以被测试逐字节比对，防止与代码漂移。

工具层刻意**不提供写回工程的入口**：修复补丁与 Dry-Run 尚未实现，
与其暴露一个没验证过的写回能力，不如先不给。

## 目录结构

```
src/engine/   审查引擎
  evidence.js         证据等级模型
  classify.js         器件分类（单一事实来源）
  rails.js            电源轨与电压域推断
  knowledge.js        器件知识库（区分 abs_max / recommended）
  incremental.js      增量影响面计算与基线一致性校验
  rules/              隐患规则（3 类：cross_domain / decoupling / termination）
  review.js           主流程与 CLI（全量 / 增量）
src/agent/     Agent 工具层
  tools.js            8 个工具 + 调度入口 + 清单生成
  schema.js           入参校验（JSON Schema 最小子集，零依赖）
  sandbox.js          路径沙箱
src/datasheet/ 手册参数抽取
  vocabulary.js       受控参数词表（parameterClass 由词表固定）
  totext.js           PDF → 分页文本（保留页码供溯源）
  extract.js          模型抽取 + 六道机器校验 + 分块
src/llm/      厂商无关的模型调用层（零依赖，密钥只从环境变量读）
src/topology/ 离线拓扑分析
skill/        Agent Skill 规范（SKILL.md）与工具清单（tools.json）
eval/         评测器：匹配器 / 报告 / 自检 / 负向测试
test/         抽取校验器 / 增量 / 工具层 / 纯拓扑规则自检与手册分页 fixture
cases/        测试案例（topology.json + ground_truth.json + datasheets.json）
datasheets/   手册参数格式说明
scripts/      EDA 交互脚本 + 手册抽取 CLI + 合成案例生成（case2 / case3 / case4）
docs/         API 地图、目标验收表、开发记录
```

## 现有限制

如实列出未完成项：

- **实现了 3 类隐患**：跨电压域直连（读手册）、去耦不足与缺端接（纯拓扑）。
  taxonomy 里其余 5 类（超绝对最大额定值、电源时序冲突、电容 DC-Bias、SOA、热降额）尚未实现。
  后两类纯拓扑规则**只判「完全没有」**：容量够不够、摆得够不够近、阻值对不对，都需要手册或布局信息，
  本项目拿不到，一律不判也不猜（见「两条纯拓扑规则」一节）。
- **手册抽取已用真实模型实测**（`deepseek-v4.1-flash-1017`，3 个 TI 器件）：
  D1 接受 10/10；U4 从 3 条提升到 13 条；U3 首次从真实手册抽到
  `input_voltage_abs_max = ±15V`。实测暴露并修复了四个缺陷（推理模型 token 预算耗尽、
  单位量纲未校验、`value`/`unit` 错配、文本层 MIN/MAX 合并列）。
  **但只覆盖一家厂商、三个器件**，抽取覆盖率与准确率的统计意义不足。
- **多厂商横向评测已产出对比表**（`eval/model_bench.js`），四家均由阿里云百炼同一端点托管。
  另有两类不可用如实记录：额度耗尽（403）与产品未开通（400）。

  | 模型 | 厂商 | 方向已判 | 手册补上 | abs_max | 平均耗时 |
  | --- | --- | --- | --- | --- | --- |
  | `deepseek-v4.1-flash-1017` | DeepSeek | 32/36 | 10 | 24 | **52.4s** |
  | `qwen3.8-flash` | 通义千问 | 32/36 | 10 | 24 | 178.1s |
  | `kimi-k3` | 月之暗面 Kimi | 32/36 | 10 | 15 | 175.9s |
  | `glm-5.4` | 智谱 GLM | 27/36 | 5 | 8 | 201.0s |

  指标是**端到端**的：把抽取产物喂给真实的知识库与 `pinFunction`，
  统计方向可判定的引脚数 —— 不按参数名计数，那样测的是"模型报了什么"
  而不是"规则能不能用上"。DeepSeek 快 3.4 倍且质量不逊；
  `input_voltage_abs_max=±15V` 只有 DeepSeek 与 Qwen 抽到。
- **case2 / case3 / case4 是合成拓扑**，真实隐患板需自行绘制（不使用任何非公开资料）。
  case2 在 2026-12-23 补了两颗对地电容（`C1` 接 `3V3`、`C2` 接 `1V8`）—— 起因是新增的去耦规则
  在它上面报了两条**并非误报**的「去耦缺失」（这块合成板原本一颗电容都没有）。
  补电容是为了让跨电压域基准不被夹具自身的缺陷搅浑，隐患数与 ground truth 语义都没变；
  去耦规则的召回改由 case4 负责。经过记在 `scripts/make_synthetic_case.js` 的文件头与 `docs/devlog.md`。
- **两条纯拓扑规则已在 50 块真实开源板上跑过**（2026-12-24，嘉立创开源广场的公开工程，
  2014 器件 / 1815 网络，来源与许可见 `docs/devlog.md`）。这一轮真实板首先暴露的是**误报**，
  并据此加了三道降级阀（详见「两条纯拓扑规则」一节与 devlog）：
  ① 差分对链路穿透二端无源件后若碰到连接器 / 未知类别器件 / 电阻，降级为依据不足；
  ② 电源轨在板内没有电源来源（无连接器 / 电感 / 二极管 / 晶体管供电，也未与其它轨相连）时降级；
  ③ 电源轨经采样电阻与另一条轨相连（电流检测路径）时降级。
  修完后 50 块板的结论分布：跨压直连依据不足 190、去耦 confirmed 5、去耦依据不足 6、
  缺端接依据不足 1、**缺端接 confirmed 0**；5 条去耦 confirmed 已逐条核实为事实成立
  （对应轨上确实一颗对地电容都没有），**尚未做人工 ground truth 标注**，因此这批数据只说明
  「规则在真板上不乱报」，还不能当作召回率证据。跑测工具是临时脚本，未入库。
- **缺端接只认网络名与总线白名单**：命名不规范的差分对（如不带极性词元的名字）会被漏掉，
  白名单外的总线一律不判。这是为避免误报做的保守取舍，不是能力已覆盖。
  另有一条已知边界：**板内 IC↔IC 直连仍会判 confirmed**，而 LVDS / PCIe / DDR / USB 高速的
  接收端普遍内建端接 —— 纯拓扑分不清「真缺端接」与「接收端内建」，要区分必须读手册。
- **`pinFunction` 只看引脚名，分不清电源引脚与采样输入**：电流监测 IC（如 INA226）的
  `VIN+` / `VIN-` / `VBUS` 会被当成电源引脚。当前靠「轨经采样电阻与另一条轨相连 → 降级」
  兜住，没有采样电阻的采样路径仍可能误报。
- **case1 的 ground truth 已人工确认**（`review.status = approved`，0 隐患），
  「0 结论 / 0 误报」可作为正式误报基线。三个疑点的核对记录与定性结论保留在
  `cases/case1-quickstart-baseline/ground_truth.json` 的 `openQuestions` 里：
  U3 未使用通道悬空判为范围外；轨电压未知但本板跨域结论恒为 0；C6/C8 额定 250V 属裕量充裕。
- **增量复核已实现**（`src/engine/incremental.js`），但只在合成案例上验证过：
  真实工程的多处同时改动、跨图页改动尚未实测。
- **修复补丁与 Dry-Run 写回未实现**，当前引擎只读、不写回工程；工具层也刻意不暴露写回入口。
- **工具层只在本地以 CLI 形式验证过**（`node src/agent/tools.js call ...`），
  尚未在真实 Agent 宿主里做过端到端挂载；`skill/tools.json` 的条目形状与 MCP `tools/list` 一致，
  但没有实测过 MCP 客户端的加载。`export_topology` 的 `execute=true` 分支只验证了
  「CLI 不存在时给出结构化错误」，真实 EDA 会话下的执行未在工具层回归。
- `ONLINE` 模式下工程不落盘为 `.eprj3`，测试工程以导出的 `topology.json` 形式入库。
- 词表精度待改进：`forward_current_abs_max` 同时涵盖 `IF`（DC 正向电流）与 `IO`（平均整流电流），
  实测 1N4148 两者分别是 300 mA 与 200 mA。当前靠 `verbatim` / `conditions` 字段可辨识，
  严格说应拆为两个参数。

## 已知的环境坑（实测）

- `invoke` 返回的 `ok:true` 只表示代码已执行，业务结果必须在源码内自行校验并在不成立时抛出。
- Windows 命令行长度上限约 32 KB，超长 `--code` 会在进程启动阶段失败且不返回 JSON，大脚本须改用 `--code-file`。
- `invoke --timeout` 默认 60 000 ms，超时后代码不会被中断，迟到结果会被丢弃。
- `.eprj3` 与编辑器双向同步：编辑器保存立即落盘，直接改磁盘文件编辑器会自动重载。
- PowerShell 无法直接捕获该程序的 stdout，需使用管道或 `Start-Process -RedirectStandardOutput`。

## 许可证

本项目以 [Apache License 2.0](LICENSE) 开源，Copyright 2026 bingtianyi。
