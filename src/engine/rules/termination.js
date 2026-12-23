'use strict';

// 规则 3：差分/高速总线缺端接（missing_termination）
//
// 判定对象：一条差分对的两条网络上，不存在任何端接电阻。
//
// 【本规则只判「一颗端接电阻都没有」】
// 与去耦规则同一条边界：端接"阻值选得对不对""摆得够不够近"需要手册与布局信息，
// 原理图拓扑里没有。本规则只覆盖拓扑上可判定的最强情形 —— 完全没有端接。
//
// 【差分对靠什么识别】
// 只认网络名。理由：网络名是设计者在工程里的显式声明（verified 级），
// 评审打开原理图即可核验；从引脚名或拓扑形态去猜"这两条线是一对差分"
// 属于 inferred，本项目不允许用它支撑 confirmed。
//
// 识别分两步，两步都必须成立：
//   1. 网络名可拆成「基名 + 极性词元」，且同一基名恰好凑成一正一负；
//   2. 基名命中总线白名单。
// 白名单是刻意的保守取舍：只覆盖 USB / CAN / RS485 / 以太网 / LVDS / MIPI /
// PCIe / HDMI / SATA / 差分时钟这类**必须端接**的总线。不在白名单里的
// （如 SPI 的 CLK、I2C 的 SDA）即使成对出现也不判 —— 它们的"成对"是命名巧合，
// 判了就是误报。代价是命名不规范的真实差分对会被漏掉，
// 这一点如实写进 README「现有限制」，不用放宽白名单去换覆盖率。
//
// 【什么算端接】只认二端电阻，三种接法都算：
//   跨接   电阻两端分别接在差分对的两条线上（CAN 的 120Ω 就是这种）。
//   对地/对轨 电阻一端在差分线上，另一端在地网络或电源轨上（USB 的 45Ω 下拉）。
//   串联   电阻一端在差分线上，另一端接的网络上有器件引脚（源端匹配）。
// 三端及以上的电阻（电位器等）不认作端接，但会触发降级阀 —— 它接在差分线上
// 却说不清在做什么，不能当作"没有端接"。
//
// 【三种结论怎么分】
//   cleared               找到了端接电阻。
//   insufficient_evidence 找不到端接，但拓扑上无法排除"端接在别处"：
//                         ① 链路上有连接器引脚 —— 端接可能由对端设备或线缆提供
//                            （CAN 中间节点本来就不该装终端电阻）；
//                         ② 差分线上有无法识别类别的器件，或三端以上电阻。
//   confirmed             找不到端接，且链路完全在板内（没有连接器引脚）。
//                         此时端接只能由本板提供，缺了就是缺了。
//
// 这条分界是本规则最重要的地方：把"链路出板"和"链路在板内"混为一谈，
// 会对所有 CAN/RS485 中间节点报出误报，而误报会让人不再相信报告。

const { makeEvidence, toReportEvidence, weakestLevel, canSupportConfirmed } = require('../evidence');
const { buildIndex, klassOf, netsOf } = require('./decoupling');

// ---------- 极性词元 ----------
// 词元必须按"长的在前"匹配，否则 DP 会被当成 D + P。
const POS_TOKENS = new Set(['DP', 'P', 'H', 'A', 'POS', 'TRUE', '+']);
const NEG_TOKENS = new Set(['DM', 'DN', 'N', 'L', 'B', 'NEG', 'COMP', 'FALSE', '-']);

// 必须端接的总线白名单。基名命中即可。
const BUS_KEYWORDS =
  /(USB|CAN|RS485|RS422|RS232|ETH|ENET|RGMII|LVDS|MIPI|PCIE|HDMI|SATA|DIFF|MDI|CLK|CLOCK)/i;

// 单端总线黑名单。基名命中即不认作差分对。
//
// 【为什么白名单不够，还要黑名单】
// 白名单里有 CLK —— 差分时钟确实必须端接。但 `SPI_CLK_P` / `SPI_CLK_N` 的基名
// 是 `SPI_CLK`，同样命中 CLK。SPI 时钟是单端的，成对只是命名巧合，
// 判成"缺端接"就是误报。黑名单的作用是把这类"前缀是单端总线"的名字挡掉。
//
// 【为什么不用黑名单取代白名单】
// 黑名单只能排除已知的单端总线，挡不住没列进来的命名巧合；
// 白名单负责"只认必须端接的总线"，两者方向不同，缺一不可。
const SINGLE_ENDED_KEYWORDS =
  /(SPI|I2C|I2S|UART|SDIO|QSPI|SDMMC|JTAG|SWD|GPIO|PWM)/i;

// 拆网络名为 { base, token }，拆不出返回 null。
//
// 三种写法，按可靠性从高到低：
//   1. 分隔符 + 词元   USB_DP / CAN_H / RS485_A / LVDS_0P —— 最可靠
//   2. 末尾 +/-        USB_D+ / CLK-
//   3. 词元直接粘在末尾  ETH_TXP / USBDP / CANH —— 只有基名本身命中白名单才认，
//                      否则会把 SIGNAL 这类名字误拆成 SIGNA + L
//
// 词元表必须对称：DP/DM 有，DN 也要有。否则 `USB_DN` 会走第 3 种写法拆成
// 基名 `USB_D`，而 `USB_DP`/`USB_DM` 拆成基名 `USB` —— 同一个总线被拆成两个组，
// 凑对结果取决于命名习惯，这是隐患不是特性。
function splitPolarity(rawName) {
  const name = String(rawName || '').trim();
  if (!name) return null;

  let m = name.match(/^(.+)[_-](DP|DM|DN|POS|NEG|COMP|TRUE|FALSE|P|N|H|L|A|B)$/i);
  if (m) return { base: m[1], token: m[2].toUpperCase() };

  m = name.match(/^(.*?)(\+|-)$/);
  if (m && m[1]) return { base: m[1], token: m[2] };

  m = name.match(/^(.*?)(DP|DM|DN|P|N|H|L|A|B)$/i);
  if (m && m[1].length >= 3 && BUS_KEYWORDS.test(m[1])) {
    return { base: m[1], token: m[2].toUpperCase() };
  }
  return null;
}

// 找出所有差分对：同一基名恰好一正一负，且基名命中白名单、不命中黑名单。
function findPairs(topology) {
  const groups = new Map();
  for (const n of topology.nets || []) {
    const sp = splitPolarity(n.name);
    if (!sp) continue;
    if (!BUS_KEYWORDS.test(sp.base)) continue;
    if (SINGLE_ENDED_KEYWORDS.test(sp.base)) continue;
    const key = sp.base.toUpperCase();
    if (!groups.has(key)) groups.set(key, { base: sp.base, pos: [], neg: [] });
    const g = groups.get(key);
    if (POS_TOKENS.has(sp.token)) g.pos.push(n);
    else if (NEG_TOKENS.has(sp.token)) g.neg.push(n);
  }

  const pairs = [];
  for (const [key, g] of groups) {
    // 凑不成恰好一正一负就不认：一正两负说明命名不是按差分对来的。
    if (g.pos.length !== 1 || g.neg.length !== 1) continue;
    pairs.push({ key, base: g.base, pos: g.pos[0], neg: g.neg[0] });
  }
  return pairs;
}

// ---------- 主规则 ----------
// ctx: { topology, rails, pinRailIndex, knowledge }
function checkTermination(ctx) {
  const { topology, rails } = ctx;
  const idx = buildIndex(topology);

  const groundNets = new Set(rails.filter((r) => r.kind === 'ground').map((r) => r.net));
  const railNets = new Set(rails.filter((r) => r.kind === 'rail').map((r) => r.net));

  const coverage = {
    netsTotal: (topology.nets || []).length,
    netsWithPolarityToken: 0,
    pairsFound: 0,
    pairsSkippedIncomplete: 0,
    pairsSkippedSingleDevice: 0,
    pairsCleared: 0,
    pairsConfirmed: 0,
    pairsInsufficient: 0,
    resistorsExamined: 0,
  };

  const findings = [];
  const checks = [];

  for (const net of topology.nets || []) {
    if (splitPolarity(net.name)) coverage.netsWithPolarityToken++;
  }

  const pairs = findPairs(topology);
  coverage.pairsFound = pairs.length;

  for (const pair of pairs) {
    const posNet = pair.pos.name;
    const negNet = pair.neg.name;
    const pairNets = [posNet, negNet];

    // ---------- 适用性 ----------
    const pinsAll = [...(pair.pos.pins || []), ...(pair.neg.pins || [])];
    if (!(pair.pos.pins || []).length || !(pair.neg.pins || []).length) {
      coverage.pairsSkippedIncomplete++;
      continue;
    }
    // 只挂了一颗器件的差分引脚不构成"链路" —— 收发器自己引出两个脚、
    // 板子上再没别的东西接，端接无从谈起。
    const allDevices = [...new Set(pinsAll.map((p) => p.designator))].sort();
    if (allDevices.length < 2) {
      coverage.pairsSkippedSingleDevice++;
      continue;
    }

    const pairPinKeys = pinsAll.map((p) => `${p.designator}.${p.pinNumber}`).sort();

    // ---------- 找端接电阻 ----------
    const terminations = [];
    const ambiguous = [];
    const connectors = [];

    for (const p of pinsAll) {
      if (klassOf(idx, p.designator) === 'connector') connectors.push(p.designator);
    }

    for (const c of topology.components || []) {
      const k = klassOf(idx, c.designator);
      const nets = netsOf(idx, c.designator);
      const onPair = nets.some((n) => n && pairNets.includes(n));
      if (!onPair) continue;

      if (k === 'unknown') {
        ambiguous.push(`${c.designator}（类别无法识别）`);
        continue;
      }
      if (k !== 'resistor') continue;

      const pinCount = (idx.pinsByDes.get(c.designator) || []).length;
      if (pinCount !== 2) {
        ambiguous.push(`${c.designator}（${pinCount} 端电阻，无法判断是否构成端接）`);
        continue;
      }

      coverage.resistorsExamined++;
      const hasPos = nets.includes(posNet);
      const hasNeg = nets.includes(negNet);
      if (hasPos && hasNeg) {
        terminations.push({ r: c.designator, kind: `跨接在 ${posNet} 与 ${negNet} 之间` });
        continue;
      }
      for (const line of pairNets) {
        if (!nets.includes(line)) continue;
        for (const o of nets) {
          if (!o || o === line) continue;
          if (groundNets.has(o)) {
            terminations.push({ r: c.designator, kind: `${line} 对地端接（接 ${o}）` });
          } else if (railNets.has(o)) {
            terminations.push({ r: c.designator, kind: `${line} 对电源轨端接（接 ${o}）` });
          } else {
            // 串联：另一端网络上必须有器件引脚，否则说不清这个电阻在做什么。
            const farPins = idx.pinsByNet.get(o) || [];
            const farActive = farPins.some((q) => {
              const kk = klassOf(idx, q.designator);
              return kk === 'ic' || kk === 'connector';
            });
            if (farActive) {
              terminations.push({ r: c.designator, kind: `${line} 串联端接（经 ${o} 接器件引脚）` });
            }
          }
        }
      }
    }

    if (terminations.length) {
      coverage.pairsCleared++;
      checks.push({
        rule: 'missing_termination',
        net: pairNets.join(' / '),
        result: 'cleared',
        reason: `已找到端接电阻：${terminations.map((t) => `${t.r} ${t.kind}`).join('；')}`,
        devices: allDevices,
      });
      continue;
    }

    // ---------- 证据链 ----------
    const chain = [];
    chain.push(
      makeEvidence({
        level: 'verified',
        kind: 'topology',
        source: `网络 ${posNet} / ${negNet} 上的电阻连接`,
        parameter: '差分对上的端接电阻数量',
        value: 0,
        unit: '颗',
        note:
          '已检索三种端接形式：跨接两条差分线、对地或对电源轨、' +
          '串联在差分线与器件引脚之间；仅统计二端电阻',
      })
    );
    chain.push(
      makeEvidence({
        level: 'verified',
        kind: 'topology',
        source: `网络 ${posNet} / ${negNet} 上的引脚`,
        parameter: '差分对连接的器件',
        value: pairPinKeys.join(' '),
        unit: null,
        note: connectors.length
          ? `链路上有连接器 ${[...new Set(connectors)].join('、')}，链路可能出板`
          : '链路完全在板内（无连接器引脚），端接只能由本板提供',
      })
    );

    if (ambiguous.length) {
      coverage.pairsInsufficient++;
      findings.push({
        category: 'missing_termination',
        severity: 'medium',
        status: 'insufficient_evidence',
        components: allDevices,
        nets: pairNets,
        pins: pairPinKeys,
        evidence: toReportEvidence(chain),
        rationale:
          `差分对 ${posNet} / ${negNet} 上未找到可识别的端接电阻；` +
          `但该网络上存在 ${ambiguous.join('、')}，无法排除其中之一就是端接，` +
          '因此不能判定为缺端接。',
        missing: [`${ambiguous.join('、')} 在该差分对上的作用`],
      });
      continue;
    }

    if (connectors.length) {
      coverage.pairsInsufficient++;
      findings.push({
        category: 'missing_termination',
        severity: 'medium',
        status: 'insufficient_evidence',
        components: allDevices,
        nets: pairNets,
        pins: pairPinKeys,
        evidence: toReportEvidence(chain),
        rationale:
          `差分对 ${posNet} / ${negNet} 上没有任何端接电阻；` +
          `但链路上有连接器 ${[...new Set(connectors)].join('、')}，` +
          '端接可能由对端设备或线缆提供（例如 CAN 总线的中间节点本就不装终端电阻），' +
          '仅凭本板拓扑无法判定。',
        missing: [
          `端接是否由对端设备或线缆提供（本板链路含连接器 ${[
            ...new Set(connectors),
          ].join('、')}）`,
        ],
      });
      continue;
    }

    const strength = weakestLevel(chain);
    if (!canSupportConfirmed(strength)) {
      coverage.pairsInsufficient++;
      findings.push({
        category: 'missing_termination',
        severity: 'medium',
        status: 'insufficient_evidence',
        components: allDevices,
        nets: pairNets,
        pins: pairPinKeys,
        evidence: toReportEvidence(chain),
        rationale:
          `差分对 ${posNet} / ${negNet} 上未找到端接电阻，但关键证据等级为 ${strength}` +
          '（不足 extracted），按本项目规则不得输出 confirmed 结论。',
        missing: ['关键参数需可核验级证据'],
      });
      continue;
    }

    coverage.pairsConfirmed++;
    findings.push({
      category: 'missing_termination',
      severity: 'medium',
      status: 'confirmed',
      components: allDevices,
      nets: pairNets,
      pins: pairPinKeys,
      evidence: toReportEvidence(chain),
      rationale:
        `差分对 ${posNet} / ${negNet}（基名 ${pair.base}，命中必须端接的总线白名单）` +
        `连接 ${allDevices.join('、')}，链路上没有任何端接电阻；` +
        '且该链路完全在板内、不含连接器引脚，端接只能由本板提供。' +
        '缺少端接会使信号在阻抗不连续处反射，典型后果是过冲、振铃与误码。' +
        '本规则只判定「完全没有端接」，不判定阻值与摆放位置是否合适。',
      missing: [],
    });
  }

  return { findings, checks, coverage };
}

module.exports = { checkTermination, splitPolarity, findPairs, BUS_KEYWORDS, SINGLE_ENDED_KEYWORDS };
