'use strict';

// 证据等级模型 —— 审查引擎的核心约束。
//
// 本项目与通用大模型问答的根本差异：结论必须绑定到可核验的证据。
// 因此每一条证据都带等级，等级决定它能支撑什么强度的结论。
//
// 关键规则（由 canSupportConfirmed 强制执行）：
//   只有 verified / extracted 级证据能支撑 confirmed 结论。
//   inferred 级证据只能用于定位可疑点，结论状态必须是 insufficient_evidence。
//   unknown 不是证据，是缺口 —— 必须如实上报，不许用推测填补。
//
// 这条规则是本项目"不猜"的实现方式，也是评审逐条核验时最容易被验证的一点。

const LEVEL = {
  // 直接来自工程文件本身，未经任何推断。例：网络名、引脚连接关系、器件 props 字段。
  verified: 3,
  // 来自器件手册的结构化抽取，带可核验出处（页码 / 表格名 / 参数名）。
  extracted: 2,
  // 由规则或模型推断得出，无直接出处。例：从网络名 "3V3" 推出标称电压 3.3V。
  inferred: 1,
  // 取不到。不是证据，是证据缺口。
  unknown: 0,
};

const LEVEL_NAME = Object.keys(LEVEL);

// 能否支撑 confirmed 结论
function canSupportConfirmed(level) {
  return (LEVEL[level] || 0) >= LEVEL.extracted;
}

// 构造一条证据。source 必须是可核验的定位信息，不接受空串。
function makeEvidence({ level, kind, source, parameter, value, unit, note }) {
  if (!LEVEL_NAME.includes(level)) {
    throw new Error(`未知证据等级: ${JSON.stringify(level)}`);
  }
  if (level === 'unknown') {
    // unknown 允许没有 source，但必须说明缺什么
    return {
      level,
      kind: kind || 'missing',
      source: source || null,
      parameter: parameter || null,
      value: null,
      unit: null,
      note: note || '未取得该参数',
    };
  }
  if (!source) {
    throw new Error(`证据等级 ${level} 必须提供可核验的 source`);
  }
  return {
    level,
    kind: kind || 'unspecified',
    source,
    parameter: parameter === undefined ? null : parameter,
    value: value === undefined ? null : value,
    unit: unit === undefined ? null : unit,
    note: note || null,
  };
}

// 一组证据里最弱的那一条决定整体强度（木桶原理）。
// 例：判断"3.3V 直入 1.8V 域"，驱动电压是 inferred、允许电压是 extracted，
// 则整体仍是 inferred —— 因为结论的一半建立在推断上。
function weakestLevel(evidences) {
  let w = 'verified';
  for (const e of evidences) {
    if ((LEVEL[e.level] || 0) < (LEVEL[w] || 0)) w = e.level;
  }
  return w;
}

// 把证据列表转成评测器要求的 evidence 字段。
// 评测器要求 datasheet + parameter + value 三者齐全才算"可核验"。
function toReportEvidence(evidences) {
  const primary = evidences.find((e) => e.kind === 'datasheet') || evidences[0] || null;
  if (!primary) return { datasheet: null, parameter: null, value: null };
  return {
    datasheet: primary.source,
    parameter: primary.parameter,
    value: primary.value === null ? null : `${primary.value}${primary.unit ? ' ' + primary.unit : ''}`,
    level: weakestLevel(evidences),
    chain: evidences.map((e) => ({
      level: e.level,
      kind: e.kind,
      source: e.source,
      parameter: e.parameter,
      value: e.value,
      unit: e.unit,
    })),
  };
}

// 缺失清单：把 unknown 证据整理成人能读的"要补什么"。
function missingList(evidences) {
  return evidences
    .filter((e) => e.level === 'unknown')
    .map((e) => e.note || e.parameter || '未知参数');
}

module.exports = {
  LEVEL,
  LEVEL_NAME,
  canSupportConfirmed,
  makeEvidence,
  weakestLevel,
  toReportEvidence,
  missingList,
};
