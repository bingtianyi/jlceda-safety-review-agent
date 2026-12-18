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
    param: 'input_voltage_abs_max',
    value: '5.5',
    unit: 'V',
    page: 2,
    section: 'Absolute Maximum Ratings',
    verbatim: 'VRRM | Maximum Repetitive Reverse Voltage | 100 | V',
  });
  assert.strictEqual(r.accepted.length, 0);
  assert.match(r.rejected[0].reason, /scope=pin.*未给出 pin/);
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
  assert.match(r.rejected[0].reason, /枚举值 .* 不在允许集合/);
});

test('非对象条目不抛异常', () => {
  const r = validateParameters(['字符串', null, 42], PAGES);
  assert.strictEqual(r.accepted.length, 0);
  assert.strictEqual(r.rejected.length, 3);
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
