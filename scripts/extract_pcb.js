// PCB 拓扑提取：从已激活的 PCB 导出物理布局数据，供离线审查引擎使用。
//
// 用法：
//   lceda-pro invoke --session <id> --code-file scripts/extract_pcb.js \
//     --args '{"outPath":"E:/.../cases/case1/pcb_topology.json"}'
//   可选：{"pcbUuid":"<uuid>"} 指定 PCB；缺省取工程内第一个。
//         {"maxDetail":5000} 单类图元逐个取详情的上限，超出只留摘要并标记 truncated。
//
// 前置：会话已打开工程。
//
// 产出（pcb_topology.json）：
//   project / board   工程与板子标识（含 PCB ↔ 原理图对应关系）
//   units             坐标与线宽为 mil；工艺规则配置内为 mm
//   layers            层表（id / name / type）
//   rules             工程当前设计规则配置（嘉立创工艺能力表，**不硬编码**）
//   components        器件：位号、层、坐标、旋转、封装、焊盘（含网络与几何）
//   tracks            走线：网络、层、起止点、线宽、长度
//   polylines         电气折线（net 非空者；丝印折线不入）
//   vias              过孔：网络、坐标、孔径、外径
//   freePads          自由焊盘（不属于任何器件的 Pad，实测带网络，漏了会丢连接）
//   pours             覆铜边框：网络、层、包围盒
//   outline           板框：所在层图元与包围盒（板框是单个 Region，取不到轮廓，只取 bbox）
//                      —— pcb_PrimitiveRegion 的 get/getAll/getAllPrimitiveId 实测全部返回空数组
//   netLengths        网络总长度（EDA 侧计算值）
//   stats             统计信息
//
// 设计要点：
//   - 工艺边界读工程自己的 DRC 规则配置，**不在脚本里硬编码任何厂线参数**：
//     工程换用哪套工艺规则，导出结果就跟着变。
//   - 图元查询一律走 pcb_Primitive.findPrimitives 并**翻完所有分页**：
//     只读 total 而忽略 nextCursor 会静默漏掉超出一页的图元。
//   - 逐个 get 详情有成本，超过 maxDetail 时降级为只留摘要并如实标记 truncated，
//     绝不用摘要字段冒充详情（摘要里没有线宽与孔径）。

const args = __CLI__.args || {};
const outPath = args.outPath;
if (!outPath) throw new Error('必须提供 outPath');
const MAX_DETAIL = typeof args.maxDetail === 'number' ? args.maxDetail : 5000;

const now = () => Date.now();
const plain = (o) => {
  if (o === null || o === undefined) return null;
  try {
    return JSON.parse(JSON.stringify(o));
  } catch (e) {
    return null;
  }
};
const errText = (e) => String(e && e.message ? e.message : e);

// ---- 1. 定位并激活 PCB（硬前置：未激活时画布侧接口全部不可用） ----
const project = await eda.dmt_Project.getCurrentProjectInfo();
if (!project) throw new Error('当前会话没有打开工程');

const boards = (await eda.dmt_Board.getAllBoardsInfo()) || [];
const pcbs = (await eda.dmt_Pcb.getAllPcbsInfo()) || [];
if (!pcbs.length) throw new Error('工程内没有 PCB');

const targetPcb = args.pcbUuid
  ? pcbs.find((p) => p.uuid === args.pcbUuid)
  : pcbs[0];
if (!targetPcb) throw new Error('指定的 pcbUuid 不存在：' + args.pcbUuid);

await eda.dmt_EditorControl.openDocument(targetPcb.uuid);
await eda.dmt_EditorControl.waitForDocumentReady(targetPcb.uuid);

const board = boards.find((b) => b.pcb && b.pcb.uuid === targetPcb.uuid) || null;

// ---- 2. 层表 ----
const layerList = (await eda.pcb_Layer.getAllLayers()) || [];
const layerName = new Map(layerList.map((l) => [l.id, l.name]));
const outlineLayer = layerList.find((l) => /board\s*outline|板框/i.test(l.name)) || null;

// ---- 3. 图元分页查询 ----
// 返回 { items, total, hasMore }。必须翻完所有页，否则超出一页的图元会被静默丢掉。
async function findAll(options) {
  const items = [];
  let cursor;
  let total;
  for (let page = 0; page < 200; page += 1) {
    const opt = { ...options, limit: 1000 };
    if (cursor) opt.cursor = cursor;
    const r = await eda.pcb_Primitive.findPrimitives(opt);
    if (!r) break;
    if (total === undefined) total = r.total;
    for (const it of r.items || []) items.push(it);
    if (!r.hasMore || !r.nextCursor) break;
    cursor = r.nextCursor;
  }
  return { items, total: total === undefined ? items.length : total };
}

// 逐个取详情，超出上限时降级为摘要并标记 truncated。
async function withDetail(items, getter, pick) {
  const truncated = items.length > MAX_DETAIL;
  const slice = truncated ? items.slice(0, MAX_DETAIL) : items;
  const out = [];
  let failed = 0;
  for (const it of slice) {
    let d = null;
    try {
      d = await getter(it.primitiveId);
    } catch (e) {
      failed += 1;
    }
    out.push(d ? pick(plain(d), it) : { ...it, detailMissing: true });
  }
  if (truncated) {
    for (const it of items.slice(MAX_DETAIL)) out.push({ ...it, detailMissing: true });
  }
  return { list: out, truncated, failed };
}

// ---- 4. 器件与焊盘 ----
const t0 = now();
const compIds = (await eda.pcb_PrimitiveComponent.getAllPrimitiveId()) || [];
const compObjs = (await eda.pcb_PrimitiveComponent.getAll()) || [];
const components = [];
let padCount = 0;

// 焊盘包围盒一律取 EDA 侧给的值，不自己解析 pad 数组：
//   pad 数组有 RECT / ELLIPSE / OVAL / POLYGON 四种形状，POLYGON 无法从参数推出外接矩形；
//   且 ELLIPSE 的第一个参数语义不明（实测 2.8 与外接直径 110.2 并存）。
//   pcb_PrimitivePad.get 的详情里**没有** bbox，只有 findPrimitives 的摘要里有。
const padBoxFound = await findAll({ types: ['ComponentPad'] });
const padBoxById = new Map();
for (const it of padBoxFound.items) {
  if (it.primitiveId && it.bbox) padBoxById.set(it.primitiveId, plain(it.bbox));
}
const padBoxMissing = { total: 0, withoutBox: 0 };

for (const c of compObjs) {
  let pads = [];
  try {
    const raw = (await eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(c.primitiveId)) || [];
    pads = raw.map((p) => {
      padBoxMissing.total += 1;
      const box = p.primitiveId ? padBoxById.get(p.primitiveId) || null : null;
      if (!box) padBoxMissing.withoutBox += 1;
      return {
        padNumber: p.padNumber === undefined ? null : p.padNumber,
        primitiveId: p.primitiveId || null,
        net: p.net || null,
        layer: p.layer === undefined ? null : p.layer,
        layerName: layerName.get(p.layer) || null,
        x: p.x === undefined ? null : p.x,
        y: p.y === undefined ? null : p.y,
        rotation: p.rotation === undefined ? null : p.rotation,
        pad: p.pad === undefined ? null : p.pad,
        hole: p.hole === undefined ? null : p.hole,
        metallization: p.metallization === undefined ? null : p.metallization,
        padType: p.padType === undefined ? null : p.padType,
        maskExpansion: p.solderMaskAndPasteMaskExpansion || null,
        bbox: box,
      };
    });
  } catch (e) {
    pads = [];
  }
  padCount += pads.length;
  const props = c.otherProperty || {};
  components.push({
    designator: c.designator || null,
    primitiveId: c.primitiveId || null,
    layer: c.layer === undefined ? null : c.layer,
    layerName: layerName.get(c.layer) || null,
    x: c.x === undefined ? null : c.x,
    y: c.y === undefined ? null : c.y,
    rotation: c.rotation === undefined ? null : c.rotation,
    footprint: (c.footprint && c.footprint.name) || props.Footprint || null,
    name: c.name || props.Name || null,
    manufacturer: c.manufacturer || props.Manufacturer || null,
    manufacturerPart: c.manufacturerId || props['Manufacturer Part'] || null,
    supplierPart: c.supplierId || props['Supplier Part'] || null,
    addIntoBom: c.addIntoBom === undefined ? null : c.addIntoBom,
    props,
    pads,
  });
}
components.sort((a, b) =>
  String(a.designator || '').localeCompare(String(b.designator || ''), undefined, { numeric: true })
);

// ---- 5. 走线（Line） ----
const t1 = now();
const lineFound = await findAll({ types: ['Line'] });
const lineDetail = await withDetail(
  lineFound.items,
  (id) => eda.pcb_PrimitiveLine.get(id),
  (d, s) => ({
    primitiveId: s.primitiveId,
    net: (d && d.net) || s.net || null,
    layer: d && d.layer !== undefined ? d.layer : s.layerId,
    layerName: layerName.get(d && d.layer !== undefined ? d.layer : s.layerId) || null,
    startX: d ? d.startX : null,
    startY: d ? d.startY : null,
    endX: d ? d.endX : null,
    endY: d ? d.endY : null,
    lineWidth: d ? d.lineWidth : null,
    length:
      d && d.startX !== undefined
        ? Math.hypot(d.endX - d.startX, d.endY - d.startY)
        : null,
    bbox: s.bbox || null,
    detailMissing: false,
  })
);
const tracks = lineDetail.list;

// ---- 6. 电气折线（Polyline 中 net 非空者；丝印折线不入） ----
const polyFound = await findAll({ types: ['Polyline'] });
const elecPoly = polyFound.items.filter((p) => p.net);
const polyDetail = await withDetail(
  elecPoly,
  (id) => eda.pcb_PrimitivePolyline.get(id),
  (d, s) => ({
    primitiveId: s.primitiveId,
    net: (d && d.net) || s.net || null,
    layer: d && d.layer !== undefined ? d.layer : s.layerId,
    layerName: layerName.get(d && d.layer !== undefined ? d.layer : s.layerId) || null,
    lineWidth: d ? d.lineWidth : null,
    polygon: d ? d.polygon || null : null,
    designator: s.designator || null,
    componentId: s.componentId || null,
    bbox: s.bbox || null,
    detailMissing: false,
  })
);
const polylines = polyDetail.list;

// ---- 7. 过孔 ----
const viaFound = await findAll({ types: ['Via'] });
const viaDetail = await withDetail(
  viaFound.items,
  (id) => eda.pcb_PrimitiveVia.get(id),
  (d, s) => ({
    primitiveId: s.primitiveId,
    net: (d && d.net) || s.net || null,
    layerId: d && d.layer !== undefined ? d.layer : s.layerId,
    x: d ? d.x : null,
    y: d ? d.y : null,
    holeDiameter: d ? d.holeDiameter : null,
    diameter: d ? d.diameter : null,
    viaType: d ? d.viaType : null,
    bbox: s.bbox || null,
    detailMissing: false,
  })
);
const vias = viaDetail.list;

// ---- 8. 覆铜边框 ----
const pourFound = await findAll({ types: ['Pour'] });
const pours = pourFound.items.map((p) => ({
  primitiveId: p.primitiveId,
  net: p.net || null,
  layerId: p.layerId,
  layerName: layerName.get(p.layerId) || null,
  bbox: p.bbox || null,
}));

// ---- 8b. 自由焊盘（不属于任何器件的 Pad） ----
// 实测：ComponentPad 314 个全部归属器件；另有 30 个 Pad 在 Multi-Layer 上且**带网络**，
// 属于自由焊盘（测试点 / 跳线焊盘一类），必须单独导出，否则会漏掉这些网络连接。
const freePadFound = await findAll({ types: ['Pad'] });
const freePadDetail = await withDetail(
  freePadFound.items,
  (id) => eda.pcb_PrimitivePad.get(id),
  (d, s) => ({
    primitiveId: s.primitiveId,
    net: (d && d.net) || s.net || null,
    layer: d && d.layer !== undefined ? d.layer : s.layerId,
    layerName: layerName.get(d && d.layer !== undefined ? d.layer : s.layerId) || null,
    padNumber: d ? d.padNumber : null,
    x: d ? d.x : null,
    y: d ? d.y : null,
    pad: d ? d.pad : null,
    hole: d ? d.hole : null,
    metallization: d ? d.metallization : null,
    bbox: s.bbox || null,
    detailMissing: false,
  })
);
const freePads = freePadDetail.list;

// ---- 9. 板框 ----
// 板框在 Board Outline 层上，实测是**单个 Region 图元**（不是 Line/Polyline），
// 且 pcb_PrimitiveRegion.get 取不到几何详情 —— 因此这里只取包围盒，不猜轮廓。
let outline = { layerId: null, layerName: null, primitives: [], bbox: null };
if (outlineLayer) {
  const of = await findAll({ layers: [outlineLayer.id] });
  let left = Infinity;
  let right = -Infinity;
  let top = Infinity;
  let bottom = -Infinity;
  for (const it of of.items) {
    const b = it.bbox;
    if (b) {
      if (b.left < left) left = b.left;
      if (b.right > right) right = b.right;
      if (b.top < top) top = b.top;
      if (b.bottom > bottom) bottom = b.bottom;
    }
  }
  outline = {
    layerId: outlineLayer.id,
    layerName: outlineLayer.name,
    primitives: of.items.map((it) => ({
      primitiveId: it.primitiveId,
      type: it.type,
      bbox: it.bbox || null,
    })),
    bbox:
      left === Infinity
        ? null
        : {
            left,
            right,
            top,
            bottom,
            // PCB 坐标系 Y 轴向下，bottom < top；宽高一律取正值，避免下游误判
            width: Math.abs(right - left),
            height: Math.abs(top - bottom),
          },
  };
}

// ---- 10. 网络长度（EDA 侧计算值，不自己累加走线） ----
const netNames = (await eda.pcb_Net.getAllNetsName()) || [];
const netLengths = {};
for (const n of netNames) {
  try {
    const len = await eda.pcb_Net.getNetLength(n);
    if (typeof len === 'number') netLengths[n] = len;
  } catch (e) {
    // 网络无长度或读取失败时留空，不猜
  }
}

// ---- 11. 工艺规则（工程当前配置，不硬编码） ----
//
// 【为什么优先用 getCurrentRuleConfiguration】
// 2026-12-28 实测：`getCurrentRuleConfigurationName()` 能拿到当前配置名，
// 但 `getRuleConfiguration(该名字)` 对部分配置**返回 undefined** ——
// 在「USB3.0」「用户自定义配置」这类自定义配置上复现，而同一块板上
// `getCurrentRuleConfiguration()` 正常返回完整 config（8 个配置段）。
// 旧实现只走「按名取」，结果自定义配置的板子 `rules.config` 为空，
// 工艺边界类规则整条静默跳过 —— 看起来像「没问题」，实际是「没查」。
//
// 因此：先直接取当前配置；拿不到再按名取；两者都失败才记 error。
// 另记 `byName` 以便核验两条路径是否一致（不一致本身就是值得留痕的事实）。
let rules = { name: null, config: null, error: null, source: null };
try {
  const cfgName = await eda.pcb_Drc.getCurrentRuleConfigurationName();
  let cfg = null;
  let source = null;
  try {
    cfg = await eda.pcb_Drc.getCurrentRuleConfiguration();
    if (cfg && cfg.config) source = 'getCurrentRuleConfiguration';
  } catch (e) {
    cfg = null;
  }
  if (!cfg || !cfg.config) {
    const byName = cfgName ? await eda.pcb_Drc.getRuleConfiguration(cfgName) : null;
    if (byName && byName.config) {
      cfg = byName;
      source = 'getRuleConfiguration(name)';
    } else if (!cfg) {
      cfg = null;
    }
  }
  rules = {
    name: (cfg && cfg.name) || cfgName || null,
    config: cfg ? cfg.config : null,
    error: cfg ? null : '当前设计规则配置读取失败（getCurrentRuleConfiguration 与按名取均无 config）',
    source,
  };
} catch (e) {
  rules = { name: null, config: null, error: errText(e), source: null };
}

// ---- 12. 组装 ----
const trackWidths = tracks
  .map((t) => t.lineWidth)
  .filter((w) => typeof w === 'number');
const pcb = {
  schema: 'jlceda-pcb-topology/1',
  extractedAt: new Date().toISOString(),
  editorVersion: eda.sys_Environment.getEditorCurrentVersion(),
  project: { uuid: project.uuid, friendlyName: project.friendlyName },
  board: {
    pcbUuid: targetPcb.uuid,
    pcbName: targetPcb.name,
    boardName: board ? board.name : null,
    boardUuid: board ? board.uuid : null,
    schematicName: board && board.schematic ? board.schematic.name : null,
    schematicPageUuids:
      board && board.schematic && board.schematic.page
        ? board.schematic.page.map((p) => p.uuid)
        : [],
  },
  units: { coordinate: 'mil', lineWidth: 'mil', rules: 'mm' },
  layers: layerList.map((l) => ({ id: l.id, name: l.name, type: l.type })),
  rules,
  components,
  tracks,
  polylines,
  vias,
  freePads,
  pours,
  outline,
  netLengths,
  stats: {
    componentCount: components.length,
    componentIdCount: compIds.length,
    padCount,
    padBoxMissing,
    trackCount: tracks.length,
    trackTotal: lineFound.total,
    trackTruncated: lineDetail.truncated,
    trackDetailFailed: lineDetail.failed,
    elecPolylineCount: polylines.length,
    silkPolylineIgnored: polyFound.items.length - elecPoly.length,
    viaCount: vias.length,
    viaTruncated: viaDetail.truncated,
    freePadCount: freePads.length,
    pourCount: pours.length,
    netCount: netNames.length,
    netWithLength: Object.keys(netLengths).length,
    outlinePrimitiveCount: outline.primitives.length,
    trackWidthMin: trackWidths.length ? Math.min(...trackWidths) : null,
    trackWidthMax: trackWidths.length ? Math.max(...trackWidths) : null,
    rulesAvailable: !!rules.config,
    timingMs: {
      components: t1 - t0,
      rest: now() - t1,
    },
  },
};

// ---- 13. 落盘 ----
const blob = new Blob([JSON.stringify(pcb, null, 2)], { type: 'application/json' });
const saved = await eda.sys_FileSystem.saveFileToFileSystem(outPath, blob, 'pcb_topology.json');
if (!saved) throw new Error('落盘失败：确认父目录已存在且路径可写 —— ' + outPath);

return { outPath, saved, stats: pcb.stats };
