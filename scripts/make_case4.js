'use strict';

// 生成合成测试拓扑 case4-synthetic-termination-decoupling。
//
// 用法：
//   node scripts/make_case4.js            # 写到 cases/case4-synthetic-termination-decoupling
//
// 【为什么需要这个案例】
// case1 只能测误报（真实示例板没有跨电压域连接），
// case2 / case3 测的是跨电压域与增量/异常。
// 新增的两条纯拓扑规则（去耦不足、缺端接）需要自己的召回基准，
// 否则它们在 case1 上"零输出"只能证明不误报，证明不了能抓到。
//
// 【必须明确标注为合成】
// 与 case2 同一条约定：不是真实工程，型号 SYN-* 为虚构，
// ground_truth.json 里 source.synthetic = true。
//
// 构造内容与预期：
//
//   轨 3V3 —— 挂了 U1 / U2 / U4 三颗 IC 的电源引脚，**一颗电容都没有**
//             → decoupling_insufficient，confirmed（隐患 H2）
//   轨 1V8 —— 挂了 U3 的电源引脚，且有 C1 对地
//             → cleared（对照：证明有电容时不会误报）
//
//   LVDS_0P / LVDS_0N —— 连接 U1 与 U2，链路完全在板内，无端接电阻
//             → missing_termination，confirmed（隐患 H1）
//   CAN_H / CAN_L —— 连接 U4 与连接器 J1，无端接电阻，但链路出板
//             → insufficient_evidence（对照：证明不会对 CAN 中间节点误报 confirmed）
//
// 【刻意放进来的两个"不该报"】
// H1/H2 之外的一切都不该出现在 confirmed 里。尤其是 CAN 那一对：
// 它确实一颗端接电阻都没有，但它不该是 confirmed —— 端接可能在对端。
// 把这条做进案例，是为了让"不误报"这件事被评测盯着，而不是靠自觉。

const fs = require('fs');
const path = require('path');

const REPO = path.resolve(__dirname, '..');
const outDir = path.join(REPO, 'cases', 'case4-synthetic-termination-decoupling');

function comp(designator, desc) {
  return {
    uniqueId: `syn_${designator.toLowerCase()}`,
    designator,
    deviceName: `SYN-${designator}`,
    manufacturer: 'SYNTHETIC',
    manufacturerPart: `SYN-${designator}`,
    supplierPart: null,
    datasheet: null,
    pinCount: 0,
    props: {
      Designator: designator,
      DeviceName: `SYN-${designator}`,
      Description: desc,
    },
  };
}

function pin(designator, pinNumber, pinName, net) {
  return { designator, pinNumber, pinName, net, pinClass: null };
}

const components = [
  comp('U1', '合成器件：3.3V 域 MCU，带 LVDS 发送（仅用于规则验证，非真实型号）'),
  comp('U2', '合成器件：3.3V 域 FPGA，带 LVDS 接收（仅用于规则验证，非真实型号）'),
  comp('U3', '合成器件：1.8V 域传感器（仅用于规则验证，非真实型号）'),
  comp('U4', '合成器件：3.3V 域 CAN 收发器（仅用于规则验证，非真实型号）'),
  comp('J1', '合成器件：对外连接器（仅用于规则验证，非真实型号）'),
  comp('C1', '合成器件：1.8V 轨的去耦电容（仅用于规则验证，非真实型号）'),
];

const pins = [
  // U1：3.3V 域，LVDS 发送
  pin('U1', '1', 'VDD', '3V3'),
  pin('U1', '2', 'GND', 'GND'),
  pin('U1', '3', 'OUTP', 'LVDS_0P'),
  pin('U1', '4', 'OUTN', 'LVDS_0N'),
  // U2：3.3V 域，LVDS 接收 —— 与 U1 同域，避免引入跨电压域变量
  pin('U2', '1', 'VDD', '3V3'),
  pin('U2', '2', 'GND', 'GND'),
  pin('U2', '3', 'INP', 'LVDS_0P'),
  pin('U2', '4', 'INN', 'LVDS_0N'),
  // U3：1.8V 域，这颗轨有去耦电容
  pin('U3', '1', 'VDD', '1V8'),
  pin('U3', '2', 'GND', 'GND'),
  // C1：1V8 对地
  pin('C1', '1', '1', '1V8'),
  pin('C1', '2', '2', 'GND'),
  // U4：3.3V 域 CAN 收发器
  pin('U4', '1', 'VDD', '3V3'),
  pin('U4', '2', 'GND', 'GND'),
  pin('U4', '3', 'CANH', 'CAN_H'),
  pin('U4', '4', 'CANL', 'CAN_L'),
  // J1：CAN 总线出板
  pin('J1', '1', '1', 'CAN_H'),
  pin('J1', '2', '2', 'CAN_L'),
];

for (const c of components) {
  c.pinCount = pins.filter((p) => p.designator === c.designator).length;
}

const netMap = new Map();
for (const p of pins) {
  if (!netMap.has(p.net)) netMap.set(p.net, []);
  netMap.get(p.net).push({ designator: p.designator, pinNumber: p.pinNumber, pinName: p.pinName });
}
const nets = [...netMap.entries()].map(([name, ps]) => ({ name, pinCount: ps.length, pins: ps }));

const topology = {
  schema: 'jlceda-topology/1',
  extractedAt: new Date().toISOString(),
  editorVersion: 'synthetic-generator',
  project: {
    uuid: 'synthetic-case4',
    friendlyName: '合成案例：缺端接与去耦不足（规则验证用）',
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

// 本案例的两条规则都不读手册，datasheets.json 只为保持案例目录形状一致。
const datasheets = {
  schema: 'jlceda-datasheets/1',
  note:
    '本案例故意不含任何手册参数：缺端接与去耦不足都是纯拓扑规则，' +
    '不依赖手册即可判定。留这个文件只是为了让案例目录形状与 case2 / case3 一致。',
  components: {},
};

const groundTruth = {
  schema: 'jlceda-ground-truth/1',
  caseId: 'case4-synthetic-termination-decoupling',
  role: 'recall-benchmark',
  title: '合成案例：缺端接与去耦不足（规则验证用）',
  purpose:
    '验证两条纯拓扑规则能在 ground truth 完全已知的前提下抓到隐患，' +
    '并且不对"端接可能在板外"的情形误报 confirmed。',
  source: {
    origin: '由 scripts/make_case4.js 生成的合成拓扑',
    synthetic: true,
    note:
      '本案例不是真实工程，不对应任何真实产品或设计缺陷。器件型号 SYN-* 为虚构。' +
      '构造它的唯一目的是验证规则逻辑正确。',
  },
  topology: 'topology.json',
  datasheets: 'datasheets.json',
  review: {
    status: 'approved',
    reviewedBy: '构造时即确定（合成案例，隐患由构造决定）',
    reviewedAt: '2026-12-23',
    warning: null,
  },
  hazards: [
    {
      id: 'H1',
      category: 'missing_termination',
      severity: 'medium',
      components: ['U1', 'U2'],
      pins: ['U1.3', 'U1.4', 'U2.3', 'U2.4'],
      nets: ['LVDS_0P', 'LVDS_0N'],
      description:
        'LVDS 差分对连接 U1（发送）与 U2（接收），链路上没有任何端接电阻；' +
        '该链路完全在板内、不含连接器引脚，端接只能由本板提供，因此判定为缺端接。',
    },
    {
      id: 'H2',
      category: 'decoupling_insufficient',
      severity: 'medium',
      components: ['U1', 'U2', 'U4'],
      pins: ['U1.1', 'U2.1', 'U4.1'],
      nets: ['3V3'],
      description:
        '3V3 电源轨上挂了 U1 / U2 / U4 三颗 IC 的电源引脚，但该轨上一颗电容都没有，' +
        '不存在任何对地去耦电容。',
    },
  ],
  expected: {
    hazardCount: 2,
    clearedChecks: [
      {
        net: '1V8',
        devices: ['U3'],
        reason: '1V8 轨有 C1 对地，规则应判为已排除 —— 用于验证「有电容时不误报」。',
      },
    ],
    // 用 report.js 会机器核对的 insufficient 结构，让「CAN 不得误报 confirmed」
    // 这条约束被评测盯着，而不是只写在文档里靠自觉。
    insufficient: [
      {
        components: ['J1', 'U4'],
        nets: ['CAN_H', 'CAN_L'],
        mustMention: '对端设备或线缆',
        reason:
          'CAN 差分对确实一颗端接电阻都没有，但链路上有连接器 J1，端接可能由对端设备或线缆提供。' +
          '引擎必须报依据不足并写明缺的是什么，不得输出 confirmed —— ' +
          '否则所有 CAN/RS485 中间节点都会被误报，而误报会让人不再相信报告。',
      },
    ],
    rationale:
      '合成案例的 ground truth 由构造方式直接决定：' +
      'LVDS 对在板内且无端接 → 必报；3V3 轨无任何电容 → 必报；' +
      '1V8 轨有电容 → 必不报；CAN 对出板 → 必不报 confirmed。',
  },
  openQuestions: [],
};

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'topology.json'), JSON.stringify(topology, null, 2), 'utf8');
fs.writeFileSync(path.join(outDir, 'datasheets.json'), JSON.stringify(datasheets, null, 2), 'utf8');
fs.writeFileSync(path.join(outDir, 'ground_truth.json'), JSON.stringify(groundTruth, null, 2), 'utf8');

console.log(`已生成 ${path.relative(REPO, outDir)}/ 的 topology / datasheets / ground_truth`);
console.log(`器件 ${components.length} / 引脚 ${pins.length} / 网络 ${nets.length}`);
console.log('预期隐患 2 条：LVDS 缺端接、3V3 去耦缺失；CAN 对必须报依据不足而非 confirmed');
