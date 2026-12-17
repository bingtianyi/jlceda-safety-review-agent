// 探测文件系统路径与当前会话状态（不枚举账号内已有工程，避免触碰无关资料）。
//
// 用法：
//   lceda-pro invoke --session <id> --code-file scripts/probe_paths.js

const result = {};

result.env = {
  editorVersion: eda.sys_Environment.getEditorCurrentVersion(),
  isClient: eda.sys_Environment.isClient(),
  isHalfOfflineMode: eda.sys_Environment.isHalfOfflineMode(),
};

result.currentProject = await eda.dmt_Project.getCurrentProjectInfo();

const safe = async (label, fn) => {
  try {
    result[label] = await fn();
  } catch (e) {
    result[label] = { error: String(e && e.message ? e.message : e) };
  }
};

await safe('projectsPaths', () => eda.sys_FileSystem.getProjectsPaths());
await safe('edaPath', () => eda.sys_FileSystem.getEdaPath());
await safe('documentsPath', () => eda.sys_FileSystem.getDocumentsPath());
await safe('librariesPaths', () => eda.sys_FileSystem.getLibrariesPaths());
await safe('clientDirectoryConfig', () => eda.sys_FileSystem.getClientDirectoryConfig());

return result;
