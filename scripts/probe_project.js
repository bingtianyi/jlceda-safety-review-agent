// 读取当前工程的文档树结构（工程树异步更新，需先 waitForReady）。
//
// 用法：
//   lceda-pro invoke --session <id> --code-file scripts/probe_project.js

const out = {};
const safe = async (label, fn) => {
  try {
    out[label] = await fn();
  } catch (e) {
    out[label] = { error: String(e && e.message ? e.message : e) };
  }
};

// 工程树异步更新：先等 ready，失败也继续读，记录原始结果。
await safe('readyState_before', () => eda.dmt_Project.getReadyState());
await safe('waitForReady', () => eda.dmt_Project.waitForReady());
await safe('readyState_after', () => eda.dmt_Project.getReadyState());

await safe('currentProject', () => eda.dmt_Project.getCurrentProjectInfo());
await safe('allProjectsUuid', () => eda.dmt_Project.getAllProjectsUuid());
await safe('schematics', () => eda.dmt_Schematic.getAllSchematicsInfo());
await safe('boards', () => eda.dmt_Board.getAllBoardsInfo());
await safe('pcbs', () => eda.dmt_Pcb.getAllPcbsInfo());

return out;
