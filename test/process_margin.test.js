'use strict';

// 工艺边界余量自检。
//
// 用法：
//   node test/process_margin.test.js
//
// 【这组测试要防的是什么】
// 这条规则最容易出的错不是漏报，而是**把模型当成事实**。
// 导出里没有走线端头样式、没有拐角连接样式、没有 miter limit，而间隙恰好由它们决定。
// 第一版把「圆头端点」当成实际铜皮的子集，据此把圆头间隙当成下界 —— 方向写反了：
// 斜接拐角比圆头并集更外延，圆头间隙既不是上界也不是下界。
// 因此本文件里最重的两条断言是：
//   1. **U（最小铜皮）越限才判越限** —— 判越限的方向错一次就是误报，而误报会让人不再相信报告；
//   2. **任何非越限结论都不得是 confirmed** —— 区间跨过限值时只能报依据不足。
//
// 其次要防的是「拐角被预筛漏掉」：斜接区域会伸出线段包围盒，
// 只按线段包围盒分桶会把「线段相距远、拐角伸得近」的对静默漏掉，
// 于是覆盖率撒谎（报 0 个拐角影响），实际却漏判。
//
// 第三要防的是量级：坐标与线宽是 mil，工艺规则是 mm，差 39.4 倍。

const assert = require('assert');

const {
  checkProcessMargin,
  buildJoins,
  rectOf,
  lineIntersect,
  polySegDist,
  polyPointDist,
  polyPolyDist,
  parallelOverlap,
  MARGIN_RATIO,
  COORD_UNC_MIL,
  JOIN_TAU_MIL,
} = require('../src/engine/rules/process_margin');

let passed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (e) {
    failures.push({ name, message: e.message });
    console.log(`  FAIL ${name}\n       ${e.message}`);
  }
}

const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps;

// ---------- 工艺配置 ----------
// 结构照抄真实工程「JLCPCB Capability(Two Layers Board)」的实测形态，只是把间距矩阵补全到
// Track / Via / Hole 三行三列，方便覆盖过孔与孔间距。
const RULES = {
  name: 'TEST Capability(Two Layers Board)',
  config: {
    Spacing: {
      'Safe Spacing': {
        copperThickness1oz: {
          column: ['Track', 'Via', 'Hole'],
          row: ['Track', 'Via', 'Hole'],
          table: [[0.102], [0.152, 0.152], [0.3, 0.3, 0.3]],
          unit: 'mm',
          isSetDefault: true,
        },
      },
      'Other Spacing': {
        otherClearance: { form: { device2device: 0, thru2Smd: 0, hole2Hole: 0.3 }, unit: 'mm' },
      },
    },
    Physics: {
      Track: {
        copperThickness1oz: {
          form: { strokeWidthMin: 0.127, strokeWidthDefault: 0.254, strokeWidthMax: 2.54 },
          unit: 'mm',
          isSetDefault: true,
        },
      },
      'Via Size': {
        viaSize: {
          form: {
            viaInnerdiameterMin: 0.3,
            viaInnerdiameterDefault: 0.305,
            viaInnerdiameterMax: 6.3,
            viaOuterdiameterMin: 0.5,
            viaOuterdiameterDefault: 0.61,
            viaOuterdiameterMax: 10,
          },
          unit: 'mm',
        },
      },
    },
  },
  error: null,
};

const LIMIT_TT_MM = 0.102;
const LIMIT_TV_MM = 0.152;
const LIMIT_HOLE_MM = 0.3;

// ---------- 最小构造工具 ----------
function pcbOf({ tracks = [], vias = [], components = [], freePads = [], rules = RULES } = {}) {
  return {
    schema: 'jlceda-pcb-topology/1',
    units: { coordinate: 'mil', lineWidth: 'mil', rules: 'mm' },
    layers: [
      { id: 1, name: 'Top Layer', type: 'SIGNAL' },
      { id: 2, name: 'Bottom Layer', type: 'SIGNAL' },
      { id: 3, name: 'Inner1', type: 'SIGNAL' },
      { id: 12, name: 'Multi-Layer', type: 'MULTI' },
    ],
    rules,
    components,
    tracks,
    polylines: [],
    vias,
    freePads,
    pours: [],
    outline: { layerId: 11, layerName: 'Board Outline Layer', primitives: [], bbox: null },
    netLengths: {},
  };
}

function track(id, net, x1, y1, x2, y2, w = 10, layer = 1, layerName = 'Top Layer') {
  return {
    primitiveId: id,
    net,
    layer,
    layerName,
    startX: x1,
    startY: y1,
    endX: x2,
    endY: y2,
    lineWidth: w,
    length: Math.hypot(x2 - x1, y2 - y1),
    bbox: null,
    detailMissing: false,
  };
}

function via(id, net, x, y, hole = 12, dia = 24) {
  return { primitiveId: id, net, layerId: 12, x, y, holeDiameter: hole, diameter: dia, viaType: 0, detailMissing: false };
}

const run = (opts) => checkProcessMargin({ pcb: pcbOf(opts) });
const ofItem = (r, item) => r.findings.filter((f) => f.rationale.includes(item));

// ---------- 几何基元 ----------
test('rectOf：平头矩形就是中心线矩形，不含端头外延', () => {
  const r = rectOf(track('a', 'N', 0, 0, 100, 0, 10));
  const ys = r.map((p) => p[1]).sort((a, b) => a - b);
  const xs = r.map((p) => p[0]).sort((a, b) => a - b);
  assert.ok(near(ys[0], -5) && near(ys[3], 5), `y 应为 ±5，实际 ${ys}`);
  assert.ok(near(xs[0], 0) && near(xs[3], 100), `x 应为 0..100，实际 ${xs}`);
});

test('rectOf：零长走线退化成以端点为中心的正方形，不返回 NaN', () => {
  const r = rectOf(track('a', 'N', 50, 50, 50, 50, 10));
  assert.strictEqual(r.length, 4);
  assert.ok(r.every((p) => Number.isFinite(p[0]) && Number.isFinite(p[1])));
  assert.ok(near(Math.min(...r.map((p) => p[0])), 45));
  assert.ok(near(Math.max(...r.map((p) => p[0])), 55));
});

test('polyPolyDist：分离 / 相交 / 包含三种情形', () => {
  const A = rectOf(track('a', 'N', 0, 0, 100, 0, 10)); // y ∈ [-5,5]
  const B = rectOf(track('b', 'N', 0, 12, 100, 12, 10)); // y ∈ [7,17]
  assert.ok(near(polyPolyDist(A, B), 2), '相距 2 mil');
  const C = rectOf(track('c', 'N', 0, 4, 100, 4, 10)); // y ∈ [-1,9] 与 A 相交
  assert.strictEqual(polyPolyDist(A, C), 0);
  const inside = [[10, -1], [20, -1], [20, 1], [10, 1]];
  assert.strictEqual(polyPolyDist(A, inside), 0, '完全包含也要判 0，否则会漏报重叠');
});

test('polySegDist / polyPointDist：落进多边形内部判 0', () => {
  const A = rectOf(track('a', 'N', 0, 0, 100, 0, 10));
  assert.strictEqual(polySegDist(A, 50, -20, 50, 20), 0, '线段穿过矩形');
  assert.strictEqual(polyPointDist(A, 50, 0), 0, '点在矩形内');
  assert.ok(near(polySegDist(A, 0, 20, 100, 20), 15), '矩形上方 15 mil 的平行线段');
  assert.ok(near(polyPointDist(A, 50, 20), 15));
});

test('lineIntersect：平行返回 null，不返回一个假交点', () => {
  const a = { ax: 0, ay: 0, bx: 100, by: 0 };
  const b = { ax: 0, ay: 8, bx: 100, by: 8 };
  assert.strictEqual(lineIntersect(a, b), null);
  const c = { ax: 50, ay: -50, bx: 50, by: 50 };
  const v = lineIntersect(a, c);
  assert.ok(v && near(v.x, 50) && near(v.y, 0));
});

test('parallelOverlap：投影重叠才算「与端头无关」', () => {
  const a = track('a', 'N', 0, 0, 100, 0, 10);
  assert.ok(near(parallelOverlap(a, track('b', 'N', 0, 12, 100, 12, 10)), 100));
  assert.ok(near(parallelOverlap(a, track('b', 'N', 50, 12, 150, 12, 10)), 50));
  assert.strictEqual(parallelOverlap(a, track('b', 'N', 200, 12, 300, 12, 10)), 0);
});

// ---------- 拐角识别 ----------
test('拐角：90° 公共顶点 → 斜接尖端 = 半宽 × √2', () => {
  const t = [
    track('a1', 'N', 0, 0, 100, 0, 10),
    track('a2', 'N', 100, 0, 100, 100, 10),
  ];
  const { map, stats } = buildJoins(t);
  assert.strictEqual(stats.corners, 1);
  const j = map.get('a1')[0];
  assert.ok(near(j.tip, 5 * Math.SQRT2, 1e-9), `tip=${j.tip}`);
  assert.strictEqual(j.pad, 0);
  assert.strictEqual(j.sharp, false);
  // 四边形：顶点 + 两个外侧端面角 + 尖端
  assert.strictEqual(j.poly.length, 4);
});

test('拐角：端点失配 0.5 mil 仍要认出来，且把失配膨胀进斜接区域', () => {
  // 导出在公共顶点上并不保证坐标相等（实测失配到 1.4 mil）
  const t = [
    track('a1', 'N', 0, 0, 100, 0, 10),
    track('a2', 'N', 100.5, 0, 100.5, 100, 10),
  ];
  const { stats, map } = buildJoins(t);
  assert.strictEqual(stats.corners, 1, '失配在容差内必须识别为拐角');
  const j = map.get('a1')[0];
  assert.ok(j.pad > 0 && j.pad <= JOIN_TAU_MIL, `pad=${j.pad}`);
});

test('拐角：蛇形线相邻两条腿（平行、端点相距 8 mil）不得被当成拐角', () => {
  // 判据若只看「端点够近」，这里会造出夹角接近 0° 的假尖角，尖端距离算到无穷大
  const t = [
    track('a1', 'N', 0, 0, 100, 0, 10),
    track('a2', 'N', 100, 8, 0, 8, 10),
  ];
  const { stats } = buildJoins(t);
  assert.strictEqual(stats.corners, 0);
  assert.strictEqual(stats.sharp, 0);
});

test('拐角：共线重叠（夹角 < 1°）不计斜接区域', () => {
  const t = [
    track('a1', 'N', 0, 0, 100, 0, 10),
    track('a2', 'N', 100, 0, 50, 0.02, 10),
  ];
  const { stats } = buildJoins(t);
  assert.strictEqual(stats.corners, 0);
  assert.strictEqual(stats.collinearSkipped, 1);
});

test('拐角：近乎直线（180°）不构成拐角', () => {
  const t = [
    track('a1', 'N', 0, 0, 100, 0, 10),
    track('a2', 'N', 100, 0, 200, 0, 10),
  ];
  assert.strictEqual(buildJoins(t).stats.corners, 0);
});

test('拐角：异网络端点重合不算拐角', () => {
  const t = [
    track('a1', 'NA', 0, 0, 100, 0, 10),
    track('a2', 'NB', 100, 0, 100, 100, 10),
  ];
  assert.strictEqual(buildJoins(t).stats.corners, 0);
});

test('拐角：20° 折返是尖角，尖端超过 4 倍半宽', () => {
  // a1 的端点在 V，方向 u = (-1,0)；a2 从 V 出发，要与 u 只差 20° 才是折返尖角
  const v = [-Math.cos((20 * Math.PI) / 180), Math.sin((20 * Math.PI) / 180)];
  const t = [
    track('a1', 'N', 0, 0, 100, 0, 10),
    track('a2', 'N', 100, 0, 100 + 100 * v[0], 100 * v[1], 10),
  ];
  const { stats, map } = buildJoins(t);
  assert.strictEqual(stats.corners, 1);
  const j = map.get('a1')[0];
  assert.ok(near(j.angleDeg, 20, 0.01), `angle=${j.angleDeg}`);
  assert.ok(j.tip > 20, `tip=${j.tip} 应超过 4×半宽=20`);
  assert.strictEqual(j.sharp, true);
});

// ---------- 判定方向：越限 ----------
test('走线×走线：平行且投影重叠、间隙低于限值 → 越限（confirmed）', () => {
  const r = run({
    tracks: [
      track('a', 'NA', 0, 0, 100, 0, 10),
      track('b', 'NB', 0, 12, 100, 12, 10), // 间隙 2 mil = 0.0508 mm < 0.102
    ],
  });
  const f = ofItem(r, '走线×走线间距');
  assert.strictEqual(f.length, 1);
  assert.strictEqual(f[0].status, 'confirmed');
  assert.strictEqual(f[0].severity, 'high');
  assert.strictEqual(r.coverage.violations, 1);
  assert.strictEqual(r.coverage.trackPairsInterior, 1, '平行且投影重叠，间隙与端头无关');
  // 越限结论的证据链必须全部可核验
  assert.ok(f[0].evidence.chain.every((e) => e.level === 'verified' || e.level === 'extracted'));
});

test('方向回归：拐角把下界压到限值以下、最小铜皮仍满足 → 只能报依据不足', () => {
  // A1/A2 在 V=(100,100) 处成 30° 折返，斜接尖端朝下伸 19.3 mil；
  // B 在 y=73 —— 两条线段的包围盒相距 17 mil（超过预筛阈值 16.06 mil），
  // 但斜接区域离 B 只有 3.34 mil（低于限值 4.0157 mil）。
  const t = [
    track('a1', 'NA', 100, 200, 100, 100, 10),
    track('a2', 'NA', 100, 100, 150, 186.60254037844385, 10),
    track('b', 'NB', 0, 73, 200, 73, 10),
  ];
  const r = run({ tracks: t });
  assert.strictEqual(r.coverage.violations, 0, '把下界当上界用就会在这里误报越限');
  const f = ofItem(r, '走线×走线间距');
  assert.strictEqual(f.length, 1);
  assert.strictEqual(f[0].status, 'insufficient_evidence');
  assert.ok(f[0].rationale.includes('区间跨过了限值'), f[0].rationale);
  assert.ok(f[0].missing.some((m) => m.includes('连接样式')), '必须写明缺的是连接样式');
  // 拐角不得被预筛漏掉：这两对只能靠阶段 B（按斜接区域查）才比得到
  assert.ok(r.coverage.trackPairsFromCorner >= 2, `fromCorner=${r.coverage.trackPairsFromCorner}`);
  assert.ok(r.coverage.trackPairsSharpCornerAffected === 0, '30° 还不是尖角');
});

test('方向回归：同一块板上把圆头间隙当上界用会漏报，本规则不得出现 cleared', () => {
  const t = [
    track('a1', 'NA', 100, 200, 100, 100, 10),
    track('a2', 'NA', 100, 100, 150, 186.60254037844385, 10),
    track('b', 'NB', 0, 73, 200, 73, 10),
  ];
  const r = run({ tracks: t });
  const clearedTT = r.checks.filter((c) => c.result === 'cleared' && c.reason.includes('走线×走线间距'));
  assert.strictEqual(clearedTT.length, 0, '这一对不能被当成已排除');
});

test('走线×走线：间隙与限值之差小于坐标量化精度 → 踩线，不得判越限', () => {
  // 实测光魔方控制板上的真实情形：间隙 0.101999 mm vs 限值 0.102 mm，差 1e-6 mm < 不确定度 5.08e-6 mm
  const r = run({
    tracks: [
      track('a', 'NA', 0, 0, 100, 0, 10),
      track('b', 'NB', 0, 14.0157, 100, 14.0157, 10),
    ],
  });
  assert.strictEqual(r.coverage.violations, 0);
  const f = ofItem(r, '走线×走线间距');
  assert.strictEqual(f.length, 1);
  assert.strictEqual(f[0].status, 'insufficient_evidence');
  assert.strictEqual(f[0].severity, 'medium');
  assert.ok(f[0].rationale.includes('坐标导出精度'), f[0].rationale);
  assert.strictEqual(r.coverage.onLimit, 1);
});

test('走线×走线：间隙充足 → 已排除，且能自证「确实量过」', () => {
  const r = run({
    tracks: [
      track('a', 'NA', 0, 0, 100, 0, 10),
      track('b', 'NB', 0, 20, 100, 20, 10), // 间隙 10 mil = 0.254 mm，余量 149%
    ],
  });
  assert.strictEqual(r.findings.length, 0);
  const c = r.checks.find((x) => x.reason.includes('走线×走线间距'));
  assert.ok(c, '零结论必须留下已排除记录');
  assert.ok(c.reason.includes('已比较 1 对'), c.reason);
  assert.strictEqual(r.coverage.trackPairsCompared, 1);
});

test('走线×过孔：拐角斜接区域贴近过孔 → 依据不足，不得判已排除', () => {
  const r = run({
    tracks: [
      track('a1', 'NA', 100, 200, 100, 100, 10),
      track('a2', 'NA', 100, 100, 150, 186.60254037844385, 10),
    ],
    vias: [via('v1', 'NB', 95, 73, 12, 24)],
  });
  const f = ofItem(r, '走线×过孔间距');
  assert.strictEqual(f.length, 1, JSON.stringify(r.findings.map((x) => x.rationale.slice(0, 40))));
  assert.strictEqual(f[0].status, 'insufficient_evidence');
  assert.ok(r.coverage.trackViaPairsCornerAffected >= 1);
});

// ---------- 尺寸类 ----------
test('线宽：低于工艺下限 → 越限（confirmed）', () => {
  const r = run({ tracks: [track('a', 'NA', 0, 0, 100, 0, 3)] });
  const f = ofItem(r, '线宽');
  assert.strictEqual(f.length, 1);
  assert.strictEqual(f[0].status, 'confirmed');
});

test('线宽：满足但余量低于经验比例 → 余量不足，且不得 confirmed', () => {
  // 5.4 mil = 0.13716 mm，下限 0.127 mm，余量 8%
  const r = run({ tracks: [track('a', 'NA', 0, 0, 100, 0, 5.4)] });
  const f = ofItem(r, '线宽');
  assert.strictEqual(f.length, 1);
  assert.strictEqual(f[0].status, 'insufficient_evidence');
  assert.strictEqual(f[0].severity, 'low');
  assert.ok(f[0].rationale.includes(`${MARGIN_RATIO * 100}%`), f[0].rationale);
});

test('线宽：量级不得搞混 —— 10 mil 是 0.254 mm，不是 10 mm', () => {
  const r = run({ tracks: [track('a', 'NA', 0, 0, 100, 0, 10)] });
  assert.strictEqual(r.findings.length, 0);
  const c = r.checks.find((x) => x.reason.includes('线宽 10 mil'));
  assert.ok(c && c.reason.includes('0.254 mm'), c && c.reason);
  assert.ok(c.reason.includes('余量 100%'), c.reason);
});

test('过孔孔径：余量仅 1.6% → 余量不足（实测 147 个过孔全中）', () => {
  const r = run({ vias: [via('v1', 'NA', 0, 0, 12, 24)] });
  const f = ofItem(r, '过孔孔径');
  assert.strictEqual(f.length, 1);
  assert.strictEqual(f[0].status, 'insufficient_evidence');
  assert.ok(f[0].rationale.includes('1.6%'), f[0].rationale);
});

// ---------- 孔间距 ----------
test('孔×孔：间距低于 hole2Hole → 越限（confirmed）', () => {
  const r = run({
    vias: [via('v1', 'NA', 0, 0, 12, 24), via('v2', 'NA', 20, 0, 12, 24)], // 孔心距 20，孔径 12 → 8 mil = 0.2032 mm
  });
  const f = ofItem(r, '孔×孔间距');
  assert.strictEqual(f.length, 1);
  assert.strictEqual(f[0].status, 'confirmed');
});

test('孔×孔：槽孔方向未导出、区间跨过限值 → 依据不足', () => {
  // 槽孔 12×30：包围圆半径 15、内切圆半径 6；与一个 r=6 的圆孔心距 28 mil
  //   下界 = 28 − 21 = 7 mil = 0.1778 mm（低于限值）
  //   上界 = 28 − 12 = 16 mil = 0.4064 mm（高于限值）
  const r = run({
    vias: [via('v1', 'NA', 28, 0, 12, 24)],
    freePads: [
      { primitiveId: 'p1', net: 'NA', x: 0, y: 0, pad: ['RECT', 40, 40], hole: ['SLOT', 12, 30] },
    ],
  });
  const f = ofItem(r, '孔×孔间距');
  assert.strictEqual(f.length, 1);
  assert.strictEqual(f[0].status, 'insufficient_evidence');
  assert.ok(f[0].evidence.chain.some((e) => e.level === 'unknown'), '槽孔方向缺失必须进证据链');
  assert.strictEqual(r.coverage.holePairsInexact, 1);
});

// ---------- 边界与结构性保证 ----------
test('内层走线一律不判：内层铜厚与限值无法从工程配置确认', () => {
  const r = run({
    tracks: [track('in', 'NA', 0, 0, 100, 0, 3, 3, 'Inner1')],
  });
  assert.strictEqual(r.coverage.tracksSkippedInnerLayer, 1);
  assert.strictEqual(r.findings.length, 0, '内层走线不得拿外层限值判');
  assert.ok(r.coverage.notCovered.some((s) => s.includes('内层走线')));
});

test('缺工艺配置：不适用、给警告、不抛错', () => {
  const r = run({ tracks: [track('a', 'NA', 0, 0, 100, 0, 3)], rules: { name: 'X', config: null, error: 'no' } });
  assert.strictEqual(r.findings.length, 0);
  assert.ok(r.coverage.skipReason, '必须写明为什么不适用');
  assert.ok(r.coverage.warnings.length > 0);
});

test('没有任何 PCB 时不适用，且不抛错', () => {
  const r = checkProcessMargin({ pcb: null });
  assert.strictEqual(r.findings.length, 0);
  assert.ok(r.coverage.skipReason.includes('pcb_topology.json'));
});

test('结构性保证：非越限结论永远不得是 confirmed', () => {
  const fixtures = [
    { tracks: [track('a', 'NA', 0, 0, 100, 0, 10), track('b', 'NB', 0, 14.0157, 100, 14.0157, 10)] },
    { tracks: [track('a', 'NA', 0, 0, 100, 0, 5.4)] },
    {
      tracks: [
        track('a1', 'NA', 100, 200, 100, 100, 10),
        track('a2', 'NA', 100, 100, 150, 186.60254037844385, 10),
        track('b', 'NB', 0, 73, 200, 73, 10),
      ],
    },
    { vias: [via('v1', 'NA', 0, 0, 12, 24)] },
    {
      vias: [via('v1', 'NA', 28, 0, 12, 24)],
      freePads: [{ primitiveId: 'p1', net: 'NA', x: 0, y: 0, pad: ['RECT', 40, 40], hole: ['SLOT', 12, 30] }],
    },
  ];
  for (const fx of fixtures) {
    for (const f of run(fx).findings) {
      if (f.status === 'confirmed') {
        assert.strictEqual(f.severity, 'high', `confirmed 只能是越限：${f.rationale.slice(0, 40)}`);
      } else {
        assert.strictEqual(f.status, 'insufficient_evidence');
        assert.ok(
          ['inferred', 'unknown'].includes(f.evidence.level),
          `非越限结论的证据等级必须是 inferred/unknown，实际 ${f.evidence.level}`
        );
      }
    }
  }
});

test('越限结论的证据链里不得出现 inferred / unknown', () => {
  const r = run({ tracks: [track('a', 'NA', 0, 0, 100, 0, 3)] });
  const f = r.findings.find((x) => x.status === 'confirmed');
  assert.ok(f);
  assert.ok(f.evidence.chain.every((e) => e.level === 'verified' || e.level === 'extracted'));
  assert.ok(f.missing.length === 0, '越限结论不应带缺失清单');
});

test('量化不确定度按 4 个坐标算：2e-4 mil', () => {
  assert.ok(near(COORD_UNC_MIL, 2e-4, 1e-12));
  const r = run({ tracks: [track('a', 'NA', 0, 0, 100, 0, 10), track('b', 'NB', 0, 30, 100, 30, 10)] });
  assert.ok(near(r.coverage.quantUncertaintyMm, 2e-4 * 0.0254, 1e-12));
});

test('限值一律读工程配置：换一套配置，结论跟着变', () => {
  const narrow = JSON.parse(JSON.stringify(RULES));
  narrow.config.Spacing['Safe Spacing'].copperThickness1oz.table = [[0.05], [0.05, 0.05], [0.3, 0.3, 0.3]];
  // 间隙 3 mil = 0.0762 mm：0.102 mm 限值下越限，0.05 mm 限值下余量 52%
  const t = { tracks: [track('a', 'NA', 0, 0, 100, 0, 10), track('b', 'NB', 0, 13, 100, 13, 10)] };
  assert.strictEqual(run(t).coverage.violations, 1, '0.102 mm 限值下 3 mil 间隙越限');
  assert.strictEqual(run({ ...t, rules: narrow }).coverage.violations, 0, '0.05 mm 限值下同样间隙合规');
});

// ---------- 配置变体（2026-12-28 真板实测） ----------

// 把 RULES 改写成「自定义配置 + mil 单位」—— 与天空星 ODrive 板同构。
// 这是最危险的一类：读得到，但若不换算，限值会被放大 39.4 倍。
function milRules() {
  const K = 1 / 0.0254; // mm → mil
  const r = JSON.parse(JSON.stringify(RULES));
  const ss = r.config.Spacing['Safe Spacing'].copperThickness1oz;
  ss.unit = 'mil';
  ss.tables = { 1: { status: 1, content: ss.table.map((row) => row.map((v) => v * K)) } };
  delete ss.table;
  r.config.Spacing['Other Spacing'].otherClearance.unit = 'mil';
  r.config.Spacing['Other Spacing'].otherClearance.form.hole2Hole *= K;
  const tr = r.config.Physics.Track.copperThickness1oz;
  tr.unit = 'mil';
  tr.form = { status: 1, data: { 1: { minValue: 0.127 * K, defaultValue: 0.254 * K, maxValue: 2.54 * K } } };
  const via = r.config.Physics['Via Size'].viaSize;
  via.unit = 'mil';
  for (const k of Object.keys(via.form)) via.form[k] *= K;
  return r;
}

test('单位换算回归：mil 配置下的限值必须与 mm 配置一致（否则限值被放大 39.4 倍）', () => {
  // 间隙 3 mil = 0.0762 mm，0.102 mm 限值下应判越限
  const t = { tracks: [track('a', 'NA', 0, 0, 100, 0, 10), track('b', 'NB', 0, 13, 100, 13, 10)] };
  const mm = run(t);
  const mil = run({ ...t, rules: milRules() });
  assert.strictEqual(mm.coverage.violations, 1);
  assert.strictEqual(mil.coverage.violations, 1, 'mil 配置下同样间隙也必须判越限');
  assert.strictEqual(mil.coverage.limits.trackToTrack, mm.coverage.limits.trackToTrack);
  assert.strictEqual(mil.coverage.limits.trackToVia, mm.coverage.limits.trackToVia);
  assert.strictEqual(mil.coverage.limits.viaInnerMin, mm.coverage.limits.viaInnerMin);
  // 若限值被当成 mm 用了 4 而非 0.1016，3 mil 间隙会被判成「余量 97%」
  assert.ok(mil.coverage.limits.trackToTrack < 0.2, `限值不应被放大：${mil.coverage.limits.trackToTrack}`);
});

test('按对象分的分支取值不一致时，间距类一律不判（拿默认分支判全部就是拿错标准）', () => {
  const bad = milRules();
  const ss = bad.config.Spacing['Safe Spacing'].copperThickness1oz;
  // 加一个取值不同的按对象分支
  bad.config.Spacing['Safe Spacing'].Copper_region1 = JSON.parse(JSON.stringify(ss));
  bad.config.Spacing['Safe Spacing'].Copper_region1.isSetDefault = false;
  bad.config.Spacing['Safe Spacing'].Copper_region1.tables[1].content[0][0] *= 2;

  // 间隙 3 mil 在默认分支下本应越限
  const t = { tracks: [track('a', 'NA', 0, 0, 100, 0, 10), track('b', 'NB', 0, 13, 100, 13, 10)] };
  const r = run({ ...t, rules: bad });
  assert.strictEqual(r.coverage.violations, 0, '分支不一致时不得判越限');
  assert.strictEqual(r.findings.length, 0, '分支不一致时不得给出结论');
  assert.ok(
    r.coverage.limitsUnavailable.some((x) => /分支/.test(x)),
    '必须说明为什么不判'
  );
});

test('铜厚分支不同不影响判定（当前铜厚已由 isSetDefault 指明）', () => {
  const two = JSON.parse(JSON.stringify(RULES));
  const ss = two.config.Spacing['Safe Spacing'].copperThickness1oz;
  two.config.Spacing['Safe Spacing'].copperThickness2oz = JSON.parse(JSON.stringify(ss));
  two.config.Spacing['Safe Spacing'].copperThickness2oz.isSetDefault = false;
  two.config.Spacing['Safe Spacing'].copperThickness2oz.table[0][0] = 0.203;

  const t = { tracks: [track('a', 'NA', 0, 0, 100, 0, 10), track('b', 'NB', 0, 13, 100, 13, 10)] };
  const r = run({ ...t, rules: two });
  assert.strictEqual(r.coverage.violations, 1, '铜厚分支不同不应导致不判');
});

console.log(`\n断言 ${passed} 条通过，${failures.length} 条失败`);
if (failures.length) {
  console.log('工艺边界余量自检未通过');
  process.exit(1);
}
console.log('工艺边界余量自检全部通过');
