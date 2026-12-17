// 导出网表原文，用于确认实际数据结构（解析器写之前必须先看真实数据）。
//
// 用法：
//   lceda-pro invoke --session <id> --code-file scripts/export_netlist.js \
//     --args '{"netlistType":"JLCEDA","headChars":4000,"savePath":"projects/<工程>/netlist.json"}'
//
// 参数：
//   netlistType  枚举值，必须是 'Allegro' | 'PADS' | 'Protel2' | 'JLCEDA' | 'EasyEDA' | 'DISA' | 'DSNET'
//                传枚举成员名（如 'JLCEDA_PRO'）会抛 SYS_ApiError(INVALID_PARAM)
//   headChars    返回的原文前缀长度，默认 4000
//   savePath     可选。传入则用 sys_FileSystem.saveFileToFileSystem 落盘，必须位于工程根目录内

const args = __CLI__.args || {};
const netlistType = args.netlistType || 'JLCEDA';
const headChars = typeof args.headChars === 'number' ? args.headChars : 4000;

const project = await eda.dmt_Project.getCurrentProjectInfo();
if (!project) throw new Error('当前会话没有打开工程');

// 网表取的是画布重建后的结果，Source 写入后必须先等画布落稳，否则可能拿到旧网表。
const consistent = await eda.sch_Document.waitForAllDocsConsistent({ timeoutMs: 60000 });

const file = await eda.sch_ManufactureData.getNetlistFile({
  fileName: 'netlist.' + netlistType.toLowerCase(),
  netlistType,
});
if (!file) throw new Error('getNetlistFile 返回 undefined：工程内取不到网表');

const text = await file.text();

const result = {
  projectId: project.uuid,
  netlistType,
  canvasConsistent: consistent,
  length: text.length,
  head: text.slice(0, headChars),
};

// 若内容是 JSON，附一份结构摘要，避免把整份网表塞进上下文。
try {
  const data = JSON.parse(text);
  result.jsonTopLevelKeys = Array.isArray(data) ? ['<array>'] : Object.keys(data);
  if (Array.isArray(data.components)) {
    result.componentCount = data.components.length;
    result.firstComponentKeys = data.components[0] ? Object.keys(data.components[0]) : [];
  }
  if (Array.isArray(data.nets)) {
    result.netCount = data.nets.length;
  }
} catch (e) {
  result.isJson = false;
}

if (args.savePath) {
  const saved = await eda.sys_FileSystem.saveFileToFileSystem(args.savePath, text);
  result.saved = { path: args.savePath, ok: saved };
}

return result;
