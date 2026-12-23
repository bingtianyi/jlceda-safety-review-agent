'use strict';

// 规则 2：去耦不足（decoupling_insufficient）
//
// 判定对象：某条电源轨上有 IC 的电源引脚，但该轨上没有任何对地电容。
//
// 【本规则只判「完全缺失」，不判「够不够」】
// "去耦不足"按字面包含两种情形：容量不足、摆得不够近。
// 这两者都需要原理图里没有的信息 —— 前者要器件手册给出的推荐去耦容量与频段，
// 后者要 PCB 布局给出的电容到引脚距离。本项目只拿到拓扑，拿不到这两样。
// 因此本规则只覆盖拓扑上可判定的最强情形：**一颗对地电容都没有**。
// 这不需要知道需求是多少 —— 缺了就是缺了。
// 容量是否足够、摆得够不够近，本规则一律不判，也不猜。
//
// 【适用性：先判是否适用，再判是否违规】
// 只在该轨上存在 IC 的电源引脚时才适用。轨上只有连接器或无源器件时
// （例如从外部电源进来的输入轨），"没有去耦电容"不构成隐患 —— 规则不适用，
// 不产出任何条目。这条区分与 cross_domain 一致：不适用 ≠ 依据不足，
// 否则单电源板会被大量无意义条目淹没。
//
// 【什么算「有效去耦」】
//   有效   电容一端在该轨，另一端在地网络。
//   无效   另一端悬空 / 两端都接在同一条轨上 / 另一端接在另一条电源轨上
//          （跨轨电容不是去耦）。
//   等效   0Ω 电阻在电气上等同导线。本轨经 0Ω 跳线连到另一条已有对地电容的
//          网络时，视同本轨有去耦。
//   不等效 磁珠 / 电感 / 非零电阻**不**视同 —— 它们的作用正是隔离两侧，
//          下游的电容服务不了上游的引脚。把它算进来会把真实的去耦缺失漏掉。
//
// 【证据等级】
// 全部来自工程拓扑（网络连接关系、器件位号与器件库属性），等级 verified，
// 评审打开原理图即可核验。本规则不读手册，因此不需要 extracted 级证据。

const { makeEvidence, toReportEvidence, weakestLevel, canSupportConfirmed } = require('../evidence');
const { classify } = require('../classify');
const { pinFunction } = require('./cross_domain');

// ---------- 索引 ----------
function buildIndex(topology) {
  const compByDes = new Map();
  for (const c of topology.components || []) compByDes.set(c.designator, c);

  const pinsByDes = new Map();
  const pinsByNet = new Map();
  for (const p of topology.pins || []) {
    if (!pinsByDes.has(p.designator)) pinsByDes.set(p.designator, []);
    pinsByDes.get(p.designator).push(p);
    if (p.net) {
      if (!pinsByNet.has(p.net)) pinsByNet.set(p.net, []);
      pinsByNet.get(p.net).push(p);
    }
  }
  return { compByDes, pinsByDes, pinsByNet };
}

function klassOf(idx, designator) {
  const c = idx.compByDes.get(designator);
  return classify(designator, c ? c.props : {});
}

function netsOf(idx, designator) {
  return (idx.pinsByDes.get(designator) || []).map((p) => p.net || null);
}

// ---------- 0Ω 跳线识别 ----------
// 只认器件库属性里明确写出的 0 阻值，不从型号字符串猜 ——
// 型号里的 "0" 可能是封装代号、系列号、批次号，猜错会把一条真实的
// 去耦缺失判成"已有去耦"，那是漏报。
function isZeroOhm(comp) {
  const p = (comp && comp.props) || {};
  const texts = [p.Value, p.Resistance, p['LCSC Part Name'], p.Description]
    .filter(Boolean)
    .map(String);
  for (const t of texts) {
    if (/^\s*0+(\.0+)?\s*(Ω|ohm|欧姆?|R)?\s*$/i.test(t)) return true; // "0" / "0Ω" / "0 ohm" / "0R"
    if (/(^|[^\d.])0\s*(Ω|ohm|欧姆)/i.test(t)) return true; // "阻值:0Ω"
    if (/(^|[^\d.])0R\d*\b/i.test(t)) return true; // "0R" / "0R0"
  }
  return false;
}

// ---------- 主规则 ----------
// ctx: { topology, rails, pinRailIndex, knowledge }
function checkDecoupling(ctx) {
  const { topology, rails, knowledge } = ctx;
  const idx = buildIndex(topology);

  const groundNets = new Set(rails.filter((r) => r.kind === 'ground').map((r) => r.net));
  const railList = rails.filter((r) => r.kind === 'rail');

  // 覆盖率统计：让"零输出"可自证 —— 评审能区分"规则没跑"和"跑了但确实无问题"。
  const coverage = {
    railsTotal: railList.length,
    railsSkippedNoIcPowerPin: 0,
    railsCleared: 0,
    railsWithoutDecoupling: 0,
    railsInsufficient: 0,
    capsOnRailsExamined: 0,
    jumpersFollowed: 0,
  };

  const findings = [];
  const checks = [];

  // ---------- 直接对地电容：net -> [电容位号] ----------
  // 一次扫完所有电容，供"跳线等效"复用，避免重复遍历。
  const directCaps = new Map();
  for (const c of topology.components || []) {
    if (klassOf(idx, c.designator) !== 'capacitor') continue;
    const nets = netsOf(idx, c.designator);
    const onGround = nets.filter((n) => n && groundNets.has(n));
    const others = nets.filter((n) => n && !groundNets.has(n));
    // 必须真的跨在"某条非地网络"与"地"之间才算去耦。
    // 两端都在地上 = 短路电容；两端都在同一条轨上 = 无效；一端悬空 = 无效。
    if (!onGround.length || !others.length) continue;
    for (const n of others) {
      if (!directCaps.has(n)) directCaps.set(n, []);
      directCaps.get(n).push(c.designator);
    }
  }

  for (const rail of railList) {
    const netName = rail.net;

    // ---------- 适用性：该轨上有没有 IC 的电源引脚 ----------
    const icPowerPins = [];
    for (const p of idx.pinsByNet.get(netName) || []) {
      if (klassOf(idx, p.designator) !== 'ic') continue;
      const fn = pinFunction(p, knowledge);
      if (fn.role !== 'power') continue;
      icPowerPins.push({ pin: p, fn });
    }
    if (!icPowerPins.length) {
      coverage.railsSkippedNoIcPowerPin++;
      continue;
    }

    const devices = [...new Set(icPowerPins.map((x) => x.pin.designator))].sort();

    // ---------- 有效去耦：直接 + 0Ω 跳线等效 ----------
    const effective = new Set(directCaps.get(netName) || []);
    const viaJumper = [];
    for (const c of topology.components || []) {
      if (klassOf(idx, c.designator) !== 'resistor') continue;
      if (!isZeroOhm(c)) continue;
      const nets = netsOf(idx, c.designator).filter(Boolean);
      if (!nets.includes(netName)) continue;
      for (const n of nets) {
        if (n === netName) continue;
        const far = directCaps.get(n) || [];
        if (!far.length) continue;
        coverage.jumpersFollowed++;
        viaJumper.push({ resistor: c.designator, net: n });
        for (const d of far) effective.add(d);
      }
    }

    if (effective.size) {
      coverage.railsCleared++;
      checks.push({
        rule: 'decoupling_insufficient',
        net: netName,
        result: 'cleared',
        reason:
          `该轨已有对地电容 ${[...effective].sort().join('/')}` +
          (viaJumper.length
            ? `（其中经 0Ω 跳线 ${viaJumper.map((j) => j.resistor).join('/')} 与网络 ${[
                ...new Set(viaJumper.map((j) => j.net)),
              ].join('/')} 等效同网络）`
            : ''),
        devices,
      });
      continue;
    }

    // ---------- 该轨上的全部电容（含无效的），用于把原因说清楚 ----------
    const capsOnRail = [];
    for (const c of topology.components || []) {
      if (klassOf(idx, c.designator) !== 'capacitor') continue;
      const nets = netsOf(idx, c.designator);
      if (!nets.includes(netName)) continue;
      capsOnRail.push({ designator: c.designator, nets });
      coverage.capsOnRailsExamined++;
    }

    // ---------- 降级阀：无法识别类别的器件可能正是去耦电容 ----------
    // 位号前缀不在分类表里（classify 返回 unknown）且跨接在该轨与地之间的器件，
    // 有可能就是一颗去耦电容 —— 只是位号不按 C 开头。此时报 confirmed 会是误报，
    // 因此降级为依据不足并点名器件，让评审自己去核。
    const unknownBridges = [];
    for (const c of topology.components || []) {
      if (klassOf(idx, c.designator) !== 'unknown') continue;
      const nets = netsOf(idx, c.designator).filter(Boolean);
      if (nets.includes(netName) && nets.some((n) => groundNets.has(n))) {
        unknownBridges.push(c.designator);
      }
    }

    const chain = [];
    chain.push(
      makeEvidence({
        level: 'verified',
        kind: 'topology',
        source: `网络 ${netName} 上的电容连接`,
        parameter: '该电源轨上的对地去耦电容数量',
        value: 0,
        unit: '颗',
        note:
          '统计口径：电容一端在该轨、另一端在地网络；0Ω 跳线等效同网络；' +
          '磁珠/电感/非零电阻隔离的两侧不互相计入',
      })
    );
    for (const cap of capsOnRail) {
      chain.push(
        makeEvidence({
          level: 'verified',
          kind: 'topology',
          source: `${cap.designator} 两端网络`,
          parameter: '电容两端连接',
          value: cap.nets.map((n) => n || '(悬空)').join(' / '),
          unit: null,
          note: '该电容未接到地网络，不构成本轨的去耦',
        })
      );
    }
    for (const x of icPowerPins) {
      chain.push(
        makeEvidence({
          level: x.fn.level,
          kind: 'pin-function',
          source: `${x.pin.designator}.${x.pin.pinNumber} ${x.fn.source}`,
          parameter: '引脚功能',
          value: 'power',
          unit: null,
          note: null,
        })
      );
    }

    const pins = icPowerPins.map((x) => `${x.pin.designator}.${x.pin.pinNumber}`).sort();

    if (unknownBridges.length) {
      coverage.railsInsufficient++;
      findings.push({
        category: 'decoupling_insufficient',
        severity: 'medium',
        status: 'insufficient_evidence',
        components: devices,
        nets: [netName],
        pins,
        evidence: toReportEvidence(chain),
        rationale:
          `电源轨 ${netName} 上有 ${icPowerPins.length} 个 IC 电源引脚（${pins.join('、')}），` +
          `且未找到可识别的对地电容；但器件 ${unknownBridges.join('、')} 跨接在该轨与地网络之间，` +
          '其类别无法从位号与器件库属性识别，可能正是去耦电容，因此不能判定为去耦缺失。',
        missing: [`${unknownBridges.join('、')} 的器件类别（需确认是否为电容）`],
      });
      continue;
    }

    const strength = weakestLevel(chain);
    if (!canSupportConfirmed(strength)) {
      coverage.railsInsufficient++;
      findings.push({
        category: 'decoupling_insufficient',
        severity: 'medium',
        status: 'insufficient_evidence',
        components: devices,
        nets: [netName],
        pins,
        evidence: toReportEvidence(chain),
        rationale:
          `电源轨 ${netName} 上未找到对地电容，但关键证据等级为 ${strength}（不足 extracted），` +
          '按本项目规则不得输出 confirmed 结论。',
        missing: ['关键参数需可核验级证据'],
      });
      continue;
    }

    coverage.railsWithoutDecoupling++;
    const capNote = capsOnRail.length
      ? `轨上虽有 ${capsOnRail.length} 颗电容，但都不构成对地去耦（` +
        capsOnRail
          .map((c) => `${c.designator}: ${c.nets.map((n) => n || '(悬空)').join(' / ')}`)
          .join('；') +
        '）'
      : '轨上没有任何电容';

    findings.push({
      category: 'decoupling_insufficient',
      severity: 'medium',
      status: 'confirmed',
      components: devices,
      nets: [netName],
      pins,
      evidence: toReportEvidence(chain),
      rationale:
        `电源轨 ${netName} 上有 ${icPowerPins.length} 个 IC 电源引脚（${pins.join('、')}），` +
        `但该轨上没有任何对地电容；${capNote}。` +
        '电源引脚缺少去耦电容时，器件的瞬态电流只能由走线电感提供，' +
        '典型后果是电源跌落、复位与误动作。' +
        '本规则只判定「完全缺失」，不判定容量与摆放距离是否足够。',
      missing: [],
    });
  }

  return { findings, checks, coverage };
}

module.exports = { checkDecoupling, isZeroOhm, buildIndex, klassOf, netsOf };
