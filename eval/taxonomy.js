'use strict';

// 隐患类别定义 —— 评测与审查引擎的单一事实来源。
//
// 增删类别只改这里。ground_truth.json 与 findings.json 的 category 必须落在此表内，
// 否则评测器判为 invalid（而不是静默忽略），避免"用未定义类别凑命中"。

const TAXONOMY = {
  cross_domain_direct_connect: {
    name: '跨电压域直连',
    desc: '信号直接进入不同电压域的引脚，超出该引脚的绝对最大额定值或推荐工作条件。',
    needsDatasheet: true,
  },
  abs_max_rating_exceeded: {
    name: '超绝对最大额定值',
    desc: '引脚或器件承受的电压/电流/功率超出手册 Absolute Maximum Ratings。',
    needsDatasheet: true,
  },
  power_sequence_conflict: {
    name: '电源时序冲突',
    desc: '多级电源上电/掉电顺序不满足下游器件的时序要求（如某级未就绪即使能下游）。',
    needsDatasheet: true,
  },
  cap_dc_bias_derating: {
    name: '电容直流偏置裕量不足',
    desc: 'MLCC 在实际直流偏置下容值衰减，导致去耦或滤波失效。',
    needsDatasheet: true,
  },
  mos_soa_exceeded: {
    name: '开关管安全工作区越限',
    desc: 'Vds/Id 组合越出 SOA 边界，或超出脉冲/连续工作区限制。',
    needsDatasheet: true,
  },
  thermal_derating_insufficient: {
    name: '热降额不足',
    desc: '实际功耗与环境温度下结温超出允许值，或未按降额曲线降额使用。',
    needsDatasheet: true,
  },
  missing_termination: {
    name: '差分/高速总线缺端接',
    desc: '差分对或高速信号线缺少端接电阻，存在反射与完整性风险。',
    needsDatasheet: false,
  },
  decoupling_insufficient: {
    name: '去耦不足',
    desc: '电源引脚缺少足够容量或足够近的去耦电容。',
    needsDatasheet: false,
  },
  sch_pcb_mismatch: {
    name: '原理图与 PCB 不一致',
    desc:
      '原理图网表与 PCB 实际连接不一致（器件、焊盘/引脚映射或网络连接关系对不上），' +
      '典型成因是原理图改动未同步到 PCB。ERC 与 DRC 各自都查不出，只有两侧对账才能发现。',
    needsDatasheet: false,
  },
  process_margin_insufficient: {
    name: '工艺边界余量不足',
    desc:
      'PCB 实际几何尺寸（线宽、孔径、间距）虽然满足工程自身 DRC 工艺规则的限值，' +
      '但余量为零或过薄，厂线稍有波动即可能整批报废。' +
      'DRC 只判合不合规、不判余量还剩多少，因此这一类只有把实测值与工艺限值放在一起看才能发现。',
    needsDatasheet: false,
  },
};

// 严重度权重：用于加权召回率。高危隐患漏检的代价应显著高于低危。
const SEVERITY_WEIGHT = { critical: 4, high: 3, medium: 2, low: 1 };

const SEVERITIES = Object.keys(SEVERITY_WEIGHT);

function isKnownCategory(c) {
  return Object.prototype.hasOwnProperty.call(TAXONOMY, String(c || '').trim());
}

function isKnownSeverity(s) {
  return SEVERITIES.includes(String(s || '').trim().toLowerCase());
}

module.exports = { TAXONOMY, SEVERITY_WEIGHT, SEVERITIES, isKnownCategory, isKnownSeverity };
