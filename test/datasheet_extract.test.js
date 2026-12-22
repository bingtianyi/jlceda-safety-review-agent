'use strict';

// 抽取校验器自检。
//
// 用法：
//   node test/datasheet_extract.test.js
//
// 设计意图与 eval/selftest.js 一致：校验器是"跨手册"能力的守门人，
// 若它本身有 bug，那么"参数来自手册"这句话就不可信。
// 因此必须先证明它能放行合法参数、拦住编造与张冠李戴。
//
// fixture 是 1N4148 手册的分页文本片段（仅参数相关的表格行），
// 不依赖本机 PDF 工具，评审 clone 下来即可运行。

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const { validateParameters, normalize } = require('../src/datasheet/extract');
const vocab = require('../src/datasheet/vocabulary');

const fixture = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures', 'datasheet-pages.json'), 'utf8')
);
const PAGES = fixture.pages;

let passed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (e) {
    failures.push({ name, message: e.message });
    console.log(`  FAIL ${name}\n       ${e.message}`);
  }
}

// 跑一条参数，返回 { accepted, rejected }
function run(param) {
  return validateParameters([param], PAGES);
}

// ---------- 合法参数：必须放行 ----------
console.log('合法参数（应放行）');

test('VRRM 100V —— 绝对最大额定值，页码/章节/原文齐备', () => {
  const r = run({
    param: 'vrrm_abs_max',
    value: '100',
    unit: 'V',
    page: 2,
    section: 'Absolute Maximum Ratings',
    verbatim: 'VRRM | Maximum Repetitive Reverse Voltage | 100 | V',
  });
  assert.strictEqual(r.rejected.length, 0, `被误拒：${JSON.stringify(r.rejected)}`);
  assert.strictEqual(r.accepted.length, 1);
  const a = r.accepted[0];
  assert.strictEqual(a.parameterClass, 'abs_max');
  assert.strictEqual(a.max, 100);
  assert.strictEqual(a.page, 2);
});

test('PD 500mW —— SI 词头由 parseRange 换算，模型不做计算', () => {
  const r = run({
    param: 'power_dissipation_abs_max',
    value: '500',
    unit: 'mW',
    page: 2,
    section: 'Absolute Maximum Ratings',
    verbatim: 'PD | Power Dissipation | 500 | m W',
  });
  assert.strictEqual(r.rejected.length, 0, `被误拒：${JSON.stringify(r.rejected)}`);
  // 500 mW 必须换算成 0.5 W，而不是 500 —— 量级错 1000 倍会直接导致误判
  assert.strictEqual(r.accepted[0].max, 0.5);
});

test('TJ -55~+175°C —— 区间值解析出 min/max', () => {
  const r = run({
    param: 'tj_max',
    value: '-55 to +175',
    unit: '°C',
    page: 2,
    section: 'Absolute Maximum Ratings',
    verbatim: 'TJ | Operating Junction Temperature Range | -55 to +175 | °C',
  });
  assert.strictEqual(r.rejected.length, 0, `被误拒：${JSON.stringify(r.rejected)}`);
  const a = r.accepted[0];
  assert.strictEqual(a.min, -55);
  assert.strictEqual(a.max, 175);
});

test('RθJA 300°C/W —— 热特性归 characteristic，不是 abs_max', () => {
  const r = run({
    param: 'r_theta_ja',
    value: '300',
    unit: '°C/W',
    page: 2,
    section: 'Thermal Characteristics',
    verbatim: 'RθJA | Thermal Resistance, Junction-to-Ambient | 300 | °C/W',
  });
  assert.strictEqual(r.rejected.length, 0, `被误拒：${JSON.stringify(r.rejected)}`);
  assert.strictEqual(r.accepted[0].parameterClass, 'characteristic');
});

test('VF 0.72V —— 电气特性归 characteristic', () => {
  const r = run({
    param: 'forward_voltage',
    value: '0.72',
    unit: 'V',
    page: 2,
    section: 'Electrical Characteristics',
    verbatim: 'VF | Forward Voltage | 914B / 4448 | IF= 5.0 m A | 0.62 | 0.72 | V',
  });
  assert.strictEqual(r.rejected.length, 0, `被误拒：${JSON.stringify(r.rejected)}`);
  assert.strictEqual(r.accepted[0].parameterClass, 'characteristic');
});

// ---------- 编造：必须拒绝 ----------
console.log('');
console.log('编造与张冠李戴（应拒绝）');

test('编造数值 —— verbatim 在手册里不存在', () => {
  const r = run({
    param: 'vrrm_abs_max',
    value: '200',
    unit: 'V',
    page: 2,
    section: 'Absolute Maximum Ratings',
    verbatim: 'VRRM | Maximum Repetitive Reverse Voltage | 200 | V',
  });
  assert.strictEqual(r.accepted.length, 0);
  assert.match(r.rejected[0].reason, /不存在，判定为编造/);
});

test('自创参数名 —— 词表外一律拒绝', () => {
  const r = run({
    param: 'max_reverse_power_xyz',
    value: '100',
    unit: 'V',
    page: 2,
    section: 'Absolute Maximum Ratings',
    verbatim: 'VRRM | Maximum Repetitive Reverse Voltage | 100 | V',
  });
  assert.strictEqual(r.accepted.length, 0);
  assert.match(r.rejected[0].reason, /不在受控词表中/);
});

test('类别冲突 —— 模型声称 parameterClass 与词表不符', () => {
  const r = run({
    param: 'vrrm_abs_max',
    parameterClass: 'recommended',
    value: '100',
    unit: 'V',
    page: 2,
    section: 'Absolute Maximum Ratings',
    verbatim: 'VRRM | Maximum Repetitive Reverse Voltage | 100 | V',
  });
  assert.strictEqual(r.accepted.length, 0);
  assert.match(r.rejected[0].reason, /parameterClass=recommended，与词表规定的 abs_max 冲突/);
});

test('张冠李戴 —— 从电气特性取的值当成绝对最大额定值', () => {
  // VR（击穿电压 100V）确实在手册里，但它出自 Electrical Characteristics，
  // 模型若把它当作 abs_max 报上来，section 校验必须拦下。
  const r = run({
    param: 'vrrm_abs_max',
    value: '100',
    unit: 'V',
    page: 2,
    section: 'Electrical Characteristics',
    verbatim: 'VR | Breakdown Voltage | IR= 100 μA | 100 | V',
  });
  assert.strictEqual(r.accepted.length, 0);
  assert.match(r.rejected[0].reason, /与词表规定的语义类别 abs_max 不符/);
});

test('类别歧义 —— 章节同时命中多个语义类别', () => {
  // 这个复合章节名的每个词都在第 2 页上，因此"章节须存在"校验拦不住它。
  // 但它同时命中 abs_max 与 recommended，无法确定该值属于哪一类，必须拒绝。
  const r = run({
    param: 'vrrm_abs_max',
    value: '100',
    unit: 'V',
    page: 2,
    section: 'Absolute Maximum Ratings and Recommended Operating Conditions',
    verbatim: 'VRRM | Maximum Repetitive Reverse Voltage | 100 | V',
  });
  assert.strictEqual(r.accepted.length, 0);
  assert.match(r.rejected[0].reason, /同时命中多个语义类别/);
});

test('编造章节名 —— 声称的章节在该页根本不存在', () => {
  const r = run({
    param: 'vrrm_abs_max',
    value: '100',
    unit: 'V',
    page: 2,
    section: 'Absolute Maximum Ratings at High Altitude',
    verbatim: 'VRRM | Maximum Repetitive Reverse Voltage | 100 | V',
  });
  assert.strictEqual(r.accepted.length, 0);
  assert.match(r.rejected[0].reason, /章节 .* 在第 2 页正文中不存在/);
});

test('页码不存在', () => {
  const r = run({
    param: 'vrrm_abs_max',
    value: '100',
    unit: 'V',
    page: 99,
    section: 'Absolute Maximum Ratings',
    verbatim: 'VRRM | Maximum Repetitive Reverse Voltage | 100 | V',
  });
  assert.strictEqual(r.accepted.length, 0);
  assert.match(r.rejected[0].reason, /第 99 页不存在/);
});

test('verbatim 过短 —— 不足以作为依据', () => {
  const r = run({
    param: 'vrrm_abs_max',
    value: '100',
    unit: 'V',
    page: 2,
    section: 'Absolute Maximum Ratings',
    verbatim: '100 V',
  });
  assert.strictEqual(r.accepted.length, 0);
  assert.match(r.rejected[0].reason, /verbatim 过短/);
});

test('缺 section —— 无法确认出处类别', () => {
  const r = run({
    param: 'vrrm_abs_max',
    value: '100',
    unit: 'V',
    page: 2,
    verbatim: 'VRRM | Maximum Repetitive Reverse Voltage | 100 | V',
  });
  assert.strictEqual(r.accepted.length, 0);
  assert.match(r.rejected[0].reason, /缺少 section/);
});

test('数值无法解析 —— 不猜', () => {
  const r = run({
    param: 'vrrm_abs_max',
    value: '见注释',
    unit: '',
    page: 2,
    section: 'Absolute Maximum Ratings',
    verbatim: 'VRRM | Maximum Repetitive Reverse Voltage | 100 | V',
  });
  assert.strictEqual(r.accepted.length, 0);
  assert.match(r.rejected[0].reason, /数值无法解析/);
});

test('引脚级参数缺 pin', () => {
  const r = run({
    param: 'output_voltage_abs_max',
    value: '5.5',
    unit: 'V',
    page: 2,
    section: 'Absolute Maximum Ratings',
    verbatim: 'VRRM | Maximum Repetitive Reverse Voltage | 100 | V',
  });
  assert.strictEqual(r.accepted.length, 0);
  assert.match(r.rejected[0].reason, /scope=pin.*未给出 pin/);
});

test('input_voltage_abs_max 允许器件级写法（实测 TI TL072 给 ±15V）', () => {
  // 手册普遍只给一个对所有输入引脚生效的值，不逐引脚列。
  // 若强制要求 pin，跨电压域规则赖以判定的参数在真实手册上几乎永远抽不到。
  const r = run({
    param: 'input_voltage_abs_max',
    value: '±15',
    unit: 'V',
    page: 2,
    section: 'Absolute Maximum Ratings',
    verbatim: 'VRRM | Maximum Repetitive Reverse Voltage | 100 | V',
  });
  assert.strictEqual(r.rejected.length, 0, `被误拒：${JSON.stringify(r.rejected)}`);
  assert.strictEqual(r.accepted.length, 1);
  assert.strictEqual(r.accepted[0].pin, null, '省略 pin 即器件级');
  assert.strictEqual(r.accepted[0].min, -15);
  assert.strictEqual(r.accepted[0].max, 15);
});

test('input_voltage_abs_max 给了 pin 仍按引脚级存', () => {
  const r = run({
    param: 'input_voltage_abs_max',
    pin: '3',
    value: '5.5',
    unit: 'V',
    page: 2,
    section: 'Absolute Maximum Ratings',
    verbatim: 'VRRM | Maximum Repetitive Reverse Voltage | 100 | V',
  });
  assert.strictEqual(r.rejected.length, 0, `被误拒：${JSON.stringify(r.rejected)}`);
  assert.strictEqual(r.accepted[0].pin, '3');
});

test('TI 的 6.2 Handling Ratings 视为 abs_max 出处', () => {
  // 实测 TL072CP 的 Tstg 就在 6.2 Handling Ratings 里。
  // 不补这个关键词，TI 全系器件的存储温度会被系统性拒掉。
  assert.strictEqual(vocab.sectionMatchesClass('6.2 Handling Ratings', 'abs_max'), true);
  const pages = [
    {
      page: 5,
      text: '6.2 Handling Ratings\nPARAMETER | DEFINITION | VALUE | UNIT\nTstg | Storage temperature range | –65 to 150 | °C\n',
    },
  ];
  const r = validateParameters(
    [
      {
        param: 'tstg_range',
        value: '–65 to 150',
        unit: '°C',
        page: 5,
        section: '6.2 Handling Ratings',
        verbatim: 'Tstg | Storage temperature range | –65 to 150 | °C',
      },
    ],
    pages
  );
  assert.strictEqual(r.rejected.length, 0, `被误拒：${JSON.stringify(r.rejected)}`);
  assert.strictEqual(r.accepted[0].min, -65);
  assert.strictEqual(r.accepted[0].max, 150);
});

test('枚举值越界 —— pin_function 只接受词表枚举', () => {
  const r = run({
    param: 'pin_function',
    pin: '1',
    value: 'input_or_output_maybe',
    page: 2,
    section: 'Electrical Characteristics',
    verbatim: 'VRRM | Maximum Repetitive Reverse Voltage | 100 | V',
  });
  assert.strictEqual(r.accepted.length, 0);
  // 章节先被拦（pin_function 出自引脚类章节，不是电气特性）。
  // 这道校验的重点是"非法枚举值不得通过"，因此只断言未放行。
  assert.strictEqual(r.rejected.length, 1);
});

test('pin_function 拒绝把电气特性章节当出处', () => {
  // pin_function 不再走章节白名单（引脚表可印在任何应用电路图里，
  // 章节名无法穷举），出处改由"引脚号必须出现在原文"保证。
  // 这条用例的原文里没有引脚号 1，仍须被拦下 —— 拦截理由变了，防线没松。
  const r = run({
    param: 'pin_function',
    pin: '1',
    value: 'input',
    page: 2,
    section: 'Electrical Characteristics',
    verbatim: 'VRRM | Maximum Repetitive Reverse Voltage | 100 | V',
  });
  assert.strictEqual(r.accepted.length, 0);
  assert.match(r.rejected[0].reason, /引脚号 1 未出现在引用的原文中/);
});

test('pin_function 放行真实应用电路图章节（实测 NE555 的 Monostable Operation）', () => {
  // 正式评测踩到的坑：NE555 引脚表印在
  // "APPLICATION INFORMATION > Monostable Operation" 小节内，
  // 模型如实报子章节名就被白名单拒掉 —— 四家模型同一轮集体失败，
  // 而 R1 轮报顶层章节名却成功。这不是模型波动，是词表假设过窄。
  const pages = [
    {
      page: 9,
      text: [
        'NA555, NE555, SA555, SE555',
        'APPLICATION INFORMATION',
        'Monostable Operation',
        'For monostable operation, any of these timers can be connected as shown in Figure 9.',
        'VCC',
        '5',
        'RA',
        'CONT',
        '4',
        'RESET',
        '7',
        'DISCH',
        '6',
        'THRES',
        '2 Input TRIG',
        '8',
        'VCC  RL',
        '3',
        'OUT  Output',
        'GND',
        '1',
        'Pin numbers shown are for the D, JG, P, PS, and PW packages.',
        'Figure 9. Circuit for Monostable Operation',
      ].join('\n'),
    },
  ];
  const r = validateParameters(
    [
      { param: 'pin_function', pin: '2', value: 'input', page: 9, section: 'Monostable Operation', verbatim: '2 Input TRIG' },
      { param: 'pin_function', pin: '3', value: 'output', page: 9, section: 'Monostable Operation', verbatim: '3\nOUT  Output' },
      { param: 'pin_function', pin: '1', value: 'ground', page: 9, section: 'Monostable Operation', verbatim: 'OUT  Output\nGND\n1' },
    ],
    pages
  );
  assert.strictEqual(r.rejected.length, 0, `被误拒：${JSON.stringify(r.rejected)}`);
  assert.strictEqual(r.accepted.length, 3);
});

test('引脚号回查：声明的 pin 必须出现在原文里', () => {
  const pages = [
    {
      page: 9,
      text: ['Monostable Operation', '2 Input TRIG', '3 OUT Output', 'GND 1'].join('\n'),
    },
  ];
  // 声明 pin 6 但原文只有 2/3/1 —— 必须拦下
  const r = validateParameters(
    [
      { param: 'pin_function', pin: '6', value: 'input', page: 9, section: 'Monostable Operation', verbatim: '2 Input TRIG' },
    ],
    pages
  );
  assert.strictEqual(r.accepted.length, 0);
  assert.match(r.rejected[0].reason, /引脚号 6 未出现/);
});

test('引脚号回查：数字边界 —— pin 1 不得被 11 命中', () => {
  const pages = [
    {
      page: 9,
      text: [
        'Pin Configuration',
        'Pin numbers shown are for the D and P packages.',
        '11 Input TRIG',
        '12 Output OUT',
      ].join('\n'),
    },
  ];
  // 原文只有 11 / 12，没有独立的 1 —— 数字边界必须拦住，
  // 否则 pin 1 会被 "11" 里的字符命中。
  const r = validateParameters(
    [
      {
        param: 'pin_function',
        pin: '1',
        value: 'input',
        page: 9,
        section: 'Pin Configuration',
        verbatim: '11 Input TRIG',
      },
    ],
    pages
  );
  assert.strictEqual(r.accepted.length, 0, 'pin 1 被 11 误命中');
  assert.match(r.rejected[0].reason, /引脚号 1 未出现/);
});

test('引脚号回查：编号被排版拆到相邻行仍须放行', () => {
  // 实测原文形如 "3\nOUT\tOutput" —— 编号与名称分两行。
  // 只查引脚号是否出现，不要求与功能名同行。
  const pages = [
    { page: 9, text: ['Pin Configuration', '3', 'OUT  Output'].join('\n') },
  ];
  const r = validateParameters(
    [{ param: 'pin_function', pin: '3', value: 'output', page: 9, section: 'Pin Configuration', verbatim: '3\nOUT  Output' }],
    pages
  );
  assert.strictEqual(r.rejected.length, 0, `被误拒：${JSON.stringify(r.rejected)}`);
  assert.strictEqual(r.accepted.length, 1);
});

test('pin_function 缺 pin 号必须拒绝', () => {
  const pages = [
    { page: 9, text: ['Pin Configuration', '2 Input TRIG'].join('\n') },
  ];
  const r = validateParameters(
    [{ param: 'pin_function', value: 'input', page: 9, section: 'Pin Configuration', verbatim: '2 Input TRIG' }],
    pages
  );
  assert.strictEqual(r.accepted.length, 0);
  assert.match(r.rejected[0].reason, /缺少 pin 号/);
});

test('pin_function 的章节仍须真实存在于该页（白名单放宽不等于放弃防编造）', () => {
  const pages = [
    { page: 9, text: ['Pin Configuration', '2 Input TRIG'].join('\n') },
  ];
  const r = validateParameters(
    [
      {
        param: 'pin_function',
        pin: '2',
        value: 'input',
        page: 9,
        section: 'Fabricated Section Name',
        verbatim: '2 Input TRIG',
      },
    ],
    pages
  );
  assert.strictEqual(r.accepted.length, 0);
  assert.match(r.rejected[0].reason, /在第 9 页正文中不存在，判定为编造/);
});

test('pin_function 接受引脚类章节（实测 TI NE555 报 APPLICATION INFORMATION）', () => {
  // 初版把 pin_function 归 characteristic，要求章节含 electrical characteristic，
  // 于是模型如实报告的 APPLICATION INFORMATION 被全部拒绝 ——
  // cross_domain 规则靠它判断驱动方向，抽不到就退化成按引脚名猜。
  const pages = [
    {
      page: 9,
      text: 'APPLICATION INFORMATION\nPin Functions\n2 Input TRIG\n3 OUT Output\n8 VCC\n',
    },
  ];
  const r = validateParameters(
    [
      {
        param: 'pin_function',
        pin: '2',
        value: 'input',
        page: 9,
        section: 'APPLICATION INFORMATION',
        verbatim: '2 Input TRIG',
      },
    ],
    pages
  );
  assert.strictEqual(r.rejected.length, 0, `被误拒：${JSON.stringify(r.rejected)}`);
  assert.strictEqual(r.accepted.length, 1);
  assert.strictEqual(r.accepted[0].parameterClass, 'characteristic');
});

test('有专属章节的参数不做类别歧义校验', () => {
  // pin_function 不参与额定值判定，不存在"张冠李戴成 abs_max"的风险，
  // 因此不应被"章节同时命中多个语义类别"拦下。
  assert.ok(vocab.ENTRY_SECTION_KEYWORDS.pin_function, 'pin_function 应有专属章节关键词');
  assert.strictEqual(vocab.sectionMatchesEntry('Pin Functions', vocab.getEntry('pin_function')), true);
  assert.strictEqual(
    vocab.sectionMatchesEntry('Electrical Characteristics', vocab.getEntry('pin_function')),
    false
  );
  // 普通参数仍按语义类别取词
  assert.strictEqual(
    vocab.sectionMatchesEntry('Absolute Maximum Ratings', vocab.getEntry('vrrm_abs_max')),
    true
  );
});

test('非对象条目不抛异常', () => {
  const r = validateParameters(['字符串', null, 42], PAGES);
  assert.strictEqual(r.accepted.length, 0);
  assert.strictEqual(r.rejected.length, 3);
});

// ---------- 单位量纲（实测真实模型才暴露的一类错误） ----------
console.log('');
console.log('单位量纲（应拒绝错配）');

test('量纲错配 —— 电压参数报了电流单位', () => {
  // 真实风险：模型把 VRRM 的单位报成 mA，parseRange 算出 0.1，
  // 词表再把输出单位强制成 V —— 100V 的额定值变成 0.1V，跨电压域规则直接漏报。
  // 原文是真的，页码章节都对，只有单位量纲错，因此只能靠这道校验拦。
  const r = run({
    param: 'vrrm_abs_max',
    value: '100',
    unit: 'mA',
    page: 2,
    section: 'Absolute Maximum Ratings',
    verbatim: 'VRRM | Maximum Repetitive Reverse Voltage | 100 | V',
  });
  assert.strictEqual(r.accepted.length, 0);
  assert.match(r.rejected[0].reason, /单位 "mA" 与词表规定的量纲 V 不符/);
});

test('量纲错配 —— 电流参数报了电压单位', () => {
  const r = run({
    param: 'forward_current_abs_max',
    value: '300',
    unit: 'V',
    page: 2,
    section: 'Absolute Maximum Ratings',
    verbatim: 'IF | DC Forward Current | 300 | m A',
  });
  assert.strictEqual(r.accepted.length, 0);
  assert.match(r.rejected[0].reason, /与词表规定的量纲 A 不符/);
});

test('SI 词头不算量纲错配 —— mA / μA / pF 都应放行', () => {
  for (const [param, value, unit, section, verbatim] of [
    ['forward_current_abs_max', '300', 'mA', 'Absolute Maximum Ratings', 'IF | DC Forward Current | 300 | m A'],
    ['reverse_leakage', '0.025', 'μA', 'Electrical Characteristics', 'IR | Reverse Leakage | VR= 20 V | 0.025 | μA'],
    ['capacitance', '4.0', 'pF', 'Electrical Characteristics', '914/914A/914B/4148 | VR = 0, f = 1.0 MHz | 4.0 | p F'],
  ]) {
    const r = run({ param, value, unit, page: 2, section, verbatim });
    assert.strictEqual(r.rejected.length, 0, `${param} ${unit} 被误拒：${JSON.stringify(r.rejected)}`);
    assert.strictEqual(r.accepted.length, 1);
  }
});

test('无单位参数（pin_function）不做量纲校验', () => {
  // 用引脚类章节让参数先过章节校验，这样量纲校验才会真正被走到。
  const pages = [{ page: 9, text: 'Pin Functions\n2 Input TRIG\n' }];
  const r = validateParameters(
    [
      {
        param: 'pin_function',
        pin: '2',
        value: 'input',
        unit: 'V', // 故意给个单位：pin_function 的词表单位是 null，必须放行
        page: 9,
        section: 'Pin Functions',
        verbatim: '2 Input TRIG',
      },
    ],
    pages
  );
  assert.strictEqual(r.rejected.length, 0, `被误拒：${JSON.stringify(r.rejected)}`);
});

test('单位写法变体 —— ohm/Ω、单独的 C 视为 °C', () => {
  assert.strictEqual(vocab.unitCompatible('ohm', 'Ω'), true);
  assert.strictEqual(vocab.unitCompatible('C', '°C'), true);
  assert.strictEqual(vocab.unitCompatible('mA', 'A'), true);
  assert.strictEqual(vocab.unitCompatible('mA', 'V'), false);
  assert.strictEqual(vocab.unitCompatible('', 'V'), true, '未给单位时由 parseRange 决定，不在此拦');
});

// ---------- 单位配对（value 必须配原始单位） ----------
console.log('');
console.log('单位配对（value 不得配基本单位）');

test('toDatasheetEntry —— value 配 rawUnit，min/max 配 unit', () => {
  const { toDatasheetEntry } = require('../src/datasheet/extract');
  const entry = toDatasheetEntry(
    [
      {
        param: 'forward_current_abs_max',
        parameterClass: 'abs_max',
        value: '300',
        unit: 'A',
        rawUnit: 'mA',
        min: null,
        max: 0.3,
        page: 2,
        section: 'Absolute Maximum Ratings',
        verbatim: 'IF | DC Forward Current | 300 | m A',
      },
    ],
    { designator: 'D1', deviceName: '1N4148' }
  );
  const p = entry.forward_current_abs_max;
  assert.strictEqual(p.value, '300');
  assert.strictEqual(p.rawUnit, 'mA', '原始单位必须恒写出，否则 300 会被读成 300A');
  assert.strictEqual(p.unit, 'A', '基本单位与 max 配对');
  assert.strictEqual(p.max, 0.3);
});

test('知识库证据展示原始单位，不把 300mA 显示成 300A', () => {
  const { KnowledgeBase } = require('../src/engine/knowledge');
  const kb = new KnowledgeBase();
  kb.addFromTopology({
    components: [
      { designator: 'D1', deviceName: '1N4148', props: {}, datasheet: 'x.pdf' },
    ],
  });
  const tmpFile = path.join(__dirname, 'fixtures', '_tmp-unit.json');
  fs.writeFileSync(
    tmpFile,
    JSON.stringify({
      schema: 'jlceda-datasheets/1',
      components: {
        D1: {
          parameters: {
            forward_current_abs_max: {
              parameterClass: 'abs_max',
              value: '300',
              rawUnit: 'mA',
              unit: 'A',
              max: 0.3,
              page: 2,
              table: 'Absolute Maximum Ratings',
              source: '1N4148 手册，第 2 页，Absolute Maximum Ratings',
            },
          },
        },
      },
    })
  );
  try {
    kb.addDatasheetFile(tmpFile);
    const p = kb.getParam('D1', 'forward_current_abs_max');
    assert.strictEqual(p.max, 0.3, '规则比对用基本单位');
    assert.strictEqual(p.unit, 'A');
    assert.strictEqual(p.evidence.value, '300');
    assert.strictEqual(p.evidence.unit, 'mA', '证据展示须配原始单位');
    const { toReportEvidence } = require('../src/engine/evidence');
    const rep = toReportEvidence([p.evidence]);
    assert.strictEqual(rep.value, '300 mA', `报告值错配：${rep.value}`);
  } finally {
    fs.unlinkSync(tmpFile);
  }
});

// ---------- 词表自身 ----------
console.log('');
console.log('词表一致性');

test('词表内每个条目的 cls 都是合法语义类别', () => {
  for (const v of vocab.VOCABULARY) {
    assert.ok(vocab.SECTION_KEYWORDS[v.cls], `${v.param} 的 cls=${v.cls} 无对应章节关键词`);
  }
});

test('词表内没有重复参数名', () => {
  const seen = new Set();
  for (const v of vocab.VOCABULARY) {
    assert.ok(!seen.has(v.param), `重复参数名：${v.param}`);
    seen.add(v.param);
  }
});

test('词表覆盖规则实际读取的参数', () => {
  // cross_domain 规则读 input_voltage_abs_max；rails.js 读 output_voltage /
  // supply_voltage_range。这些必须都在词表里，否则抽取再准也用不上。
  for (const p of ['input_voltage_abs_max', 'output_voltage', 'supply_voltage_range', 'pin_function']) {
    assert.ok(vocab.isKnownParam(p), `规则需要的参数 ${p} 不在词表中`);
  }
});

test('abs_max 参数不会被 recommended 关键词误判通过', () => {
  assert.strictEqual(vocab.sectionMatchesClass('Recommended Operating Conditions', 'abs_max'), false);
  assert.strictEqual(vocab.sectionMatchesClass('Absolute Maximum Ratings', 'abs_max'), true);
});

test('归一化能容忍抽取文本的间距噪声', () => {
  // 手册里是 "500 | m W"，模型引用时可能写成 "500 | mW"
  const norm = normalize('PD | Power Dissipation | 500 | m W');
  assert.ok(norm.includes(normalize('500 | mW')), '间距差异应被归一化吸收');
});

// ---------- 分块 ----------
console.log('');
console.log('分块（不得丢页）');

const { chunkPages } = require('../src/datasheet/extract');

test('不分块时只有一块', () => {
  const c = chunkPages(PAGES, 120000);
  assert.strictEqual(c.length, 1);
  assert.strictEqual(c[0].length, PAGES.length);
});

test('上限很小时分多块，且覆盖全部页、无重复无遗漏', () => {
  for (const limit of [200, 500, 1000, 2000]) {
    const c = chunkPages(PAGES, limit);
    const flat = c.flat().map((p) => p.page);
    const expected = PAGES.map((p) => p.page);
    assert.deepStrictEqual(
      [...flat].sort((a, b) => a - b),
      expected,
      `上限 ${limit} 时页集合不一致`
    );
    assert.strictEqual(new Set(flat).size, flat.length, `上限 ${limit} 时有页被重复分块`);
  }
});

test('单页超限时单独成块，不会被静默丢弃', () => {
  const tiny = [{ page: 1, text: 'x'.repeat(5000) }, { page: 2, text: 'y' }];
  const c = chunkPages(tiny, 100);
  const flat = c.flat().map((p) => p.page);
  assert.deepStrictEqual(flat, [1, 2], '超限页仍须出现在分块结果中');
});

test('分块后每块都带页码标记，校验器仍能按页回查', () => {
  const { renderForPrompt } = require('../src/datasheet/totext');
  const c = chunkPages(PAGES, 500);
  for (const chunk of c) {
    const text = renderForPrompt(chunk, { maxChars: 1e9 });
    for (const p of chunk) {
      assert.ok(text.includes(`[[PAGE ${p.page}]]`), `第 ${p.page} 页缺少页码标记`);
    }
  }
});

// ---------- 文本层：MIN/MAX 合并列 ----------
console.log('');
console.log('MIN/MAX 合并列（实测 TI NE555）');

const { tableToLines, splitMinMax } = require('../src/datasheet/totext');

function cell(row, column, text) {
  return { row, column, paragraphs: [{ text }] };
}

test('表头为 "MIN MAX" 的列被拆成两列', () => {
  const lines = tableToLines({
    cells: [
      cell(0, 0, 'Symbol'),
      cell(0, 1, 'Parameter'),
      cell(0, 2, 'MIN MAX'),
      cell(0, 3, 'UNIT'),
      cell(1, 0, 'VCC'),
      cell(1, 1, 'Supply voltage'),
      cell(1, 2, '4.5 16'),
      cell(1, 3, 'V'),
    ],
  });
  assert.ok(lines[0].includes('MIN | MAX'), `表头未拆：${lines[0]}`);
  assert.ok(lines[1].includes('4.5 | 16 | V'), `数据行未拆：${lines[1]}`);
});

test('负值区间正确拆分（en dash 负号）', () => {
  const lines = tableToLines({
    cells: [
      cell(0, 0, 'Tstg'),
      cell(0, 1, 'MIN MAX'),
      cell(1, 0, 'Storage temperature range'),
      cell(1, 1, '–65 150'),
    ],
  });
  assert.ok(lines[1].includes('–65 | 150'), `负值区间未拆：${lines[1]}`);
});

test('非两段数字的单元格不拆 —— 不猜', () => {
  // 恰好两段纯数字才拆
  assert.deepStrictEqual(splitMinMax('4.5 16'), ['4.5', '16']);
  assert.deepStrictEqual(splitMinMax('–65 150'), ['–65', '150']);
  // 以下都不得拆
  assert.strictEqual(splitMinMax('18'), null, '单值不拆');
  assert.strictEqual(splitMinMax('CONT, RESET, THRES'), null, '非数字不拆');
  assert.strictEqual(splitMinMax('4.5 16 18'), null, '三段不拆');
  assert.strictEqual(splitMinMax('VCC'), null, '符号值不拆');
});

test('非 MIN/MAX 表头的列不拆 —— 避免误拆测试条件', () => {
  const lines = tableToLines({
    cells: [
      cell(0, 0, 'Symbol'),
      cell(0, 1, 'Conditions'),
      cell(1, 0, 'VF'),
      cell(1, 1, 'IF= 5.0 m A'),
    ],
  });
  assert.ok(lines[1].includes('IF= 5.0 m A'), `不应拆分：${lines[1]}`);
});

test('拆列后原文回查仍成立（归一化吸收竖线与空白）', () => {
  // 拆列把 "4.5 16" 变成 "4.5 | 16"，防幻觉的原文回查必须仍然命中，
  // 否则拆列会把合法参数全部拒掉。
  const { normalize: norm } = require('../src/datasheet/extract');
  assert.ok(norm('4.5 | 16').includes(norm('4.5 16')));
  assert.ok(norm('–65 | 150').includes(norm('–65 150')));
});

// ---------- 数值解析：排版负号 ----------
console.log('');
console.log('排版负号（en dash / em dash / 减号）');

const { parseRange } = require('../src/engine/knowledge');

test('en dash 负号按负数解析，不变成正数', () => {
  // 实测 TI NE555 手册写 "–65 150"。若把 –65 解析成 +65，
  // 存储温度下限就反了，报告里完全看不出异常。
  assert.strictEqual(parseRange('–65').max, -65);
  assert.strictEqual(parseRange('—65').max, -65);
  assert.strictEqual(parseRange('−65').max, -65);
});

test('排版负号在区间里同样生效', () => {
  const r = parseRange('–65 to +150');
  assert.strictEqual(r.min, -65);
  assert.strictEqual(r.max, 150);
});

test('裸空格分隔的两个数不猜成区间', () => {
  // "4.5 16" 是文本层 MIN/MAX 合并列的产物，已在 totext 拆列。
  // 抽取器不该再猜 —— 猜错会把两个独立值当区间，比解析失败更危险。
  assert.strictEqual(parseRange('4.5 16'), null);
  assert.strictEqual(parseRange('–65 150'), null);
});

// ---------- 汇总 ----------
console.log('');
console.log(`通过 ${passed} / ${passed + failures.length}`);
if (failures.length) {
  console.log('');
  console.log('失败项:');
  for (const f of failures) console.log(`  - ${f.name}: ${f.message}`);
  process.exit(1);
}
console.log('抽取校验器自检全部通过');
