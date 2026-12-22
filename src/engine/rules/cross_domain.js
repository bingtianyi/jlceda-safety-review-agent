'use strict';

// 规则 1：跨电压域直连（cross_domain_direct_connect）
//
// 判定对象：某条信号网络上，驱动器件所在电压域的电压，超过了接收引脚的绝对最大输入电压。
//
// 【设计要点：先判"是否适用"，再判"是否违规"】
//   本规则只在"网络上存在来自不同电压域的器件"时才适用。
//   若所有器件挂在同一条电源轨上，跨电压域问题在拓扑上不存在 —— 结论是 cleared（不适用），
//   而不是 insufficient_evidence。
//   这条区分很重要：否则单电源板会产出大量"依据不足"条目淹没报告，
//   让真正需要关注的条目看不见。
//
// 三态结论：
//   confirmed             证据充分且确实越限 → 计入 findings
//   cleared               证据充分且未越限，或规则不适用 → 只记入 checks（覆盖率统计）
//   insufficient_evidence 证据缺口 → 计入 findings，评测时单独统计
//
// 证据要求（缺一即 insufficient_evidence，绝不降级凑结论）：
//   1. 驱动方向     —— 哪个引脚是驱动、哪个是接收
//   2. 驱动域电压   —— 驱动器件供电轨的标称电压
//   3. 接收引脚上限 —— 接收引脚的绝对最大输入电压（必须是 abs_max 级，recommended 不可顶替）

const { canSupportConfirmed, weakestLevel, toReportEvidence, missingList } = require('../evidence');
const { classify } = require('../rails');

// 引脚名正则。
//
// 【为什么允许尾部极性后缀】
// 运放的标准命名是 IN1+ / IN1- / OUT1 / VCC+ / VCC-，极性符号在名字末尾。
// 早期版本写成 `^(IN|VI|...)\d*$`，`$` 直接挡掉了尾部的 `+`/`-`，
// 于是 TL072 的四个输入引脚全部落进 unknown —— 而运放恰恰是跨电压域
// 最典型的受检器件（它有明确的 input_voltage_abs_max，却因方向判不出
// 永远不成对检查）。这是漏报，不是保守。
//
// 同相/反相用 `_P`/`_N` 后缀的写法（IN_P、IN_N）也一并放行。
// 允许的只是"名字主干 + 极性标记"，不引入任何语义猜测：
// 主干必须仍精确落在白名单里，只是尾部允许 [+-] 或 _P/_N。
const POLARITY_SUFFIX = '(?:[+-]|_?[PN])?';

const PIN_NAME_DRIVER = new RegExp(
  `^(?:OUT|VO|Q\\d*|DOUT|D\\d*|TX|CLKOUT|DRV)\\d*${POLARITY_SUFFIX}$`,
  'i'
);
const PIN_NAME_RECEIVER = new RegExp(
  `^(?:IN|VI|I\\d*|DIN|D\\d*|RX|CLKIN|EN|CE|CS|SDA|SCL)\\d*${POLARITY_SUFFIX}$`,
  'i'
);
const PIN_NAME_POWER = new RegExp(
  `^(?:VCC|VDD|VSS|VEE|VCAP|AVCC|DVCC|VBAT|VIN|VOUT|GND|AGND|PGND|DGND|V\\+|V-)${POLARITY_SUFFIX}$`,
  'i'
);
const PIN_NAME_NC = /^(?:NC|N\.?C\.?|DNC|RESERVED)$/i;

// ---------- 引脚功能识别 ----------
// 优先级：手册参数（extracted） > 引脚名（verified） > 无法识别（unknown）。
//
// 引脚名为什么算 verified：OUT / IN / VDD 这类命名是符号库里的显式声明，
// 评审打开工程就能核验，不是引擎推断出来的。
// 但引脚名不等于电气事实 —— "PA0" 这类通用命名无法判断方向，必须报 unknown；
// 即使是 OUT/IN，也可能在具体型号里另有含义，因此 note 里注明依据来源。
function pinFunction(pin, kb) {
  // 1. 手册参数优先
  if (kb) {
    const p = kb.getParam(pin.designator, `pin_function_${pin.pinNumber}`);
    if (p) {
      return {
        role: p.raw, // 'input' | 'output' | 'power' | 'nc' | 'bidirectional'
        level: 'extracted',
        source: p.evidence.source,
      };
    }
  }
  // 2. 引脚名
  const name = String(pin.pinName || '').trim();
  if (PIN_NAME_NC.test(name)) return { role: 'nc', level: 'verified', source: `引脚名 ${name}` };
  if (PIN_NAME_POWER.test(name)) return { role: 'power', level: 'verified', source: `引脚名 ${name}` };
  if (PIN_NAME_DRIVER.test(name)) {
    return { role: 'output', level: 'verified', source: `引脚名 ${name}（符号库显式声明）` };
  }
  if (PIN_NAME_RECEIVER.test(name)) {
    return { role: 'input', level: 'verified', source: `引脚名 ${name}（符号库显式声明）` };
  }
  return { role: 'unknown', level: 'unknown', source: `引脚名 ${name || '(空)'} 无法判断功能` };
}

// ---------- 器件供电轨 ----------
// 一个器件可能挂多条轨（如模拟/数字分开供电）。返回轨列表。
function deviceSupplyRails(designator, topology, pinRailIndex) {
  const rails = new Map();
  for (const p of topology.pins) {
    if (p.designator !== designator) continue;
    const rail = pinRailIndex.get(`${p.designator}.${p.pinNumber}`);
    if (!rail) continue;
    if (!rails.has(rail.net)) rails.set(rail.net, rail);
  }
  return [...rails.values()];
}

// 供电轨里去掉地，剩下的是供电域。地对电压判定无意义。
function supplyDomains(rails) {
  return rails.filter((r) => r.kind !== 'ground');
}

// ---------- 严重度 ----------
// 越限比例决定严重度。超过绝对最大额定值本身就是严重问题，比例越大越严重。
function severityFor(ratio) {
  if (ratio >= 2) return 'critical';
  if (ratio >= 1.3) return 'high';
  return 'medium';
}

// ---------- 主规则 ----------
// ctx: { topology, rails, pinRailIndex, knowledge }
function checkCrossDomain(ctx) {
  const { topology, rails, pinRailIndex, knowledge } = ctx;
  const findings = [];
  const checks = [];

  // 覆盖率统计：让"零输出"可自证 —— 评审能区分"规则没跑"和"跑了但确实无问题"。
  const coverage = {
    netsTotal: topology.nets.length,
    netsSkippedAsRail: 0,
    netsSkippedSinglePin: 0,
    netsSkippedNoActiveDevice: 0,
    netsSkippedSingleDevice: 0,
    netsClearedSameDomain: 0,
    netsWithCrossDomain: 0,
    pairsExamined: 0,
  };

  const railByName = new Map(rails.map((r) => [r.net, r]));
  const railNames = new Set(rails.map((r) => r.net));

  // 逐网络检查。电源轨网络本身不参与（轨上的引脚是供电引脚，不是信号传输）。
  for (const net of topology.nets) {
    if (railNames.has(net.name)) {
      coverage.netsSkippedAsRail++;
      continue;
    }

    const pins = net.pins
      .map((p) => {
        const full = topology.pins.find(
          (q) => q.designator === p.designator && String(q.pinNumber) === String(p.pinNumber)
        );
        return { ...p, net: net.name, ...(full || {}) };
      })
      .filter((p) => p.designator);

    if (pins.length < 2) {
      coverage.netsSkippedSinglePin++;
      continue;
    }

    // 只让 IC 参与跨电压域判定。
    // 理由：电压域由器件的供电轨定义。无源器件（电阻/电容/电感）两端只是"接着某条轨"，
    // 并不构成独立电压域；把它们算进来会把每个分压/去耦节点都误判成跨域连接。
    // 二极管/晶体管同理 —— 它们的"域"取决于驱动侧，不应独立定义域。
    const active = pins.filter((p) => {
      const c = topology.components.find((x) => x.designator === p.designator);
      if (!c) return false;
      if (classify(c.designator, c.props || {}) !== 'ic') return false;
      const fn = pinFunction(p, knowledge);
      if (fn.role === 'power' || fn.role === 'nc') return false;
      return true;
    });

    if (active.length < 2) {
      coverage.netsSkippedNoActiveDevice++;
      continue;
    }

    // 按器件分组，看是否存在跨器件连接
    const byDevice = new Map();
    for (const p of active) {
      if (!byDevice.has(p.designator)) byDevice.set(p.designator, []);
      byDevice.get(p.designator).push(p);
    }
    if (byDevice.size < 2) {
      coverage.netsSkippedSingleDevice++;
      continue;
    }

    // 各器件的供电域
    const domains = new Map();
    for (const d of byDevice.keys()) {
      domains.set(d, supplyDomains(deviceSupplyRails(d, topology, pinRailIndex)));
    }

    // 【适用性判断】所有器件的供电域完全相同 → 规则不适用
    const domainSig = new Map();
    for (const [d, rs] of domains) {
      domainSig.set(d, rs.map((r) => r.net).sort().join('|'));
    }
    const distinct = new Set([...domainSig.values()]);
    if (distinct.size <= 1) {
      coverage.netsClearedSameDomain++;
      checks.push({
        rule: 'cross_domain_direct_connect',
        net: net.name,
        result: 'cleared',
        reason:
          distinct.size === 0
            ? '网络上所有器件均无供电轨连接，不构成电压域'
            : `网络上所有器件共用同一供电域（${[...distinct][0]}），跨电压域问题在拓扑上不存在`,
        devices: [...byDevice.keys()],
      });
      continue;
    }

    // 存在跨域连接 —— 先定方向，再判越限。
    //
    // 【为什么不能双向各判一次】
    // 对 (A,B) 判完再对 (B,A) 判，反向那一对必然找不到"输出引脚"，
    // 会产出一条"无法确定驱动方向"的假条目 —— 而方向其实已经由引脚功能确定了。
    // 因此：先在整条网络上确定驱动侧与接收侧，只判这一个方向。
    coverage.netsWithCrossDomain++;

    const pinRoles = active.map((p) => ({ pin: p, fn: pinFunction(p, knowledge) }));
    const drivers = pinRoles.filter((x) => x.fn.role === 'output');
    const receivers = pinRoles.filter((x) => x.fn.role === 'input');

    const allPins = active.map((p) => `${p.designator}.${p.pinNumber}`);

    // 方向无法确定 → 报一条（整网一条，不是每对一条）
    if (!drivers.length || !receivers.length) {
      const roleDesc = pinRoles
        .map((x) => `${x.pin.designator}.${x.pin.pinNumber}:${x.fn.role}`)
        .join('/');
      findings.push({
        category: 'cross_domain_direct_connect',
        severity: 'medium',
        status: 'insufficient_evidence',
        components: [...byDevice.keys()],
        nets: [net.name],
        pins: allPins,
        evidence: toReportEvidence([
          {
            level: 'unknown',
            kind: 'pin-function',
            source: `网络 ${net.name} 上的引脚`,
            parameter: '引脚功能（驱动/接收方向）',
            value: null,
            unit: null,
            note: `无法确定驱动方向：${roleDesc}。需从器件手册确认引脚功能`,
          },
        ]),
        rationale:
          `网络 ${net.name} 连接了分属不同电压域的器件` +
          `（${[...domainSig.entries()].map(([d, s]) => `${d}:${s || '无轨'}`).join('，')}），` +
          '存在跨电压域风险；但无法确定驱动方向，不能判定是否越限。',
        missing: ['驱动方向（需手册确认引脚功能）'],
      });
      continue;
    }

    // 逐个驱动引脚 × 接收引脚组合判定（正常情况各一个）
    for (const drvX of drivers) {
      for (const rcvX of receivers) {
        const drv = drvX.pin.designator;
        const rcv = rcvX.pin.designator;
        if (drv === rcv) continue;
        if (domainSig.get(drv) === domainSig.get(rcv)) continue;
        coverage.pairsExamined++;

        const drvOut = drvX;
        const rcvIn = rcvX;

        const location = {
          components: [drv, rcv],
          nets: [net.name],
          pins: [`${drvOut.pin.designator}.${drvOut.pin.pinNumber}`, `${rcvIn.pin.designator}.${rcvIn.pin.pinNumber}`],
        };

        // 方向已在上方按引脚功能确定，此处不再重复判定。
        // --- 证据 2：驱动域电压 ---
        const drvRails = domains.get(drv);
        const drvVoltages = drvRails
          .map((r) => ({ rail: r, v: r.nominalVoltage }))
          .filter((x) => x.v !== null && x.v !== undefined);
        const drvUnknown = drvRails.filter((r) => r.nominalVoltage === null || r.nominalVoltage === undefined);

        // --- 证据 3：接收引脚绝对最大输入电压 ---
        const absMax = knowledge
          ? knowledge.getAbsMaxInputVoltage(rcv, rcvIn.pin.pinNumber)
          : null;

        const evidenceChain = [];
        const missing = [];

        if (drvUnknown.length || !drvVoltages.length) {
          missing.push(
            `${drv} 供电轨电压（${drvRails.map((r) => r.net).join('/') || '无供电轨'}）`
          );
          for (const r of drvUnknown) {
            evidenceChain.push(...r.evidence.filter((e) => e.level === 'unknown'));
          }
        } else {
          const top = drvVoltages.reduce((a, b) => (a.v > b.v ? a : b));
          evidenceChain.push(...top.rail.evidence.filter((e) => e.level !== 'unknown'));
        }

        if (!absMax) {
          missing.push(
            `${rcv}.${rcvIn.pin.pinNumber} 绝对最大输入电压（需器件手册 Absolute Maximum Ratings）`
          );
          evidenceChain.push({
            level: 'unknown',
            kind: 'datasheet',
            source: `${rcv} 器件手册`,
            parameter: '输入电压绝对最大额定值',
            value: null,
            unit: 'V',
            note: '知识库中无该参数；器件库属性里的 Supply Voltage 是推荐工作条件，不能顶替绝对最大额定值',
          });
        } else {
          evidenceChain.push(absMax.evidence);
        }

        evidenceChain.push({
          level: drvOut.fn.level,
          kind: 'pin-function',
          source: `${drv}.${drvOut.pin.pinNumber} ${drvOut.fn.source}`,
          parameter: '引脚功能',
          value: drvOut.fn.role,
          unit: null,
          note: null,
        });

        // 证据不足 → 明确上报，不猜
        if (missing.length) {
          findings.push({
            category: 'cross_domain_direct_connect',
            severity: 'medium',
            status: 'insufficient_evidence',
            ...location,
            evidence: toReportEvidence(evidenceChain),
            rationale:
              `${drv}.${drvOut.pin.pinNumber}（供电域 ${domainSig.get(drv)}）驱动 ` +
              `${rcv}.${rcvIn.pin.pinNumber}（供电域 ${domainSig.get(rcv)}），` +
              `两者分属不同电压域且经网络 ${net.name} 直连；` +
              `但缺少 ${missing.join('、')}，无法判定是否越限。`,
            missing,
          });
          continue;
        }

        // --- 证据充分：比对 ---
        const drvV = drvVoltages.reduce((a, b) => (a.v > b.v ? a : b)).v;
        const limitV = absMax.max !== null && absMax.max !== undefined ? absMax.max : null;
        if (limitV === null) {
          findings.push({
            category: 'cross_domain_direct_connect',
            severity: 'medium',
            status: 'insufficient_evidence',
            ...location,
            evidence: toReportEvidence(evidenceChain),
            rationale: `${rcv} 的绝对最大输入电压参数无数值，无法比对。`,
            missing: [`${rcv} 绝对最大输入电压数值`],
          });
          continue;
        }

        // 只有驱动方向与两个电压都达到 extracted 级，confirmed 才成立
        const strength = weakestLevel([
          ...evidenceChain.filter((e) => e.kind !== 'pin-function'),
          { level: drvOut.fn.level },
        ]);

        if (drvV > limitV) {
          if (!canSupportConfirmed(strength)) {
            findings.push({
              category: 'cross_domain_direct_connect',
              severity: severityFor(drvV / limitV),
              status: 'insufficient_evidence',
              ...location,
              evidence: toReportEvidence(evidenceChain),
              rationale:
                `数值上 ${drv} 域电压 ${drvV}V 超过 ${rcv}.${rcvIn.pin.pinNumber} 的绝对最大输入电压 ` +
                `${limitV}V，但关键证据等级为 ${strength}（不足 extracted），` +
                '按本项目规则不得输出 confirmed 结论。',
              missing: ['关键参数需手册级证据（当前为推断）'],
            });
            continue;
          }
          findings.push({
            category: 'cross_domain_direct_connect',
            severity: severityFor(drvV / limitV),
            status: 'confirmed',
            ...location,
            evidence: toReportEvidence(evidenceChain),
            rationale:
              `${drv}.${drvOut.pin.pinNumber} 输出所在电压域为 ${drvV}V，` +
              `直接驱动 ${rcv}.${rcvIn.pin.pinNumber}，而该引脚绝对最大输入电压为 ${limitV}V，` +
              `超出 ${((drvV / limitV - 1) * 100).toFixed(0)}%，存在器件损坏风险。`,
            missing: [],
          });
        } else {
          checks.push({
            rule: 'cross_domain_direct_connect',
            net: net.name,
            result: 'cleared',
            reason:
              `${drv} 域电压 ${drvV}V 未超过 ${rcv}.${rcvIn.pin.pinNumber} 的绝对最大输入电压 ${limitV}V`,
            devices: [drv, rcv],
            margin: limitV > 0 ? Number(((limitV - drvV) / limitV).toFixed(3)) : null,
          });
        }
      }
    }
  }

  return { findings, checks, coverage };
}

module.exports = { checkCrossDomain, pinFunction, deviceSupplyRails, severityFor };
