'use strict';

// 由 case2 派生 case3：增量与异常案例。
//
// 用法：
//   node scripts/make_case3.js            # 从 cases/case2-synthetic-cross-domain 生成 case3
//
// 【为什么要派生而不是重画】
// case3 的验证目标有两个：
//   1. 增量 —— 相对 case2 只改一处，引擎是否只报告受影响部分；
//   2. 异常 —— 遇到手册缺失的器件，是否明确报「依据不足」而不是漏报或猜一个数。
// 派生能保证「只改一处」这件事是真的：case3 与 case2 的差异完全由本脚本决定，
// 不掺任何手工编辑，评审对照两个 topology.json 就能核验。
//
// 【唯一的改动】
//   新增器件 U4（SYN-SENSOR-1V8-NODOC，1.8V 域），其输入引脚 U4.3 并入网络 SIG_TO_1V8。
//   U4 的手册参数**故意不给** —— datasheets.json 里没有 U4 条目。
//
// 预期行为：
//   受影响网络  SIG_TO_1V8（多了 U4.3）、1V8（多了 U4.1）、GND（多了 U4.2）
//   未受影响    3V3、SIG_TO_3V3
//   报告        U1.3→U2.3 仍 confirmed（3.3V > 1.98V）
//               U1.3→U4.3 依据不足（缺 U4 绝对最大输入电压）
//   不应出现    SIG_TO_3V3 上的任何条目 —— 它没被改动

const fs = require('fs');
const path = require('path');

const REPO = path.resolve(__dirname, '..');
const baseDir = path.join(REPO, 'cases', 'case2-synthetic-cross-domain');
const outDir = path.join(REPO, 'cases', 'case3-incremental-missing-datasheet');

if (!fs.existsSync(path.join(baseDir, 'topology.json'))) {
  console.error(`找不到基线案例 ${baseDir}/topology.json`);
  process.exit(2);
}

const topo = JSON.parse(fs.readFileSync(path.join(baseDir, 'topology.json'), 'utf8'));
const datasheets = JSON.parse(fs.readFileSync(path.join(baseDir, 'datasheets.json'), 'utf8'));

if (topo.components.some((c) => c.designator === 'U4')) {
  console.error('基线拓扑里已经存在 U4，本脚本的假设被破坏');
  process.exit(2);
}

// ---------- 改动 1：新增器件 U4 ----------
const U4 = {
  uniqueId: 'syn_u4',
  designator: 'U4',
  deviceName: 'SYN-SENSOR-1V8-NODOC',
  manufacturer: 'SYNTHETIC',
  manufacturerPart: 'SYN-SENSOR-1V8-NODOC',
  supplierPart: null,
  datasheet: null,
  pinCount: 3,
  props: {
    Designator: 'U4',
    DeviceName: 'SYN-SENSOR-1V8-NODOC',
    Description: '合成器件：1.8V 域传感器，刻意不提供手册参数（仅用于验证依据不足路径）',
  },
};

const U4_PINS = [
  { designator: 'U4', pinNumber: '1', pinName: 'VDD', net: '1V8', pinClass: null },
  { designator: 'U4', pinNumber: '2', pinName: 'GND', net: 'GND', pinClass: null },
  { designator: 'U4', pinNumber: '3', pinName: 'IN', net: 'SIG_TO_1V8', pinClass: null },
];

topo.components.push(U4);
topo.pins.push(...U4_PINS);

// 网络表同步：把 U4 的引脚并入对应网络
for (const p of U4_PINS) {
  const net = topo.nets.find((n) => n.name === p.net);
  if (!net) {
    console.error(`基线拓扑缺少网络 ${p.net}`);
    process.exit(2);
  }
  net.pins.push({ designator: p.designator, pinNumber: p.pinNumber, pinName: p.pinName });
  net.pinCount = net.pins.length;
}

topo.project.uuid = 'synthetic-case3';
topo.project.friendlyName = '合成案例：增量与异常（case2 改动一处 + 手册缺失器件）';
topo.extractedAt = new Date().toISOString();
topo.stats = {
  ...topo.stats,
  componentCount: topo.components.length,
  pinCount: topo.pins.length,
  connectedPinCount: topo.pins.filter((p) => p.net).length,
  floatingPinCount: topo.pins.filter((p) => !p.net).length,
  netCount: topo.nets.length,
};

// 手册参数原样继承 —— U4 刻意缺席
datasheets.note =
  '继承自 case2，仅含 U2 / U3。U4 刻意不提供条目，用于验证「手册缺失时报依据不足」这条异常路径。';

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'topology.json'), JSON.stringify(topo, null, 2), 'utf8');
fs.writeFileSync(path.join(outDir, 'datasheets.json'), JSON.stringify(datasheets, null, 2), 'utf8');

console.log(`已生成 ${path.relative(REPO, outDir)}/topology.json 与 datasheets.json`);
console.log(`器件 ${topo.components.length} / 引脚 ${topo.pins.length} / 网络 ${topo.nets.length}`);
console.log('相对 case2 的改动：新增 U4，其 U4.3 并入网络 SIG_TO_1V8；U4 无手册参数');
