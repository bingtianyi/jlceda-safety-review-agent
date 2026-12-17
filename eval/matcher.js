'use strict';

// 匹配器：把审查结论（findings）与人工标注（ground truth）做一对一配对。
//
// 设计原则：
//   1. 匹配规则必须机器可判定，不含主观判断 —— 否则召回率不可信。
//   2. 一个 GT 最多被一个 finding 认领；重复命中同一 GT 的多余 finding 计入 duplicate（属 FP）。
//   3. 采用最大二分图匹配（Kuhn 增广路），而非贪心 —— 避免"配对顺序影响结果"。
//   4. 依据不足（insufficient_evidence）的结论不参与召回计算，单独统计。

const { TAXONOMY, SEVERITY_WEIGHT, isKnownCategory, isKnownSeverity } = require('./taxonomy');

// ---------- 归一化 ----------
// 位号大小写、前后空格、不可见字符都可能不一致，统一后再比。
function normToken(s) {
  return String(s == null ? '' : s)
    .replace(/[\s\u00a0\u3000]+/g, '')
    .toUpperCase();
}

function normList(arr) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const v of arr) {
    const t = normToken(v);
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}

// ---------- 位置重叠判定 ----------
// 三类定位信息（器件 / 网络 / 引脚）任一有交集即视为"定位到了同一处"。
// 理由：不同审查路径给出的定位粒度不同（有的只能到器件，有的能到引脚），
// 强制统一粒度会把"找到了但说得粗"误判成漏检。
function locationOverlap(a, b) {
  for (const key of ['components', 'nets', 'pins']) {
    const sa = new Set(a[key] || []);
    for (const v of b[key] || []) if (sa.has(v)) return true;
  }
  return false;
}

// 定位粒度：pin > net > component > none。用于报告"结论精度"。
function locationSpecificity(loc) {
  if ((loc.pins || []).length) return 'pin';
  if ((loc.nets || []).length) return 'net';
  if ((loc.components || []).length) return 'component';
  return 'none';
}

// ---------- 依据可核验性 ----------
// 一条结论要算"可核验"，必须同时给出：手册来源、参数名、手册数值。
// 缺任何一项都意味着评审无法复核 —— 这正是本项目区别于通用大模型问答的核心要求。
function evidenceVerifiable(ev) {
  if (!ev || typeof ev !== 'object') return { ok: false, missing: ['evidence'] };
  const missing = [];
  if (!ev.datasheet) missing.push('datasheet');
  if (!ev.parameter) missing.push('parameter');
  if (ev.value === undefined || ev.value === null || ev.value === '') missing.push('value');
  return { ok: missing.length === 0, missing };
}

// ---------- 归一化一条记录 ----------
function normalizeItem(raw, kind, index) {
  const problems = [];
  const category = String(raw.category || '').trim();
  if (!isKnownCategory(category)) problems.push(`未知 category: ${JSON.stringify(raw.category)}`);

  const severityRaw = String(raw.severity || '').trim().toLowerCase();
  const severity = isKnownSeverity(severityRaw) ? severityRaw : null;
  if (!severity) problems.push(`未知 severity: ${JSON.stringify(raw.severity)}`);

  const loc = {
    components: normList(raw.components),
    nets: normList(raw.nets),
    pins: normList(raw.pins),
  };
  if (!loc.components.length && !loc.nets.length && !loc.pins.length) {
    problems.push('缺少定位信息（components / nets / pins 均为空）');
  }

  return {
    kind,
    index,
    raw,
    id: raw.id || `${kind}#${index}`,
    category,
    severity,
    location: loc,
    specificity: locationSpecificity(loc),
    status: kind === 'finding' ? String(raw.status || 'confirmed').trim() : 'confirmed',
    evidence: raw.evidence || null,
    evidenceCheck: kind === 'finding' ? evidenceVerifiable(raw.evidence) : null,
    problems,
  };
}

// ---------- 匹配谓词 ----------
function isMatch(gt, finding) {
  if (gt.category !== finding.category) return false;
  return locationOverlap(gt.location, finding.location);
}

// ---------- 最大二分图匹配（Kuhn） ----------
function maxBipartiteMatching(adj, nLeft) {
  const matchRight = new Array(adj._nRight).fill(-1);
  function tryKuhn(u, visited) {
    for (const v of adj[u]) {
      if (visited[v]) continue;
      visited[v] = true;
      if (matchRight[v] === -1 || tryKuhn(matchRight[v], visited)) {
        matchRight[v] = u;
        return true;
      }
    }
    return false;
  }
  let matched = 0;
  for (let u = 0; u < nLeft; u++) {
    const visited = new Array(adj._nRight).fill(false);
    if (tryKuhn(u, visited)) matched++;
  }
  return { matchRight, matched };
}

// ---------- 主入口 ----------
function evaluate(groundTruth, findings) {
  const gt = (groundTruth.hazards || []).map((h, i) => normalizeItem(h, 'gt', i));
  const all = (findings.findings || []).map((f, i) => normalizeItem(f, 'finding', i));

  const invalid = [...gt, ...all].filter((x) => x.problems.length);

  // 只有 confirmed 的结论参与召回；依据不足单独统计
  const confirmed = all.filter((f) => f.status === 'confirmed');
  const insufficient = all.filter((f) => f.status !== 'confirmed');

  const usableGt = gt.filter((g) => !g.problems.length);
  const usableFindings = confirmed.filter((f) => !f.problems.length);

  // 构造邻接表：左 = GT，右 = finding
  const adj = [];
  adj._nRight = usableFindings.length;
  for (let i = 0; i < usableGt.length; i++) {
    const row = [];
    for (let j = 0; j < usableFindings.length; j++) {
      if (isMatch(usableGt[i], usableFindings[j])) row.push(j);
    }
    adj.push(row);
  }

  const { matchRight, matched } = maxBipartiteMatching(adj, usableGt.length);

  // 反查：finding -> gt
  const findingToGt = new Map();
  for (let j = 0; j < matchRight.length; j++) {
    if (matchRight[j] !== -1) findingToGt.set(j, matchRight[j]);
  }

  const tpPairs = [];
  const missedGt = [];
  const severityMismatch = [];

  for (let i = 0; i < usableGt.length; i++) {
    const j = matchRight.indexOf(i);
    if (j === -1) {
      missedGt.push(usableGt[i]);
    } else {
      const f = usableFindings[j];
      tpPairs.push({ gt: usableGt[i], finding: f });
      if (usableGt[i].severity && f.severity && usableGt[i].severity !== f.severity) {
        severityMismatch.push({ gt: usableGt[i], finding: f });
      }
    }
  }

  // 未配对的 confirmed finding：区分"重复命中同一 GT"与"纯误报"
  const falsePositives = [];
  const duplicates = [];
  for (let j = 0; j < usableFindings.length; j++) {
    if (findingToGt.has(j)) continue;
    const f = usableFindings[j];
    const alsoMatched = adj.some((row, i) => row.includes(j) && matchRight.indexOf(i) !== -1);
    if (alsoMatched) duplicates.push(f);
    else falsePositives.push(f);
  }

  const TP = tpPairs.length;
  const FP = falsePositives.length + duplicates.length;
  const FN = missedGt.length;
  const GT = usableGt.length;

  // 依据不足的结论里，有多少其实指对了位置（"找到了但给不出依据"）
  const insufficientPointingReal = insufficient.filter((f) =>
    usableGt.some((g) => isMatch(g, f))
  );

  const recall = GT === 0 ? null : TP / GT;
  const precision = TP + FP === 0 ? null : TP / (TP + FP);
  const f1 =
    recall === null || precision === null || recall + precision === 0
      ? null
      : (2 * recall * precision) / (recall + precision);

  // 加权召回：高危漏检代价更高
  const totalWeight = usableGt.reduce((s, g) => s + (SEVERITY_WEIGHT[g.severity] || 1), 0);
  const hitWeight = tpPairs.reduce((s, p) => s + (SEVERITY_WEIGHT[p.gt.severity] || 1), 0);
  const weightedRecall = totalWeight === 0 ? null : hitWeight / totalWeight;

  // 依据可核验率（只统计参与召回的结论）
  const verifiableCount = usableFindings.filter((f) => f.evidenceCheck.ok).length;
  const evidenceRate =
    usableFindings.length === 0 ? null : verifiableCount / usableFindings.length;

  // 按类别拆分
  const byCategory = {};
  for (const key of Object.keys(TAXONOMY)) {
    const g = usableGt.filter((x) => x.category === key);
    const t = tpPairs.filter((p) => p.gt.category === key);
    const fp = [...falsePositives, ...duplicates].filter((x) => x.category === key);
    if (!g.length && !fp.length) continue;
    byCategory[key] = {
      name: TAXONOMY[key].name,
      gt: g.length,
      tp: t.length,
      fn: g.length - t.length,
      fp: fp.length,
      recall: g.length === 0 ? null : t.length / g.length,
    };
  }

  // 按严重度拆分漏检
  const missedBySeverity = {};
  for (const g of missedGt) {
    const s = g.severity || 'unknown';
    missedBySeverity[s] = (missedBySeverity[s] || 0) + 1;
  }

  return {
    counts: {
      gt: GT,
      findingsTotal: all.length,
      confirmed: confirmed.length,
      insufficient: insufficient.length,
      insufficientPointingReal: insufficientPointingReal.length,
      tp: TP,
      fp: FP,
      fn: FN,
      duplicates: duplicates.length,
      pureFalsePositives: falsePositives.length,
      invalid: invalid.length,
    },
    metrics: {
      recall,
      precision,
      f1,
      weightedRecall,
      evidenceRate,
      severityMismatch: severityMismatch.length,
    },
    byCategory,
    missedBySeverity,
    details: {
      missed: missedGt,
      falsePositives,
      duplicates,
      insufficient,
      insufficientPointingReal,
      invalid,
      severityMismatch,
      tpPairs,
    },
    // 供报告层直接使用，避免重复计算
    _normalized: { gt, confirmed, insufficient },
  };
}

module.exports = {
  evaluate,
  normalizeItem,
  isMatch,
  locationOverlap,
  locationSpecificity,
  evidenceVerifiable,
  normToken,
  normList,
};
