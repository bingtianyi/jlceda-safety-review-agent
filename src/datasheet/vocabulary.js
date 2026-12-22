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
    // TI 的固定章节惯例：存储温度等"操作/储存限值"单列在 Handling Ratings，
    // 语义上等同绝对最大额定值（超过即可能损坏器件）。
    // 实测 TL072CP 的 Tstg 就在 6.2 Handling Ratings 里，不补这个关键词，
    // 跨厂商抽取时 TI 全系器件的存储温度都会被系统性拒掉。
    'handling rating',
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
// scope: 'device' 器件级；'pin' 引脚级（需同时给出 pin 号）；
//        'pin_or_device' 两种写法手册都有（pin 可给可省，省略即器件级）
// valueType: 'quantity' 数值；'enum' 枚举（引脚功能）
const VOCABULARY = [
  // --- 电压类绝对最大额定值 ---
  {
    param: 'input_voltage_abs_max',
    cls: 'abs_max',
    unit: 'V',
    // 手册有两种写法：逐引脚给（"VI/O, pin 3: 5.5V"）与器件级给一个值
    // （TI TL072: "VI Input voltage | ±15 | V"，对所有输入引脚生效）。
    // 实测 TI/ST 普遍是后者。若强制要求 pin，跨电压域规则赖以判定的那一个参数
    // 在真实手册上几乎永远抽不到 —— 规则会退化成"依据不足"，看起来像诚实，
    // 实际是词表把可读的值挡在了门外。
    // 因此允许省略 pin：省略即器件级，下游 knowledge.getAbsMaxInputVoltage
    // 本来就是"先取引脚专属，再退器件级"，语义一致。
    scope: 'pin_or_device',
    valueType: 'quantity',
    desc: '输入引脚允许的最大输入电压（超过即可能损坏该引脚）',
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

// ---------- 参数专属章节关键词 ----------
// 少数参数的出处章节不属于任何语义类别，必须单独声明。
//
// 【pin_function 为什么不能套用 characteristic】
// 初版把 pin_function 归入 characteristic，校验要求出处章节含
// "electrical characteristic" 之类的关键词。实测 TI NE555：引脚功能写在
// "APPLICATION INFORMATION" 的引脚图里，模型如实报告后被全部拒绝。
// 后果不是"少抽一个参数"—— cross_domain 规则靠 pin_function 判断引脚是
// 驱动还是接收，抽不到就退化成按引脚名猜，方向判错的概率显著上升。
//
// 因此这类参数自带章节关键词，但仍保留 parameterClass（它决定语义类别，
// 与出处章节是两件事）。
const ENTRY_SECTION_KEYWORDS = {
  // pin_function 的章节白名单保留作快速放行路径，但不再是唯一判据 ——
  // 见下方 PIN_FUNCTION_REQUIRES_PIN_IN_VERBATIM。
  pin_function: [
    'pin function',
    'pin description',
    'pin configuration',
    'pin assignment',
    'terminal function',
    'application information',
    // 实测 TI NE555：引脚图印在功能框图里，模型如实报告该章节名。
    // 框图上的引脚编号与名称同样是可核验的引脚功能出处。
    'functional block diagram',
    'block diagram',
    // 实测 TI TL072：引脚图在首页的 "Terminal Out Drawings"（封装引脚图），
    // 里面是 "1 8 NC VCC+ 2OUT ..." 这类编号与名称的对应。
    'terminal out drawing',
    'package outline',
    'pin out',
    'pinout',
    '引脚功能',
    '引脚描述',
    '引脚定义',
    '管脚功能',
  ],
};

// 【pin_function 的出处判据：引脚号必须出现在原文里】
//
// 章节白名单对 pin_function 本质上是打补丁：引脚表可以印在引脚定义表、
// 功能框图、封装图、乃至任何应用电路图里（实测 NE555 的引脚表在
// "APPLICATION INFORMATION > Monostable Operation" 小节内，
// 模型如实报子章节名就被白名单拒掉，四家模型同一轮集体失败）。
// 每遇到一份新手册就补一个章节名，永远补不完。
//
// 更本质的判据是：**声明引脚 N 的功能，原文里必须出现引脚号 N**。
// 它直接堵住"从无关页面抄一段话报成某个引脚的功能"，而且不依赖章节命名。
// 实测在 56 条真实条目（24 条已接受 + 32 条被拒）上 100% 成立，零误伤。
//
// 这条判据与"章节须真实存在"、"原文回查"是叠加关系，不是替代：
// 章节名不再做白名单穷举，但必须真实存在于该页，原文也必须能回查。
const PIN_FUNCTION_REQUIRES_PIN_IN_VERBATIM = true;

function keywordsFor(entry) {
  if (!entry) return [];
  return ENTRY_SECTION_KEYWORDS[entry.param] || SECTION_KEYWORDS[entry.cls] || [];
}

// 该章节是否与该参数的出处要求相符
function sectionMatchesEntry(section, entry) {
  const s = String(section || '').toLowerCase();
  if (!s) return false;
  return keywordsFor(entry).some((k) => s.includes(k.toLowerCase()));
}

// 该页正文是否含有该参数出处类别的关键词
function containsEntryKeyword(text, entry) {
  return keywordsFor(entry).some((k) => containsKeyword(text, k));
}

// ---------- 单位量纲 ----------
// 模型报告的单位必须与词表声明的量纲一致（允许 SI 词头）。
//
// 【为什么必须有这道校验】
// 初版只校验参数名、类别、章节、原文，从不校验单位。后果是：
// 模型若把 VRRM（电压）报成 unit="mA"，parseRange 会算出 0.1，
// 而词表又把输出 unit 强制写成 "V" —— 于是一个 100V 的额定值
// 变成了 0.1V，跨电压域规则会直接漏报，且产物看起来完全合法。
// 这类错误无法靠"原文回查"拦截：原文是真的，只是被配错了单位。
//
// 因此规则是：剥离 SI 词头后，基本单位必须与词表一致。
// 模型没给单位时不拦（由 parseRange 决定能否解析），给了就必须对得上。

// 手册里的写法变体：ohm 与 Ω 等价；单独的 C 在温度上下文里就是 °C。
function normalizeUnit(u) {
  return String(u || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/ohm/g, 'ω')
    .replace(/^c$/, '°c');
}

// 剥掉开头的单个 SI 词头。
// 词表用到的基本单位（V A W F °C °C/W Ω）都不以这些字母开头，
// 因此不会把基本单位本身误剥成词头。
function stripSiPrefix(u) {
  const s = normalizeUnit(u);
  const m = s.match(/^[pnuμmkkg](.+)$/);
  // 正则只有一个捕获组，词头后的部分在 m[1]
  return m ? m[1] : s;
}

// 模型给的单位与词表单位是否同量纲。
// vocabUnit 为 null（无单位参数，如 pin_function）时一律放行。
function unitCompatible(modelUnit, vocabUnit) {
  if (!vocabUnit) return true;
  if (!modelUnit) return true;
  return stripSiPrefix(modelUnit) === normalizeUnit(vocabUnit);
}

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
  ENTRY_SECTION_KEYWORDS,
  PIN_FUNCTION_REQUIRES_PIN_IN_VERBATIM,
  getEntry,
  isKnownParam,
  sectionMatchesClass,
  sectionMatchesEntry,
  keywordsFor,
  containsKeyword,
  containsClassKeyword,
  containsEntryKeyword,
  tokenize,
  renderForPrompt,
  normalizeUnit,
  stripSiPrefix,
  unitCompatible,
  summary,
};
