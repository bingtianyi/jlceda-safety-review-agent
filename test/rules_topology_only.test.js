'use strict';

// 两条纯拓扑规则的自检：去耦不足（decoupling_insufficient）与缺端接（missing_termination）。
//
// 用法：
//   node test/rules_topology_only.test.js
//
// 【这组测试真正要防的是什么】
// 这两条规则的共同风险不是"漏报"，而是**误报** —— 它们不读手册，
// 判定完全建立在拓扑与命名约定上，而命名约定是会骗人的：
//
//   - 位号不按 C 开头的电容、磁珠隔离出去的电容、0Ω 跳线另一侧的电容，
//     判错一个方向就是一条假隐患；
//   - 把 SPI 的 CLK_P/CLK_N、运放的 IN+/IN- 当成差分对，
//     或者把 CAN 中间节点当成"缺终端电阻"，同样是假隐患。
//
// 误报比漏报更伤：本项目的立身之本是"报告里的每一条都能核验"。
// 一旦评审按报告去查却发现是假的，整份报告的可信度就没了。
// 因此本文件里"不该报"的用例比"该报"的多。
//
// 另外一条硬约束：这两条规则**不得读手册**。
// 断言方式：所有产出的证据 kind 都不是 datasheet。

const assert = require('assert');
const path = require('path');

const { buildKnowledgeBase } = require('../src/engine/knowledge');
const { inferPowerRails, buildPinRailIndex } = require('../src/engine/rails');
const { checkDecoupling } = require('../src/engine/rules/decoupling');
const { checkTermination, splitPolarity } = require('../src/engine/rules/termination');

const REPO = path.resolve(__dirname, '..');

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

// ---------- 最小拓扑工具 ----------
function comp(designator, props) {
  return {
    uniqueId: `t_${designator}`,
    designator,
    deviceName: `SYN-${designator}`,
    manufacturer: 'SYNTHETIC',
    manufacturerPart: `SYN-${designator}`,
    supplierPart: null,
    datasheet: null,
    pinCount: 0,
    props: props || {},
  };
}

function pin(designator, pinNumber, pinName, net) {
  return { designator, pinNumber, pinName, net: net || null, pinClass: null };
}

function topo(components, pins) {
  const netMap = new Map();
  for (const p of pins) {
    if (!p.net) continue;
    if (!netMap.has(p.net)) netMap.set(p.net, []);
    netMap.get(p.net).push({ designator: p.designator, pinNumber: p.pinNumber, pinName: p.pinName });
  }
  const nets = [...netMap.entries()].map(([name, ps]) => ({
    name,
    pinCount: ps.length,
    pins: ps,
  }));
  return { schema: 'jlceda-topology/1', components, nets, pins, stats: {} };
}

function ctxOf(topology) {
  const knowledge = buildKnowledgeBase(topology, []);
  const rails = inferPowerRails(topology, knowledge);
  return { topology, rails, pinRailIndex: buildPinRailIndex(rails), knowledge };
}

function dec(components, pins) {
  return checkDecoupling(ctxOf(topo(components, pins)));
}

function term(components, pins) {
  return checkTermination(ctxOf(topo(components, pins)));
}

// 一颗带 VDD/GND 的 IC，最小够用
function icWithPower(designator, rail) {
  return [
    pin(designator, '1', 'VDD', rail),
    pin(designator, '2', 'GND', 'GND'),
  ];
}

function assertNoDatasheetEvidence(result) {
  for (const f of result.findings) {
    for (const e of (f.evidence && f.evidence.chain) || []) {
      assert.notStrictEqual(e.kind, 'datasheet', `${f.category} 读取了手册证据，纯拓扑规则不该这么做`);
    }
  }
}

console.log('=== 去耦不足 ===');

test('轨上有对地电容 → cleared，不产出结论', () => {
  const r = dec(
    [comp('U1'), comp('C1')],
    [...icWithPower('U1', '3V3'), pin('C1', '1', '1', '3V3'), pin('C1', '2', '2', 'GND')]
  );
  assert.strictEqual(r.findings.length, 0);
  assert.strictEqual(r.checks.length, 1);
  assert.strictEqual(r.checks[0].result, 'cleared');
  assert.match(r.checks[0].reason, /C1/);
  assert.strictEqual(r.coverage.railsCleared, 1);
});

test('轨上一颗电容都没有 → confirmed，并点名电源引脚', () => {
  const r = dec([comp('U1')], icWithPower('U1', '3V3'));
  assert.strictEqual(r.findings.length, 1);
  const f = r.findings[0];
  assert.strictEqual(f.category, 'decoupling_insufficient');
  assert.strictEqual(f.status, 'confirmed');
  assert.deepStrictEqual(f.nets, ['3V3']);
  assert.deepStrictEqual(f.pins, ['U1.1']);
  assert.strictEqual(f.evidence.level, 'verified');
  assertNoDatasheetEvidence(r);
});

test('电容另一端悬空 → 仍判缺失，并在理由里点名这颗电容', () => {
  const r = dec(
    [comp('U1'), comp('C1')],
    [...icWithPower('U1', '3V3'), pin('C1', '1', '1', '3V3'), pin('C1', '2', '2', null)]
  );
  assert.strictEqual(r.findings.length, 1);
  assert.match(r.findings[0].rationale, /C1/);
  assert.match(r.findings[0].rationale, /悬空/);
});

test('电容跨在两条电源轨之间（不接地）→ 两条轨都判缺失，且不把这颗电容算作去耦', () => {
  const r = dec(
    [comp('U1'), comp('U2'), comp('C1')],
    [
      ...icWithPower('U1', '3V3'),
      ...icWithPower('U2', '1V8'),
      pin('C1', '1', '1', '3V3'),
      pin('C1', '2', '2', '1V8'),
    ]
  );
  assert.strictEqual(r.findings.length, 2);
  const nets = r.findings.map((f) => f.nets[0]).sort();
  assert.deepStrictEqual(nets, ['1V8', '3V3']);
  for (const f of r.findings) assert.match(f.rationale, /C1/);
});

test('0Ω 跳线连到已有电容的网络 → 视同有去耦，理由必须点名跳线', () => {
  const r = dec(
    [comp('U1'), comp('R1', { Value: '0Ω' }), comp('C1')],
    [
      ...icWithPower('U1', '3V3'),
      pin('R1', '1', '1', '3V3'),
      pin('R1', '2', '2', 'VDD_CORE'),
      pin('C1', '1', '1', 'VDD_CORE'),
      pin('C1', '2', '2', 'GND'),
    ]
  );
  assert.strictEqual(r.findings.length, 0);
  assert.strictEqual(r.checks.length, 1);
  assert.match(r.checks[0].reason, /R1/);
  assert.match(r.checks[0].reason, /VDD_CORE/);
});

test('磁珠隔离出去的电容不算本轨去耦 → 必须判缺失', () => {
  // 这是最容易漏的一种：电容确实存在、确实对地，但它在磁珠的另一侧，
  // 而磁珠的作用正是隔离两侧 —— 把这颗电容算进来就是漏报。
  const r = dec(
    [comp('U1'), comp('FB1'), comp('C1')],
    [
      ...icWithPower('U1', '3V3'),
      pin('FB1', '1', '1', '3V3'),
      pin('FB1', '2', '2', 'VDD_CORE'),
      pin('C1', '1', '1', 'VDD_CORE'),
      pin('C1', '2', '2', 'GND'),
    ]
  );
  assert.strictEqual(r.findings.length, 1);
  assert.strictEqual(r.findings[0].status, 'confirmed');
});

test('非零电阻隔离出去的电容不算本轨去耦', () => {
  const r = dec(
    [comp('U1'), comp('R1', { Value: '10k' }), comp('C1')],
    [
      ...icWithPower('U1', '3V3'),
      pin('R1', '1', '1', '3V3'),
      pin('R1', '2', '2', 'VDD_CORE'),
      pin('C1', '1', '1', 'VDD_CORE'),
      pin('C1', '2', '2', 'GND'),
    ]
  );
  assert.strictEqual(r.findings.length, 1);
});

test('轨上没有 IC 电源引脚 → 规则不适用，既无结论也无检查项', () => {
  // 只有连接器的输入轨没有去耦电容不是隐患。
  const r = dec(
    [comp('J1')],
    [pin('J1', '1', '1', '3V3'), pin('J1', '2', '2', 'GND')]
  );
  assert.strictEqual(r.findings.length, 0);
  assert.strictEqual(r.checks.length, 0);
  assert.strictEqual(r.coverage.railsSkippedNoIcPowerPin, 1);
});

test('引脚名不是电源名（如纯数字）→ 不算电源引脚，规则不适用', () => {
  // case1 的 U1 是接线端子，位号以 U 开头会被分类成 IC，
  // 但它的引脚名是纯数字，识别不出是电源引脚 —— 不能因此误报去耦缺失。
  const r = dec([comp('U1')], [pin('U1', '1', '1', 'GND'), pin('U1', '2', '2', '3V3')]);
  assert.strictEqual(r.findings.length, 0);
  assert.strictEqual(r.coverage.railsSkippedNoIcPowerPin, 1);
});

test('跨接轨与地、但类别无法识别的器件 → 降级为依据不足并点名', () => {
  const r = dec(
    [comp('U1'), comp('CX1')],
    [...icWithPower('U1', '3V3'), pin('CX1', '1', '1', '3V3'), pin('CX1', '2', '2', 'GND')]
  );
  assert.strictEqual(r.findings.length, 1);
  const f = r.findings[0];
  assert.strictEqual(f.status, 'insufficient_evidence');
  assert.match(f.rationale, /CX1/);
  assert.match(f.missing.join(' '), /CX1/);
});

test('位号不以 C 开头但器件库描述是电容 → 仍按电容计入去耦', () => {
  const r = dec(
    [comp('U1'), comp('EC1', { Description: '电解电容 10uF' })],
    [...icWithPower('U1', '3V3'), pin('EC1', '1', '1', '3V3'), pin('EC1', '2', '2', 'GND')]
  );
  assert.strictEqual(r.findings.length, 0);
  assert.strictEqual(r.checks[0].result, 'cleared');
});

test('电容两端都接在同一条轨上 → 无效，判缺失', () => {
  const r = dec(
    [comp('U1'), comp('C1')],
    [...icWithPower('U1', '3V3'), pin('C1', '1', '1', '3V3'), pin('C1', '2', '2', '3V3')]
  );
  assert.strictEqual(r.findings.length, 1);
  assert.strictEqual(r.findings[0].status, 'confirmed');
});

console.log('=== 缺端接 ===');

function pairPins(extra) {
  return [
    pin('U1', '3', 'OUTP', 'USB_DP'),
    pin('U1', '4', 'OUTN', 'USB_DM'),
    pin('U2', '3', 'INP', 'USB_DP'),
    pin('U2', '4', 'INN', 'USB_DM'),
    ...(extra || []),
  ];
}

test('差分对上有跨接电阻 → cleared', () => {
  const r = term(
    [comp('U1'), comp('U2'), comp('R1', { Value: '120' })],
    [...pairPins(), pin('R1', '1', '1', 'USB_DP'), pin('R1', '2', '2', 'USB_DM')]
  );
  assert.strictEqual(r.findings.length, 0);
  assert.strictEqual(r.checks.length, 1);
  assert.match(r.checks[0].reason, /跨接/);
});

test('链路全在板内且无任何电阻 → confirmed', () => {
  const r = term([comp('U1'), comp('U2')], pairPins());
  assert.strictEqual(r.findings.length, 1);
  const f = r.findings[0];
  assert.strictEqual(f.category, 'missing_termination');
  assert.strictEqual(f.status, 'confirmed');
  assert.deepStrictEqual(f.nets.slice().sort(), ['USB_DM', 'USB_DP']);
  assert.strictEqual(f.evidence.level, 'verified');
  assertNoDatasheetEvidence(r);
});

test('链路上有连接器 → 降级为依据不足（端接可能在板外）', () => {
  // CAN 中间节点本就不装终端电阻。仅凭本板拓扑无法判定，报 confirmed 就是误报。
  const r = term(
    [comp('U1'), comp('U2'), comp('J1')],
    [...pairPins(), pin('J1', '1', '1', 'USB_DP'), pin('J1', '2', '2', 'USB_DM')]
  );
  assert.strictEqual(r.findings.length, 1);
  const f = r.findings[0];
  assert.strictEqual(f.status, 'insufficient_evidence');
  assert.match(f.rationale, /连接器/);
  assert.match(f.missing.join(' '), /对端设备或线缆/);
});

test('对地端接电阻 → cleared', () => {
  const r = term(
    [comp('U1'), comp('U2'), comp('R1', { Value: '45' })],
    [...pairPins(), pin('R1', '1', '1', 'USB_DP'), pin('R1', '2', '2', 'GND')]
  );
  assert.strictEqual(r.findings.length, 0);
  assert.match(r.checks[0].reason, /对地端接/);
});

test('串联端接电阻（另一端接器件引脚）→ cleared', () => {
  const r = term(
    [comp('U1'), comp('U2'), comp('R1', { Value: '22' })],
    [
      pin('U1', '3', 'OUTP', 'USB_DP_SRC'),
      pin('U1', '4', 'OUTN', 'USB_DM'),
      pin('U2', '3', 'INP', 'USB_DP'),
      pin('U2', '4', 'INN', 'USB_DM'),
      pin('R1', '1', '1', 'USB_DP_SRC'),
      pin('R1', '2', '2', 'USB_DP'),
    ]
  );
  assert.strictEqual(r.findings.length, 0);
  assert.match(r.checks[0].reason, /串联端接/);
});

test('白名单外的成对网络（SPI 时钟、I2C）不认作差分对', () => {
  const r = term(
    [comp('U1'), comp('U2')],
    [
      pin('U1', '3', 'OUTP', 'SPI_CLK_P'),
      pin('U1', '4', 'OUTN', 'SPI_CLK_N'),
      pin('U2', '3', 'INP', 'SPI_CLK_P'),
      pin('U2', '4', 'INN', 'SPI_CLK_N'),
      pin('U1', '5', 'OUT', 'SDA'),
      pin('U2', '5', 'IN', 'SDA'),
    ]
  );
  assert.strictEqual(r.findings.length, 0);
  assert.strictEqual(r.coverage.pairsFound, 0);
});

test('只挂一颗器件的差分引脚 → 规则不适用', () => {
  const r = term(
    [comp('U1')],
    [pin('U1', '3', 'OUTP', 'USB_DP'), pin('U1', '4', 'OUTN', 'USB_DM')]
  );
  assert.strictEqual(r.findings.length, 0);
  assert.strictEqual(r.coverage.pairsSkippedSingleDevice, 1);
});

test('差分线上有三端电阻 → 降级为依据不足', () => {
  const r = term(
    [comp('U1'), comp('U2'), comp('R5', { Value: '10k' })],
    [
      ...pairPins(),
      pin('R5', '1', '1', 'USB_DP'),
      pin('R5', '2', '2', 'USB_DP'),
      pin('R5', '3', '3', 'GND'),
    ]
  );
  assert.strictEqual(r.findings.length, 1);
  assert.strictEqual(r.findings[0].status, 'insufficient_evidence');
  assert.match(r.findings[0].rationale, /R5/);
});

test('差分线上有类别无法识别的器件 → 降级为依据不足', () => {
  // 位号必须取真正无法识别的前缀：X 开头是晶振（classify 认得），
  // 用它做"无法识别"的样例是测试前提写错。
  const r = term(
    [comp('U1'), comp('U2'), comp('CX9')],
    [...pairPins(), pin('CX9', '1', '1', 'USB_DP'), pin('CX9', '2', '2', 'USB_DM')]
  );
  assert.strictEqual(r.findings.length, 1);
  assert.strictEqual(r.findings[0].status, 'insufficient_evidence');
  assert.match(r.findings[0].rationale, /CX9/);
});

test('单端总线前缀的成对命名（SPI_CLK_P/N）不算差分对', () => {
  // 白名单里有 CLK，SPI_CLK 的基名同样命中 CLK —— 只靠白名单会把它误判成
  // 差分时钟。SPI 时钟是单端的，成对只是命名巧合。
  const r = term(
    [comp('U1'), comp('U2')],
    [
      pin('U1', '3', 'OUTP', 'SPI_CLK_P'),
      pin('U1', '4', 'OUTN', 'SPI_CLK_N'),
      pin('U2', '3', 'INP', 'SPI_CLK_P'),
      pin('U2', '4', 'INN', 'SPI_CLK_N'),
    ]
  );
  assert.strictEqual(r.findings.length, 0);
  assert.strictEqual(r.coverage.pairsFound, 0);
});

test('极性词元必须对称：DP/DM/DN 同属一组，命名混乱时不硬凑一对', () => {
  const r = term(
    [comp('U1'), comp('U2')],
    [
      pin('U1', '3', 'OUTP', 'USB_DP'),
      pin('U1', '4', 'OUTN', 'USB_DM'),
      pin('U1', '5', 'OUTN', 'USB_DN'),
      pin('U2', '3', 'INP', 'USB_DP'),
      pin('U2', '4', 'INN', 'USB_DM'),
      pin('U2', '5', 'INN', 'USB_DN'),
    ]
  );
  // 词元表若缺 DN，USB_DN 会被拆成基名 USB_D，与 USB_DP/USB_DM 的基名 USB 不同组，
  // 于是 DP/DM 仍被硬凑成一对 —— 结论建立在一条说不清的网络上。
  assert.strictEqual(r.findings.length, 0);
  assert.strictEqual(r.coverage.pairsFound, 0);
  assert.strictEqual(splitPolarity('USB_DN').base, 'USB');
});

test('凑不成恰好一正一负 → 不认作差分对', () => {
  const r = term(
    [comp('U1'), comp('U2')],
    [
      pin('U1', '3', 'OUTP', 'CAN_H'),
      pin('U1', '4', 'OUTN', 'CAN_L'),
      pin('U1', '5', 'OUTN', 'CAN_N'),
      pin('U2', '3', 'INP', 'CAN_H'),
      pin('U2', '4', 'INN', 'CAN_L'),
      pin('U2', '5', 'INN', 'CAN_N'),
    ]
  );
  assert.strictEqual(r.findings.length, 0);
  assert.strictEqual(r.coverage.pairsFound, 0);
});

test('网络名拆分：常见写法都认，巧合命名不认', () => {
  const cases = [
    ['USB_DP', 'USB', 'DP'],
    ['CAN_H', 'CAN', 'H'],
    ['RS485_A', 'RS485', 'A'],
    ['LVDS_0P', 'LVDS_0', 'P'],
    ['ETH_TXP', 'ETH_TX', 'P'],
    ['CANH', 'CAN', 'H'],
    ['USBDP', 'USB', 'DP'],
    ['USB_D+', 'USB_D', '+'],
    ['CLK_N', 'CLK', 'N'],
  ];
  for (const [name, base, token] of cases) {
    const sp = splitPolarity(name);
    assert.ok(sp, `${name} 应能拆出极性词元`);
    assert.strictEqual(sp.base, base, `${name} 的基名`);
    assert.strictEqual(sp.token, token, `${name} 的词元`);
  }
  // 巧合命名：必须拆不出，否则会把普通网络误当成差分对
  for (const name of ['SIGNAL', 'DATA', 'RESET', 'GND', '3V3', 'VCC', 'SDA', 'CLK']) {
    assert.strictEqual(splitPolarity(name), null, `${name} 不该被拆成差分对`);
  }
});

test('两条规则都不读手册：证据链里不得出现 datasheet', () => {
  const d = dec([comp('U1')], icWithPower('U1', '3V3'));
  const t = term([comp('U1'), comp('U2')], pairPins());
  assertNoDatasheetEvidence(d);
  assertNoDatasheetEvidence(t);
});

// ---------- 汇总 ----------
console.log('');
console.log(`断言 ${passed} 条通过，${failures.length} 条失败`);
if (failures.length) {
  for (const f of failures) console.log(`  - ${f.name}: ${f.message}`);
  process.exit(1);
}
console.log('纯拓扑规则自检全部通过');
