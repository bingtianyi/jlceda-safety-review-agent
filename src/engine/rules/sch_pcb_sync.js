'use strict';

// 规则 4：原理图 ↔ PCB 一致性对账（sch_pcb_mismatch）
//
// 判定对象：同一块板的原理图网表与 PCB 实际连接是否一致。
//
// 【为什么这条规则价值高】
// 原理图改完忘记同步 PCB，是投板前最常见也最贵的一类错误 ——
// ERC 查不出（两侧各自都"合法"），DRC 也查不出（DRC 只看 PCB 自身），
// 只有把两侧放在一起比对才能发现。板子打回来才发现时，改的是整版。
//
// 【本规则只判「连接关系是否一致」，不判「设计是否合理」】
// 布局、线宽、间距属于其它规则；这里只回答一个问题：
// 原理图上说的连接，和 PCB 上实际连的，是不是同一回事。
//
// 【防误报第一道闸：两侧必须确实是同一块板】
// 2026-12-24 实测踩过的坑：多板工程里若原理图导出取的是"工程第一个图页"，
// 会拿到**另一块板**的原理图（59 器件 vs PCB 81 器件），直接对账会产出
// 上百条假差异。因此本规则先校验两侧的工程与图页归属，对不上就只报一条
// 「无法对账」，绝不继续往下比。
//
// 【防误报第二道闸：匿名网络不按名字比】
// 未命名网络在两侧的编号（`$1Nxxxx`）不稳定，两次导出就可能不同。
// 因此网络一致性**按引脚连接关系比对**：只有当两侧都是实名网络且名字不同，
// 才判为不一致；涉及匿名网络时降级为依据不足。
//
// 【证据等级】
// 全部来自工程文件本身（原理图网表 + PCB 图元），等级 verified，
// 评审打开工程即可核验，不需要查手册。

const { makeEvidence, toReportEvidence } = require('../evidence');
const { buildPcbIndex } = require('../pcb');

const ANON_NET = /^\$+\d*N\d+$/i;

function isAnon(net) {
  return !net || ANON_NET.test(String(net));
}

function evidencePair(source, parameter, value, note) {
  return [
    makeEvidence({ level: 'verified', kind: 'topology', source, parameter, value, unit: null, note }),
  ];
}

// 两侧是否确实是同一块板。
//
// 抽成共用函数的原因：所有跨「原理图 + PCB」的规则都必须先过这道闸。
// 2026-12-24 实测踩过的坑：多板工程里若原理图导出取的是"工程第一个图页"，
// 会拿到**另一块板**的原理图（59 器件 vs PCB 81 器件），直接比对会产出上百条假差异。
// 这道闸若在两条规则里各写一份，改一边忘一边就会漂移 —— 因此只留这一处。
//
// pcb.board.schematicPageUuids 为空时（板子未关联原理图），无法用图页校验，
// 退化为只比工程 UUID，由 degraded 标出，调用方必须在理由里写明这一降级。
function boardPairing(topology, pcb) {
  const schProj = (topology.project && topology.project.uuid) || null;
  const pcbProj = (pcb.project && pcb.project.uuid) || null;
  const schPages = (topology.project && topology.project.pageUuids) || [];
  const pcbPages = (pcb.board && pcb.board.schematicPageUuids) || [];

  const sameProject = !!schProj && !!pcbProj && schProj === pcbProj;
  const pageOverlap = pcbPages.length ? pcbPages.some((p) => schPages.includes(p)) : null;
  const sameBoard = sameProject && (pageOverlap === null ? true : pageOverlap);

  return {
    sameBoard,
    sameProject,
    pageOverlap,
    degraded: pageOverlap === null,
    schProj,
    pcbProj,
    schPages,
    pcbPages,
    reason: sameBoard
      ? null
      : sameProject
        ? '工程一致但图页无交集'
        : '工程 UUID 不同',
  };
}

function checkSchPcbSync(ctx) {
  const topology = ctx.topology;
  const pcb = ctx.pcb;

  const coverage = {
    applicable: false,
    sameBoard: null,
    schematicComponents: 0,
    pcbComponents: 0,
    pinsCompared: 0,
    padsWithoutPin: 0,
    pinsWithoutPad: 0,
    componentsOnlyInSchematic: 0,
    componentsOnlyInPcb: 0,
    netMismatch: 0,
    anonNetSkipped: 0,
  };
  const findings = [];
  const checks = [];

  // ---------- 0. 适用性：没有 PCB 数据就不适用 ----------
  if (!pcb) {
    coverage.skipReason = '案例目录下没有 pcb_topology.json，本规则不适用';
    return { findings, checks, coverage };
  }
  coverage.applicable = true;

  const idx = buildPcbIndex(pcb);
  const schComps = new Map((topology.components || []).map((c) => [c.designator, c]));
  const pcbComps = idx.compByDes;
  coverage.schematicComponents = schComps.size;
  coverage.pcbComponents = pcbComps.size;

  // ---------- 1. 两侧是否同一块板（硬前置） ----------
  const pairing = boardPairing(topology, pcb);
  const schProj = pairing.schProj;
  const pcbProj = pairing.pcbProj;
  const schPages = pairing.schPages;
  const pcbPages = pairing.pcbPages;
  const sameBoard = pairing.sameBoard;
  coverage.sameBoard = sameBoard;
  coverage.boardCheckDegraded = pairing.degraded;

  if (!sameBoard) {
    findings.push({
      category: 'sch_pcb_mismatch',
      severity: 'high',
      status: 'insufficient_evidence',
      components: [],
      nets: [],
      pins: [],
      evidence: toReportEvidence(
        evidencePair(
          'topology.json + pcb_topology.json',
          'project / page 归属',
          `原理图 ${schProj || '未知'}（图页 ${schPages.length} 个）；` +
            `PCB ${pcbProj || '未知'}（关联图页 ${pcbPages.length} 个）`,
          '两侧归属不一致时继续比对只会产出假差异'
        )
      ),
      rationale:
        '原理图拓扑与 PCB 拓扑**不是同一块板**，无法对账：' +
        pairing.reason +
        `（原理图 ${schComps.size} 器件 / PCB ${pcbComps.size} 器件）。` +
        '常见原因是多板工程里原理图导出取了另一个板子的图页；' +
        '请用 scripts/extract_topology.js 的 boardUuid 参数重新导出对应板子。',
      missing: ['两侧必须来自同一块板的原理图与 PCB'],
    });
    return { findings, checks, coverage };
  }

  // ---------- 2. 器件集合 ----------
  const onlySch = [...schComps.keys()].filter((d) => !pcbComps.has(d));
  const onlyPcb = [...pcbComps.keys()].filter((d) => !schComps.has(d));
  coverage.componentsOnlyInSchematic = onlySch.length;
  coverage.componentsOnlyInPcb = onlyPcb.length;

  if (onlySch.length) {
    findings.push({
      category: 'sch_pcb_mismatch',
      severity: 'high',
      status: 'confirmed',
      components: onlySch,
      nets: [],
      pins: [],
      evidence: toReportEvidence(
        evidencePair(
          'topology.json vs pcb_topology.json',
          '器件位号集合',
          `仅原理图存在：${onlySch.join('、')}`,
          '原理图网表有该位号，PCB 器件列表里没有'
        )
      ),
      rationale:
        `原理图上有 ${onlySch.length} 个器件在 PCB 上找不到对应位号（${onlySch.join('、')}）。` +
        '可能是原理图新增后未同步到 PCB，或 PCB 上漏放。' +
        '两侧数据都来自工程文件本身，可直接核验。',
      missing: [],
    });
  }

  // 只在 PCB 存在的器件：有网络连接才值得报（安装孔、固定脚没有网络）
  const onlyPcbWired = onlyPcb.filter((d) => (idx.padsByDes.get(d) || []).some((p) => p.net));
  const onlyPcbFloating = onlyPcb.filter((d) => !onlyPcbWired.includes(d));

  if (onlyPcbWired.length) {
    findings.push({
      category: 'sch_pcb_mismatch',
      severity: 'high',
      status: 'confirmed',
      components: onlyPcbWired,
      nets: [],
      pins: [],
      evidence: toReportEvidence(
        evidencePair(
          'topology.json vs pcb_topology.json',
          '器件位号集合',
          `仅 PCB 存在且带网络：${onlyPcbWired.join('、')}`,
          'PCB 上有该器件且焊盘带网络，原理图网表里没有'
        )
      ),
      rationale:
        `PCB 上有 ${onlyPcbWired.length} 个器件在原理图网表里找不到对应位号，` +
        `且它们的焊盘**带有网络连接**（${onlyPcbWired.join('、')}）。` +
        '带网络说明它们参与了实际电路，而原理图上看不到这段连接。',
      missing: [],
    });
  }

  for (const d of onlyPcbFloating) {
    checks.push({
      net: null,
      component: d,
      reason: `仅 PCB 存在且焊盘无网络，判为安装孔 / 固定件一类，不作为不一致`,
    });
  }

  // ---------- 3. 引脚 ↔ 焊盘：连接关系逐个比对 ----------
  const pinKey = (d, n) => `${d}.${n}`;
  const schPins = new Map();
  for (const p of topology.pins || []) schPins.set(pinKey(p.designator, p.pinNumber), p);

  const netMismatch = [];
  const anonSkipped = [];
  const padsWithoutPin = [];
  const matchedPads = new Set();

  for (const [des, comp] of pcbComps) {
    if (!schComps.has(des)) continue; // 只在 PCB 的器件已在上面处理
    for (const pad of comp.pads || []) {
      const k = pinKey(des, pad.padNumber);
      const pin = schPins.get(k);
      if (!pin) {
        padsWithoutPin.push({ key: k, net: pad.net || null });
        continue;
      }
      matchedPads.add(k);
      coverage.pinsCompared += 1;
      const sn = pin.net || null;
      const pn = pad.net || null;
      if (sn === pn) continue;
      if (isAnon(sn) || isAnon(pn)) {
        anonSkipped.push({ key: k, sch: sn, pcb: pn });
        continue;
      }
      netMismatch.push({ key: k, sch: sn, pcb: pn });
    }
  }
  coverage.padsWithoutPin = padsWithoutPin.length;
  coverage.netMismatch = netMismatch.length;
  coverage.anonNetSkipped = anonSkipped.length;

  if (netMismatch.length) {
    findings.push({
      category: 'sch_pcb_mismatch',
      severity: 'high',
      status: 'confirmed',
      components: [...new Set(netMismatch.map((m) => m.key.split('.')[0]))],
      nets: [...new Set(netMismatch.flatMap((m) => [m.sch, m.pcb]).filter(Boolean))],
      pins: netMismatch.map((m) => m.key),
      evidence: toReportEvidence(
        evidencePair(
          'topology.json vs pcb_topology.json',
          '引脚连接关系',
          netMismatch.map((m) => `${m.key}: 原理图 ${m.sch} / PCB ${m.pcb}`).join('；'),
          '同一引脚在两侧连到不同的实名网络'
        )
      ),
      rationale:
        `有 ${netMismatch.length} 个引脚在原理图与 PCB 上连到了**不同的实名网络**` +
        `（${netMismatch.slice(0, 6).map((m) => `${m.key}: ${m.sch} → ${m.pcb}`).join('；')}` +
        `${netMismatch.length > 6 ? ' …' : ''}）。` +
        '这是典型「原理图改了、PCB 没同步」或反之。' +
        '两侧都是实名网络，不存在匿名编号漂移的问题，可直接核验。',
      missing: [],
    });
  }

  // 焊盘在原理图上找不到引脚：带网络的要报（原理图上看不见的连接）
  const wiredOrphanPads = padsWithoutPin.filter((p) => p.net);
  const floatingOrphanPads = padsWithoutPin.filter((p) => !p.net);

  if (wiredOrphanPads.length) {
    findings.push({
      category: 'sch_pcb_mismatch',
      severity: 'medium',
      status: 'confirmed',
      components: [...new Set(wiredOrphanPads.map((p) => p.key.split('.')[0]))],
      nets: [...new Set(wiredOrphanPads.map((p) => p.net))],
      pins: wiredOrphanPads.map((p) => p.key),
      evidence: toReportEvidence(
        evidencePair(
          'pcb_topology.json vs topology.json',
          '焊盘 ↔ 引脚映射',
          wiredOrphanPads.map((p) => `${p.key} → ${p.net}`).join('；'),
          'PCB 焊盘在原理图网表里没有同号引脚，但该焊盘带网络'
        )
      ),
      rationale:
        `有 ${wiredOrphanPads.length} 个 PCB 焊盘在原理图上找不到同号引脚，却**带有网络连接**` +
        `（${wiredOrphanPads.slice(0, 6).map((p) => `${p.key} → ${p.net}`).join('；')}` +
        `${wiredOrphanPads.length > 6 ? ' …' : ''}）。` +
        '常见于模块封装的额外引脚（测试点、固定脚）。若这些脚带网络，' +
        '说明存在原理图上不可见的实际连接，需要确认是封装定义如此还是原理图符号缺脚。',
      missing: [],
    });
  }

  for (const p of floatingOrphanPads) {
    checks.push({
      net: null,
      component: p.key.split('.')[0],
      reason: `焊盘 ${p.key} 在原理图上无同号引脚且不带网络，判为封装固定脚 / 测试点，不作为不一致`,
    });
  }

  // 原理图有引脚、PCB 无对应焊盘
  const pinsWithoutPad = [...schPins.keys()].filter(
    (k) => !matchedPads.has(k) && pcbComps.has(k.split('.')[0])
  );
  coverage.pinsWithoutPad = pinsWithoutPad.length;

  if (pinsWithoutPad.length) {
    findings.push({
      category: 'sch_pcb_mismatch',
      severity: 'high',
      status: 'confirmed',
      components: [...new Set(pinsWithoutPad.map((k) => k.split('.')[0]))],
      nets: [],
      pins: pinsWithoutPad,
      evidence: toReportEvidence(
        evidencePair(
          'topology.json vs pcb_topology.json',
          '引脚 ↔ 焊盘映射',
          `原理图有、PCB 无：${pinsWithoutPad.join('、')}`,
          '原理图引脚在 PCB 封装上找不到同号焊盘'
        )
      ),
      rationale:
        `有 ${pinsWithoutPad.length} 个原理图引脚在 PCB 上找不到同号焊盘` +
        `（${pinsWithoutPad.slice(0, 8).join('、')}${pinsWithoutPad.length > 8 ? ' …' : ''}）。` +
        '可能是封装选错、封装与符号引脚编号不一致，或该器件在 PCB 上被删掉了部分引脚。',
      missing: [],
    });
  }

  // 匿名网络涉及的不一致：不能凭编号判定，降级为依据不足
  if (anonSkipped.length) {
    findings.push({
      category: 'sch_pcb_mismatch',
      severity: 'low',
      status: 'insufficient_evidence',
      components: [...new Set(anonSkipped.map((m) => m.key.split('.')[0]))],
      nets: [],
      pins: anonSkipped.map((m) => m.key),
      evidence: toReportEvidence(
        evidencePair(
          'topology.json vs pcb_topology.json',
          '引脚连接关系（含匿名网络）',
          anonSkipped.slice(0, 8).map((m) => `${m.key}: 原理图 ${m.sch} / PCB ${m.pcb}`).join('；'),
          '至少一侧是未命名网络，编号不稳定'
        )
      ),
      rationale:
        `有 ${anonSkipped.length} 个引脚两侧网络名不同，但至少一侧是未命名网络。` +
        '未命名网络的编号在两次导出之间可能变化，**不能凭名字判定不一致**，' +
        '因此不输出确认结论。若要核实，需在 EDA 里按连接关系逐个比对。',
      missing: ['匿名网络的实际连接关系需在 EDA 中核验'],
    });
  }

  return { findings, checks, coverage };
}

module.exports = { checkSchPcbSync, isAnon, boardPairing };
