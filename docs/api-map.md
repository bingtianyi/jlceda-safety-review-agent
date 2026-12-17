# API 地图（已核实）

核实方式：本机 `lceda-pro doc api` 与 `--help` 实测输出。
核实版本：**JLCEDA Pro 4.1.128.eafc08c8**。
文档可能随客户端版本变化，**以本机 `--help` / `doc` 输出为准**；改动前重新核实。

## 1. 命令面

```
activate / open / stop / doctor
session list | close | abort
mode switch | query
invoke / functions
doc api | external | format
format validate
全局：--search <关键词>、--mcp stdio|http
```

- `doc api` / `doc format` / `format validate` / `doctor` **不需要编辑器运行**。
- 其余命令通过本地桥接与编辑器窗口通信，需要编辑器已启动。
- `--search` 结果上限 50 条，`total` 才是真实数量；需用类名前缀（`SCH_` / `PCB_` / `DMT_`）收窄。

## 2. 会话与调用

| 概念 | 说明 |
| --- | --- |
| 桥接服务 | 客户端进程提供的本地服务；`doctor` 的 `value.endpoint` 为端点标识，**不要硬编码** |
| 会话 | 一个编辑器窗口 = 一个会话；`open` 返回 `value.sessionId` |
| 调用 | `invoke --session <id> --code-file <file>`，源码是 **async 函数体**，用 `return` / `await` |
| 参数 | `--args` 必须是 JSON **对象**，在源码内以 `__CLI__.args` 读取 |
| 超时 | `--timeout` 默认 60000 ms，上限 86400000；超时后**代码不会中断**，迟到结果被丢弃 |

**`invoke` 的 `ok:true` 只表示代码执行过，不代表业务成功。** 必须在源码内自校验并 `throw`。

## 3. 源数据接口（Source API）

原理图侧成熟；**PCB / DMT 源数据为 alpha**，方法可能未下发到 `doc api`，需运行时探测。

| 类 | callPath | 方法 |
| --- | --- | --- |
| `SCH_SourceDocument` | `sch_SourceDocument` | `getFunctionGroups`、`transformFunctionGroup`、`removeFunctionGroup`、`getPersistState`[beta]、`waitForPersistReady`[beta] |
| `SCH_SourcePrimitiveComponent` | `sch_SourcePrimitiveComponent` | `add`、`addNetFlag`、`update`、`updateAttribute`、`replace`、`remove`、`removeNetFlag`、`get`；beta：`addCbbSymbolFromFile`、`addCbbCircuitFromFile` |
| `SCH_SourcePrimitiveWire` | `sch_SourcePrimitiveWire` | `add`、`remove`、`removePinWires` |
| `SCH_SourcePrimitiveAttribute` | `sch_SourcePrimitiveAttribute` | `addNetLabel`、`updateNetLabel`、`removeNetLabel` |
| `SCH_SourcePin` | `sch_SourcePin` | `getGeometry`、`setNoConnect` |

### 寻址三段（必须同时携带）

`ISCH_SourceIdentity`：`projectId`（工程 UUID）、`schematicName`（工程内唯一）、`pageName`（原理图内唯一）。
源数据接口**不存在「当前图页」隐式上下文**，目标图页不必是当前激活标签页。

获取方式：

```javascript
const projectId = (await eda.dmt_Project.getCurrentProjectInfo()).uuid;
const schematics = await eda.dmt_Schematic.getAllSchematicsInfo();  // [{ name, page: [{ name }] }]
```

### 两条独立的等待屏障

| 需求 | 调用 | 备注 |
| --- | --- | --- |
| 磁盘文件最新（关工程 / 换会话 / 交付 / 其它进程读 `.eprj3`） | `sch_SourceDocument.waitForPersistReady({ projectId, docIds?, timeoutMs? })` | 仅文件夹（`.eprj3`）工程；云工程返回 `{ notApplicable: true }` 视为成功。默认 30000，上限 120000。错误码 `PERSIST_TIMEOUT` / `PERSIST_FAILED` / `INTERNAL_ERROR` |
| 画布与读模型最新（网表 / DRC / 区域查询 / 飞线） | `sch_Document.waitForAllDocsConsistent({ timeoutMs? })` | 默认 60000。**仅在原理图编辑器激活时可用**，否则返回 `ok:false, timeout:false` 且耗时为 0（不可用，不是超时） |
| 工程树最新（创建 / 改名 / 删除 / 移动后） | `dmt_Project.waitForReady(projectUuid?, timeoutMs?)` | 默认 60000 |
| 画布文档已加载 | `dmt_EditorControl.waitForDocumentReady(documentUuidOrTabId, timeoutMs?)` | 懒加载标签页需先激活 |

`sch_SourceDocument.getPersistState({ projectId })` 是快速快照：`pendingDocs` 非空或 `pendingManifest` 为真即表示仍在落盘。

### 写入是字面量

- 不吸附、不合并、不清理已有几何。
- 导线端点必须**完全重合**才连接；导线只是经过引脚不算连接；交叉默认不连接；线段必须水平或垂直。
- `properties` 里**不要传**内部键（`Symbol`、`Device`、`Footprint`、`Unique ID` 等），会被拒绝（`PARAM_INVALID`）。

## 4. 关键数据结构

### 器件

`ISCH_SourcePrimitiveComponentDetail`：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `primitiveId` | string | 图元 ID |
| `designator` | string | 位号 |
| `x` / `y` | number | 锚点坐标 |
| `rotation` | number | 旋转角度（逆时针为正，角度制） |
| `mirror` | boolean | 是否镜像 |
| `subPartName` | string | 多 Part 器件的部件标识 |
| `properties` | `{ [key: string]: string }` | 业务属性键值表 |
| `pins` | `Array<ISCH_SourcePrimitiveComponentPinItem>` | 引脚属性列表 |

`ISCH_SourcePrimitiveComponentPinItem`：`pinId`（形如 `<器件图元 ID>-<模板引脚 ID>`，可直接作为 `removePinWires` 的入参）、`pinNumber`、`pinName`、`x`、`y`。

查询入参 `ISCH_SourcePrimitiveComponentGetOptions` = `ISCH_SourceIdentity` + `primitiveId` / `designator` **二选一**（同时给 → `PARAM_CONFLICT`；都不给 → `PARAM_REQUIRED`）。**单次只查一个器件。**

### 网表

`ISCH_SourceNetlistNet`：`name`（网络名称）、`pins`（`Array<ISCH_SourceNetlistNetPin>`）、`netFlags`。
`ISCH_SourceNetlistNetPin`：`primitiveId`（器件图元 ID）、`designator`（位号）、`pinNumber`（引脚号）。
`ISCH_SourceNetlistRegionResult`：`nets` 数组。**只返回至少有一个连接点落在区域内的网络**，网络内引脚可在区域外，按网络返回不裁切。

区域网表查询入参 = `ISCH_SourceIdentity` + `region`。
`ISCH_SourceRegion`：`minX` / `minY` / `maxX` / `maxY`，轴对齐矩形，原理图单位 **10 mil**；`minX >= maxX` 或 `minY >= maxY` 视为空区域。

> 区域网表查询方法未在 `doc api` 中索引到所属类（接口类型存在），需运行时探测。

### 网表导出

- `SCH_Netlist.getNetlist(type?)` — **已废弃**，请用 `SCH_ManufactureData.getNetlistFile`。
- `SCH_ManufactureData.getNetlistFile({ fileName?, netlistType? })` → `File | undefined`。[beta]
  - **依赖画布计算**：Source 写入后必须先 `waitForAllDocsConsistent`，否则可能导出旧网表。
  - `netlistType` 必须传枚举**值**：`'Allegro'` / `'PADS'` / `'Protel2'` / `'JLCEDA'` / `'EasyEDA'` / `'DISA'` / `'DSNET'`。传枚举成员名（如 `'JLCEDA_PRO'`）会抛 `SYS_ApiError`（`INVALID_PARAM`），不会静默返回空。
  - 默认 `JLCEDA` 返回 JSON，**连接关系在 `components[].pins` 里，没有顶层 `nets` 字段**；要按网络分组的文本网表须显式传 `Protel2`。两者字段集合不同，不能当同一份数据解析。

`SCH_ManufactureData` 其它方法（均 beta）：`getBomFile`、`getSimulationNetlistFile`、`getExportDocumentFile`、`getPngFile`、`getSvgFile`、`getAltiumDesignerFile`、`getDisaSymbolFile`、`getBomTemplates`、`uploadBomTemplateFile`、`getBomTemplateFile`、`deleteBomTemplate`、`getAssemblyVariantsConfigs`、`placeComponentsOrder`、`placeSmtComponentsOrder`、`getComponentsOrderUrl`、`getSmtComponentsOrderUrl`。

### 业务层 DRC

`ISCH_SourceDrcCheckResult`、`ISCH_SourceDrcViolation`（所属类未在 `doc api` 索引到，运行时探测）。

### 网表对比

`SYS_Tool.netlistComparison`，差异项类型 `ISYS_ToolNetlistComparisonItem`。可用于改版后的等价性核验。

## 5. 工程与文件

`DMT_Project`（`dmt_Project`）：`getCurrentProjectInfo`、`getProjectInfo`、`getAllProjectsUuid`、`openProject`、`createProject`[beta]、`waitForReady`[beta]、`getReadyState`[beta]、`moveProjectToFolder`、`modifyProjectFriendlyName`、`modifyProjectDescription`、`deleteProject` 等。

`DMT_Schematic`（`dmt_Schematic`）：`getAllSchematicsInfo`、`getAllSchematicPagesInfo`、`getCurrentSchematicInfo`、`getCurrentSchematicPageInfo`、`getSchematicInfo`、`getSchematicPageInfo`，以及 `createSchematic` / `createSchematicPage` / `modifySchematicName` / `modifySchematicPageName` / `copySchematic` / `copySchematicPage` / `deleteSchematic` / `deleteSchematicPage` / `reorderSchematicPages`（均 beta）。

`SYS_FileSystem`（`sys_FileSystem`）：`getProjectsPaths`、`getEdaPath`、`getDocumentsPath`、`getLibrariesPaths`、`saveFileToFileSystem(uri, fileData, fileName?)`、`readFileFromFileSystem`、`listFilesOfFileSystem`、`existsPathInFileSystem`、`createDirectoryInFileSystem`、`deleteFileInFileSystem`、`saveFile`、`createObjectURL`、`revokeObjectURL`。

**写入只能落在 `getProjectsPaths()` 返回的工程根目录及其子目录内**，越界会被拒绝或不可见。

## 6. 文件格式（V3）

- `epro2`：V3 及以上的工程归档，zip。
- `eprj2`：离线客户端默认存储格式，SQLite，V3 数据。**不要绕过客户端直接改**。
- `eprj`：V2 及以下，SQLite 旧格式，V3 客户端打开时自动升级为 `eprj2`。
- **`eprj3`**：`epro2` 的解包形式，拆成独立文件直接存盘，便于 Git 与第三方工具读写，是后续主推格式。

V3 要点：

- 所有数据存为**日志文档**，每个文档首条记录是 `DOCTYPE` 文件头（`SCH_PAGE` / `PCB` / `SYMBOL` / `FOOTPRINT` / `DEVICE`）。
- 每行是 `||` 拼接的两个 JSON：外层 `{ "type", "id", "ticket" }` 用于最终一致性，内层是原子 key-value。
- 增删改都**追加**记录；`type` + `id` 相同时保留 `ticket` 更大者；`ticket` 也相同则保留文档头 `client` 更小者。
- 删除：内层数据置空（`||""`），或整文档追加 `DELETE_DOC`。已删记录仍留在日志里（克隆工程可去除）。
- 键名驼峰；旋转逆时针为正、角度制；坐标与长度：原理图文档用 `10 mil`，PCB 文档用 `mil`；颜色 `"#RRGGBB"`，`""` 为全透明；布尔用 `1` / `0`。

### 离线校验

`format validate --file <path> [--lenient] [--no-schema] [--max-problems N]`

- 校验完整 eprj3 源文本（`.esch2` / `.epcb2` / `.epan2`）：结构、JSON、文档头、必填字段、跨图元引用与分组。
- **不需要会话**，可作为写入门禁（`--fail-on-problem`）。
- **校验结果是嵌套的**：顶层 `ok` 可能为 `true` 而 `value.ok` 为 `false`，必须检查 `value.ok` / `value.summary` / `value.problems`。
- `--lenient` 把缺失必填字段降级为警告，仅用于旧版编辑器文件。

## 7. 版本门槛

| 能力 | 起始版本 | 本机 4.1.128 |
| --- | --- | --- |
| CLI | v4.1.70 | 满足 |
| `DMT_Project.waitForReady`、`DMT_EditorControl.waitForDocumentReady` | v4.1.79 | 满足 |
| 原理图 `SCH_Source*` 增改接口 | v4.1.83 | 满足 |
| `SCH_SourcePin.getGeometry` | v4.1.91 | 满足 |
| `SCH_SourceDocument.waitForPersistReady` / `getPersistState` | v4.1.106 | 满足 |
| `SCH_Document.waitForAllDocsConsistent` | v4.1.118 | 满足 |

## 8. 已知限制

- PCB 源数据为 alpha；`PCB_SourcePrimitiveComponent`、`DMT_SourceProject`、`DMT_SourceSchematic`、`DMT_SourcePcb`、`DMT_SourceBoard`、`SCH_SourceDrc` 在运行时存在，但方法可能标记 alpha 而不出现在 `doc api`。`PCB_SourceDocument` 在 `eda` 命名空间不存在。
- `PCB_Document.autoRouting()` 阻塞且有固定 900 秒上限，`--timeout` 无法覆盖；应改用 `startAutoRouting` 任务模型并轮询 `getAutoJobStatus`。
- Windows 命令行长度上限约 32 KB：超长 `--code` 在进程启动阶段失败（`ENAMETOOLONG`）且不返回 JSON，必须用 `--code-file`。
- PowerShell 无法捕获该程序 stdout；用 Bash，或管道 / `Start-Process -RedirectStandardOutput`。
- 路径一律用正斜杠。
