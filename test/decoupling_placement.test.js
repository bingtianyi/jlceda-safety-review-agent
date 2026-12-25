'use strict';

// 去耦电容摆放距离自检。
//
// 用法：
//   node test/decoupling_placement.test.js
//
// 【这组测试要防的是什么】
// 这条规则最容易出的错不是漏报，而是**把经验阈值当成判定依据**。
// 有效去耦半径是工程经验值，不是手册参数；一旦有人为了"更有用"把它升级成
// confirmed，整条规则就从"摆事实"变成"下结论"，而它并没有支撑结论的证据。
// 因此本文件里最重的一条断言是：**任何情况下都不得出现 confirmed**。
//
// 其次要防的是量级搞混 —— 距离算成 mil 还是 mm，差 39 倍，
// 会让"贴着放"变成"离得远"，整板刷满假提示。

const assert = require('assert');

const {
  checkDecouplingPlacement,
  NEAR_MM,
  FAR_MM,
} = require('../src/engine/rules/decoupling_placement');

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

// ---------- 最小构造工具 ----------
const PROJ = 'proj-1';
const PAGE = 'page-1';
const MM = 1 / 0.0254; // 1 mm 等于多少 mil

function schComp(designator, props) {
  return {
    uniqueId: `s_${designator}`,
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

function schPin(designator, pinNumber, pinName, net) {
  return { designator, pinNumber, pinName, net: net || null, pinClass: null };
}

function pcbPad(padNumber, net, x, y, extra) {
  return {
    padNumber,
    primitiveId: `p_${padNumber}`,
    net: net || null,
    layer: 1,
    layerName: 'Top Layer',
    x,
    y,
    rotation: 0,
    pad: ['RECT', 40, 40, 0],
    hole: null,
    metallization: true,
    padType: 0,
    maskExpansion: null,
    ...(extra || {}),
  };
}

function pcbComp(designator, pads) {
  return {
    designator,
    primitiveId: `c_${designator}`,
    layer: 1,
    layerName: 'Top Layer',
    x: 0,
    y: 0,
    rotation: 0,
    footprint: 'SYN-FP',
    name: `SYN-${designator}`,
    manufacturer: 'SYNTHETIC',
    manufacturerPart: `SYN-${designator}`,
    supplierPart: null,
    addIntoBom: true,
    props: {},
    pads,
  };
}

function topologyOf(components, pins, projectOverride) {
  const netMap = new Map();
  for (const p of pins) {
    if (!p.net) continue;
    if (!netMap.has(p.net)) netMap.set(p.net, []);
    netMap.get(p.net).push({ designator: p.designator, pinNumber: p.pinNumber, pinName: p.pinName });
  }
  return {
    schema: 'jlceda-topology/1',
    project: { uuid: PROJ, friendlyName: 'SYN', pageUuids: [PAGE], ...(projectOverride || {}) },
    stats: {},
    components,
    pins,
    nets: [...netMap.entries()].map(([name, ps]) => ({ name, pinCount: ps.length, pins: ps })),
  };
}

function pcbOf(components, boardOverride) {
  return {
    schema: 'jlceda-pcb-topology/1',
    project: { uuid: PROJ, friendlyName: 'SYN' },
    board: {
      pcbUuid: 'pcb-1',
      pcbName: 'PCB1',
      boardName: 'B1',
      boardUuid: 'b-1',
      schematicName: 'S1',
      schematicPageUuids: [PAGE],
      ...(boardOverride || {}),
    },
    units: { coordinate: 'mil', lineWidth: 'mil', rules: 'mm' },
    layers: [],
    rules: { name: 'SYN', config: null, error: null },
    components,
    tracks: [],
    polylines: [],
    vias: [],
    freePads: [],
    pours: [],
    outline: { layerId: 11, primitives: [], bbox: null },
    netLengths: {},
  };
}

const RAILS = [
  { net: '3V3', kind: 'rail', nominalVoltage: 3.3, evidence: [] },
  { net: 'GND', kind: 'ground', nominalVoltage: 0, evidence: [] },
];

function run(topology, pcb, rails) {
  return checkDecouplingPlacement({
    topology,
    pcb,
    rails: rails || RAILS,
    knowledge: null,
  });
}

// 一块最小板：U1 的 VDD 在 (0,0)，C1 的 3V3 侧焊盘在 (dxMil, 0)。
function board(dxMil, extra) {
  const o = extra || {};
  const topology = topologyOf(
    [schComp('U1'), schComp('C1')],
    [
      schPin('U1', '1', 'VDD', '3V3'),
      schPin('U1', '2', 'GND', 'GND'),
      schPin('C1', '1', '1', '3V3'),
      schPin('C1', '2', '2', 'GND'),
      ...(o.extraPins || []),
    ]
  );
  const pcb = pcbOf([
    pcbComp('U1', [pcbPad('1', '3V3', 0, 0), pcbPad('2', 'GND', 0, 100)]),
    pcbComp('C1', [
      pcbPad('1', '3V3', dxMil, 0, o.capPadExtra),
      pcbPad('2', 'GND', dxMil, 100, o.capPadExtra),
    ]),
    ...(o.extraPcbComps || []),
  ]);
  return { topology, pcb };
}

const confirmedOf = (r) => r.findings.filter((f) => f.status === 'confirmed');

// ---------- 结论等级：最高优先级的不变量 ----------
test('任何情况下都不得输出 confirmed（阈值是经验值，不是手册参数）', () => {
  for (const d of [0, 1, 100, 400, 1000, 5000]) {
    const { topology, pcb } = board(d);
    const r = run(topology, pcb);
    assert.strictEqual(
      confirmedOf(r).length,
      0,
      `距离 ${d} mil 时出现了 confirmed —— 经验阈值不得支撑确认结论`
    );
    for (const f of r.findings) assert.strictEqual(f.status, 'insufficient_evidence');
  }
});

test('证据链里必须有一条 inferred 级阈值证据，且整体等级为 inferred', () => {
  const { topology, pcb } = board(400);
  const r = run(topology, pcb);
  assert.strictEqual(r.findings.length, 1);
  const f = r.findings[0];
  const chain = f.evidence.chain || [];
  const th = chain.find((e) => e.kind === 'empirical-threshold');
  assert.ok(th, '必须显式给出阈值证据');
  assert.strictEqual(th.level, 'inferred');
  assert.strictEqual(th.value, NEAR_MM);
  assert.strictEqual(f.evidence.level, 'inferred');
  // 距离本身来自工程文件，必须是 verified
  const geo = chain.find((e) => e.kind === 'pcb-geometry');
  assert.ok(geo);
  assert.strictEqual(geo.level, 'verified');
});

// ---------- 量级：mil 与 mm 不得搞混 ----------
test('距离按 mm 计：恰好等于阈值判已排除，略超即报出', () => {
  // 5 mm = 196.85 mil。若把 mil 当 mm，这里会得到 196.85 "mm" 而误报；
  // 若把 mm 当 mil，会得到 5 mil ≈ 0.13 mm 而漏报。
  const at = run(...Object.values(board(NEAR_MM * MM)));
  assert.strictEqual(at.findings.length, 0, '恰好等于阈值应判已排除');
  assert.strictEqual(at.coverage.pairsWithinNear, 1);

  const over = run(...Object.values(board(NEAR_MM * MM + 1)));
  assert.strictEqual(over.findings.length, 1, '略超阈值应报出');
  const v = over.findings[0].evidence.chain.find((e) => e.kind === 'pcb-geometry').value;
  assert.ok(v > NEAR_MM && v < NEAR_MM + 0.1, `距离应约为 ${NEAR_MM} mm，实得 ${v}`);
});

test('超出两倍阈值时严重度升为 medium，未超两倍为 low', () => {
  const low = run(...Object.values(board((NEAR_MM + 1) * MM)));
  assert.strictEqual(low.findings[0].severity, 'low');
  const mid = run(...Object.values(board((FAR_MM + 1) * MM)));
  assert.strictEqual(mid.findings[0].severity, 'medium');
});

// ---------- 适用性 ----------
test('没有 PCB 数据 → 不适用，零结论', () => {
  const { topology } = board(400);
  const r = run(topology, null);
  assert.strictEqual(r.findings.length, 0);
  assert.strictEqual(r.coverage.applicable, false);
  assert.ok(r.coverage.skipReason);
});

test('两侧不是同一块板 → 直接不适用，绝不量距离', () => {
  const { topology, pcb } = board(400);
  topology.project.uuid = 'other-proj';
  const r = run(topology, pcb);
  assert.strictEqual(r.findings.length, 0);
  assert.strictEqual(r.coverage.sameBoard, false);
  assert.ok(r.coverage.skipReason);
  assert.strictEqual(r.coverage.pinsExamined, 0);
});

test('轨上没有 IC 电源引脚 → 不适用（外部输入轨不需要去耦）', () => {
  const topology = topologyOf(
    [schComp('C1')],
    [schPin('C1', '1', '1', '3V3'), schPin('C1', '2', '2', 'GND')]
  );
  const pcb = pcbOf([pcbComp('C1', [pcbPad('1', '3V3', 0, 0), pcbPad('2', 'GND', 0, 100)])]);
  const r = run(topology, pcb);
  assert.strictEqual(r.findings.length, 0);
  assert.strictEqual(r.coverage.railsSkippedNoIcPowerPin, 1);
});

test('轨上没有直接对地电容 → 不归本规则管（由去耦不足规则负责）', () => {
  const topology = topologyOf(
    [schComp('U1')],
    [schPin('U1', '1', 'VDD', '3V3'), schPin('U1', '2', 'GND', 'GND')]
  );
  const pcb = pcbOf([pcbComp('U1', [pcbPad('1', '3V3', 0, 0), pcbPad('2', 'GND', 0, 100)])]);
  const r = run(topology, pcb);
  assert.strictEqual(r.findings.length, 0);
  assert.strictEqual(r.coverage.railsSkippedNoDirectCap, 1);
});

test('经 0Ω 跳线等效过来的电容不计入（跳线本身引入电感）', () => {
  // C1 接在 3V3_F 轨上，3V3 经 0Ω 电阻 R1 接到 3V3_F。
  // 规则 2 视同有去耦，但摆放距离不能跨跳线量。
  const topology = topologyOf(
    [schComp('U1'), schComp('R1', { Value: '0Ω' }), schComp('C1')],
    [
      schPin('U1', '1', 'VDD', '3V3'),
      schPin('U1', '2', 'GND', 'GND'),
      schPin('R1', '1', '1', '3V3'),
      schPin('R1', '2', '2', '3V3_F'),
      schPin('C1', '1', '1', '3V3_F'),
      schPin('C1', '2', '2', 'GND'),
    ]
  );
  const pcb = pcbOf([
    pcbComp('U1', [pcbPad('1', '3V3', 0, 0), pcbPad('2', 'GND', 0, 100)]),
    pcbComp('R1', [pcbPad('1', '3V3', 50, 0), pcbPad('2', '3V3_F', 100, 0)]),
    pcbComp('C1', [pcbPad('1', '3V3_F', 900, 0), pcbPad('2', 'GND', 900, 100)]),
  ]);
  const r = run(topology, pcb, [
    ...RAILS,
    { net: '3V3_F', kind: 'rail', nominalVoltage: 3.3, evidence: [] },
  ]);
  assert.strictEqual(r.findings.length, 0, '3V3 轨不应跨跳线量距离');
  assert.ok(r.coverage.railsSkippedNoDirectCap >= 1);
});

test('电容跨在两条电源轨之间（不是对地）不算去耦', () => {
  const topology = topologyOf(
    [schComp('U1'), schComp('C1')],
    [
      schPin('U1', '1', 'VDD', '3V3'),
      schPin('U1', '2', 'GND', 'GND'),
      schPin('C1', '1', '1', '3V3'),
      schPin('C1', '2', '2', '5V'),
    ]
  );
  const pcb = pcbOf([
    pcbComp('U1', [pcbPad('1', '3V3', 0, 0), pcbPad('2', 'GND', 0, 100)]),
    pcbComp('C1', [pcbPad('1', '3V3', 900, 0), pcbPad('2', '5V', 900, 100)]),
  ]);
  const r = run(topology, pcb, [
    ...RAILS,
    { net: '5V', kind: 'rail', nominalVoltage: 5, evidence: [] },
  ]);
  assert.strictEqual(r.findings.length, 0);
  assert.strictEqual(r.coverage.railsSkippedNoDirectCap, 1);
});

// ---------- 定位失败要计数，不静默 ----------
test('IC 引脚在 PCB 上找不到同号焊盘 → 跳过并计数，不产出结论', () => {
  const { topology, pcb } = board(400);
  pcb.components[0].pads = [pcbPad('2', 'GND', 0, 100)]; // 删掉 VDD 焊盘
  const r = run(topology, pcb);
  assert.strictEqual(r.findings.length, 0);
  assert.strictEqual(r.coverage.pinsWithoutPad, 1);
});

test('焊盘网络与原理图对不上 → 跳过并计数（那是 sch_pcb_mismatch 的活）', () => {
  const { topology, pcb } = board(400);
  pcb.components[0].pads[0].net = '5V'; // 原理图是 3V3
  const r = run(topology, pcb);
  assert.strictEqual(r.findings.length, 0);
  assert.strictEqual(r.coverage.pinPadNetMismatch, 1);
});

test('电容焊盘定位不到 → 计数，且不拿残缺数据出结论', () => {
  const { topology, pcb } = board(400);
  pcb.components[1].pads = [pcbPad('2', 'GND', 400, 100)]; // 删掉电容的轨侧焊盘
  const r = run(topology, pcb);
  assert.strictEqual(r.findings.length, 0);
  assert.strictEqual(r.coverage.capsWithoutPad, 1);
});

test('焊盘坐标缺失（NaN / null）→ 不算出 NaN 距离，静默漏判必须被计数拦住', () => {
  const { topology, pcb } = board(400);
  pcb.components[0].pads[0].x = null;
  const r = run(topology, pcb);
  // 坐标不可用时宁可零结论，也不能拿 NaN 参与比较（NaN 与任何数比较都是 false）
  assert.strictEqual(r.findings.length, 0);
  assert.strictEqual(r.coverage.pinsExamined, 1);
});

// ---------- 聚合 ----------
test('同一颗 IC 同一条轨的多个电源引脚只报一条，取最远的那个', () => {
  const topology = topologyOf(
    [schComp('U1'), schComp('C1')],
    [
      schPin('U1', '1', 'VDD', '3V3'),
      schPin('U1', '2', 'VDD', '3V3'),
      schPin('U1', '3', 'GND', 'GND'),
      schPin('C1', '1', '1', '3V3'),
      schPin('C1', '2', '2', 'GND'),
    ]
  );
  const pcb = pcbOf([
    pcbComp('U1', [
      pcbPad('1', '3V3', 0, 0), // 离电容近
      pcbPad('2', '3V3', 0, 800), // 离电容远
      pcbPad('3', 'GND', 0, 900),
    ]),
    pcbComp('C1', [pcbPad('1', '3V3', 100, 0), pcbPad('2', 'GND', 100, 100)]),
  ]);
  const r = run(topology, pcb);
  assert.strictEqual(r.findings.length, 1, '同组只报一条');
  const f = r.findings[0];
  assert.deepStrictEqual(f.pins, ['U1.1', 'U1.2'], '组内全部引脚都要列出');
  assert.ok(f.rationale.includes('U1.2'), '理由里必须点名最远的那只引脚');
  assert.strictEqual(f.components.includes('C1'), true);
});

test('多颗 IC 各自成组，互不合并', () => {
  const topology = topologyOf(
    [schComp('U1'), schComp('U2'), schComp('C1')],
    [
      schPin('U1', '1', 'VDD', '3V3'),
      schPin('U2', '1', 'VDD', '3V3'),
      schPin('C1', '1', '1', '3V3'),
      schPin('C1', '2', '2', 'GND'),
    ]
  );
  const pcb = pcbOf([
    pcbComp('U1', [pcbPad('1', '3V3', 0, 0)]),
    pcbComp('U2', [pcbPad('1', '3V3', 0, 900)]),
    pcbComp('C1', [pcbPad('1', '3V3', 2000, 0), pcbPad('2', 'GND', 2000, 100)]),
  ]);
  const r = run(topology, pcb);
  assert.strictEqual(r.findings.length, 2);
  assert.deepStrictEqual(
    r.findings.map((f) => f.components[0]).sort(),
    ['U1', 'U2']
  );
});

// ---------- 距离取最近的那颗电容 ----------
test('轨上有多颗电容时取最近的一颗，不是第一颗也不是最远', () => {
  const topology = topologyOf(
    [schComp('U1'), schComp('C1'), schComp('C2')],
    [
      schPin('U1', '1', 'VDD', '3V3'),
      schPin('C1', '1', '1', '3V3'),
      schPin('C1', '2', '2', 'GND'),
      schPin('C2', '1', '1', '3V3'),
      schPin('C2', '2', '2', 'GND'),
    ]
  );
  const pcb = pcbOf([
    pcbComp('U1', [pcbPad('1', '3V3', 0, 0)]),
    pcbComp('C1', [pcbPad('1', '3V3', 2000, 0), pcbPad('2', 'GND', 2000, 100)]), // 远
    pcbComp('C2', [pcbPad('1', '3V3', 60, 0), pcbPad('2', 'GND', 60, 100)]), // 近
  ]);
  const r = run(topology, pcb);
  assert.strictEqual(r.findings.length, 0, '最近的那颗在阈值内 → 已排除');
  assert.strictEqual(r.checks.length, 1);
  assert.ok(r.checks[0].reason.includes('C2'), '已排除理由里必须是最近的那颗');
});

// ---------- 跨面 ----------
test('电容与引脚不在同一面 → 理由里必须写明换层过孔', () => {
  const { topology, pcb } = board(400, { capPadExtra: { layer: 2, layerName: 'Bottom Layer' } });
  const r = run(topology, pcb);
  assert.strictEqual(r.findings.length, 1);
  assert.ok(r.findings[0].rationale.includes('换层过孔'));
});

// ---------- 已排除可自证 ----------
test('零结论必须能自证：确实量过，而不是规则没跑', () => {
  const { topology, pcb } = board(60);
  const r = run(topology, pcb);
  assert.strictEqual(r.findings.length, 0);
  assert.strictEqual(r.coverage.applicable, true);
  assert.strictEqual(r.coverage.pinsExamined, 1);
  assert.strictEqual(r.coverage.pairsWithinNear, 1);
  assert.strictEqual(r.checks.length, 1);
  assert.ok(r.coverage.worstDistanceMm > 0);
});

// ---------- 汇总 ----------
console.log('');
console.log(`断言 ${passed} 条通过，${failures.length} 条失败`);
if (failures.length) {
  for (const f of failures) console.log(`  - ${f.name}: ${f.message}`);
  process.exit(1);
}
console.log('去耦摆放距离自检全部通过');
