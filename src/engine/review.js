#!/usr/bin/env node
'use strict';

// 审查引擎主流程：topology.json → findings.json
//
// 用法：
//   node src/engine/review.js <caseDir> [--out <findings.json>] [--rules <a,b>]
//   node src/engine/review.js <caseDir> --baseline <baseCaseDir> [--out <findings.json>]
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
//   4. 增量模式（--baseline）只改变「报告哪些」，不改变「规则怎么判」——
//      规则永远在完整拓扑上跑，影响面只用于分区，判错只会多报不会漏报。

const fs = require('fs');
const path = require('path');

const { inferPowerRails, buildPinRailIndex } = require('./rails');
const { buildKnowledgeBase } = require('./knowledge');
const { checkCrossDomain } = require('./rules/cross_domain');
const { checkDecoupling } = require('./rules/decoupling');
const { checkTermination } = require('./rules/termination');
const { checkSchPcbSync } = require('./rules/sch_pcb_sync');
const { checkDecouplingPlacement } = require('./rules/decoupling_placement');
const { checkProcessMargin } = require('./rules/process_margin');
const { loadPcb } = require('./pcb');
const { diffTopology, partition, readDatasheetComponents } = require('./incremental');

// 已实现的规则。增删规则改这里。
//
// 顺序只影响输出里的 findings 编号，不影响判定 —— 规则之间互不读对方的结论。
const RULES = {
  cross_domain_direct_connect: checkCrossDomain,
  decoupling_insufficient: checkDecoupling,
  missing_termination: checkTermination,
  sch_pcb_mismatch: checkSchPcbSync,
  decoupling_placement_far: checkDecouplingPlacement,
  process_margin: checkProcessMargin,
};

// 规则 → 隐患类别。
//
// 规则名与类别名**不一定一一对应**：一个类别可以由多条规则共同覆盖。
// 例：decoupling_insufficient 由两条规则产出 ——
//     「一颗对地电容都没有」（纯拓扑，可 confirmed）与
//     「有电容但摆得远」（需 PCB 坐标，只能依据不足）。
//
// 因此不能拿 Object.keys(RULES) 当类别清单用（describe_rules 早期就是这么写的），
// 必须显式映射。多条规则指向同一类别是正常情况，不是配置错误。
const RULE_CATEGORY = {
  cross_domain_direct_connect: 'cross_domain_direct_connect',
  decoupling_insufficient: 'decoupling_insufficient',
  missing_termination: 'missing_termination',
  sch_pcb_mismatch: 'sch_pcb_mismatch',
  decoupling_placement_far: 'decoupling_insufficient',
  process_margin: 'process_margin_insufficient',
};

function loadTopology(caseDir) {
  const topoPath = path.join(caseDir, 'topology.json');
  if (!fs.existsSync(topoPath)) {
    throw new Error(`找不到 ${topoPath}`);
  }
  const topology = JSON.parse(fs.readFileSync(topoPath, 'utf8'));
  if (topology.schema !== 'jlceda-topology/1') {
    throw new Error(`未知的 topology schema: ${topology.schema}`);
  }
  return topology;
}

function datasheetFilesOf(caseDir) {
  const dsPath = path.join(caseDir, 'datasheets.json');
  return fs.existsSync(dsPath) ? [dsPath] : [];
}

// 全量审查：跑全部（或指定）规则，不做任何范围裁剪。
function runRules(caseDir, opts) {
  const o = opts || {};
  const topology = loadTopology(caseDir);
  const dsFiles = datasheetFilesOf(caseDir);

  const knowledge = buildKnowledgeBase(topology, dsFiles);
  const rails = inferPowerRails(topology, knowledge);
  const ctx = {
    topology,
    rails,
    pinRailIndex: buildPinRailIndex(rails),
    knowledge,
    // PCB 拓扑是可选输入：案例目录下有 pcb_topology.json 才会有值。
    // 依赖它的规则（sch_pcb_mismatch）自己判适用性，缺数据时返回「不适用」而不是报错。
    pcb: loadPcb(caseDir),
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
    // 增量模式要拿两侧的轨做比对，这里把原始轨一并带出去（不进报告正文）
    _rails: rails,
    _topology: topology,
  };
}

// 增量审查：next 相对 baseline 改了什么，就只报受影响的那部分。
//
// 关键点：规则仍在 next 的完整拓扑上跑（全量结论是对的），
// 影响面只决定「哪些进 findings、哪些归入继承」。
// 继承部分还要与基线逐条比对签名，不一致就升级为 escalated 重新报出来。
function reviewIncremental(caseDir, baseDir, opts) {
  const o = opts || {};
  const base = runRules(baseDir, o);
  const next = runRules(caseDir, o);

  const diff = diffTopology(base._topology, next._topology, {
    baseRails: base._rails,
    nextRails: next._rails,
    baseDatasheets: readDatasheetComponents(baseDir),
    nextDatasheets: readDatasheetComponents(caseDir),
  });

  const part = partition(base, next, diff);

  const reported = [
    ...part.affected.map((f) => ({ ...f, scope: 'affected' })),
    ...part.escalated,
  ];
  reported.forEach((f, i) => {
    f.id = `F${i + 1}`;
  });

  const confirmed = reported.filter((f) => f.status === 'confirmed');
  const insufficient = reported.filter((f) => f.status !== 'confirmed');

  return {
    schema: 'jlceda-findings/1',
    model: o.model || 'rule-engine',
    version: o.version || '0.1.0',
    generatedAt: new Date().toISOString(),
    case: path.basename(caseDir),
    engine: next.engine,
    counts: {
      total: reported.length,
      confirmed: confirmed.length,
      insufficient: insufficient.length,
      cleared: part.affectedChecks.length,
    },
    coverage: next.coverage,
    scope: {
      mode: 'incremental',
      baseline: path.basename(baseDir),
      diff,
      counts: {
        affectedFindings: part.affected.length,
        escalatedFindings: part.escalated.length,
        inheritedFindings: part.unaffected.length,
        affectedChecks: part.affectedChecks.length,
        inheritedChecks: part.unaffectedChecks.length,
        fullRunFindings: (next.findings || []).length,
      },
      warnings: part.warnings,
      note:
        '规则在完整拓扑上运行，影响面只用于分区；继承部分已与基线逐条比对签名，' +
        '不一致的结论会升级为 escalated 重新报告，因此影响面判错只会多报、不会漏报。',
    },
    inherited: {
      findings: part.unaffected.length,
      checks: part.unaffectedChecks.length,
      // 继承范围要同时覆盖结论与检查项 —— cleared 的网络（如未改动的同域连接）
      // 不会出现在 findings 里，只记在 checks 里，漏掉它们会让"继承了什么"说不清。
      nets: [
        ...new Set([
          ...part.unaffected.flatMap((f) => f.nets || []),
          ...part.unaffectedChecks.map((c) => c.net).filter(Boolean),
        ]),
      ].sort(),
      note: '未受影响，未纳入本轮报告；如需全量结论请去掉 --baseline 重跑。',
    },
    checks: part.affectedChecks,
    findings: reported,
  };
}

function review(caseDir, opts) {
  const o = opts || {};
  if (o.baseline) return reviewIncremental(caseDir, o.baseline, o);
  const r = runRules(caseDir, o);
  delete r._rails;
  delete r._topology;
  return r;
}

function main() {
  const args = process.argv.slice(2);
  if (!args.length) {
    console.error(
      '用法: node src/engine/review.js <caseDir> [--out <findings.json>] [--rules <a,b>]\n' +
        '      node src/engine/review.js <caseDir> --baseline <baseCaseDir> [--out <findings.json>]'
    );
    process.exit(2);
  }
  const caseDir = args[0];
  const oIdx = args.indexOf('--out');
  const rIdx = args.indexOf('--rules');
  const bIdx = args.indexOf('--baseline');
  const outPath = oIdx >= 0 ? args[oIdx + 1] : null;
  const rules = rIdx >= 0 ? args[rIdx + 1] : null;
  const baseline = bIdx >= 0 ? args[bIdx + 1] : null;

  let result;
  try {
    result = review(caseDir, { rules, baseline });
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
  if (result.scope) {
    const s = result.scope;
    console.log(`模式: 增量（基线 ${s.baseline}）`);
    console.log(
      `受影响网络: ${s.diff.affectedNets.join(' / ') || '（无）'}；` +
        `受影响器件: ${s.diff.affectedComponents.join(' / ') || '（无）'}`
    );
    console.log(
      `本轮报告 ${c.total} 条（受影响 ${s.counts.affectedFindings} / 升级 ${s.counts.escalatedFindings}），` +
        `继承未受影响 ${s.counts.inheritedFindings} 条`
    );
  } else {
    console.log(
      `结论 ${c.total} 条（confirmed ${c.confirmed} / 依据不足 ${c.insufficient}），` +
        `已排除 ${c.cleared} 项`
    );
  }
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
    const scopeTag = f.scope === 'escalated' ? ' [升级]' : '';
    console.log(`[${tag}] ${f.id} ${f.category}  ${(f.components || []).join('→')}${scopeTag}`);
    console.log(`           ${f.rationale}`);
    if (f.missing && f.missing.length) console.log(`           缺失: ${f.missing.join('；')}`);
    console.log('');
  }

  if (result.checks.length) {
    console.log('已排除:');
    for (const ck of result.checks) {
      // net 可能为 null（PCB 侧规则按器件而非按网络排除），回落到器件位号
      const label = ck.net || ck.component || '-';
      console.log(`  ${String(label).padEnd(14)} ${ck.reason}`);
    }
    console.log('');
  }

  if (result.scope && result.scope.warnings.length) {
    console.log('影响面告警:');
    for (const w of result.scope.warnings) console.log(`  ${w}`);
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

module.exports = { review, reviewIncremental, runRules, RULES, RULE_CATEGORY };
