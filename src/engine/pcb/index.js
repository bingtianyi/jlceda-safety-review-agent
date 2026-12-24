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

// 默认铜厚分支：优先 isSetDefault，其次 copperThickness1oz。
function defaultBranch(node) {
  if (!node || typeof node !== 'object') return null;
  const keys = Object.keys(node);
  const flagged = keys.find((k) => node[k] && node[k].isSetDefault);
  if (flagged) return { key: flagged, node: node[flagged] };
  if (node.copperThickness1oz) return { key: 'copperThickness1oz', node: node.copperThickness1oz };
  return null;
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

  // 线宽
  const trackBranch = defaultBranch(cfg.Physics && cfg.Physics.Track);
  const trackForm = formOf(trackBranch && trackBranch.node);
  if (trackForm) {
    out.track = {
      copper: trackBranch.key,
      min: pickSane(trackForm.strokeWidthMin, 'trackWidth'),
      default: pickSane(trackForm.strokeWidthDefault, 'trackWidth'),
      max: pickSane(trackForm.strokeWidthMax, 'trackWidth'),
    };
  }

  // 过孔
  const viaForm = formOf(cfg.Physics && cfg.Physics['Via Size'] && cfg.Physics['Via Size'].viaSize);
  if (viaForm) {
    out.via = {
      innerMin: pickSane(viaForm.viaInnerdiameterMin, 'viaInner'),
      innerDefault: pickSane(viaForm.viaInnerdiameterDefault, 'viaInner'),
      innerMax: pickSane(viaForm.viaInnerdiameterMax, 'viaInner'),
      outerMin: pickSane(viaForm.viaOuterdiameterMin, 'viaOuter'),
      outerDefault: pickSane(viaForm.viaOuterdiameterDefault, 'viaOuter'),
      outerMax: pickSane(viaForm.viaOuterdiameterMax, 'viaOuter'),
    };
  }

  // 差分对
  const dpForm = formOf(
    cfg.Physics && cfg.Physics['Differential Pair'] && cfg.Physics['Differential Pair'].differentialPair
  );
  if (dpForm) {
    out.diffPair = {
      lengthTolerance: pickSane(dpForm.differentailPairLenTolerMax, 'lengthTolerance'),
      spacingMin: pickSane(dpForm.differentailPairSpacingMin, 'diffPairSpacing'),
      spacingDefault: pickSane(dpForm.differentailPairSpacingDefault, 'diffPairSpacing'),
      widthMin: pickSane(dpForm.strokeWidthMin, 'trackWidth'),
      widthDefault: pickSane(dpForm.strokeWidthDefault, 'trackWidth'),
      widthMax: pickSane(dpForm.strokeWidthMax, 'trackWidth'),
    };
  }

  // 孔间距
  const otherForm = formOf(
    cfg.Spacing && cfg.Spacing['Other Spacing'] && cfg.Spacing['Other Spacing'].otherClearance
  );
  if (otherForm) {
    out.holeToHole = pickSane(otherForm.hole2Hole, 'clearance');
  }

  // 安全间距矩阵：只取 Track×Track 这一格（矩阵第一行第一列）
  const safeBranch = defaultBranch(cfg.Spacing && cfg.Spacing['Safe Spacing']);
  if (safeBranch && Array.isArray(safeBranch.node.table) && safeBranch.node.table.length) {
    const first = safeBranch.node.table[0];
    out.safeSpacing = {
      copper: safeBranch.key,
      trackToTrack: pickSane(Array.isArray(first) ? first[0] : null, 'clearance'),
      columns: safeBranch.node.column,
      rows: safeBranch.node.row,
      table: safeBranch.node.table,
    };
  }

  // 阻焊 / 钢网扩张。实测这两组里混着讲不通的值（如 -25.4），
  // 因此逐字段过一遍量级校验，被排除的字段会进 warnings。
  const maskGroup = (groupName, nodeName) => {
    const form = formOf(cfg.Expansion && cfg.Expansion[groupName] && cfg.Expansion[groupName][nodeName]);
    if (!form) return null;
    const picked = {};
    for (const [k, v] of Object.entries(form)) picked[k] = pickSane(v, 'maskExpansion');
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
