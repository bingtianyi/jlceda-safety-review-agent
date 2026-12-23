#!/usr/bin/env node
'use strict';

// 引擎负向测试：证明评测器真的在判定，而不是"引擎输出什么都说对"。
//
// 【为什么必须有这个测试】
// case2 的 ground truth 与引擎规则由同一人构造，召回率 100% 存在"自己考自己"的风险。
// 如果引擎逻辑坏掉而评测分数不变，那 100% 就没有意义。
// 因此本测试故意破坏规则的关键环节，验证评测分数会随之下降。
//
// 每一条都是"破坏 → 期望分数下降"的断言，任何一条不成立都说明评测链路不可信。

const fs = require('fs');
const path = require('path');
const os = require('os');

const { review } = require('../src/engine/review');
const { evaluate } = require('./matcher');

const CASE = path.join(__dirname, '../cases/case2-synthetic-cross-domain');
const gt = JSON.parse(fs.readFileSync(path.join(CASE, 'ground_truth.json'), 'utf8'));

const CASE4 = path.join(__dirname, '../cases/case4-synthetic-termination-decoupling');
const gt4 = JSON.parse(fs.readFileSync(path.join(CASE4, 'ground_truth.json'), 'utf8'));

let pass = 0;
let fail = 0;

function check(name, cond, detail) {
  if (cond) {
    console.log(`  ok  ${name}`);
    pass++;
  } else {
    console.log(`  FAIL ${name}`);
    if (detail) console.log(`       ${detail}`);
    fail++;
  }
}

function metricsOf(result, gtObj) {
  const e = evaluate(gtObj || gt, result);
  return { ...e.counts, ...e.metrics };
}

// 在临时目录里放一份改坏的 case，跑引擎看分数
function runWith(mutate, caseDir) {
  const src = caseDir || CASE;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'negtest-'));
  for (const f of ['topology.json', 'datasheets.json']) {
    const p = path.join(src, f);
    if (fs.existsSync(p)) fs.copyFileSync(p, path.join(dir, f));
  }
  if (mutate) mutate(dir);
  const r = review(dir);
  fs.rmSync(dir, { recursive: true, force: true });
  return r;
}

// ---------- 改拓扑的小工具 ----------
function readTopo(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'topology.json'), 'utf8'));
}

function writeTopo(dir, t) {
  fs.writeFileSync(path.join(dir, 'topology.json'), JSON.stringify(t, null, 2), 'utf8');
}

// 拓扑里 nets 是从 pins 聚合出来的快照，改了 pins 必须重建，否则规则读到的是旧连接。
function rebuildNets(t) {
  const map = new Map();
  for (const pin of t.pins) {
    if (!pin.net) continue;
    if (!map.has(pin.net)) map.set(pin.net, []);
    map.get(pin.net).push({ designator: pin.designator, pinNumber: pin.pinNumber, pinName: pin.pinName });
  }
  t.nets = [...map.entries()].map(([name, ps]) => ({ name, pinCount: ps.length, pins: ps }));
}

function addPart(t, designator, nets, desc) {
  t.components.push({
    uniqueId: `neg_${designator}`,
    designator,
    deviceName: `SYN-${designator}`,
    manufacturer: 'SYNTHETIC',
    manufacturerPart: `SYN-${designator}`,
    supplierPart: null,
    datasheet: null,
    pinCount: nets.length,
    props: { Designator: designator, Description: desc },
  });
  nets.forEach((n, i) => {
    t.pins.push({
      designator,
      pinNumber: String(i + 1),
      pinName: String(i + 1),
      net: n,
      pinClass: null,
    });
  });
}

console.log('引擎负向测试：破坏规则后评测分数必须下降\n');

// ---------- 基线 ----------
console.log('[基线] 未破坏');
const base = metricsOf(runWith(null));
check('基线命中 GT 隐患', base.tp === 1, `tp=${base.tp}`);
check('基线无误报', base.fp === 0, `fp=${base.fp}`);
check('基线召回率 100%', base.recall === 1, `recall=${base.recall}`);
check('基线依据可核验率 100%', base.evidenceRate === 1, `evidenceRate=${base.evidenceRate}`);

// ---------- 破坏 1：删掉手册参数 ----------
console.log('\n[破坏 1] 删除手册参数（模拟手册缺失）');
const noDs = metricsOf(
  runWith((dir) => {
    fs.rmSync(path.join(dir, 'datasheets.json'), { force: true });
  })
);
check(
  '手册缺失时不得输出 confirmed',
  noDs.confirmed === 0,
  `confirmed=${noDs.confirmed}，应降为 0`
);
check(
  '手册缺失时召回率下降',
  noDs.recall === null || noDs.recall < 1,
  `recall=${noDs.recall}`
);
check(
  '手册缺失时应报依据不足而非静默通过',
  noDs.insufficient >= 1,
  `insufficient=${noDs.insufficient}，应有至少 1 条`
);

// ---------- 破坏 2：把接收引脚上限改大 ----------
console.log('\n[破坏 2] 把 U2 输入上限改成 5.5V（模拟阈值失效）');
const looseLimit = metricsOf(
  runWith((dir) => {
    const p = path.join(dir, 'datasheets.json');
    const d = JSON.parse(fs.readFileSync(p, 'utf8'));
    d.components.U2.parameters.input_voltage_abs_max.value = 5.5;
    d.components.U2.parameters.input_voltage_abs_max.max = 5.5;
    fs.writeFileSync(p, JSON.stringify(d, null, 2), 'utf8');
  })
);
check(
  '上限放宽后不应再报隐患',
  looseLimit.tp === 0,
  `tp=${looseLimit.tp}，应降为 0`
);
check(
  '上限放宽后召回率下降',
  looseLimit.recall === null || looseLimit.recall < 1,
  `recall=${looseLimit.recall}`
);

// ---------- 破坏 3：把驱动轨改名，去掉电压数值 ----------
console.log('\n[破坏 3] 把 3V3 轨改名为 VCC（模拟电压信息丢失）');
const noVolt = metricsOf(
  runWith((dir) => {
    const p = path.join(dir, 'topology.json');
    const t = JSON.parse(fs.readFileSync(p, 'utf8'));
    for (const n of t.nets) if (n.name === '3V3') n.name = 'VCC';
    for (const pin of t.pins) if (pin.net === '3V3') pin.net = 'VCC';
    fs.writeFileSync(p, JSON.stringify(t, null, 2), 'utf8');
  })
);
check(
  '电压未知时不得输出 confirmed',
  noVolt.confirmed === 0,
  `confirmed=${noVolt.confirmed}，应降为 0`
);
check(
  '电压未知时召回率下降',
  noVolt.recall === null || noVolt.recall < 1,
  `recall=${noVolt.recall}`
);

// ---------- 破坏 4：抹掉引脚名 ----------
console.log('\n[破坏 4] 把引脚名清空（模拟方向无法识别）');
const noPinName = metricsOf(
  runWith((dir) => {
    const p = path.join(dir, 'topology.json');
    const t = JSON.parse(fs.readFileSync(p, 'utf8'));
    for (const pin of t.pins) pin.pinName = '';
    for (const n of t.nets) for (const q of n.pins) q.pinName = '';
    fs.writeFileSync(p, JSON.stringify(t, null, 2), 'utf8');
  })
);
check(
  '方向未知时不得输出 confirmed',
  noPinName.confirmed === 0,
  `confirmed=${noPinName.confirmed}，应降为 0`
);
check(
  '方向未知时召回率下降',
  noPinName.recall === null || noPinName.recall < 1,
  `recall=${noPinName.recall}`
);

// ---------- 破坏 5：把两域改成同域 ----------
console.log('\n[破坏 5] 让 U2 也接 3V3（模拟拓扑上不构成跨域）');
const sameDomain = metricsOf(
  runWith((dir) => {
    const p = path.join(dir, 'topology.json');
    const t = JSON.parse(fs.readFileSync(p, 'utf8'));
    for (const pin of t.pins) {
      if (pin.designator === 'U2' && pin.net === '1V8') pin.net = '3V3';
    }
    for (const n of t.nets) {
      if (n.name === '1V8') {
        n.name = '3V3';
        for (const q of n.pins) if (q.designator === 'U2') q.pinName = q.pinName;
      }
    }
    // 重新聚合网络
    const map = new Map();
    for (const pin of t.pins) {
      if (!pin.net) continue;
      if (!map.has(pin.net)) map.set(pin.net, []);
      map.get(pin.net).push({ designator: pin.designator, pinNumber: pin.pinNumber, pinName: pin.pinName });
    }
    t.nets = [...map.entries()].map(([name, ps]) => ({ name, pinCount: ps.length, pins: ps }));
    fs.writeFileSync(p, JSON.stringify(t, null, 2), 'utf8');
  })
);
check(
  '同域连接不应报跨域隐患',
  sameDomain.tp === 0,
  `tp=${sameDomain.tp}，应降为 0`
);
check(
  '同域连接召回率下降',
  sameDomain.recall === null || sameDomain.recall < 1,
  `recall=${sameDomain.recall}`
);

// ============ 第二部分：两条纯拓扑规则（case4） ============
//
// 【为什么必须单独考】
// 上面第一部分用的是 case2，它只含跨电压域隐患，所以"破坏手册/电压/引脚名 →
// confirmed 归零"这几条断言在它身上成立。但那是因为 case2 恰好没有纯拓扑隐患，
// **不是因为所有规则都依赖手册** —— 去耦不足与缺端接是故意不读手册的。
// 用同一套破坏去考它们，一条都不会降分。因此这里换 case4，按它们自己的失效方式破坏。

console.log('\n\n======== 第二部分：去耦不足与缺端接（case4） ========');

console.log('[基线] 未破坏');
const base4 = metricsOf(runWith(null, CASE4), gt4);
check('case4 基线命中 2 条 GT 隐患', base4.tp === 2, `tp=${base4.tp}`);
check('case4 基线无误报', base4.fp === 0, `fp=${base4.fp}`);
check('case4 基线召回率 100%', base4.recall === 1, `recall=${base4.recall}`);
check(
  'case4 基线有 1 条依据不足（CAN 链路出板，不得误报 confirmed）',
  base4.insufficient === 1,
  `insufficient=${base4.insufficient}`
);

// ---------- 破坏 6：给 3V3 轨补一颗对地电容 ----------
console.log('\n[破坏 6] 给 3V3 轨补一颗对地电容');
const withCap = metricsOf(
  runWith((dir) => {
    const t = readTopo(dir);
    addPart(t, 'C9', ['3V3', 'GND'], '负向测试：临时给 3V3 轨补一颗对地电容');
    rebuildNets(t);
    writeTopo(dir, t);
  }, CASE4),
  gt4
);
check('补电容后 3V3 不再报去耦缺失', withCap.tp === 1, `tp=${withCap.tp}，应降为 1`);
check('补电容后召回率下降', withCap.recall === 0.5, `recall=${withCap.recall}`);

// ---------- 破坏 7：给 LVDS 对补一颗跨接电阻 ----------
console.log('\n[破坏 7] 给 LVDS 对补一颗跨接电阻');
const withTerm = metricsOf(
  runWith((dir) => {
    const t = readTopo(dir);
    addPart(t, 'R9', ['LVDS_0P', 'LVDS_0N'], '负向测试：临时给 LVDS 对补一颗跨接电阻');
    rebuildNets(t);
    writeTopo(dir, t);
  }, CASE4),
  gt4
);
check('补端接后 LVDS 不再报缺端接', withTerm.tp === 1, `tp=${withTerm.tp}，应降为 1`);
check('补端接后召回率下降', withTerm.recall === 0.5, `recall=${withTerm.recall}`);

// ---------- 破坏 8：把网络名改成不命中总线白名单 ----------
console.log('\n[破坏 8] 把 LVDS_0P/N 改名为 SIG_A/B（模拟白名单失效）');
const renamed = metricsOf(
  runWith((dir) => {
    const t = readTopo(dir);
    for (const p of t.pins) {
      if (p.net === 'LVDS_0P') p.net = 'SIG_A';
      if (p.net === 'LVDS_0N') p.net = 'SIG_B';
    }
    rebuildNets(t);
    writeTopo(dir, t);
  }, CASE4),
  gt4
);
check('白名单失效后缺端接不再被识别', renamed.tp === 1, `tp=${renamed.tp}，应降为 1`);
check('白名单失效后召回率下降', renamed.recall === 0.5, `recall=${renamed.recall}`);

// ---------- 破坏 9：把电源引脚名改成认不出的样子 ----------
console.log('\n[破坏 9] 把 VDD 改名为 P1（模拟电源引脚识别失效）');
const noPowerPin = metricsOf(
  runWith((dir) => {
    const t = readTopo(dir);
    for (const p of t.pins) if (p.pinName === 'VDD') p.pinName = 'P1';
    rebuildNets(t);
    writeTopo(dir, t);
  }, CASE4),
  gt4
);
check('电源引脚识别失效后去耦规则不适用', noPowerPin.tp === 1, `tp=${noPowerPin.tp}，应降为 1`);
check('电源引脚识别失效后召回率下降', noPowerPin.recall === 0.5, `recall=${noPowerPin.recall}`);

// ---------- 破坏 10：把出板连接器换成本板节点 ----------
console.log('\n[破坏 10] 摘掉连接器 J1，换成本板节点 U5（模拟降级阀被绕过）');
const onBoardResult = runWith((dir) => {
  const t = readTopo(dir);
  t.components = t.components.filter((c) => c.designator !== 'J1');
  t.pins = t.pins.filter((p) => p.designator !== 'J1');
  addPart(t, 'U5', ['CAN_H', 'CAN_L'], '负向测试：把出板连接器换成本板节点');
  rebuildNets(t);
  writeTopo(dir, t);
}, CASE4);
const onBoard = metricsOf(onBoardResult, gt4);
const canTerm = (onBoardResult.findings || []).find(
  (f) => f.category === 'missing_termination' && (f.nets || []).includes('CAN_H')
);
// 降级阀是这条规则里最吃重的一处：链路出板时报依据不足，链路全在板内才报 confirmed。
// 把连接器换成本板节点后，它**应该**变成 confirmed —— 而 GT 里没有这条，
// 所以误报必须上升。这条断言守的是"降级阀真的在起作用"，而不是它不存在。
//
// 【为什么不看"依据不足总数应为 0"】
// 第一版断言写的是 `insufficient === 0`，实测为 2 —— 那两条来自**跨电压域**规则：
// 新增的 U5 没有接任何供电轨，与 U4 的域签名不同，于是 CAN_H / CAN_L 上各报一条
// "无法确定驱动方向"。那是引擎如实上报、与降级阀无关。
// 断言看错了指标，因此改成直接看 CAN 那条端接结论的状态。
check(
  '链路改为完全板内后 CAN 必须变成 confirmed（降级阀不再触发）',
  !!canTerm && canTerm.status === 'confirmed',
  `CAN 端接结论：${canTerm ? canTerm.status : '未报出'}，应为 confirmed`
);
check('降级阀被绕过时误报上升', onBoard.fp === 1, `fp=${onBoard.fp}，应升为 1`);

// ---------- 汇总 ----------
console.log(`\n通过 ${pass} / ${pass + fail}`);
if (fail) {
  console.error('负向测试未通过 —— 评测链路不可信，召回率数字不能作为结论');
  process.exit(1);
}
console.log('负向测试全部通过：规则被破坏时评测分数确实下降');
