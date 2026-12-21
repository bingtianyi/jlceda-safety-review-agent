'use strict';

// 器件知识库 —— 把"工程属性"与"手册参数"统一成带证据等级的参数视图。
//
// 两条来源，证据等级不同：
//   1. 器件 props（嘉立创器件库自带）  → verified，来源是工程文件本身
//   2. 手册抽取文件（datasheets/*.json）→ extracted，必须带页码或表格名
//
// 【关键设计约束】必须区分参数的语义类别：
//   abs_max       绝对最大额定值 —— 超过即可能损坏器件
//   recommended   推荐工作条件   —— 超出即性能不保证，但不一定损坏
//   characteristic 特性参数      —— 如带宽、压摆率，仅描述性能
//
//   混淆 abs_max 与 recommended 是本方向最危险的错误：
//   把 recommended 当 abs_max → 漏报（本该报"超绝对最大额定值"的隐患被放过）
//   把 abs_max 当 recommended → 误报（正常工作条件被误判为隐患）
//   实测已确认：嘉立创器件库 props 里的 "Supply Voltage" 是推荐工作条件，
//   不是绝对最大额定值。props 中通常不含 abs_max，需从手册抽取。
//
// 因此本模块对每个参数强制标注 parameterClass，且绝不跨类别推断数值。

const fs = require('fs');
const path = require('path');
const { makeEvidence } = require('./evidence');

// ---------- 参数语义类别 ----------
const PARAM_CLASS = {
  abs_max: '绝对最大额定值',
  recommended: '推荐工作条件',
  characteristic: '特性参数',
};

// ---------- props 键 -> 标准参数名 + 语义类别 ----------
// 只映射语义明确的键。语义不明的键一律不映射，避免把特性参数当成额定值。
// 注意：这些映射都标注了来源类别，绝不把 recommended 升级为 abs_max。
const PROPS_MAP = [
  // 供电电压：器件库给的是推荐工作范围，不是绝对最大额定值
  { key: 'Supply Voltage（Single）', param: 'supply_voltage_range', cls: 'recommended', unit: 'V' },
  { key: 'Supply Voltage', param: 'supply_voltage_range', cls: 'recommended', unit: 'V' },
  // 电容 / 电阻 / 二极管的额定值：这些在器件库里确实是额定值
  { key: 'Voltage Rated', param: 'voltage_rated', cls: 'abs_max', unit: 'V' },
  { key: 'Voltage Rating (Max)', param: 'voltage_rated', cls: 'abs_max', unit: 'V' },
  { key: 'Rated Voltage', param: 'voltage_rated', cls: 'abs_max', unit: 'V' },
  { key: 'Current Rating (Max)', param: 'current_rated', cls: 'abs_max', unit: 'A' },
  { key: 'Power(Watts)', param: 'power_rated', cls: 'abs_max', unit: 'W' },
  { key: 'Power Dissipation', param: 'power_rated', cls: 'abs_max', unit: 'W' },
  { key: 'Reverse Voltage (Vr)', param: 'reverse_voltage', cls: 'abs_max', unit: 'V' },
  { key: 'Average Rectified Current (Io)', param: 'forward_current', cls: 'abs_max', unit: 'A' },
  { key: 'Overload Voltage (Max)', param: 'overload_voltage', cls: 'abs_max', unit: 'V' },
  // 特性参数
  { key: 'Forward Voltage (Vf@If)', param: 'forward_voltage', cls: 'characteristic', unit: 'V' },
  { key: 'Operating Temperature Range', param: 'operating_temperature', cls: 'recommended', unit: '°C' },
  { key: 'Operating Temperature', param: 'operating_temperature', cls: 'recommended', unit: '°C' },
  { key: 'Gain Bandwidth Product（GBP）', param: 'gain_bandwidth', cls: 'characteristic', unit: 'Hz' },
  { key: 'Slew Rate（SR）', param: 'slew_rate', cls: 'characteristic', unit: 'V/us' },
  { key: 'Supply Current', param: 'supply_current', cls: 'characteristic', unit: 'A' },
  { key: 'Iq per channel (Typ)', param: 'quiescent_current', cls: 'characteristic', unit: 'A' },
  { key: 'Ripple Current', param: 'ripple_current', cls: 'recommended', unit: 'A' },
  { key: 'Temperature Coefficient', param: 'temperature_coefficient', cls: 'characteristic', unit: null },
  { key: 'Tolerance', param: 'tolerance', cls: 'characteristic', unit: null },
];

// ---------- 数值解析 ----------
// 器件库的值常是区间（"4.5V~16V"）、复合（"7V~36V,±3.5V~18V"）或带 SI 词头（"100nF"）。
// 解析成 { min, max, raw }，数值一律换算到基本单位。
//
// 【必须处理 SI 词头】否则 "100nF" 会被解析成 100，量级差 10^9 ——
// 电容额定值与 DC-Bias 判定都依赖这个数值，解析错会直接导致误报或漏报。
//
// 解析不出数值、或词头后无明确基本单位时返回 null —— 不猜。
const SI_PREFIX = {
  p: 1e-12, n: 1e-9, u: 1e-6, 'μ': 1e-6, m: 1e-3,
  k: 1e3, K: 1e3, M: 1e6, G: 1e9,
};

// 允许的基本单位。词头 + 这些单位之一才做换算；只有词头没有单位（如 "100n"）无法确定基本单位。
const BASE_UNITS = /^(V|A|W|F|H|Ω|ohm|Hz|s|C|°C)$/i;

// 把 "100nF" / "4.5V" / "17.5A" / "300°C/W" 解析成数值（基本单位）。
// 返回 { value, unit } 或 null。
//
// 单位部分允许复合单位（如 °C/W、mΩ·m），因为热阻等参数必须带斜杠。
// 但仍要求"数字 + 可识别单位"的结构，无法确定量级时返回 null —— 不猜。
//
// 【负号写法】手册排版用的是 en dash / em dash / 减号（– — −），不是 ASCII '-'。
// 实测 TI NE555 手册写 "–65 150"、"–40 105"。只认 ASCII 减号会把 -65 解析成正 65
// 或直接解析失败 —— 前者更危险：存储温度下限变成正数，报告里看不出异常。
const MINUS = '[+\\-\\u2013\\u2014\\u2212]';

function parseQuantity(token) {
  const s = String(token == null ? '' : token).trim();
  if (!s) return null;

  const m = s.match(
    new RegExp(`^(${MINUS}?\\d+(?:\\.\\d+)?)\\s*([pnuμmkKMG])?\\s*([A-Za-zΩ°][A-Za-zΩ°/·]*)?$`)
  );
  if (!m) return null;

  const num = parseFloat(m[1].replace(/[\u2013\u2014\u2212]/g, '-'));
  if (!Number.isFinite(num)) return null;

  const prefix = m[2] || null;
  const unit = m[3] || null;

  if (!prefix) {
    // 无词头：单位可缺省（如 "-30~+120" 的分段由调用方处理）
    return { value: num, unit: unit || null };
  }

  // 有词头：必须有可识别的基本单位，否则无法确定量级
  if (!unit || !BASE_UNITS.test(unit)) return null;

  const factor = SI_PREFIX[prefix];
  if (factor === undefined) return null;
  // 先除后乘，避免 100 * 1e-9 这类浮点尾数；结果保留 12 位有效数字
  return { value: Number((num * factor).toPrecision(12)), unit };
}

// 区间分隔符。手册常见写法：~ ～ to – — .. 以及带空格的短横。
// 裸短横不带空格时不作为分隔符 —— 否则 "-55-175" 与负号无法区分。
const RANGE_SEP = '(?:[~～–—]|\\.{2,}|\\bto\\b|\\s-\\s)';

function parseRange(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return null;

  // 去掉尾部的测试条件标注。嘉立创器件库常写成 "-55~+175@(Tj)"、"1V@10mA"，
  // 括号与 @ 之后是测试条件而非数值，混在一起会让整段解析失败。
  // 实测：不去掉的话 operating_temperature 会静默变成 min=null/max=null ——
  // 值明明在，却用不上，比解析失败更隐蔽。
  // 条件本身仍保留在 raw 里，报告可显示。
  const cleaned = s.replace(/@.*$/, '').trim();
  if (!cleaned) return null;

  // 复合值：取第一段（单电源部分），其余保留在 raw 里供人工核对
  const first = cleaned.split(/[,;]/)[0].trim();

  // 形如 4.5V~16V / -30~+120 / 7~36 / 10nF~1uF / -55 to +175°C
  const m = first.match(new RegExp(`^(\\S+?)\\s*${RANGE_SEP}\\s*(\\S+)$`));
  if (m) {
    const a = parseQuantity(m[1]);
    const b = parseQuantity(m[2]);
    if (a && b && Number.isFinite(a.value) && Number.isFinite(b.value)) {
      return { min: Math.min(a.value, b.value), max: Math.max(a.value, b.value), raw: s };
    }
  }

  // 形如 ±18V / ±3.5
  const pm = first.match(/^±\s*(.+)$/);
  if (pm) {
    const v = parseQuantity(pm[1]);
    if (v && Number.isFinite(v.value)) return { min: -v.value, max: v.value, raw: s };
  }

  // 单一数值：50V / 17.5A / 100nF / 300°C/W
  const single = parseQuantity(first);
  if (single && Number.isFinite(single.value)) {
    return { min: null, max: single.value, raw: s };
  }

  return null;
}

// ---------- 知识库 ----------
class KnowledgeBase {
  constructor() {
    this.byDesignator = new Map();
    this.warnings = [];
  }

  // 从 topology 的 props 构建基础条目（verified 级）
  addFromTopology(topology) {
    for (const comp of topology.components) {
      const props = comp.props || {};
      const params = {};

      for (const m of PROPS_MAP) {
        const raw = props[m.key];
        if (raw === undefined || raw === null || raw === '') continue;
        const parsed = parseRange(raw);
        params[m.param] = {
          param: m.param,
          parameterClass: m.cls,
          raw: String(raw),
          min: parsed ? parsed.min : null,
          max: parsed ? parsed.max : null,
          unit: m.unit,
          evidence: makeEvidence({
            level: 'verified',
            kind: 'component-props',
            source: `器件 ${comp.designator} 属性 "${m.key}"`,
            parameter: m.key,
            value: String(raw),
            unit: m.unit,
            note: `${PARAM_CLASS[m.cls]}（来自嘉立创器件库属性）`,
          }),
        };
      }

      this.byDesignator.set(comp.designator, {
        designator: comp.designator,
        deviceName: comp.deviceName,
        manufacturer: comp.manufacturer,
        manufacturerPart: comp.manufacturerPart,
        supplierPart: comp.supplierPart,
        datasheet: comp.datasheet || null,
        params,
        // 手册抽取的参数挂在这里，优先级高于 props
        datasheetParams: {},
      });
    }
  }

  // 加载手册抽取文件（extracted 级）。
  // 格式见 datasheets/README.md。缺少 source 或 parameterClass 的条目会被拒绝并告警。
  addDatasheetFile(filePath) {
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const entries = data.components || {};
    let accepted = 0;

    for (const [designator, entry] of Object.entries(entries)) {
      const target = this.byDesignator.get(designator);
      if (!target) {
        this.warnings.push(`${path.basename(filePath)}: 器件 ${designator} 不在工程中，已忽略`);
        continue;
      }
      const params = entry.parameters || {};
      for (const [pname, p] of Object.entries(params)) {
        if (!p.source) {
          this.warnings.push(`${path.basename(filePath)}: ${designator}.${pname} 缺少 source，已拒绝`);
          continue;
        }
        if (!PARAM_CLASS[p.parameterClass]) {
          this.warnings.push(
            `${path.basename(filePath)}: ${designator}.${pname} 的 parameterClass 非法` +
              `（${JSON.stringify(p.parameterClass)}），已拒绝`
          );
          continue;
        }
        target.datasheetParams[pname] = {
          param: pname,
          parameterClass: p.parameterClass,
          raw: p.value === undefined ? null : String(p.value),
          min: p.min === undefined ? null : p.min,
          max: p.max === undefined ? null : p.max,
          // 与 min/max 配对：基本单位，规则比对用
          unit: p.unit || null,
          // 与 raw 配对：手册原始单位，报告展示用
          rawUnit: p.rawUnit === undefined ? null : p.rawUnit,
          pin: p.pin || null,
          evidence: makeEvidence({
            level: 'extracted',
            kind: 'datasheet',
            source: p.source,
            parameter: p.parameter || pname,
            // 证据展示的是"手册原文怎么写"，因此 value 必须配原始单位。
            // 若配基本单位，300mA 会在报告里显示成 "300 A" —— 数值没错，结论反了。
            value: p.value === undefined ? null : p.value,
            unit: p.rawUnit === undefined || p.rawUnit === null ? p.unit || null : p.rawUnit,
            note: `${PARAM_CLASS[p.parameterClass]}${p.table ? `，出自 ${p.table}` : ''}${
              p.page ? ` 第 ${p.page} 页` : ''
            }`,
          }),
        };
        accepted++;
      }
    }
    return accepted;
  }

  get(designator) {
    return this.byDesignator.get(designator) || null;
  }

  // 取参数：手册抽取优先于器件库属性。
  // 返回 { ..., evidence } 或 null（取不到就是取不到，不回退到猜测）。
  getParam(designator, param, opts) {
    const o = opts || {};
    const c = this.byDesignator.get(designator);
    if (!c) return null;

    let p = c.datasheetParams[param] || null;
    if (!p && !o.datasheetOnly) p = c.params[param] || null;
    if (!p) return null;

    // 语义类别过滤：规则要求 abs_max 时，recommended 不能顶替
    if (o.requireClass && p.parameterClass !== o.requireClass) return null;
    return p;
  }

  // 稳压器输出电压（供 rails.js 使用）
  getOutputVoltage(designator) {
    const p =
      this.getParam(designator, 'output_voltage') ||
      this.getParam(designator, 'supply_voltage_range');
    if (!p) return null;
    const v = p.max !== null && p.max !== undefined ? p.max : null;
    if (v === null) return null;
    return {
      value: v,
      unit: p.unit || 'V',
      source: p.evidence.source,
      parameter: p.evidence.parameter,
      parameterClass: p.parameterClass,
    };
  }

  // 引脚允许的最大输入电压（跨电压域直连判定所需）。
  // 必须是 abs_max 级；recommended 级返回 null —— 这正是"依据不足"的来源。
  getAbsMaxInputVoltage(designator, pinNumber) {
    const c = this.byDesignator.get(designator);
    if (!c) return null;

    // 先找引脚专属参数
    for (const p of Object.values(c.datasheetParams)) {
      if (p.pin && String(p.pin) === String(pinNumber) && p.param === 'input_voltage_abs_max') {
        return p;
      }
    }
    // 再找器件级参数
    return this.getParam(designator, 'input_voltage_abs_max', { requireClass: 'abs_max' });
  }

  // 供报告使用：某个器件在判定中缺什么
  missingFor(designator, params) {
    const out = [];
    for (const p of params) {
      if (!this.getParam(designator, p)) out.push(p);
    }
    return out;
  }

  summary() {
    let withDatasheetParams = 0;
    let totalParams = 0;
    for (const c of this.byDesignator.values()) {
      const n = Object.keys(c.datasheetParams).length;
      if (n) withDatasheetParams++;
      totalParams += Object.keys(c.params).length + n;
    }
    return {
      components: this.byDesignator.size,
      withDatasheetLink: [...this.byDesignator.values()].filter((c) => c.datasheet).length,
      withDatasheetParams,
      totalParams,
      warnings: this.warnings.slice(),
    };
  }
}

function buildKnowledgeBase(topology, datasheetFiles) {
  const kb = new KnowledgeBase();
  kb.addFromTopology(topology);
  for (const f of datasheetFiles || []) kb.addDatasheetFile(f);
  return kb;
}

module.exports = {
  KnowledgeBase,
  buildKnowledgeBase,
  parseRange,
  PARAM_CLASS,
  PROPS_MAP,
};
