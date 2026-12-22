'use strict';

// 厂商标注与横向评测指标自检。
//
// 用法：
//   node test/vendor_and_bench.test.js
//
// 【为什么这两件事必须测】
//
// 1. vendorForModel —— 阿里云百炼这类聚合平台用同一端点托管多家模型。
//    若 vendor 只按 provider 记录，`--provider qwen --model glm-5.4` 会把智谱
//    的模型记成"通义千问"。横向评测的厂商维度就是假的，评审照着产物核不出
//    用了谁家的模型 —— 而"多厂商实测"正是赛事的加分项。
//
// 2. 评测指标分层 —— 规则可用性只对有信号输入引脚的器件有意义。
//    把二极管算进去会得到虚假的"不可用"，那是指标误用而非模型问题。
//    这种错误如果不被测出来，会直接导致评测结论误导选型。

const assert = require('assert');

const { vendorForModel, REGISTRY } = require('../src/llm/provider');

let passed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (e) {
    failures.push({ name, message: e.message });
    console.log(`  FAIL ${name}\n       ${e.message}`);
  }
}

const BAILIAN = REGISTRY.qwen.baseURL;

console.log('厂商标注（vendorForModel）');

test('百炼托管的各家模型必须标注真实厂商', () => {
  const cases = [
    ['deepseek-v4.1-flash-1017', /DeepSeek/],
    ['qwen3.8-flash', /通义千问/],
    ['glm-5.4', /智谱/],
    ['kimi-k3', /Kimi/],
    ['kimi-k3.1-pro', /Kimi/],
    ['MiniMax/MiniMax-M4', /MiniMax/],
    ['stepfun/step-5', /StepFun/],
    ['xiaomi/mimo-v2.6-pro-ultraspeed', /小米/],
  ];
  for (const [model, re] of cases) {
    const v = vendorForModel(model, BAILIAN, '阿里云百炼（通义千问）');
    assert.match(v, re, `${model} 被标成 ${v}，应为 ${re}`);
  }
});

test('托管方命名空间前缀仍按模型族判定，不按前缀判定', () => {
  // vanchin/ 与 siliconflow/ 是托管方命名空间，模型族仍是 DeepSeek。
  // 若按首段前缀判定，这两条会被误标成"未知"或退回通义千问。
  assert.match(vendorForModel('vanchin/deepseek-v4.1-flash-1017', BAILIAN, 'x'), /DeepSeek/);
  assert.match(vendorForModel('siliconflow/deepseek-v3.2', BAILIAN, 'x'), /DeepSeek/);
  assert.match(vendorForModel('ZHIPU/GLM-5.4', BAILIAN, 'x'), /智谱/);
  assert.match(vendorForModel('kimi/kimi-k3.1-pro', BAILIAN, 'x'), /Kimi/);
});

test('通义前缀最短，必须最后匹配 —— 否则会误伤', () => {
  // 顺序错了的话，kimi/qwen 这类含 qwen 子串的 id 可能被抢先匹配。
  // 这里固化"DeepSeek 优先于通义"这一类顺序约束。
  const v = vendorForModel('deepseek-v4.1-flash-1017', BAILIAN, '阿里云百炼（通义千问）');
  assert.match(v, /DeepSeek/);
  assert.doesNotMatch(v, /通义/);
});

test('非聚合端点保留预设 vendor —— 不做无谓反查', () => {
  // DeepSeek 官方端点下的 deepseek-chat 显然就是 DeepSeek，
  // Anthropic 端点下也不该把 claude 反查成别的厂商。
  assert.strictEqual(
    vendorForModel('deepseek-chat', REGISTRY.deepseek.baseURL, REGISTRY.deepseek.vendor),
    REGISTRY.deepseek.vendor
  );
  assert.strictEqual(
    vendorForModel('claude-sonnet-4-20250514', REGISTRY.anthropic.baseURL, REGISTRY.anthropic.vendor),
    REGISTRY.anthropic.vendor
  );
});

test('离线桩必须仍是"非真实模型"，不得被反查覆盖', () => {
  const v = vendorForModel('mock-extractor', null, REGISTRY.mock.vendor);
  assert.strictEqual(v, REGISTRY.mock.vendor);
  assert.match(v, /非真实模型/);
});

test('无法识别的模型退回端点预设，不猜', () => {
  // 猜错厂商比标"未知"更糟 —— 产物会被当成某家的实测数据。
  const v = vendorForModel('some-brand-new-model-2027', BAILIAN, '阿里云百炼（通义千问）');
  assert.strictEqual(v, '阿里云百炼（通义千问）');
});

test('空模型名退回预设，不抛异常', () => {
  assert.strictEqual(vendorForModel('', BAILIAN, '预设'), '预设');
  assert.strictEqual(vendorForModel(null, BAILIAN, '预设'), '预设');
  assert.strictEqual(vendorForModel(undefined, BAILIAN, '预设'), '预设');
});

test('OpenRouter 同为聚合平台，同样按模型族反查', () => {
  const v = vendorForModel('anthropic/claude-3.5-sonnet', REGISTRY.openrouter.baseURL, 'OpenRouter');
  // claude 不在 MODEL_VENDORS 里，应退回预设而不是硬猜
  assert.strictEqual(v, 'OpenRouter');
  const v2 = vendorForModel('deepseek/deepseek-chat', REGISTRY.openrouter.baseURL, 'OpenRouter');
  assert.match(v2, /DeepSeek/);
});

console.log('');
console.log('引脚方向识别（cross_domain.pinFunction，直接测规则本身）');

// 直接测规则模块的导出，不复刻正则 —— 复刻品和真实实现脱节时测试仍会绿，
// 那样测到的只是"我的副本没变"，不是"规则没坏"。

const { pinFunction } = require('../src/engine/rules/cross_domain');

test('运放输入引脚必须判出方向（IN1+ / IN1-）', () => {
  // 这条测试第一次运行就失败了，暴露的是真实缺陷：
  // 正则写成 ^(IN|VI|...)\d*$，尾部的 + / - 被 $ 挡住，
  // 于是 TL072 的四个输入引脚全部落进 unknown。
  // 运放恰恰是跨电压域最典型的受检器件 —— 它有明确的
  // input_voltage_abs_max，却因方向判不出永远不成对检查。这是漏报。
  for (const name of ['IN1+', 'IN1-', 'IN2+', 'IN2-']) {
    const r = pinFunction({ designator: 'U3', pinNumber: '2', pinName: name }, null);
    assert.strictEqual(r.role, 'input', `${name} 被判成 ${r.role}，应为 input`);
    assert.strictEqual(r.level, 'verified');
  }
});

test('运放输出与电源引脚同样判出', () => {
  assert.strictEqual(pinFunction({ pinName: 'OUT1' }, null).role, 'output');
  assert.strictEqual(pinFunction({ pinName: 'OUT2' }, null).role, 'output');
  assert.strictEqual(pinFunction({ pinName: 'VCC+' }, null).role, 'power');
  assert.strictEqual(pinFunction({ pinName: 'VCC-' }, null).role, 'power');
});

test('同相/反相的 _P / _N 写法也放行', () => {
  assert.strictEqual(pinFunction({ pinName: 'IN_P' }, null).role, 'input');
  assert.strictEqual(pinFunction({ pinName: 'IN_N' }, null).role, 'input');
});

test('修复不得引入误判 —— 无法判断的命名仍须报 unknown', () => {
  // 放宽尾部后缀的同时必须保证主干白名单不松动。
  // PA0 / IO / 裸数字 / 极性字母 A、C 都是真实拓扑里存在的引脚名，
  // 它们若被判成 input/output，就是新增的误报。
  for (const name of ['PA0', 'PA1', 'IO', 'IO1', 'A', 'C', '1', '2', 'CLK']) {
    const r = pinFunction({ pinName: name }, null);
    assert.strictEqual(r.role, 'unknown', `${name} 被误判成 ${r.role}`);
    assert.strictEqual(r.level, 'unknown');
  }
});

test('NE555 的功能引脚仍须靠手册 —— 引脚名判不出', () => {
  // TRIG / THRES / CONT / RST / DISCH 是 555 的专有功能名，
  // 从名字推不出方向。这正是"手册补上方向"这一项指标的价值所在；
  // 若有人为了提高命中率把它们加进白名单，就是凭空猜测电气事实。
  for (const name of ['TRIG', 'THRES', 'CONT', 'RST', 'DISCH']) {
    assert.strictEqual(pinFunction({ pinName: name }, null).role, 'unknown', `${name} 不该被判出方向`);
  }
});

test('NC 引脚优先判定，不被方向正则误收', () => {
  for (const name of ['NC', 'N.C.', 'DNC', 'RESERVED']) {
    assert.strictEqual(pinFunction({ pinName: name }, null).role, 'nc', `${name} 应为 nc`);
  }
});

test('手册参数优先于引脚名', () => {
  // 手册给的证据等级是 extracted，高于引脚名的 verified。
  // 这条若反转，手册抽到的方向会被引脚名的猜测覆盖。
  const kb = {
    getParam: (d, p) =>
      p === 'pin_function_2'
        ? { raw: 'output', evidence: { source: 'TL072 手册，第 5 页' } }
        : null,
  };
  // IN1- 按引脚名是 input，手册说是 output —— 手册必须胜出
  const r = pinFunction({ designator: 'U3', pinNumber: '2', pinName: 'IN1-' }, kb);
  assert.strictEqual(r.role, 'output');
  assert.strictEqual(r.level, 'extracted');
  assert.match(r.source, /手册/);
});

test('空引脚名报 unknown 而非抛异常', () => {
  assert.strictEqual(pinFunction({ pinName: '' }, null).role, 'unknown');
  assert.strictEqual(pinFunction({ pinName: null }, null).role, 'unknown');
  assert.strictEqual(pinFunction({}, null).role, 'unknown');
});

console.log('');
console.log('电源引脚不得参与跨电压域判定（case1 实测回归）');

const { classify } = require('../src/engine/classify');

// case1 的真实拓扑片段：U3 的 VCC-/VCC+ 分别挂在 GND/VCC 上。
// 这条回归固化的是"修复带来的行为改变"，防止有人把正则改回去却没人发现。
const TOPO = {
  components: [
    { designator: 'U1', props: {} },
    { designator: 'U3', props: {} },
    { designator: 'U4', props: {} },
  ],
  pins: [
    { designator: 'U1', pinNumber: '1', pinName: '1', net: 'GND' },
    { designator: 'U3', pinNumber: '4', pinName: 'VCC-', net: 'GND' },
    { designator: 'U3', pinNumber: '8', pinName: 'VCC+', net: 'VCC' },
    { designator: 'U4', pinNumber: '4', pinName: 'RST', net: 'VCC' },
  ],
};

// 复现 cross_domain.js 的 active 过滤：只留 IC 的非电源、非 NC 引脚
function activePins(net) {
  return TOPO.pins.filter((p) => {
    if (p.net !== net) return false;
    const c = TOPO.components.find((x) => x.designator === p.designator);
    if (!c || classify(c.designator, c.props || {}) !== 'ic') return false;
    const fn = pinFunction(p, null);
    return !(fn.role === 'power' || fn.role === 'nc');
  });
}

test('GND 上 U3.VCC- 必须被排除 —— 电源轨不参与信号判定', () => {
  // 修复前 VCC- 判成 unknown，会与 U1 在 GND 上凑成"跨器件连接"，
  // 再因同域而 cleared —— 产生一条毫无意义的检查项（实测"已排除 1 项"）。
  const a = activePins('GND');
  assert.deepStrictEqual(a.map((p) => p.designator), ['U1']);
});

test('VCC 上 U3.VCC+ 必须被排除', () => {
  const a = activePins('VCC');
  assert.deepStrictEqual(a.map((p) => p.designator), ['U4']);
});

test('电源引脚全被排除后，GND/VCC 上不再有跨器件连接', () => {
  // 修复前：GND 上 active 器件 {U1,U3}，VCC 上 {U3,U4} —— 各产生一条假 cleared。
  // 修复后：两条轨都只剩单个器件，规则直接跳过，不产生任何噪声条目。
  for (const net of ['GND', 'VCC']) {
    const devices = new Set(activePins(net).map((p) => p.designator));
    assert.ok(devices.size < 2, `${net} 上仍有 ${devices.size} 个器件，会产生假 cleared`);
  }
});

test('信号引脚仍须保留 —— 不能为了消噪声把输入输出也排除掉', () => {
  // 消噪声与漏报只有一线之隔。若有人为让"已排除 0 项"更干净而放宽排除条件，
  // 会把真正的跨域隐患一起漏掉。
  const topo2 = {
    components: [{ designator: 'U3', props: {} }, { designator: 'U4', props: {} }],
    pins: [
      { designator: 'U3', pinNumber: '1', pinName: 'OUT1', net: 'SIG' },
      { designator: 'U4', pinNumber: '2', pinName: 'TRIG', net: 'SIG' },
      { designator: 'U4', pinNumber: '3', pinName: 'OUT', net: 'SIG' },
    ],
  };
  const a = topo2.pins.filter((p) => {
    const c = topo2.components.find((x) => x.designator === p.designator);
    if (!c || classify(c.designator, c.props || {}) !== 'ic') return false;
    const fn = pinFunction(p, null);
    return !(fn.role === 'power' || fn.role === 'nc');
  });
  assert.strictEqual(a.length, 3, '信号引脚被误排除，会造成漏报');
});

// ---------- 汇总 ----------
console.log('');
console.log(`通过 ${passed} / ${passed + failures.length}`);
if (failures.length) {
  console.log('');
  console.log('失败项:');
  for (const f of failures) console.log(`  - ${f.name}: ${f.message}`);
  process.exit(1);
}
console.log('厂商标注与评测指标自检全部通过');
