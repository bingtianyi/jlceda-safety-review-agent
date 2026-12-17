'use strict';

// 报告生成：把 evaluate() 的结果渲染成 Markdown 与 JSON。
//
// 用法：
//   node eval/report.js <caseDir> [--findings <findings.json>] [--out <dir>]
//
// 设计要求：零 finding、零 GT 都要能出完整报告 —— 骨架阶段就要能跑。

const fs = require('fs');
const path = require('path');
const { evaluate } = require('./matcher');
const { TAXONOMY } = require('./taxonomy');

function pct(v) {
  return v === null || v === undefined ? '无定义' : (v * 100).toFixed(1) + '%';
}

function fmtList(arr, fn) {
  if (!arr || !arr.length) return '（无）';
  return arr.map(fn).join('\n');
}

function locStr(loc) {
  const parts = [];
  if (loc.components && loc.components.length) parts.push('器件 ' + loc.components.join('/'));
  if (loc.pins && loc.pins.length) parts.push('引脚 ' + loc.pins.join('/'));
  if (loc.nets && loc.nets.length) parts.push('网络 ' + loc.nets.join('/'));
  return parts.join('，') || '（无定位）';
}

function buildMarkdown(caseMeta, gtMeta, result, findingsMeta) {
  const c = result.counts;
  const m = result.metrics;
  const L = [];

  L.push(`# 评测报告：${caseMeta.caseId}`);
  L.push('');
  L.push(`- 案例：${gtMeta.title || caseMeta.caseId}`);
  L.push(`- 角色：${gtMeta.role || '未标注'}`);
  L.push(`- 目的：${gtMeta.purpose || '（未填写）'}`);
  if (findingsMeta) {
    L.push(`- 被测对象：${findingsMeta.model || '未标注'} / ${findingsMeta.version || '未标注'}`);
  }
  L.push(`- 生成时间：${new Date().toISOString()}`);
  L.push('');

  // 人工复核状态 —— 放在最前面，因为它决定结论能不能当正式数字用
  const status = gtMeta.review && gtMeta.review.status;
  if (status !== 'approved') {
    L.push('> **⚠️ ground truth 未经人工确认（status = `' + (status || '未标注') + '`）**');
    L.push('>');
    L.push('> 本报告的数字只能用于回归对比（同一 GT 下不同版本的相对变化），');
    L.push('> **不能作为召回率 / 误报率的正式结论**。');
    if (gtMeta.review && gtMeta.review.warning) L.push('> ' + gtMeta.review.warning);
    L.push('');
  }

  L.push('## 核心指标');
  L.push('');
  L.push('| 指标 | 值 | 说明 |');
  L.push('| --- | --- | --- |');
  L.push(`| 隐患总数（GT） | ${c.gt} | 人工标注的基准 |`);
  L.push(`| 命中（TP） | ${c.tp} | 结论与 GT 匹配 |`);
  L.push(`| 漏检（FN） | ${c.fn} | GT 中未被任何结论覆盖 |`);
  L.push(`| 误报（FP） | ${c.fp} | 其中重复命中 ${c.duplicates}，纯误报 ${c.pureFalsePositives} |`);
  L.push(`| 召回率 | ${pct(m.recall)} | TP / GT；GT 为 0 时无定义 |`);
  L.push(`| 加权召回 | ${pct(m.weightedRecall)} | 按严重度加权，高危漏检代价更高 |`);
  L.push(`| 精确率 | ${pct(m.precision)} | TP / (TP+FP)；无结论时无定义 |`);
  L.push(`| F1 | ${m.f1 === null ? '无定义' : m.f1.toFixed(3)} | — |`);
  L.push(`| 依据可核验率 | ${pct(m.evidenceRate)} | 结论同时给出手册来源+参数名+数值的比例 |`);
  L.push(`| 依据不足条数 | ${c.insufficient} | 不参与召回，单独统计 |`);
  L.push(`| 严重度不一致 | ${m.severityMismatch} | 命中但严重度判错，不影响 TP |`);
  L.push(`| 非法记录 | ${c.invalid} | category/severity/定位缺失，不参与匹配 |`);
  L.push('');

  if (c.insufficientPointingReal > 0) {
    L.push(
      `> 有 **${c.insufficientPointingReal}** 条「依据不足」的结论实际上指对了隐患位置。` +
        '这说明推理方向正确但证据链不完整 —— 属于可改进项，不是误报。'
    );
    L.push('');
  }

  L.push('## 分类表现');
  L.push('');
  const cats = Object.entries(result.byCategory);
  if (!cats.length) {
    L.push('（GT 与结论均为空，无分类数据）');
  } else {
    L.push('| 类别 | GT | 命中 | 漏检 | 误报 | 召回率 |');
    L.push('| --- | --- | --- | --- | --- | --- |');
    for (const [, v] of cats) {
      L.push(`| ${v.name} | ${v.gt} | ${v.tp} | ${v.fn} | ${v.fp} | ${pct(v.recall)} |`);
    }
  }
  L.push('');

  L.push('## 漏检明细');
  L.push('');
  if (!result.details.missed.length) {
    L.push(c.gt === 0 ? '（GT 为空，无漏检概念）' : '（无漏检）');
  } else {
    L.push(fmtList(result.details.missed, (g) => {
      const desc = g.raw.description ? `\n  - 说明：${g.raw.description}` : '';
      return `- **${g.id}** [${TAXONOMY[g.category] ? TAXONOMY[g.category].name : g.category}] ` +
        `严重度 ${g.severity || '未标注'}\n  - 位置：${locStr(g.location)}${desc}`;
    }));
  }
  L.push('');

  L.push('## 误报明细');
  L.push('');
  if (!result.details.falsePositives.length && !result.details.duplicates.length) {
    L.push('（无误报）');
  } else {
    if (result.details.falsePositives.length) {
      L.push('**纯误报**（GT 中不存在对应隐患）：');
      L.push('');
      L.push(fmtList(result.details.falsePositives, (f) =>
        `- ${f.id} [${TAXONOMY[f.category] ? TAXONOMY[f.category].name : f.category}] ${locStr(f.location)}` +
        (f.raw.rationale ? `\n  - 依据：${String(f.raw.rationale).slice(0, 200)}` : '')
      ));
      L.push('');
    }
    if (result.details.duplicates.length) {
      L.push('**重复命中**（同一 GT 被多条结论认领，多余部分计为误报）：');
      L.push('');
      L.push(fmtList(result.details.duplicates, (f) =>
        `- ${f.id} [${TAXONOMY[f.category] ? TAXONOMY[f.category].name : f.category}] ${locStr(f.location)}`
      ));
      L.push('');
    }
  }

  L.push('## 依据不足的结论');
  L.push('');
  if (!result.details.insufficient.length) {
    L.push('（无）');
  } else {
    L.push('这些结论不参与召回计算。`指对位置` 一列表示它是否确实对应某个 GT 隐患。');
    L.push('');
    L.push('| 编号 | 类别 | 位置 | 指对位置 | 缺失的证据 |');
    L.push('| --- | --- | --- | --- | --- |');
    for (const f of result.details.insufficient) {
      const hit = result.details.insufficientPointingReal.includes(f);
      const missing = f.evidenceCheck && f.evidenceCheck.missing.length
        ? f.evidenceCheck.missing.join(', ')
        : '（未提供 evidence）';
      L.push(
        `| ${f.id} | ${TAXONOMY[f.category] ? TAXONOMY[f.category].name : f.category} | ` +
        `${locStr(f.location)} | ${hit ? '是' : '否'} | ${missing} |`
      );
    }
  }
  L.push('');

  if (result.details.invalid.length) {
    L.push('## 非法记录');
    L.push('');
    L.push('以下记录因字段不合法被排除，**既不算命中也不算误报**，需修正后重跑：');
    L.push('');
    L.push(fmtList(result.details.invalid, (x) =>
      `- ${x.kind} ${x.id}：${x.problems.join('；')}`
    ));
    L.push('');
  }

  if (gtMeta.openQuestions && gtMeta.openQuestions.length) {
    L.push('## 待人工确认的问题');
    L.push('');
    L.push('以下疑点尚未定性，**不影响本次计分**，但会影响 ground truth 的完整性：');
    L.push('');
    for (const q of gtMeta.openQuestions) {
      L.push(`### ${q.id}：${q.topic}`);
      L.push('');
      L.push(q.detail);
      L.push('');
      if (q.whyItMatters) {
        L.push(`**为何重要**：${q.whyItMatters}`);
        L.push('');
      }
      if (q.candidateCategory) {
        L.push(`**候选类别**：\`${q.candidateCategory}\`${q.candidateCategoryNote ? '（' + q.candidateCategoryNote + '）' : ''}`);
        L.push('');
      }
    }
  }

  return L.join('\n');
}

// ---------- 主流程 ----------
function main() {
  const args = process.argv.slice(2);
  if (!args.length) {
    console.error('用法: node eval/report.js <caseDir> [--findings <findings.json>] [--out <dir>]');
    process.exit(2);
  }
  const caseDir = args[0];
  const fIdx = args.indexOf('--findings');
  const oIdx = args.indexOf('--out');
  const findingsPath = fIdx >= 0 ? args[fIdx + 1] : null;
  const outDir = oIdx >= 0 ? args[oIdx + 1] : null;

  const gtPath = path.join(caseDir, 'ground_truth.json');
  if (!fs.existsSync(gtPath)) {
    console.error(`找不到 ${gtPath}`);
    process.exit(2);
  }
  const gtMeta = JSON.parse(fs.readFileSync(gtPath, 'utf8'));

  let findings = { findings: [] };
  let findingsMeta = null;
  if (findingsPath) {
    if (!fs.existsSync(findingsPath)) {
      console.error(`找不到 ${findingsPath}`);
      process.exit(2);
    }
    const raw = JSON.parse(fs.readFileSync(findingsPath, 'utf8'));
    findings = raw;
    findingsMeta = { model: raw.model, version: raw.version, generatedAt: raw.generatedAt };
  }

  const result = evaluate(gtMeta, findings);
  const md = buildMarkdown({ caseId: gtMeta.caseId }, gtMeta, result, findingsMeta);

  if (outDir) {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'report.md'), md, 'utf8');
    fs.writeFileSync(
      path.join(outDir, 'result.json'),
      JSON.stringify(
        { caseId: gtMeta.caseId, counts: result.counts, metrics: result.metrics,
          byCategory: result.byCategory, missedBySeverity: result.missedBySeverity },
        null, 2
      ),
      'utf8'
    );
    console.error(`已写入 ${outDir}/report.md 与 result.json`);
  } else {
    console.log(md);
  }

  // 机器可读的退出码：非法记录存在时返回 1，便于 CI 拦截
  process.exit(result.counts.invalid > 0 ? 1 : 0);
}

if (require.main === module) main();

module.exports = { buildMarkdown };
