// 环境探测：编辑器版本、当前工程结构、可写目录，以及运行时实际存在的类与方法。
//
// 用法：
//   lceda-pro invoke --session <id> --code-file scripts/probe_env.js
//
// 说明：doc api 里查不到的 alpha 方法，需要靠这种运行时探测确认是否存在。

const env = {
  editorVersion: eda.sys_Environment.getEditorCurrentVersion(),
  isClient: eda.sys_Environment.isClient(),
  isHalfOfflineMode: eda.sys_Environment.isHalfOfflineMode(),
};

const project = await eda.dmt_Project.getCurrentProjectInfo();
const schematics = await eda.dmt_Schematic.getAllSchematicsInfo();

const paths = {
  projects: await eda.sys_FileSystem.getProjectsPaths(),
  eda: await eda.sys_FileSystem.getEdaPath(),
  libraries: await eda.sys_FileSystem.getLibrariesPaths(),
};

// 运行时探测：确认对象存在，并逐个试探候选方法是否为函数。
const candidates = [
  'sch_SourceDocument',
  'sch_SourcePrimitiveComponent',
  'sch_SourcePrimitiveWire',
  'sch_SourcePrimitiveAttribute',
  'sch_SourcePin',
  'sch_SourceNetlist',
  'sch_SourceDrc',
  'sch_Netlist',
  'sch_ManufactureData',
  'sch_Document',
  'sch_Drc',
  'dmt_Project',
  'dmt_Schematic',
  'dmt_SourceProject',
  'dmt_SourceSchematic',
  'pcb_SourcePrimitiveComponent',
];

const methods = [
  'get',
  'add',
  'update',
  'updateAttribute',
  'replace',
  'remove',
  'getGeometry',
  'getNetlist',
  'getNetlistInRegion',
  'getNetConnections',
  'getElementsInRegion',
  'check',
  'waitForPersistReady',
  'getPersistState',
  'waitForAllDocsConsistent',
  'getNetlistFile',
  'getBomFile',
];

const runtime = {};
for (const path of candidates) {
  const obj = eda[path];
  runtime[path] = {
    exists: obj !== undefined && obj !== null,
    methods: obj ? methods.filter((m) => typeof obj[m] === 'function') : [],
  };
}

return {
  env,
  project,
  schematics,
  paths,
  runtime,
};
