'use strict';

// 手册参数抽取器 —— 大模型在本项目中的唯一职责边界。
//
// 【职责边界：模型只抽取，不判定】
//   模型做：读手册 → 找出词表里某个参数的值 → 报告出处与原文
//   模型不做：判断这个值是否构成隐患、换算量级、推断缺失值
//
// 判定仍由 src/engine/rules 里的确定性规则完成。这样做的原因：
// 隐患判定要可复现、可审计；若交给模型，同一工程两次运行结论可能不同，
// "召回率"这个验收指标就失去意义。
//
// 【六道机器校验】任何一道不过，该参数即被拒绝并记入 rejected，不进知识库。
//   1. 词表校验   —— 参数名必须在受控词表内（模型不得自创）
//   2. 类别校验   —— parameterClass 由词表决定，模型无权指定
//   3. 出处自洽   —— 模型声称的章节名必须与词表声明的出处要求相符
//   4. 页内类别   —— 该页正文必须真的含有对应类别的章节关键词
//   5. 原文回查   —— 模型引用的 verbatim 必须真的出现在该页正文里（防幻觉）
//   6. 单位量纲   —— 模型给的单位必须与词表声明的量纲一致（剥离 SI 词头后比对）
//   另加：数值解析 —— 由 parseRange 完成，解析不出即拒绝（模型不做换算）
//
// 第 5 条是防幻觉的核心：模型若编造一个数值，它引用的原文必然不存在于手册中。
// 第 4 条防的是"张冠李戴"：把 Electrical Characteristics 里的值当成绝对最大额定值。
// 第 6 条是实测后补的：模型若把电压参数报成 mA，数值会被解析成 0.1，
//   而词表又把输出单位强制写成 V —— 100V 的额定值变成 0.1V，规则直接漏报。
//   这类错误第 5 条拦不住：原文是真的，只是被配错了单位。

const vocab = require('./vocabulary');
const { parseRange } = require('../engine/knowledge');

// ---------- 文本归一化 ----------
// 手册抽取出的文本间距不可靠（"m A"、"Sy mbol"、换行、竖线），
// 因此回查时把两侧都压成"无空白 + 小写"再比对。
function normalize(s) {
  return String(s == null ? '' : s)
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/[|｜]/g, '');
}

// ---------- 提示词 ----------
function buildSystemPrompt() {
  return [
    '你是电子器件手册参数抽取器。你的唯一任务是：从给定的手册文本中，',
    '找出下方词表里列出的参数值，并报告其出处。',
    '',
    '【硬性规则】',
    '1. 只能输出词表中的参数名。词表之外的参数一律不要输出。',
    '2. parameterClass 由词表决定，你不要自己判断，也不要在输出里填写。',
    '3. 数值必须是手册里的原始写法，不要换算、不要补单位、不要取整。',
    '   例：手册写 "300 mA"，你就输出 value="300"、unit="mA"，不要写成 0.3。',
    '4. verbatim 必须是手册原文的逐字片段（至少 12 个字符），用于机器回查。',
    '   推荐直接引用表格里那一行，例如 "VRRM | Maximum Repetitive Reverse Voltage | 100 | V"。',
    '5. page 必须是 [[PAGE n]] 标记里的 n。',
    '6. section 填该数值所在章节的标题原文，例如 "Absolute Maximum Ratings"。',
    '7. 找不到就输出空数组。绝对不要根据器件型号或常识猜测数值 ——',
    '   猜出来的数值会污染下游的安全判定，比不输出危害大得多。',
    '8. 若同一参数在手册里有多个值（不同测试条件），只输出条件最宽松的那一条，',
    '   并在 conditions 里写明测试条件。',
    '',
    '【受控词表】',
    vocab.renderForPrompt(),
    '',
    '【输出格式】严格 JSON，不要任何解释文字、不要 Markdown 代码块：',
    '{',
    '  "parameters": [',
    '    {',
    '      "param": "词表中的参数名",',
    '      "pin": "引脚号（仅 scope=pin 且确实针对某个引脚时填，否则省略）",',
    '      "value": "手册原始数值字符串",',
    '      "unit": "手册原始单位",',
    '      "page": 2,',
    '      "section": "章节标题原文",',
    '      "verbatim": "手册原文逐字片段",',
    '      "conditions": "测试条件（没有就省略）"',
    '    }',
    '  ]',
    '}',
  ].join('\n');
}

function buildUserPrompt(ctx) {
  return [
    `器件位号：${ctx.designator}`,
    `器件型号：${ctx.deviceName || '(未知)'}`,
    `厂商：${ctx.manufacturer || '(未知)'}`,
    `厂商料号：${ctx.manufacturerPart || '(未知)'}`,
    '',
    '以下是手册全文，页码以 [[PAGE n]] 标记：',
    '',
    ctx.text,
  ].join('\n');
}

// ---------- 解析模型输出 ----------
function parseModelJson(text) {
  let s = String(text || '').trim();
  // 容忍模型把 JSON 包在代码块里
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) s = fence[1].trim();
  // 容忍前后有说明文字：截取第一个 { 到最后一个 }
  const first = s.indexOf('{');
  const last = s.lastIndexOf('}');
  if (first > 0 || (last >= 0 && last < s.length - 1)) {
    if (first >= 0 && last > first) s = s.slice(first, last + 1);
  }
  try {
    return JSON.parse(s);
  } catch (e) {
    throw new Error(`模型输出不是合法 JSON：${s.slice(0, 300)}`);
  }
}

// ---------- 校验 ----------
// 单条校验：返回 { ok:true, value } 或 { ok:false, reason }。
// 刻意做成"纯函数 + 循环"，不用 early-return ——
// 初版在循环里 `return reject(...)`，结果直接返回了整个函数，
// 导致第一条被拒后剩余参数全部不再校验，且返回 undefined。
function checkOne(raw, pageText, pageNorm, pageCount) {
  if (!raw || typeof raw !== 'object') return { ok: false, reason: '不是对象' };
  const param = String(raw.param || '').trim();

  // 校验 1：词表 —— 模型不得自创参数名
  const entry = vocab.getEntry(param);
  if (!entry) {
    return { ok: false, reason: `参数名 "${param}" 不在受控词表中（模型不得自创参数）` };
  }

  // 校验 2：类别由词表决定 —— 模型若给了 parameterClass 且与词表冲突，拒绝
  if (raw.parameterClass && raw.parameterClass !== entry.cls) {
    return {
      ok: false,
      reason: `模型声称 parameterClass=${raw.parameterClass}，与词表规定的 ${entry.cls} 冲突`,
    };
  }

  // 页码
  const page = Number(raw.page);
  if (!Number.isInteger(page) || page < 1) {
    return { ok: false, reason: `page 非法：${JSON.stringify(raw.page)}` };
  }
  if (!pageText.has(page)) {
    return { ok: false, reason: `第 ${page} 页不存在（共 ${pageCount} 页）` };
  }

  // 校验 3a：出处自洽 —— 模型声称的章节必须与该参数声明的出处要求相符。
  // 多数参数按语义类别取关键词；pin_function 这类参数有专属章节（引脚图等），
  // 不能套用 characteristic 的关键词 —— 见 vocabulary.ENTRY_SECTION_KEYWORDS。
  //
  // 【pin_function 的例外：章节白名单只是快速放行路径，不是唯一判据】
  // 引脚表可以印在引脚定义表、功能框图、封装图、乃至任何应用电路图里，
  // 章节名无法穷举。实测 NE555 的引脚表在
  // "APPLICATION INFORMATION > Monostable Operation" 小节内，模型如实报
  // 子章节名就被白名单拒掉 —— 四家模型同一轮集体失败，R1 轮却成功
  // （因为报了顶层章节名）。这不是模型波动，是词表假设过窄。
  //
  // 因此 pin_function 只要章节名**真实存在于该页**即可通过本条，
  // 真正的出处判据下移到校验 5b：引脚号必须出现在原文里。
  const section = String(raw.section || '').trim();
  if (!section) return { ok: false, reason: '缺少 section（无法确认数值出自哪个章节）' };
  const isPinFunction = entry.param === 'pin_function';
  if (!isPinFunction && !vocab.sectionMatchesEntry(section, entry)) {
    return {
      ok: false,
      reason:
        `章节 "${section}" 与词表规定的语义类别 ${entry.cls} 不符` +
        `（${entry.cls} 章节应含关键词：${vocab.keywordsFor(entry).slice(0, 3).join(' / ')}）`,
    };
  }

  // 校验 3b：类别不得歧义 —— 声称的章节若同时命中多个语义类别，
  // 说明模型把两类章节混在一起报，无法确定该值属于哪一类。
  // 这正是"把推荐工作条件当绝对最大额定值"的前兆。
  // 只对按语义类别取词的参数生效：有专属章节的参数（如 pin_function）
  // 不参与额定值判定，不存在"张冠李戴成 abs_max"的风险。
  const hitClasses = vocab.ENTRY_SECTION_KEYWORDS[entry.param]
    ? []
    : Object.keys(vocab.SECTION_KEYWORDS).filter((c) => vocab.sectionMatchesClass(section, c));
  if (hitClasses.length > 1) {
    return {
      ok: false,
      reason: `章节 "${section}" 同时命中多个语义类别（${hitClasses.join(' / ')}），无法确定该值属于哪一类`,
    };
  }

  // 校验 4a：章节须真实存在 —— 声称的章节名必须能在该页正文里找到
  const pageTextStr = pageText.get(page);
  if (!vocab.containsKeyword(pageTextStr, section)) {
    return { ok: false, reason: `模型声称的章节 "${section}" 在第 ${page} 页正文中不存在，判定为编造` };
  }

  // 校验 4b：页内类别 —— 该页正文必须真的含有对应类别的章节关键词。
  // 拦截"从 Electrical Characteristics 里取了个值，却按绝对最大额定值使用"。
  // pin_function 同 3a：章节白名单不穷举，出处由 5b 的引脚号回查保证。
  if (!isPinFunction && !vocab.containsEntryKeyword(pageTextStr, entry)) {
    return {
      ok: false,
      reason: `第 ${page} 页正文中找不到 ${entry.cls} 类章节关键词，无法确认该页确为该类参数的出处`,
    };
  }

  // 校验 5：原文回查 —— 防幻觉的核心
  const verbatim = String(raw.verbatim || '').trim();
  if (verbatim.length < 12) {
    return { ok: false, reason: `verbatim 过短（${verbatim.length} 字符），不足以作为可核验依据` };
  }
  if (!pageNorm.get(page).includes(normalize(verbatim))) {
    return {
      ok: false,
      reason: `verbatim 在第 ${page} 页正文中不存在，判定为编造：${verbatim.slice(0, 80)}`,
    };
  }

  // 校验 5b：引脚号回查 —— pin_function 的出处判据。
  //
  // 声明引脚 N 的功能，原文里必须出现引脚号 N。它比章节名白名单本质：
  // 不依赖章节命名，直接堵住"从无关页面抄一段话报成某个引脚的功能"。
  // 实测在 56 条真实条目（24 条已接受 + 32 条被拒）上 100% 成立，零误伤。
  //
  // 边界：只查引脚号是否出现，不要求它与功能名的相对位置 ——
  // 手册里编号与名称常被排版拆到相邻行（实测 "3\nOUT\tOutput"）。
  if (isPinFunction && vocab.PIN_FUNCTION_REQUIRES_PIN_IN_VERBATIM) {
    const pin = String(raw.pin === undefined || raw.pin === null ? '' : raw.pin).trim();
    if (!pin) {
      return { ok: false, reason: 'pin_function 缺少 pin 号，无法确认是哪个引脚的功能' };
    }
    // 数字边界：pin "1" 不应被 "11" 命中；允许编号前后是空白或标点
    const pinRe = new RegExp(`(^|[^0-9A-Za-z])${pin.replace(/[.*+?^$\${}()|[\]\\]/g, '\\$&')}([^0-9A-Za-z]|$)`);
    if (!pinRe.test(verbatim)) {
      return {
        ok: false,
        reason: `引脚号 ${pin} 未出现在引用的原文中，无法确认该功能属于该引脚：${verbatim.slice(0, 60)}`,
      };
    }
  }

  // 数值与类型
  let parsed = null;
  if (entry.valueType === 'enum') {
    const v = String(raw.value || '').trim().toLowerCase();
    if (!entry.enum.includes(v)) {
      return { ok: false, reason: `枚举值 "${raw.value}" 不在允许集合 {${entry.enum.join('|')}} 内` };
    }
  } else {
    if (raw.value === undefined || raw.value === null || String(raw.value).trim() === '') {
      return { ok: false, reason: '缺少 value' };
    }
    const rawUnit = raw.unit ? String(raw.unit).trim() : '';

    // 校验 6：单位量纲 —— 模型给的单位必须与词表声明的量纲一致（允许 SI 词头）。
    // 不校验的后果：VRRM 报成 "mA" → 解析出 0.1 → 输出单位被词表强制成 "V"，
    // 一个 100V 的额定值变成 0.1V，跨电压域规则直接漏报，且产物看起来完全合法。
    if (!vocab.unitCompatible(rawUnit, entry.unit)) {
      return {
        ok: false,
        reason:
          `单位 "${rawUnit}" 与词表规定的量纲 ${entry.unit} 不符` +
          `（参数 ${param} 是 ${entry.unit} 量纲的量，模型不得改成别的量纲）`,
      };
    }

    // 单位由模型给出，但量级换算由 parseRange 做 —— 模型不参与计算
    const token = `${String(raw.value).trim()}${rawUnit}`;
    parsed = parseRange(token);
    if (!parsed) {
      return {
        ok: false,
        reason: `数值无法解析：${JSON.stringify(raw.value)} + ${JSON.stringify(raw.unit)}`,
      };
    }
  }

  // scope=pin 的参数必须给出引脚号
  const pin = raw.pin === undefined || raw.pin === null || raw.pin === '' ? null : String(raw.pin);
  if (entry.scope === 'pin' && param !== 'pin_function' && !pin) {
    return { ok: false, reason: `参数 ${param} 是引脚级（scope=pin），但未给出 pin` };
  }

  return {
    ok: true,
    value: {
      param,
      parameterClass: entry.cls, // 来自词表，不是模型
      pin,
      value: String(raw.value).trim(),
      unit: entry.unit || (raw.unit ? String(raw.unit).trim() : null),
      rawUnit: raw.unit ? String(raw.unit).trim() : null,
      min: parsed ? parsed.min : null,
      max: parsed ? parsed.max : null,
      page,
      section,
      verbatim,
      conditions: raw.conditions ? String(raw.conditions).trim() : null,
    },
  };
}

// 返回 { accepted: [...], rejected: [{ raw, reason }] }
function validateParameters(rawParams, pages) {
  const pageText = new Map(pages.map((p) => [p.page, p.text]));
  const pageNorm = new Map(pages.map((p) => [p.page, normalize(p.text)]));
  const accepted = [];
  const rejected = [];

  for (const raw of rawParams || []) {
    const r = checkOne(raw, pageText, pageNorm, pages.length);
    if (r.ok) accepted.push(r.value);
    else rejected.push({ raw, reason: r.reason });
  }

  return { accepted, rejected };
}

// ---------- 分块 ----------
// 手册超过单次输入上限时必须分块，不能截断。
//
// 【为什么截断是错的】
// 截断会静默丢掉后半本手册里的参数，而丢掉的参数在下游表现为"依据不足" ——
// 评审看到的是"引擎诚实地说不知道"，实际是"引擎根本没看到那一页"。
// 这比报错更糟：它把一个实现缺陷伪装成了设计上的诚实。
//
// 分块后每块各自带 [[PAGE n]] 标记，校验器仍按页回查，出处不受影响。
function chunkPages(pages, maxChars) {
  const chunks = [];
  let cur = [];
  let curLen = 0;

  for (const p of pages) {
    const piece = `[[PAGE ${p.page}]]\n${p.text}`;
    // 单页就超限时单独成块，让它走一次调用（宁可超限报错，也不静默丢页）
    if (piece.length > maxChars) {
      if (cur.length) {
        chunks.push(cur);
        cur = [];
        curLen = 0;
      }
      chunks.push([p]);
      continue;
    }
    if (curLen + piece.length > maxChars && cur.length) {
      chunks.push(cur);
      cur = [];
      curLen = 0;
    }
    cur.push(p);
    curLen += piece.length;
  }
  if (cur.length) chunks.push(cur);
  return chunks;
}

// ---------- 主流程 ----------
// ctx: { designator, deviceName, manufacturer, manufacturerPart, pages }
// opts: { provider, model, temperature, maxChars, maxTokens, timeoutMs, retries }
//
// 【为什么 maxTokens 默认给到 16384】
// 实测 deepseek-v4.1-flash 是推理模型：它先在 reasoning_content 里思考，再输出正文。
// 4096 的预算会被推理阶段吃光，正文返回空串、finish_reason=length。
// 初版把这个失败报成"模型输出不是合法 JSON"，方向完全指错 ——
// 看起来像模型不听话，实际是预算不够，参数一个都没丢，只是没机会输出。
// 推理 token 数随手册复杂度变化，无法预先精确估算，因此默认给足，
// 并在调用后显式检查 finishReason，避免再次出现静默降级。
const DEFAULT_MAX_TOKENS = 16384;

async function extractFromPages(ctx, opts) {
  const o = opts || {};
  const { chat } = require('../llm/provider');
  const { renderForPrompt } = require('./totext');

  const maxChars = o.maxChars || 120000;
  const chunks = chunkPages(ctx.pages, maxChars);

  const allAccepted = [];
  const allRejected = [];
  const rawTexts = [];
  const seen = new Map(); // param+pin -> 已接受，用于跨块去重
  let lastMeta = null;
  let rawParamCount = 0;

  for (let i = 0; i < chunks.length; i++) {
    const chunkPages_ = chunks[i];
    const text = renderForPrompt(chunkPages_, { maxChars: maxChars + 2000 });
    const messages = [
      { role: 'system', content: buildSystemPrompt() },
      { role: 'user', content: buildUserPrompt({ ...ctx, text }) },
    ];

    let resp;
    try {
      resp = await chat(o.provider || 'mock', messages, {
        model: o.model,
        temperature: o.temperature === undefined ? 0 : o.temperature,
        jsonMode: true,
        maxTokens: o.maxTokens || DEFAULT_MAX_TOKENS,
        timeoutMs: o.timeoutMs,
        retries: o.retries,
      });
    } catch (e) {
      allRejected.push({ raw: null, reason: `第 ${i + 1}/${chunks.length} 块模型调用失败：${e.message}` });
      continue;
    }

    lastMeta = {
      provider: resp.provider,
      vendor: resp.vendor,
      model: resp.model,
      attempts: resp.attempts,
      usage: resp.usage,
      finishReason: resp.finishReason,
    };
    rawTexts.push(resp.text);

    // 预算耗尽必须明说，不许伪装成"输出不是 JSON"。
    // 被截断的 JSON 解析失败后只会报一句笼统的格式错，评审无从判断是真截断还是模型乱答。
    if (resp.finishReason === 'length') {
      const used = resp.usage && resp.usage.completion_tokens ? resp.usage.completion_tokens : '?';
      allRejected.push({
        raw: null,
        reason:
          `第 ${i + 1}/${chunks.length} 块：输出 token 预算耗尽（finish_reason=length，已用 ${used}）` +
          `，正文${resp.text ? '被截断' : '为空'}。请调大 --max-tokens 或减小 --max-chars。`,
      });
      continue;
    }

    let parsedJson;
    try {
      parsedJson = parseModelJson(resp.text);
    } catch (e) {
      allRejected.push({ raw: null, reason: `第 ${i + 1}/${chunks.length} 块：${e.message}` });
      continue;
    }

    rawParamCount += (parsedJson.parameters || []).length;

    // 校验时传入全量 pages —— 模型可能引用本块之外的页码，
    // 那样会被"页码不存在"或"原文回查失败"拦下，不会误采信。
    const { accepted, rejected } = validateParameters(parsedJson.parameters, ctx.pages);
    for (const r of rejected) allRejected.push(r);

    for (const a of accepted) {
      const key = `${a.param}|${a.pin || ''}`;
      if (seen.has(key)) {
        // 同一参数在多块出现：保留先到的，后到的记为重复而非重复接受
        allRejected.push({
          raw: { param: a.param, pin: a.pin, page: a.page },
          reason: `参数 ${a.param}${a.pin ? `（引脚 ${a.pin}）` : ''} 在第 ${a.page} 页重复出现，已保留第 ${seen.get(key)} 页的结果`,
        });
        continue;
      }
      seen.set(key, a.page);
      allAccepted.push(a);
    }
  }

  return {
    accepted: allAccepted,
    rejected: allRejected,
    raw: rawTexts.join('\n---\n'),
    meta: {
      ...(lastMeta || { provider: o.provider || 'mock', model: null }),
      chunks: chunks.length,
      pageCount: ctx.pages.length,
      rawParamCount,
    },
  };
}

// ---------- 输出为知识库格式 ----------
// knowledge.js 读取的格式见 datasheets/README.md。
// source 里同时写入页码、章节与 verbatim，评审据此可直接翻手册核验。
//
// 【单位的两套配对，必须分清】
//   value  + rawUnit  —— 手册原始写法，评审翻手册逐字核验用这一对。
//                         例：value="300"、rawUnit="mA"
//   min/max + unit    —— 换算到基本单位后的数值，规则比对用这一对。
//                         例：max=0.3、unit="A"
//
// 初版只在 rawUnit 与 unit 不同时才写 rawUnit，且证据层拿 value 配 unit 拼字符串，
// 于是产物里出现 value=300 unit=A 这种"300A"的错配 —— 数值本身是对的，
// 但评审照着它核验会得出相反结论。对"可核验"这个卖点是硬伤。
function toDatasheetEntry(params, meta) {
  const parameters = {};
  for (const p of params) {
    const key = p.param === 'pin_function' && p.pin ? `pin_function_${p.pin}` : p.param;
    const e = {
      parameterClass: p.parameterClass,
      parameter: p.param,
      value: p.value,
      // 与 value 配对的原始单位，恒写出来（即使与 unit 相同），避免歧义
      rawUnit: p.rawUnit === undefined || p.rawUnit === null ? null : p.rawUnit,
      // 与 min/max 配对的基本单位
      unit: p.unit,
      source: `${meta.deviceName || meta.designator} 手册，第 ${p.page} 页，${p.section}`,
      page: p.page,
      table: p.section,
      verbatim: p.verbatim,
    };
    if (p.min !== null && p.min !== undefined) e.min = p.min;
    if (p.max !== null && p.max !== undefined) e.max = p.max;
    if (p.pin) e.pin = p.pin;
    if (p.conditions) e.conditions = p.conditions;
    parameters[key] = e;
  }
  return parameters;
}

module.exports = {
  buildSystemPrompt,
  buildUserPrompt,
  parseModelJson,
  validateParameters,
  extractFromPages,
  chunkPages,
  toDatasheetEntry,
  normalize,
};
