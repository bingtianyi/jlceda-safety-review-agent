'use strict';

// 电源轨与电压域推断 —— 带证据等级，不猜。
//
// 输入：topology.json（extract_topology.js 的产物）
// 输出：每条电源轨的标称电压 + 支撑该结论的证据链
//
// 设计要点：
//   工程里"电源轨的标称电压"经常根本不存在（case1 就是：整板无稳压器，
//   VCC 经二极管直接来自外部电源座，电压由外部供电决定）。
//   这种情况下必须输出 unknown 并说明原因，绝不能按网络名或常见值补一个数字。
//
// 三条推断路径，按证据强度排序：
//   1. 网络名含明确数值（"3V3" / "+5V"）  → inferred（网络名是工程约定，不是电气事实）
//   2. 轨上挂了稳压器输出引脚            → 取决于能否从器件知识库取到输出电压
//   3. 都没有                            → unknown

const { makeEvidence } = require('./evidence');
const { classify, DESIGNATOR_CLASS } = require('./classify');

// ---------- 电源轨识别 ----------
// 自动生成的网络名（$1Nxxxx）一律不视为电源轨。
const RAIL_PATTERNS = [
  { re: /^GND$|^AGND$|^PGND$|^DGND$|^VSS$|^GROUND$|^EARTH$/i, kind: 'ground' },
  // 3V3 / 1V8 / 5V0 —— 板级最常见的轨命名，数值即标称电压
  { re: /^\d+V\d+$/i, kind: 'rail' },
  { re: /^V(CC|DD|BAT|BUS|IN|OUT|SYS|EXT|REF)[_-]?\d*(\.\d+)?$/i, kind: 'rail' },
  { re: /^(\+|-)\s*\d+(\.\d+)?\s*V$/i, kind: 'rail' },
  { re: /^\d+(\.\d+)?\s*V$/i, kind: 'rail' },
  { re: /^V(CC|DD|IN|OUT)[_-]/i, kind: 'rail' },
  { re: /^[A-Z]+[_-]\d+(\.\d+)?V\d*$/i, kind: 'rail' },

  // ---------- 2026-12-25 补：真板语料里漏掉的写法 ----------
  //
  // 在 50 块公开板上扫出 13 种「看着是电源轨、却没被识别」的网络名，
  // 其中 `+3V3` 出现 4 次、`VEE` 出现 4 次。漏识别不是少报一条，
  // 而是整条轨上的去耦 / 跨压 / 端接检查**全部不执行** —— 属于系统性漏检。
  //
  // 只补语义无歧义的写法。语料里同时出现的 VCM / VSA / VSB / VSC / VBIN / +5VKEY
  // **故意不加**：它们是共模电压、电机相采样一类信号名，加进来会把信号网当电源轨，
  // 制造新的误报。宁可少认一条轨，不可认错一条轨。
  { re: /^[+-]\d+V\d+$/i, kind: 'rail' }, // +3V3 / +5V0 / -12V0
  { re: /^[+-]?\d+(\.\d+)?V\d*V?(CC|DD|IN|OUT)$/i, kind: 'rail' }, // +5VCC / +7.5VCC / +3V3VCC / +5VIN
  { re: /^[+-]V(CC|DD|IN|OUT)$/i, kind: 'rail' }, // +VIN
  { re: /^VEE$/i, kind: 'rail' }, // 负电源轨，与 VCC / VDD 对称
  { re: /^VUSB$/i, kind: 'rail' }, // USB 5V，与已支持的 VBUS 同义
];

function isAutoNet(name) {
  return /^\$\d+N\d+$/.test(String(name || ''));
}

function railKind(name) {
  if (isAutoNet(name)) return null;
  for (const { re, kind } of RAIL_PATTERNS) if (re.test(name)) return kind;
  return null;
}

// ---------- 从网络名提取标称电压 ----------
// 返回 { value, evidence }。取不到数值时 evidence 为 unknown，并说明原因。
function voltageFromName(name) {
  const n = String(name || '');
  const NOTE = '依据网络命名约定（设计者在工程中的显式声明）；网络名可能被写错，未经手册或电源规格确认';
  const named = (v) => ({
    value: v,
    evidence: makeEvidence({
      level: 'verified',
      kind: 'net-name',
      source: `网络名 ${n}`,
      parameter: '标称电压',
      value: v,
      unit: 'V',
      note: NOTE,
    }),
  });

  // 形如 3V3 / 1V8 / 5V0，以及带极性或轨名后缀的 +3V3 / +3V3VCC / -5V0
  // 后缀只允许 CC/DD/IN/OUT —— 它们是标准轨名词，不会与信号名混淆。
  let m = n.match(/^[+-]?(\d+)V(\d+)(?:V?(?:CC|DD|IN|OUT))?$/i);
  if (m) return named(parseFloat(`${m[1]}.${m[2]}`));

  // 形如 +5V / 3.3V / 12V，以及带轨名后缀的 +5VCC / +7.5VCC / +5VIN
  m = n.match(/^[+-]?\s*(\d+(?:\.\d+)?)\s*V(?:CC|DD|IN|OUT)?$/i);
  if (m) return named(parseFloat(m[1]));

  // VCC / VDD / VCC_IN / VEE / VUSB 等：名字说明它是电源轨，但不含电压值
  if (/^V(CC|DD|IN|OUT|BUS|SYS|EXT|REF|EE|USB)[_-]?\d*$/i.test(n)) {
    return {
      value: null,
      evidence: makeEvidence({
        level: 'unknown',
        kind: 'net-name',
        source: `网络名 ${n}`,
        parameter: '标称电压',
        note: `网络名 ${n} 表明它是电源轨，但不含电压数值`,
      }),
    };
  }
  return {
    value: null,
    evidence: makeEvidence({
      level: 'unknown',
      kind: 'net-name',
      source: `网络名 ${n}`,
      parameter: '标称电压',
      note: '网络名无法推断电压',
    }),
  };
}

// ---------- 稳压器识别 ----------
// 只认"器件类型 + 引脚名"双重证据，避免把普通 IC 误判成稳压器。
const REGULATOR_PIN_OUT = /^(VOUT|OUT|VO|OUTPUT)\d*$/i;
const REGULATOR_KEYWORDS = /(LDO|稳压|regulator|DC-?DC|buck|boost|AMS1117|AMS1117|LM78|LM79|TPS\d|MP\d{4}|XL\d{4}|MT\d{4})/i;

function looksLikeRegulator(comp, pins) {
  const text = [comp.deviceName, comp.manufacturerPart, (comp.props && comp.props.Description) || '']
    .filter(Boolean)
    .join(' ');
  const hasOutPin = pins.some((p) => REGULATOR_PIN_OUT.test(String(p.pinName || '')));
  return hasOutPin && REGULATOR_KEYWORDS.test(text);
}

// ---------- 电源轨关联 ----------
// 找出本轨是否经某个二端器件（极管 / 电感 / 磁珠 / 电阻）与另一条电源轨相连。
// 用途：把"取不到电压"的原因说准 —— 是"本轨自己没标"，还是"上游轨就不知道"。
//
// 方向判定：连接关系本身不含方向信息。二端器件两端各接一条轨时，
// 只能确定"这两条轨经该器件相连"，不能断言谁派生谁 —— 除非器件极性可识别
// （二极管的 A/K 引脚名）。方向不可判定时如实标 unknown，不猜。
//
// 只走二端器件，不做多级穿透，避免过度推断。
const SERIES_KLASS = new Set(['diode', 'inductor', 'ferrite', 'resistor', 'fuse']);

// 二极管极性：返回电流相对 netName 的方向。
// 二极管电流从阳极(A)流向阴极(K)：阳极在本轨 → 电流流出本轨；阴极在本轨 → 电流流入本轨。
// 引脚名无法识别极性时返回 null。
function diodeDirection(pins, netName) {
  const ANODE = /^(A|ANODE|\+)$/i;
  const CATHODE = /^(K|C|CATHODE|-)$/i;
  const a = pins.find((p) => ANODE.test(String(p.pinName || '').trim()));
  const k = pins.find((p) => CATHODE.test(String(p.pinName || '').trim()));
  if (!a || !k) return null;
  if (a.net === netName) return 'out-of-this-rail'; // 阳极在本轨 → 电流流出本轨
  if (k.net === netName) return 'into-this-rail'; // 阴极在本轨 → 电流流入本轨
  return null;
}

function traceUpstream(netName, topology, compByDes, pinsByDes, railNames) {
  const out = [];

  for (const comp of topology.components) {
    const c = compByDes.get(comp.designator);
    if (!c || !SERIES_KLASS.has(c.klass)) continue;
    const pins = pinsByDes.get(comp.designator) || [];
    if (pins.length !== 2) continue;

    const nets = pins.map((p) => p.net).filter(Boolean);
    if (nets.length !== 2) continue;
    if (!nets.includes(netName)) continue;

    const other = nets.find((n) => n !== netName);
    if (!railNames.has(other)) continue;

    const direction = c.klass === 'diode' ? diodeDirection(pins, netName) : null;
    out.push({
      via: comp.designator,
      klass: c.klass,
      other,
      // 'into-this-rail' = 电流流入本轨；'out-of-this-rail' = 流出本轨；null = 方向未判定
      direction,
    });
  }

  return out;
}

// ---------- 主入口 ----------
// knowledge: 可选的器件知识库（见 knowledge.js），提供手册抽取参数。
//           传入后可把 inferred/unknown 升级为 extracted。
function inferPowerRails(topology, knowledge) {
  const compByDes = new Map();
  for (const c of topology.components) {
    compByDes.set(c.designator, { ...c, klass: classify(c.designator, c.props || {}) });
  }

  const pinsByDes = new Map();
  for (const p of topology.pins) {
    if (!pinsByDes.has(p.designator)) pinsByDes.set(p.designator, []);
    pinsByDes.get(p.designator).push(p);
  }

  const rails = [];
  // 电源轨网络名集合：先扫一遍，供溯源使用（不能依赖正在构建的 rails）
  const railNames = new Set(
    topology.nets.map((n) => n.name).filter((n) => railKind(n) !== null)
  );

  for (const net of topology.nets) {
    const kind = railKind(net.name);
    if (!kind) continue;

    const connected = net.pins.map((p) => {
      const c = compByDes.get(p.designator);
      return {
        designator: p.designator,
        pinNumber: p.pinNumber,
        pinName: p.pinName,
        klass: c ? c.klass : 'unknown',
      };
    });

    if (kind === 'ground') {
      rails.push({
        net: net.name,
        kind,
        nominalVoltage: 0,
        pinCount: net.pinCount,
        icPinCount: connected.filter((p) => p.klass === 'ic').length,
        pins: connected,
        evidence: [
          makeEvidence({
            level: 'verified',
            kind: 'net-name',
            source: `网络名 ${net.name}`,
            parameter: '参考电位',
            value: 0,
            unit: 'V',
            note: '按地网络处理',
          }),
        ],
      });
      continue;
    }

    // 路径 1：网络名
    const fromName = voltageFromName(net.name);
    let nominalVoltage = fromName.value;
    let evidence = [fromName.evidence];
    let resolvedBy = fromName.value !== null ? 'net-name' : null;
    let derivedFrom = [];

    // 路径 2：轨上挂了稳压器输出
    const regHits = connected.filter((p) => {
      const c = compByDes.get(p.designator);
      if (!c) return false;
      const pins = pinsByDes.get(p.designator) || [];
      return looksLikeRegulator(c, pins) && REGULATOR_PIN_OUT.test(String(p.pinName || ''));
    });

    if (regHits.length) {
      const reg = regHits[0];
      const comp = compByDes.get(reg.designator);
      const known = knowledge ? knowledge.getOutputVoltage(reg.designator) : null;
      if (known) {
        // 手册参数优先于网络名推断
        nominalVoltage = known.value;
        evidence = [
          makeEvidence({
            level: 'extracted',
            kind: 'datasheet',
            source: known.source,
            parameter: known.parameter || '输出电压',
            value: known.value,
            unit: known.unit || 'V',
          }),
        ];
        resolvedBy = 'regulator-datasheet';
      } else {
        evidence.push(
          makeEvidence({
            level: 'unknown',
            kind: 'regulator',
            source: `${reg.designator} (${comp.deviceName || comp.manufacturerPart || '未知型号'})`,
            parameter: '稳压器输出电压',
            note: `识别到疑似稳压器输出引脚 ${reg.designator}.${reg.pinNumber}，但知识库中无其输出电压参数`,
          })
        );
      }
    }

    // 路径 3：都没有 —— 明确说明为什么取不到
    if (nominalVoltage === null) {
      const sources = connected
        .filter((p) => p.klass === 'connector')
        .map((p) => `${p.designator}.${p.pinNumber}`);
      const linked = traceUpstream(net.name, topology, compByDes, pinsByDes, railNames);
      let reason;
      if (linked.length) {
        const chain = linked
          .map((u) => {
            const dir =
              u.direction === 'into-this-rail'
                ? '，电流流入本轨'
                : u.direction === 'out-of-this-rail'
                ? '，电流流出本轨'
                : '，方向未判定';
            return `${u.via}(${u.klass}) 与 ${u.other} 相连${dir}`;
          })
          .join('；');
        reason = `该轨经 ${chain}；关联轨电压同样未知，因此本轨电压无法确定`;
      } else if (sources.length) {
        reason = `该轨直接连到外部接口（${sources.join(' / ')}），电压由外部供电决定，工程内无稳压或限压器件`;
      } else {
        reason = '工程内未发现可确定该轨电压的器件或标注';
      }
      evidence.push(
        makeEvidence({
          level: 'unknown',
          kind: 'topology',
          source: `网络 ${net.name} 的连接关系`,
          parameter: '标称电压',
          note: reason,
        })
      );
      derivedFrom = linked;
    }

    rails.push({
      net: net.name,
      kind,
      nominalVoltage,
      resolvedBy,
      derivedFrom,
      pinCount: net.pinCount,
      icPinCount: connected.filter((p) => p.klass === 'ic').length,
      pins: connected,
      evidence,
    });
  }

  rails.sort((a, b) => b.pinCount - a.pinCount);
  return rails;
}

// 引脚 -> 所属电源轨（只对直接挂在轨上的引脚有效）
function buildPinRailIndex(rails) {
  const idx = new Map(); // "U3.8" -> rail
  for (const r of rails) {
    for (const p of r.pins) {
      const key = `${p.designator}.${p.pinNumber}`;
      if (!idx.has(key)) idx.set(key, r);
    }
  }
  return idx;
}

module.exports = {
  classify,
  railKind,
  isAutoNet,
  voltageFromName,
  looksLikeRegulator,
  inferPowerRails,
  buildPinRailIndex,
  DESIGNATOR_CLASS,
};
