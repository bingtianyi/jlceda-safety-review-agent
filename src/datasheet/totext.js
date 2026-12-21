'use strict';

// PDF 手册 → 分页文本。
//
// 【为什么必须保留页码】
// 本项目承诺"每条结论可核验到手册页码"。页码不是装饰，是证据链的一环：
// 评审要能翻到那一页确认数值确实存在。因此抽取器不能只要一份平铺文本。
//
// 【工具依赖与可复现性】
// PDF 文本抽取需要外部工具，本模块按以下顺序探测：
//   1. workbuddy-pdf（结构化输出，带 block 级页码，表格可按行还原）—— 首选
//   2. pdftotext（poppler，用换页符切分页）—— 兜底
//   3. 都没有 —— 明确报错，不做降级猜测
//
// 抽取结果（datasheets.json）会提交进仓库，其中带 verbatim 原文片段与页码。
// 因此评审复现 LLM 抽取环节时不需要 PDF 工具；只有"从头重新抽取"才需要。
// 完整手册正文不提交进仓库 —— 那是厂商的版权内容，且本项目只需要参数与出处。

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

// ---------- 工具探测 ----------
const CANDIDATES = [
  {
    name: 'workbuddy-pdf',
    // 先找 PATH，再找 WorkBuddy 的固定安装位置
    paths: [
      'workbuddy-pdf',
      path.join(
        process.env.USERPROFILE || process.env.HOME || '',
        '.workbuddy',
        'external-packages',
        'pdf-cli',
        'workbuddy-pdf.exe'
      ),
    ],
  },
  { name: 'pdftotext', paths: ['pdftotext'] },
];

function probeTools() {
  const found = [];
  for (const c of CANDIDATES) {
    for (const p of c.paths) {
      try {
        execFileSync(p, ['--help'], { stdio: 'ignore', timeout: 20000 });
        found.push({ name: c.name, bin: p });
        break;
      } catch (e) {
        // 该路径不可用，试下一个
      }
    }
  }
  return found;
}

// ---------- 结构化输出 → 分页文本 ----------
function paraText(p) {
  return typeof p.text === 'string' ? p.text.trim() : '';
}

function parasText(paragraphs) {
  if (!Array.isArray(paragraphs)) return '';
  return paragraphs.map(paraText).filter(Boolean).join(' ');
}

// 表格按行还原成 "列1 | 列2 | 列3"。
// 平铺文本会把"符号 参数 值 单位"挤成一串，模型容易把相邻列配错；
// 按行渲染保留了列对应关系，抽取准确率明显更好。
//
// 【MIN/MAX 合并列必须拆开】
// 实测 TI NE555 手册：Absolute Maximum Ratings 表的表头是 "MIN MAX"，
// PDF 结构化输出把这两列并成了一个单元格，值形如 "4.5 16"、"-65 150"。
// 不拆的话，模型只能照抄 "4.5 16"，而 parseRange 不认无分隔符的两个数，
// 于是所有区间型参数（工作电压、存储温度）被系统性拒掉 ——
// 表现为"引擎诚实地说依据不足"，实际是文本层把可读的值弄丢了。
//
// 拆成两列后文本变成 "4.5 | 16 | V"，归一化回查仍然成立：
// normalize() 会去掉空白与竖线，"4.5 16" 与 "4.5 | 16" 归一化后都是 "4.516"，
// 因此"原文回查"这道防幻觉校验不受影响。
function isMinMaxHeader(text) {
  return /\bmin\b/i.test(text) && /\bmax\b/i.test(text);
}

// "4.5 16" / "-65 150" / "–40 105" —— 恰好两段、都是纯数字（可带正负号）
function splitMinMax(text) {
  const m = String(text).trim().match(/^([+\-–−]?\d+(?:\.\d+)?)\s+([+\-–−]?\d+(?:\.\d+)?)$/);
  return m ? [m[1], m[2]] : null;
}

function tableToLines(block) {
  const cells = block.cells || [];
  const byRow = new Map();
  for (const c of cells) {
    const t = parasText(c.paragraphs);
    if (!t) continue;
    const r = c.row === undefined ? 0 : c.row;
    if (!byRow.has(r)) byRow.set(r, []);
    byRow.get(r).push({ col: c.column === undefined ? 0 : c.column, text: t });
  }

  // 找出 MIN/MAX 合并列：以最上面那一行为表头，列文本同时含 MIN 与 MAX
  const headerRow = [...byRow.keys()].sort((a, b) => a - b)[0];
  const minMaxCols = new Set();
  if (headerRow !== undefined) {
    for (const cell of byRow.get(headerRow)) {
      if (isMinMaxHeader(cell.text)) minMaxCols.add(cell.col);
    }
  }

  const lines = [];
  for (const r of [...byRow.keys()].sort((a, b) => a - b)) {
    const rowCells = byRow.get(r).sort((a, b) => a.col - b.col);
    const cols = [];
    for (const cell of rowCells) {
      if (minMaxCols.has(cell.col)) {
        const parts = r === headerRow ? ['MIN', 'MAX'] : splitMinMax(cell.text);
        if (parts) {
          cols.push(...parts);
          continue;
        }
      }
      cols.push(cell.text);
    }
    lines.push(cols.join(' | '));
  }
  return lines;
}

function fromStructure(structurePath) {
  const data = JSON.parse(fs.readFileSync(structurePath, 'utf8'));
  const pageMap = new Map(); // page(1-based) -> lines[]

  const push = (page0, line) => {
    if (!line) return;
    const page = (page0 === undefined || page0 === null ? 0 : page0) + 1;
    if (!pageMap.has(page)) pageMap.set(page, []);
    pageMap.get(page).push(line);
  };

  for (const section of data.sections || []) {
    for (const b of section.blocks || []) {
      const pg = b.source && b.source.page !== undefined ? b.source.page : undefined;

      if (b.type === 'paragraph') {
        push(pg, paraText(b));
      } else if (b.type === 'text_box') {
        push(pg, parasText(b.paragraphs));
      } else if (b.type === 'table') {
        for (const line of tableToLines(b)) push(pg, line);
      } else if (b.type === 'vector_group') {
        // 图内的标注文字（如 "Ta=25°C"）常是测试条件的一部分，保留
        for (const lab of b.labels || []) {
          const p = lab.paragraphs && lab.paragraphs[0];
          const lp = p && p.source && p.source.page !== undefined ? p.source.page : pg;
          push(lp, parasText(lab.paragraphs));
        }
      }
    }
  }

  const pages = [...pageMap.keys()]
    .sort((a, b) => a - b)
    .map((p) => ({ page: p, text: pageMap.get(p).join('\n') }));

  return { pages, pageCount: pages.length };
}

// ---------- pdftotext 输出 → 分页文本 ----------
// pdftotext 用换页符（\f）分隔页。
function fromPlainText(text) {
  const chunks = text.split('\f');
  // 末尾常有一个空块，去掉
  while (chunks.length && !chunks[chunks.length - 1].trim()) chunks.pop();
  const pages = chunks.map((t, i) => ({ page: i + 1, text: t.trim() }));
  return { pages, pageCount: pages.length };
}

// ---------- 主入口 ----------
function pdfToPages(pdfPath, opts) {
  const o = opts || {};
  if (!fs.existsSync(pdfPath)) {
    throw new Error(`找不到 PDF：${pdfPath}`);
  }

  const tools = probeTools();
  if (!tools.length) {
    throw new Error(
      '未找到可用的 PDF 文本抽取工具。\n' +
        '本模块需要以下之一：\n' +
        '  - workbuddy-pdf（WorkBuddy 自带）\n' +
        '  - pdftotext（poppler，Windows 可用 choco install poppler）\n' +
        '若只需复现已提交的抽取结果，不需要本步骤 —— 直接用 datasheets/*.json。'
    );
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-text-'));
  const warnings = [];

  try {
    // 优先用结构化输出（页码精确、表格可还原）
    const wb = tools.find((t) => t.name === 'workbuddy-pdf');
    if (wb) {
      const out = path.join(tmpDir, 'structure.json');
      try {
        execFileSync(wb.bin, [pdfPath, out, '--format', 'structure'], {
          stdio: 'ignore',
          timeout: 180000,
        });
        const r = fromStructure(out);
        if (r.pageCount > 0) {
          return { ...r, tool: 'workbuddy-pdf/structure', warnings };
        }
        warnings.push('workbuddy-pdf 结构化输出为空，改用 pdftotext');
      } catch (e) {
        warnings.push(`workbuddy-pdf 失败（${e && e.message ? e.message.slice(0, 120) : e}），改用 pdftotext`);
      }
    }

    const pt = tools.find((t) => t.name === 'pdftotext');
    if (pt) {
      const out = path.join(tmpDir, 'plain.txt');
      execFileSync(pt.bin, ['-layout', pdfPath, out], { stdio: 'ignore', timeout: 180000 });
      const r = fromPlainText(fs.readFileSync(out, 'utf8'));
      if (r.pageCount > 0) {
        warnings.push('使用 pdftotext 平铺文本：表格列对应关系弱于结构化输出，抽取准确率可能下降');
        return { ...r, tool: 'pdftotext', warnings };
      }
    }

    throw new Error('PDF 抽取工具均未产出文本');
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch (e) {
      // 临时目录清理失败不影响结果
    }
  }
}

// ---------- 供提示词使用 ----------
// 把分页文本渲染成带页码标记的整段文本。
// 页码标记用 [[PAGE n]]，模型据此报告出处，抽取器据此校验。
function renderForPrompt(pages, opts) {
  const o = opts || {};
  const maxChars = o.maxChars || 120000;
  const parts = [];
  let total = 0;
  for (const p of pages) {
    const chunk = `[[PAGE ${p.page}]]\n${p.text}`;
    if (total + chunk.length > maxChars) {
      parts.push(`[[TRUNCATED]] 已截断，共 ${pages.length} 页，本提示词只包含前 ${p.page - 1} 页`);
      break;
    }
    parts.push(chunk);
    total += chunk.length;
  }
  return parts.join('\n\n');
}

module.exports = { pdfToPages, renderForPrompt, probeTools, fromStructure, fromPlainText, tableToLines, splitMinMax, isMinMaxHeader };
