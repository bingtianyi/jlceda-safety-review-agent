#!/usr/bin/env node
'use strict';

// Agent 工具集 —— 模型与审查引擎之间唯一的接口。
//
// 【这一层要解决什么】
// 验收表要求「对外暴露为 Agent Skill 与工具集，模型不直接拼 CLI 参数」。
// 「不直接拼 CLI 参数」不是风格偏好，而是安全边界：
//
//   - CLI 参数是给命令行解析器看的，模型拼错一个引号就可能变成另一条命令；
//   - 嘉立创 EDA 的 invoke 带 --code-file，一旦允许模型指定脚本路径，
//     就等于允许模型在宿主客户端里执行任意代码；
//   - 「读哪个文件」在 CLI 里是一个自由字符串，在工具层必须是一个沙箱内的路径。
//
// 因此本层的三条硬规则：
//
//   1. 没有通用命令执行工具。工具名是枚举，参数是封闭 schema
//      （additionalProperties: false），未声明的参数一律拒绝。
//   2. 命令行参数一律由代码拼装。export_topology / extract_datasheets 需要的
//      子进程调用，脚本路径写死在代码里，模型只能给结构化参数。
//   3. 所有路径参数过 sandbox.js：只能落在本仓库内。
//
// 【只读优先】
// 8 个工具里只有 3 个会写文件，且都需要显式开关：
//   - review_board 仅在 saveFindings=true 时写 <case>/findings.json；
//   - export_topology 仅在 execute=true 时驱动 EDA 导出拓扑；
//   - extract_datasheets 需 confirm=true，且会消耗模型额度。
// 引擎本身不写回工程 —— 「修复补丁与 Dry-Run 写回」尚未实现，
// 因此工具层也不提供任何写回工程的入口，避免出现「能写但没验证过」的能力。
//
// 用法：
//   node src/agent/tools.js --list
//   node src/agent/tools.js --schema
//   node src/agent/tools.js --write-schema
//   node src/agent/tools.js call <tool> --json '<json>'
//   node src/agent/tools.js call <tool> --json-file <repo 内路径>
//   node src/agent/tools.js call <tool> --json -        # 从 stdin 读
//
// 退出码：0 成功；1 工具返回错误（结果仍在 stdout）；2 用法错误。

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const { validate, isPlainObject } = require('./schema');
const { REPO, SandboxError, resolveInRepo, repoRelative } = require('./sandbox');
const { review, RULES, RULE_CATEGORY } = require('../engine/review');
const { TAXONOMY } = require('../../eval/taxonomy');
const { evaluate } = require('../../eval/matcher');
const { REGISTRY } = require('../llm/provider');

class ToolError extends Error {
  constructor(code, message, hint) {
    super(message);
    this.name = 'ToolError';
    this.code = code;
    this.hint = hint || null;
  }
}

// ---------- 通用小工具 ----------

// 任何形如 *_API_KEY / *_TOKEN 的环境变量值都不该出现在工具输出里。
// 子进程的标准输出、异常信息都可能夹带，输出前统一过一遍。
function scrub(text) {
  let out = String(text === undefined || text === null ? '' : text);
  for (const [k, v] of Object.entries(process.env)) {
    if (!v || v.length < 8) continue;
    if (!/KEY|TOKEN|SECRET|PASSWORD/i.test(k)) continue;
    out = out.split(v).join('[REDACTED]');
  }
  return out;
}

function tail(text, max) {
  const s = scrub(text);
  const n = max || 4000;
  return s.length <= n ? s : '…（前略）\n' + s.slice(-n);
}

function displayCommand(bin, argv) {
  const q = (s) => (/[\s"']/.test(s) ? JSON.stringify(s) : s);
  return [bin, ...argv].map(q).join(' ');
}

function execFileAsync(bin, argv, timeoutMs) {
  return new Promise((resolve) => {
    execFile(
      bin,
      argv,
      {
        cwd: REPO,
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
        env: process.env,
      },
      (err, stdout, stderr) => {
        resolve({ err: err || null, stdout: String(stdout || ''), stderr: String(stderr || '') });
      }
    );
  });
}

function exitCodeOf(err) {
  if (!err) return 0;
  if (typeof err.code === 'number') return err.code;
  return 1;
}

function readJSON(file, label) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    throw new ToolError('not_found', `读取失败（${label}）：${repoRelative(file)}`);
  }
  try {
    return JSON.parse(raw);
  } catch (e) {
    throw new ToolError('bad_input', `${label} 不是合法 JSON：${repoRelative(file)}`);
  }
}

function loadTopology(caseDir) {
  const p = path.join(caseDir, 'topology.json');
  if (!fs.existsSync(p)) {
    throw new ToolError(
      'not_found',
      `案例内没有 topology.json：${repoRelative(p)}`,
      '先用 export_topology 从嘉立创 EDA 导出拓扑，或换一个已有拓扑的案例。'
    );
  }
  const t = readJSON(p, 'topology.json');
  if (t.schema !== 'jlceda-topology/1') {
    throw new ToolError('bad_input', `未知的 topology schema: ${t.schema}`);
  }
  return t;
}

function resolveCaseDir(input) {
  return resolveInRepo(input, { mustExist: true, mustBeDir: true });
}

function runReview(caseDir, baseline, rules) {
  const opts = {};
  if (baseline) opts.baseline = baseline;
  if (rules && rules.length) opts.rules = rules.join(',');
  try {
    return review(caseDir, opts);
  } catch (e) {
    throw new ToolError('engine_failed', e.message, '这是审查引擎抛出的错误，不是参数问题。');
  }
}

// 把一条证据翻译成「评审怎么核验它」。
// 这一步是刻意的：证据等级模型已经保证结论不建立在推测上，
// 但工具层还要保证模型能把「怎么核」讲给人听，而不是只复述一个等级字符串。
function howToVerify(e) {
  if (!e) return '无该条证据';
  if (e.level === 'unknown') {
    return '该参数未取得。需补充手册参数或由人工给出，禁止用推测值、常见值或网络名顶替。';
  }
  if (e.level === 'inferred') {
    return '工程与手册中均无直接对应，属推断得出；只能用于定位可疑点，不能支撑确认结论。';
  }
  if (e.level === 'extracted') {
    const val = e.value === null || e.value === undefined ? '' : ` = ${e.value}${e.unit ? ' ' + e.unit : ''}`;
    return `打开器件手册，定位「${e.source}」，核对参数 ${e.parameter || '（未标注参数名）'}${val}。`;
  }
  // verified：来自工程本身
  if (e.kind === 'net-name') {
    return `打开原理图，核对该网络的命名（${e.source}）。网络名是设计者的显式声明，可能写错。`;
  }
  if (e.kind === 'pin-function') {
    return `在符号库或原理图中核对该引脚的引脚名（${e.source}）。`;
  }
  return `打开工程核验：${e.source}。`;
}

function lightItem(n) {
  return {
    id: n.id,
    category: n.category,
    severity: n.severity,
    status: n.status,
    location: n.location,
    problems: n.problems,
    evidenceVerifiable: n.evidenceCheck ? n.evidenceCheck.ok : null,
  };
}

// ---------- 工具定义 ----------

const TOOLS = [
  {
    name: 'list_cases',
    title: '列出可用案例',
    description:
      '列出仓库内全部案例及其数据齐备情况：是否已有拓扑、手册参数、findings，' +
      '以及 ground truth 的确认状态与增量基线。用于在审查前确定「能对哪个案例做什么」。',
    readOnly: true,
    sideEffects: '无',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
    handler() {
      const casesDir = path.join(REPO, 'cases');
      if (!fs.existsSync(casesDir)) return { cases: [], note: '仓库内没有 cases 目录' };
      const cases = fs
        .readdirSync(casesDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort()
        .map((name) => {
          const dir = path.join(casesDir, name);
          const gtPath = path.join(dir, 'ground_truth.json');
          let gt = null;
          if (fs.existsSync(gtPath)) {
            try {
              gt = JSON.parse(fs.readFileSync(gtPath, 'utf8'));
            } catch (e) {
              gt = null;
            }
          }
          return {
            caseId: name,
            path: repoRelative(dir),
            title: gt ? gt.title || null : null,
            role: gt ? gt.role || null : null,
            hasTopology: fs.existsSync(path.join(dir, 'topology.json')),
            hasDatasheets: fs.existsSync(path.join(dir, 'datasheets.json')),
            hasFindings: fs.existsSync(path.join(dir, 'findings.json')),
            groundTruth: gt
              ? {
                  status: (gt.review && gt.review.status) || null,
                  approved: Boolean(gt.review && gt.review.status === 'approved'),
                  hazardCount: Array.isArray(gt.hazards) ? gt.hazards.length : null,
                  incrementalBaseline: (gt.incremental && gt.incremental.baseline) || null,
                }
              : null,
          };
        });
      return {
        cases,
        note:
          'groundTruth.approved 为 false 时，该案例的数字只能用于回归对比，' +
          '不能当作正式召回率/误报率结论。',
      };
    },
  },

  {
    name: 'describe_rules',
    title: '列出隐患类别与已实现规则',
    description:
      '返回隐患类别全表（单一事实来源 eval/taxonomy.js）以及哪些类别已有规则实现。' +
      '调用 review_board 之前应先看这里：未实现的类别不会给出任何结论，也不允许推测。',
    readOnly: true,
    sideEffects: '无',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
    handler() {
      const implemented = Object.keys(RULES);
      // 规则名不等于类别名：一个类别可以由多条规则覆盖。
      // 映射缺失就是配置错误 —— 静默忽略会让 describe_rules 谎报能力边界。
      for (const r of implemented) {
        if (!RULE_CATEGORY[r]) throw new Error(`规则 ${r} 缺少 RULE_CATEGORY 映射`);
        if (!TAXONOMY[RULE_CATEGORY[r]]) {
          throw new Error(`规则 ${r} 映射到未知类别 ${RULE_CATEGORY[r]}`);
        }
      }
      const categories = Object.entries(TAXONOMY).map(([key, v]) => ({
        category: key,
        name: v.name,
        desc: v.desc,
        needsDatasheet: v.needsDatasheet,
        implemented: implemented.some((r) => RULE_CATEGORY[r] === key),
        rules: implemented.filter((r) => RULE_CATEGORY[r] === key),
      }));
      return {
        categories,
        implementedRules: implemented,
        implementedCategories: categories.filter((c) => c.implemented).map((c) => c.category),
        summary: {
          total: categories.length,
          implemented: categories.filter((c) => c.implemented).length,
          implementedRules: implemented.length,
          notImplemented: categories.filter((c) => !c.implemented).map((c) => c.category),
        },
        note:
          '未实现的类别不会产生结论。若评审问到这些类别，应如实说明未实现，' +
          '不得用已实现类别的结论去顶替。' +
          '同一类别可由多条规则覆盖（rules 字段），规则之间互不读对方的结论。',
      };
    },
  },

  {
    name: 'inspect_topology',
    title: '查看工程拓扑',
    description:
      '读取案例的 topology.json 并按视图返回结构化数据：summary（统计与位号/网络名清单）、' +
      'components（器件）、nets（网络及其引脚）、pins（扁平引脚表）。' +
      '只返回工程原始拓扑；电源轨与电压域属于审查引擎的推断，请用 review_board 获取。',
    readOnly: true,
    sideEffects: '无',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['caseDir'],
      properties: {
        caseDir: { type: 'string', minLength: 1, description: '案例目录，须在仓库内' },
        view: {
          type: 'string',
          enum: ['summary', 'components', 'nets', 'pins'],
          description: '默认 summary',
        },
        designator: { type: 'string', minLength: 1, description: '只返回该位号（components / pins 视图）' },
        net: { type: 'string', minLength: 1, description: '只返回该网络（nets 视图）' },
        limit: { type: 'integer', minimum: 1, maximum: 2000, description: '返回条数上限，默认 200' },
      },
    },
    handler(args) {
      const caseDir = resolveCaseDir(args.caseDir);
      const t = loadTopology(caseDir);
      const view = args.view || 'summary';
      const limit = args.limit || 200;

      if (view === 'summary') {
        const components = t.components || [];
        return {
          caseId: path.basename(caseDir),
          view,
          project: t.project || null,
          stats: t.stats || null,
          componentCount: components.length,
          netCount: (t.nets || []).length,
          pinCount: (t.pins || []).length,
          componentsWithDatasheet: components.filter((c) => c.datasheet).length,
          designators: components.map((c) => c.designator),
          netNames: (t.nets || []).map((n) => n.name),
          note: '电源轨与电压域推断是审查引擎的输出，用 review_board 获取；本工具只返回工程原始拓扑。',
        };
      }

      let rows;
      if (view === 'components') {
        rows = (t.components || []).map((c) => ({
          designator: c.designator,
          deviceName: c.deviceName,
          manufacturer: c.manufacturer,
          manufacturerPart: c.manufacturerPart,
          supplierPart: c.supplierPart,
          datasheet: c.datasheet,
          pinCount: c.pinCount,
          description: (c.props && c.props.Description) || null,
        }));
        if (args.designator) {
          const want = args.designator.toUpperCase();
          rows = rows.filter((r) => String(r.designator).toUpperCase() === want);
        }
      } else if (view === 'nets') {
        rows = (t.nets || []).map((n) => ({
          name: n.name,
          pinCount: n.pinCount,
          pins: n.pins || [],
        }));
        if (args.net) {
          const want = args.net.toUpperCase();
          rows = rows.filter((r) => String(r.name).toUpperCase() === want);
        }
      } else {
        rows = (t.pins || []).slice();
        if (args.designator) {
          const want = args.designator.toUpperCase();
          rows = rows.filter((r) => String(r.designator).toUpperCase() === want);
        }
      }

      const truncated = rows.length > limit;
      return {
        caseId: path.basename(caseDir),
        view,
        total: rows.length,
        returned: Math.min(rows.length, limit),
        truncated,
        rows: rows.slice(0, limit),
        note: truncated ? `结果超过 limit=${limit}，已截断；用 designator / net 过滤或调大 limit。` : null,
      };
    },
  },

  {
    name: 'review_board',
    title: '审查电路板',
    description:
      '对案例跑审查引擎，返回结论（confirmed / 依据不足）、已排除项、电源轨推断与覆盖统计。' +
      '传 baseline 则为增量模式：只报告相对基线受影响的部分，未受影响的结论归入 inherited。' +
      '引擎只读，不写回工程；saveFindings=true 时才把结果写到 <caseDir>/findings.json。',
    readOnly: false,
    sideEffects: 'saveFindings=true 时写入 <caseDir>/findings.json（该文件已被 .gitignore 忽略）',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['caseDir'],
      properties: {
        caseDir: { type: 'string', minLength: 1 },
        baseline: { type: 'string', minLength: 1, description: '增量基线案例目录，须在仓库内' },
        rules: {
          type: 'array',
          minItems: 1,
          items: { type: 'string', enum: Object.keys(RULES) },
          description: '只跑这些规则；不给则跑全部已实现规则',
        },
        saveFindings: { type: 'boolean', description: '默认 false' },
      },
    },
    handler(args) {
      const caseDir = resolveCaseDir(args.caseDir);
      const baseline = args.baseline ? resolveCaseDir(args.baseline) : null;
      const result = runReview(caseDir, baseline, args.rules);

      let savedTo = null;
      if (args.saveFindings === true) {
        const p = path.join(caseDir, 'findings.json');
        fs.writeFileSync(p, JSON.stringify(result, null, 2), 'utf8');
        savedTo = repoRelative(p);
      }

      return {
        case: result.case,
        mode: result.scope ? 'incremental' : 'full',
        counts: result.counts,
        engine: result.engine,
        findings: result.findings,
        checks: result.checks,
        coverage: result.coverage,
        scope: result.scope || null,
        inherited: result.inherited || null,
        savedTo,
        note:
          'status 为 insufficient_evidence 的结论表示依据不足，不得当作已确认的隐患，' +
          '也不得为了让数字好看而改写。',
      };
    },
  },

  {
    name: 'trace_finding',
    title: '追溯一条结论的证据',
    description:
      '给定结论编号，返回它的完整证据链、涉及的引脚与网络在拓扑中的原始记录，' +
      '以及 datasheets.json 中对应的手册条目。用途是让每条结论都能被逐条核验：' +
      '评审照着 verification.steps 就能打开手册与工程核对。',
    readOnly: true,
    sideEffects: '无（会在内存中重跑一次引擎，不写文件）',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['caseDir', 'findingId'],
      properties: {
        caseDir: { type: 'string', minLength: 1 },
        findingId: { type: 'string', minLength: 1, description: '结论编号，如 F1' },
        baseline: { type: 'string', minLength: 1 },
      },
    },
    handler(args) {
      const caseDir = resolveCaseDir(args.caseDir);
      const baseline = args.baseline ? resolveCaseDir(args.baseline) : null;
      const result = runReview(caseDir, baseline, null);

      const want = String(args.findingId).trim().toUpperCase();
      const finding = (result.findings || []).find(
        (f) => String(f.id).toUpperCase() === want || String(f.id).toUpperCase() === `F${want}`
      );
      if (!finding) {
        const ids = (result.findings || []).map((f) => f.id);
        throw new ToolError(
          'not_found',
          `本轮没有编号为 ${args.findingId} 的结论`,
          ids.length ? `可用编号：${ids.join(', ')}` : '本轮没有任何结论；可用 list_cases 与 review_board 先确认案例状态。'
        );
      }

      const topology = loadTopology(caseDir);
      const pinIndex = new Map();
      for (const p of topology.pins || []) {
        pinIndex.set(`${String(p.designator).toUpperCase()}.${p.pinNumber}`, p);
      }
      const netIndex = new Map();
      for (const n of topology.nets || []) netIndex.set(String(n.name).toUpperCase(), n);

      const pins = (finding.pins || [])
        .map((ref) => {
          const [d, num] = String(ref).split('.');
          const rec = pinIndex.get(`${String(d).toUpperCase()}.${num}`);
          return rec ? { ref, designator: rec.designator, pinNumber: rec.pinNumber, pinName: rec.pinName, net: rec.net } : { ref, missing: true };
        });

      const nets = (finding.nets || []).map((name) => {
        const n = netIndex.get(String(name).toUpperCase());
        return n ? { name: n.name, pinCount: n.pinCount, pins: n.pins || [] } : { name, missing: true };
      });

      let datasheetRecords = {};
      const dsPath = path.join(caseDir, 'datasheets.json');
      if (fs.existsSync(dsPath)) {
        const ds = readJSON(dsPath, 'datasheets.json');
        for (const d of finding.components || []) {
          const entry = ds.components && ds.components[d];
          if (entry) datasheetRecords[d] = entry;
        }
      }

      const chain = (finding.evidence && finding.evidence.chain) || [];
      return {
        case: result.case,
        mode: result.scope ? 'incremental' : 'full',
        finding,
        verification: {
          steps: chain.map((e) => ({
            level: e.level,
            kind: e.kind,
            source: e.source,
            parameter: e.parameter,
            value: e.value,
            unit: e.unit,
            howToVerify: howToVerify(e),
          })),
          pins,
          nets,
          datasheetRecords,
        },
        verdict:
          finding.status === 'confirmed'
            ? '证据等级达到 extracted 及以上，可支撑确认结论。'
            : '证据不足：结论状态为 insufficient_evidence，不得当作已确认的隐患；missing 列出了缺什么。',
        note: 'datasheetRecords 是 datasheets.json 的原始条目。抽取不幂等，该文件是快照而非事实，核验时以手册原文为准。',
      };
    },
  },

  {
    name: 'evaluate_case',
    title: '评测一个案例',
    description:
      '在内存中跑「引擎 + 匹配器」，返回召回率、加权召回、误报、依据可核验率与漏检清单。' +
      '不写 findings.json 也不写 report.md（需要落盘报告请用 CLI：node eval/run_eval.js）。',
    readOnly: true,
    sideEffects: '无',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['caseDir'],
      properties: {
        caseDir: { type: 'string', minLength: 1 },
      },
    },
    handler(args) {
      const caseDir = resolveCaseDir(args.caseDir);
      const gtPath = path.join(caseDir, 'ground_truth.json');
      if (!fs.existsSync(gtPath)) {
        throw new ToolError('not_found', `案例内没有 ground_truth.json：${repoRelative(gtPath)}`);
      }
      const gt = readJSON(gtPath, 'ground_truth.json');

      const inc = gt.incremental && gt.incremental.baseline;
      const baseline = inc ? resolveCaseDir(path.resolve(caseDir, inc)) : null;
      const result = runReview(caseDir, baseline, null);
      const ev = evaluate(gt, result);

      const status = (gt.review && gt.review.status) || null;
      const approved = status === 'approved';

      return {
        case: result.case,
        mode: result.scope ? 'incremental' : 'full',
        gtReview: {
          status,
          approved,
          reviewedBy: (gt.review && gt.review.reviewedBy) || null,
          reviewedAt: (gt.review && gt.review.reviewedAt) || null,
        },
        counts: ev.counts,
        metrics: ev.metrics,
        byCategory: ev.byCategory,
        missed: (ev.details.missed || []).map(lightItem),
        falsePositives: (ev.details.falsePositives || []).map(lightItem),
        insufficient: (ev.details.insufficient || []).map(lightItem),
        invalid: (ev.details.invalid || []).map(lightItem),
        scope: result.scope
          ? {
              baseline: result.scope.baseline,
              affectedNets: result.scope.diff.affectedNets,
              counts: result.scope.counts,
              warnings: result.scope.warnings,
            }
          : null,
        caveat: approved
          ? null
          : 'ground truth 未经人工确认，本次数字仅可用于回归对比，不能作为正式召回率/误报率结论。',
        note: '本工具不落盘。需要完整 Markdown 报告请用 node eval/run_eval.js。',
      };
    },
  },

  {
    name: 'export_topology',
    title: '从嘉立创 EDA 导出拓扑',
    description:
      '驱动嘉立创 EDA 专业版 CLI，从当前已打开的工程导出结构化拓扑。' +
      '脚本路径写死在代码里（scripts/extract_topology.js），模型只能给出参路径与会话号，' +
      '不能指定脚本，也不能拼命令行。默认 execute=false，只返回将要执行的命令供核验。',
    readOnly: false,
    sideEffects: 'execute=true 时在宿主 EDA 客户端内执行导出脚本，并写入 outPath',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['outPath'],
      properties: {
        outPath: { type: 'string', minLength: 1, description: '输出文件路径，须在仓库内' },
        sessionId: { type: 'string', minLength: 1, description: 'EDA 会话号；execute=true 时必填' },
        execute: { type: 'boolean', description: '默认 false（只规划不执行）' },
        overwrite: { type: 'boolean', description: 'outPath 已存在时是否覆盖，默认 false' },
      },
    },
    async handler(args) {
      const outPath = resolveInRepo(args.outPath);
      if (fs.existsSync(outPath) && args.overwrite !== true) {
        throw new ToolError(
          'already_exists',
          `输出文件已存在：${repoRelative(outPath)}`,
          '确认要覆盖请传 overwrite=true。'
        );
      }

      const script = path.join(REPO, 'scripts', 'extract_topology.js');
      if (!fs.existsSync(script)) {
        throw new ToolError('internal_error', `导出脚本缺失：${repoRelative(script)}`);
      }

      const argv = ['invoke'];
      if (args.sessionId) argv.push('--session', args.sessionId);
      argv.push('--code-file', script, '--args', JSON.stringify({ outPath }));

      const bin = process.env.LCEDA_CLI || 'lceda-pro';
      const command = { bin, argv, display: displayCommand(bin, argv) };

      if (args.execute !== true) {
        return {
          executed: false,
          command,
          outPath: repoRelative(outPath),
          note:
            '未执行。execute=true 才会真正调用 EDA CLI；调用前需已在宿主客户端打开工程并取得会话号。' +
            '脚本路径由代码固定，模型无法指定。',
        };
      }

      if (!args.sessionId) {
        throw new ToolError('invalid_arguments', 'execute=true 时必须提供 sessionId', '先在宿主客户端打开工程并取得会话号。');
      }

      const { err, stdout, stderr } = await execFileAsync(bin, argv, 120000);
      if (err && err.code === 'ENOENT') {
        throw new ToolError(
          'cli_not_found',
          `找不到 EDA CLI：${bin}`,
          '用环境变量 LCEDA_CLI 指向 lceda-pro 可执行文件，或把它加入 PATH。'
        );
      }
      return {
        executed: true,
        exitCode: exitCodeOf(err),
        command,
        outPath: repoRelative(outPath),
        outputCreated: fs.existsSync(outPath),
        stdoutTail: tail(stdout),
        stderrTail: tail(stderr),
        note: 'exitCode 非 0 时不要假定 outPath 可用；outputCreated 才是文件是否真的产出。',
      };
    },
  },

  {
    name: 'extract_datasheets',
    title: '从器件手册抽取参数',
    description:
      '对案例内的器件跑「下载手册 → 分页文本 → 模型抽取 → 机器校验」，产出 datasheets.json。' +
      '会调用真实模型并消耗额度，且抽取不幂等（同一手册两次结果可能不同），' +
      '因此必须显式传 confirm=true。dryRun=true 时只返回将执行的命令。',
    readOnly: false,
    sideEffects: '写入 <caseDir>/datasheets.json；调用模型并消耗额度；下载手册 PDF 到 .cache/',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['caseDir', 'provider', 'confirm'],
      properties: {
        caseDir: { type: 'string', minLength: 1 },
        provider: {
          type: 'string',
          enum: Object.keys(REGISTRY),
          description: '模型厂商；mock 为离线桩，不产生真实抽取结果',
        },
        model: { type: 'string', minLength: 1, maxLength: 80, pattern: '^[A-Za-z0-9._/\\-]+$' },
        designators: {
          type: 'array',
          minItems: 1,
          items: { type: 'string', pattern: '^[A-Za-z][A-Za-z0-9._\\-]{0,31}$' },
          description: '只抽取这些位号；不给则按类别优先级抽取',
        },
        force: { type: 'boolean', description: '覆盖已有输出（默认合并）' },
        dryRun: { type: 'boolean', description: '只返回将执行的命令，不执行' },
        confirm: {
          const: true,
          description: '必须为 true：确认本次调用会消耗模型额度并改写 datasheets.json',
        },
      },
    },
    async handler(args) {
      const caseDir = resolveCaseDir(args.caseDir);
      const script = path.join(REPO, 'scripts', 'extract_datasheets.js');
      if (!fs.existsSync(script)) {
        throw new ToolError('internal_error', `抽取脚本缺失：${repoRelative(script)}`);
      }

      const argv = [script, caseDir, '--provider', args.provider];
      if (args.model) argv.push('--model', args.model);
      if (args.designators && args.designators.length) argv.push('--designator', args.designators.join(','));
      if (args.force === true) argv.push('--force');

      const outPath = path.join(caseDir, 'datasheets.json');
      const bin = process.execPath;
      const command = { bin, argv, display: displayCommand(bin, argv) };

      if (args.dryRun === true) {
        return {
          executed: false,
          command,
          outPath: repoRelative(outPath),
          note: '未执行。脚本路径由代码固定，密钥只从环境变量读取，不会出现在命令或输出里。',
        };
      }

      const before = fs.existsSync(outPath) ? fs.statSync(outPath).mtimeMs : null;
      const { err, stdout, stderr } = await execFileAsync(bin, argv, 1800000);
      const after = fs.existsSync(outPath) ? fs.statSync(outPath).mtimeMs : null;

      let generatedBy = null;
      if (after !== null) {
        try {
          const j = JSON.parse(fs.readFileSync(outPath, 'utf8'));
          generatedBy = j.generatedBy || null;
        } catch (e) {
          generatedBy = null;
        }
      }

      return {
        executed: true,
        exitCode: exitCodeOf(err),
        command,
        outPath: repoRelative(outPath),
        outputUpdated: after !== null && (before === null || after > before),
        generatedBy,
        stdoutTail: tail(stdout),
        stderrTail: tail(stderr),
        note:
          '抽取不幂等：同一手册两次抽取的参数可能不同，datasheets.json 必须视为快照而非事实。' +
          'generatedBy 记录了实际厂商，产物与手册原文不一致时以原文为准。',
      };
    },
  },
];

// ---------- 调度 ----------

function findTool(name) {
  return TOOLS.find((t) => t.name === name) || null;
}

function fail(tool, code, message, hint, details) {
  const error = { code, message: scrub(message), hint: hint || null };
  if (details) error.details = details;
  return { ok: false, tool: tool || null, error };
}

async function callTool(name, args) {
  const tool = findTool(name);
  if (!tool) {
    return fail(
      name,
      'unknown_tool',
      `未知工具：${name}`,
      `可用工具：${TOOLS.map((t) => t.name).join(', ')}`
    );
  }

  const a = args === undefined || args === null ? {} : args;
  if (!isPlainObject(a)) {
    return fail(name, 'invalid_arguments', '参数必须是 JSON 对象', '工具层不接受字符串形式的命令行参数。');
  }

  const errs = validate(tool.inputSchema, a);
  if (errs.length) {
    return fail(
      name,
      'invalid_arguments',
      errs.map((e) => `${e.path}: ${e.message}`).join('；'),
      '参数必须严格符合 inputSchema；未声明的参数一律拒绝，不做静默忽略。',
      errs
    );
  }

  try {
    const data = await tool.handler(a);
    return { ok: true, tool: name, data };
  } catch (e) {
    if (e instanceof SandboxError) return fail(name, e.code, e.message, e.hint);
    if (e instanceof ToolError) return fail(name, e.code, e.message, e.hint);
    return fail(
      name,
      'internal_error',
      e && e.message ? e.message : String(e),
      '这是工具层自身缺陷，请连同入参一起反馈，不要绕过工具层直接调 CLI。'
    );
  }
}

// 清单刻意不含时间戳：这样 skill/tools.json 可以被测试逐字节比对，防止与代码漂移。
function toolSchemas() {
  return TOOLS.map((t) => ({
    name: t.name,
    title: t.title,
    description: t.description,
    readOnly: t.readOnly,
    sideEffects: t.sideEffects,
    inputSchema: t.inputSchema,
  }));
}

function manifest() {
  return {
    schema: 'jlceda-safety-agent-tools/1',
    generatedFrom: 'src/agent/tools.js',
    note:
      '由 `node src/agent/tools.js --write-schema` 生成，请勿手改。' +
      '形状与 MCP tools/list 的条目一致（name / description / inputSchema）。',
    guarantees: [
      '没有通用命令执行工具：工具名是枚举，参数是封闭 schema，未声明的参数一律拒绝。',
      '子进程命令行由代码拼装，脚本路径写死，模型不能指定脚本或传入命令行字符串。',
      '所有路径参数必须落在本仓库内：路径沙箱（src/agent/sandbox.js）拒绝越界、.git 与符号链接逃逸。',
      '工具输出经过密钥脱敏，不回显任何 *_API_KEY / *_TOKEN 的值。',
      '不提供写回工程的入口：修复补丁与 Dry-Run 尚未实现，工具层不暴露未验证的能力。',
    ],
    tools: toolSchemas(),
  };
}

// ---------- CLI ----------

function usage() {
  return [
    '用法：',
    '  node src/agent/tools.js --list',
    '  node src/agent/tools.js --schema',
    '  node src/agent/tools.js --write-schema',
    '  node src/agent/tools.js call <tool> --json \'<json>\'',
    '  node src/agent/tools.js call <tool> --json-file <仓库内路径>',
    '  node src/agent/tools.js call <tool> --json -        # 从 stdin 读',
  ].join('\n');
}

async function main() {
  const argv = process.argv.slice(2);
  if (!argv.length) {
    console.error(usage());
    process.exit(2);
  }

  if (argv[0] === '--list') {
    for (const t of TOOLS) {
      console.log(`${t.name.padEnd(20)} ${t.readOnly ? '只读' : '可写'}  ${t.title}`);
    }
    console.log('');
    console.log('用 --schema 查看全部入参 schema。');
    return;
  }

  if (argv[0] === '--schema') {
    process.stdout.write(JSON.stringify(manifest(), null, 2) + '\n');
    return;
  }

  if (argv[0] === '--write-schema') {
    const dir = path.join(REPO, 'skill');
    fs.mkdirSync(dir, { recursive: true });
    const p = path.join(dir, 'tools.json');
    fs.writeFileSync(p, JSON.stringify(manifest(), null, 2) + '\n', 'utf8');
    console.log(`已写入 ${repoRelative(p)}`);
    return;
  }

  if (argv[0] !== 'call') {
    console.error(usage());
    process.exit(2);
  }

  const name = argv[1];
  if (!name) {
    console.error('缺少工具名');
    console.error(usage());
    process.exit(2);
  }

  const jIdx = argv.indexOf('--json');
  const fIdx = argv.indexOf('--json-file');
  let raw = '{}';
  try {
    if (jIdx >= 0) {
      const v = argv[jIdx + 1];
      raw = v === '-' ? fs.readFileSync(0, 'utf8') : v;
    } else if (fIdx >= 0) {
      const p = resolveInRepo(argv[fIdx + 1], { mustExist: true, mustBeFile: true });
      raw = fs.readFileSync(p, 'utf8');
    }
  } catch (e) {
    const res =
      e instanceof SandboxError
        ? fail(name, e.code, e.message, e.hint)
        : fail(name, 'not_found', e.message);
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    process.exit(1);
  }

  let args;
  try {
    args = raw && raw.trim() ? JSON.parse(raw) : {};
  } catch (e) {
    const res = fail(name, 'invalid_arguments', `参数不是合法 JSON：${e.message}`);
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    process.exit(1);
  }

  const res = await callTool(name, args);
  process.stdout.write(JSON.stringify(res, null, 2) + '\n');
  process.exit(res.ok ? 0 : 1);
}

if (require.main === module) {
  main().catch((e) => {
    console.error(`工具层异常: ${scrub(e && e.message ? e.message : String(e))}`);
    process.exit(1);
  });
}

module.exports = { TOOLS, callTool, findTool, toolSchemas, manifest, howToVerify, scrub };
