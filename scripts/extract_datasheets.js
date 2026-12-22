#!/usr/bin/env node
'use strict';

// 手册参数抽取 CLI —— 把「下载手册 → 分页文本 → 模型抽取 → 机器校验 → datasheets.json」
// 串成一条可复现的命令。
//
// 用法：
//   node scripts/extract_datasheets.js <case-dir> [选项]
//
// 选项：
//   --provider <name>     模型厂商（默认 deepseek；见 src/llm/provider.js 的 REGISTRY）
//   --model <id>          覆盖该厂商的默认模型
//   --designator <list>   只抽取指定位号，逗号分隔（如 D1,U3）
//   --klass <list>        只抽取指定类别，逗号分隔（如 ic,diode,transistor）
//   --out <path>          输出文件（默认 <case-dir>/datasheets.json）
//   --cache <dir>         PDF 缓存目录（默认 <repo>/.cache/pdfs）
//   --no-fetch            不下载，只用缓存里已有的 PDF
//   --force               覆盖已有输出文件（默认是合并）
//   --max-chars <n>       单次送入模型的手册字符上限（默认 120000）
//   --max-tokens <n>      单次调用的输出 token 上限（默认 16384）。
//                         推理模型会先消耗 token 思考，预算太小会导致正文为空、
//                         finish_reason=length，表现为"一个参数都没抽到"。
//   --list-providers      列出可用厂商与密钥配置状态后退出
//
// 密钥：只从环境变量读，见 --list-providers 的输出。仓库里不出现任何密钥。
//
// 【为什么输出必须记录 generatedBy】
// 多厂商横向评测要求「同一版本作品、同一组样例」跑多家。若产物里不写是谁抽的，
// 一份 mock 桩跑出来的结果可能被误当成真实模型的实测数据。

const fs = require('fs');
const path = require('path');

const { classify, DATASHEET_PRIORITY } = require('../src/engine/classify');
const { pdfToPages } = require('../src/datasheet/totext');
const { extractFromPages, toDatasheetEntry } = require('../src/datasheet/extract');
const llm = require('../src/llm/provider');

const REPO = path.resolve(__dirname, '..');

// ---------- 参数解析 ----------
const argv = process.argv.slice(2);

// 带值的选项；解析时跳过它们后面的那个值，剩下的第一个裸参数就是 case 目录。
const VALUE_OPTS = new Set(['--provider', '--model', '--designator', '--klass', '--out', '--cache', '--max-chars', '--max-tokens']);
const FLAG_OPTS = new Set(['--no-fetch', '--force', '--list-providers']);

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

const opt = (name) => (opts[name] === undefined ? null : opts[name]);
const flag = (name) => opts[name] === true;

if (flag('--list-providers')) {
  console.log('可用模型厂商：');
  console.log('');
  console.log('  ' + '名称'.padEnd(14) + '厂商'.padEnd(22) + '环境变量'.padEnd(22) + '状态');
  for (const p of llm.listProviders()) {
    const key = p.envKey || '(无需密钥)';
    const st = p.envKey ? (p.configured ? '已配置' : '未配置') : '可用';
    console.log('  ' + p.name.padEnd(14) + p.vendor.padEnd(22) + key.padEnd(22) + st);
  }
  console.log('');
  console.log('设置密钥（Git Bash）：export DEEPSEEK_API_KEY="你的密钥"');
  process.exit(0);
}

const caseDir = positional[0];
if (!caseDir) {
  console.error('用法: node scripts/extract_datasheets.js <case-dir> [选项]');
  console.error('      node scripts/extract_datasheets.js --list-providers');
  process.exit(2);
}

const provider = opt('--provider') || 'deepseek';
const model = opt('--model') || null;
const outPath = opt('--out') || path.join(caseDir, 'datasheets.json');
const cacheDir = opt('--cache') || path.join(REPO, '.cache', 'pdfs');
const maxChars = Number(opt('--max-chars') || 120000);
const maxTokens = opt('--max-tokens') ? Number(opt('--max-tokens')) : null;
const noFetch = flag('--no-fetch');
const force = flag('--force');
const onlyDesignator = opt('--designator') ? opt('--designator').split(',').map((s) => s.trim()) : null;
const onlyKlass = opt('--klass') ? opt('--klass').split(',').map((s) => s.trim()) : null;

// ---------- 读拓扑 ----------
const topoPath = path.join(caseDir, 'topology.json');
if (!fs.existsSync(topoPath)) {
  console.error(`找不到 ${topoPath}`);
  process.exit(2);
}
const topo = JSON.parse(fs.readFileSync(topoPath, 'utf8'));

// ---------- 选器件 ----------
const targets = [];
for (const c of topo.components) {
  if (!c.datasheet) continue;
  if (onlyDesignator && !onlyDesignator.includes(c.designator)) continue;
  const klass = classify(c.designator, c.props || {});
  if (onlyKlass && !onlyKlass.includes(klass)) continue;
  targets.push({ ...c, klass });
}

if (!targets.length) {
  console.error('没有符合条件的器件（需带 datasheet 链接，且通过 --designator/--klass 过滤）');
  process.exit(2);
}

// 优先抽真正缺 abs_max 的类别（IC / 晶体管 / 二极管），其余排在后面
targets.sort((a, b) => {
  const ia = DATASHEET_PRIORITY.indexOf(a.klass);
  const ib = DATASHEET_PRIORITY.indexOf(b.klass);
  return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
});

console.log(`案例目录: ${caseDir}`);
console.log(`模型厂商: ${provider}${model ? `（模型 ${model}）` : ''}`);
console.log(`待抽器件: ${targets.length} 个`);
console.log('');

// ---------- 下载 ----------
function cacheNameFor(c) {
  const safe = String(c.designator).replace(/[^A-Za-z0-9_-]/g, '_');
  const url = String(c.datasheet);
  const base = url.split('/').pop() || 'datasheet.pdf';
  return `${safe}_${base.replace(/[^A-Za-z0-9._-]/g, '_')}`;
}

async function fetchPdf(c) {
  const dest = path.join(cacheDir, cacheNameFor(c));
  if (fs.existsSync(dest) && fs.statSync(dest).size > 0) {
    return { path: dest, cached: true };
  }
  if (noFetch) return { path: null, cached: false, reason: '缓存中无该 PDF，且指定了 --no-fetch' };

  fs.mkdirSync(cacheDir, { recursive: true });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 120000);
  try {
    const res = await fetch(c.datasheet, {
      signal: ctrl.signal,
      headers: { 'User-Agent': 'jlceda-safety-review-agent/1.0 (datasheet fetch)' },
    });
    if (!res.ok) return { path: null, cached: false, reason: `HTTP ${res.status}` };
    const buf = Buffer.from(await res.arrayBuffer());
    // 校验确实是 PDF，避免把错误页当手册存下来
    if (buf.length < 1000 || buf.slice(0, 5).toString('latin1') !== '%PDF-') {
      return { path: null, cached: false, reason: '下载内容不是 PDF' };
    }
    fs.writeFileSync(dest, buf);
    return { path: dest, cached: false };
  } catch (e) {
    return { path: null, cached: false, reason: e && e.name === 'AbortError' ? '下载超时' : String(e && e.message ? e.message : e) };
  } finally {
    clearTimeout(timer);
  }
}

// ---------- 主流程 ----------
(async () => {
  const result = {
    schema: 'jlceda-datasheets/1',
    generatedBy: {
      provider,
      // vendor 由实际模型族决定，不能直接取 REGISTRY[provider].vendor：
      // 百炼同一端点托管多家模型，用 --provider qwen --model glm-5.4 时
      // 直接取会把智谱的模型记成"通义千问"，横向评测的厂商维度就是假的。
      vendor: llm.vendorForModel(
        model || (llm.REGISTRY[provider] || {}).defaultModel,
        (llm.REGISTRY[provider] || {}).baseURL,
        (llm.REGISTRY[provider] || {}).vendor || provider
      ),
      model: model || (llm.REGISTRY[provider] || {}).defaultModel || null,
      at: new Date().toISOString(),
      tool: 'scripts/extract_datasheets.js',
    },
    components: {},
    rejected: [],
    skipped: [],
  };

  let totalAccepted = 0;

  for (const c of targets) {
    const label = `${c.designator}（${c.deviceName || '?'}，${c.klass}）`;
    process.stdout.write(`  ${label} ... `);

    const pdf = await fetchPdf(c);
    if (!pdf.path) {
      console.log(`跳过：${pdf.reason}`);
      result.skipped.push({ designator: c.designator, reason: pdf.reason });
      continue;
    }

    let pages;
    try {
      const r = pdfToPages(pdf.path);
      pages = r.pages;
    } catch (e) {
      console.log(`跳过：PDF 抽取失败 —— ${e.message.split('\n')[0]}`);
      result.skipped.push({ designator: c.designator, reason: `PDF 抽取失败：${e.message.split('\n')[0]}` });
      continue;
    }

    let ex;
    try {
      ex = await extractFromPages(
        {
          designator: c.designator,
          deviceName: c.deviceName,
          manufacturer: c.manufacturer,
          manufacturerPart: c.manufacturerPart,
          pages,
        },
        { provider, model, maxChars, maxTokens }
      );
    } catch (e) {
      console.log(`失败：${e.message.split('\n')[0]}`);
      result.skipped.push({ designator: c.designator, reason: `模型调用失败：${e.message.split('\n')[0]}` });
      continue;
    }

    if (ex.accepted.length) {
      result.components[c.designator] = {
        parameters: toDatasheetEntry(ex.accepted, {
          designator: c.designator,
          deviceName: c.deviceName,
        }),
      };
      totalAccepted += ex.accepted.length;
    }
    for (const r of ex.rejected) {
      result.rejected.push({ designator: c.designator, reason: r.reason, raw: r.raw });
    }

    console.log(
      `${pages.length} 页 → 接受 ${ex.accepted.length}，拒绝 ${ex.rejected.length}` +
        (ex.accepted.length ? `（${ex.accepted.map((p) => p.param).join(', ')}）` : '')
    );
  }

  // ---------- 写出 ----------
  let final = result;
  if (!force && fs.existsSync(outPath)) {
    // 合并：保留已有器件条目，本次结果覆盖同名器件
    try {
      const prev = JSON.parse(fs.readFileSync(outPath, 'utf8'));
      final = {
        ...result,
        components: { ...(prev.components || {}), ...result.components },
        rejected: [...(prev.rejected || []), ...result.rejected],
        skipped: [...(prev.skipped || []), ...result.skipped],
      };
    } catch (e) {
      // 旧文件损坏则直接覆盖
    }
  }

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(final, null, 2) + '\n');

  console.log('');
  console.log(`接受参数 ${totalAccepted} 条，拒绝 ${result.rejected.length} 条，跳过器件 ${result.skipped.length} 个`);
  console.log(`已写入 ${outPath}`);
  if (result.rejected.length) {
    console.log('');
    console.log('被拒绝的原因（按条数）：');
    const byReason = new Map();
    for (const r of result.rejected) {
      const k = r.reason.replace(/"[^"]*"/g, '"…"').slice(0, 90);
      byReason.set(k, (byReason.get(k) || 0) + 1);
    }
    for (const [k, n] of [...byReason].sort((a, b) => b[1] - a[1]).slice(0, 8)) {
      console.log(`  ${String(n).padStart(3)}  ${k}`);
    }
  }
  if (provider === 'mock') {
    console.log('');
    console.log('注意：本次使用离线桩（mock），未调用真实模型，产物不可作为实测数据。');
  }
})().catch((e) => {
  console.error(`致命错误：${e && e.stack ? e.stack : e}`);
  process.exit(1);
});
