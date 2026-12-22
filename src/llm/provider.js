'use strict';

// 厂商无关的大模型调用层。
//
// 【为什么需要这一层】
// 赛事的"模型兼容性"加分项要求同一版本作品横向实测多家厂商。
// 若把某家 SDK 写死在业务代码里，换厂商就要改引擎 —— 那等于每换一家就换一版作品，
// "同一版本横向对比"这个前提就不成立了。
// 因此本模块只暴露一个 chat() 接口，厂商差异全部收敛在 registry 里。
//
// 【零依赖】
// 只用 Node 内置的 fetch（Node 18+）。不引入任何厂商 SDK，
// 也不引入 openai 这类包 —— 评审 clone 下来不需要 npm install 就能跑。
//
// 【密钥安全】
// 密钥只从环境变量读取，永远不写进仓库、不写进配置文件、不出现在日志里。
// 本模块的报错信息只提环境变量名，不提密钥值。

// ---------- 厂商预设 ----------
// baseURL 取各家的 OpenAI 兼容端点。绝大多数国产厂商都提供该兼容接口，
// 因此一个 openai 兼容适配器即可覆盖大半；Anthropic 单独适配。
const REGISTRY = {
  deepseek: {
    kind: 'openai-compatible',
    baseURL: 'https://api.deepseek.com/v1',
    envKey: 'DEEPSEEK_API_KEY',
    defaultModel: 'deepseek-chat',
    vendor: 'DeepSeek',
  },
  qwen: {
    kind: 'openai-compatible',
    baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    envKey: 'DASHSCOPE_API_KEY',
    defaultModel: 'qwen-plus',
    vendor: '阿里云百炼（通义千问）',
  },
  // 阿里云百炼托管的 DeepSeek。baseURL 与 qwen 完全相同（同为百炼 OpenAI 兼容端点），
  // 区别只在模型族。之所以单独登记而不是复用 qwen + --model 覆盖：
  // 产物里的 generatedBy.vendor 会被写成"通义千问"，多家横向实测的厂商记录就错了。
  'bailian-deepseek': {
    kind: 'openai-compatible',
    baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    envKey: 'DASHSCOPE_API_KEY',
    defaultModel: 'deepseek-v4.1-flash-1017',
    vendor: '阿里云百炼（DeepSeek）',
  },
  kimi: {
    kind: 'openai-compatible',
    baseURL: 'https://api.moonshot.cn/v1',
    envKey: 'MOONSHOT_API_KEY',
    defaultModel: 'moonshot-v1-32k',
    vendor: '月之暗面（Kimi）',
  },
  glm: {
    kind: 'openai-compatible',
    baseURL: 'https://open.bigmodel.cn/api/paas/v4',
    envKey: 'ZHIPU_API_KEY',
    defaultModel: 'glm-4-plus',
    vendor: '智谱（GLM）',
  },
  siliconflow: {
    kind: 'openai-compatible',
    baseURL: 'https://api.siliconflow.cn/v1',
    envKey: 'SILICONFLOW_API_KEY',
    defaultModel: 'Qwen/Qwen2.5-72B-Instruct',
    vendor: '硅基流动',
  },
  openai: {
    kind: 'openai-compatible',
    baseURL: 'https://api.openai.com/v1',
    envKey: 'OPENAI_API_KEY',
    defaultModel: 'gpt-4o-mini',
    vendor: 'OpenAI',
  },
  openrouter: {
    kind: 'openai-compatible',
    baseURL: 'https://openrouter.ai/api/v1',
    envKey: 'OPENROUTER_API_KEY',
    defaultModel: 'anthropic/claude-3.5-sonnet',
    vendor: 'OpenRouter',
  },
  ollama: {
    kind: 'openai-compatible',
    baseURL: 'http://127.0.0.1:11434/v1',
    envKey: null, // 本地推理无需密钥
    defaultModel: 'qwen2.5:14b',
    vendor: 'Ollama（本地）',
  },
  anthropic: {
    kind: 'anthropic',
    baseURL: 'https://api.anthropic.com/v1',
    envKey: 'ANTHROPIC_API_KEY',
    defaultModel: 'claude-sonnet-4-20250514',
    vendor: 'Anthropic',
  },
  // 离线桩：用于验证提示词、解析与校验链路，不需要密钥也不联网。
  // 它不产生真实抽取结果，报告里必须标注 model=mock，否则会被误当作实测数据。
  mock: {
    kind: 'mock',
    baseURL: null,
    envKey: null,
    defaultModel: 'mock-extractor',
    vendor: '离线桩（非真实模型）',
  },
};

// ---------- 托管模型的实际厂商 ----------
// 阿里云百炼这类聚合平台用同一个端点托管多家厂商的模型，
// 端点相同不代表模型是同一家产的。若 vendor 只按 provider 记录，
// `--provider qwen --model glm-5.4` 会把智谱的模型记成"通义千问"——
// 横向评测的厂商维度就是假的，评审照着产物根本核不出用了谁家的模型。
//
// 因此 vendor 一律由**实际模型族**决定，只在无法识别时才退回端点预设。
// 匹配按前缀且区分大小写顺序从长到短，避免 glm-5.4 被 qwen 之类的短前缀误伤。
const MODEL_VENDORS = [
  // 百炼托管的 DeepSeek（vanchin/、siliconflow/ 前缀是托管方命名空间，模型族仍是 DeepSeek）
  ['vanchin/deepseek', 'DeepSeek（百炼托管）'],
  ['siliconflow/deepseek', 'DeepSeek（百炼托管）'],
  ['deepseek', 'DeepSeek（百炼托管）'],
  // 智谱
  ['zhipu/glm', '智谱 GLM（百炼托管）'],
  ['cmaas-glm', '智谱 GLM（百炼托管）'],
  ['glm', '智谱 GLM（百炼托管）'],
  // 月之暗面
  ['kimi/', '月之暗面 Kimi（百炼托管）'],
  ['kimi', '月之暗面 Kimi（百炼托管）'],
  // MiniMax
  ['minimax/', 'MiniMax（百炼托管）'],
  ['minimax', 'MiniMax（百炼托管）'],
  // 阶跃星辰
  ['stepfun/step', '阶跃星辰 StepFun（百炼托管）'],
  // 小米
  ['xiaomi/mimo', '小米 MiMo（百炼托管）'],
  ['tongyi-xiaomi', '小米 MiMo（百炼托管）'],
  // 蚂蚁
  ['antdigital/ling', '蚂蚁 Ling（百炼托管）'],
  // 通义千问（放在最后：它的前缀最短，容易误伤）
  ['tongyi', '阿里云百炼（通义千问）'],
  ['qwen', '阿里云百炼（通义千问）'],
];

// 端点是否属于聚合平台（只有聚合平台才需要按模型族反查厂商；
// DeepSeek 官方端点下的 deepseek-chat 显然就是 DeepSeek，不必绕一圈）。
const AGGREGATOR_HOSTS = ['dashscope.aliyuncs.com', 'openrouter.ai'];

function vendorForModel(model, baseURL, fallbackVendor) {
  const m = String(model || '').toLowerCase();
  if (!m) return fallbackVendor;
  const isAggregator = AGGREGATOR_HOSTS.some((h) => String(baseURL || '').includes(h));
  if (!isAggregator) return fallbackVendor;
  for (const [prefix, vendor] of MODEL_VENDORS) {
    if (m.startsWith(prefix)) return vendor;
  }
  return fallbackVendor;
}

class LLMError extends Error {
  constructor(message, opts) {
    super(message);
    this.name = 'LLMError';
    this.retryable = Boolean(opts && opts.retryable);
    this.status = opts && opts.status !== undefined ? opts.status : null;
  }
}

// ---------- 解析厂商 ----------
function resolveProvider(name, overrides) {
  const p = REGISTRY[name];
  if (!p) {
    const known = Object.keys(REGISTRY).join(', ');
    throw new LLMError(`未知厂商 "${name}"。可用：${known}`);
  }
  const cfg = { ...p, ...(overrides || {}) };

  if (cfg.kind === 'mock') return cfg;

  if (cfg.envKey && !cfg.apiKey) {
    const fromEnv = process.env[cfg.envKey];
    if (!fromEnv) {
      throw new LLMError(
        `厂商 ${name} 需要环境变量 ${cfg.envKey}，当前未设置。\n` +
          `设置方式（Git Bash）：export ${cfg.envKey}="你的密钥"`
      );
    }
    cfg.apiKey = fromEnv;
  }
  return cfg;
}

function listProviders() {
  return Object.entries(REGISTRY).map(([name, p]) => ({
    name,
    vendor: p.vendor,
    kind: p.kind,
    envKey: p.envKey,
    defaultModel: p.defaultModel,
    // 不打印密钥，只说是否已配置
    configured: p.envKey ? Boolean(process.env[p.envKey]) : true,
  }));
}

// ---------- HTTP 调用 ----------
const DEFAULT_TIMEOUT_MS = 120000;

async function postJSON(url, headers, body, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs || DEFAULT_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
  } catch (e) {
    if (e && e.name === 'AbortError') {
      throw new LLMError(`请求超时（${timeoutMs || DEFAULT_TIMEOUT_MS} ms）`, { retryable: true });
    }
    throw new LLMError(`网络错误：${e && e.message ? e.message : String(e)}`, { retryable: true });
  } finally {
    clearTimeout(timer);
  }

  const text = await res.text();
  if (!res.ok) {
    // 只截取前 500 字符，避免响应里回显的密钥进入日志
    const detail = text.slice(0, 500);
    const retryable = res.status === 429 || res.status >= 500;
    throw new LLMError(`HTTP ${res.status}：${detail}`, { status: res.status, retryable });
  }

  try {
    return JSON.parse(text);
  } catch (e) {
    throw new LLMError(`响应不是合法 JSON：${text.slice(0, 300)}`);
  }
}

// ---------- 各家适配 ----------
async function callOpenAICompatible(cfg, messages, opts) {
  const url = `${cfg.baseURL.replace(/\/$/, '')}/chat/completions`;
  const headers = { 'Content-Type': 'application/json' };
  if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;

  const body = {
    model: opts.model || cfg.defaultModel,
    messages,
    temperature: opts.temperature === undefined ? 0 : opts.temperature,
  };
  if (opts.maxTokens) body.max_tokens = opts.maxTokens;
  if (opts.jsonMode) body.response_format = { type: 'json_object' };

  const data = await postJSON(url, headers, body, opts.timeoutMs);
  const choice = data && data.choices && data.choices[0];
  const content = choice && choice.message ? choice.message.content : null;
  if (content == null) {
    throw new LLMError(`响应缺少 choices[0].message.content：${JSON.stringify(data).slice(0, 300)}`);
  }
  return {
    text: content,
    usage: data.usage || null,
    model: data.model || body.model,
    finishReason: choice.finish_reason || null,
  };
}

async function callAnthropic(cfg, messages, opts) {
  const url = `${cfg.baseURL.replace(/\/$/, '')}/messages`;
  const headers = {
    'Content-Type': 'application/json',
    'x-api-key': cfg.apiKey,
    'anthropic-version': '2023-06-01',
  };

  // Anthropic 把 system 单独放顶层，不放在 messages 里
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const turns = messages.filter((m) => m.role !== 'system');

  const body = {
    model: opts.model || cfg.defaultModel,
    max_tokens: opts.maxTokens || 4096,
    messages: turns,
    temperature: opts.temperature === undefined ? 0 : opts.temperature,
  };
  if (system) body.system = system;

  const data = await postJSON(url, headers, body, opts.timeoutMs);
  const block = data && data.content && data.content[0];
  const content = block && block.text != null ? block.text : null;
  if (content == null) {
    throw new LLMError(`响应缺少 content[0].text：${JSON.stringify(data).slice(0, 300)}`);
  }
  return {
    text: content,
    usage: data.usage || null,
    model: data.model || body.model,
    finishReason: data.stop_reason || null,
  };
}

async function callMock(cfg, messages, opts) {
  // 桩不做任何推理，只回一个固定结构，用于验证下游解析与校验。
  // 它必须能被明确识别 —— 调用方负责在报告中标注 model=mock。
  const last = messages[messages.length - 1];
  const isProbe = last && /只回复一个字/.test(last.content || '');
  return {
    text: isProbe ? 'ok' : JSON.stringify({ parameters: [], _mock: true }),
    usage: null,
    model: cfg.defaultModel,
    finishReason: 'stop',
  };
}

// ---------- 对外接口 ----------
// messages: [{role:'system'|'user'|'assistant', content:'...'}]
// opts: { model?, temperature?, maxTokens?, jsonMode?, timeoutMs?, retries? }
async function chat(providerName, messages, opts) {
  const o = opts || {};
  const cfg = resolveProvider(providerName, o.overrides);

  const impl =
    cfg.kind === 'anthropic'
      ? callAnthropic
      : cfg.kind === 'mock'
      ? callMock
      : callOpenAICompatible;

  const maxAttempts = (o.retries === undefined ? 2 : o.retries) + 1;
  let lastErr = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const r = await impl(cfg, messages, o);
      return {
        ...r,
        provider: providerName,
        // vendor 由实际模型族决定：聚合平台下同一端点托管多家模型
        vendor: vendorForModel(r.model, cfg.baseURL, cfg.vendor),
        attempts: attempt,
      };
    } catch (e) {
      lastErr = e;
      // 只重试可重试的错误（429 / 5xx / 网络 / 超时）。
      // 4xx 属于请求本身有问题，重试只会浪费配额。
      if (!e.retryable || attempt === maxAttempts) break;
      await new Promise((res) => setTimeout(res, 1000 * attempt));
    }
  }
  throw lastErr;
}

module.exports = { chat, listProviders, resolveProvider, vendorForModel, REGISTRY, LLMError };
