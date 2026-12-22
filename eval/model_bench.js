#!/usr/bin/env node
'use strict';

// 多厂商横向评测 —— 同一版本代码、同一份手册、同一套提示词，只换模型。
//
// 【为什么需要】
// 赛事的"模型兼容性"加分项要求同一版本作品横向实测多家厂商。此前这一项卡在
// 没有多家密钥；实测发现阿里云百炼同一个 key 托管了 DeepSeek / 通义 / 智谱 /
// Kimi 等多家模型，正好可以真实横向比。
//
// 【指标设计：为什么不用"接受参数数"排名】
// 接受数多不等于抽得对 —— 多报几条无害的封装尺寸参数也能把数字撑上去，
// 而规则真正依赖的只有两个：
//   pin_function_*          驱动/接收方向（决定是否成对检查）
//   input_voltage_abs_max   接收引脚电压上限（决定是否越限）
// 抽不到这两个，跨电压域规则就会退化成"依据不足"，等于该模型对本项目无用。
// 因此主指标是「规则可用性」，接受数只作为辅助参考。
//
// 【抽取不幂等】
// temperature=0 下同一份手册两次运行结果仍可能不同（已实测）。
// 因此本脚本每次运行都会把产物落盘，报告里的数字绑定到那一份快照，
// 不允许"跑一次报一次"式地挑选好看的数字。
//
// 用法：
//   node eval/model_bench.js <case-dir> --designator D1,U3,U4
//   node eval/model_bench.js <case-dir> --designator D1,U3,U4 --models deepseek-v4.1-flash-1017,glm-5.4
//   node eval/model_bench.js <case-dir> --repeat 2      同一模型跑两遍看稳定性
//
// 输出：eval/bench/<timestamp>.json 与同目录 latest.md

const fs = require('fs');
const path = require('path');

const { classify } = require('../src/engine/classify');
const { pdfToPages } = require('../src/datasheet/totext');
const { extractFromPages } = require('../src/datasheet/extract');
const llm = require('../src/llm/provider');

const REPO = path.resolve(__dirname, '..');

// 默认参评模型：百炼托管的四家不同厂商。
// 选取原则是"厂商不同"而非"最强"—— 横向评测比的是厂商差异，
// 同一厂商的多个型号放进来只会稀释对比。
const DEFAULT_MODELS = [
  'deepseek-v4.1-flash-1017',
  'qwen3.8-flash',
  'glm-5.4',
  'kimi-k3',
];

// 规则真正消费的参数。抽不到这些，规则无法给出 confirmed 结论。
const RULE_CRITICAL = {
  input_voltage_abs_max: '接收引脚电压上限（判定是否越限）',
  pin_function: '引脚功能（判定驱动/接收方向）',
};

// ---------- 参数解析 ----------
const argv = process.argv.slice(2);
const VALUE_OPTS = new Set(['--designator', '--models', '--repeat', '--max-tokens', '--cache', '--label']);
const FLAG_OPTS = new Set(['--no-fetch']);

const opts = {};
const positional = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (VALUE_OPTS.has(a)) {
    if (i + 1 >= argv.length) {
      console.error(`选项 ${a} 缺少取值`);
      process.exit(2);
    }
    opts[a] = argv[++i];
  } else if (FLAG_OPTS.has(a)) {
    opts[a] = true;
  } else if (a.startsWith('--')) {
    console.error(`未知选项 ${a}`);
    process.exit(2);
  } else {
    positional.push(a);
  }
}
const opt = (n) => (opts[n] === undefined ? null : opts[n]);

const caseDir = positional[0];
if (!caseDir) {
  console.error('用法: node eval/model_bench.js <case-dir> --designator <list> [--models <list>] [--repeat <n>]');
  process.exit(2);
}

const onlyDesignator = (opt('--designator') || '').split(',').map((s) => s.trim()).filter(Boolean);
const models = opt('--models')
  ? opt('--models').split(',').map((s) => s.trim()).filter(Boolean)
  : DEFAULT_MODELS;
const repeat = Number(opt('--repeat') || 1);
const maxTokens = opt('--max-tokens') ? Number(opt('--max-tokens')) : null;
const cacheDir = opt('--cache') || path.join(REPO, '.cache', 'pdfs');
const label = opt('--label') || '';

// ---------- 读拓扑与缓存 ----------
const topo = JSON.parse(fs.readFileSync(path.join(caseDir, 'topology.json'), 'utf8'));

function cacheNameFor(c) {
  const safe = String(c.designator).replace(/[^A-Za-z0-9_-]/g, '_');
  const base = String(c.datasheet).split('/').pop() || 'datasheet.pdf';
  return `${safe}_${base.replace(/[^A-Za-z0-9._-]/g, '_')}`;
}

const targets = [];
for (const c of topo.components) {
  if (!c.datasheet) continue;
  if (onlyDesignator.length && !onlyDesignator.includes(c.designator)) continue;
  const pdfPath = path.join(cacheDir, cacheNameFor(c));
  if (!fs.existsSync(pdfPath)) {
    console.error(`缺少缓存 PDF：${pdfPath}（本脚本不联网，请先用 extract_datasheets.js 下载）`);
    process.exit(2);
  }
  targets.push({ ...c, klass: classify(c.designator, c.props || {}), pdfPath });
}

if (!targets.length) {
  console.error('没有符合条件的器件');
  process.exit(2);
}

// 手册文本只解析一次：横向评测必须保证各家看到完全相同的输入。
const pagesByDesignator = new Map();
for (const t of targets) {
  const r = pdfToPages(t.pdfPath);
  pagesByDesignator.set(t.designator, r.pages);
}

console.log(`案例: ${caseDir}`);
console.log(`器件: ${targets.map((t) => `${t.designator}(${t.deviceName},${t.pages || pagesByDesignator.get(t.designator).length}页)`).join(' ')}`);
console.log(`模型: ${models.join(', ')}`);
console.log(`重复: ${repeat} 次`);
console.log('');

// ---------- 指标计算 ----------
// 分两层，不可混用：
//
// 【层 1：规则可用性】只对"有信号输入引脚"的器件有意义。
//   cross_domain 规则要的是驱动方向 + 接收引脚电压上限，缺一个就退化成"依据不足"。
//   二极管/电阻这类不接收信号的器件本来就没有 input_voltage_abs_max，
//   把它们算进这一层会得到一个虚假的"不可用"——那是指标误用，不是模型问题。
//   适用性按拓扑判定（引脚名是否像信号输入），不按器件类别硬编码，
//   否则换一块板就要改脚本。
//
// 【层 2：额定值覆盖】对所有器件有意义。
//   本项目定位是"跨手册电气安全裕量审查"，abs_max 级额定值是安全裕量的基础数据。
//   哪怕当前只有一条规则消费它，抽取覆盖率本身也是核心指标。

// 这三组正则必须与 src/engine/rules/cross_domain.js 保持一致，
// 否则评测指标和规则实际行为会脱节 —— 评测说"方向已判定"，规则却判成 unknown。
// 极性后缀（IN1+ / VCC-）必须放行：运放是跨电压域最典型的受检器件，
// 早期版本用 `$` 挡掉了尾部极性符号，导致 TL072 四个输入引脚全部判不出方向。
const POLARITY_SUFFIX = '(?:[+-]|_?[PN])?';
const PIN_NAME_RECEIVER = new RegExp(
  `^(?:IN|VI|I\\d*|DIN|D\\d*|RX|CLKIN|EN|CE|CS|SDA|SCL)\\d*${POLARITY_SUFFIX}$`,
  'i'
);
const PIN_NAME_DRIVER = new RegExp(
  `^(?:OUT|VO|Q\\d*|DOUT|D\\d*|TX|CLKOUT|DRV)\\d*${POLARITY_SUFFIX}$`,
  'i'
);
const PIN_NAME_POWER = new RegExp(
  `^(?:VCC|VDD|VSS|VEE|VCAP|AVCC|DVCC|VBAT|VIN|VOUT|GND|AGND|PGND|DGND|V\\+|V-)${POLARITY_SUFFIX}$`,
  'i'
);

function evaluate(accepted, designator, topo2) {
  const params = accepted.map((a) => a.param);
  const pins = topo2.pins.filter((p) => p.designator === designator);

  // 该器件是否有信号输入引脚 —— 决定层 1 是否适用
  const signalInPins = pins.filter((p) => PIN_NAME_RECEIVER.test(String(p.pinName || '').trim()));
  const ruleApplicable = signalInPins.length > 0;

  const absMaxInput = accepted.filter(
    (a) => a.param === 'input_voltage_abs_max' && a.parameterClass === 'abs_max'
  );
  const pinFuncs = accepted.filter((a) => a.param === 'pin_function');

  // 引脚名本身能判出方向的引脚数（与 cross_domain.js 的 pinFunction 回退逻辑一致）
  let knownByName = 0;
  for (const p of pins) {
    const n = String(p.pinName || '').trim();
    if (PIN_NAME_DRIVER.test(n) || PIN_NAME_RECEIVER.test(n) || PIN_NAME_POWER.test(n)) knownByName++;
  }

  // 手册补上的方向 = 手册给了功能、而引脚名判不出的引脚
  const improvedPins = pinFuncs.filter((a) => {
    const pin = pins.find((p) => String(p.pinNumber) === String(a.pin));
    const n = String((pin && pin.pinName) || '').trim();
    return !(PIN_NAME_DRIVER.test(n) || PIN_NAME_RECEIVER.test(n) || PIN_NAME_POWER.test(n));
  }).length;

  // 层 2：abs_max 级额定值
  const absMaxParams = accepted.filter((a) => a.parameterClass === 'abs_max');

  return {
    acceptedCount: accepted.length,
    paramNames: params,
    // 层 1
    ruleApplicable,
    signalInPinCount: signalInPins.length,
    hasAbsMaxInput: absMaxInput.length > 0,
    absMaxInputValue: absMaxInput.length ? absMaxInput[0].max : null,
    pinFuncCount: pinFuncs.length,
    totalPins: pins.length,
    knownByNameOnly: knownByName,
    improvedPins,
    // 不适用时为 null，报告里显示"—"而不是"否" —— 避免把指标误用读成模型缺陷
    ruleUsable: ruleApplicable ? absMaxInput.length > 0 && pinFuncs.length > 0 : null,
    // 层 2
    absMaxCount: absMaxParams.length,
    absMaxNames: absMaxParams.map((a) => a.param).sort(),
  };
}

// ---------- 主流程 ----------
(async () => {
  const runs = [];

  // 增量落盘：每跑完一个器件就把快照写一次。
  //
  // 【为什么必须】
  // 4 家 × 3 器件 × 2 轮 = 24 次调用，每次 100–150 秒（U3 有 30 页还会分块），
  // 单次任务实测超过 40 分钟。若只在全部跑完后写盘，中途中断就全部白跑 ——
  // 而中断恰恰是常态：超时、额度耗尽、手动 Ctrl-C。
  // 增量落盘让任何时刻被中断都能拿到已完成部分，且产物如实标注是否完整。
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const outDir = path.join(REPO, 'eval', 'bench');
  fs.mkdirSync(outDir, { recursive: true });
  const outJson = path.join(outDir, `${stamp}${label ? `-${label}` : ''}.json`);

  function flush(complete) {
    fs.writeFileSync(
      outJson,
      JSON.stringify(
        {
          schema: 'jlceda-model-bench/1',
          at: new Date().toISOString(),
          caseDir,
          models,
          repeat,
          // 中断的产物必须自报未完成，否则会被当成完整评测引用
          complete,
          completedRuns: runs.length,
          totalRuns: models.length * repeat * targets.length,
          note: '抽取不幂等：同一模型重跑结果可能不同，数字绑定到本快照',
          runs,
        },
        null,
        2
      ) + '\n'
    );
  }

  for (const model of models) {
    for (let r = 1; r <= repeat; r++) {
      for (const t of targets) {
        const pages = pagesByDesignator.get(t.designator);
        const tag = `${model} 第${r}轮 ${t.designator}`;
        process.stdout.write(`  ${tag.padEnd(46)} ... `);
        const t0 = Date.now();

        let ex;
        try {
          ex = await extractFromPages(
            {
              designator: t.designator,
              deviceName: t.deviceName,
              manufacturer: t.manufacturer,
              manufacturerPart: t.manufacturerPart,
              pages,
            },
            // provider 固定 qwen（百炼端点），实际厂商由 vendorForModel 按模型族判定
            { provider: 'qwen', model, maxTokens, timeoutMs: 600000, retries: 1 }
          );
        } catch (e) {
          console.log(`失败：${e.message.split('\n')[0].slice(0, 100)}`);
          runs.push({
            model, round: r, designator: t.designator, deviceName: t.deviceName,
            failed: true, error: e.message.split('\n')[0].slice(0, 300),
          });
          flush(false);
          continue;
        }

        const elapsedMs = Date.now() - t0;
        const m = evaluate(ex.accepted, t.designator, topo);
        const vendor = ex.meta.vendor || llm.vendorForModel(model, llm.REGISTRY.qwen.baseURL, '?');

        runs.push({
          model,
          vendor,
          round: r,
          designator: t.designator,
          deviceName: t.deviceName,
          klass: t.klass,
          pages: pages.length,
          failed: false,
          elapsedMs,
          ...m,
          rawParamCount: ex.meta.rawParamCount,
          rejectedCount: ex.rejected.length,
          rejected: ex.rejected.map((x) => ({ reason: x.reason, raw: x.raw })),
          finishReason: ex.meta.finishReason || null,
          usage: ex.meta.usage || null,
          accepted: ex.accepted,
        });

        // 每完成一个器件立即落盘 —— 中断时已完成部分不丢
        flush(false);

        const usableTxt = m.ruleUsable === null ? '—(不适用)' : m.ruleUsable ? 'Y' : 'N';
        console.log(
          `接受 ${String(m.acceptedCount).padStart(2)} 拒绝 ${String(ex.rejected.length).padStart(2)} ` +
            `| absMax ${String(m.absMaxCount).padStart(2)} 条 | pinFunc ${m.pinFuncCount}/${m.totalPins} ` +
            `(补 ${m.improvedPins}) | 规则可用 ${usableTxt} | ${(elapsedMs / 1000).toFixed(1)}s`
        );
      }
    }
  }

  // ---------- 写盘 ----------
  flush(true);

  // ---------- 报告 ----------
  const md = buildReport(runs, models, targets, repeat);
  const outMd = path.join(outDir, `${stamp}${label ? `-${label}` : ''}.md`);
  fs.writeFileSync(outMd, md);
  fs.writeFileSync(path.join(outDir, 'latest.md'), md);

  console.log('');
  console.log(`已写入 ${path.relative(REPO, outJson)}`);
  console.log(`已写入 ${path.relative(REPO, outMd)}`);
  console.log('');
  console.log(md);
})().catch((e) => {
  console.error(`致命错误：${e && e.stack ? e.stack : e}`);
  process.exit(1);
});

// ---------- 报告生成 ----------
function buildReport(runs, modelList, targetList, repeatN) {
  const L = [];
  L.push('# 多厂商横向评测');
  L.push('');
  L.push(`- 案例：\`${caseDir}\``);
  L.push(`- 器件：${targetList.map((t) => `${t.designator}（${t.deviceName}）`).join('、')}`);
  L.push(`- 每家重复 ${repeatN} 次`);
  L.push(`- 生成时间：${new Date().toISOString()}`);
  L.push('');
  L.push('> 抽取不幂等（temperature=0 下实测仍有波动），本表数字绑定到当次快照。');
  L.push('> 横向评测必须固定同一份产物再比引擎，不能每次重抽。');
  L.push('');

  // 主表：规则可用性
  L.push('## 层 1：规则可用性（主指标）');
  L.push('');
  L.push('`cross_domain` 规则只消费两个参数：`input_voltage_abs_max`（判定是否越限）与');
  L.push('`pin_function_*`（判定驱动方向）。缺一个，规则就退化成"依据不足"。');
  L.push('');
  L.push('**只对有信号输入引脚的器件统计。** 二极管、电阻这类不接收信号的器件本来就没有');
  L.push('`input_voltage_abs_max`，算进这一层会得到虚假的"不可用"——那是指标误用，不是模型问题，');
  L.push('故标"—（不适用）"。适用性按拓扑引脚名判定，不按器件类别硬编码。');
  L.push('');
  L.push('| 模型 | 厂商 | 器件 | abs_max 输入上限 | 引脚功能 | 手册补上的方向 | 规则可用 |');
  L.push('| --- | --- | --- | --- | --- | --- | --- |');
  for (const r of runs) {
    if (r.failed) {
      L.push(`| \`${r.model}\` | - | ${r.designator} | 调用失败 | - | - | **否** |`);
      continue;
    }
    const usable =
      r.ruleUsable === null ? '—（不适用）' : r.ruleUsable ? '是' : '**否**';
    const absTxt = r.hasAbsMaxInput
      ? `有（${r.absMaxInputValue}V）`
      : r.ruleApplicable
      ? '**无**'
      : '—';
    L.push(
      `| \`${r.model}\` | ${r.vendor} | ${r.designator} | ${absTxt} ` +
        `| ${r.pinFuncCount}/${r.totalPins} | ${r.improvedPins} | ${usable} |`
    );
  }
  L.push('');

  // 层 2：额定值覆盖
  L.push('## 层 2：额定值覆盖（对所有器件）');
  L.push('');
  L.push('本项目定位是"跨手册电气安全裕量审查"，`abs_max` 级额定值是安全裕量的基础数据。');
  L.push('哪怕当前只有一条规则消费它，抽取覆盖率本身也是核心指标 —— 后续规则都建在它上面。');
  L.push('');
  L.push('| 模型 | 器件 | abs_max 条数 | 抽到的额定值 |');
  L.push('| --- | --- | --- | --- |');
  for (const r of runs) {
    if (r.failed) continue;
    L.push(
      `| \`${r.model}\` | ${r.designator} | ${r.absMaxCount} | ${r.absMaxNames.join(', ') || '(无)'} |`
    );
  }
  L.push('');

  // 汇总
  L.push('## 按模型汇总');
  L.push('');
  L.push('| 模型 | 厂商 | 规则可用器件 | abs_max 合计 | 接受参数合计 | 拒绝合计 | 平均耗时 |');
  L.push('| --- | --- | --- | --- | --- | --- | --- |');
  for (const model of modelList) {
    const rs = runs.filter((r) => r.model === model);
    const ok = rs.filter((r) => !r.failed);
    // 只在适用的器件里算规则可用性，分母是适用器件数而非全部
    const applicable = ok.filter((r) => r.ruleApplicable);
    const usable = applicable.filter((r) => r.ruleUsable).length;
    const absTotal = ok.reduce((s, r) => s + r.absMaxCount, 0);
    const acc = ok.reduce((s, r) => s + r.acceptedCount, 0);
    const rej = ok.reduce((s, r) => s + r.rejectedCount, 0);
    const avg = ok.length ? ok.reduce((s, r) => s + r.elapsedMs, 0) / ok.length / 1000 : 0;
    const vendor = ok.length ? ok[0].vendor : '-';
    const usableTxt = applicable.length ? `${usable}/${applicable.length}` : '—（无适用器件）';
    L.push(
      `| \`${model}\` | ${vendor} | ${usableTxt} | ${absTotal} | ${acc} | ${rej} | ${avg.toFixed(1)}s |`
    );
  }
  L.push('');

  // 拒绝原因分布
  L.push('## 拒绝原因分布');
  L.push('');
  L.push('拒绝是校验器在起作用，不等于模型差。逐条核实过才敢下结论。');
  L.push('');
  const reasonsByModel = new Map();
  for (const r of runs) {
    if (r.failed) continue;
    const m = reasonsByModel.get(r.model) || new Map();
    for (const x of r.rejected) {
      const k = x.reason.replace(/"[^"]*"/g, '"…"').replace(/\d+/g, 'N').slice(0, 100);
      m.set(k, (m.get(k) || 0) + 1);
    }
    reasonsByModel.set(r.model, m);
  }
  for (const model of modelList) {
    const m = reasonsByModel.get(model);
    if (!m || !m.size) continue;
    L.push(`### \`${model}\``);
    L.push('');
    for (const [k, n] of [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10)) {
      L.push(`- ${n}× ${k}`);
    }
    L.push('');
  }

  // 失败详情
  const failed = runs.filter((r) => r.failed);
  if (failed.length) {
    L.push('## 调用失败');
    L.push('');
    for (const r of failed) L.push(`- \`${r.model}\` / ${r.designator}：${r.error}`);
    L.push('');
  }

  // 参数明细
  L.push('## 各家抽到的参数明细');
  L.push('');
  for (const model of modelList) {
    for (const t of targetList) {
      const r = runs.find((x) => x.model === model && x.designator === t.designator);
      if (!r || r.failed) continue;
      L.push(`- \`${model}\` / ${t.designator}（${r.acceptedCount} 条）：${r.paramNames.sort().join(', ') || '(无)'}`);
    }
  }
  L.push('');
  return L.join('\n');
}
