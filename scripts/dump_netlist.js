// 把网表与 BOM 原文落盘，供离线解析器开发使用。
//
// 用法：
//   lceda-pro invoke --session <id> --code-file scripts/dump_netlist.js \
//     --args '{"outDir":"E:/研0培训/嘉立创AI生态赛/jlceda-safety-review-agent/tmp/dump"}'
//
// 前置：会话已打开工程。
//
// 踩坑记录（4.1.128 实测）：
//   - sys_FileSystem.saveFile(fileData, fileName) 参数顺序是「数据在前」，且走浏览器下载；
//   - sys_FileSystem.saveFileToFileSystem(uri, fileData, fileName) 才是「路径在前」，
//     且 fileData 必须是 File 或 Blob，传 Uint8Array 会报
//     "Cannot use 'in' operator to search for 'name'"；
//   - 该接口不创建目录，父目录必须先存在，返回 false 时应先查这三条。

const args = __CLI__.args || {};
const outDir = args.outDir;
if (!outDir) throw new Error('必须提供 outDir');

const result = { outDir, files: {} };

// 激活图页（幂等）
const pages = await eda.dmt_Schematic.getAllSchematicPagesInfo();
if (!Array.isArray(pages) || !pages.length) throw new Error('工程内没有原理图图页');
await eda.dmt_EditorControl.openDocument(pages[0].uuid);
await eda.dmt_EditorControl.waitForDocumentReady(pages[0].uuid);

// 画布一致性等待：Source 写入后必须等落稳，否则可能拿到旧网表
result.canvasConsistent = await eda.sch_Document.waitForAllDocsConsistent({ timeoutMs: 60000 });

async function writeText(name, text) {
  const blob = new Blob([text], { type: 'application/octet-stream' });
  const ok = await eda.sys_FileSystem.saveFileToFileSystem(outDir + '/' + name, blob, name);
  result.files[name] = { bytes: text.length, saved: ok };
  return ok;
}

async function writeFile(name, file) {
  if (!file) {
    result.files[name] = { skipped: 'undefined' };
    return false;
  }
  const ok = await eda.sys_FileSystem.saveFileToFileSystem(outDir + '/' + name, file, name);
  result.files[name] = { saved: ok, from: file.name || null, size: file.size };
  return ok;
}

for (const t of ['JLCEDA', 'Protel2']) {
  const f = await eda.sch_ManufactureData.getNetlistFile({
    fileName: 'netlist_' + t + '.txt',
    netlistType: t,
  });
  await writeFile('netlist_' + t + (t === 'JLCEDA' ? '.json' : '.txt'), f);
}

const bom = await eda.sch_ManufactureData.getBomFile();
await writeFile('bom.xlsx', bom);

// 画布侧全量器件（含 otherProperty，如 Datasheet 链接）
const all = await eda.sch_PrimitiveComponent.getAll();
result.componentCount = Array.isArray(all) ? all.length : null;
await writeText('canvas_components.json', JSON.stringify(all, null, 2));

// 属性名字典
const propNames = await eda.sch_PrimitiveComponent.getAllPropertyNames();
await writeText('property_names.json', JSON.stringify(propNames, null, 2));

return result;
