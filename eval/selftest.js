'use strict';

// 匹配器自检：先用构造样例证明评测器本身正确，再拿它评审查引擎。
//
// 用法：
//   node eval/selftest.js
//
// 任何一条断言失败都以非零码退出 —— 可直接挂进 CI。
// 设计意图：召回率是本项目的核心验收指标，如果评测器本身有 bug，
// 那么「召回率 100%」这句话就没有意义。所以先证明评测器，再评引擎。

const assert = require('assert');
const { evaluate } = require('./matcher');
const { isMatch, normalizeItem, evidenceVerifiable } = require('./matcher');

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

// ---------- 构造样例 ----------
const GT3 = {
  hazards: [
    { id: 'H1', category: 'cross_domain_direct_connect', severity: 'critical',
      components: ['U3'], pins: ['U3.5'], nets: ['$1N22192'],
      description: '3.3V 信号直入 1.8V 域引脚' },
    { id: 'H2', category: 'cap_dc_bias_derating', severity: 'high',
      components: ['C3'], nets: ['VCC'],
      description: 'MLCC 直流偏置下容值衰减' },
    { id: 'H3', category: 'missing_termination', severity: 'medium',
      components: ['R10'], nets: ['$1N14821'],
      description: '差分线缺端接' },
  ],
};

const ev = (extra) => Object.assign({
  datasheet: 'https://example.com/ds.pdf', parameter: 'VCC max', value: '6V',
}, extra || {});

console.log('匹配规则');

test('同类 + 同器件 → 命中', () => {
  assert.strictEqual(isMatch(
    normalizeItem(GT3.hazards[0], 'gt', 0),
    normalizeItem({ category: 'cross_domain_direct_connect', severity: 'critical', components: ['U3'] }, 'finding', 0)
  ), true);
});

test('类别不同 → 不命中（即使位置相同）', () => {
  assert.strictEqual(isMatch(
    normalizeItem(GT3.hazards[0], 'gt', 0),
    normalizeItem({ category: 'abs_max_rating_exceeded', severity: 'critical', components: ['U3'], pins: ['U3.5'] }, 'finding', 0)
  ), false);
});

test('同类但位置无交集 → 不命中', () => {
  assert.strictEqual(isMatch(
    normalizeItem(GT3.hazards[0], 'gt', 0),
    normalizeItem({ category: 'cross_domain_direct_connect', severity: 'critical', components: ['U9'] }, 'finding', 0)
  ), false);
});

test('位号大小写与空格差异不影响判定', () => {
  assert.strictEqual(isMatch(
    normalizeItem(GT3.hazards[1], 'gt', 1),
    normalizeItem({ category: 'cap_dc_bias_derating', severity: 'high', components: [' c3 '] }, 'finding', 0)
  ), true);
});

test('仅靠网络名也能命中（定位粒度不同不算漏检）', () => {
  assert.strictEqual(isMatch(
    normalizeItem(GT3.hazards[2], 'gt', 2),
    normalizeItem({ category: 'missing_termination', severity: 'medium', nets: ['$1N14821'] }, 'finding', 0)
  ), true);
});

console.log('计数与指标');

test('全部命中 → recall=1, precision=1, fp=0', () => {
  const r = evaluate(GT3, { findings: [
    { category: 'cross_domain_direct_connect', severity: 'critical', components: ['U3'], evidence: ev() },
    { category: 'cap_dc_bias_derating', severity: 'high', components: ['C3'], evidence: ev() },
    { category: 'missing_termination', severity: 'medium', components: ['R10'], evidence: ev() },
  ]});
  assert.strictEqual(r.counts.tp, 3);
  assert.strictEqual(r.counts.fp, 0);
  assert.strictEqual(r.counts.fn, 0);
  assert.strictEqual(r.metrics.recall, 1);
  assert.strictEqual(r.metrics.precision, 1);
});

test('零 finding（骨架未实现）→ recall=0, precision=null，报告仍可生成', () => {
  const r = evaluate(GT3, { findings: [] });
  assert.strictEqual(r.counts.tp, 0);
  assert.strictEqual(r.counts.fn, 3);
  assert.strictEqual(r.metrics.recall, 0);
  assert.strictEqual(r.metrics.precision, null, '无任何结论时 precision 无定义');
  assert.strictEqual(r.metrics.f1, null);
  assert.strictEqual(r.metrics.weightedRecall, 0);
});

test('零 GT（误报基线板）→ recall=null，误报全部计入 fp', () => {
  const r = evaluate({ hazards: [] }, { findings: [
    { category: 'cross_domain_direct_connect', severity: 'low', components: ['U3'], evidence: ev() },
  ]});
  assert.strictEqual(r.metrics.recall, null, '无隐患时 recall 无定义');
  assert.strictEqual(r.counts.fp, 1);
  assert.strictEqual(r.metrics.precision, 0);
});

test('漏一个 → recall=2/3', () => {
  const r = evaluate(GT3, { findings: [
    { category: 'cross_domain_direct_connect', severity: 'critical', components: ['U3'], evidence: ev() },
    { category: 'cap_dc_bias_derating', severity: 'high', components: ['C3'], evidence: ev() },
  ]});
  assert.strictEqual(r.counts.tp, 2);
  assert.strictEqual(r.counts.fn, 1);
  assert.ok(Math.abs(r.metrics.recall - 2 / 3) < 1e-9);
});

test('重复命中同一 GT → 多余的计入 duplicate 且算 FP', () => {
  const r = evaluate(GT3, { findings: [
    { category: 'cross_domain_direct_connect', severity: 'critical', components: ['U3'], evidence: ev() },
    { category: 'cross_domain_direct_connect', severity: 'critical', pins: ['U3.5'], evidence: ev() },
  ]});
  assert.strictEqual(r.counts.tp, 1);
  assert.strictEqual(r.counts.duplicates, 1);
  assert.strictEqual(r.counts.fp, 1, 'duplicate 属于 FP');
  assert.strictEqual(r.counts.fn, 2);
});

test('匹配顺序不影响结果（最大匹配而非贪心）', () => {
  // 构造：F1 只能配 H1，F2 能配 H1 或 H2。
  // 贪心若先让 F1 配 H1 没问题；这里反过来验证 F2 优先出现时也不会抢走 H1。
  const gt = { hazards: [
    { id: 'A', category: 'missing_termination', severity: 'low', components: ['R1'] },
    { id: 'B', category: 'missing_termination', severity: 'low', components: ['R1', 'R2'] },
  ]};
  const findings = { findings: [
    { category: 'missing_termination', severity: 'low', components: ['R1', 'R2'], evidence: ev() },
    { category: 'missing_termination', severity: 'low', components: ['R1'], evidence: ev() },
  ]};
  const r = evaluate(gt, findings);
  assert.strictEqual(r.counts.tp, 2, '两条 GT 都应被配到');
  assert.strictEqual(r.counts.fn, 0);
});

console.log('依据不足的处理');

test('status=insufficient_evidence 不参与召回，单独统计', () => {
  const r = evaluate(GT3, { findings: [
    { category: 'cross_domain_direct_connect', severity: 'critical', components: ['U3'],
      status: 'insufficient_evidence', evidence: { datasheet: null, parameter: 'VCC max', value: null } },
  ]});
  assert.strictEqual(r.counts.tp, 0, '依据不足不能算命中');
  assert.strictEqual(r.counts.fn, 3);
  assert.strictEqual(r.counts.insufficient, 1);
  assert.strictEqual(r.counts.insufficientPointingReal, 1, '但应识别出它指对了位置');
  assert.strictEqual(r.counts.fp, 0, '依据不足不是误报');
});

console.log('依据可核验性');

test('缺 datasheet → 不可核验', () => {
  const c = evidenceVerifiable({ parameter: 'VCC max', value: '6V' });
  assert.strictEqual(c.ok, false);
  assert.ok(c.missing.includes('datasheet'));
});

test('缺 value → 不可核验', () => {
  const c = evidenceVerifiable({ datasheet: 'x.pdf', parameter: 'VCC max' });
  assert.strictEqual(c.ok, false);
  assert.ok(c.missing.includes('value'));
});

test('三项齐全 → 可核验', () => {
  assert.strictEqual(evidenceVerifiable(ev()).ok, true);
});

test('evidenceRate 统计正确', () => {
  const r = evaluate(GT3, { findings: [
    { category: 'cross_domain_direct_connect', severity: 'critical', components: ['U3'], evidence: ev() },
    { category: 'cap_dc_bias_derating', severity: 'high', components: ['C3'],
      evidence: { parameter: 'Cap', value: '10uF' } },
  ]});
  assert.strictEqual(r.metrics.evidenceRate, 0.5);
});

console.log('加权召回');

test('漏掉 critical 的加权召回低于漏掉 low', () => {
  const gt = { hazards: [
    { id: 'A', category: 'missing_termination', severity: 'critical', components: ['R1'] },
    { id: 'B', category: 'missing_termination', severity: 'low', components: ['R2'] },
  ]};
  const missCritical = evaluate(gt, { findings: [
    { category: 'missing_termination', severity: 'low', components: ['R2'], evidence: ev() },
  ]});
  const missLow = evaluate(gt, { findings: [
    { category: 'missing_termination', severity: 'critical', components: ['R1'], evidence: ev() },
  ]});
  assert.strictEqual(missCritical.metrics.recall, missLow.metrics.recall, '普通召回相同');
  assert.ok(
    missLow.metrics.weightedRecall > missCritical.metrics.weightedRecall,
    '加权召回应体现高危漏检代价'
  );
});

console.log('非法输入');

test('未知 category → 计入 invalid，不参与匹配', () => {
  const r = evaluate(GT3, { findings: [
    { category: 'made_up_hazard', severity: 'high', components: ['U3'], evidence: ev() },
  ]});
  assert.strictEqual(r.counts.invalid, 1);
  assert.strictEqual(r.counts.tp, 0);
  assert.strictEqual(r.counts.fp, 0, '非法记录不计入 FP，单独报 invalid');
});

test('缺定位信息 → invalid', () => {
  const r = evaluate({ hazards: [] }, { findings: [
    { category: 'missing_termination', severity: 'low', evidence: ev() },
  ]});
  assert.strictEqual(r.counts.invalid, 1);
});

test('未知 severity → invalid', () => {
  const r = evaluate({ hazards: [] }, { findings: [
    { category: 'missing_termination', severity: 'catastrophic', components: ['R1'], evidence: ev() },
  ]});
  assert.strictEqual(r.counts.invalid, 1);
});

console.log('分类拆分');

test('byCategory 正确聚合', () => {
  const r = evaluate(GT3, { findings: [
    { category: 'cross_domain_direct_connect', severity: 'critical', components: ['U3'], evidence: ev() },
    { category: 'cross_domain_direct_connect', severity: 'low', components: ['U9'], evidence: ev() },
  ]});
  const c = r.byCategory.cross_domain_direct_connect;
  assert.strictEqual(c.gt, 1);
  assert.strictEqual(c.tp, 1);
  assert.strictEqual(c.fn, 0);
  assert.strictEqual(c.fp, 1);
  assert.strictEqual(c.recall, 1);
});

test('missedBySeverity 统计漏检的严重度分布', () => {
  const r = evaluate(GT3, { findings: [] });
  assert.strictEqual(r.missedBySeverity.critical, 1);
  assert.strictEqual(r.missedBySeverity.high, 1);
  assert.strictEqual(r.missedBySeverity.medium, 1);
});

test('严重度不一致会被记录但不影响命中', () => {
  const r = evaluate(GT3, { findings: [
    { category: 'cross_domain_direct_connect', severity: 'low', components: ['U3'], evidence: ev() },
    { category: 'cap_dc_bias_derating', severity: 'high', components: ['C3'], evidence: ev() },
    { category: 'missing_termination', severity: 'medium', components: ['R10'], evidence: ev() },
  ]});
  assert.strictEqual(r.counts.tp, 3);
  assert.strictEqual(r.metrics.severityMismatch, 1);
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
console.log('匹配器自检全部通过');
