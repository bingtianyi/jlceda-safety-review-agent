'use strict';

// 规则 5：去耦电容摆放距离（decoupling_placement_far）
//
// 判定对象：某颗 IC 的电源引脚，与该电源轨上最近的对地去耦电容之间，
//           在 PCB 上的直线距离是否超出常见工程经验范围。
//
// 【它与规则 2（去耦不足）分工】
//   规则 2 只判「一颗对地电容都没有」—— 那是拓扑上可判定的最强情形，结论是 confirmed。
//   本规则判「有电容，但摆得远」—— 这需要 PCB 坐标，规则 2 拿不到，因此单独成一条。
//   本规则不重复报「没有电容」的轨：轨上没有直接对地电容时直接跳过，
//   那种情形由规则 2 负责。
//
// 【为什么结论永远只能是 insufficient_evidence】
//   有效去耦半径是**工程经验值**（常见说法约 3–5 mm），不是任何器件手册里的参数。
//   它实际取决于回路电感、层叠结构、电容的 ESL/ESR 与电容数量，
//   本项目不做 SI/PI 仿真，拿不到这些量。
//   因此本规则只做一件事：把「实测距离 + 经验阈值 + 阈值的来源」如实摆出来，
//   让评审自己判断。**任何情况下都不输出 confirmed。**
//   证据链里阈值一条固定为 inferred，weakestLevel 必然低于 extracted，
//   canSupportConfirmed 因此恒为 false —— 结论等级是被证据模型结构性挡住的，
//   不是靠调用方自觉。
//
// 【距离怎么量，为什么这么量】
//   量的两端：IC 的电源引脚焊盘 ↔ 该轨上最近那颗电容**接该轨的那只焊盘**。
//   只量直线距离，不量走线长度：走线长度需要沿实际铜皮追踪，
//   本项目的 PCB 拓扑里 tracks 是分段图元，没有可靠的连通路径重建。
//   直线距离**系统性低估**实际回路长度 —— 方向是保守的（会少报，不会多报）。
//
// 【三道防误报闸】
//   1. 两侧必须是同一块板（boardPairing）。多板工程里原理图取错图页会产出海量假数据。
//   2. 焊盘按「引脚号 ↔ 焊盘号」定位，不按网络名定位。
//      匿名网络在两次导出间编号会漂移，按名字找焊盘会找错。
//   3. 定位到的焊盘若与原理图引脚的网络不一致（两侧对不上），该对直接跳过并计数 ——
//      那是 sch_pcb_mismatch 的活，不该由本规则拿一份对不上的数据去量距离。
//
// 【证据等级】
//   距离与网络连接来自工程文件本身（PCB 图元 + 原理图网表），等级 verified；
//   阈值一条固定 inferred。整体 weakestLevel = inferred。

const { makeEvidence, toReportEvidence, weakestLevel, canSupportConfirmed } = require('../evidence');
const { buildPcbIndex, dist, milToMm } = require('../pcb');
const { buildIndex, klassOf } = require('./decoupling');
const { pinFunction } = require('./cross_domain');
const { boardPairing } = require('./sch_pcb_sync');

// 经验阈值（mm）。
//
// NEAR_MM：常见工程经验里「贴着放」的上限。≤ 该值判为已排除。
// FAR_MM ：明显超出经验范围，只影响严重度（medium），不影响是否报出。
//
// 这两个数**不是**手册值，也**不是**本项目的判定依据 —— 它们只用来决定
// 「这条要不要摆到评审面前」。摆出来之后结论一律是依据不足。
const NEAR_MM = 5;
const FAR_MM = 10;

const THRESHOLD_SOURCE = '工程经验值（非器件手册参数）';

function padsByNumber(idx, designator, padNumber) {
  const pads = idx.padsByDes.get(designator) || [];
  const want = String(padNumber);
  return pads.filter((p) => String(p.padNumber) === want);
}

// 引脚 → PCB 焊盘。返回 { pad, reason }，pad 为 null 时 reason 说明为什么定位不到。
function locatePinPad(idx, pin) {
  const cands = padsByNumber(idx, pin.designator, pin.pinNumber);
  if (!cands.length) return { pad: null, reason: 'no-pad' };
  // 焊盘带网络时必须与原理图一致，否则说明两侧对不上，不能拿来量距离。
  const same = cands.find((p) => (p.net || null) === (pin.net || null));
  if (!same) return { pad: null, reason: 'net-mismatch' };
  return { pad: same, reason: null };
}

function checkDecouplingPlacement(ctx) {
  const { topology, rails, knowledge } = ctx;
  const pcb = ctx.pcb;

  const coverage = {
    applicable: false,
    sameBoard: null,
    railsTotal: 0,
    railsSkippedNoIcPowerPin: 0,
    railsSkippedNoDirectCap: 0,
    pinsExamined: 0,
    pinsWithoutPad: 0,
    pinPadNetMismatch: 0,
    capsWithoutPad: 0,
    pairsWithinNear: 0,
    pairsBeyondNear: 0,
    worstDistanceMm: null,
    thresholdNearMm: NEAR_MM,
    thresholdFarMm: FAR_MM,
  };
  const findings = [];
  const checks = [];

  // ---------- 0. 适用性 ----------
  if (!pcb) {
    coverage.skipReason = '案例目录下没有 pcb_topology.json，本规则不适用';
    return { findings, checks, coverage };
  }
  coverage.applicable = true;

  // ---------- 1. 两侧是否同一块板（硬前置） ----------
  const pairing = boardPairing(topology, pcb);
  coverage.sameBoard = pairing.sameBoard;
  coverage.boardCheckDegraded = pairing.degraded;
  if (!pairing.sameBoard) {
    coverage.skipReason = `两侧不是同一块板（${pairing.reason}），本规则不适用`;
    return { findings, checks, coverage };
  }

  const schIdx = buildIndex(topology);
  const pcbIdx = buildPcbIndex(pcb);

  const groundNets = new Set(rails.filter((r) => r.kind === 'ground').map((r) => r.net));
  const railList = rails.filter((r) => r.kind === 'rail');
  coverage.railsTotal = railList.length;

  // ---------- 2. 每条轨上的直接对地电容（口径与规则 2 一致） ----------
  // 只认「一端在该轨、另一端在地」的直接电容。
  // 0Ω 跳线等效过来的电容不算：跳线本身引入电感，跨跳线量距离没有意义。
  const directCaps = new Map(); // net -> [{ designator, railPin }]
  for (const c of topology.components || []) {
    if (klassOf(schIdx, c.designator) !== 'capacitor') continue;
    const pins = schIdx.pinsByDes.get(c.designator) || [];
    const onGround = pins.filter((p) => p.net && groundNets.has(p.net));
    const others = pins.filter((p) => p.net && !groundNets.has(p.net));
    if (!onGround.length || !others.length) continue;
    for (const p of others) {
      if (!directCaps.has(p.net)) directCaps.set(p.net, []);
      directCaps.get(p.net).push({ designator: c.designator, railPin: p });
    }
  }

  for (const rail of railList) {
    const netName = rail.net;

    // ---------- 3. 适用性：该轨上有没有 IC 电源引脚 ----------
    const icPowerPins = [];
    for (const p of schIdx.pinsByNet.get(netName) || []) {
      if (klassOf(schIdx, p.designator) !== 'ic') continue;
      const fn = pinFunction(p, knowledge);
      if (fn.role !== 'power') continue;
      icPowerPins.push(p);
    }
    if (!icPowerPins.length) {
      coverage.railsSkippedNoIcPowerPin++;
      continue;
    }

    // ---------- 4. 适用性：该轨上有没有直接对地电容 ----------
    // 没有就不归本规则管 —— 规则 2 会报「完全缺失」。
    const caps = directCaps.get(netName) || [];
    if (!caps.length) {
      coverage.railsSkippedNoDirectCap++;
      continue;
    }

    // ---------- 5. 把电容的轨侧焊盘定位到 PCB ----------
    const capPads = [];
    for (const cap of caps) {
      const loc = locatePinPad(pcbIdx, cap.railPin);
      if (!loc.pad) {
        if (loc.reason === 'net-mismatch') coverage.pinPadNetMismatch++;
        else coverage.capsWithoutPad++;
        continue;
      }
      capPads.push({ designator: cap.designator, pad: loc.pad });
    }
    if (!capPads.length) continue;

    // ---------- 6. 逐个电源引脚量最近距离 ----------
    // 按「器件 × 轨」聚合：同一颗 IC 在同一条轨上的多个电源引脚只报一条，
    // 取其中最远的那只引脚 —— 报最差情况，不刷屏；组内全部引脚仍逐个列出便于核验。
    const groups = new Map();

    for (const pin of icPowerPins) {
      coverage.pinsExamined++;
      const loc = locatePinPad(pcbIdx, pin);
      if (!loc.pad) {
        if (loc.reason === 'net-mismatch') coverage.pinPadNetMismatch++;
        else coverage.pinsWithoutPad++;
        continue;
      }

      let best = null;
      for (const cp of capPads) {
        const dMil = dist(loc.pad, cp.pad);
        if (dMil === null) continue;
        if (!best || dMil < best.mil) {
          best = { mil: dMil, cap: cp.designator, capPad: cp.pad };
        }
      }
      if (!best) continue;

      const mm = milToMm(best.mil);
      if (mm === null) continue;
      const rounded = Math.round(mm * 100) / 100;
      if (coverage.worstDistanceMm === null || rounded > coverage.worstDistanceMm) {
        coverage.worstDistanceMm = rounded;
      }

      const key = `${pin.designator} ${netName}`;
      const measured = {
        pinKey: `${pin.designator}.${pin.pinNumber}`,
        mm: rounded,
        cap: best.cap,
        capPad: best.capPad,
        sameLayer: loc.pad.layer === best.capPad.layer,
      };
      const prev = groups.get(key);
      if (!prev) {
        groups.set(key, {
          designator: pin.designator,
          net: netName,
          worst: measured,
          pins: [measured.pinKey],
        });
      } else {
        prev.pins.push(measured.pinKey);
        if (measured.mm > prev.worst.mm) prev.worst = measured;
      }
    }

    // ---------- 7. 出结论 ----------
    for (const g of [...groups.values()].sort((a, b) => a.designator.localeCompare(b.designator))) {
      const w = g.worst;
      const pins = [...new Set(g.pins)].sort();

      if (w.mm <= NEAR_MM) {
        coverage.pairsWithinNear++;
        checks.push({
          rule: 'decoupling_placement_far',
          net: netName,
          component: g.designator,
          result: 'cleared',
          reason:
            `${w.pinKey} 到最近的对地电容 ${w.cap} 直线距离 ${w.mm} mm，` +
            `未超出经验阈值 ${NEAR_MM} mm`,
          devices: [g.designator],
        });
        continue;
      }

      coverage.pairsBeyondNear++;

      const chain = [
        makeEvidence({
          level: 'verified',
          kind: 'pcb-geometry',
          source: `pcb_topology.json：${w.pinKey} 焊盘 ↔ ${w.cap}.${w.capPad.padNumber} 焊盘`,
          parameter: '电源引脚到最近对地去耦电容的直线距离',
          value: w.mm,
          unit: 'mm',
          note:
            '按焊盘中心点计算；只量直线距离，不量走线长度，因此系统性低估实际回路长度' +
            (w.sameLayer ? '' : '；两者不在同一面，实际回路还需经换层过孔，低估更明显'),
        }),
        makeEvidence({
          level: 'verified',
          kind: 'topology',
          source: `网络 ${netName} 上的对地电容`,
          parameter: '该轨上参与本次测量的电容',
          value: capPads
            .map((c) => c.designator)
            .sort()
            .join('、'),
          unit: null,
          note: '统计口径与规则 2 一致：电容一端在该轨、另一端在地；0Ω 跳线等效过来的电容不计入',
        }),
        makeEvidence({
          level: 'inferred',
          kind: 'empirical-threshold',
          source: THRESHOLD_SOURCE,
          parameter: '有效去耦半径经验上限',
          value: NEAR_MM,
          unit: 'mm',
          note:
            '常见工程经验约 3–5 mm；实际有效半径取决于回路电感、层叠结构与电容 ESL/ESR，' +
            '本项目不做 SI/PI 仿真，无法从手册或工程文件取得该参数',
        }),
      ];

      // 结构性保证：阈值是 inferred，整体必然低于 extracted，confirmed 在这里不可能成立。
      const strength = weakestLevel(chain);
      if (canSupportConfirmed(strength)) {
        throw new Error(
          '去耦摆放距离规则不得输出 confirmed：阈值证据等级被改成了可支撑 confirmed 的等级'
        );
      }

      findings.push({
        category: 'decoupling_insufficient',
        severity: w.mm > FAR_MM ? 'medium' : 'low',
        status: 'insufficient_evidence',
        components: [g.designator, w.cap],
        nets: [netName],
        pins,
        evidence: toReportEvidence(chain),
        rationale:
          `${w.pinKey} 到该轨最近的对地去耦电容 ${w.cap} 的直线距离为 ${w.mm} mm，` +
          `超出常见工程经验范围（${NEAR_MM} mm）` +
          (w.mm > FAR_MM ? `，且已超过 ${FAR_MM} mm` : '') +
          '。但有效去耦半径是经验值而非手册参数，实际是否失效取决于回路电感、层叠与电容 ESL/ESR，' +
          '本项目不做 SI/PI 仿真，因此只给出实测距离与阈值来源，不下结论。' +
          '注意：直线距离低估了实际回路长度（未计走线绕行' +
          (w.sameLayer ? '' : '与换层过孔') +
          '），真实回路只会更长。',
        missing: [
          '该距离是否构成去耦失效，需结合回路电感 / 层叠 / 电容 ESL-ESR 人工判断，或补充 SI/PI 仿真',
        ],
      });
    }
  }

  return { findings, checks, coverage };
}

module.exports = { checkDecouplingPlacement, NEAR_MM, FAR_MM, THRESHOLD_SOURCE };
