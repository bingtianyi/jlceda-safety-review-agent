'use strict';

// 手册参数受控词表 —— 抽取器的核心约束。
//
// 【为什么需要词表】
// 若让大模型自由决定参数名与语义类别，会出现两类无法拦截的错误：
//   1. 自创参数名 —— 规则根本不会去读，等于没抽到，还制造"已覆盖"的假象。
//   2. 标错语义类别 —— 把 Recommended Operating Conditions 里的值标成 abs_max。
//      这是本方向最危险的错误：把 recommended 当 abs_max 会漏报，反之会误报。
//
// 【因此本词表做三件事】
//   1. 参数名固定：模型只能从这张表里选，表外的参数一律丢弃并告警。
//   2. parameterClass 固定：由词表决定，模型无权指定。
//   3. 章节校验：模型必须报告数值出自哪个章节，抽取器校验该章节是否与
//      词表声明的语义类别相符。不符即拒绝 —— 宁可少抽，不可错标。
//
// 【数值不交给模型算】
// 模型只输出手册里的原始字符串（如 "100" + 单位 "V"）。数值换算由
// knowledge.js 的 parseRange 完成（已修过 SI 词头丢失的 bug）。
// 让模型做量级换算等于把 10^9 级别的错误交给一个概率系统。

// ---------- 章节关键词 ----------
// 用于校验"模型声称的出处"与"词表声明的语义类别"是否一致。
const SECTION_KEYWORDS = {
  abs_max: [
    'absolute maximum rating',
    'absolute maximum',
    'maximum rating',
    '极限参数',
    '绝对最大额定值',
    '最大额定值',
  ],
  recommended: [
    'recommended operating condition',
    'operating condition',
    'recommended condition',
    '推荐工作条件',
    '工作条件',
  ],
  characteristic: [
    'electrical characteristic',
    'thermal characteristic',
    'characteristic',
    '电气特性',
    '热特性',
    '特性参数',
  ],
};

// ---------- 词表 ----------
// scope: 'device' 器件级；'pin' 引脚级（需同时给出 pin 号）
// valueType: 'quantity' 数值；'enum' 枚举（引脚功能）
const VOCABULARY = [
  // --- 电压类绝对最大额定值 ---
  {
    param: 'input_voltage_abs_max',
    cls: 'abs_max',
    unit: 'V',
    scope: 'pin',
    valueType: 'quantity',
    desc: '引脚允许的最大输入电压（超过即可能损坏该引脚）',
    hint: '常见符号 VI、VIN、VI/O、Input Voltage；注意区分"相对地"与"相对 VCC"',
  },
  {
    param: 'supply_voltage_abs_max',
    cls: 'abs_max',
    unit: 'V',
    scope: 'device',
    valueType: 'quantity',
    desc: '供电引脚允许的最大电源电压',
    hint: '常见符号 VCC max、VDD max、Supply Voltage（须出自绝对最大额定值章节）',
  },
  {
    param: 'output_voltage_abs_max',
    cls: 'abs_max',
    unit: 'V',
    scope: 'pin',
    valueType: 'quantity',
    desc: '输出引脚允许的最大电压',
    hint: '常见符号 VO、Output Voltage',
  },
  {
    param: 'vds_abs_max',
    cls: 'abs_max',
    unit: 'V',
    scope: 'device',
    valueType: 'quantity',
    desc: 'MOSFET 漏源极最大电压',
    hint: '符号 VDS、V(BR)DSS、VDS(max)',
  },
  {
    param: 'vrrm_abs_max',
    cls: 'abs_max',
    unit: 'V',
    scope: 'device',
    valueType: 'quantity',
    desc: '二极管最大重复反向电压',
    hint: '符号 VRRM、VR、Peak Repetitive Reverse Voltage',
  },
  {
    param: 'voltage_rated',
    cls: 'abs_max',
    unit: 'V',
    scope: 'device',
    valueType: 'quantity',
    desc: '无源器件（电容/电阻等）的额定电压',
    hint: '符号 Rated Voltage、WV、Working Voltage、Voltage Rating',
  },

  // --- 电流类绝对最大额定值 ---
  {
    param: 'id_abs_max',
    cls: 'abs_max',
    unit: 'A',
    scope: 'device',
    valueType: 'quantity',
    desc: 'MOSFET 最大漏极电流',
    hint: '符号 ID、ID(max)，须注意手册常给不同壳温下的多个值',
  },
  {
    param: 'forward_current_abs_max',
    cls: 'abs_max',
    unit: 'A',
    scope: 'device',
    valueType: 'quantity',
    desc: '二极管最大正向电流',
    hint: '符号 IF、IO、Average Rectified Forward Current',
  },
  {
    param: 'surge_current_abs_max',
    cls: 'abs_max',
    unit: 'A',
    scope: 'device',
    valueType: 'quantity',
    desc: '非重复峰值浪涌电流',
    hint: '符号 IFSM、ISM',
  },

  // --- 功耗与温度 ---
  {
    param: 'power_dissipation_abs_max',
    cls: 'abs_max',
    unit: 'W',
    scope: 'device',
    valueType: 'quantity',
    desc: '最大功耗',
    hint: '符号 PD、Power Dissipation；手册常给不同壳温下的多个值',
  },
  {
    param: 'tj_max',
    cls: 'abs_max',
    unit: '°C',
    scope: 'device',
    valueType: 'quantity',
    desc: '最高结温',
    hint: '符号 TJ max、Operating Junction Temperature',
  },
  {
    param: 'tstg_range',
    cls: 'abs_max',
    unit: '°C',
    scope: 'device',
    valueType: 'quantity',
    desc: '存储温度范围',
    hint: '符号 TSTG、Storage Temperature Range',
  },

  // --- 推荐工作条件 ---
  {
    param: 'supply_voltage_range',
    cls: 'recommended',
    unit: 'V',
    scope: 'device',
    valueType: 'quantity',
    desc: '推荐供电电压范围',
    hint: '符号 VCC、VDD、Supply Voltage（须出自推荐工作条件章节）',
  },
  {
    param: 'operating_temperature',
    cls: 'recommended',
    unit: '°C',
    scope: 'device',
    valueType: 'quantity',
    desc: '推荐工作温度范围',
    hint: '符号 TA、TOPR、Operating Ambient Temperature',
  },

  // --- 热特性 ---
  {
    param: 'r_theta_ja',
    cls: 'characteristic',
    unit: '°C/W',
    scope: 'device',
    valueType: 'quantity',
    desc: '结到环境热阻',
    hint: '符号 RθJA、Rth(j-a)、Thermal Resistance Junction-to-Ambient',
  },
  {
    param: 'r_theta_jc',
    cls: 'characteristic',
    unit: '°C/W',
    scope: 'device',
    valueType: 'quantity',
    desc: '结到壳热阻',
    hint: '符号 RθJC、Rth(j-c)',
  },

  // --- 电气特性 ---
  {
    param: 'output_voltage',
    cls: 'characteristic',
    unit: 'V',
    scope: 'device',
    valueType: 'quantity',
    desc: '稳压器标称输出电压',
    hint: '符号 VO、VOUT',
  },
  {
    param: 'forward_voltage',
    cls: 'characteristic',
    unit: 'V',
    scope: 'device',
    valueType: 'quantity',
    desc: '二极管正向压降',
    hint: '符号 VF，须连同测试条件一起记录',
  },
  {
    param: 'reverse_leakage',
    cls: 'characteristic',
    unit: 'A',
    scope: 'device',
    valueType: 'quantity',
    desc: '反向漏电流',
    hint: '符号 IR、Reverse Leakage Current',
  },
  {
    param: 'quiescent_current',
    cls: 'characteristic',
    unit: 'A',
    scope: 'device',
    valueType: 'quantity',
    desc: '静态电流',
    hint: '符号 IQ、ICC、Supply Current',
  },
  {
    param: 'capacitance',
    cls: 'characteristic',
    unit: 'F',
    scope: 'device',
    valueType: 'quantity',
    desc: '标称容值',
    hint: '符号 C、Capacitance、Nominal Capacitance',
  },
  {
    param: 'esr',
    cls: 'characteristic',
    unit: 'Ω',
    scope: 'device',
    valueType: 'quantity',
    desc: '等效串联电阻',
    hint: '符号 ESR',
  },

  // --- 引脚功能（枚举型） ---
  {
    param: 'pin_function',
    cls: 'characteristic',
    unit: null,
    scope: 'pin',
    valueType: 'enum',
    enum: ['input', 'output', 'bidirectional', 'power', 'ground', 'nc', 'analog'],
    desc: '引脚功能角色',
    hint: '从引脚定义表 / 引脚描述章节读取，逐引脚给出',
  },
];

// ---------- 索引与查询 ----------
const BY_PARAM = new Map(VOCABULARY.map((v) => [v.param, v]));

function getEntry(param) {
  return BY_PARAM.get(param) || null;
}

function isKnownParam(param) {
  return BY_PARAM.has(param);
}

// 章节与语义类别是否相符。
// 模型报告的章节名必须命中该类别的一个关键词，否则判定为"出处与类别矛盾"。
function sectionMatchesClass(section, cls) {
  const s = String(section || '').toLowerCase();
  if (!s) return false;
  const keys = SECTION_KEYWORDS[cls];
  if (!keys) return false;
  return keys.some((k) => s.includes(k.toLowerCase()));
}

// 词元匹配 —— 判断某段文本里是否出现了某个关键词。
//
// 【为什么不用整串子串匹配】
// 实测：1N4148 手册的 "Absolute Maximum Ratings" 标题在抽取后被打乱成
//   "extended absolute maximum | Maximum Ratings the absolute ..."
// 整串 "absolute maximum ratings" 并不作为连续子串出现，整串匹配会误拒合法参数。
// 原因是 PDF 里该段落被误识别为表格行，词序与分隔符都变了。
//
// 因此改为：把关键词拆成词元，要求每个词元都出现在文本中。
// 这会略微放宽匹配强度（三个词分散出现也算命中），
// 但配合「原文回查」与「模型声称章节须出现在该页」两道校验，仍足以拦截张冠李戴。
function tokenize(s) {
  return String(s || '')
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fa5θ]+/i)
    .filter((t) => t.length >= 2);
}

function containsKeyword(haystack, keyword) {
  const tokens = tokenize(keyword);
  if (!tokens.length) return false;
  const hay = String(haystack || '').toLowerCase();
  return tokens.every((t) => hay.includes(t));
}

// 该文本是否含有某语义类别的章节关键词。
function containsClassKeyword(text, cls) {
  const keys = SECTION_KEYWORDS[cls];
  if (!keys) return false;
  return keys.some((k) => containsKeyword(text, k));
}

// 供提示词使用：把词表渲染成模型可读的清单。
function renderForPrompt() {
  const lines = [];
  for (const v of VOCABULARY) {
    const parts = [
      `  - ${v.param}`,
      `[${v.cls}]`,
      v.unit ? `单位 ${v.unit}` : '无单位',
      `范围 ${v.scope}`,
    ];
    if (v.valueType === 'enum') parts.push(`取值 ∈ {${v.enum.join('|')}}`);
    lines.push(parts.join(' '));
    lines.push(`      含义：${v.desc}`);
    if (v.hint) lines.push(`      查找提示：${v.hint}`);
  }
  return lines.join('\n');
}

function summary() {
  const byClass = {};
  for (const v of VOCABULARY) byClass[v.cls] = (byClass[v.cls] || 0) + 1;
  return {
    total: VOCABULARY.length,
    byClass,
    enumParams: VOCABULARY.filter((v) => v.valueType === 'enum').map((v) => v.param),
  };
}

module.exports = {
  VOCABULARY,
  SECTION_KEYWORDS,
  getEntry,
  isKnownParam,
  sectionMatchesClass,
  containsKeyword,
  containsClassKeyword,
  tokenize,
  renderForPrompt,
  summary,
};
