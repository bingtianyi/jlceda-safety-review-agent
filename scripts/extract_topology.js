// 拓扑提取：从已激活的原理图页导出结构化拓扑，供离线审查引擎使用。
//
// 用法：
//   lceda-pro invoke --session <id> --code-file scripts/extract_topology.js \
//     --args '{"outPath":"E:/.../cases/case1/topology.json"}'
//
// 可选参数（多板工程必须指定，否则可能取到别的板）：
//   {"boardUuid":"<uuid>"}      只导出该板子关联的原理图
//   {"schematicUuid":"<uuid>"}  只导出该原理图
//   两者都不给时保持旧行为：取工程内第一个图页所属的原理图。
//
// 前置：会话已打开工程（open --path）。
//
// 产出（topology.json）：
//   project      工程与图页标识（含 schematicUuid，用于与 PCB 侧配对）
//   components   器件列表，含位号、型号、厂商、LCSC、Datasheet、全部 props
//   nets         网络 -> 引脚列表（由 pinInfoMap[].net 反向聚合）
//   pins         扁平引脚表（位号 + 引脚号 -> 网络）
//   stats        统计信息，用于与网表交叉校验
//
// 设计要点：
//   - 连接关系以 getNetlistFile 的 pinInfoMap 为准（唯一实测可靠的来源）。
//   - 画布侧 getAll() 额外采集，因为它带 otherProperty（如 Datasheet）且能识别
//     netflag / netport / sheet，用于解释与网表的器件数差异。
//   - **网表是整个原理图的，不是单页的**（2026-12-24 实测：同一 schematic 的两页
//     导出结果完全一致）。因此激活该 schematic 的任意一页即可，但**必须先选对 schematic** ——
//     多板工程里"第一个图页"可能属于另一块板。

const args = __CLI__.args || {};
const outPath = args.outPath;
if (!outPath) throw new Error('必须提供 outPath');

// ---- 1. 选定原理图并激活其图页（硬前置，缺失会导致画布接口与网表导出全部失败） ----
let pages = await eda.dmt_Schematic.getAllSchematicPagesInfo();
if (!Array.isArray(pages) || !pages.length) throw new Error('工程内没有原理图图页');

if (args.boardUuid) {
  const boards = (await eda.dmt_Board.getAllBoardsInfo()) || [];
  const board = boards.find((b) => b.uuid === args.boardUuid);
  if (!board) throw new Error('指定的 boardUuid 不存在：' + args.boardUuid);
  if (!board.schematic || !Array.isArray(board.schematic.page) || !board.schematic.page.length) {
    throw new Error('该板子没有关联原理图：' + args.boardUuid);
  }
  pages = board.schematic.page;
}

if (args.schematicUuid) {
  const filtered = pages.filter((p) => p.parentSchematicUuid === args.schematicUuid);
  if (!filtered.length) throw new Error('指定的 schematicUuid 下没有图页：' + args.schematicUuid);
  pages = filtered;
}

const pageUuids = pages.map((p) => p.uuid);
const schematicUuid = pages[0].parentSchematicUuid || null;
await eda.dmt_EditorControl.openDocument(pageUuids[0]);
await eda.dmt_EditorControl.waitForDocumentReady(pageUuids[0]);

const project = await eda.dmt_Project.getCurrentProjectInfo();
if (!project) throw new Error('当前会话没有打开工程');

const consistent = await eda.sch_Document.waitForAllDocsConsistent({ timeoutMs: 60000 });
if (consistent && consistent.ok === false && consistent.timeout) {
  throw new Error('画布一致性等待超时，导出结果可能过期');
}

// ---- 2. 网表（连接关系来源） ----
const file = await eda.sch_ManufactureData.getNetlistFile({
  fileName: 'netlist.txt',
  netlistType: 'JLCEDA',
});
if (!file) throw new Error('getNetlistFile 返回 undefined：确认已激活图页');
const netlist = JSON.parse(await file.text());

const components = [];
const pins = [];
const netMap = new Map();

for (const [uniqueId, comp] of Object.entries(netlist.components || {})) {
  const props = comp.props || {};
  const designator = props.Designator || uniqueId;
  components.push({
    uniqueId,
    designator,
    deviceName: props.DeviceName || null,
    manufacturer: props.Manufacturer || null,
    manufacturerPart: props['Manufacturer Part'] || null,
    supplierPart: props['Supplier Part'] || null,
    datasheet: props.Datasheet || null,
    pinCount: Object.keys(comp.pinInfoMap || {}).length,
    props,
  });

  for (const [pinNumber, pin] of Object.entries(comp.pinInfoMap || {})) {
    const net = pin.net || null;
    const entry = {
      designator,
      pinNumber,
      pinName: pin.name || pinNumber,
      net,
      pinClass: pin.pinClass || null,
    };
    pins.push(entry);
    if (net) {
      if (!netMap.has(net)) netMap.set(net, []);
      netMap.get(net).push({ designator, pinNumber, pinName: entry.pinName });
    }
  }
}

components.sort((a, b) => a.designator.localeCompare(b.designator, undefined, { numeric: true }));
pins.sort((a, b) =>
  (a.designator + '.' + a.pinNumber).localeCompare(b.designator + '.' + b.pinNumber, undefined, {
    numeric: true,
  })
);

const nets = [...netMap.entries()]
  .map(([name, pinList]) => ({ name, pinCount: pinList.length, pins: pinList }))
  .sort((a, b) => b.pinCount - a.pinCount || a.name.localeCompare(b.name));

// ---- 3. 画布侧补充（识别 netflag / netport / sheet，解释器件数差异） ----
let canvas = { available: false };
try {
  const all = await eda.sch_PrimitiveComponent.getAll();
  const byType = {};
  for (const c of all || []) {
    const t = c.componentType || '(unknown)';
    byType[t] = (byType[t] || 0) + 1;
  }
  canvas = {
    available: true,
    total: Array.isArray(all) ? all.length : 0,
    byComponentType: byType,
    // 只有 part 进入网表；netflag / netport / sheet 不产生网表器件
    partCount: byType.part || 0,
  };
} catch (e) {
  canvas = { available: false, error: String(e && e.message ? e.message : e) };
}

const topology = {
  schema: 'jlceda-topology/1',
  extractedAt: new Date().toISOString(),
  editorVersion: eda.sys_Environment.getEditorCurrentVersion(),
  project: {
    uuid: project.uuid,
    friendlyName: project.friendlyName,
    schematicUuid,
    pageUuids,
  },
  stats: {
    componentCount: components.length,
    pinCount: pins.length,
    connectedPinCount: pins.filter((p) => p.net).length,
    floatingPinCount: pins.filter((p) => !p.net).length,
    netCount: nets.length,
    componentsWithDatasheet: components.filter((c) => c.datasheet).length,
    canvas,
  },
  components,
  nets,
  pins,
};

// ---- 4. 落盘 ----
const blob = new Blob([JSON.stringify(topology, null, 2)], { type: 'application/json' });
const saved = await eda.sys_FileSystem.saveFileToFileSystem(outPath, blob, 'topology.json');
if (!saved) throw new Error('落盘失败：确认父目录已存在且路径可写 —— ' + outPath);

return {
  outPath,
  saved,
  stats: topology.stats,
};
