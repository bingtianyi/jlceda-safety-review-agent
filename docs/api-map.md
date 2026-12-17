# API 地图（已核实）

核实方式：本机 `lceda-pro doc api` 与 `--help` 实测输出，**外加运行时探测**（`scripts/probe_runtime.js`）。
核实版本：**JLCEDA Pro 4.1.128.eafc08c8**。
文档可能随客户端版本变化，**以本机 `--help` / `doc` 输出为准**；改动前重新核实。

> **重要修正**：`doc api` 只下发稳定接口。运行时 `eda` 命名空间有 **119 个对象**，其中多个关键能力
> （`sch_SourceNet`、`sch_SourceNetlist`、`sch_SourceDrc`、`sch_Net`）在 `doc api` 中**完全查不到**，
> 但运行时确实存在且可调用。**判断能力是否存在，必须以运行时探测为准，不能以「help 查不到」推断不可用。**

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

### 3.1 画布侧接口（拓扑提取首选）

`SCH_PrimitiveComponent`（`sch_PrimitiveComponent`，全部标记 **beta**）是**画布侧**接口，
与 Source 侧并列存在。实测它是提取器件与引脚最省事的通道：

| 方法 | 说明 |
| --- | --- |
| `getAllPrimitiveId()` | 返回当前**已激活图页**全部器件的图元 ID 数组 |
| `getAll()` | 返回全部器件对象（含 `designator`、`componentType`、`net`、`otherProperty` 等） |
| `get(id)` | 单个器件 |
| `getAllPinsByPrimitiveId(id)` | 该器件全部引脚（含 `pinNumber`、`pinName`、`pinType`、`noConnected`） |
| `getAllPropertyNames()` | 当前图页出现过的全部属性名集合 |
| `getComponentDetail(id)` | 器件详情（**实测报「获取器件详情失败」，当前不可用**） |
| `create` / `modify` / `delete` / `createNetFlag` / `createNetPort` 等 | 写入类 |

**前置条件（实测确认）**：所有画布侧读取接口都要求**先激活目标图页**：

```javascript
const pages = await eda.dmt_Schematic.getAllSchematicPagesInfo();
await eda.dmt_EditorControl.openDocument(pages[0].uuid);
await eda.dmt_EditorControl.waitForDocumentReady(pages[0].uuid);
// 此后 getAll / getAllPrimitiveId 才可用
```

未激活时接口会直接抛出提示：「请先调用 `dmt_EditorControl.openDocument(<原理图图页 uuid>)` 激活目标图页」。
`openDocument` 返回 `tabId`（形如 `<pageUuid>@<projectUuid>`），`dmt_SelectControl.getCurrentDocumentInfo()` 可确认当前文档。

### 3.2 运行时存在但 `doc api` 查不到的能力

以下对象在 `eda` 命名空间中存在且方法可调用，但 `doc api --search` / `--class-name` **均查不到签名**
（标记 `@alpha`，「设计阶段接口，不下发给 help」）。**签名只能靠实际调用试探。**

| 对象 | 运行时可用方法 |
| --- | --- |
| `sch_SourceNet` | `getConnections` |
| `sch_SourceNetlist` | `getNetlistInRegion` |
| `sch_SourceDrc` | `check` |
| `sch_Net` | `getAllNets`、`getAllNetsName`、`getCurrentProjectAllNets`、`getNet` |

实测 `sch_Net.getAllNets()` 等在示例工程上返回**空数组**（尽管网表里有 16 个网络），
说明这些通道的上下文要求未摸清，**当前不可作为拓扑来源**。拓扑提取走网表导出（见 §4）。

### 3.3 运行时能力探测方法

`scripts/probe_runtime.js` 沿原型链收集每个 `eda` 对象的函数名（`Object.keys` 只能拿到自身可枚举属性，
方法挂在原型链上会全空，必须用 `Object.getOwnPropertyNames` 逐层向上）。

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

- `SCH_Netlist.getNetlist(type?)` — **已废弃**（实测仍可用，返回网表 JSON 字符串），请用 `SCH_ManufactureData.getNetlistFile`。
- `SCH_ManufactureData.getNetlistFile({ fileName?, netlistType? })` → `File | undefined`。[beta]
  - **依赖画布计算**：Source 写入后必须先 `waitForAllDocsConsistent`，否则可能导出旧网表。
  - `netlistType` 必须传枚举**值**：`'Allegro'` / `'PADS'` / `'Protel2'` / `'JLCEDA'` / `'EasyEDA'` / `'DISA'` / `'DSNET'`。传枚举成员名（如 `'JLCEDA_PRO'`）会抛 `SYS_ApiError`（`INVALID_PARAM`），不会静默返回空。
  - **实测修正 1：无活动文档时返回 `undefined`**。必须先 `openDocument` 激活图页，否则取不到网表。
  - **实测修正 2：`netlistType` 实际不影响输出**。传 `'JLCEDA'` 与 `'Protel2'` 得到的文件**逐字节相同**
    （都是 JSON，`File.name` 均为 `[object Object].enet`）。**不要依赖该参数切换格式。**

### 网表 JSON 实际结构（4.1.128 实测，示例工程_快速入门）

```jsonc
{
  "version": "2.0.0",
  "projectId": "<工程 UUID>",
  "components": {            // 注意：是「对象」，键是 Unique ID，不是数组
    "gge1": {
      "props": {             // 器件业务属性，含 Manufacturer / Supplier Part / Datasheet / 额定值
        "Designator": "DC1",
        "Manufacturer": "SOFNG(硕方)",
        "Manufacturer Part": "DC005-T20",
        "Supplier Part": "C111567",
        "Datasheet": "https://atta.szlcsc.com/upload/public/pdf/source/.../xxx.pdf",
        "Voltage Rating (Max)": "30V",
        "Current Rating (Max)": "3A",
        "DeviceName": "DC005-T20",
        "FootprintName": "DC-IN-TH_DC005-T20"
        // ... 还有几十个键，随器件类型不同
      },
      "altLibs": { "devices": [], "footprints": [] },
      "pinInfoMap": {        // 键是引脚号；net 字段即连接的网络名
        "1": { "name": "1", "number": "1", "net": "VCC_IN",
               "pinClass": "", "pinDifferentialPairClass": "",
               "props": { "Pin Number": "1" } },
        "2": { "name": "2", "number": "2", "net": "GND", "props": { "Pin Number": "2" } }
      }
    }
  },
  "designRule": { },          // 对象，2 个键
  "differentialPair": { },
  "netClass": { },
  "equalLengthNetGroup": { },
  "differentialPairGroups": { }
}
```

**关键事实（与先前推测不同，务必按此实现解析器）**：

- **没有顶层 `nets` 字段**。连接关系要**从 `pinInfoMap[pin].net` 反向聚合**成「网络 → 引脚列表」。
- `components` 是**对象**（键为 `Unique ID`，如 `gge1`），不是数组。
- 自动生成的网络名形如 `$1N10436`（`$1` 前缀 + 哈希），人工命名的是 `GND` / `VCC` / `VCC_IN` / `VO1` 等。
- `props` 里的 `Datasheet` 字段**在立创商城来源的器件上普遍存在**（示例工程 33/33 全部有，域名 `atta.szlcsc.com`）。
- `props` 里**自带额定值类参数**，无需读 PDF 即可拿到一部分：`Voltage Rated`、`Rated Voltage`、
  `Voltage Rating (Max)`、`Current Rating (Max)`、`Power(Watts)`、`Power Dissipation`、
  `Reverse Voltage (Vr)`、`Average Rectified Current (Io)`、`Forward Voltage (Vf@If)`、
  `Operating Temperature Range`、`Ripple Current`、`Supply Voltage` 等。**覆盖度随器件而异，需按器件类型判断哪些可用。**
- 画布侧 `getAll()` 的器件数（58）**多于**网表 `components`（33）：画布含 `netflag`(18) / `netport`(5) / `sheet`(1)，
  且多部件器件在画布上是多个图元、网表里合并为一个。**交叉校验时必须先按 `componentType === 'part'` 过滤。**

`SCH_ManufactureData` 其它方法（均 beta）：`getBomFile`、`getSimulationNetlistFile`、`getExportDocumentFile`、`getPngFile`、`getSvgFile`、`getAltiumDesignerFile`、`getDisaSymbolFile`、`getBomTemplates`、`uploadBomTemplateFile`、`getBomTemplateFile`、`deleteBomTemplate`、`getAssemblyVariantsConfigs`、`placeComponentsOrder`、`placeSmtComponentsOrder`、`getComponentsOrderUrl`、`getSmtComponentsOrderUrl`。

> `getBomFile()` 返回的 `File` 是 **xlsx 二进制**（`File.name` 为 `Export_BOM.xlsx`），不是文本，需按 zip/xlsx 解析。


### 业务层 DRC

`ISCH_SourceDrcCheckResult`、`ISCH_SourceDrcViolation`（所属类未在 `doc api` 索引到，运行时探测）。

### 网表对比

`SYS_Tool.netlistComparison`，差异项类型 `ISYS_ToolNetlistComparisonItem`。可用于改版后的等价性核验。

## 5. 工程与文件

`DMT_Project`（`dmt_Project`）：`getCurrentProjectInfo`、`getProjectInfo`、`getAllProjectsUuid`、`openProject`、`createProject`[beta]、`waitForReady`[beta]、`getReadyState`[beta]、`moveProjectToFolder`、`modifyProjectFriendlyName`、`modifyProjectDescription`、`deleteProject` 等。

`DMT_Schematic`（`dmt_Schematic`）：`getAllSchematicsInfo`、`getAllSchematicPagesInfo`、`getCurrentSchematicInfo`、`getCurrentSchematicPageInfo`、`getSchematicInfo`、`getSchematicPageInfo`，以及 `createSchematic` / `createSchematicPage` / `modifySchematicName` / `modifySchematicPageName` / `copySchematic` / `copySchematicPage` / `deleteSchematic` / `deleteSchematicPage` / `reorderSchematicPages`（均 beta）。

`SYS_FileSystem`（`sys_FileSystem`）：`getProjectsPaths`、`getEdaPath`、`getDocumentsPath`、`getLibrariesPaths`、`saveFileToFileSystem(uri, fileData, fileName?)`、`readFileFromFileSystem`、`listFilesOfFileSystem`、`existsPathInFileSystem`、`createDirectoryInFileSystem`、`deleteFileInFileSystem`、`saveFile`、`createObjectURL`、`revokeObjectURL`。

**`saveFileToFileSystem` 实测要点**：

- 参数顺序是 `(uri, fileData, fileName?)` —— **路径在前**。`saveFile(fileData, fileName)` 相反，是「数据在前」且走浏览器下载。
- `fileData` **必须是 `File` 或 `Blob`**。传 `Uint8Array` 会报
  `Cannot use 'in' operator to search for 'name' in <路径>`（它在内部读 `.name`）。
- **不创建目录**，父目录必须先存在；返回 `false` 时依次查：父目录是否存在、路径是否可写、是否误传目录路径。
- 通过 CLI `open` 启动的会话**不受客户端路径白名单限制**，可写任意绝对路径（实测写入 `E:/...` 成功）。
- 路径用正斜杠。

**运行模式对路径接口的影响（实测）**：

| 接口 | ONLINE | 半离线 / 离线 |
| --- | --- | --- |
| `getProjectsPaths()` | 报错「非半、全离线客户端环境无法调用本接口」 | 返回工程根目录数组 |
| `getLibrariesPaths()` | 报错「非全离线客户端环境无法调用本接口」 | 返回库路径 |
| `getEdaPath()` / `getDocumentsPath()` / `getClientDirectoryConfig()` | 可用 | 可用 |

**`mode switch` 无法从 ONLINE 切换**：CLI 返回 `MODE_SWITCH_LOCKED`（`reason: "online-mode"`），
只能在线下与半离线之间互切。**要进半离线必须在客户端界面手动切换。**
这直接影响「测试工程能否落盘为 `.eprj3` 并进 GitHub 仓库」——ONLINE 下工程在云端。

本机 `getClientDirectoryConfig()` 实测值：`appBaseDir` = `C:\Users\<用户>\Documents\LCEDA-Pro`，
`projectDir` 含 `projects` 与 `example-projects`，`example-projects` 下有 5 个官方 `.eprj2` 示例工程。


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
- **CLI 无法拉起编辑器**：`open --headless` 在本机返回 `SPAWN_OWNER_FAILED: spawn EPERM`，内部调用 `WMIC.exe` 被安全策略拦截。**编辑器必须由用户手动启动**，CLI 只能连已运行的实例。
- **ONLINE 模式下 `mode switch` 被锁**（`MODE_SWITCH_LOCKED`），只能在线下与半离线之间互切。
- `sch_PrimitiveComponent.getComponentDetail(id)` 实测报「获取器件详情失败」，当前不可用。
- `sch_Net.getAllNets()` / `getAllNetsName()` / `getCurrentProjectAllNets()` 实测返回空数组（网表实际有 16 个网络），上下文要求未摸清，**不要用作拓扑来源**。
- `getNetlistFile` 的 `netlistType` 参数实测**不改变输出**（`JLCEDA` 与 `Protel2` 逐字节相同），不要依赖它切格式。

## 9. 最小可用读取流程（实测跑通）

```javascript
// 1. 确认有工程（工程树异步，必要时先 waitForReady）
const project = await eda.dmt_Project.getCurrentProjectInfo();

// 2. 激活图页 —— 画布侧接口与网表导出的硬前置
const pages = await eda.dmt_Schematic.getAllSchematicPagesInfo();
await eda.dmt_EditorControl.openDocument(pages[0].uuid);
await eda.dmt_EditorControl.waitForDocumentReady(pages[0].uuid);

// 3. 等画布落稳（Source 写入后必需）
await eda.sch_Document.waitForAllDocsConsistent({ timeoutMs: 60000 });

// 4. 取网表
const file = await eda.sch_ManufactureData.getNetlistFile({ fileName: 'netlist.txt', netlistType: 'JLCEDA' });
const netlist = JSON.parse(await file.text());

// 5. 落盘（注意 Blob 与参数顺序）
const blob = new Blob([JSON.stringify(netlist, null, 2)]);
await eda.sys_FileSystem.saveFileToFileSystem('E:/out/netlist.json', blob, 'netlist.json');
```

对应的 CLI 调用：

```bash
lceda-pro open --path "<工程文件路径>"          # 返回 sessionId
lceda-pro invoke --session <id> --code-file scripts/dump_netlist.js \
  --args '{"outDir":"E:/out"}'
```

`open --path` **支持直接打开本地 `.eprj2` 文件**，这是取得真实测试数据最省事的入口
（本机 `example-projects` 下有 5 个官方示例工程）。

