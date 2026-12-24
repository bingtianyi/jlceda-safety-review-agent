'use strict';

// 原理图 ↔ PCB 一致性对账自检。
//
// 用法：
//   node test/sch_pcb_sync.test.js
//
// 【这组测试要防的是什么】
// 这条规则最危险的不是漏报，而是**把两块不同的板对账出一堆假差异**。
// 2026-12-24 实测：多板工程里原理图导出若取错图页，会拿到另一块板的网表，
// 直接对账会产出上百条"不一致"。因此本文件里"不该报"的用例占比很高，
// 尤其是「两侧不是同一块板时，只报一条无法对账，绝不继续往下比」这条。

const assert = require('assert');

const { checkSchPcbSync, isAnon } = require('../src/engine/rules/sch_pcb_sync');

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

function schComp(designator) {
  return {
    uniqueId: `s_${designator}`,
    designator,
    deviceName: `SYN-${designator}`,
    manufacturer: 'SYNTHETIC',
    manufacturerPart: `SYN-${designator}`,
    supplierPart: null,
    datasheet: null,
    pinCount: 0,
    props: {},
  };
}

function schPin(designator, pinNumber, net) {
  return { designator, pinNumber, pinName: pinNumber, net: net || null, pinClass: null };
}

function pcbPad(padNumber, net, extra) {
  return {
    padNumber,
    primitiveId: `p_${padNumber}`,
    net: net || null,
    layer: 1,
    layerName: 'Top Layer',
    x: 0,
    y: 0,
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

function run(topology, pcb) {
  return checkSchPcbSync({ topology, pcb });
}

const cats = (r) => r.findings.map((f) => f.category);
const confirmed = (r) => r.findings.filter((f) => f.status === 'confirmed');

// ---------- 匿名网络识别 ----------
test('匿名网络识别：$1Nxxxx / $Nxxxx 判为匿名，普通名字不判', () => {
  assert.strictEqual(isAnon('$1N3152'), true);
  assert.strictEqual(isAnon('$N12'), true);
  assert.strictEqual(isAnon('3V3'), false);
  assert.strictEqual(isAnon('GND'), false);
  assert.strictEqual(isAnon(null), true);
});

// ---------- 基准：完全一致 ----------
test('两侧完全一致 → 零结论，且确实比对过引脚', () => {
  const r = run(
    topologyOf([schComp('U1')], [schPin('U1', '1', '3V3'), schPin('U1', '2', 'GND')]),
    pcbOf([pcbComp('U1', [pcbPad('1', '3V3'), pcbPad('2', 'GND')])])
  );
  assert.strictEqual(r.findings.length, 0);
  // 「零结论」必须能自证：确实比对过，而不是规则没跑
  assert.strictEqual(r.coverage.pinsCompared, 2);
  assert.strictEqual(r.coverage.sameBoard, true);
});

// ---------- 硬前置：不是同一块板 ----------
test('工程 UUID 不同 → 只报一条依据不足，绝不继续比对', () => {
  const r = run(
    topologyOf([schComp('U1'), schComp('U2')], [schPin('U1', '1', 'A'), schPin('U2', '1', 'B')], {
      uuid: 'other-proj',
    }),
    pcbOf([pcbComp('X9', [pcbPad('1', 'Z')])])
  );
  assert.strictEqual(r.findings.length, 1);
  assert.strictEqual(r.findings[0].status, 'insufficient_evidence');
  assert.strictEqual(r.coverage.sameBoard, false);
  // 关键：不能因为器件集合不同就接着报「器件不一致」
  assert.strictEqual(confirmed(r).length, 0);
  assert.strictEqual(r.coverage.pinsCompared, 0);
});

test('图页无交集 → 同样只报一条无法对账', () => {
  const r = run(
    topologyOf([schComp('U1')], [schPin('U1', '1', 'A')]),
    pcbOf([pcbComp('U1', [pcbPad('1', 'A')])], { schematicPageUuids: ['other-page'] })
  );
  assert.strictEqual(r.findings.length, 1);
  assert.strictEqual(r.findings[0].status, 'insufficient_evidence');
  assert.strictEqual(r.coverage.sameBoard, false);
});

test('PCB 未关联原理图时降级为只比工程 UUID，并标记降级', () => {
  const r = run(
    topologyOf([schComp('U1')], [schPin('U1', '1', 'A')]),
    pcbOf([pcbComp('U1', [pcbPad('1', 'A')])], { schematicPageUuids: [] })
  );
  assert.strictEqual(r.coverage.sameBoard, true);
  assert.strictEqual(r.coverage.boardCheckDegraded, true);
  assert.strictEqual(r.findings.length, 0);
});

// ---------- 适用性 ----------
test('没有 PCB 数据 → 不适用，不产出任何结论', () => {
  const r = run(topologyOf([schComp('U1')], [schPin('U1', '1', 'A')]), null);
  assert.strictEqual(r.findings.length, 0);
  assert.strictEqual(r.coverage.applicable, false);
  assert.ok(r.coverage.skipReason);
});

// ---------- 网络不一致 ----------
test('同一引脚连到不同实名网络 → confirmed，点名引脚与两侧网络', () => {
  const r = run(
    topologyOf([schComp('U1')], [schPin('U1', '1', '3V3')]),
    pcbOf([pcbComp('U1', [pcbPad('1', '5V')])])
  );
  assert.strictEqual(r.findings.length, 1);
  const f = r.findings[0];
  assert.strictEqual(f.status, 'confirmed');
  assert.strictEqual(f.category, 'sch_pcb_mismatch');
  assert.deepStrictEqual(f.pins, ['U1.1']);
  assert.ok(f.nets.includes('3V3') && f.nets.includes('5V'));
  assert.ok(f.rationale.includes('U1.1'));
});

test('一侧是匿名网络 → 降级依据不足，不判 confirmed', () => {
  // 匿名网络编号在两次导出间会变，不能凭名字判不一致
  const r = run(
    topologyOf([schComp('U1')], [schPin('U1', '1', '$1N100')]),
    pcbOf([pcbComp('U1', [pcbPad('1', '$1N999')])])
  );
  assert.strictEqual(r.findings.length, 1);
  assert.strictEqual(r.findings[0].status, 'insufficient_evidence');
  assert.strictEqual(r.coverage.anonNetSkipped, 1);
  assert.strictEqual(r.coverage.netMismatch, 0);
});

test('一侧有网络一侧悬空 → 涉及匿名侧时降级', () => {
  const r = run(
    topologyOf([schComp('U1')], [schPin('U1', '1', null)]),
    pcbOf([pcbComp('U1', [pcbPad('1', '3V3')])])
  );
  // 悬空侧按匿名处理（isAnon(null) === true），不得判 confirmed
  assert.strictEqual(confirmed(r).length, 0);
});

// ---------- 器件集合 ----------
test('器件只在原理图 → confirmed', () => {
  const r = run(
    topologyOf([schComp('U1'), schComp('U2')], [schPin('U1', '1', 'A'), schPin('U2', '1', 'B')]),
    pcbOf([pcbComp('U1', [pcbPad('1', 'A')])])
  );
  const f = r.findings.find((x) => x.components.includes('U2'));
  assert.ok(f, '应报出只在原理图的 U2');
  assert.strictEqual(f.status, 'confirmed');
  assert.strictEqual(r.coverage.componentsOnlyInSchematic, 1);
});

test('器件只在 PCB 且带网络 → confirmed', () => {
  const r = run(
    topologyOf([schComp('U1')], [schPin('U1', '1', 'A')]),
    pcbOf([pcbComp('U1', [pcbPad('1', 'A')]), pcbComp('H1', [pcbPad('1', 'GND')])])
  );
  const f = r.findings.find((x) => x.components.includes('H1'));
  assert.ok(f);
  assert.strictEqual(f.status, 'confirmed');
});

test('器件只在 PCB 且焊盘无网络 → 不报，记入已排除', () => {
  // 安装孔、固定件属于正常情况，报了就是误报
  const r = run(
    topologyOf([schComp('U1')], [schPin('U1', '1', 'A')]),
    pcbOf([pcbComp('U1', [pcbPad('1', 'A')]), pcbComp('MH1', [pcbPad('1', null)])])
  );
  assert.strictEqual(r.findings.length, 0);
  assert.ok(r.checks.some((c) => c.component === 'MH1'));
});

// ---------- 焊盘 ↔ 引脚映射 ----------
test('焊盘在原理图无同号引脚但带网络 → confirmed（原理图上不可见的连接）', () => {
  const r = run(
    topologyOf([schComp('U1')], [schPin('U1', '1', '3V3')]),
    pcbOf([pcbComp('U1', [pcbPad('1', '3V3'), pcbPad('TP1', 'GND')])])
  );
  const f = r.findings.find((x) => x.pins.includes('U1.TP1'));
  assert.ok(f, '带网络的孤儿焊盘必须报');
  assert.strictEqual(f.status, 'confirmed');
  assert.ok(f.rationale.includes('U1.TP1'));
});

test('焊盘在原理图无同号引脚且不带网络 → 不报，记入已排除', () => {
  // 模块封装的固定脚 / 空测试点属于正常
  const r = run(
    topologyOf([schComp('U1')], [schPin('U1', '1', '3V3')]),
    pcbOf([pcbComp('U1', [pcbPad('1', '3V3'), pcbPad('41', null)])])
  );
  assert.strictEqual(r.findings.length, 0);
  assert.ok(r.checks.some((c) => c.component === 'U1'));
  assert.strictEqual(r.coverage.padsWithoutPin, 1);
});

test('原理图引脚在 PCB 无同号焊盘 → confirmed', () => {
  const r = run(
    topologyOf([schComp('U1')], [schPin('U1', '1', '3V3'), schPin('U1', '2', 'GND')]),
    pcbOf([pcbComp('U1', [pcbPad('1', '3V3')])])
  );
  const f = r.findings.find((x) => x.pins.includes('U1.2'));
  assert.ok(f, 'PCB 缺焊盘必须报');
  assert.strictEqual(f.status, 'confirmed');
  assert.strictEqual(r.coverage.pinsWithoutPad, 1);
});

// ---------- 只在 PCB 的器件不参与引脚级比对 ----------
test('只在 PCB 的器件不参与引脚比对，避免重复报错', () => {
  const r = run(
    topologyOf([schComp('U1')], [schPin('U1', '1', 'A')]),
    pcbOf([pcbComp('U1', [pcbPad('1', 'A')]), pcbComp('X1', [pcbPad('1', 'A')])])
  );
  // X1 已在器件集合里报过，不应再报「引脚无焊盘」之类
  assert.ok(r.findings.every((f) => !f.pins.some((p) => p.startsWith('X1.'))));
});

// ---------- 证据等级 ----------
test('所有结论的证据都来自工程文件，不得出现手册类证据', () => {
  const r = run(
    topologyOf([schComp('U1')], [schPin('U1', '1', '3V3')]),
    pcbOf([pcbComp('U1', [pcbPad('1', '5V')])])
  );
  for (const f of r.findings) {
    for (const e of (f.evidence && f.evidence.chain) || []) {
      assert.notStrictEqual(e.kind, 'datasheet');
      assert.strictEqual(e.level, 'verified');
    }
  }
});

// ---------- 汇总 ----------
console.log('');
console.log(`断言 ${passed} 条通过，${failures.length} 条失败`);
if (failures.length) {
  for (const f of failures) console.log(`  - ${f.name}: ${f.message}`);
  process.exit(1);
}
console.log('原理图 ↔ PCB 对账自检全部通过');
