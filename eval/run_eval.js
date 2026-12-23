#!/usr/bin/env node
'use strict';

// 评测总入口：先自检匹配器，再跑引擎，最后评测全部案例。
//
// 用法：
//   node eval/run_eval.js                    # 自检 + 引擎 + 全部案例
//   node eval/run_eval.js --case <dir>       # 只跑一个案例
//   node eval/run_eval.js --no-selftest      # 跳过自检
//   node eval/run_eval.js --no-engine        # 跳过引擎，只评测已有 findings.json
//   node eval/run_eval.js --out <dir>        # 报告输出目录（默认 eval/out）
//   node eval/run_eval.js --strict           # GT 未 approved 时也以非零码退出
//
// 退出码：
//   0  正常
//   1  自检失败，或存在非法记录，或 --strict 下 GT 未确认
//   2  用法错误 / 找不到案例
//
// 设计意图：骨架阶段就要能跑通。零 finding、零 GT 都必须出完整报告，
// 这样后续引擎每改一版都能立刻看到指标变化，而不是等做完才有数。
//
// 【为什么默认跑引擎】
// 骨架阶段没有 findings.json，跑出"召回 0%"是合理的（引擎还不存在）。
// 引擎实现之后，如果仍只评测已有的 findings.json，汇总里的 0% 会与单独跑的结果矛盾，
// 让人误以为引擎召回是 0。因此默认先用引擎生成 findings 再评测。

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const REPO = path.resolve(__dirname, '..');
const CASES_DIR = path.join(REPO, 'cases');

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
};

const outDir = opt('--out') || path.join(REPO, 'eval', 'out');
const onlyCase = opt('--case');
const skipSelftest = flag('--no-selftest');
const skipEngine = flag('--no-engine');
const strict = flag('--strict');

let exitCode = 0;

// ---------- 1. 匹配器自检 ----------
if (!skipSelftest) {
  console.log('=== 匹配器自检 ===');
  try {
    const out = execFileSync(process.execPath, [path.join(__dirname, 'selftest.js')], {
      encoding: 'utf8',
    });
    process.stdout.write(out);
  } catch (e) {
    console.error('匹配器自检失败，评测结果不可信');
    if (e.stdout) process.stdout.write(e.stdout);
    if (e.stderr) process.stderr.write(e.stderr);
    process.exit(1);
  }
  console.log('');
}

// ---------- 2. 找案例 ----------
let caseDirs = [];
if (onlyCase) {
  if (!fs.existsSync(path.join(onlyCase, 'ground_truth.json'))) {
    console.error(`找不到 ${onlyCase}/ground_truth.json`);
    process.exit(2);
  }
  caseDirs = [path.resolve(onlyCase)];
} else {
  if (!fs.existsSync(CASES_DIR)) {
    console.error(`找不到案例目录 ${CASES_DIR}`);
    process.exit(2);
  }
  caseDirs = fs
    .readdirSync(CASES_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => path.join(CASES_DIR, d.name))
    .filter((p) => fs.existsSync(path.join(p, 'ground_truth.json')))
    .sort();
}

if (!caseDirs.length) {
  console.log('没有可评测的案例');
  process.exit(0);
}

// ---------- 3. 逐案例评测 ----------
const summary = [];
fs.mkdirSync(outDir, { recursive: true });

for (const dir of caseDirs) {
  const caseId = path.basename(dir);
  console.log(`=== ${caseId} ===`);

  const gt = JSON.parse(fs.readFileSync(path.join(dir, 'ground_truth.json'), 'utf8'));
  const findingsPath = path.join(dir, 'findings.json');
  const caseOut = path.join(outDir, caseId);

  // 先跑引擎生成 findings。找不到 topology.json 时跳过（案例可能只有 GT）。
  let engineRan = false;
  if (!skipEngine && fs.existsSync(path.join(dir, 'topology.json'))) {
    try {
      const { review } = require('../src/engine/review');
      // ground_truth.json 里声明了 incremental.baseline 就走增量模式。
      // 基线路径相对案例目录解析，避免依赖调用者的 cwd。
      const inc = gt.incremental && gt.incremental.baseline;
      const baselineDir = inc ? path.resolve(dir, inc) : null;
      if (baselineDir && !fs.existsSync(path.join(baselineDir, 'topology.json'))) {
        throw new Error(`增量基线不存在: ${baselineDir}`);
      }
      const result = review(dir, baselineDir ? { baseline: baselineDir } : undefined);
      fs.writeFileSync(findingsPath, JSON.stringify(result, null, 2), 'utf8');
      engineRan = true;
      const c = result.counts;
      console.log(
        `  引擎: 结论 ${c.total}（confirmed ${c.confirmed} / 依据不足 ${c.insufficient}），已排除 ${c.cleared}`
      );
      if (result.scope) {
        const s = result.scope;
        console.log(
          `  模式: 增量（基线 ${s.baseline}）｜受影响网络 ${s.diff.affectedNets.join('/') || '无'}` +
            `｜继承未受影响 ${s.counts.inheritedFindings} 条｜升级 ${s.counts.escalatedFindings} 条`
        );
        for (const w of s.warnings) console.log(`  ⚠ ${w}`);
      }
    } catch (e) {
      console.error(`  引擎运行失败: ${e.message}`);
      exitCode = Math.max(exitCode, 1);
    }
  }

  const hasFindings = fs.existsSync(findingsPath);

  const reportArgs = [path.join(__dirname, 'report.js'), dir, '--out', caseOut];
  if (hasFindings) reportArgs.push('--findings', findingsPath);

  let code = 0;
  try {
    const out = execFileSync(process.execPath, reportArgs, { encoding: 'utf8' });
    process.stdout.write(out);
  } catch (e) {
    code = e.status === undefined ? 1 : e.status;
    if (e.stdout) process.stdout.write(e.stdout);
    if (e.stderr) process.stderr.write(e.stderr);
  }

  const resultPath = path.join(caseOut, 'result.json');
  let r = null;
  if (fs.existsSync(resultPath)) r = JSON.parse(fs.readFileSync(resultPath, 'utf8'));

  const reviewStatus = gt.review && gt.review.status;
  const approved = reviewStatus === 'approved';

  if (r) {
    const pct = (v) => (v === null || v === undefined ? '无定义' : (v * 100).toFixed(1) + '%');
    console.log(
      `  GT ${r.counts.gt} | TP ${r.counts.tp} | FN ${r.counts.fn} | FP ${r.counts.fp} | ` +
        `召回 ${pct(r.metrics.recall)} | 加权召回 ${pct(r.metrics.weightedRecall)} | ` +
        `依据可核验 ${pct(r.metrics.evidenceRate)} | 依据不足 ${r.counts.insufficient} | 非法 ${r.counts.invalid}`
    );
    console.log(
      `  findings.json: ${
        engineRan ? '本轮由引擎生成' : hasFindings ? '沿用已有' : '无（零结论）'
      }`
    );
    console.log(`  GT 状态: ${reviewStatus || '未标注'}${approved ? '' : '  ← 不可作为正式结论'}`);
    summary.push({ caseId, approved, result: r, hasFindings });
  }

  if (code !== 0) exitCode = Math.max(exitCode, code);
  if (!approved && strict) {
    console.error(`  ${caseId}: ground truth 未确认，--strict 下判为失败`);
    exitCode = Math.max(exitCode, 1);
  }
  console.log('');
}

// ---------- 4. 汇总 ----------
console.log('=== 汇总 ===');
console.log('');
console.log('| 案例 | GT 状态 | GT | TP | FN | FP | 召回 | 加权召回 | 依据可核验 |');
console.log('| --- | --- | --- | --- | --- | --- | --- | --- | --- |');
const pct = (v) => (v === null || v === undefined ? '无定义' : (v * 100).toFixed(1) + '%');
for (const s of summary) {
  const r = s.result;
  console.log(
    `| ${s.caseId} | ${s.approved ? '已确认' : '待确认'} | ${r.counts.gt} | ${r.counts.tp} | ` +
      `${r.counts.fn} | ${r.counts.fp} | ${pct(r.metrics.recall)} | ` +
      `${pct(r.metrics.weightedRecall)} | ${pct(r.metrics.evidenceRate)} |`
  );
}
console.log('');

const unapproved = summary.filter((s) => !s.approved);
if (unapproved.length) {
  console.log(
    `注意：${unapproved.length} 个案例的 ground truth 未经人工确认，` +
      '其数字仅可用于回归对比，不能作为正式召回率/误报率结论。'
  );
  console.log('');
}
console.log(`报告已写入 ${path.relative(REPO, outDir) || outDir}/`);

process.exit(exitCode);
