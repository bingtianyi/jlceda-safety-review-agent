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

function metricsOf(result) {
  const e = evaluate(gt, result);
  return { ...e.counts, ...e.metrics };
}

// 在临时目录里放一份改坏的 case，跑引擎看分数
function runWith(mutate) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'negtest-'));
  fs.copyFileSync(path.join(CASE, 'topology.json'), path.join(dir, 'topology.json'));
  if (fs.existsSync(path.join(CASE, 'datasheets.json'))) {
    fs.copyFileSync(path.join(CASE, 'datasheets.json'), path.join(dir, 'datasheets.json'));
  }
  if (mutate) mutate(dir);
  const r = review(dir);
  fs.rmSync(dir, { recursive: true, force: true });
  return r;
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

// ---------- 汇总 ----------
console.log(`\n通过 ${pass} / ${pass + fail}`);
if (fail) {
  console.error('负向测试未通过 —— 评测链路不可信，召回率数字不能作为结论');
  process.exit(1);
}
console.log('负向测试全部通过：规则被破坏时评测分数确实下降');
