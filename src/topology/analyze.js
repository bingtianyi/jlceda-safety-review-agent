#!/usr/bin/env node
// 离线拓扑分析：把 extract_topology.js 导出的 topology.json 变成审查引擎可用的派生视图。
//
// 用法：
//   node src/topology/analyze.js <topology.json> [--json <out.json>]
//
// 不依赖嘉立创EDA 客户端，纯 Node 即可运行 —— 这是「评委 clone 下来就能复现」的基础。
//
// 产出四张视图：
//   powerRails   电源轨识别（按网络名与连接形态启发式判定）
//   voltageDomains  每个引脚所属电压域
//   icPins       IC / 分立器件的引脚 -> 网络映射
//   summary      可直接进报告的统计

'use strict';

const fs = require('fs');
const path = require('path');

// ---------- 参数 ----------
const args = process.argv.slice(2);
if (!args.length) {
  console.error('用法: node analyze.js <topology.json> [--json <out.json>]');
  process.exit(2);
}
const inputPath = args[0];
const jsonIdx = args.indexOf('--json');
const outPath = jsonIdx >= 0 ? args[jsonIdx + 1] : null;

const topo = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
if (topo.schema !== 'jlceda-topology/1') {
  console.error(`未知的 schema: ${topo.schema}`);
  process.exit(2);
}

// ---------- 器件分类 ----------
// 依据位号首字母 + 器件属性判断类型。位号前缀是工程惯例，属性是补充。
const DESIGNATOR_CLASS = {
  R: 'resistor',
  C: 'capacitor',
  L: 'inductor',
  D: 'diode',
  LED: 'led',
  Q: 'transistor',
  U: 'ic',
  DC: 'connector',
  P: 'connector',
  J: 'connector',
  CON: 'connector',
  SW: 'switch',
  S: 'switch',
  F: 'fuse',
  FB: 'ferrite',
  X: 'crystal',
  Y: 'crystal',
  T: 'transformer',
};

function classify(designator, props) {
  const m = String(designator).match(/^([A-Za-z]+)/);
  const prefix = m ? m[1].toUpperCase() : '';
  // 长前缀优先（LED / CON / FB / SW）
  for (const key of ['LED', 'CON', 'FB', 'SW', 'DC']) {
    if (prefix === key) return DESIGNATOR_CLASS[key];
  }
  if (DESIGNATOR_CLASS[prefix]) return DESIGNATOR_CLASS[prefix];
  // 属性兜底
  const desc = String(props.Description || '') + String(props['LCSC Part Name'] || '');
  if (/电容|capacitor/i.test(desc)) return 'capacitor';
  if (/电阻|resistor/i.test(desc)) return 'resistor';
  if (/电感|inductor/i.test(desc)) return 'inductor';
  return 'unknown';
}

const componentByDesignator = new Map();
for (const c of topo.components) {
  componentByDesignator.set(c.designator, {
    ...c,
    klass: classify(c.designator, c.props || {}),
  });
}

// ---------- 网络视图 ----------
const netByName = new Map();
for (const n of topo.nets) netByName.set(n.name, n);

// 引脚所属网络（扁平索引）
const pinIndex = new Map(); // "R1.1" -> net
for (const p of topo.pins) pinIndex.set(`${p.designator}.${p.pinNumber}`, p.net);

// ---------- 电源轨识别 ----------
// 启发式：名称命中电源命名模式，或网络连接了稳压器输出 / 电池 / 电源接口。
// 自动生成的网络名（$1Nxxxx）一律不视为电源轨。
const RAIL_PATTERNS = [
  { re: /^GND$|^AGND$|^PGND$|^DGND$|^VSS$|^GROUND$/i, kind: 'ground' },
  { re: /^V(CC|DD|BAT|BUS|IN|OUT|SYS|EXT|REF)?[_-]?\d*(\.\d+)?$/i, kind: 'rail' },
  { re: /^(\+|-)\s*\d+(\.\d+)?\s*V$/i, kind: 'rail' },
  { re: /^\d+(\.\d+)?\s*V$/i, kind: 'rail' },
  { re: /^V(CC|DD|IN|OUT)[_-]/i, kind: 'rail' },
  { re: /^[A-Z]+[_-]\d+(\.\d+)?V\d*$/i, kind: 'rail' },
];

function isAutoNet(name) {
  return /^\$\d+N\d+$/.test(name);
}

function railKind(name) {
  if (isAutoNet(name)) return null;
  for (const { re, kind } of RAIL_PATTERNS) if (re.test(name)) return kind;
  return null;
}

const powerRails = [];
for (const n of topo.nets) {
  const kind = railKind(n.name);
  if (!kind) continue;
  const connected = n.pins.map((p) => {
    const c = componentByDesignator.get(p.designator);
    return { designator: p.designator, pinNumber: p.pinNumber, klass: c ? c.klass : 'unknown' };
  });
  powerRails.push({
    net: n.name,
    kind,
    pinCount: n.pinCount,
    // 接到电源轨上的 IC 引脚数 —— 决定该轨有多少负载
    icPinCount: connected.filter((p) => p.klass === 'ic').length,
    pins: connected,
  });
}
powerRails.sort((a, b) => b.pinCount - a.pinCount);

// ---------- 电压域 ----------
// 从电源轨名提取标称电压。取不到数值时标为 null（审查引擎须按「依据不足」处理，不得猜测）。
function nominalVoltage(name) {
  const m = String(name).match(/(\d+(?:\.\d+)?)\s*V/i);
  if (m) return parseFloat(m[1]);
  if (/^VCC$|^VDD$/i.test(name)) return null; // 常见但无数值
  return null;
}

const voltageDomains = powerRails
  .filter((r) => r.kind === 'rail')
  .map((r) => ({
    net: r.net,
    nominalVoltage: nominalVoltage(r.net),
    pinCount: r.pinCount,
    icPinCount: r.icPinCount,
  }));

// ---------- IC / 分立器件引脚映射 ----------
const icPins = [];
for (const c of topo.components) {
  const info = componentByDesignator.get(c.designator);
  if (!['ic', 'transistor', 'diode', 'led'].includes(info.klass)) continue;
  const pinList = topo.pins
    .filter((p) => p.designator === c.designator)
    .map((p) => ({ pinNumber: p.pinNumber, pinName: p.pinName, net: p.net }));
  icPins.push({
    designator: c.designator,
    klass: info.klass,
    deviceName: c.deviceName,
    manufacturer: c.manufacturer,
    manufacturerPart: c.manufacturerPart,
    supplierPart: c.supplierPart,
    datasheet: c.datasheet,
    pinCount: pinList.length,
    floatingPinCount: pinList.filter((p) => !p.net).length,
    pins: pinList,
  });
}
icPins.sort((a, b) => a.designator.localeCompare(b.designator, undefined, { numeric: true }));

// ---------- 额定值参数覆盖度 ----------
// 统计每个器件能直接从 props 拿到哪些额定值 —— 决定哪些结论不需要读 PDF 手册。
const RATING_KEYS = [
  'Voltage Rated',
  'Rated Voltage',
  'Voltage Rating (Max)',
  'Current Rating (Max)',
  'Power(Watts)',
  'Power Dissipation',
  'Reverse Voltage (Vr)',
  'Average Rectified Current (Io)',
  'Forward Voltage (Vf@If)',
  'Operating Temperature Range',
  'Operating Temperature',
  'Ripple Current',
  'Supply Voltage',
  'Supply Voltage（Single）',
  'Supply Current',
  'Overload Voltage (Max)',
  'Reverse Leakage Current',
  'Temperature Coefficient',
];

const ratingCoverage = [];
for (const c of topo.components) {
  const props = c.props || {};
  const found = {};
  for (const k of RATING_KEYS) if (props[k] !== undefined && props[k] !== '') found[k] = props[k];
  ratingCoverage.push({
    designator: c.designator,
    klass: componentByDesignator.get(c.designator).klass,
    deviceName: c.deviceName,
    hasDatasheet: !!c.datasheet,
    ratingKeys: Object.keys(found),
    ratings: found,
  });
}

// ---------- 汇总 ----------
const klassCount = {};
for (const c of componentByDesignator.values()) {
  klassCount[c.klass] = (klassCount[c.klass] || 0) + 1;
}

const floatingPins = topo.pins.filter((p) => !p.net);

const result = {
  schema: 'jlceda-analysis/1',
  source: path.basename(inputPath),
  project: topo.project,
  summary: {
    componentCount: topo.components.length,
    pinCount: topo.pins.length,
    netCount: topo.nets.length,
    autoNetCount: topo.nets.filter((n) => isAutoNet(n.name)).length,
    namedNetCount: topo.nets.filter((n) => !isAutoNet(n.name)).length,
    powerRailCount: powerRails.length,
    voltageDomainCount: voltageDomains.length,
    floatingPinCount: floatingPins.length,
    componentsWithDatasheet: topo.components.filter((c) => c.datasheet).length,
    componentsWithRatings: ratingCoverage.filter((r) => r.ratingKeys.length > 0).length,
    byClass: klassCount,
  },
  powerRails,
  voltageDomains,
  icPins,
  floatingPins: floatingPins.map((p) => ({
    designator: p.designator,
    pinNumber: p.pinNumber,
    pinName: p.pinName,
  })),
  ratingCoverage,
};

// ---------- 输出 ----------
if (outPath) {
  fs.writeFileSync(outPath, JSON.stringify(result, null, 2), 'utf8');
  console.error(`已写入 ${outPath}`);
}

const s = result.summary;
console.log(`工程: ${topo.project.friendlyName}`);
console.log(
  `器件 ${s.componentCount} / 引脚 ${s.pinCount} / 网络 ${s.netCount}` +
    `（具名 ${s.namedNetCount}，自动 ${s.autoNetCount}）`
);
console.log(`电源轨 ${s.powerRailCount} / 电压域 ${s.voltageDomainCount} / 悬空引脚 ${s.floatingPinCount}`);
console.log(`带 Datasheet ${s.componentsWithDatasheet}/${s.componentCount}，自带额定值参数 ${s.componentsWithRatings}/${s.componentCount}`);
console.log('');
console.log('器件分类:');
for (const [k, v] of Object.entries(klassCount).sort((a, b) => b[1] - a[1])) {
  console.log(`  ${k.padEnd(12)} ${v}`);
}
console.log('');
console.log('电源轨:');
for (const r of powerRails) {
  const v = nominalVoltage(r.net);
  console.log(
    `  ${r.net.padEnd(12)} ${r.kind.padEnd(7)} 引脚 ${String(r.pinCount).padStart(3)}` +
      `  IC 引脚 ${String(r.icPinCount).padStart(2)}  标称电压 ${v === null ? '未知' : v + 'V'}`
  );
}
console.log('');
console.log('额定值参数覆盖（每器件可用键数）:');
for (const r of ratingCoverage) {
  console.log(
    `  ${r.designator.padEnd(8)} ${r.klass.padEnd(11)} ${String(r.ratingKeys.length).padStart(2)} 键` +
      `  ${r.hasDatasheet ? '有手册' : '无手册'}  ${r.deviceName || ''}`
  );
}
