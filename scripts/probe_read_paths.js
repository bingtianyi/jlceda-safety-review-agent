// 多通道读取探测（v2）：先激活图页，再逐条试各读取通道。
//
// 用法：
//   lceda-pro invoke --session <id> --code-file scripts/probe_read_paths.js
//
// v1 结论：未激活任何图页时，画布侧接口全部报
// "请先调用 dmt_EditorControl.openDocument(<原理图图页 uuid>) 激活目标图页"，
// 且 SCH_ManufactureData.getNetlistFile 返回 undefined（无活动文档取不到网表）。
// v2 先 openDocument + waitForDocumentReady，再重试全部通道。
//
// 注意：返回 undefined 的键在 JSON 序列化后会被丢弃，判读时需结合 allKeys。

const out = {};
const safe = async (label, fn) => {
  try {
    const v = await fn();
    out[label] = v === undefined ? '__undefined__' : v;
    return v;
  } catch (e) {
    out[label] = { error: String(e && e.message ? e.message : e) };
    return undefined;
  }
};

// ---- 1. 激活图页 ----
const pages = await safe('allSchematicPages', () => eda.dmt_Schematic.getAllSchematicPagesInfo());
const page = Array.isArray(pages) && pages.length ? pages[0] : null;
if (!page) throw new Error('工程内没有原理图图页');

await safe('openDocument', () => eda.dmt_EditorControl.openDocument(page.uuid));
await safe('waitForDocumentReady', () => eda.dmt_EditorControl.waitForDocumentReady(page.uuid));
await safe('documentReadyState', () => eda.dmt_EditorControl.getDocumentReadyState(page.uuid));
await safe('currentDocumentInfo', () => eda.dmt_SelectControl.getCurrentDocumentInfo());
await safe('currentSchematicPageInfo', () => eda.dmt_Schematic.getCurrentSchematicPageInfo());

// ---- 2. 画布侧器件 ----
const ids = await safe('canvas_getAllPrimitiveId', () => eda.sch_PrimitiveComponent.getAllPrimitiveId());
await safe('canvas_getAllPropertyNames', () => eda.sch_PrimitiveComponent.getAllPropertyNames());

if (Array.isArray(ids) && ids.length) {
  await safe('canvas_getAll', () => eda.sch_PrimitiveComponent.getAll());
  await safe('canvas_firstDetail', () => eda.sch_PrimitiveComponent.getComponentDetail(ids[0]));
  await safe('canvas_firstPins', () => eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(ids[0]));
  await safe('canvas_firstGet', () => eda.sch_PrimitiveComponent.get(ids[0]));
  await safe('source_firstGet', () => eda.sch_SourcePrimitiveComponent.get({ primitiveId: ids[0] }));
}

// ---- 3. 网络 ----
await safe('schNet_getAllNets', () => eda.sch_Net.getAllNets());
await safe('schNet_getAllNetsName', () => eda.sch_Net.getAllNetsName());
await safe('schNet_getCurrentProjectAllNets', () => eda.sch_Net.getCurrentProjectAllNets());

// ---- 4. 网表各格式 ----
for (const t of ['JLCEDA', 'Protel2']) {
  const f = await safe('netlistFile_' + t, () =>
    eda.sch_ManufactureData.getNetlistFile({ fileName: 'netlist_' + t + '.txt', netlistType: t })
  );
  if (f && typeof f.text === 'function') {
    const text = await f.text();
    out['netlistFile_' + t] = { length: text.length, head: text.slice(0, 1500) };
  }
}

// ---- 5. BOM ----
const bom = await safe('bomFile', () => eda.sch_ManufactureData.getBomFile());
if (bom && typeof bom.text === 'function') {
  const text = await bom.text();
  out.bomFile = { length: text.length, head: text.slice(0, 900) };
}

// ---- 6. 弃用通道留作对照 ----
await safe('schNetlist_getNetlist', () => eda.sch_Netlist.getNetlist());

out.allKeys = Object.keys(out);
return out;
