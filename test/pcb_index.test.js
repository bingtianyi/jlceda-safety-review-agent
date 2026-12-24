'use strict';

// PCB 索引层自检：几何换算、索引正确性、工艺边界抽取。
//
// 用法：
//   node test/pcb_index.test.js
//
// 【这组测试要防的是什么】
// 索引层是所有 PCB 规则的底座，它错了后面全错，而且错得不容易发现：
//   - 单位搞混（mil 与 mm）会让「距离 5mm」变成「距离 5mil」，量级差 40 倍；
//   - 包围盒在 Y 轴向下的坐标系里算反，会让「器件在板内」判成「器件出板」；
//   - 工艺参数照抄配置里的值 —— 实测部分字段的 unit 标注与数值量级对不上
//     （阻焊扩张里出现 -25.4，当 mm 讲不通），照抄就会拿一个讲不通的数去判定。
// 因此本文件重点测「量级」与「方向」，而不是只测能不能算出数。

const assert = require('assert');

const {
  buildPcbIndex,
  extractProcessLimits,
  usableLimit,
  milToMm,
  mmToMil,
  dist,
  padBox,
  unionBox,
  boxGap,
  boxInside,
} = require('../src/engine/pcb');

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

// ---------- 最小 PCB 工具 ----------
function pad(designator, padNumber, net, x, y, extra) {
  return {
    padNumber,
    primitiveId: `p_${designator}_${padNumber}`,
    net,
    layer: 1,
    layerName: 'Top Layer',
    x,
    y,
    rotation: 0,
    pad: ['RECT', 40, 40, 0],
    hole: null,
    metallization: true,
    padType: 0,
    maskExpansion: null,
    ...(extra || {}),
  };
}

function comp(designator, pads, extra) {
  return {
    designator,
    primitiveId: `c_${designator}`,
    layer: 1,
    layerName: 'Top Layer',
    x: pads.length ? pads[0].x : null,
    y: pads.length ? pads[0].y : null,
    rotation: 0,
    footprint: 'SYN-FP',
    name: `SYN-${designator}`,
    manufacturer: 'SYNTHETIC',
    manufacturerPart: `SYN-${designator}`,
    supplierPart: null,
    addIntoBom: true,
    props: {},
    pads,
    ...(extra || {}),
  };
}

function pcbOf(components, extra) {
  return {
    schema: 'jlceda-pcb-topology/1',
    units: { coordinate: 'mil', lineWidth: 'mil', rules: 'mm' },
    layers: [
      { id: 1, name: 'Top Layer', type: 'SIGNAL' },
      { id: 2, name: 'Bottom Layer', type: 'SIGNAL' },
    ],
    rules: { name: 'SYN', config: null, error: null },
    components,
    tracks: [],
    polylines: [],
    vias: [],
    freePads: [],
    pours: [],
    outline: { layerId: 11, layerName: 'Board Outline Layer', primitives: [], bbox: null },
    netLengths: {},
    ...(extra || {}),
  };
}

// ---------- 单位换算 ----------
test('mil ↔ mm 换算：1000 mil 恰为 25.4 mm', () => {
  assert.strictEqual(milToMm(1000), 25.4);
  assert.strictEqual(mmToMil(25.4), 1000);
  // 往返一致，避免累计误差
  assert.ok(Math.abs(mmToMil(milToMm(123.456)) - 123.456) < 1e-9);
});

test('非数值输入返回 null，不返回 NaN', () => {
  assert.strictEqual(milToMm(null), null);
  assert.strictEqual(milToMm(undefined), null);
  assert.strictEqual(milToMm('10'), null);
  assert.strictEqual(mmToMil(NaN), null);
});

// ---------- 距离 ----------
test('两点距离按欧氏距离算', () => {
  assert.strictEqual(dist({ x: 0, y: 0 }, { x: 3, y: 4 }), 5);
});

test('缺坐标时距离返回 null，不返回 0', () => {
  // 返回 0 会被误读成「贴在一起」，那是漏报方向的错
  assert.strictEqual(dist({ x: 0, y: 0 }, { x: null, y: 0 }), null);
  assert.strictEqual(dist(null, { x: 1, y: 1 }), null);
});

// ---------- 焊盘包围盒 ----------
test('未旋转焊盘的包围盒以中心为原点、宽高各半', () => {
  const b = padBox(pad('C1', '1', '3V3', 100, 200, { pad: ['RECT', 40, 20, 0] }));
  assert.strictEqual(b.left, 80);
  assert.strictEqual(b.right, 120);
  assert.strictEqual(b.top, 190);
  assert.strictEqual(b.bottom, 210);
  assert.strictEqual(b.approximate, false);
});

test('旋转 90° 的焊盘宽高互换', () => {
  const b = padBox(pad('C1', '1', '3V3', 0, 0, { pad: ['RECT', 40, 20, 0], rotation: 90 }));
  assert.ok(Math.abs(b.width - 20) < 1e-9);
  assert.ok(Math.abs(b.height - 40) < 1e-9);
  assert.strictEqual(b.approximate, false);
});

test('非 90° 倍数旋转标记 approximate，且外接矩形不小于真实外形', () => {
  const b = padBox(pad('C1', '1', '3V3', 0, 0, { pad: ['RECT', 40, 20, 0], rotation: 45 }));
  assert.strictEqual(b.approximate, true);
  // 外接矩形必须包住原矩形，故宽高都不小于较短边
  assert.ok(b.width >= 20 && b.height >= 20);
});

test('焊盘缺 pad 形状时退化为一个点，不抛错', () => {
  const b = padBox(pad('C1', '1', '3V3', 10, 10, { pad: null }));
  assert.strictEqual(b.width, 0);
  assert.strictEqual(b.height, 0);
  assert.strictEqual(b.left, 10);
});

test('焊盘缺坐标时返回 null', () => {
  assert.strictEqual(padBox({ x: null, y: 0, pad: ['RECT', 10, 10] }), null);
});

// ---------- 包围盒运算 ----------
test('unionBox 取全部焊盘的外接矩形', () => {
  const b = unionBox([
    padBox(pad('U1', '1', 'A', 0, 0)),
    padBox(pad('U1', '2', 'B', 100, 50)),
  ]);
  assert.strictEqual(b.left, -20);
  assert.strictEqual(b.right, 120);
  assert.strictEqual(b.top, -20);
  assert.strictEqual(b.bottom, 70);
});

test('unionBox 遇到空数组返回 null，而不是全 0', () => {
  // 全 0 的包围盒会被当成「板子左上角有个器件」
  assert.strictEqual(unionBox([]), null);
  assert.strictEqual(unionBox([null, null]), null);
});

test('boxGap：Y 轴向下也给出正确间距', () => {
  const a = { left: 0, right: 10, top: 0, bottom: 10 };
  const b = { left: 20, right: 30, top: 0, bottom: 10 };
  assert.strictEqual(boxGap(a, b), 10);
  // Y 轴向下：top 大的是更靠下的边
  const c = { left: 0, right: 10, top: 30, bottom: 40 };
  assert.strictEqual(boxGap(a, c), 20);
});

test('boxGap：相交或包含时为 0', () => {
  const a = { left: 0, right: 100, top: 0, bottom: 100 };
  const b = { left: 10, right: 20, top: 10, bottom: 20 };
  assert.strictEqual(boxGap(a, b), 0);
});

test('boxInside：完全在内为 true，越界为 false，带余量时收紧', () => {
  const board = { left: 0, right: 1000, top: 0, bottom: 1000 };
  const inside = { left: 100, right: 200, top: 100, bottom: 200 };
  const edge = { left: 0, right: 50, top: 100, bottom: 200 };
  assert.strictEqual(boxInside(inside, board, 0), true);
  assert.strictEqual(boxInside(edge, board, 0), true);
  assert.strictEqual(boxInside(edge, board, 10), false);
});

// ---------- 索引 ----------
test('索引：按位号、按网络查焊盘', () => {
  const idx = buildPcbIndex(
    pcbOf([
      comp('U1', [pad('U1', '1', '3V3', 0, 0), pad('U1', '2', 'GND', 50, 0)]),
      comp('C1', [pad('C1', '1', '3V3', 100, 0), pad('C1', '2', 'GND', 100, 50)]),
    ])
  );
  assert.strictEqual(idx.padsByDes.get('U1').length, 2);
  assert.strictEqual(idx.padsByNet.get('3V3').length, 2);
  assert.strictEqual(idx.compsByNet.get('3V3').size, 2);
  // 焊盘条目带上位号，否则按网络查出来不知道是谁的
  assert.strictEqual(idx.padsByNet.get('3V3')[0].designator, 'U1');
});

test('索引：padsOf 支持按网络过滤', () => {
  const idx = buildPcbIndex(
    pcbOf([comp('U1', [pad('U1', '1', '3V3', 0, 0), pad('U1', '2', 'GND', 50, 0)])])
  );
  assert.strictEqual(idx.padsOf('U1', '3V3').length, 1);
  assert.strictEqual(idx.padsOf('U1', 'GND').length, 1);
  assert.strictEqual(idx.padsOf('U1', 'NOPE').length, 0);
  assert.strictEqual(idx.padsOf('NOPE').length, 0);
});

test('索引：无网络焊盘不进网络索引', () => {
  const idx = buildPcbIndex(
    pcbOf([comp('U1', [pad('U1', '1', null, 0, 0), pad('U1', '2', 'GND', 50, 0)])])
  );
  assert.strictEqual(idx.padsByNet.has(null), false);
  assert.strictEqual(idx.padsByDes.get('U1').length, 2);
});

test('索引：走线、过孔、自由焊盘按网络聚合', () => {
  const idx = buildPcbIndex(
    pcbOf([], {
      tracks: [
        { primitiveId: 't1', net: '3V3', lineWidth: 10 },
        { primitiveId: 't2', net: '3V3', lineWidth: 20 },
        { primitiveId: 't3', net: 'GND', lineWidth: 10 },
        { primitiveId: 't4', net: null, lineWidth: 10 },
      ],
      vias: [{ primitiveId: 'v1', net: '3V3', holeDiameter: 12, diameter: 24 }],
      freePads: [{ primitiveId: 'f1', net: '3V3', padNumber: '1' }],
    })
  );
  assert.strictEqual(idx.tracksByNet.get('3V3').length, 2);
  assert.strictEqual(idx.tracksByNet.has(null), false);
  assert.strictEqual(idx.viasByNet.get('3V3').length, 1);
  assert.strictEqual(idx.freePadsByNet.get('3V3').length, 1);
});

test('索引：compBox 由全部焊盘推得', () => {
  const idx = buildPcbIndex(
    pcbOf([comp('U1', [pad('U1', '1', 'A', 0, 0), pad('U1', '2', 'B', 100, 0)])])
  );
  const b = idx.compBox('U1');
  assert.strictEqual(b.left, -20);
  assert.strictEqual(b.right, 120);
  assert.strictEqual(idx.compBox('NOPE'), null);
});

// ---------- 工艺边界抽取 ----------
// 下面这段配置取自真实工程「JLCPCB Capability(Two Layers Board)」的实测结构。
const REAL_RULES = {
  name: 'JLCPCB Capability(Two Layers Board)',
  config: {
    Spacing: {
      'Safe Spacing': {
        copperThickness1oz: {
          column: ['Track', 'SMD Pad'],
          row: ['Track', 'SMD Pad'],
          table: [[0.102], [0.152, 0.152]],
          unit: 'mm',
          isSetDefault: true,
        },
        copperThickness2oz: {
          column: ['Track'],
          row: ['Track'],
          table: [[0.203]],
          unit: 'mm',
          isSetDefault: false,
        },
      },
      'Other Spacing': {
        otherClearance: {
          form: { device2device: 0, thru2Smd: 0, hole2Hole: 0.3 },
          unit: 'mm',
        },
      },
    },
    Expansion: {
      'Solder Mask Expansion': {
        solderMaskExpansion: {
          form: {
            padToplayerExpansion: 0.051,
            // 实测值：unit 标 mm，但 -25.4 当 mm 讲不通，必须被排除
            testPointToplayerExpansion: -25.4,
          },
          unit: 'mm',
        },
      },
    },
    Physics: {
      Track: {
        copperThickness1oz: {
          form: { strokeWidthDefault: 0.254, strokeWidthMax: 2.54, strokeWidthMin: 0.127 },
          unit: 'mm',
          isSetDefault: true,
        },
        copperThickness2oz: {
          form: { strokeWidthDefault: 0.254, strokeWidthMax: 2.54, strokeWidthMin: 0.203 },
          unit: 'mm',
          isSetDefault: false,
        },
      },
      'Via Size': {
        viaSize: {
          form: {
            viaInnerdiameterDefault: 0.305,
            viaInnerdiameterMax: 6.3,
            viaInnerdiameterMin: 0.3,
            viaOuterdiameterDefault: 0.61,
            viaOuterdiameterMax: 10,
            viaOuterdiameterMin: 0.5,
          },
          unit: 'mm',
        },
      },
      'Differential Pair': {
        differentialPair: {
          form: {
            differentailPairLenTolerMax: 0.254,
            differentailPairSpacingDefault: 0.152,
            differentailPairSpacingMin: 0.152,
            strokeWidthDefault: 0.254,
            strokeWidthMax: 2.54,
            strokeWidthMin: 0.127,
          },
          unit: 'mm',
        },
      },
    },
  },
};

test('工艺边界：线宽取默认铜厚分支（isSetDefault）', () => {
  const p = extractProcessLimits(REAL_RULES);
  assert.strictEqual(p.available, true);
  assert.strictEqual(p.track.copper, 'copperThickness1oz');
  assert.strictEqual(p.track.min.value, 0.127);
  assert.strictEqual(p.track.max.value, 2.54);
  assert.strictEqual(p.track.min.suspicious, false);
});

test('工艺边界：没有 isSetDefault 时退回 copperThickness1oz', () => {
  const r = JSON.parse(JSON.stringify(REAL_RULES));
  delete r.config.Physics.Track.copperThickness1oz.isSetDefault;
  const p = extractProcessLimits(r);
  assert.strictEqual(p.track.copper, 'copperThickness1oz');
});

test('工艺边界：过孔内外径抽取正确', () => {
  const p = extractProcessLimits(REAL_RULES);
  assert.strictEqual(p.via.innerMin.value, 0.3);
  assert.strictEqual(p.via.outerMin.value, 0.5);
  assert.strictEqual(p.via.outerMax.value, 10);
});

test('工艺边界：差分对等长公差与间距抽取正确', () => {
  const p = extractProcessLimits(REAL_RULES);
  assert.strictEqual(p.diffPair.lengthTolerance.value, 0.254);
  assert.strictEqual(p.diffPair.spacingMin.value, 0.152);
});

test('工艺边界：安全间距矩阵取 Track×Track', () => {
  const p = extractProcessLimits(REAL_RULES);
  assert.strictEqual(p.safeSpacing.trackToTrack.value, 0.102);
  assert.strictEqual(p.safeSpacing.copper, 'copperThickness1oz');
});

test('工艺边界：孔间距抽取正确', () => {
  const p = extractProcessLimits(REAL_RULES);
  assert.strictEqual(p.holeToHole.value, 0.3);
  assert.strictEqual(p.holeToHole.suspicious, false);
});

test('量级校验：讲不通的值被标记并排除，且留下可核验的警告', () => {
  const p = extractProcessLimits(REAL_RULES);
  // -25.4 mm 的阻焊扩张不可能：必须标记 suspicious，且不得被当成可用值
  assert.strictEqual(p.solderMask.testPointToplayerExpansion.suspicious, true);
  assert.strictEqual(usableLimit(p.solderMask.testPointToplayerExpansion), null);
  // 同一组里合理的值必须照常可用
  assert.strictEqual(p.solderMask.padToplayerExpansion.suspicious, false);
  assert.strictEqual(usableLimit(p.solderMask.padToplayerExpansion), 0.051);
  // 排除原因必须写进 warnings，评审能看到「为什么没用它」
  const all = p.warnings.join(' | ');
  assert.ok(all.includes('-25.4'), `warnings 应说明被排除的值，实际: ${all}`);
  assert.ok(all.includes('超出合理区间'), 'warnings 应给出排除理由');
});

test('usableLimit：可疑值与非数值一律返回 null', () => {
  assert.strictEqual(usableLimit({ value: 0.127, suspicious: false, reason: null }), 0.127);
  assert.strictEqual(usableLimit({ value: -25.4, suspicious: true, reason: 'x' }), null);
  assert.strictEqual(usableLimit({ value: null, suspicious: true, reason: 'not-a-number' }), null);
  assert.strictEqual(usableLimit(null), null);
  assert.strictEqual(usableLimit(undefined), null);
});

test('工艺边界：缺配置时不适用，并给出警告而不是抛错', () => {
  const p = extractProcessLimits(null);
  assert.strictEqual(p.available, false);
  assert.ok(p.warnings.length > 0);
  const p2 = extractProcessLimits({ name: 'x', config: null });
  assert.strictEqual(p2.available, false);
});

// ---------- 汇总 ----------
console.log('');
console.log(`断言 ${passed} 条通过，${failures.length} 条失败`);
if (failures.length) {
  for (const f of failures) console.log(`  - ${f.name}: ${f.message}`);
  process.exit(1);
}
console.log('PCB 索引层自检全部通过');
