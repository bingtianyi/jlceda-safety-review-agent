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

// ---------- 引脚功能识别 ----------
// 优先用知识库的手册参数（extracted），退回引脚名启发式（inferred）。
const PIN_NAME_DRIVER = /^(OUT|VO|Q\d*|DOUT|D\d*|TX|CLKOUT|DRV)\d*$/i;
const PIN_NAME_RECEIVER = /^(IN|VI|I\d*|DIN|D\d*|RX|CLKIN|EN|CE|CS|SDA|SCL)\d*$/i;
const PIN_NAME_POWER = /^(VCC|VDD|VSS|VEE|VCAP|AVCC|DVCC|VBAT|VIN|VOUT|GND|AGND|PGND|DGND|V\+|V-)$/i;
const PIN_NAME_NC = /^(NC|N\.?C\.?|DNC|RESERVED)$/i;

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
  // 2. 引脚名启发式
  const name = String(pin.pinName || '').trim();
  if (PIN_NAME_NC.test(name)) return { role: 'nc', level: 'inferred', source: `引脚名 ${name}` };
  if (PIN_NAME_POWER.test(name)) return { role: 'power', level: 'inferred', source: `引脚名 ${name}` };
  if (PIN_NAME_DRIVER.test(name)) return { role: 'output', level: 'inferred', source: `引脚名 ${name}` };
  if (PIN_NAME_RECEIVER.test(name)) return { role: 'input', level: 'inferred', source: `引脚名 ${name}` };
  return { role: 'unknown', level: 'unknown', source: `引脚名 ${name || '(空)'}` };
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

    // 存在跨域连接 —— 逐对判定
    coverage.netsWithCrossDomain++;
    const devices = [...byDevice.keys()];
    for (let i = 0; i < devices.length; i++) {
      for (let j = 0; j < devices.length; j++) {
        if (i === j) continue;
        const drv = devices[i];
        const rcv = devices[j];
        if (domainSig.get(drv) === domainSig.get(rcv)) continue;
        coverage.pairsExamined++;

        const drvPins = byDevice.get(drv);
        const rcvPins = byDevice.get(rcv);

        // 驱动引脚：优先取角色为 output 的
        const drvFn = drvPins.map((p) => ({ pin: p, fn: pinFunction(p, knowledge) }));
        const drvOut = drvFn.find((x) => x.fn.role === 'output');
        const rcvFn = rcvPins.map((p) => ({ pin: p, fn: pinFunction(p, knowledge) }));
        const rcvIn = rcvFn.find((x) => x.fn.role === 'input');

        const location = {
          components: [drv, rcv],
          nets: [net.name],
          pins: [
            ...drvPins.map((p) => `${p.designator}.${p.pinNumber}`),
            ...rcvPins.map((p) => `${p.designator}.${p.pinNumber}`),
          ],
        };

        // --- 证据 1：驱动方向 ---
        if (!drvOut || !rcvIn) {
          findings.push({
            category: 'cross_domain_direct_connect',
            severity: 'medium',
            status: 'insufficient_evidence',
            ...location,
            evidence: toReportEvidence([
              {
                level: 'unknown',
                kind: 'pin-function',
                source: `网络 ${net.name} 上的引脚`,
                parameter: '引脚功能（驱动/接收方向）',
                value: null,
                unit: null,
                note:
                  `无法确定驱动方向：${drv} 侧引脚角色为 ` +
                  `${drvFn.map((x) => `${x.pin.pinNumber}:${x.fn.role}`).join('/')}，` +
                  `${rcv} 侧为 ${rcvFn.map((x) => `${x.pin.pinNumber}:${x.fn.role}`).join('/')}。` +
                  '需从器件手册确认引脚功能',
              },
            ]),
            rationale:
              `${drv} 与 ${rcv} 分属不同电压域（${domainSig.get(drv)} vs ${domainSig.get(rcv)}），` +
              `经网络 ${net.name} 相连，存在跨电压域风险；但无法确定驱动方向，不能判定是否越限。`,
            missing: ['驱动方向（需手册确认引脚功能）'],
          });
          continue;
        }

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
