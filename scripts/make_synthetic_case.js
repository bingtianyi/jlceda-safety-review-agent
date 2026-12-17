'use strict';

// 生成合成测试拓扑（case2-synthetic-cross-domain）。
//
// 【为什么需要合成案例】
// 真实工程里要找到"恰好埋了已知跨电压域隐患、且隐患位置可精确标注"的板子很难，
// 而 case1（官方示例工程）实测不存在任何跨电压域连接 —— 它只能测误报，测不了召回。
// 因此需要一个 ground truth 完全已知的案例来验证规则确实能抓到隐患。
//
// 【必须明确标注为合成】
// 本案例不是真实工程，是为验证规则而构造的最小拓扑。
// 它的作用是"验证引擎能抓到已知隐患"，不能当作真实设计缺陷的证据。
// 仓库中所有 synthetic 案例都必须在 ground_truth.json 里标注 source.synthetic = true。
//
// 构造内容：
//   U1  3.3V 域 MCU，输出引脚驱动两条信号
//   U2  1.8V 域传感器，输入引脚绝对最大输入电压 1.98V  ← 隐患：3.3V 直入
//   U3  3.3V 域器件，输入引脚绝对最大输入电压 5.5V    ← 对照：同域且未越限，应 cleared
//
// 预期：
//   H1  cross_domain_direct_connect  U1→U2  3.3V > 1.98V  → confirmed, high
//   U1→U3  3.3V < 5.5V                              → cleared

const fs = require('fs');
const path = require('path');

const outDir = process.argv[2];
if (!outDir) {
  console.error('用法: node scripts/make_synthetic_case.js <outDir>');
  process.exit(2);
}

const components = [
  {
    uniqueId: 'syn_u1',
    designator: 'U1',
    deviceName: 'SYN-MCU-3V3',
    manufacturer: 'SYNTHETIC',
    manufacturerPart: 'SYN-MCU-3V3',
    supplierPart: null,
    datasheet: null,
    pinCount: 4,
    props: {
      Designator: 'U1',
      DeviceName: 'SYN-MCU-3V3',
      Description: '合成器件：3.3V 域 MCU（仅用于规则验证，非真实型号）',
    },
  },
  {
    uniqueId: 'syn_u2',
    designator: 'U2',
    deviceName: 'SYN-SENSOR-1V8',
    manufacturer: 'SYNTHETIC',
    manufacturerPart: 'SYN-SENSOR-1V8',
    supplierPart: null,
    datasheet: null,
    pinCount: 3,
    props: {
      Designator: 'U2',
      DeviceName: 'SYN-SENSOR-1V8',
      Description: '合成器件：1.8V 域传感器（仅用于规则验证，非真实型号）',
    },
  },
  {
    uniqueId: 'syn_u3',
    designator: 'U3',
    deviceName: 'SYN-LOGIC-3V3',
    manufacturer: 'SYNTHETIC',
    manufacturerPart: 'SYN-LOGIC-3V3',
    supplierPart: null,
    datasheet: null,
    pinCount: 3,
    props: {
      Designator: 'U3',
      DeviceName: 'SYN-LOGIC-3V3',
      Description: '合成器件：3.3V 域逻辑器件（仅用于规则验证，非真实型号）',
    },
  },
];

// 引脚：pinName 用真实工程常见命名，让 pinFunction 的启发式能识别方向
const pins = [
  // U1：3.3V 域 MCU
  { designator: 'U1', pinNumber: '1', pinName: 'VDD', net: '3V3', pinClass: null },
  { designator: 'U1', pinNumber: '2', pinName: 'GND', net: 'GND', pinClass: null },
  { designator: 'U1', pinNumber: '3', pinName: 'OUT', net: 'SIG_TO_1V8', pinClass: null },
  { designator: 'U1', pinNumber: '4', pinName: 'OUT', net: 'SIG_TO_3V3', pinClass: null },
  // U2：1.8V 域传感器（接收 3.3V 信号 → 隐患）
  { designator: 'U2', pinNumber: '1', pinName: 'VDD', net: '1V8', pinClass: null },
  { designator: 'U2', pinNumber: '2', pinName: 'GND', net: 'GND', pinClass: null },
  { designator: 'U2', pinNumber: '3', pinName: 'IN', net: 'SIG_TO_1V8', pinClass: null },
  // U3：3.3V 域逻辑（接收 3.3V 信号 → 正常）
  { designator: 'U3', pinNumber: '1', pinName: 'VDD', net: '3V3', pinClass: null },
  { designator: 'U3', pinNumber: '2', pinName: 'GND', net: 'GND', pinClass: null },
  { designator: 'U3', pinNumber: '3', pinName: 'IN', net: 'SIG_TO_3V3', pinClass: null },
];

const netMap = new Map();
for (const p of pins) {
  if (!p.net) continue;
  if (!netMap.has(p.net)) netMap.set(p.net, []);
  netMap.get(p.net).push({ designator: p.designator, pinNumber: p.pinNumber, pinName: p.pinName });
}

const nets = [...netMap.entries()].map(([name, ps]) => ({
  name,
  pinCount: ps.length,
  pins: ps,
}));

const topology = {
  schema: 'jlceda-topology/1',
  extractedAt: new Date().toISOString(),
  editorVersion: 'synthetic-generator',
  project: {
    uuid: 'synthetic-case2',
    friendlyName: '合成案例：跨电压域直连（规则验证用）',
    pageUuids: [],
  },
  stats: {
    componentCount: components.length,
    pinCount: pins.length,
    connectedPinCount: pins.filter((p) => p.net).length,
    floatingPinCount: pins.filter((p) => !p.net).length,
    netCount: nets.length,
    componentsWithDatasheet: 0,
    canvas: { available: false },
  },
  components,
  nets,
  pins,
};

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'topology.json'), JSON.stringify(topology, null, 2), 'utf8');

// 手册参数：只有这里给出的参数才达到 extracted 级。
// 故意不给 U1 的引脚功能 —— 验证引擎能否靠引脚名启发式识别方向，
// 以及在证据等级不足时是否会正确降级为 insufficient_evidence。
const datasheets = {
  schema: 'jlceda-datasheets/1',
  note: '合成手册参数，仅用于规则验证。source 字段是可核验出处格式的示例。',
  components: {
    U2: {
      parameters: {
        input_voltage_abs_max: {
          parameterClass: 'abs_max',
          parameter: 'Input Voltage (Absolute Maximum)',
          value: 1.98,
          max: 1.98,
          unit: 'V',
          pin: '3',
          table: 'Absolute Maximum Ratings',
          page: 4,
          source: 'SYN-SENSOR-1V8 手册 第 4 页 Absolute Maximum Ratings',
        },
      },
    },
    U3: {
      parameters: {
        input_voltage_abs_max: {
          parameterClass: 'abs_max',
          parameter: 'Input Voltage (Absolute Maximum)',
          value: 5.5,
          max: 5.5,
          unit: 'V',
          pin: '3',
          table: 'Absolute Maximum Ratings',
          page: 3,
          source: 'SYN-LOGIC-3V3 手册 第 3 页 Absolute Maximum Ratings',
        },
      },
    },
  },
};

fs.writeFileSync(path.join(outDir, 'datasheets.json'), JSON.stringify(datasheets, null, 2), 'utf8');

console.log(`已生成 ${outDir}/topology.json 与 datasheets.json`);
console.log(`器件 ${components.length} / 引脚 ${pins.length} / 网络 ${nets.length}`);
