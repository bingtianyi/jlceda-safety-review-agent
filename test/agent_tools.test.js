'use strict';

// Agent 工具层自检。
//
// 用法：
//   node test/agent_tools.test.js
//
// 【这组测试真正要防的是什么】
// 工具层是模型与本地代码之间的边界。它一旦松了，后面所有约束都失效：
//
//   - 出现一个"通用命令执行"工具 → 模型可以拼任意 CLI，验收表里
//     「模型不直接拼 CLI 参数」这条直接不成立；
//   - 参数校验改成"忽略未声明参数" → 模型以为 shell:true 生效了，实际没有；
//   - 路径沙箱漏掉符号链接 → 「不读仓库外」变成靠提示词自觉；
//   - 工具输出里夹带密钥 → 密钥进了对话记录。
//
// 因此本文件的重点是**边界测试**，不是功能测试：
// 该拒绝的必须拒绝，且拒绝得可解释（错误码 + 路径 + 提示）。
// 功能正确性（审查、追溯、评测）只做必要的回归断言，那部分由引擎自己的测试负责。

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { validate } = require('../src/agent/schema');
const { resolveInRepo, repoRelative, REPO } = require('../src/agent/sandbox');
const { TOOLS, callTool, manifest, scrub } = require('../src/agent/tools');

const CASE2 = 'cases/case2-synthetic-cross-domain';
const CASE3 = 'cases/case3-incremental-missing-datasheet';

const tests = [];
const tmpDirs = [];
let skipped = 0;

function test(name, fn) {
  tests.push({ name, fn });
}

function skip(name, why) {
  skipped++;
  console.log(`  skip ${name}（${why}）`);
}

function mkTmp(prefix) {
  const base = path.join(REPO, 'tmp');
  fs.mkdirSync(base, { recursive: true });
  const d = fs.mkdtempSync(path.join(base, prefix));
  tmpDirs.push(d);
  return d;
}

async function ok(name, args) {
  const r = await callTool(name, args);
  assert.strictEqual(r.ok, true, `期望成功，实际 ${r.error && r.error.code}: ${r.error && r.error.message}`);
  return r.data;
}

async function err(name, args, code) {
  const r = await callTool(name, args);
  assert.strictEqual(r.ok, false, '期望被拒绝，实际成功了 —— 边界失效');
  assert.strictEqual(
    r.error.code,
    code,
    `期望错误码 ${code}，实际 ${r.error.code}: ${r.error.message}`
  );
  return r.error;
}

function collectPropNames(schema, out) {
  const acc = out || [];
  if (!schema || typeof schema !== 'object') return acc;
  if (schema.properties) {
    for (const [k, v] of Object.entries(schema.properties)) {
      acc.push(k);
      collectPropNames(v, acc);
    }
  }
  if (schema.items) collectPropNames(schema.items, acc);
  return acc;
}

// ============ A. 清单与 schema 自身 ============

test('skill/tools.json 与代码生成的清单逐字节一致（防漂移）', () => {
  const p = path.join(REPO, 'skill', 'tools.json');
  assert.ok(fs.existsSync(p), 'skill/tools.json 不存在，先跑 node src/agent/tools.js --write-schema');
  // 必须先归一化换行：Windows 上 git 检出常为 CRLF（core.autocrlf），
  // 而 --write-schema 写出的是 LF。不归一化会让「防漂移」断言在别的机器上假失败。
  const norm = (s) => s.replace(/\r\n/g, '\n');
  const onDisk = norm(fs.readFileSync(p, 'utf8'));
  const expected = norm(JSON.stringify(manifest(), null, 2) + '\n');
  assert.strictEqual(onDisk, expected, 'tools.json 与 src/agent/tools.js 不一致，重新生成');
});

test('工具名唯一、描述非空、schema 封闭', () => {
  const names = TOOLS.map((t) => t.name);
  assert.strictEqual(new Set(names).size, names.length, '工具名重复');
  for (const t of TOOLS) {
    assert.ok(t.description && t.description.length > 20, `${t.name} 描述过短，模型看不懂怎么用`);
    assert.strictEqual(t.inputSchema.type, 'object', `${t.name} 的 schema 根类型必须是 object`);
    assert.strictEqual(
      t.inputSchema.additionalProperties,
      false,
      `${t.name} 的 schema 必须封闭（additionalProperties: false）`
    );
    assert.ok(t.sideEffects && t.sideEffects.length > 0, `${t.name} 必须声明 sideEffects`);
  }
});

test('工具集合与预期完全一致（防止悄悄加入写回或通用执行入口）', () => {
  const expected = [
    'describe_rules',
    'evaluate_case',
    'export_topology',
    'extract_datasheets',
    'inspect_topology',
    'list_cases',
    'review_board',
    'trace_finding',
  ];
  assert.deepStrictEqual(TOOLS.map((t) => t.name).sort(), expected);
});

test('没有任何工具接受自由命令参数', () => {
  const forbidden = new Set([
    'command', 'cmd', 'args', 'argv', 'shell', 'script', 'env', 'exec', 'eval',
    'code', 'codefile', 'stdin', 'cwd', 'raw', 'prompt', 'input',
  ]);
  for (const t of TOOLS) {
    for (const name of collectPropNames(t.inputSchema)) {
      assert.ok(
        !forbidden.has(String(name).toLowerCase()),
        `${t.name} 出现了可传入任意命令的参数 ${name}`
      );
    }
    // 只拦「整名就是执行入口」的工具：evaluate_case 这类领域工具不能被前缀误伤，
    // 因此要求 exec/eval 后面紧跟下划线或结束。
    assert.ok(
      !/^(run|exec|shell|bash|cmd|eval|spawn|system)(_|$)/i.test(t.name),
      `工具名 ${t.name} 看起来像通用执行入口`
    );
  }
});

test('工具层不经过 shell：子进程一律 execFile，且不传 shell 选项', () => {
  const src = fs.readFileSync(path.join(REPO, 'src', 'agent', 'tools.js'), 'utf8');
  assert.ok(/execFile\(/.test(src), '应使用 execFile');
  assert.ok(!/shell\s*:\s*true/.test(src), '不得启用 shell');
  assert.ok(!/\bexecSync\(/.test(src), '不得使用 execSync');
  assert.ok(!/\bspawnSync\(/.test(src), '不得使用 spawnSync');
  assert.ok(!/child_process'\)\.exec\b/.test(src), '不得使用 exec（会走 shell）');
});

test('只读工具不得带写入相关参数', () => {
  const writeish = new Set(['savefindings', 'execute', 'overwrite', 'force', 'confirm']);
  for (const t of TOOLS.filter((x) => x.readOnly)) {
    for (const name of collectPropNames(t.inputSchema)) {
      assert.ok(!writeish.has(String(name).toLowerCase()), `只读工具 ${t.name} 带写入参数 ${name}`);
    }
  }
});

test('会进子进程参数的字符串必须受限（enum 或 pattern）', () => {
  const ds = TOOLS.find((t) => t.name === 'extract_datasheets');
  const props = ds.inputSchema.properties;
  assert.ok(Array.isArray(props.provider.enum) && props.provider.enum.length > 0, 'provider 必须是 enum');
  assert.ok(props.model.pattern, 'model 必须有 pattern');
  assert.ok(props.designators.items.pattern, 'designators 的元素必须有 pattern');
  assert.strictEqual(props.confirm.const, true, 'confirm 必须是 const true');
});

test('清单声明了边界保证', () => {
  const m = manifest();
  assert.ok(Array.isArray(m.guarantees) && m.guarantees.length >= 4);
  assert.ok(/没有通用命令执行工具/.test(m.guarantees.join('')));
  assert.ok(/沙箱/.test(m.guarantees.join('')));
});

// ============ B. 入参校验器 ============

test('校验器：类型 / enum / 必填 / 未知参数 / const / 边界', () => {
  const schema = {
    type: 'object',
    additionalProperties: false,
    required: ['a'],
    properties: {
      a: { type: 'string', minLength: 2, maxLength: 4 },
      b: { type: 'integer', minimum: 1, maximum: 3 },
      c: { type: 'string', enum: ['x', 'y'] },
      d: { const: true },
      e: { type: 'array', minItems: 1, maxItems: 2, items: { type: 'string', pattern: '^[A-Z]+$' } },
    },
  };
  assert.deepStrictEqual(validate(schema, { a: 'ab' }), []);
  assert.strictEqual(validate(schema, {}).length, 1);
  assert.strictEqual(validate(schema, { a: 'a' }).length, 1, 'minLength 应生效');
  assert.strictEqual(validate(schema, { a: 'abcde' }).length, 1, 'maxLength 应生效');
  assert.strictEqual(validate(schema, { a: 'ab', b: 9 }).length, 1, 'maximum 应生效');
  assert.strictEqual(validate(schema, { a: 'ab', b: 1.5 }).length, 1, 'integer 应拒绝小数');
  assert.strictEqual(validate(schema, { a: 'ab', c: 'z' }).length, 1, 'enum 应生效');
  assert.strictEqual(validate(schema, { a: 'ab', d: false }).length, 1, 'const 应生效');
  assert.strictEqual(validate(schema, { a: 'ab', e: [] }).length, 1, 'minItems 应生效');
  assert.strictEqual(validate(schema, { a: 'ab', e: ['AB', 'cd'] }).length, 1, '数组元素 pattern 应生效');
  assert.strictEqual(validate(schema, { a: 'ab', zz: 1 }).length, 1, '未知参数应被拒绝');
  assert.strictEqual(validate(schema, 'not-an-object').length, 1, '根类型应被检查');
});

test('校验器：类型不符时不再产生连带噪音', () => {
  const errs = validate({ type: 'object', properties: { n: { type: 'integer', minimum: 5 } } }, { n: 'x' });
  assert.strictEqual(errs.length, 1, `应只有 1 条错误，实际 ${errs.length}`);
});

test('工具层：未声明参数被拒绝而不是忽略', async () => {
  const e = await err('review_board', { caseDir: CASE2, shell: true }, 'invalid_arguments');
  assert.match(e.message, /未声明的参数/);
  assert.match(e.message, /shell/);
});

test('工具层：未实现的规则名被 enum 拒绝（不能拿它凑命中）', async () => {
  const e = await err('review_board', { caseDir: CASE2, rules: ['mos_soa_exceeded'] }, 'invalid_arguments');
  assert.match(e.message, /取值必须是/);
});

test('工具层：类型错误被拒绝', async () => {
  await err('inspect_topology', { caseDir: CASE2, limit: '200' }, 'invalid_arguments');
});

test('工具层：未知工具与非法参数类型', async () => {
  const e = await err('run_shell', {}, 'unknown_tool');
  assert.match(e.hint, /可用工具/);
  await err('list_cases', 'cases/case2', 'invalid_arguments');
});

test('工具层：参数不是合法 JSON 时给出可解释错误（CLI 层）', () => {
  // 这一条走 CLI，因为 JSON.parse 在 CLI 层。
  const { execFileSync } = require('child_process');
  let out = '';
  try {
    execFileSync(process.execPath, [path.join(REPO, 'src', 'agent', 'tools.js'), 'call', 'list_cases', '--json', '{oops'], {
      encoding: 'utf8',
    });
  } catch (e) {
    out = e.stdout || '';
  }
  const r = JSON.parse(out);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.error.code, 'invalid_arguments');
  assert.match(r.error.message, /不是合法 JSON/);
});

// ============ C. 路径沙箱 ============

test('沙箱：仓库外路径一律拒绝', () => {
  for (const p of ['../eda比赛', 'E:/Windows', 'cases/../../..', '/etc/passwd', 'C:/Users']) {
    assert.throws(() => resolveInRepo(p), (e) => e.code === 'path_outside_repo', `未拒绝：${p}`);
  }
});

test('沙箱：.git 被拒绝', () => {
  assert.throws(() => resolveInRepo('.git'), (e) => e.code === 'path_outside_repo');
  assert.throws(() => resolveInRepo('.git/config'), (e) => e.code === 'path_outside_repo');
});

test('沙箱：仓库内路径通过，且返回绝对路径', () => {
  const p = resolveInRepo('cases/case2-synthetic-cross-domain');
  assert.ok(path.isAbsolute(p));
  assert.strictEqual(repoRelative(p), CASE2);
});

test('沙箱：空路径被拒绝', () => {
  assert.throws(() => resolveInRepo(''), (e) => e.code === 'invalid_path');
  assert.throws(() => resolveInRepo('   '), (e) => e.code === 'invalid_path');
});

test('沙箱：符号链接（junction）逃逸被拒绝', () => {
  const d = mkTmp('agent-link-');
  const link = path.join(d, 'out');
  try {
    fs.symlinkSync(os.tmpdir(), link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (e) {
    skip('符号链接逃逸', `当前环境无法创建链接：${e.code || e.message}`);
    return;
  }
  const target = path.join(link, 'x.json');
  assert.throws(
    () => resolveInRepo(repoRelative(target)),
    (e) => e.code === 'path_outside_repo',
    '经链接跳出仓库却未被拒绝'
  );
});

test('工具层：caseDir 越界时错误可解释', async () => {
  const e = await err('inspect_topology', { caseDir: '../eda比赛' }, 'path_outside_repo');
  assert.match(e.hint, /仓库/);
});

test('工具层：不存在的案例报 not_found', async () => {
  await err('inspect_topology', { caseDir: 'cases/does-not-exist' }, 'not_found');
});

// ============ D. 只读工具正确性 ============

test('list_cases：四个案例，GT 全部已确认，case3 带增量基线', async () => {
  const d = await ok('list_cases', {});
  assert.strictEqual(d.cases.length, 4);
  for (const c of d.cases) {
    assert.ok(c.groundTruth && c.groundTruth.approved === true, `${c.caseId} 的 GT 应为 approved`);
  }
  const c3 = d.cases.find((c) => c.caseId.startsWith('case3'));
  assert.strictEqual(c3.groundTruth.incrementalBaseline, '../case2-synthetic-cross-domain');
  assert.strictEqual(c3.hasDatasheets, true);
  // case4 是两条纯拓扑规则的召回基准，必须也在列表里 —— 否则评审看不到它
  const c4 = d.cases.find((c) => c.caseId.startsWith('case4'));
  assert.ok(c4, 'case4 应出现在案例列表里');
  assert.strictEqual(c4.hasDatasheets, true);
});

test('describe_rules：10 类，5 类已实现（6 条规则），且已实现的都是不读手册的类别加跨电压域', async () => {
  const d = await ok('describe_rules', {});
  assert.strictEqual(d.summary.total, 10);
  assert.strictEqual(d.summary.implemented, 5);
  assert.strictEqual(d.summary.implementedRules, 6);
  // 规则名 ≠ 类别名：decoupling_insufficient 由两条规则共同覆盖
  assert.deepStrictEqual(d.implementedRules, [
    'cross_domain_direct_connect',
    'decoupling_insufficient',
    'missing_termination',
    'sch_pcb_mismatch',
    'decoupling_placement_far',
    'process_margin',
  ]);
  // 类别顺序跟随 taxonomy（单一事实来源），不是规则注册顺序
  assert.deepStrictEqual(d.implementedCategories, [
    'cross_domain_direct_connect',
    'missing_termination',
    'decoupling_insufficient',
    'sch_pcb_mismatch',
    'process_margin_insufficient',
  ]);
  assert.ok(d.summary.notImplemented.includes('mos_soa_exceeded'));
  assert.ok(d.categories.every((c) => typeof c.needsDatasheet === 'boolean'));
  // 纯拓扑 / 纯工程规则必须标 needsDatasheet: false —— taxonomy 与实现不一致会让评审误判能力边界
  const byCat = Object.fromEntries(d.categories.map((c) => [c.category, c]));
  assert.strictEqual(byCat.decoupling_insufficient.needsDatasheet, false);
  assert.strictEqual(byCat.missing_termination.needsDatasheet, false);
  assert.strictEqual(byCat.sch_pcb_mismatch.needsDatasheet, false);
  assert.strictEqual(byCat.process_margin_insufficient.needsDatasheet, false);
  assert.strictEqual(byCat.decoupling_insufficient.implemented, true);
  assert.strictEqual(byCat.missing_termination.implemented, true);
  assert.strictEqual(byCat.sch_pcb_mismatch.implemented, true);
  assert.strictEqual(byCat.process_margin_insufficient.implemented, true);
  // 一个类别可以有多条规则，且每条规则都必须映射到已定义类别
  assert.deepStrictEqual(byCat.decoupling_insufficient.rules, [
    'decoupling_insufficient',
    'decoupling_placement_far',
  ]);
  assert.deepStrictEqual(byCat.process_margin_insufficient.rules, ['process_margin']);
  for (const r of d.implementedRules) {
    assert.ok(
      d.categories.some((c) => c.rules.includes(r)),
      `规则 ${r} 没有落在任何类别上`
    );
  }
  // 唯一读手册的已实现类别仍只有跨电压域
  assert.strictEqual(
    d.categories.filter((c) => c.implemented && c.needsDatasheet).map((c) => c.category).join(','),
    'cross_domain_direct_connect'
  );
});

test('inspect_topology：summary 与 topology.json 的 stats 一致', async () => {
  const d = await ok('inspect_topology', { caseDir: CASE2 });
  const t = JSON.parse(fs.readFileSync(path.join(REPO, CASE2, 'topology.json'), 'utf8'));
  assert.strictEqual(d.componentCount, t.stats.componentCount);
  assert.strictEqual(d.netCount, t.stats.netCount);
  assert.strictEqual(d.pinCount, t.stats.pinCount);
  assert.deepStrictEqual(d.designators, t.components.map((c) => c.designator));
});

test('inspect_topology：designator / net 过滤生效', async () => {
  const comps = await ok('inspect_topology', { caseDir: CASE2, view: 'components', designator: 'u2' });
  assert.strictEqual(comps.total, 1);
  assert.strictEqual(comps.rows[0].designator, 'U2');
  const nets = await ok('inspect_topology', { caseDir: CASE2, view: 'nets', net: 'SIG_TO_1V8' });
  assert.strictEqual(nets.total, 1);
  assert.strictEqual(nets.rows[0].pins.length, 2);
});

test('inspect_topology：limit 截断必须标记 truncated', async () => {
  const d = await ok('inspect_topology', { caseDir: CASE2, view: 'pins', limit: 2 });
  assert.strictEqual(d.returned, 2);
  assert.strictEqual(d.truncated, true);
  assert.ok(/截断/.test(d.note));
});

test('inspect_topology：不返回电源轨推断（那是引擎的输出）', async () => {
  const d = await ok('inspect_topology', { caseDir: CASE2 });
  assert.strictEqual(d.powerRails, undefined);
  assert.match(d.note, /review_board/);
});

// ============ E. 审查与追溯 ============

test('review_board：case2 报 1 条确认结论，默认不写文件', async () => {
  const p = path.join(REPO, CASE2, 'findings.json');
  const before = fs.existsSync(p) ? fs.statSync(p).mtimeMs : null;
  const d = await ok('review_board', { caseDir: CASE2 });
  assert.strictEqual(d.mode, 'full');
  assert.strictEqual(d.counts.confirmed, 1);
  assert.strictEqual(d.savedTo, null);
  assert.ok(d.findings[0].evidence.chain.length >= 2, '证据链应至少含驱动与允许两条');
  const after = fs.existsSync(p) ? fs.statSync(p).mtimeMs : null;
  assert.strictEqual(after, before, '默认不该写 findings.json');
});

test('review_board：saveFindings=true 才落盘，且落在案例目录内', async () => {
  const p = path.join(REPO, CASE2, 'findings.json');
  const had = fs.existsSync(p);
  const backup = had ? fs.readFileSync(p, 'utf8') : null;
  try {
    const d = await ok('review_board', { caseDir: CASE2, saveFindings: true });
    assert.strictEqual(d.savedTo, `${CASE2}/findings.json`);
    assert.ok(fs.existsSync(p));
  } finally {
    if (had) fs.writeFileSync(p, backup, 'utf8');
    else if (fs.existsSync(p)) fs.rmSync(p);
  }
});

test('review_board：增量模式只报受影响部分', async () => {
  const d = await ok('review_board', { caseDir: CASE3, baseline: CASE2 });
  assert.strictEqual(d.mode, 'incremental');
  assert.strictEqual(d.counts.total, 2);
  assert.strictEqual(d.counts.confirmed, 1);
  assert.strictEqual(d.counts.insufficient, 1);
  assert.deepStrictEqual(d.scope.diff.affectedNets.sort(), ['1V8', 'GND', 'SIG_TO_1V8']);
  assert.ok(d.inherited.nets.includes('SIG_TO_3V3'), '未改动的网络必须归入继承');
  assert.deepStrictEqual(d.scope.warnings, [], '影响面判定正确时不应有升级告警');
  assert.ok(!d.findings.some((f) => (f.nets || []).includes('SIG_TO_3V3')), '未改动网络不应出现在报告里');
});

test('trace_finding：每条证据都给出可核验步骤，并带出拓扑原始记录', async () => {
  const d = await ok('trace_finding', { caseDir: CASE2, findingId: 'F1' });
  assert.strictEqual(d.finding.status, 'confirmed');
  assert.ok(d.verification.steps.length >= 2);
  for (const s of d.verification.steps) {
    assert.ok(s.howToVerify && s.howToVerify.length > 10, '每条证据都必须说明怎么核验');
  }
  assert.ok(d.verification.steps.some((s) => /打开器件手册/.test(s.howToVerify)));
  const pinRefs = d.verification.pins.map((p) => p.ref).sort();
  assert.deepStrictEqual(pinRefs, ['U1.3', 'U2.3']);
  assert.ok(d.verification.pins.every((p) => p.net === 'SIG_TO_1V8'));
  assert.ok(d.verification.datasheetRecords.U2, '应带出 U2 的手册条目');
  assert.match(d.verification.datasheetRecords.U2.parameters.input_voltage_abs_max.source, /第 4 页/);
  assert.match(d.verdict, /可支撑确认结论/);
});

test('trace_finding：依据不足的结论必须明说不得当作已确认', async () => {
  const d = await ok('trace_finding', { caseDir: CASE3, findingId: 'F2', baseline: CASE2 });
  assert.strictEqual(d.finding.status, 'insufficient_evidence');
  assert.ok(d.finding.missing.length > 0, '必须列出缺什么');
  assert.match(d.verdict, /不得当作已确认/);
  const unknownStep = d.verification.steps.find((s) => s.level === 'unknown');
  assert.ok(unknownStep, '证据链里应保留 unknown 这一条');
  assert.match(unknownStep.howToVerify, /禁止用推测值/);
});

test('trace_finding：编号不存在时报 not_found 并列出可用编号', async () => {
  const e = await err('trace_finding', { caseDir: CASE2, findingId: 'F9' }, 'not_found');
  assert.match(e.hint, /F1/);
});

test('trace_finding：接受不带 F 的编号', async () => {
  const d = await ok('trace_finding', { caseDir: CASE2, findingId: '1' });
  assert.strictEqual(d.finding.id, 'F1');
});

// ============ F. 评测 ============

test('evaluate_case：case2 召回 100%、零误报、GT 已确认', async () => {
  const d = await ok('evaluate_case', { caseDir: CASE2 });
  assert.strictEqual(d.gtReview.approved, true);
  assert.strictEqual(d.metrics.recall, 1);
  assert.strictEqual(d.counts.fp, 0);
  assert.strictEqual(d.metrics.evidenceRate, 1);
  assert.strictEqual(d.caveat, null);
});

test('evaluate_case：case3 走增量，且依据不足那条确实指向真实隐患', async () => {
  const d = await ok('evaluate_case', { caseDir: CASE3 });
  assert.strictEqual(d.mode, 'incremental');
  assert.strictEqual(d.scope.baseline, 'case2-synthetic-cross-domain');
  assert.strictEqual(d.counts.insufficient, 1);
  assert.strictEqual(d.counts.insufficientPointingReal, 1);
  assert.strictEqual(d.counts.fp, 0);
});

test('evaluate_case：GT 未确认时必须给出 caveat（数字不能当正式结论）', async () => {
  const dir = mkTmp('agent-pending-');
  const caseDir = path.join(dir, 'case-pending');
  fs.mkdirSync(caseDir);
  for (const f of ['topology.json', 'datasheets.json']) {
    fs.copyFileSync(path.join(REPO, CASE2, f), path.join(caseDir, f));
  }
  fs.writeFileSync(
    path.join(caseDir, 'ground_truth.json'),
    JSON.stringify(
      {
        caseId: 'case-pending',
        review: { status: 'pending_human_review' },
        hazards: [],
        expected: { hazardCount: 0 },
      },
      null,
      2
    ),
    'utf8'
  );
  const d = await ok('evaluate_case', { caseDir: repoRelative(caseDir) });
  assert.strictEqual(d.gtReview.approved, false);
  assert.ok(d.caveat && /不能作为正式/.test(d.caveat), '未确认 GT 必须带 caveat');
  assert.strictEqual(d.counts.fp, 1, '零 GT 案例上的结论应记为误报');
});

test('evaluate_case：没有 ground_truth.json 时报 not_found', async () => {
  const dir = mkTmp('agent-nogt-');
  await err('evaluate_case', { caseDir: repoRelative(dir) }, 'not_found');
});

// ============ G. 规划与执行类 ============

test('export_topology：默认只规划，脚本路径由代码固定', async () => {
  const d = await ok('export_topology', { outPath: 'tmp/agent-plan/topology.json' });
  assert.strictEqual(d.executed, false);
  const i = d.command.argv.indexOf('--code-file');
  assert.ok(i >= 0, '应使用 --code-file');
  assert.strictEqual(
    d.command.argv[i + 1],
    path.join(REPO, 'scripts', 'extract_topology.js'),
    '脚本路径必须是代码里写死的那一个'
  );
  assert.ok(!d.command.argv.some((a) => /extract_topology\.js/.test(a) && a !== d.command.argv[i + 1]));
});

test('export_topology：outPath 越界被拒绝', async () => {
  await err('export_topology', { outPath: '../outside/topology.json' }, 'path_outside_repo');
});

test('export_topology：目标已存在且未 overwrite 时拒绝', async () => {
  const dir = mkTmp('agent-exists-');
  const p = path.join(dir, 'topology.json');
  fs.writeFileSync(p, '{}', 'utf8');
  const e = await err('export_topology', { outPath: repoRelative(p) }, 'already_exists');
  assert.match(e.hint, /overwrite/);
});

test('export_topology：execute=true 缺 sessionId 被拒绝', async () => {
  await err('export_topology', { outPath: 'tmp/agent-plan2/topology.json', execute: true }, 'invalid_arguments');
});

test('export_topology：CLI 不存在时给出结构化错误而不是崩溃', async () => {
  const prev = process.env.LCEDA_CLI;
  process.env.LCEDA_CLI = path.join(REPO, 'tmp', 'definitely-not-a-cli.exe');
  try {
    const e = await err(
      'export_topology',
      { outPath: 'tmp/agent-plan3/topology.json', sessionId: 's1', execute: true },
      'cli_not_found'
    );
    assert.match(e.hint, /LCEDA_CLI/);
  } finally {
    if (prev === undefined) delete process.env.LCEDA_CLI;
    else process.env.LCEDA_CLI = prev;
  }
});

test('extract_datasheets：必须显式 confirm', async () => {
  const e = await err('extract_datasheets', { caseDir: CASE2, provider: 'mock' }, 'invalid_arguments');
  assert.match(e.message, /confirm/);
  await err('extract_datasheets', { caseDir: CASE2, provider: 'mock', confirm: false }, 'invalid_arguments');
});

test('extract_datasheets：dryRun 只返回命令，且不回显密钥', async () => {
  const prev = process.env.DASHSCOPE_API_KEY;
  process.env.DASHSCOPE_API_KEY = 'sk-test-secret-value-1234567890';
  try {
    const d = await ok('extract_datasheets', {
      caseDir: CASE2,
      provider: 'bailian-deepseek',
      designators: ['U2'],
      dryRun: true,
      confirm: true,
    });
    assert.strictEqual(d.executed, false);
    assert.ok(d.command.argv.includes('--provider'));
    assert.ok(d.command.argv.includes('--designator'));
    const dump = JSON.stringify(d);
    assert.ok(!dump.includes('sk-test-secret-value-1234567890'), '输出里出现了密钥');
  } finally {
    if (prev === undefined) delete process.env.DASHSCOPE_API_KEY;
    else process.env.DASHSCOPE_API_KEY = prev;
  }
});

test('extract_datasheets：位号与模型名里的非法字符被 pattern 拒绝', async () => {
  await err(
    'extract_datasheets',
    { caseDir: CASE2, provider: 'mock', designators: ['U1; rm -rf /'], dryRun: true, confirm: true },
    'invalid_arguments'
  );
  await err(
    'extract_datasheets',
    { caseDir: CASE2, provider: 'mock', model: 'x && calc', dryRun: true, confirm: true },
    'invalid_arguments'
  );
});

test('extract_datasheets：未知厂商被 enum 拒绝', async () => {
  await err(
    'extract_datasheets',
    { caseDir: CASE2, provider: 'not-a-vendor', dryRun: true, confirm: true },
    'invalid_arguments'
  );
});

test('脱敏：密钥值不出现在 scrub 结果里', () => {
  const prev = process.env.MY_TEST_API_KEY;
  process.env.MY_TEST_API_KEY = 'super-secret-abcdefghijklmn';
  try {
    const s = scrub('报错信息里夹带了 super-secret-abcdefghijklmn');
    assert.ok(!s.includes('super-secret-abcdefghijklmn'));
    assert.match(s, /\[REDACTED\]/);
  } finally {
    if (prev === undefined) delete process.env.MY_TEST_API_KEY;
    else process.env.MY_TEST_API_KEY = prev;
  }
});

// ============ 运行 ============

(async () => {
  let passed = 0;
  const failures = [];
  for (const t of tests) {
    try {
      await t.fn();
      passed++;
      console.log(`  ok  ${t.name}`);
    } catch (e) {
      failures.push({ name: t.name, message: e.message });
      console.log(`  FAIL ${t.name}\n       ${e.message}`);
    }
  }

  for (const d of tmpDirs) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch (_) {
      /* 临时目录清理失败不影响结论 */
    }
  }

  console.log('');
  console.log(`通过 ${passed} / ${tests.length}${skipped ? `（跳过 ${skipped}）` : ''}`);
  if (failures.length) {
    console.log('');
    console.log('失败项:');
    for (const f of failures) console.log(`  - ${f.name}: ${f.message}`);
    process.exit(1);
  }
  console.log('Agent 工具层自检全部通过');
})();
