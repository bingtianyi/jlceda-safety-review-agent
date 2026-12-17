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

