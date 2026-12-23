'use strict';

// 增量审查与异常路径自检。
//
// 用法：
//   node test/incremental.test.js
//
// 【这组测试真正要防的是什么】
// 增量审查最危险的失败模式不是"多报"，而是"影响面算错 → 把该报的当成没受影响 → 漏报"。
// 安全审查里漏报比冗余严重得多，所以本文件的重点全在负向验证：
//
//   - 手册缺失必须报依据不足，不得静默放过（异常路径）
//   - 补上手册后结论必须翻转（证明不是硬编码）
//   - 人为缩小影响面，必须被基线一致性检查抓到并升级（防漏报）
//   - 电源轨电压变化这类间接影响必须进影响面（最容易漏的一种）
//
// 正向用例只用来确认"改一处、只看一处"确实成立。

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { review, runRules } = require('../src/engine/review');
const { diffTopology, partition, netSignature } = require('../src/engine/incremental');

const REPO = path.resolve(__dirname, '..');
const CASE2 = path.join(REPO, 'cases', 'case2-synthetic-cross-domain');
const CASE3 = path.join(REPO, 'cases', 'case3-incremental-missing-datasheet');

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

// ---------- 临时案例工具 ----------
const tmpDirs = [];

function makeCase(topology, datasheets) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jlceda-inc-'));
  tmpDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'topology.json'), JSON.stringify(topology, null, 2), 'utf8');
  if (datasheets) {
    fs.writeFileSync(path.join(dir, 'datasheets.json'), JSON.stringify(datasheets, null, 2), 'utf8');
  }
  return dir;
}

function clone(o) {
  return JSON.parse(JSON.stringify(o));
}

const TOPO3 = JSON.parse(fs.readFileSync(path.join(CASE3, 'topology.json'), 'utf8'));
const DS3 = JSON.parse(fs.readFileSync(path.join(CASE3, 'datasheets.json'), 'utf8'));

// 最小拓扑工厂：U1(3V3) 驱动 U2(1V8)，一条信号网络 SIG
function miniTopo(overrides) {
  const o = overrides || {};
  const railName = o.rail2 || '1V8';
  const sigPinName = o.u2SigPinName || 'IN';
  return {
    schema: 'jlceda-topology/1',
    project: { uuid: 'mini', friendlyName: 'mini', pageUuids: [] },
    components: [
      { designator: 'U1', deviceName: 'SYN-MCU-3V3', props: {} },
      { designator: 'U2', deviceName: 'SYN-SENSOR', props: {} },
    ],
    nets: [
      { name: '3V3', pinCount: 1, pins: [{ designator: 'U1', pinNumber: '1', pinName: 'VDD' }] },
      { name: 'GND', pinCount: 2, pins: [
        { designator: 'U1', pinNumber: '2', pinName: 'GND' },
        { designator: 'U2', pinNumber: '2', pinName: 'GND' },
      ] },
      { name: railName, pinCount: 1, pins: [{ designator: 'U2', pinNumber: '1', pinName: 'VDD' }] },
      { name: 'SIG', pinCount: 2, pins: [
        { designator: 'U1', pinNumber: '3', pinName: 'OUT' },
        { designator: 'U2', pinNumber: '3', pinName: sigPinName },
      ] },
    ],
    pins: [
      { designator: 'U1', pinNumber: '1', pinName: 'VDD', net: '3V3' },
      { designator: 'U1', pinNumber: '2', pinName: 'GND', net: 'GND' },
      { designator: 'U1', pinNumber: '3', pinName: 'OUT', net: 'SIG' },
      { designator: 'U2', pinNumber: '1', pinName: 'VDD', net: railName },
      { designator: 'U2', pinNumber: '2', pinName: 'GND', net: 'GND' },
      { designator: 'U2', pinNumber: '3', pinName: sigPinName, net: 'SIG' },
    ],
  };
}

const MINI_DS = {
  schema: 'jlceda-datasheets/1',
  components: {
    U2: {
      parameters: {
        input_voltage_abs_max: {
          parameterClass: 'abs_max',
          parameter: 'Input Voltage (Absolute Maximum)',
          value: 1.98,
          max: 1.98,
          unit: 'V',
          pin: '3',
          table: 'Absolute Maximum Ratings',
          page: 4,
          source: 'SYN-SENSOR 手册 第 4 页 Absolute Maximum Ratings',
        },
      },
    },
  },
};

// ---------- 正向：只报告受影响部分 ----------
console.log('增量范围（正向）');

test('case3 相对 case2 的差异被正确识别', () => {
  const base = JSON.parse(fs.readFileSync(path.join(CASE2, 'topology.json'), 'utf8'));
  const d = diffTopology(base, TOPO3);
  assert.deepStrictEqual(d.addedComponents, ['U4']);
  assert.deepStrictEqual(d.affectedComponents, ['U4']);
  assert.deepStrictEqual(d.affectedNets, ['1V8', 'GND', 'SIG_TO_1V8']);
  assert.ok(!d.affectedNets.includes('SIG_TO_3V3'), '未改动的网络不应进影响面');
  assert.ok(!d.affectedNets.includes('3V3'), '未改动的电源轨不应进影响面');
});

test('增量报告只含受影响网络的结论', () => {
  const r = review(CASE3, { baseline: CASE2 });
  assert.strictEqual(r.scope.mode, 'incremental');
  assert.strictEqual(r.scope.baseline, 'case2-synthetic-cross-domain');
  assert.strictEqual(r.findings.length, 2);
  for (const f of r.findings) {
    assert.ok(
      f.nets.some((n) => r.scope.diff.affectedNets.includes(n)),
      `结论 ${f.id} 落在未受影响网络 ${f.nets.join('/')} 上`
    );
  }
});

test('未受影响网络的检查项不进报告（SIG_TO_3V3 的 cleared 必须被继承）', () => {
  const r = review(CASE3, { baseline: CASE2 });
  assert.ok(!r.checks.some((c) => c.net === 'SIG_TO_3V3'), '未受影响网络的检查项不该出现');
  // 继承的检查项现在有两条：跨电压域在 SIG_TO_3V3 上的 cleared，
  // 以及去耦规则在未改动的 3V3 轨上的 cleared。
  // 这条断言原本写死 1 —— 那是在只有一条规则、且 case2 还没有去耦电容的时候。
  // 改成按内容核对而不是按条数，避免下次加规则又假失败。
  assert.strictEqual(r.scope.counts.inheritedChecks, 2);
  assert.ok(r.inherited.nets.includes('SIG_TO_3V3'));
  assert.ok(r.inherited.nets.includes('3V3'), '未改动的 3V3 轨上的去耦检查项也该被继承');
  // 受影响的 1V8 轨必须进本轮报告，而不是被继承
  assert.ok(r.checks.some((c) => c.net === '1V8'), '1V8 轨本轮有改动，它的检查项必须进报告');
});

test('增量结论数与全量一致 —— 增量不制造也不丢失结论', () => {
  const inc = review(CASE3, { baseline: CASE2 });
  const full = review(CASE3);
  assert.strictEqual(inc.findings.length, full.findings.length);
  assert.strictEqual(inc.scope.counts.fullRunFindings, full.findings.length);
  const sig = (f) => [f.category, f.status, (f.components || []).join('/'), (f.nets || []).join('/')].join('|');
  assert.deepStrictEqual(inc.findings.map(sig).sort(), full.findings.map(sig).sort());
});

test('影响面判定正确时不产生升级', () => {
  const r = review(CASE3, { baseline: CASE2 });
  assert.strictEqual(r.scope.counts.escalatedFindings, 0);
  assert.deepStrictEqual(r.scope.warnings, []);
});

// ---------- 异常路径：手册缺失 ----------
console.log('');
console.log('手册缺失（异常路径）');

test('手册缺失的 U4 必须报依据不足，并点名缺的是什么', () => {
  const r = review(CASE3, { baseline: CASE2 });
  const f = r.findings.find((x) => x.status !== 'confirmed');
  assert.ok(f, '手册缺失却没有任何依据不足结论 —— 这是漏报');
  assert.deepStrictEqual(f.components, ['U1', 'U4']);
  assert.ok(
    (f.missing || []).join(' ').includes('U4.3'),
    `缺失项未点名到引脚：${JSON.stringify(f.missing)}`
  );
  assert.ok(/绝对最大输入电压/.test(f.missing.join(' ')));
});

test('不得用网络名、常见值或推荐工作条件顶替缺失的 abs_max', () => {
  const r = review(CASE3, { baseline: CASE2 });
  const f = r.findings.find((x) => x.status !== 'confirmed');
  assert.ok(!/超出|存在器件损坏风险/.test(f.rationale), '缺依据却给出了越限结论');
  const chain = (f.evidence && f.evidence.chain) || [];
  assert.ok(
    !chain.some((e) => e.value === 1.98),
    '把别的器件的参数套到了 U4 上'
  );
  // 证据链里关于 U4 的那条必须是 unknown，不能凭空给出一个数值
  const u4Ev = chain.filter((e) => String(e.source || '').includes('U4'));
  for (const e of u4Ev) {
    assert.strictEqual(e.level, 'unknown', 'U4 的参数不该有任何非 unknown 证据');
    assert.strictEqual(e.value, null);
  }
});

test('补上 U4 手册后结论必须翻转为 confirmed（证明不是硬编码）', () => {
  const ds = clone(DS3);
  ds.components.U4 = {
    parameters: {
      input_voltage_abs_max: {
        parameterClass: 'abs_max',
        parameter: 'Input Voltage (Absolute Maximum)',
        value: 1.98,
        max: 1.98,
        unit: 'V',
        pin: '3',
        table: 'Absolute Maximum Ratings',
        page: 2,
        source: 'SYN-SENSOR-1V8-NODOC 手册 第 2 页 Absolute Maximum Ratings',
      },
    },
  };
  const dir = makeCase(TOPO3, ds);
  const r = review(dir);
  assert.strictEqual(r.counts.insufficient, 0, '手册补齐后不该还有依据不足');
  assert.strictEqual(r.counts.confirmed, 2);
});

test('U4 改挂 3V3（同域）后不再产生该条目 —— 适用性判断没被绕过', () => {
  const topo = clone(TOPO3);
  for (const p of topo.pins) {
    if (p.designator === 'U4' && p.pinNumber === '1') p.net = '3V3';
  }
  const net1v8 = topo.nets.find((n) => n.name === '1V8');
  net1v8.pins = net1v8.pins.filter((p) => p.designator !== 'U4');
  net1v8.pinCount = net1v8.pins.length;
  const net3v3 = topo.nets.find((n) => n.name === '3V3');
  net3v3.pins.push({ designator: 'U4', pinNumber: '1', pinName: 'VDD' });
  net3v3.pinCount = net3v3.pins.length;

  const dir = makeCase(topo, DS3);
  const r = review(dir);
  assert.ok(!r.findings.some((f) => (f.components || []).includes('U4')), '同域连接不该产生结论');
});

// ---------- 防漏报：影响面判错必须被抓住 ----------
console.log('');
console.log('防漏报（负向）');

test('人为清空影响面 → 基线没有的新结论必须被升级并告警', () => {
  // 这是本组测试里最关键的一条：
  // 如果影响面漏掉了 U4 与 SIG_TO_1V8，case3 的两条结论都会落进"未受影响"范围，
  // 其中新增的 U1→U4 会被静默丢掉 —— 看起来报告干净了，实际是漏报。
  const base = runRules(CASE2);
  const next = runRules(CASE3);
  const d = diffTopology(base._topology, next._topology);
  d.affectedNets = [];
  d.affectedComponents = [];

  const part = partition(base, next, d);
  assert.strictEqual(part.affected.length, 0, '前提不成立：结论应全部落入未受影响范围');
  assert.strictEqual(part.unaffected.length, 2);

  assert.strictEqual(part.escalated.length, 1, '新增结论未被升级 —— 漏报发生了');
  assert.deepStrictEqual(part.escalated[0].components, ['U1', 'U4']);
  assert.strictEqual(part.escalated[0].scope, 'escalated');
  assert.match(part.escalated[0].escalatedReason, /影响面/);
  assert.ok(part.warnings.length > 0, '升级必须伴随告警');
});

test('与基线完全一致的结论不得被误升级 —— 继承是安全的', () => {
  // U1→U2 那条在 case2 里就存在、且一字未改。
  // 影响面被清空时它虽然落进"未受影响"范围，但基线一致性检查应当认出它没变，
  // 从而放心继承 —— 否则每次改动都会把没变的结论重新报一遍，增量就失去意义。
  const base = runRules(CASE2);
  const next = runRules(CASE3);
  const d = diffTopology(base._topology, next._topology);
  d.affectedNets = [];
  d.affectedComponents = [];

  const part = partition(base, next, d);
  assert.ok(
    !part.escalated.some((f) => (f.components || []).includes('U2')),
    '未变化的结论被误升级'
  );
  assert.ok(part.unaffected.some((f) => (f.components || []).includes('U2')));
});

test('未受影响范围内结论消失也要告警（可能是修了，也可能是漏了）', () => {
  const base = runRules(CASE2);
  const next = runRules(CASE3);
  const d = diffTopology(base._topology, next._topology);
  // 伪造一条基线独有的结论，落在未受影响网络上
  const fake = {
    category: 'cross_domain_direct_connect',
    status: 'confirmed',
    components: ['U1', 'U3'],
    pins: ['U1.4', 'U3.3'],
    nets: ['SIG_TO_3V3'],
    rationale: '人为构造的基线结论',
  };
  const part = partition({ findings: [...base.findings, fake], checks: base.checks }, next, d);
  assert.ok(
    part.warnings.some((w) => /消失/.test(w)),
    '基线结论消失却没有告警'
  );
});

// ---------- 间接影响：电源轨与引脚改名 ----------
console.log('');
console.log('间接影响面');

test('电源轨电压变化 → 该轨供电器件参与的网络全部受影响', () => {
  // SIG 网络一个引脚都没动，但 U2 的供电轨从 1V8 变成 1V2，
  // 跨域判定的结论可能翻转 —— 必须算进影响面。
  const base = makeCase(miniTopo(), MINI_DS);
  const next = makeCase(miniTopo({ rail2: '1V2' }), MINI_DS);
  const b = runRules(base);
  const n = runRules(next);
  const d = diffTopology(b._topology, n._topology, { baseRails: b._rails, nextRails: n._rails });

  assert.ok(d.railChanges.length > 0, '电源轨变化未被识别');
  assert.ok(d.affectedNets.includes('SIG'), '信号网络未进影响面 —— 间接影响漏了');
});

test('引脚改名属于受影响变化（会改变方向判定）', () => {
  const base = makeCase(miniTopo(), MINI_DS);
  const next = makeCase(miniTopo({ u2SigPinName: 'PA0' }), MINI_DS);
  const b = runRules(base);
  const n = runRules(next);
  const d = diffTopology(b._topology, n._topology, { baseRails: b._rails, nextRails: n._rails });
  assert.ok(d.affectedNets.includes('SIG'), '引脚改名未被识别为变化');
  assert.strictEqual(
    netSignature(b._topology.nets.find((x) => x.name === 'SIG')) ===
      netSignature(n._topology.nets.find((x) => x.name === 'SIG')),
    false
  );
});

test('引脚改名导致方向判不出时，增量必须报出来而不是继承旧结论', () => {
  // IN → PA0：U2.3 从"输入"变成"方向未知"，基线上是 confirmed，
  // 改动后必须变成依据不足或消失，绝不能继续继承原来的 confirmed。
  const base = makeCase(miniTopo(), MINI_DS);
  const next = makeCase(miniTopo({ u2SigPinName: 'PA0' }), MINI_DS);
  const inc = review(next, { baseline: base });
  const full = review(next);
  const sig = (f) => [f.category, f.status, (f.components || []).join('/')].join('|');

  // 【为什么只比跨电压域这一类】
  // 这条断言原本写的是「增量结论 == 全量结论」，那在只有一条规则时恰好成立，
  // 因为所有结论都落在受影响范围内。加了去耦规则之后，miniTopo 的 3V3/1V8 轨上
  // 会各多一条去耦缺失结论 —— 它们**未受影响且与基线一字不差**，按设计就该被继承、
  // 不进本轮报告。拿它们去比"增量与全量是否一致"，比的是错的东西。
  // 真正要守的是：方向判不出之后，不得还有 confirmed 的跨域结论。
  const onlyCross = (list) =>
    list.filter((f) => f.category === 'cross_domain_direct_connect').map(sig).sort();
  assert.deepStrictEqual(onlyCross(inc.findings), onlyCross(full.findings));
  assert.ok(
    !inc.findings.some(
      (f) => f.category === 'cross_domain_direct_connect' && f.status === 'confirmed'
    ),
    '方向已判不出，却仍继承着 confirmed 结论'
  );

  // 反过来确认继承是安全的：未受影响的去耦结论确实被继承了，没被升级成 escalated
  assert.strictEqual(inc.scope.counts.escalatedFindings, 0);
  assert.ok(
    inc.scope.counts.inheritedFindings >= 1,
    '与基线一致的未受影响结论应被继承，而不是被升级'
  );
});

test('手册参数变化也进影响面（重新抽了一版手册）', () => {
  const base = makeCase(miniTopo(), MINI_DS);
  const ds2 = clone(MINI_DS);
  ds2.components.U2.parameters.input_voltage_abs_max.max = 3.6;
  ds2.components.U2.parameters.input_voltage_abs_max.value = 3.6;
  const next = makeCase(miniTopo(), ds2);
  const b = runRules(base);
  const n = runRules(next);
  const d = diffTopology(b._topology, n._topology, {
    baseRails: b._rails,
    nextRails: n._rails,
    baseDatasheets: MINI_DS.components,
    nextDatasheets: ds2.components,
  });
  assert.deepStrictEqual(d.datasheetChanged, ['U2']);
  assert.ok(d.affectedNets.includes('SIG'));
  assert.ok(d.affectedComponents.includes('U2'));
});

test('完全相同的两份拓扑 → 影响面为空', () => {
  const d = diffTopology(TOPO3, clone(TOPO3));
  assert.deepStrictEqual(d.affectedNets, []);
  assert.deepStrictEqual(d.affectedComponents, []);
  assert.deepStrictEqual(d.railChanges, []);
});

// ---------- 清理 ----------
for (const d of tmpDirs) {
  try {
    fs.rmSync(d, { recursive: true, force: true });
  } catch (_) {
    /* 临时目录清理失败不影响结论 */
  }
}

console.log('');
console.log(`通过 ${passed} / ${passed + failures.length}`);
if (failures.length) {
  console.log('');
  console.log('失败项:');
  for (const f of failures) console.log(`  - ${f.name}: ${f.message}`);
  process.exit(1);
}
console.log('增量审查与异常路径自检全部通过');
