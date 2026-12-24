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
const { classify } = require('../src/engine/classify');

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

// 给某条轨加一个板内电源来源（连接器供电）。
// 2026-12-24 起去耦规则新增「板内无电源来源 → 依据不足」降级阀，
// 下面这些用例要测的是「有来源但没有对地电容」，因此必须显式给出电源来源。
function sourceOn(rail, designator = 'J9') {
  return [pin(designator, '1', '1', rail), pin(designator, '2', '2', 'GND')];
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
  const r = dec(
    [comp('U1'), comp('J9')],
    [...icWithPower('U1', '3V3'), ...sourceOn('3V3')]
  );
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
    [comp('U1'), comp('C1'), comp('J9')],
    [
      ...icWithPower('U1', '3V3'),
      pin('C1', '1', '1', '3V3'),
      pin('C1', '2', '2', null),
      ...sourceOn('3V3'),
    ]
  );
  assert.strictEqual(r.findings.length, 1);
  assert.match(r.findings[0].rationale, /C1/);
  assert.match(r.findings[0].rationale, /悬空/);
});

test('电容跨在两条电源轨之间（不接地）→ 两条轨都判缺失，且不把这颗电容算作去耦', () => {
  const r = dec(
    [comp('U1'), comp('U2'), comp('C1'), comp('J9'), comp('J8')],
    [
      ...icWithPower('U1', '3V3'),
      ...icWithPower('U2', '1V8'),
      pin('C1', '1', '1', '3V3'),
      pin('C1', '2', '2', '1V8'),
      ...sourceOn('3V3', 'J9'),
      ...sourceOn('1V8', 'J8'),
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
    [comp('U1'), comp('C1'), comp('J9')],
    [
      ...icWithPower('U1', '3V3'),
      pin('C1', '1', '1', '3V3'),
      pin('C1', '2', '2', '3V3'),
      ...sourceOn('3V3'),
    ]
  );
  assert.strictEqual(r.findings.length, 1);
  assert.strictEqual(r.findings[0].status, 'confirmed');
});

// ---------- 2026-12-24 真板语料暴露的去耦误报与对应防线 ----------

test('轨上只有一颗 IC 电源引脚、板内无电源来源 → 降级为依据不足', () => {
  // 真板语料里的 6 器件片段工程：+5V / -5V 轨上只有一颗运放的电源引脚，
  // 板内没有连接器 / 稳压器 / 电感 / 二极管 / 晶体管供电 —— 电源与去耦在板外或它页。
  const r = dec([comp('U1')], icWithPower('U1', '3V3'));
  assert.strictEqual(r.findings.length, 1);
  const f = r.findings[0];
  assert.strictEqual(f.status, 'insufficient_evidence');
  assert.match(f.rationale, /没有电源来源/);
  assert.match(f.missing.join(' '), /板外或其它图页/);
  assert.strictEqual(r.coverage.railsWithoutOnBoardSource, 1);
  assertNoDatasheetEvidence(r);
});

test('两颗 IC 同挂一条轨（其一可能是稳压器输出）→ 仍按有板内来源处理', () => {
  const r = dec(
    [comp('U1'), comp('U2')],
    [...icWithPower('U1', '3V3'), pin('U2', '1', 'OUT', '3V3'), pin('U2', '2', 'GND', 'GND')]
  );
  assert.strictEqual(r.findings.length, 1);
  assert.strictEqual(r.findings[0].status, 'confirmed');
  assert.strictEqual(r.coverage.railsWithoutOnBoardSource, 0);
});

test('轨经采样电阻连到另一条电源轨 → 降级为依据不足（采样路径）', () => {
  // 真板语料：ESP32-Typec电流表用 INA226 做电流监测，VIN / VOUT 是分流电阻两端，
  // 轨上的 VIN+ / VIN- / VBUS 是采样输入，被 pinFunction 当成了电源引脚。
  const r = dec(
    [comp('U1'), comp('R1', { Value: '10mΩ', Type: '采样电阻' }), comp('J9')],
    [
      ...icWithPower('U1', 'VIN'),
      pin('R1', '1', '1', 'VIN'),
      pin('R1', '2', '2', 'VOUT'),
      ...sourceOn('VIN'),
    ]
  );
  assert.strictEqual(r.findings.length, 1);
  const f = r.findings[0];
  assert.strictEqual(f.status, 'insufficient_evidence');
  assert.match(f.rationale, /采样/);
  assert.match(f.missing.join(' '), /采样输入/);
  assert.strictEqual(r.coverage.railsDowngradedByShunt, 1);
  assertNoDatasheetEvidence(r);
});

test('轨经 10k 电阻连到另一条电源轨 → 仍判 confirmed（非采样电阻按板内来源处理）', () => {
  const r = dec(
    [comp('U1'), comp('R1', { Value: '10k' })],
    [...icWithPower('U1', '3V3'), pin('R1', '1', '1', '3V3'), pin('R1', '2', '2', 'VDD_CORE')]
  );
  assert.strictEqual(r.findings.length, 1);
  assert.strictEqual(r.findings[0].status, 'confirmed');
  assert.strictEqual(r.coverage.railsDowngradedByShunt, 0);
});

test('器件库声明是连接器 / 排针时，优先于 U 前缀', () => {
  // 真板语料：U2 = MR30PW 电源插座、U9 = 2x17P 排针，都被 U 前缀判成 IC
  assert.strictEqual(classify('U2', { '3D Model Title': 'CONN-TH_MR30PW-M' }), 'connector');
  assert.strictEqual(
    classify('U9', { 'LCSC Part Name': '2x17P 间距:2.54mm 直插' }),
    'connector'
  );
  assert.strictEqual(classify('U1', { Description: 'MCU 32-bit ARM Cortex-M4' }), 'ic');
  assert.strictEqual(classify('U3', { 'LCSC Part Name': 'TPS5430 降压转换器' }), 'ic');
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

// ---------- 2026-12-24 真板（立创·泰山派 4M）暴露的三类误报与对应防线 ----------

test('A/B 是通道后缀而非极性：DDR_CH0_CLKP_A/CLKN_A/CLKP_B/CLKN_B 不配对', () => {
  // 真板上 A/B 是通道号。旧实现把 A 当正极、B 当负极，
  // 于是把同一极性的两路（CLKN_A 与 CLKN_B）配成一对，报出 confirmed 误报。
  for (const name of ['DDR_CH0_CLKP_A', 'DDR_CH0_CLKN_A', 'DDR_CH0_CLKP_B', 'DDR_CH0_CLKN_B']) {
    assert.strictEqual(splitPolarity(name), null, `${name} 不该被拆成差分对`);
  }
  const r = term(
    [comp('U1'), comp('U2')],
    [
      pin('U1', '1', 'CK_P_A', 'DDR_CH0_CLKP_A'),
      pin('U1', '2', 'CK_N_A', 'DDR_CH0_CLKN_A'),
      pin('U1', '3', 'CK_P_B', 'DDR_CH0_CLKP_B'),
      pin('U1', '4', 'CK_N_B', 'DDR_CH0_CLKN_B'),
      pin('U2', '1', 'CK_P_A', 'DDR_CH0_CLKP_A'),
      pin('U2', '2', 'CK_N_A', 'DDR_CH0_CLKN_A'),
      pin('U2', '3', 'CK_P_B', 'DDR_CH0_CLKP_B'),
      pin('U2', '4', 'CK_N_B', 'DDR_CH0_CLKN_B'),
    ]
  );
  assert.strictEqual(r.findings.length, 0);
  assert.strictEqual(r.coverage.pairsFound, 0);
});

test('CAN_A / CAN_B 仍认作差分对（基名 CAN 结尾的 N 只是巧合）', () => {
  const sp = splitPolarity('CAN_A');
  assert.ok(sp);
  assert.strictEqual(sp.base, 'CAN');
  assert.strictEqual(sp.token, 'A');
  const r = term(
    [comp('U1'), comp('U2')],
    [
      pin('U1', '1', 'A', 'CAN_A'),
      pin('U1', '2', 'B', 'CAN_B'),
      pin('U2', '1', 'A', 'CAN_A'),
      pin('U2', '2', 'B', 'CAN_B'),
    ]
  );
  assert.strictEqual(r.coverage.pairsFound, 1);
  assert.strictEqual(r.findings.length, 1);
  assert.strictEqual(r.findings[0].status, 'confirmed');
});

test('串联电容后接连接器 → 降级为依据不足（链路经无源件出板）', () => {
  // 真板上 HDMI/PCIe/USB3 的差分对都是「SoC + 串联电容」，电容另一端才接连接器。
  const r = term(
    [comp('U1'), comp('C1'), comp('C2'), comp('J1')],
    [
      pin('U1', '1', 'TX0P', 'HDMI_TX_D0P'),
      pin('U1', '2', 'TX0N', 'HDMI_TX_D0N'),
      pin('C1', '1', '1', 'HDMI_TX_D0P'),
      pin('C1', '2', '2', 'HDMI_TX_D0P_PORT'),
      pin('C2', '1', '1', 'HDMI_TX_D0N'),
      pin('C2', '2', '2', 'HDMI_TX_D0N_PORT'),
      pin('J1', '1', '1', 'HDMI_TX_D0P_PORT'),
      pin('J1', '2', '2', 'HDMI_TX_D0N_PORT'),
    ]
  );
  assert.strictEqual(r.findings.length, 1);
  const f = r.findings[0];
  assert.strictEqual(f.status, 'insufficient_evidence');
  assert.match(f.rationale, /连接器/);
  assert.match(f.missing.join(' '), /对端设备或线缆/);
  assert.strictEqual(r.coverage.pairsDowngradedByChain, 1);
  assertNoDatasheetEvidence(r);
});

test('串联电容后的延伸链路上有电阻 → 降级为依据不足（不能再说「一颗电阻都没有」）', () => {
  const r = term(
    [comp('U1'), comp('C1'), comp('C2'), comp('R1'), comp('R2'), comp('U2')],
    [
      pin('U1', '1', 'TX0P', 'PCIE_TX0P'),
      pin('U1', '2', 'TX0N', 'PCIE_TX0N'),
      pin('C1', '1', '1', 'PCIE_TX0P'),
      pin('C1', '2', '2', 'PCIE_TX0P_X'),
      pin('C2', '1', '1', 'PCIE_TX0N'),
      pin('C2', '2', '2', 'PCIE_TX0N_X'),
      pin('R1', '1', '1', 'PCIE_TX0P_X'),
      pin('R1', '2', '2', 'PCIE_TX0P_Y'),
      pin('R2', '1', '1', 'PCIE_TX0N_X'),
      pin('R2', '2', '2', 'PCIE_TX0N_Y'),
      pin('U2', '1', 'RX0P', 'PCIE_TX0P_Y'),
      pin('U2', '2', 'RX0N', 'PCIE_TX0N_Y'),
    ]
  );
  assert.strictEqual(r.findings.length, 1);
  const f = r.findings[0];
  assert.strictEqual(f.status, 'insufficient_evidence');
  assert.match(f.missing.join(' '), /电阻/);
  assert.strictEqual(r.coverage.pairsDowngradedByChain, 1);
});

test('串联电容后只接 IC（无连接器、无电阻）→ 仍 confirmed（已知边界：接收端内建端接）', () => {
  // 这条锁定的是**当前已知边界**而不是正确性：板内 IC↔IC 直连时，
  // 接收端可能内建端接（PCIe/LVDS/DDR/USB 高速普遍如此），纯拓扑无法区分。
  const r = term(
    [comp('U1'), comp('C1'), comp('C2'), comp('U2')],
    [
      pin('U1', '1', 'TX0P', 'PCIE_TX0P'),
      pin('U1', '2', 'TX0N', 'PCIE_TX0N'),
      pin('C1', '1', '1', 'PCIE_TX0P'),
      pin('C1', '2', '2', 'PCIE_TX0P_X'),
      pin('C2', '1', '1', 'PCIE_TX0N'),
      pin('C2', '2', '2', 'PCIE_TX0N_X'),
      pin('U2', '1', 'RX0P', 'PCIE_TX0P_X'),
      pin('U2', '2', 'RX0N', 'PCIE_TX0N_X'),
    ]
  );
  assert.strictEqual(r.findings.length, 1);
  assert.strictEqual(r.findings[0].status, 'confirmed');
});

test('连接器位号 CN / USB 与描述兜底都能识别为 connector', () => {
  assert.strictEqual(classify('CN2', {}), 'connector');
  assert.strictEqual(classify('USB4', {}), 'connector');
  assert.strictEqual(classify('J1', {}), 'connector');
  // 位号前缀判不出时才走描述兜底（X 是晶振，前缀优先）
  assert.strictEqual(classify('X1', {}), 'crystal');
  assert.strictEqual(
    classify('ANT1', { Description: '连接器类型:mSATA；mPCI-E;间距:0.8mm' }),
    'connector'
  );
  // 不得影响既有分类
  assert.strictEqual(classify('C1', {}), 'capacitor');
  assert.strictEqual(classify('R1', {}), 'resistor');
  assert.strictEqual(classify('U1', {}), 'ic');
  assert.strictEqual(classify('FB1', {}), 'ferrite');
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
