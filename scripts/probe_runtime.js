// 运行时能力全量探测（原型链版）。
//
// 用法：
//   lceda-pro invoke --session <id> --code-file scripts/probe_runtime.js
//
// 第一版用 Object.keys 只能拿到自身可枚举属性，方法挂在原型链上因此全空。
// 这里沿原型链收集属性名，并单独标记 eda[key] 本身是否可直接调用。

function collectMethods(obj) {
  const names = new Set();
  const chain = [];
  let cur = obj;
  let depth = 0;
  while (cur && depth < 8) {
    chain.push(cur.constructor && cur.constructor.name ? cur.constructor.name : typeof cur);
    for (const name of Object.getOwnPropertyNames(cur)) {
      if (name === 'constructor') continue;
      let type;
      try {
        type = typeof obj[name];
      } catch (e) {
        type = 'throw';
      }
      if (type === 'function') names.add(name);
    }
    cur = Object.getPrototypeOf(cur);
    depth += 1;
  }
  return { names: Array.from(names).sort(), chain };
}

const namespaces = {};
for (const key of Object.keys(eda)) {
  let obj;
  try {
    obj = eda[key];
  } catch (e) {
    namespaces[key] = { error: String(e && e.message ? e.message : e) };
    continue;
  }
  if (obj === null || (typeof obj !== 'object' && typeof obj !== 'function')) {
    namespaces[key] = { primitive: typeof obj };
    continue;
  }
  try {
    const { names, chain } = collectMethods(obj);
    namespaces[key] = { count: names.length, chain, methods: names };
  } catch (e) {
    namespaces[key] = { error: String(e && e.message ? e.message : e) };
  }
}

return {
  editorVersion: eda.sys_Environment.getEditorCurrentVersion(),
  isClient: eda.sys_Environment.isClient(),
  isHalfOfflineMode: eda.sys_Environment.isHalfOfflineMode(),
  namespaceCount: Object.keys(namespaces).length,
  namespaces,
};
