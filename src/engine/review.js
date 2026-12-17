#!/usr/bin/env node
'use strict';

// 审查引擎主流程：topology.json → findings.json
//
// 用法：
//   node src/engine/review.js <caseDir> [--out <findings.json>] [--rules <a,b>]
//
// 输入（caseDir 下）：
//   topology.json     必需，由 scripts/extract_topology.js 从嘉立创EDA 导出
//   datasheets.json   可选，手册抽取参数（见 datasheets/README.md）
//
// 输出 findings.json 可直接喂给 eval/report.js 打分。
//
// 设计约束：
//   1. 纯离线，不依赖嘉立创EDA 客户端 —— 评委 clone 下来即可复现。
//   2. 所有结论必须带证据链；证据不足时输出 insufficient_evidence，不猜。
//   3. findings 里只有 confirmed 与 insufficient_evidence 两类；
//      cleared（已排除）只记入 coverage 与 checks，不污染评测。

const fs = require('fs');
const path = require('path');

const { inferPowerRails, buildPinRailIndex } = require('./rails');
const { buildKnowledgeBase } = require('./knowledge');
const { checkCrossDomain } = require('./rules/cross_domain');

// 已实现的规则。增删规则改这里。
const RULES = {
  cross_domain_direct_connect: checkCrossDomain,
};

function review(caseDir, opts) {
  const o = opts || {};
  const topoPath = path.join(caseDir, 'topology.json');
  if (!fs.existsSync(topoPath)) {
    throw new Error(`找不到 ${topoPath}`);
  }
  const topology = JSON.parse(fs.readFileSync(topoPath, 'utf8'));
  if (topology.schema !== 'jlceda-topology/1') {
    throw new Error(`未知的 topology schema: ${topology.schema}`);
  }

  const dsPath = path.join(caseDir, 'datasheets.json');
  const dsFiles = fs.existsSync(dsPath) ? [dsPath] : [];

  const knowledge = buildKnowledgeBase(topology, dsFiles);
  const rails = inferPowerRails(topology, knowledge);
  const ctx = {
    topology,
    rails,
    pinRailIndex: buildPinRailIndex(rails),
    knowledge,
  };

  const enabled = o.rules
    ? o.rules.split(',').map((s) => s.trim()).filter(Boolean)
    : Object.keys(RULES);

  const findings = [];
  const checks = [];
  const coverage = {};

  for (const name of enabled) {
    const fn = RULES[name];
    if (!fn) throw new Error(`未知规则: ${name}`);
    const r = fn(ctx);
    findings.push(...r.findings);
    checks.push(...(r.checks || []));
    coverage[name] = r.coverage || null;
  }

  // 统一编号，便于评测报告引用
  findings.forEach((f, i) => {
    f.id = `F${i + 1}`;
  });

  const confirmed = findings.filter((f) => f.status === 'confirmed');
  const insufficient = findings.filter((f) => f.status !== 'confirmed');

  return {
    schema: 'jlceda-findings/1',
    model: o.model || 'rule-engine',
    version: o.version || '0.1.0',
    generatedAt: new Date().toISOString(),
    case: path.basename(caseDir),
    engine: {
      rules: enabled,
      knowledge: knowledge.summary(),
      powerRails: rails.map((r) => ({
        net: r.net,
        kind: r.kind,
        nominalVoltage: r.nominalVoltage,
        resolvedBy: r.resolvedBy || null,
        evidenceLevels: r.evidence.map((e) => e.level),
      })),
    },
    counts: {
      total: findings.length,
      confirmed: confirmed.length,
      insufficient: insufficient.length,
      cleared: checks.length,
    },
    coverage,
    checks,
    findings,
  };
}

function main() {
  const args = process.argv.slice(2);
  if (!args.length) {
    console.error('用法: node src/engine/review.js <caseDir> [--out <findings.json>] [--rules <a,b>]');
    process.exit(2);
  }
  const caseDir = args[0];
  const oIdx = args.indexOf('--out');
  const rIdx = args.indexOf('--rules');
  const outPath = oIdx >= 0 ? args[oIdx + 1] : null;
  const rules = rIdx >= 0 ? args[rIdx + 1] : null;

  let result;
  try {
    result = review(caseDir, { rules });
  } catch (e) {
    console.error(`审查失败: ${e.message}`);
    process.exit(2);
  }

  if (outPath) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(result, null, 2), 'utf8');
  }

  const c = result.counts;
  console.log(`案例: ${result.case}`);
  console.log(`规则: ${result.engine.rules.join(', ')}`);
  console.log(
    `结论 ${c.total} 条（confirmed ${c.confirmed} / 依据不足 ${c.insufficient}），` +
      `已排除 ${c.cleared} 项`
  );
  console.log('');

  if (result.engine.powerRails.length) {
    console.log('电源轨:');
    for (const r of result.engine.powerRails) {
      console.log(
        `  ${r.net.padEnd(10)} ${r.nominalVoltage === null ? '未知    ' : String(r.nominalVoltage).padEnd(8)}` +
          ` 证据 ${r.evidenceLevels.join('/')}`
      );
    }
    console.log('');
  }

  for (const f of result.findings) {
    const tag = f.status === 'confirmed' ? '确认  ' : '依据不足';
    console.log(`[${tag}] ${f.id} ${f.category}  ${(f.components || []).join('→')}`);
    console.log(`           ${f.rationale}`);
    if (f.missing && f.missing.length) console.log(`           缺失: ${f.missing.join('；')}`);
    console.log('');
  }

  if (result.checks.length) {
    console.log('已排除:');
    for (const ck of result.checks) {
      console.log(`  ${ck.net.padEnd(14)} ${ck.reason}`);
    }
    console.log('');
  }

  const k = result.engine.knowledge;
  if (k.warnings.length) {
    console.log('知识库告警:');
    for (const w of k.warnings) console.log(`  ${w}`);
    console.log('');
  }

  if (outPath) console.log(`已写入 ${outPath}`);
}

if (require.main === module) main();

module.exports = { review, RULES };
