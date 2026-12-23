'use strict';

// 增量审查：算出「改了一处」的影响面，只报告受影响部分。
//
// 【为什么需要】
// 硬件工程师改原理图是常态：换一颗器件、加一个上拉、挪一条网络。
// 每次改动都全量重审一遍，报告里 95% 是没变的旧结论，真正要看的那一条被淹没。
// 增量审查的价值就是「改一处、只看一处」。
//
// 【但增量最大的风险是漏报】
// 影响面算错一点，就会把本该报的东西当成"没受影响"而丢掉 ——
// 而安全审查里的漏报比冗余严重得多。
// 因此本模块不做「只重算受影响部分」这种省事但危险的事：
//
//   1. 规则仍在**完整拓扑**上跑一遍（结论正确性不依赖影响面判定）；
//   2. 影响面只用于**分区**：哪些结论属于受影响范围、哪些属于继承；
//   3. 继承部分必须与基线**逐条比对签名**，不一致就升级为 escalated 重新报出来。
//
// 换句话说：影响面判错不会导致漏报，只会退化成"多报几条"。
// 这个方向的选择是刻意的 —— 宁可多报，不可漏报。

const fs = require('fs');
const path = require('path');

function pinKey(p) {
  return `${p.designator}.${p.pinNumber}`;
}

// 网络签名：引脚集合 + 引脚名。顺序无关。
// 引脚名必须计入 —— 同一个引脚号改名（例如 IN → IN1+）会改变 pinFunction 的判定结果，
// 属于受影响变化。
function netSignature(net) {
  return (net.pins || [])
    .map((p) => `${pinKey(p)}:${String(p.pinName || '').trim()}`)
    .sort()
    .join('|');
}

function indexBy(list, key) {
  const m = new Map();
  for (const item of list || []) m.set(item[key], item);
  return m;
}

function netsOfComponent(topo, designator) {
  const out = new Set();
  for (const p of topo.pins || []) {
    if (p.designator === designator && p.net) out.add(p.net);
  }
  return out;
}

// 器件指纹：只取会影响判定的字段。
// 位号相同但型号/属性变了，等价于换了一颗器件。
function componentFingerprint(c) {
  return JSON.stringify({
    deviceName: c.deviceName || null,
    manufacturerPart: c.manufacturerPart || null,
    props: c.props || {},
  });
}

function readDatasheetComponents(dir) {
  const p = path.join(dir, 'datasheets.json');
  if (!fs.existsSync(p)) return {};
  const data = JSON.parse(fs.readFileSync(p, 'utf8'));
  return data.components || {};
}

// ---------- 拓扑差异 ----------
// opts.baseRails / opts.nextRails：两侧推断出的电源轨（review.js 传入）。
// opts.baseDatasheets / opts.nextDatasheets：两侧手册参数，用于识别"手册变了"。
function diffTopology(base, next, opts) {
  const o = opts || {};
  const baseNets = indexBy(base.nets, 'name');
  const nextNets = indexBy(next.nets, 'name');
  const baseComps = indexBy(base.components, 'designator');
  const nextComps = indexBy(next.components, 'designator');

  const addedNets = [];
  const removedNets = [];
  const changedNets = [];

  for (const [name, n] of nextNets) {
    const b = baseNets.get(name);
    if (!b) {
      addedNets.push(name);
      continue;
    }
    if (netSignature(b) !== netSignature(n)) {
      const bs = new Set((b.pins || []).map(pinKey));
      const ns = new Set((n.pins || []).map(pinKey));
      changedNets.push({
        name,
        addedPins: [...ns].filter((k) => !bs.has(k)).sort(),
        removedPins: [...bs].filter((k) => !ns.has(k)).sort(),
      });
    }
  }
  for (const name of baseNets.keys()) if (!nextNets.has(name)) removedNets.push(name);

  const addedComponents = [];
  const removedComponents = [];
  const changedComponents = [];
  for (const [d, c] of nextComps) {
    const b = baseComps.get(d);
    if (!b) {
      addedComponents.push(d);
      continue;
    }
    if (componentFingerprint(b) !== componentFingerprint(c)) changedComponents.push(d);
  }
  for (const d of baseComps.keys()) if (!nextComps.has(d)) removedComponents.push(d);

  // 手册参数变化：同一器件位号没变，但抽取结果变了（例如重新抽了一版手册）。
  // 这会直接改变判定结论，必须算进影响面。
  const datasheetChanged = [];
  if (o.baseDatasheets || o.nextDatasheets) {
    const bd = o.baseDatasheets || {};
    const nd = o.nextDatasheets || {};
    for (const d of new Set([...Object.keys(bd), ...Object.keys(nd)])) {
      if (JSON.stringify(bd[d] || null) !== JSON.stringify(nd[d] || null)) datasheetChanged.push(d);
    }
  }

  const affectedNets = new Set([
    ...addedNets,
    ...removedNets,
    ...changedNets.map((c) => c.name),
  ]);
  const affectedComponents = new Set([
    ...addedComponents,
    ...removedComponents,
    ...changedComponents,
    ...datasheetChanged,
  ]);

  // 器件变化波及它参与的所有网络
  for (const d of affectedComponents) {
    for (const n of netsOfComponent(next, d)) affectedNets.add(n);
    for (const n of netsOfComponent(base, d)) affectedNets.add(n);
  }

  // 电源轨电压变化是**间接影响**里最容易漏的一种：
  // 轨电压一变，所有由该轨供电的器件所在网络，跨域判定结论都可能翻转，
  // 而这些网络本身一个引脚都没动。因此必须按轨反查器件、再反查网络。
  const railChanges = [];
  const baseRails = indexBy(o.baseRails, 'net');
  const nextRails = indexBy(o.nextRails, 'net');
  for (const name of new Set([...baseRails.keys(), ...nextRails.keys()])) {
    const b = baseRails.get(name);
    const n = nextRails.get(name);
    const bv = b ? b.nominalVoltage : undefined;
    const nv = n ? n.nominalVoltage : undefined;
    const bk = b ? b.kind : undefined;
    const nk = n ? n.kind : undefined;
    if (bv !== nv || bk !== nk) {
      railChanges.push({
        net: name,
        baseVoltage: bv === undefined ? null : bv,
        nextVoltage: nv === undefined ? null : nv,
        baseKind: bk === undefined ? null : bk,
        nextKind: nk === undefined ? null : nk,
      });
      const devs = new Set();
      for (const r of [b, n]) {
        if (!r) continue;
        for (const p of r.pins || []) devs.add(p.designator);
      }
      for (const d of devs) {
        affectedComponents.add(d);
        for (const nn of netsOfComponent(next, d)) affectedNets.add(nn);
        for (const nn of netsOfComponent(base, d)) affectedNets.add(nn);
      }
    }
  }

  return {
    addedNets: addedNets.sort(),
    removedNets: removedNets.sort(),
    changedNets: changedNets.sort((a, b) => a.name.localeCompare(b.name)),
    addedComponents: addedComponents.sort(),
    removedComponents: removedComponents.sort(),
    changedComponents: changedComponents.sort(),
    datasheetChanged: datasheetChanged.sort(),
    railChanges: railChanges.sort((a, b) => a.net.localeCompare(b.net)),
    affectedNets: [...affectedNets].sort(),
    affectedComponents: [...affectedComponents].sort(),
  };
}

// ---------- 分区 ----------
// 一条结论/检查项是否落在受影响范围内。
// 结论的定位信息有三种写法（findings 用 components/nets/pins，checks 用 net/devices），
// 全部覆盖，避免因为字段写法不同而误判成"未受影响"。
function touches(item, diff) {
  const nets = new Set(diff.affectedNets || []);
  const comps = new Set(diff.affectedComponents || []);

  const itemNets = [...(item.nets || []), ...(item.net ? [item.net] : [])];
  if (itemNets.some((n) => nets.has(n))) return true;

  const itemComps = [...(item.components || []), ...(item.devices || [])];
  if (itemComps.some((c) => comps.has(c))) return true;

  for (const p of item.pins || []) {
    const d = String(p).split('.')[0];
    if (comps.has(d)) return true;
  }
  return false;
}

// 结论签名：用于基线一致性比对。
// 刻意把 rationale 也算进去 —— 未受影响网络的结论连措辞都不该变；
// 一旦变了，说明影响面判定漏了东西，宁可升级重报。
function findingSignature(f) {
  return [
    f.category || '',
    f.status || '',
    (f.components || []).slice().sort().join(','),
    (f.pins || []).slice().sort().join(','),
    (f.nets || []).slice().sort().join(','),
    String(f.rationale || ''),
  ].join('\u00a7');
}

function checkSignature(c) {
  return [
    c.rule || '',
    c.net || '',
    c.result || '',
    (c.devices || []).slice().sort().join(','),
    String(c.reason || ''),
  ].join('\u00a7');
}

// 把 next 的结论按影响面分区，并做基线一致性校验。
// 返回 { affected, escalated, unaffected, affectedChecks, unaffectedChecks, warnings }
function partition(baseResult, nextResult, diff) {
  const affected = [];
  const unaffected = [];
  for (const f of nextResult.findings || []) {
    (touches(f, diff) ? affected : unaffected).push(f);
  }

  const affectedChecks = [];
  const unaffectedChecks = [];
  for (const c of nextResult.checks || []) {
    (touches(c, diff) ? affectedChecks : unaffectedChecks).push(c);
  }

  const warnings = [];
  const escalated = [];

  // 基线一致性：未受影响范围内，结论必须与基线逐条一致。
  const baseUnaffected = (baseResult.findings || []).filter((f) => !touches(f, diff));
  const baseSig = new Map(baseUnaffected.map((f) => [findingSignature(f), f]));
  const nextSig = new Map(unaffected.map((f) => [findingSignature(f), f]));

  for (const [sig, f] of nextSig) {
    if (baseSig.has(sig)) continue;
    escalated.push({
      ...f,
      scope: 'escalated',
      escalatedReason:
        '该结论落在未受影响范围内，却与基线不一致 —— 影响面判定可能遗漏，已升级为重新报告',
    });
    warnings.push(
      `未受影响范围内出现基线没有的结论：${f.category} ${(f.components || []).join('/')} ` +
        `${(f.nets || []).join('/')}（已升级为 escalated）`
    );
  }

  for (const [sig, f] of baseSig) {
    if (nextSig.has(sig)) continue;
    warnings.push(
      `基线结论在未受影响范围内消失：${f.category} ${(f.components || []).join('/')} ` +
        `${(f.nets || []).join('/')} —— 需人工确认是修复还是漏报`
    );
  }

  // 检查项（cleared）同样比对，但只告警不升级：
  // cleared 是"已排除"，多一条少一条不构成漏报。
  const baseCheckSig = new Set(
    (baseResult.checks || []).filter((c) => !touches(c, diff)).map(checkSignature)
  );
  const nextCheckSig = new Set(unaffectedChecks.map(checkSignature));
  for (const s of nextCheckSig) {
    if (!baseCheckSig.has(s)) warnings.push(`未受影响范围内新增检查项：${s.split('\u00a7')[1]}`);
  }
  for (const s of baseCheckSig) {
    if (!nextCheckSig.has(s)) warnings.push(`未受影响范围内消失检查项：${s.split('\u00a7')[1]}`);
  }

  return { affected, escalated, unaffected, affectedChecks, unaffectedChecks, warnings };
}

module.exports = {
  diffTopology,
  partition,
  touches,
  findingSignature,
  checkSignature,
  netSignature,
  componentFingerprint,
  readDatasheetComponents,
};
