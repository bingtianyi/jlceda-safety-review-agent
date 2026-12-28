'use strict';

// PCB 索引层：把 scripts/extract_pcb.js 导出的 pcb_topology.json 变成可查询的结构。
//
// 职责边界：
//   - 只做「读与算」：索引、几何换算、工艺边界抽取。
//   - 不做任何判定 —— 判定在 rules/ 里，且必须遵守 evidence 分级。
//
// 单位（务必注意）：
//   pcb_topology.json 里坐标与线宽是 **mil**；工艺规则配置里的值标称 **mm**，
//   但实测部分字段的 unit 标注与数值量级对不上（例如阻焊扩张里出现 -25.4，
//   当 mm 讲不通）。因此本模块抽取工艺边界时**一律做量级校验**，
//   超出合理范围的值标记为 suspicious 且不参与判定，绝不照抄。

const fs = require('fs');
const path = require('path');

const MIL_TO_MM = 0.0254;

// NaN 也要拦住：typeof NaN === 'number'，放过去会让下游算出 NaN 距离，
// 而 NaN 与任何数比较都是 false，判定会静默走向「不报」。
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

const milToMm = (mil) => (isNum(mil) ? mil * MIL_TO_MM : null);
const mmToMil = (mm) => (isNum(mm) ? mm / MIL_TO_MM : null);

// ---------- 读取 ----------
function loadPcb(caseDir) {
  const p = path.join(caseDir, 'pcb_topology.json');
  if (!fs.existsSync(p)) return null;
  const pcb = JSON.parse(fs.readFileSync(p, 'utf8'));
  if (pcb.schema !== 'jlceda-pcb-topology/1') {
    throw new Error(`未知的 pcb_topology schema: ${pcb.schema}`);
  }
  return pcb;
}

// ---------- 几何 ----------
function dist(a, b) {
  if (!a || !b || !isNum(a.x) || !isNum(b.x) || !isNum(a.y) || !isNum(b.y)) return null;
  return Math.hypot(a.x - b.x, a.y - b.y);
}

// 焊盘外接矩形（mil）。
//
// pad 字段形如 ["RECT", 宽, 高, 0] / ["ELLIPSE", 宽, 高] —— 宽高是 mil，
// 形状字面量不参与计算。旋转取 pad.rotation（度，逆时针为正）。
// 非 90° 倍数时用外接矩形近似，这会**略微放大**包围盒，
// 因此用它做「越界」判断是偏保守的（可能多报，不会漏报）。
function padBox(pad) {
  if (!pad || !isNum(pad.x) || !isNum(pad.y)) return null;
  const shape = Array.isArray(pad.pad) ? pad.pad : null;
  const w = shape && isNum(shape[1]) ? shape[1] : 0;
  const h = shape && isNum(shape[2]) ? shape[2] : 0;
  const rot = isNum(pad.rotation) ? pad.rotation : 0;
  const rad = (rot * Math.PI) / 180;
  const cos = Math.abs(Math.cos(rad));
  const sin = Math.abs(Math.sin(rad));
  const bw = w * cos + h * sin;
  const bh = w * sin + h * cos;
  return {
    left: pad.x - bw / 2,
    right: pad.x + bw / 2,
    top: pad.y - bh / 2,
    bottom: pad.y + bh / 2,
    width: bw,
    height: bh,
    approximate: rot % 90 !== 0,
  };
}

function unionBox(boxes) {
  const valid = (boxes || []).filter(Boolean);
  if (!valid.length) return null;
  let left = Infinity;
  let right = -Infinity;
  let top = Infinity;
  let bottom = -Infinity;
  for (const b of valid) {
    if (b.left < left) left = b.left;
    if (b.right > right) right = b.right;
    if (b.top < top) top = b.top;
    if (b.bottom > bottom) bottom = b.bottom;
  }
  return {
    left,
    right,
    top,
    bottom,
    width: Math.abs(right - left),
    height: Math.abs(bottom - top),
  };
}

// 两个包围盒的最小间距（mil）。相交时返回 0。
// PCB 坐标系 Y 轴向下，因此不假设 top < bottom。
function boxGap(a, b) {
  if (!a || !b) return null;
  const dx = Math.max(0, Math.max(a.left, b.left) - Math.min(a.right, b.right));
  const dy = Math.max(0, Math.max(a.top, b.top) - Math.min(a.bottom, b.bottom));
  return Math.hypot(dx, dy);
}

function boxInside(inner, outer, margin) {
  if (!inner || !outer) return null;
  const m = margin || 0;
  return (
    inner.left >= outer.left + m &&
    inner.right <= outer.right - m &&
    inner.top >= outer.top + m &&
    inner.bottom <= outer.bottom - m
  );
}

// ---------- 索引 ----------
function buildPcbIndex(pcb) {
  const compByDes = new Map();
  const padsByDes = new Map();
  const padsByNet = new Map();
  const compsByNet = new Map();

  for (const c of pcb.components || []) {
    compByDes.set(c.designator, c);
    const pads = c.pads || [];
    padsByDes.set(c.designator, pads);
    const netsOnComp = new Set();
    for (const p of pads) {
      if (!p.net) continue;
      if (!padsByNet.has(p.net)) padsByNet.set(p.net, []);
      padsByNet.get(p.net).push({ ...p, designator: c.designator });
      netsOnComp.add(p.net);
    }
    for (const n of netsOnComp) {
      if (!compsByNet.has(n)) compsByNet.set(n, new Set());
      compsByNet.get(n).add(c.designator);
    }
  }

  const tracksByNet = new Map();
  for (const t of pcb.tracks || []) {
    if (!t.net) continue;
    if (!tracksByNet.has(t.net)) tracksByNet.set(t.net, []);
    tracksByNet.get(t.net).push(t);
  }

  const viasByNet = new Map();
  for (const v of pcb.vias || []) {
    if (!v.net) continue;
    if (!viasByNet.has(v.net)) viasByNet.set(v.net, []);
    viasByNet.get(v.net).push(v);
  }

  const freePadsByNet = new Map();
  for (const p of pcb.freePads || []) {
    if (!p.net) continue;
    if (!freePadsByNet.has(p.net)) freePadsByNet.set(p.net, []);
    freePadsByNet.get(p.net).push(p);
  }

  const layerById = new Map((pcb.layers || []).map((l) => [l.id, l]));

  return {
    pcb,
    compByDes,
    padsByDes,
    padsByNet,
    compsByNet,
    tracksByNet,
    viasByNet,
    freePadsByNet,
    layerById,
    // 器件外接矩形（由全部焊盘推得）
    compBox(designator) {
      const pads = padsByDes.get(designator) || [];
      return unionBox(pads.map(padBox));
    },
    // 该器件在该网络上的焊盘（PCB 侧），用于把原理图引脚定位到坐标
    padsOf(designator, net) {
      const pads = padsByDes.get(designator) || [];
      return net ? pads.filter((p) => p.net === net) : pads;
    },
  };
}

// ---------- 工艺边界抽取 ----------
//
// 只抽取「量级合理」的字段。判据：PCB 工艺参数落在下列区间外即视为可疑，
// 标记 suspicious 并排除 —— 宁可少报边界，不可拿一个讲不通的数去判定。
const SANE_RANGES_MM = {
  trackWidth: [0.05, 10],
  viaInner: [0.1, 20],
  viaOuter: [0.2, 30],
  clearance: [0.05, 5],
  diffPairSpacing: [0.05, 5],
  lengthTolerance: [0.01, 5],
  maskExpansion: [-1, 1],
};

function pickSane(value, rangeKey) {
  if (typeof value !== 'number') return { value: null, suspicious: true, reason: 'not-a-number' };
  const [lo, hi] = SANE_RANGES_MM[rangeKey];
  if (value < lo || value > hi) {
    return { value, suspicious: true, reason: `超出合理区间 [${lo}, ${hi}] mm` };
  }
  return { value, suspicious: false, reason: null };
}

function formOf(node) {
  return node && typeof node === 'object' && node.form ? node.form : null;
}

// 默认分支：优先 isSetDefault，其次 copperThickness1oz，最后「只有一个分支就取它」。
//
// 【为什么要有单分支兜底】
// 2026-12-28 实测：自定义配置的分支键可以是 `Default`（ODrive 板），
// 内置工艺表与部分自定义配置则是 `viaSize` —— 后者既没有 isSetDefault、
// 也不叫 copperThickness1oz。没有兜底的话这些配置会被判成「取不到限值」，
// 整条工艺边界检查静默跳过 —— 看起来像「没问题」，实际是「没查」。
// 只有**恰好一个**分支时才兜底：多个分支都没有标记就是真歧义，宁可不取。
function defaultBranch(node) {
  if (!node || typeof node !== 'object') return null;
  const keys = Object.keys(node);
  const flagged = keys.find((k) => node[k] && node[k].isSetDefault);
  if (flagged) return { key: flagged, node: node[flagged] };
  if (node.copperThickness1oz) return { key: 'copperThickness1oz', node: node.copperThickness1oz };
  const real = keys.filter((k) => node[k] && typeof node[k] === 'object');
  if (real.length === 1) return { key: real[0], node: node[real[0]] };
  return null;
}

// ---------- 配置变体 ----------
//
// 2026-12-28 在四块真实板上实测出**三种**设计规则配置结构，此前只支持第一种：
//
//   A. 内置工艺能力表（如 `JLCPCB Capability(Two Layers Board)`）
//      Track.<分支>.form.{strokeWidthMin, strokeWidthDefault, strokeWidthMax}
//      Safe Spacing.<分支>.table              单位 mm
//   B. 自定义配置（铜厚分支，mm）
//      Track.<分支>.form.data.<n>.{minValue, defaultValue, maxValue}
//      Safe Spacing.<分支>.tables.<n>.content  单位 mm
//   C. 自定义配置（规则组分支，mil）
//      分支键是 `Default` 而不是铜厚名；单位写在分支的 `unit` 字段里，为 mil
//      —— 取值必须换算，拿 mil 当 mm 会把限值放大 39.4 倍。
//
// 三者的**分支键**也不同：A/B 是 copperThickness1oz/2oz，C 是 Default / Plane_Default /
// Copper_<区域>（按覆铜区域与网络类分组，ODrive 板上有 18 个）。
//
// 因此下面三个读取器都不写死结构，先试直接字段，再试 data/tables 包装。

// 分支的单位换算系数。缺省按 mm —— 内置工艺表上原本就没有 unit 字段。
// 换算用文件顶部已声明的 MIL_TO_MM（0.0254）。
function unitScale(node, fallbackUnit) {
  const u = String((node && node.unit) || fallbackUnit || 'mm').toLowerCase();
  return u === 'mil' ? MIL_TO_MM : 1;
}

// 取 form.data 里启用的一组（status 非 0）。返回 { key, node } 或 null。
function enabledDataGroup(form) {
  if (!form || !form.data || typeof form.data !== 'object') return null;
  const keys = Object.keys(form.data);
  const on = keys.find((k) => {
    const g = form.data[k];
    return g && typeof g === 'object' && g.status !== 0;
  });
  const key = on || keys[0];
  return key === undefined ? null : { key, node: form.data[key] };
}

// 「min / default / max」三件套：直接字段或 data 包装，两种写法都认。
// 返回 { min, default, max }（原始值，未换算）。
function tripleOf(form) {
  if (!form) return null;
  if (typeof form.strokeWidthMin === 'number' || typeof form.strokeWidthMax === 'number') {
    return {
      min: form.strokeWidthMin,
      default: form.strokeWidthDefault,
      max: form.strokeWidthMax,
      shape: 'direct',
    };
  }
  const g = enabledDataGroup(form);
  if (g && g.node && typeof g.node === 'object') {
    return {
      min: g.node.minValue,
      default: g.node.defaultValue,
      max: g.node.maxValue,
      shape: `data[${g.key}]`,
    };
  }
  return null;
}

// 间距矩阵：内置是 `table`，自定义是 `tables.<n>.content`。
function spacingTableOf(branchNode) {
  if (!branchNode) return null;
  if (Array.isArray(branchNode.table) && branchNode.table.length) {
    return { table: branchNode.table, shape: 'table' };
  }
  const tables = branchNode.tables;
  if (tables && typeof tables === 'object') {
    const keys = Object.keys(tables);
    const on = keys.find((k) => tables[k] && tables[k].status !== 0);
    const key = on || keys[0];
    if (key !== undefined && tables[key] && Array.isArray(tables[key].content)) {
      return { table: tables[key].content, shape: `tables[${key}].content` };
    }
  }
  return null;
}

// 同一配置里**其它分支**的关键值是否与默认分支一致。
// 不一致说明不同对象适用不同限值，而导出里拿不到「哪个对象归哪个分支」，
// 此时拿默认分支判所有对象就是拿错标准 —— 因此调用方必须降级而不是照判。
//
// 【铜厚分支不算分歧】
// `copperThickness1oz` / `copperThickness2oz` 是**按铜厚**分的，当前生效哪一个
// 已由 `isSetDefault` 指明，因此它不构成「哪个对象归哪个分支」的歧义。
// 真正有歧义的是按对象分的分支：`Plane_*`（内层平面）、`Copper_*`（覆铜区域 / 网络类）——
// 2026-12-28 在天空星 ODrive 板上实测到 18 个这类分支，取值恰好全部相同，
// 所以必须**逐个核对**而不是假设它们一致。
const COPPER_THICKNESS_BRANCH = /^copperThickness/i;

function branchDisagreement(group, pickFn) {
  if (!group || typeof group !== 'object') return null;
  const def = defaultBranch(group);
  if (!def) return null;
  const base = pickFn(def.node);
  if (base === null || base === undefined) return null;
  const diffs = [];
  const checked = [];
  for (const [k, node] of Object.entries(group)) {
    if (k === def.key) continue;
    if (COPPER_THICKNESS_BRANCH.test(k)) continue;
    const v = pickFn(node);
    if (v === null || v === undefined) continue;
    checked.push(k);
    if (Math.abs(v - base) > 1e-9) diffs.push({ key: k, value: v });
  }
  return { defaultKey: def.key, defaultValue: base, others: diffs, checked };
}

function extractProcessLimits(rules) {
  const out = {
    available: false,
    configName: null,
    track: null,
    via: null,
    diffPair: null,
    holeToHole: null,
    safeSpacing: null,
    solderMask: null,
    pasteMask: null,
    warnings: [],
  };
  if (!rules || !rules.config) {
    out.warnings.push('工程未导出设计规则配置，工艺边界类检查不适用');
    return out;
  }

  out.available = true;
  out.configName = rules.name || null;
  const cfg = rules.config;
  // 配置变体与单位如实记下来 —— 评审要能核验「限值是从哪种结构、哪个单位读出来的」
  out.variant = null;
  out.units = {};

  // 线宽
  const trackGroup = cfg.Physics && cfg.Physics.Track;
  const trackBranch = defaultBranch(trackGroup);
  const trackForm = formOf(trackBranch && trackBranch.node);
  const trackTriple = tripleOf(trackForm);
  if (trackBranch && trackTriple) {
    const k = unitScale(trackBranch.node);
    out.units.track = (trackBranch.node && trackBranch.node.unit) || 'mm';
    out.track = {
      copper: trackBranch.key,
      shape: trackTriple.shape,
      min: pickSane(typeof trackTriple.min === 'number' ? trackTriple.min * k : trackTriple.min, 'trackWidth'),
      default: pickSane(typeof trackTriple.default === 'number' ? trackTriple.default * k : trackTriple.default, 'trackWidth'),
      max: pickSane(typeof trackTriple.max === 'number' ? trackTriple.max * k : trackTriple.max, 'trackWidth'),
    };
    if (trackTriple.shape !== 'direct') out.variant = 'custom-data';
  }

  // 过孔。旧实现写死 `viaSize` 键，而自定义配置的键可能是 `Default`。
  const viaGroup = cfg.Physics && cfg.Physics['Via Size'];
  const viaBranch = defaultBranch(viaGroup);
  const viaForm = formOf(viaBranch && viaBranch.node);
  if (viaBranch && viaForm) {
    const k = unitScale(viaBranch.node);
    out.units.via = (viaBranch.node && viaBranch.node.unit) || 'mm';
    const sc = (v) => (typeof v === 'number' ? v * k : v);
    out.via = {
      copper: viaBranch.key,
      innerMin: pickSane(sc(viaForm.viaInnerdiameterMin), 'viaInner'),
      innerDefault: pickSane(sc(viaForm.viaInnerdiameterDefault), 'viaInner'),
      innerMax: pickSane(sc(viaForm.viaInnerdiameterMax), 'viaInner'),
      outerMin: pickSane(sc(viaForm.viaOuterdiameterMin), 'viaOuter'),
      outerDefault: pickSane(sc(viaForm.viaOuterdiameterDefault), 'viaOuter'),
      outerMax: pickSane(sc(viaForm.viaOuterdiameterMax), 'viaOuter'),
    };
  }

  // 差分对。长度公差有独立的 toleranceUnit（实测 ODrive 板上写成 'mil'），
  // 线宽与间距在自定义配置里包在 strokeWidthTables / diffPairSpacingTables 里。
  const dpBranch =
    (cfg.Physics && cfg.Physics['Differential Pair'] && cfg.Physics['Differential Pair'].differentialPair) ||
    (defaultBranch(cfg.Physics && cfg.Physics['Differential Pair']) || {}).node ||
    null;
  const dpForm = formOf(dpBranch);
  if (dpForm) {
    const k = unitScale(dpBranch);
    const tolK = unitScale(dpBranch, dpForm.toleranceUnit);
    out.units.diffPair = (dpBranch && dpBranch.unit) || 'mm';
    out.units.diffPairTolerance = dpForm.toleranceUnit || (dpBranch && dpBranch.unit) || 'mm';
    const widthT = tripleOf(dpForm.strokeWidthTables ? { data: dpForm.strokeWidthTables.data } : null);
    const spT = tripleOf(dpForm.diffPairSpacingTables ? { data: dpForm.diffPairSpacingTables.data } : null);
    const sc = (v) => (typeof v === 'number' ? v * k : v);
    out.diffPair = {
      lengthTolerance: pickSane(
        typeof dpForm.differentailPairLenTolerMax === 'number'
          ? dpForm.differentailPairLenTolerMax * tolK
          : dpForm.differentailPairLenTolerMax,
        'lengthTolerance'
      ),
      spacingMin: pickSane(
        spT ? sc(spT.min) : sc(dpForm.differentailPairSpacingMin),
        'diffPairSpacing'
      ),
      spacingDefault: pickSane(
        spT ? sc(spT.default) : sc(dpForm.differentailPairSpacingDefault),
        'diffPairSpacing'
      ),
      widthMin: pickSane(widthT ? sc(widthT.min) : sc(dpForm.strokeWidthMin), 'trackWidth'),
      widthDefault: pickSane(
        widthT ? sc(widthT.default) : sc(dpForm.strokeWidthDefault),
        'trackWidth'
      ),
      widthMax: pickSane(widthT ? sc(widthT.max) : sc(dpForm.strokeWidthMax), 'trackWidth'),
    };
  }

  // 孔间距
  const otherGroup = cfg.Spacing && cfg.Spacing['Other Spacing'];
  const otherBranch =
    (otherGroup && otherGroup.otherClearance) || (defaultBranch(otherGroup) || {}).node || null;
  const otherForm = formOf(otherBranch);
  if (otherForm) {
    const k = unitScale(otherBranch);
    out.units.holeToHole = (otherBranch && otherBranch.unit) || 'mm';
    out.holeToHole = pickSane(
      typeof otherForm.hole2Hole === 'number' ? otherForm.hole2Hole * k : otherForm.hole2Hole,
      'clearance'
    );
  }

  // 安全间距矩阵。取默认分支；但**必须核对其它分支是否与它一致** ——
  // 自定义配置按覆铜区域 / 网络类分组（ODrive 板上 18 个分支），
  // 分支间取值不同时，导出里拿不到「哪个对象归哪个分支」，拿默认分支判全部就是拿错标准。
  const safeGroup = cfg.Spacing && cfg.Spacing['Safe Spacing'];
  const safeBranch = defaultBranch(safeGroup);
  const safeTable = spacingTableOf(safeBranch && safeBranch.node);
  if (safeBranch && safeTable) {
    const k = unitScale(safeBranch.node);
    out.units.safeSpacing = (safeBranch.node && safeBranch.node.unit) || 'mm';
    const first = safeTable.table[0];
    const rawTT = Array.isArray(first) ? first[0] : null;

    // 其它分支的 Track×Track 是否与默认分支一致
    const disagree = branchDisagreement(safeGroup, (node) => {
      const t = spacingTableOf(node);
      if (!t) return null;
      const f = t.table[0];
      const v = Array.isArray(f) ? f[0] : null;
      return typeof v === 'number' ? v * unitScale(node) : null;
    });

    out.safeSpacing = {
      copper: safeBranch.key,
      shape: safeTable.shape,
      branchCount: Object.keys(safeGroup || {}).length,
      trackToTrack:
        disagree && disagree.others.length
          ? { value: null, suspicious: true, reason: 'branch-disagreement' }
          : pickSane(typeof rawTT === 'number' ? rawTT * k : rawTT, 'clearance'),
      columns: safeBranch.node.column,
      rows: safeBranch.node.row,
      table: safeTable.table,
      // 矩阵本身按 mm 归一后交出去，规则侧不再关心原始单位
      tableMm: safeTable.table.map((row) =>
        Array.isArray(row) ? row.map((v) => (typeof v === 'number' ? v * k : v)) : row
      ),
    };
    if (disagree && disagree.others.length) {
      out.warnings.push(
        `安全间距矩阵有 ${disagree.others.length} 个按对象分的分支与默认分支 ${disagree.defaultKey} 的 ` +
          `Track×Track 不一致（默认 ${disagree.defaultValue}，如 ${disagree.others[0].key}=${disagree.others[0].value}）` +
          ' —— 导出里拿不到「哪个对象归哪个分支」，因此不拿默认分支判全部'
      );
    }
    if (safeTable.shape !== 'table') out.variant = out.variant || 'custom-tables';
  }

  // 阻焊 / 钢网扩张。实测这两组里混着讲不通的值（如 -25.4），
  // 因此逐字段过一遍量级校验，被排除的字段会进 warnings。
  const maskGroup = (groupName, nodeName) => {
    const g = cfg.Expansion && cfg.Expansion[groupName];
    const branch = (g && g[nodeName]) || (defaultBranch(g) || {}).node || null;
    const form = formOf(branch);
    if (!form) return null;
    const k = unitScale(branch);
    const picked = {};
    for (const [key, v] of Object.entries(form)) {
      picked[key] = pickSane(typeof v === 'number' ? v * k : v, 'maskExpansion');
    }
    return picked;
  };
  out.solderMask = maskGroup('Solder Mask Expansion', 'solderMaskExpansion');
  out.pasteMask = maskGroup('Paste Mask Expansion', 'pasteMaskExpansion');

  // 汇总可疑值 —— 让「为什么没用某个参数」可核验
  const walk = (prefix, node) => {
    if (!node || typeof node !== 'object') return;
    for (const [k, v] of Object.entries(node)) {
      if (v && typeof v === 'object' && 'suspicious' in v) {
        if (v.suspicious) {
          out.warnings.push(
            `工艺参数 ${prefix}.${k} = ${v.value} 被排除：${v.reason}`
          );
        }
      } else if (v && typeof v === 'object') {
        walk(`${prefix}.${k}`, v);
      }
    }
  };
  walk('track', out.track);
  walk('via', out.via);
  walk('diffPair', out.diffPair);
  walk('solderMask', out.solderMask);
  walk('pasteMask', out.pasteMask);

  return out;
}

// 规则侧取用工艺参数的唯一入口：只有通过了量级校验的值才返回数值。
// 被排除的字段仍然保留在结构里（带 suspicious 与 reason），便于核验「为什么没用它」，
// 但絕不能被当成可用值参与判定。
function usableLimit(entry) {
  if (!entry || entry.suspicious) return null;
  return typeof entry.value === 'number' ? entry.value : null;
}

module.exports = {
  loadPcb,
  buildPcbIndex,
  extractProcessLimits,
  usableLimit,
  milToMm,
  mmToMil,
  dist,
  padBox,
  unionBox,
  boxGap,
  boxInside,
  SANE_RANGES_MM,
};
