'use strict';

// 规则 6：工艺边界余量（process_margin）
//
// 判定对象：PCB 上实际的几何尺寸，与**工程自己的 DRC 工艺规则配置**之间的余量。
//
// 【为什么这条规则值得单独做】
// DRC 只回答「合不合规」，不回答「余量还剩多少」。
// 一条线宽恰好等于工艺下限、间隙恰好等于工艺下限的板子，DRC 全绿，
// 但没有任何余量 —— 厂线稍有波动就整批报废。投板前真正该被看见的是余量，不是合规。
//
// 【工艺参数一律读工程配置，绝不硬编码】
// 限值全部来自 pcb_topology.json 里工程当前的 DRC 规则配置
// （extractProcessLimits 已做量级校验，讲不通的值不进判定）。
// 工程换一套嘉立创工艺规则，结论就跟着变 —— 这与「硬编码芯片档案」类做法是两回事。
//
// 【三档结论，证据等级由证据模型结构性决定】
//   violation    实测 + 量化不确定度仍低于限值 → 证据全 verified → confirmed
//   on_limit     实测与限值之差小于坐标导出精度，踩线与越限不可分 → insufficient_evidence
//   thin_margin  满足限值但余量低于经验比例 → 阈值是 inferred → insufficient_evidence
// 「余量低于多少算不足」是工程经验值，不是手册参数，也不是 DRC 配置里的字段，
// 因此它固定以 inferred 等级入链，weakestLevel 必然低于 extracted ——
// 结论等级是被证据模型挡住的，不是靠调用方自觉。
//
// 【量化不确定度：为什么必须建模】
// 2026-12-25 在光魔方控制板（81 器件 / 494 走线）上实测：
// Top 层 +3V3 与 AD0 之间有 3 对走线，算出的间隙是 0.101999 mm，工艺限值 0.102 mm，
// 相对差 -0.001%。而导出坐标按 **1e-4 mil** 存储（实测：全部走线坐标落在 1e-4 mil 网格上，
// 最大偏差 3.7e-13 mil）。间隙由 4 个坐标算出，量化误差上界约 2e-4 mil ≈ 5e-6 mm ——
// 比这个差值大一个量级。也就是说：**这 3 对是设计者贴着工艺下限画的零余量踩线，
// 不是越限**。把它判成越限就是误报，而误报会让人不再相信报告。
// 因此本规则给每个几何量带一个量化不确定度，只有「实测 + 不确定度仍低于限值」才判越限。
//
// 【三道防误报闸】
//   1. 内层走线一律不判。工艺配置里的铜厚分支（1oz / 2oz）只对应外层，
//      内层的铜厚与限值无法从工程配置确认，拿外层限值判内层就是拿错标准。
//      实测该板工艺配置名为 "JLCPCB Capability(Two Layers Board)"，
//      而板上确有 Inner1 走线 25 条、Inner1/Inner2 覆铜 —— 正是这种情形。
//   2. 走线铜皮按**区间**建模，不假设导出里没有的连接样式。
//      端头样式（平头 / 圆头）、拐角连接样式（圆角 / 斜切 / 斜接）与 miter limit，
//      导出里一个字段都没有 —— 而它们恰好决定间隙：同一对走线，圆头与斜接算出来的间隙
//      能差出一个限值。2026-12-25 实测该板 65 对间隙小于 4 倍限值的走线对，
//      最近点**全部**落在端点处（「内部-内部」0 对），也就是说端头模型不是边缘情形而是常态。
//      因此每条走线的铜皮只给区间：
//        最小铜皮 = 中心线矩形（平头端点，拐角不做任何连接）  → 间隙上界 U
//        最大铜皮 = 胶囊（圆头端点）∪ 拐角斜接四边形          → 间隙下界 L
//      实际铜皮必然落在两者之间：连接样式与端头只会加铜、不会减铜（平头 ⊆ 圆头 ⊆ 斜切 ⊆ 斜接）。
//      结论只用区间两端 —— U 越限才判越限，L 满足才算满足，区间跨过限值一律报依据不足。
//      于是 **confirmed 的越限结论不依赖任何未导出的建模假设**，代价只是多报几条依据不足。
//      （这条闸门是本规则最重要的一处：第一版把圆头当成实际铜皮的子集、判成「间隙下界」，
//        方向正好写反 —— 圆头既不是上界也不是下界，斜接拐角比圆头并集更外延。）
//   3. SLOT（槽孔）按区间算术。槽孔是矩形，导出只有宽高没有方向，
//      因此用包围圆（外延上界）给间隙下界、内切圆给间隙上界：
//      下界满足即满足；上界都越限才判越限；两者之间报依据不足。
//      方向是保守的 —— 只会多报依据不足，不会假报越限。
//
// 【覆盖范围如实说明】
// 焊盘间距**不做**：焊盘形状（RECT / ELLIPSE / 多边形 + 旋转）用外接矩形近似会**高估**焊盘、
// 低估间隙，从而假报越限。方向不保守，因此宁可不做，也不拿近似值下结论。
// 电气折线（Polyline）与覆铜（Pour）不参与间距比较 —— 导出里只有包围盒与边框，
// 拿它们算间距同样是拿近似值下结论。这两项都写进 coverage.notCovered。

const { makeEvidence, toReportEvidence, weakestLevel, canSupportConfirmed } = require('../evidence');
const { extractProcessLimits, usableLimit, milToMm } = require('../pcb');

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

// ---------- 量化不确定度 ----------
//
// pcb_topology.json 的坐标按 1e-4 mil 存储（2026-12-25 实测：494 条走线的全部坐标
// 落在 1e-4 mil 网格上，最大偏差 3.7e-13 mil）。单个坐标的舍入误差上界是半个步长，
// 一个间隙最多涉及 4 个坐标，因此不确定度取 4 × 0.5e-4 mil。
const COORD_QUANT_MIL = 1e-4;
const COORD_UNC_MIL = 4 * (COORD_QUANT_MIL / 2);

// 线宽与孔径是图元属性值（实测为整数 mil：10 / 15 / 20 / 30 与 12 / 24），不带坐标舍入误差。

// ---------- 经验阈值 ----------
//
// 余量低于该比例视为「余量不足」。**这是工程经验值**，不是手册参数，
// 也不是 DRC 配置里的字段 —— 因此固定以 inferred 等级入链。
const MARGIN_RATIO = 0.1;

const THRESHOLD_SOURCE = '工程经验值（非器件手册参数，也不是工程 DRC 配置里的字段）';
const QUANT_SOURCE = 'pcb_topology.json 导出坐标的存储精度（实测按 1e-4 mil 量化）';

// 方向夹角余弦达到该值视为平行。平行走线的间隙与端头模型无关，可直接判余量。
const PARALLEL_COS = 0.999;

// 间距预筛的放宽倍数。
//
// 包围盒间距是实际间隙的下界，因此「下界 > 阈值」的对不必细算。
// 阈值取限值的 SPREAD 倍：余量超过 (SPREAD-1) 倍的对既不会报出、也不值得逐对记录，
// 放进来只会把 cleared 刷成几千条「余量 1000%」。
// 预筛只影响性能与报告详略，**不影响任何一条结论** —— 被跳过的对余量远超阈值。
const SPREAD = 4;

// ---------- 几何 ----------
// 线段到线段的最小距离，同时返回最近点各自在线段上的参数 t / s（0..1）。
// 参数用来判断「最近点是否落在两条线段内部」—— 落在内部时间隙与端头模型无关，
// 是精确值；落在端点处时端头形状（圆头 / 平头 / 斜接）才会影响结果。
function segDistInfo(ax, ay, bx, by, cx, cy, dx, dy) {
  const cross = (ux, uy, vx, vy) => ux * vy - uy * vx;
  const d1 = cross(dx - cx, dy - cy, ax - cx, ay - cy);
  const d2 = cross(dx - cx, dy - cy, bx - cx, by - cy);
  const d3 = cross(bx - ax, by - ay, cx - ax, cy - ay);
  const d4 = cross(bx - ax, by - ay, dx - ax, dy - ay);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) {
    return { d: 0, t: 0.5, s: 0.5, intersect: true };
  }
  const proj = (px, py, qx, qy, rx, ry) => {
    const vx = rx - qx;
    const vy = ry - qy;
    const wx = px - qx;
    const wy = py - qy;
    const c2 = vx * vx + vy * vy;
    if (c2 === 0) return 0;
    return Math.max(0, Math.min(1, (vx * wx + vy * wy) / c2));
  };
  const at = (px, py, qx, qy, rx, ry) => {
    const t = proj(px, py, qx, qy, rx, ry);
    return { d: Math.hypot(px - (qx + t * (rx - qx)), py - (qy + t * (ry - qy))), t };
  };
  const c1 = at(ax, ay, cx, cy, dx, dy);
  const c2 = at(bx, by, cx, cy, dx, dy);
  const c3 = at(cx, cy, ax, ay, bx, by);
  const c4 = at(dx, dy, ax, ay, bx, by);
  const all = [
    { d: c1.d, t: 0, s: c1.t },
    { d: c2.d, t: 1, s: c2.t },
    { d: c3.d, t: c3.t, s: 0 },
    { d: c4.d, t: c4.t, s: 1 },
  ].sort((x, y) => x.d - y.d);
  return { d: all[0].d, t: all[0].t, s: all[0].s, intersect: false };
}

function segDist(ax, ay, bx, by, cx, cy, dx, dy) {
  return segDistInfo(ax, ay, bx, by, cx, cy, dx, dy).d;
}

// 点到线段的最小距离。
function pointSegDist(px, py, ax, ay, bx, by) {
  const vx = bx - ax;
  const vy = by - ay;
  const wx = px - ax;
  const wy = py - ay;
  const c1 = vx * wx + vy * wy;
  if (c1 <= 0) return Math.hypot(px - ax, py - ay);
  const c2 = vx * vx + vy * vy;
  if (c2 <= c1) return Math.hypot(px - bx, py - by);
  const t = c1 / c2;
  return Math.hypot(px - (ax + t * vx), py - (ay + t * vy));
}

// 平行走线的间隙与端头模型无关；零长走线退化成一个圆，也没有端头方向问题。
function isParallel(a, b) {
  const ux = a.endX - a.startX;
  const uy = a.endY - a.startY;
  const vx = b.endX - b.startX;
  const vy = b.endY - b.startY;
  const lu = Math.hypot(ux, uy);
  const lv = Math.hypot(vx, vy);
  if (lu === 0 || lv === 0) return true;
  return Math.abs((ux * vx + uy * vy) / (lu * lv)) >= PARALLEL_COS;
}

// 两条平行线段在公共方向上的投影重叠长度（mil）。
// 平行且投影重叠时，最小距离是两条中心线的垂直距离，最近点落在两条线段内部，
// 与端头形状无关；重叠为 0 时最近点必然落在端点，端头形状才影响间隙。
function parallelOverlap(a, b) {
  const ux = a.endX - a.startX;
  const uy = a.endY - a.startY;
  const lu = Math.hypot(ux, uy);
  if (lu === 0) return 0;
  const dx = ux / lu;
  const dy = uy / lu;
  const pb0 = (b.startX - a.startX) * dx + (b.startY - a.startY) * dy;
  const pb1 = (b.endX - a.startX) * dx + (b.endY - a.startY) * dy;
  const lo = Math.max(0, Math.min(pb0, pb1));
  const hi = Math.min(lu, Math.max(pb0, pb1));
  return Math.max(0, hi - lo);
}

// ---------- 拐角识别与斜接区域 ----------
//
// 【拐角怎么认】
// 两条同网络同层的线段在公共顶点相接，但导出坐标在公共顶点上**并不保证相等**。
// 2026-12-25 实测：938 个外层走线端点里只有 718 个与另一条走线的端点精确重合（< 2e-4 mil），
// 其余的最近距离落在 0.0014 / 0.22 / 0.67 / 1.07 mil … 一直到十几 mil；
// 而 2–12 mil 那一段绝大多数是蛇形线相邻的两条腿（459 对里只有 3 对真是拐角）。
// 所以判据既不能是「端点相等」（会漏掉 436 个真实拐角），也不能是「端点够近」
// （会把蛇形线相邻腿当成拐角 —— 实测造出 130 个夹角接近 0° 的假尖角，尖端距离算到无穷大）。
// 本规则用几何判据：**两条中心线的交点 V 同时贴近两个端点**（|V−E| ≤ JOIN_TAU_MIL）。
// 交点就是几何上正确的拐角顶点；导出端点与它的偏差按 pad 膨胀进斜接区域，
// 于是「顶点到底在哪」这点不确定也不会让下界失守。
//
// 【斜接区域是四边形，不是圆盘】
// 斜接连接区域 = 两条走线的平头端面与两条外侧边线围成的四边形 V → A_out → T → B_out，
// T 是两条外侧边线的交点，|VT| = h / sin(θ/2)。
// 不用「以 V 为心、r 为半径的圆盘」：圆盘是四边形的超集，尖角处会外延出几百 mil 的假铜皮
// （实测 2.73° 拐角的圆盘半径 420 mil），把远在 1.6 mm 外的走线也拖进依据不足。
//
// 【尖角不截断】
// θ < 29° 时尖端距离超过 4 倍半宽（相当于 miter limit 4），任何渲染器都会在这里截断成斜切，
// 但导出里拿不到 limit —— 截断就是假设，所以本规则**不截断**。
// 代价是：涉及这种尖角的走线对一律报依据不足，并在结论里点明是哪个拐角、尖端有多远。
const JOIN_TAU_MIL = 2;
const JOIN_PREFILTER_MIL = 12;
const COLLINEAR_DEG = 1;
const STRAIGHT_DEG = 176;
const SHARP_TIP_RATIO = 4;

function lineIntersect(a, b) {
  const r1x = a.bx - a.ax;
  const r1y = a.by - a.ay;
  const r2x = b.bx - b.ax;
  const r2y = b.by - b.ay;
  const den = r1x * r2y - r1y * r2x;
  if (Math.abs(den) < 1e-12) return null;
  const t = ((b.ax - a.ax) * r2y - (b.ay - a.ay) * r2x) / den;
  return { x: a.ax + t * r1x, y: a.ay + t * r1y };
}

// 走线的最小铜皮：中心线矩形（平头端点）。
function rectOf(t) {
  const h = t.lineWidth / 2;
  const dx = t.endX - t.startX;
  const dy = t.endY - t.startY;
  const len = Math.hypot(dx, dy);
  if (len === 0) {
    return [
      [t.startX - h, t.startY - h],
      [t.startX + h, t.startY - h],
      [t.startX + h, t.startY + h],
      [t.startX - h, t.startY + h],
    ];
  }
  const nx = (-dy / len) * h;
  const ny = (dx / len) * h;
  return [
    [t.startX + nx, t.startY + ny],
    [t.endX + nx, t.endY + ny],
    [t.endX - nx, t.endY - ny],
    [t.startX - nx, t.startY - ny],
  ];
}

// 凸多边形包含测试（顶点按同一绕向给出）。
function pointInConvex(poly, px, py) {
  let sign = 0;
  for (let i = 0; i < poly.length; i++) {
    const [x1, y1] = poly[i];
    const [x2, y2] = poly[(i + 1) % poly.length];
    const cr = (x2 - x1) * (py - y1) - (y2 - y1) * (px - x1);
    if (Math.abs(cr) < 1e-12) continue;
    const s = cr > 0 ? 1 : -1;
    if (sign === 0) sign = s;
    else if (s !== sign) return false;
  }
  return true;
}

function polySegDist(poly, ax, ay, bx, by) {
  if (pointInConvex(poly, ax, ay) || pointInConvex(poly, bx, by)) return 0;
  let m = Infinity;
  for (let i = 0; i < poly.length; i++) {
    const [x1, y1] = poly[i];
    const [x2, y2] = poly[(i + 1) % poly.length];
    const d = segDist(x1, y1, x2, y2, ax, ay, bx, by);
    if (d < m) m = d;
  }
  return m;
}

function polyPointDist(poly, px, py) {
  if (pointInConvex(poly, px, py)) return 0;
  let m = Infinity;
  for (let i = 0; i < poly.length; i++) {
    const [x1, y1] = poly[i];
    const [x2, y2] = poly[(i + 1) % poly.length];
    const d = pointSegDist(px, py, x1, y1, x2, y2);
    if (d < m) m = d;
  }
  return m;
}

function polyPolyDist(p, q) {
  for (const [x, y] of p) if (pointInConvex(q, x, y)) return 0;
  for (const [x, y] of q) if (pointInConvex(p, x, y)) return 0;
  let m = Infinity;
  for (let i = 0; i < p.length; i++) {
    const [x1, y1] = p[i];
    const [x2, y2] = p[(i + 1) % p.length];
    for (let j = 0; j < q.length; j++) {
      const [x3, y3] = q[j];
      const [x4, y4] = q[(j + 1) % q.length];
      const d = segDist(x1, y1, x2, y2, x3, y3, x4, y4);
      if (d < m) m = d;
    }
  }
  return m;
}

function polyBox(poly, pad) {
  let left = Infinity;
  let right = -Infinity;
  let top = Infinity;
  let bottom = -Infinity;
  for (const [x, y] of poly) {
    if (x - pad < left) left = x - pad;
    if (x + pad > right) right = x + pad;
    if (y - pad < top) top = y - pad;
    if (y + pad > bottom) bottom = y + pad;
  }
  return { left, right, top, bottom };
}

// 收集每条走线两端拐角的斜接区域。
// 返回 { map: Map<primitiveId, [join]>, stats }。
//   join = { poly, box, pad, angleDeg, tip, w, sharp }
//     pad        顶点位置不确定度（导出端点到中心线交点的最大偏差）
//     tip        斜接尖端到顶点的距离（mil）
//     sharp      尖端超过 SHARP_TIP_RATIO 倍半宽 —— 真实渲染器必然已截断，但导出无 limit
function buildJoins(tracks) {
  const ends = [];
  for (const t of tracks) {
    ends.push({ t, x: t.startX, y: t.startY, fromStart: true });
    ends.push({ t, x: t.endX, y: t.endY, fromStart: false });
  }
  // 端点按 JOIN_PREFILTER_MIL 分桶：真实大板上端点可达数万个，两两比较跑不动。
  const buckets = new Map();
  for (const e of ends) {
    const k = `${Math.floor(e.x / JOIN_PREFILTER_MIL)},${Math.floor(e.y / JOIN_PREFILTER_MIL)}`;
    if (!buckets.has(k)) buckets.set(k, []);
    buckets.get(k).push(e);
  }

  const map = new Map();
  const stats = { corners: 0, collinearSkipped: 0, sharp: 0, maxTipMil: 0 };
  const add = (id, j) => {
    if (!map.has(id)) map.set(id, []);
    map.get(id).push(j);
  };

  for (const e of ends) {
    const gx = Math.floor(e.x / JOIN_PREFILTER_MIL);
    const gy = Math.floor(e.y / JOIN_PREFILTER_MIL);
    for (let ix = gx - 1; ix <= gx + 1; ix++) {
      for (let iy = gy - 1; iy <= gy + 1; iy++) {
        const list = buckets.get(`${ix},${iy}`);
        if (!list) continue;
        for (const f of list) {
          const A = e;
          const B = f;
          if (A.t.primitiveId >= B.t.primitiveId) continue; // 每对只处理一次
          if (A.t.net !== B.t.net || A.t.layer !== B.t.layer) continue;
          if (Math.hypot(A.x - B.x, A.y - B.y) > JOIN_PREFILTER_MIL) continue;
          const V = lineIntersect(
            { ax: A.t.startX, ay: A.t.startY, bx: A.t.endX, by: A.t.endY },
            { ax: B.t.startX, ay: B.t.startY, bx: B.t.endX, by: B.t.endY }
          );
          if (!V) continue;
          const dA = Math.hypot(V.x - A.x, V.y - A.y);
          const dB = Math.hypot(V.x - B.x, V.y - B.y);
          if (dA > JOIN_TAU_MIL || dB > JOIN_TAU_MIL) continue;

          const ux = A.fromStart ? A.t.endX - A.x : A.t.startX - A.x;
          const uy = A.fromStart ? A.t.endY - A.y : A.t.startY - A.y;
          const vx = B.fromStart ? B.t.endX - B.x : B.t.startX - B.x;
          const vy = B.fromStart ? B.t.endY - B.y : B.t.startY - B.y;
          const lu = Math.hypot(ux, uy);
          const lv = Math.hypot(vx, vy);
          if (lu === 0 || lv === 0) continue;
          const cosv = Math.max(-1, Math.min(1, (ux * vx + uy * vy) / (lu * lv)));
          const theta = Math.acos(cosv);
          const angleDeg = (theta * 180) / Math.PI;
          if (angleDeg >= STRAIGHT_DEG) continue;
          // 夹角接近 0° 是共线重叠（两条走线从同一点朝同一方向叠在一起），
          // 不存在需要填充的外侧缺口，按两条独立胶囊处理。
          if (angleDeg < COLLINEAR_DEG) {
            stats.collinearSkipped++;
            continue;
          }

          const w = Math.max(A.t.lineWidth, B.t.lineWidth);
          const h = w / 2;
          const tip = h / Math.sin(theta / 2);
          const u = [ux / lu, uy / lu];
          const v = [vx / lv, vy / lv];
          const bx = -(u[0] + v[0]);
          const by = -(u[1] + v[1]);
          const bl = Math.hypot(bx, by);
          if (bl < 1e-12) continue;
          const o = [bx / bl, by / bl]; // 外侧角平分线方向
          const outerNormal = (d) => {
            const n1 = [-d[1], d[0]];
            const n2 = [d[1], -d[0]];
            return n1[0] * o[0] + n1[1] * o[1] > 0 ? n1 : n2;
          };
          const nA = outerNormal(u);
          const nB = outerNormal(v);
          const pad = Math.max(dA, dB);
          const poly = [
            [V.x, V.y],
            [V.x + h * nA[0], V.y + h * nA[1]],
            [V.x + tip * o[0], V.y + tip * o[1]],
            [V.x + h * nB[0], V.y + h * nB[1]],
          ];
          const join = {
            poly,
            box: polyBox(poly, pad),
            pad,
            angleDeg,
            tip,
            w,
            sharp: tip > SHARP_TIP_RATIO * h,
          };
          add(A.t.primitiveId, join);
          add(B.t.primitiveId, join);
          stats.corners++;
          if (join.sharp) stats.sharp++;
          if (tip > stats.maxTipMil) stats.maxTipMil = tip;
        }
      }
    }
  }
  return { map, stats };
}

// 在网格里查包围盒外扩 q 之后覆盖到的所有对象下标。
function queryGrid(map, box, q, cell) {
  const out = new Set();
  const x0 = Math.floor((Math.min(box.left, box.right) - q) / cell);
  const x1 = Math.floor((Math.max(box.left, box.right) + q) / cell);
  const y0 = Math.floor((Math.min(box.top, box.bottom) - q) / cell);
  const y1 = Math.floor((Math.max(box.top, box.bottom) + q) / cell);
  for (let gx = x0; gx <= x1; gx++) {
    for (let gy = y0; gy <= y1; gy++) {
      const bucket = map.get(`${gx},${gy}`);
      if (bucket) for (const idx of bucket) out.add(idx);
    }
  }
  return out;
}

function trackBox(t) {
  const b = t.bbox;
  if (b && isNum(b.left) && isNum(b.right) && isNum(b.top) && isNum(b.bottom)) {
    return {
      left: Math.min(b.left, b.right),
      right: Math.max(b.left, b.right),
      top: Math.min(b.top, b.bottom),
      bottom: Math.max(b.top, b.bottom),
    };
  }
  const h = t.lineWidth / 2;
  return {
    left: Math.min(t.startX, t.endX) - h,
    right: Math.max(t.startX, t.endX) + h,
    top: Math.min(t.startY, t.endY) - h,
    bottom: Math.max(t.startY, t.endY) + h,
  };
}

function boxGapMil(a, b) {
  const dx = Math.max(0, Math.max(a.left, b.left) - Math.min(a.right, b.right));
  const dy = Math.max(0, Math.max(a.top, b.top) - Math.min(a.bottom, b.bottom));
  return Math.hypot(dx, dy);
}

// 均匀网格：只把包围盒投进覆盖到的格子，同格内的对象才需要比较。
// 间距类检查是 O(n²) 的，真实大板上走线可达上万条，不分桶会直接跑不动。
//
// 【必须先把包围盒外扩 cell 再投格】
// 若按原始包围盒投格，两个包围盒间距 ≤ cell 的对象**可能落在不相邻的格子里**
// （例：cell=16，A 占 [0,10] 落第 0 格，B 占 [20,30] 落第 1 格，间距 10 ≤ 16 却不同格），
// 于是这一对被静默漏掉 —— 网格只保证不漏，是靠外扩换来的。
// 外扩后：间距 ≤ cell 的两个包围盒必然有公共格，因此必然会被比较到。
function gridOf(items, boxOf, cell) {
  const map = new Map();
  items.forEach((it, idx) => {
    const b = boxOf(it);
    if (!b) return;
    const x0 = Math.floor((Math.min(b.left, b.right) - cell) / cell);
    const x1 = Math.floor((Math.max(b.left, b.right) + cell) / cell);
    const y0 = Math.floor((Math.min(b.top, b.bottom) - cell) / cell);
    const y1 = Math.floor((Math.max(b.top, b.bottom) + cell) / cell);
    for (let gx = x0; gx <= x1; gx++) {
      for (let gy = y0; gy <= y1; gy++) {
        const k = `${gx},${gy}`;
        if (!map.has(k)) map.set(k, []);
        map.get(k).push(idx);
      }
    }
  });
  return map;
}

// 遍历网格里每一对（去重），回调 fn(i, j)。
function forEachPair(map, items, fn) {
  const seen = new Set();
  for (const bucket of map.values()) {
    for (let a = 0; a < bucket.length; a++) {
      for (let b = a + 1; b < bucket.length; b++) {
        const i = bucket[a];
        const j = bucket[b];
        const key = i < j ? i * items.length + j : j * items.length + i;
        if (seen.has(key)) continue;
        seen.add(key);
        fn(i, j);
      }
    }
  }
}

// ---------- 层与孔的识别 ----------
function layerKindOf(pcb, prim) {
  const name = prim.layerName;
  if (name) return kindOfName(name);
  const layer = (pcb.layers || []).find((l) => l.id === prim.layer);
  if (!layer) return 'other';
  return kindOfName(layer.name);
}

function kindOfName(name) {
  const n = String(name || '');
  if (/inner|内层|mid\s*\d/i.test(n)) return 'inner';
  if (/^top|^bottom|顶层|底层/i.test(n)) return 'outer';
  return 'other';
}

function isThroughVia(pcb, via) {
  const layer = (pcb.layers || []).find((l) => l.id === via.layerId);
  // 盲孔 / 埋孔只跨部分层，导出里没有层跨度，无法判断它与哪一层的走线相邻。
  // 判不出来就不判，而不是默认它穿透所有层。
  return !!layer && /multi/i.test(layer.name);
}

function holeOf(h) {
  if (!Array.isArray(h)) return null;
  const [kind, a, b] = h;
  if (kind === 'ROUND' && isNum(a) && a > 0) {
    return { shape: 'ROUND', rMax: a / 2, rMin: a / 2, exact: true };
  }
  if (kind === 'SLOT' && isNum(a) && isNum(b) && a > 0 && b > 0) {
    // 槽孔是矩形，导出只有宽高没有方向：包围圆给外延上界，内切圆给外延下界。
    return { shape: 'SLOT', rMax: Math.max(a, b) / 2, rMin: Math.min(a, b) / 2, exact: false };
  }
  return null;
}

// ---------- 工艺限值 ----------
function matrixLimit(safe, a, b) {
  if (!safe || !Array.isArray(safe.rows) || !Array.isArray(safe.columns)) {
    return { value: null, reason: '间距矩阵缺失' };
  }
  const rows = safe.rows;
  const cols = safe.columns;
  // 只用已归一到 mm 的矩阵。
  //
  // 【为什么不能用 safe.table】
  // 2026-12-28 在天空星 ODrive 板上实测：自定义配置的安全间距单位是 **mil**，
  // `tables.1.content` 里 Via×Via 写的是 4（= 4 mil = 0.1016 mm）。
  // 旧实现读原始 table，把 4 mil 当成 4 mm 判，限值被放大 39.4 倍，
  // 于是报出十几条「过孔间距 4.16 mm vs 限值 4 mm，余量薄」的假结论。
  const table = Array.isArray(safe.tableMm) ? safe.tableMm : safe.table;
  if (!Array.isArray(table)) return { value: null, reason: '间距矩阵缺失' };
  const at = (r, c) => (Array.isArray(table[r]) ? table[r][c] : undefined);
  const ia = rows.indexOf(a);
  const ib = rows.indexOf(b);
  const ca = cols.indexOf(a);
  const cb = cols.indexOf(b);
  const cands = [];
  if (ia >= 0 && cb >= 0 && cb <= ia && isNum(at(ia, cb))) cands.push(at(ia, cb));
  if (ib >= 0 && ca >= 0 && ca <= ib && isNum(at(ib, ca))) cands.push(at(ib, ca));
  if (ia >= 0 && ib >= 0) {
    const hi = Math.max(ia, ib);
    const lo = Math.min(ia, ib);
    if (cols.includes(rows[lo]) && isNum(at(hi, lo))) cands.push(at(hi, lo));
  }
  if (!cands.length) return { value: null, reason: `间距矩阵里查不到 ${a} × ${b}` };
  if (Math.max(...cands) - Math.min(...cands) > 1e-9) {
    return {
      value: null,
      reason: `间距矩阵里 ${a} × ${b} 有多个不一致的取值（${cands.join(' / ')}），不猜`,
    };
  }
  return { value: cands[0], reason: null };
}

// ---------- 判定 ----------
// 返回 'violation' | 'on_limit' | 'thin' | 'ok'。
// unc 是量化不确定度：实测值 ± unc 与限值的关系决定档位。
//
// 上下限分开判：尺寸类（线宽、孔径）同时有 min 与 max，两者都可能踩；
// 间距类只有 min。
function judge(actualMm, minMm, maxMm, uncMm) {
  if (minMm !== null && maxMm !== null) {
    // 尺寸类（线宽、孔径）同时有上下限，两端都可能踩。
    if (actualMm + uncMm < minMm) return 'violation';
    if (actualMm - uncMm > maxMm) return 'violation';
    if (actualMm - uncMm < minMm || actualMm + uncMm > maxMm) return 'on_limit';
    if (minMm > 0 && (actualMm - minMm) / minMm < MARGIN_RATIO) return 'thin';
    if (maxMm > 0 && (maxMm - actualMm) / maxMm < MARGIN_RATIO) return 'thin';
    return 'ok';
  }
  if (minMm !== null) {
    if (actualMm + uncMm < minMm) return 'violation';
    if (actualMm - uncMm < minMm) return 'on_limit';
    return minMm > 0 && (actualMm - minMm) / minMm < MARGIN_RATIO ? 'thin' : 'ok';
  }
  if (maxMm !== null) {
    if (actualMm - uncMm > maxMm) return 'violation';
    if (actualMm + uncMm > maxMm) return 'on_limit';
    return maxMm > 0 && (maxMm - actualMm) / maxMm < MARGIN_RATIO ? 'thin' : 'ok';
  }
  return 'ok';
}

// 档位：越限 / 踩线（量化不可分）/ 几何不可判（区间跨限值）/ 余量不足 / 满足
const SEVERITY = { violation: 'high', on_limit: 'medium', ambiguous: 'medium', thin: 'low', ok: null };
const VERDICT_RANK = { violation: 4, on_limit: 3, ambiguous: 2, thin: 1, ok: 0 };

function round(v, n) {
  const k = Math.pow(10, n);
  return Math.round(v * k) / k;
}

// ---------- 主规则 ----------
// ctx: { pcb }（纯 PCB 侧规则，不读原理图）
function checkProcessMargin(ctx) {
  const pcb = ctx.pcb;

  const coverage = {
    applicable: false,
    configName: null,
    copperBranch: null,
    limits: {},
    limitsUnavailable: [],
    warnings: [],
    tracksTotal: 0,
    tracksExamined: 0,
    tracksSkippedDetailMissing: 0,
    tracksSkippedNoGeometry: 0,
    tracksSkippedInnerLayer: 0,
    tracksSkippedUnknownLayer: 0,
    viasTotal: 0,
    viasExamined: 0,
    viasSkippedDetailMissing: 0,
    viasSkippedNoGeometry: 0,
    viasSkippedNotThrough: 0,
    holesTotal: 0,
    holesExamined: 0,
    holesSkippedUnknownShape: 0,
    holesSkippedNoCoord: 0,
    trackPairsCompared: 0,
    trackPairsFromCorner: 0,
    trackPairsParallel: 0,
    trackPairsInexact: 0,
    trackPairsInterior: 0,
    trackPairsCornerAffected: 0,
    trackPairsSharpCornerAffected: 0,
    tracksWithJoins: 0,
    cornerCount: 0,
    cornerSharp: 0,
    cornerCollinearSkipped: 0,
    cornerMaxTipMil: 0,
    trackViaPairsCompared: 0,
    trackViaPairsFromCorner: 0,
    trackViaPairsCornerAffected: 0,
    viaPairsCompared: 0,
    holePairsCompared: 0,
    holePairsInexact: 0,
    violations: 0,
    onLimit: 0,
    ambiguous: 0,
    thinMargin: 0,
    clearedGroups: 0,
    marginRatioThreshold: MARGIN_RATIO,
    spacingPrescreenFactor: SPREAD,
    quantUncertaintyMm: milToMm(COORD_UNC_MIL),
    notCovered: [
      '焊盘间距（外接矩形近似会高估焊盘、低估间隙，可能假报越限）',
      '电气折线 Polyline 与覆铜 Pour 的间距（导出只有包围盒与边框）',
      '板边间距（板框是单个 Region，只取到包围盒）',
      '内层走线（内层铜厚与限值无法从工程配置确认）',
      `间距超过限值 ${SPREAD} 倍的对不逐对记录（预筛只影响性能与报告详略，不影响任何结论）`,
      '走线端头与拐角连接样式（平头 / 圆头 / 圆角 / 斜切 / 斜接）与 miter limit 未导出，' +
        '间距只能给区间；区间跨过限值时一律报依据不足，不判越限也不判满足',
    ],
  };
  const findings = [];
  const checks = [];

  // ---------- 0. 适用性 ----------
  if (!pcb) {
    coverage.skipReason = '案例目录下没有 pcb_topology.json，本规则不适用';
    return { findings, checks, coverage };
  }
  coverage.applicable = true;

  const L = extractProcessLimits(pcb.rules);
  if (!L.available) {
    coverage.skipReason = '工程未导出设计规则配置，工艺边界类检查不适用';
    coverage.warnings.push(...L.warnings);
    return { findings, checks, coverage };
  }
  coverage.configName = L.configName;
  coverage.warnings.push(...L.warnings);

  const uncMm = milToMm(COORD_UNC_MIL);

  // 逐项取限值。取不到就记进 limitsUnavailable —— 静默跳过会让人以为这项查过了。
  const take = (name, entry, label) => {
    const v = usableLimit(entry);
    if (v === null) {
      coverage.limitsUnavailable.push(`${label}（${entry && entry.reason ? entry.reason : '配置里没有该字段'}）`);
      return null;
    }
    coverage.limits[name] = v;
    return v;
  };

  const trackMin = L.track ? take('trackMin', L.track.min, '走线最小线宽') : null;
  const trackMax = L.track ? take('trackMax', L.track.max, '走线最大线宽') : null;
  const viaInnerMin = L.via ? take('viaInnerMin', L.via.innerMin, '过孔最小孔径') : null;
  const viaInnerMax = L.via ? take('viaInnerMax', L.via.innerMax, '过孔最大孔径') : null;
  const viaOuterMin = L.via ? take('viaOuterMin', L.via.outerMin, '过孔最小外径') : null;
  const viaOuterMax = L.via ? take('viaOuterMax', L.via.outerMax, '过孔最大外径') : null;
  const holeToHole = take('holeToHole', L.holeToHole, '孔间距 hole2Hole');

  // 走线×走线这一格还要过分支一致性闸：自定义配置按覆铜区域 / 网络类分组，
  // 分支间取值不同时（extractProcessLimits 会把 trackToTrack 标成 branch-disagreement），
  // 拿默认分支判全部对象就是拿错标准 —— 一律不判。
  const branchConflict =
    L.safeSpacing && L.safeSpacing.trackToTrack && L.safeSpacing.trackToTrack.reason === 'branch-disagreement';
  if (branchConflict) {
    coverage.limitsUnavailable.push(
      '安全间距矩阵的按对象分支取值不一致，导出里拿不到「哪个对象归哪个分支」，因此全部间距项不判'
    );
  }
  const spacingOk = !branchConflict;
  const mTT =
    spacingOk && L.safeSpacing
      ? matrixLimit(L.safeSpacing, 'Track', 'Track')
      : { value: null, reason: branchConflict ? '分支取值不一致' : '间距矩阵缺失' };
  const mTV =
    spacingOk && L.safeSpacing
      ? matrixLimit(L.safeSpacing, 'Track', 'Via')
      : { value: null, reason: branchConflict ? '分支取值不一致' : '间距矩阵缺失' };
  const mVV =
    spacingOk && L.safeSpacing
      ? matrixLimit(L.safeSpacing, 'Via', 'Via')
      : { value: null, reason: branchConflict ? '分支取值不一致' : '间距矩阵缺失' };
  for (const [name, label, r] of [
    ['trackToTrack', '走线×走线间距', mTT],
    ['trackToVia', '走线×过孔间距', mTV],
    ['viaToVia', '过孔×过孔间距', mVV],
  ]) {
    if (r.value === null) coverage.limitsUnavailable.push(`${label}（${r.reason}）`);
    else coverage.limits[name] = r.value;
  }
  coverage.copperBranch = L.safeSpacing ? L.safeSpacing.copper : null;

  // ---------- 1. 收集对象 ----------
  const tracks = [];
  for (const t of pcb.tracks || []) {
    coverage.tracksTotal++;
    if (t.detailMissing) {
      coverage.tracksSkippedDetailMissing++;
      continue;
    }
    if (
      !isNum(t.lineWidth) ||
      !isNum(t.startX) ||
      !isNum(t.startY) ||
      !isNum(t.endX) ||
      !isNum(t.endY)
    ) {
      coverage.tracksSkippedNoGeometry++;
      continue;
    }
    const kind = layerKindOf(pcb, t);
    if (kind === 'inner') {
      coverage.tracksSkippedInnerLayer++;
      continue;
    }
    if (kind !== 'outer') {
      coverage.tracksSkippedUnknownLayer++;
      continue;
    }
    tracks.push(t);
  }
  coverage.tracksExamined = tracks.length;

  const vias = [];
  for (const v of pcb.vias || []) {
    coverage.viasTotal++;
    if (v.detailMissing) {
      coverage.viasSkippedDetailMissing++;
      continue;
    }
    if (!isNum(v.x) || !isNum(v.y) || !isNum(v.holeDiameter) || !isNum(v.diameter)) {
      coverage.viasSkippedNoGeometry++;
      continue;
    }
    if (!isThroughVia(pcb, v)) {
      coverage.viasSkippedNotThrough++;
      continue;
    }
    vias.push(v);
  }
  coverage.viasExamined = vias.length;

  // 孔：过孔的钻孔 + 器件焊盘孔 + 自由焊盘孔。孔间距是工艺约束，与网络无关，
  // 因此同网络的两个孔同样要判 —— 这与安全间距（只对异网络）口径不同。
  const holes = [];
  for (const v of vias) {
    coverage.holesTotal++;
    holes.push({
      src: 'via',
      id: v.primitiveId,
      designator: null,
      x: v.x,
      y: v.y,
      shape: 'ROUND',
      rMax: v.holeDiameter / 2,
      rMin: v.holeDiameter / 2,
      exact: true,
      net: v.net || null,
    });
  }
  const addPadHole = (pd, designator) => {
    if (!pd.hole) return;
    coverage.holesTotal++;
    if (!isNum(pd.x) || !isNum(pd.y)) {
      coverage.holesSkippedNoCoord++;
      return;
    }
    const h = holeOf(pd.hole);
    if (!h) {
      coverage.holesSkippedUnknownShape++;
      return;
    }
    holes.push({
      src: 'pad',
      id: pd.primitiveId,
      designator: designator || null,
      x: pd.x,
      y: pd.y,
      shape: h.shape,
      rMax: h.rMax,
      rMin: h.rMin,
      exact: h.exact,
      net: pd.net || null,
    });
  };
  for (const c of pcb.components || []) for (const pd of c.pads || []) addPadHole(pd, c.designator);
  for (const pd of pcb.freePads || []) addPadHole(pd, null);
  coverage.holesExamined = holes.length;

  // ---------- 2. 证据构造 ----------
  const ruleSource = (param) =>
    `工程 DRC 规则配置「${L.configName || '未命名'}」` +
    (coverage.copperBranch ? `默认铜厚分支 ${coverage.copperBranch}` : '') +
    `：${param}`;

  const geoEvidence = (source, parameter, valueMm, note) =>
    makeEvidence({
      level: 'verified',
      kind: 'pcb-geometry',
      source,
      parameter,
      value: round(valueMm, 6),
      unit: 'mm',
      note,
    });

  const limitEvidence = (parameter, valueMm, note) =>
    makeEvidence({
      level: 'verified',
      kind: 'process-rule',
      source: ruleSource(parameter),
      parameter,
      value: valueMm,
      unit: 'mm',
      note,
    });

  const marginEvidence = () =>
    makeEvidence({
      level: 'inferred',
      kind: 'empirical-threshold',
      source: THRESHOLD_SOURCE,
      parameter: '余量不足的经验比例',
      value: MARGIN_RATIO,
      unit: null,
      note:
        '「余量低于该比例算不足」是工程经验，不是手册参数，也不是 DRC 配置里的字段；' +
        '实际可接受的余量取决于厂线能力与批量，本项目读不到这些信息',
    });

  const quantEvidence = (actualMm, limitMm) =>
    makeEvidence({
      level: 'inferred',
      kind: 'quantization-uncertainty',
      source: QUANT_SOURCE,
      parameter: '实测值与限值之差相对于坐标导出精度',
      value: round(Math.abs(actualMm - limitMm), 8),
      unit: 'mm',
      note:
        `坐标按 ${COORD_QUANT_MIL} mil 量化，间隙由 4 个坐标算出，不确定度约 ` +
        `${round(uncMm, 8)} mm；实测与限值之差小于该不确定度的 ` +
        `${round(uncMm / Math.max(Math.abs(actualMm - limitMm), 1e-12), 1)} 倍，` +
        '无法区分「恰好踩线」与「略越限」',
    });

  // ---------- 3. 汇总工具 ----------
  // 分组键只到「检查项 × 层」，不按网络对分。
  //
  // 【为什么】
  // 2026-12-28 在天空星 ODrive 板上实测：整板按工艺下限（4 mil 间距）画，
  // 走线间隙恰好等于限值的网络对有几十组，按网络对分组会报出 45 条「余量 0%」刷屏。
  // 评审翻两行就放弃了。改为按「检查项 × 层」聚合后是 2 条，
  // 每条写明「组内共 N 处，最差的一处是 X」—— 定位信息仍在，结论数量回到可读范围。
  const groupKey = (item, layer) => `${item}|${layer || '-'}`;
  const groups = new Map();
  const addGroup = (key, entry) => {
    const prev = groups.get(key);
    if (!prev) {
      groups.set(key, { ...entry, members: [entry.member] });
      return;
    }
    prev.members.push(entry.member);
    // 组内取最差的一条：越限 > 踩线 > 几何不可判 > 余量不足 > 满足
    if (VERDICT_RANK[entry.verdict] > VERDICT_RANK[prev.verdict]) {
      prev.verdict = entry.verdict;
      prev.actualMm = entry.actualMm;
      prev.limitMm = entry.limitMm;
      prev.member = entry.member;
      prev.note = entry.note;
      prev.inexact = entry.inexact;
      prev.lowerMm = entry.lowerMm;
      prev.upperMm = entry.upperMm;
      prev.corner = entry.corner;
    }
  };

  // 已排除项按「检查项 × 层」聚合，不逐对记。
  //
  // 【为什么不能逐对记】
  // 一块 494 条走线的板子能凑出 3 万多对走线，逐对记 cleared 会把报告刷成几千行
  // 「余量 1000%」—— 评审翻两行就放弃了，真正该看的越限与踩线反而被淹没。
  // 聚合后每项只留一行：**比了多少对、其中最紧的那一对余量是多少**，
  // 这既保住了「确实量过」的可自证性，又不刷屏。
  const clearedAgg = new Map();
  const addCleared = (key, entry) => {
    const prev = clearedAgg.get(key);
    if (!prev) {
      clearedAgg.set(key, { ...entry, count: 1 });
      return;
    }
    prev.count++;
    if (entry.actualMm < prev.actualMm) {
      prev.actualMm = entry.actualMm;
      prev.limitMm = entry.limitMm;
      prev.member = entry.member;
      prev.note = entry.note;
    }
  };

  // ---------- 4. 尺寸类：线宽 ----------
  if (trackMin !== null || trackMax !== null) {
    const byWidth = new Map();
    for (const t of tracks) {
      const k = String(t.lineWidth);
      if (!byWidth.has(k)) byWidth.set(k, []);
      byWidth.get(k).push(t);
    }
    for (const [wKey, ts] of [...byWidth.entries()].sort((a, b) => Number(a[0]) - Number(b[0]))) {
      const w = Number(wKey);
      const actualMm = milToMm(w);
      const verdict = judge(actualMm, trackMin, trackMax, 0);
      if (verdict === 'ok') {
        checks.push({
          rule: 'process_margin',
          net: null,
          component: null,
          result: 'cleared',
          reason:
            `线宽 ${w} mil = ${round(actualMm, 4)} mm（${ts.length} 条走线）` +
            (trackMin !== null ? `，工艺下限 ${trackMin} mm，余量 ${round((actualMm - trackMin) / trackMin * 100, 1)}%` : '') +
            '，余量充足',
          devices: [],
        });
        coverage.clearedGroups++;
        continue;
      }
      // 尺寸类按「检查项 × 限值方向」聚合，不按具体尺寸。
      // 方向必须留在键里：低于最小线宽与高于最大线宽是两类不同的问题。
      // 具体尺寸进 members —— ODrive 板上过孔孔径同时有 12 mil 与 12.2 mil 两种，
      // 按尺寸分会报出两条几乎一样的「余量薄」，合并后一条写清「组内共 N 处，最差 X」。
      const useMin = trackMin !== null && (trackMax === null || actualMm < trackMax);
      addGroup(groupKey('trackWidth', useMin ? 'min' : 'max'), {
        item: '线宽',
        layer: null,
        nets: [...new Set(ts.map((t) => t.net).filter(Boolean))].sort(),
        components: [],
        verdict,
        actualMm,
        limitMm: trackMin !== null && (trackMax === null || actualMm < trackMax) ? trackMin : trackMax,
        limitLabel: trackMin !== null && (trackMax === null || actualMm < trackMax) ? '最小线宽' : '最大线宽',
        member: `${ts.length} 条走线，线宽 ${w} mil`,
        note: `涉及 ${ts.length} 条走线，图元 ${ts.slice(0, 5).map((t) => t.primitiveId).join('、')}${ts.length > 5 ? ' 等' : ''}`,
        inexact: false,
      });
    }
  }

  // ---------- 5. 尺寸类：过孔 ----------
  const sizeItems = [
    ['viaHole', '过孔孔径', viaInnerMin, viaInnerMax, (v) => v.holeDiameter],
    ['viaOuter', '过孔外径', viaOuterMin, viaOuterMax, (v) => v.diameter],
  ];
  for (const [itemKey, label, minMm, maxMm, getter] of sizeItems) {
    if (minMm === null && maxMm === null) continue;
    const bySize = new Map();
    for (const v of vias) {
      const val = getter(v);
      const k = String(val);
      if (!bySize.has(k)) bySize.set(k, []);
      bySize.get(k).push(v);
    }
    for (const [sKey, vs] of [...bySize.entries()].sort((a, b) => Number(a[0]) - Number(b[0]))) {
      const actualMm = milToMm(Number(sKey));
      const verdict = judge(actualMm, minMm, maxMm, 0);
      if (verdict === 'ok') {
        checks.push({
          rule: 'process_margin',
          net: null,
          component: null,
          result: 'cleared',
          reason:
            `${label} ${sKey} mil = ${round(actualMm, 4)} mm（${vs.length} 个）` +
            (minMm !== null ? `，工艺下限 ${minMm} mm，余量 ${round((actualMm - minMm) / minMm * 100, 1)}%` : '') +
            '，余量充足',
          devices: [],
        });
        coverage.clearedGroups++;
        continue;
      }
      const useMinV = minMm !== null && (maxMm === null || actualMm < maxMm);
      addGroup(groupKey(itemKey, useMinV ? 'min' : 'max'), {
        item: label,
        layer: null,
        nets: [...new Set(vs.map((v) => v.net).filter(Boolean))].sort(),
        components: [],
        verdict,
        actualMm,
        limitMm: minMm !== null && (maxMm === null || actualMm < maxMm) ? minMm : maxMm,
        limitLabel: minMm !== null && (maxMm === null || actualMm < maxMm) ? `最小${label.slice(2)}` : `最大${label.slice(2)}`,
        member: `${vs.length} 个过孔，${label} ${sKey} mil`,
        note: `涉及 ${vs.length} 个过孔，图元 ${vs.slice(0, 5).map((v) => v.primitiveId).join('、')}${vs.length > 5 ? ' 等' : ''}`,
        inexact: false,
      });
    }
  }

  // ---------- 6. 间距类 ----------

  // 6a. 走线 × 走线（同层、异网络）
  //
  // 区间判定，方向都保守：
  //   U（平头矩形 = 最小铜皮）判越限 —— 只有最小铜皮也低于限值，才敢说是真越限；
  //   L（胶囊 ∪ 斜接四边形 = 最大铜皮）判已排除 —— 只有最大铜皮也满足限值，才敢放行。
  // 两者之间说明结论取决于导出里没有的连接样式，只能报依据不足。
  if (mTT.value !== null) {
    const limMil = mTT.value / 0.0254;
    const cell = limMil * SPREAD + COORD_UNC_MIL + 1e-6;
    const cand = tracks.filter((t) => t.net);
    const { map: joins, stats: joinStats } = buildJoins(cand);
    coverage.tracksWithJoins = joins.size;
    coverage.cornerCount = joinStats.corners;
    coverage.cornerSharp = joinStats.sharp;
    coverage.cornerCollinearSkipped = joinStats.collinearSkipped;
    coverage.cornerMaxTipMil = round(joinStats.maxTipMil, 3);

    const rects = cand.map(rectOf);
    const idxById = new Map(cand.map((t, i) => [t.primitiveId, i]));
    const grid = gridOf(cand, trackBox, cell);

    // 阶段 A：线段包围盒网格。包围盒间距是铜间隙的下界，超过阈值就不必细算。
    const pairMap = new Map();
    forEachPair(grid, cand, (i, j) => {
      const a = cand[i];
      const b = cand[j];
      if (a.layer !== b.layer || a.net === b.net) return;
      if (boxGapMil(trackBox(a), trackBox(b)) > cell) return;
      const lo = Math.min(i, j);
      const hi = Math.max(i, j);
      pairMap.set(`${lo}|${hi}`, { i: lo, j: hi, cornerMil: Infinity, hit: null });
    });

    // 阶段 B：斜接区域会伸出线段包围盒，必须单独查 ——
    // 否则「两条线段相距远、但拐角伸得近」的对会被阶段 A 的包围盒预筛静默漏掉。
    for (const [id, list] of joins) {
      const ai = idxById.get(id);
      if (ai === undefined) continue;
      const a = cand[ai];
      for (const jn of list) {
        const q = jn.pad + limMil * SPREAD + 1e-6;
        for (const bi of queryGrid(grid, jn.box, q, cell)) {
          if (bi === ai) continue;
          const b = cand[bi];
          if (a.layer !== b.layer || a.net === b.net) continue;
          const g = polySegDist(jn.poly, b.startX, b.startY, b.endX, b.endY) - jn.pad - b.lineWidth / 2;
          const lo = Math.min(ai, bi);
          const hi = Math.max(ai, bi);
          const key = `${lo}|${hi}`;
          let rec = pairMap.get(key);
          if (!rec) {
            rec = { i: lo, j: hi, cornerMil: Infinity, hit: null };
            pairMap.set(key, rec);
            coverage.trackPairsFromCorner++;
          }
          if (g < rec.cornerMil) {
            rec.cornerMil = g;
            rec.hit = { side: id, ...jn };
          }
        }
      }
    }
    coverage.trackPairsCompared = pairMap.size;

    for (const rec of pairMap.values()) {
      const a = cand[rec.i];
      const b = cand[rec.j];
      const info = segDistInfo(
        a.startX, a.startY, a.endX, a.endY,
        b.startX, b.startY, b.endX, b.endY
      );
      const roundMil = info.d - (a.lineWidth + b.lineWidth) / 2;
      const buttMil = polyPolyDist(rects[rec.i], rects[rec.j]);
      const upperMm = milToMm(buttMil);
      let lowerMil = roundMil;
      let hit = null;
      if (rec.cornerMil < lowerMil) {
        lowerMil = rec.cornerMil;
        hit = rec.hit;
      }
      const lowerMm = milToMm(lowerMil);
      if (upperMm === null || lowerMm === null) continue;

      if (hit) coverage.trackPairsCornerAffected++;
      if (hit && hit.sharp) coverage.trackPairsSharpCornerAffected++;
      const parallel = isParallel(a, b);
      if (parallel) coverage.trackPairsParallel++;
      else coverage.trackPairsInexact++;
      // 平行且投影重叠时，最小距离是两条中心线的垂直距离，最近点落在两条线段内部，
      // 与端头形状无关；否则最近点必然落在某条线段的端点，端头形状才影响间隙。
      const overlap = parallel ? parallelOverlap(a, b) : 0;
      const interior = overlap > COORD_QUANT_MIL;
      if (interior) coverage.trackPairsInterior++;

      // 区间两端分开用：U 判越限、L 判已排除
      let verdict;
      if (upperMm + uncMm < mTT.value) verdict = 'violation';
      else if (upperMm - uncMm < mTT.value) verdict = 'on_limit';
      else if (lowerMm - uncMm >= mTT.value) {
        verdict = (lowerMm - mTT.value) / mTT.value < MARGIN_RATIO ? 'thin' : 'ok';
      } else verdict = 'ambiguous';

      const key = groupKey('trackToTrack', a.layerName);
      const member =
        `${a.primitiveId}（${a.net}，线宽 ${a.lineWidth} mil）↔ ${b.primitiveId}（${b.net}，线宽 ${b.lineWidth} mil）`;
      const cornerNote = hit
        ? `；下界计入 ${hit.side} 在 ${round(hit.angleDeg, 1)}° 拐角处的斜接区域` +
          `（尖端 ${round(hit.tip, 1)} mil` +
          `${hit.sharp ? '，超过 4 倍半宽 —— EDA 必然已截断，但导出里没有 miter limit' : ''}）`
        : '';
      const boundsNote =
        `位于 ${a.layerName}；间隙区间 ${round(lowerMm, 4)}–${round(upperMm, 4)} mm` +
        `（下界按圆头端点${cornerNote}，上界按平头端点且拐角不连接` +
        `${interior ? `；两条走线平行且投影重叠 ${round(overlap, 2)} mil，间隙是中心线垂直距离，与端头形状无关` : ''}）`;

      const base = {
        item: '走线×走线间距',
        layer: a.layerName,
        nets: [a.net, b.net],
        components: [],
        verdict,
        actualMm: verdict === 'thin' ? lowerMm : upperMm,
        lowerMm,
        upperMm,
        limitMm: mTT.value,
        limitLabel: 'Track×Track 安全间距',
        member,
        note: boundsNote,
        inexact: upperMm - lowerMm > 1e-9,
        corner: hit,
      };
      if (verdict === 'ok') {
        addCleared(`trackToTrack|${a.layerName}`, {
          item: '走线×走线间距',
          layer: a.layerName,
          actualMm: lowerMm,
          limitMm: mTT.value,
          member,
          note: boundsNote,
        });
        continue;
      }
      addGroup(key, base);
    }
  }

  // 6b. 走线 × 过孔（通孔跨所有层，因此不按层过滤；异网络）
  //
  // 过孔是圆，铜皮边界精确；走线仍按区间：U = 矩形到圆心距 − 外径半径，
  // L = min(胶囊, 斜接区域) 到圆心距 − 外径半径。拐角同样要单独查（阶段 B）。
  if (mTV.value !== null && vias.length && tracks.length) {
    const limMil = mTV.value / 0.0254;
    const cell = limMil * SPREAD + COORD_UNC_MIL + 1e-6;
    const candT = tracks.filter((t) => t.net);
    const candV = vias.filter((v) => v.net);
    const { map: joins } = buildJoins(candT);
    const rectsT = candT.map(rectOf);
    const idxById = new Map(candT.map((t, i) => [t.primitiveId, i]));
    const items = [
      ...candT.map((t) => ({ kind: 'track', obj: t, box: trackBox(t) })),
      ...candV.map((v) => ({
        kind: 'via',
        obj: v,
        box: {
          left: v.x - v.diameter / 2,
          right: v.x + v.diameter / 2,
          top: v.y - v.diameter / 2,
          bottom: v.y + v.diameter / 2,
        },
      })),
    ];
    const grid = gridOf(items, (it) => it.box, cell);

    const pairMap = new Map();
    forEachPair(grid, items, (i, j) => {
      const A = items[i];
      const B = items[j];
      if (A.kind === B.kind) return;
      const ti = A.kind === 'track' ? i : j;
      const vi = A.kind === 'via' ? i : j;
      if (items[ti].obj.net === items[vi].obj.net) return;
      if (boxGapMil(A.box, B.box) > cell) return;
      pairMap.set(`${ti}|${vi}`, { ti, vi, cornerMil: Infinity, hit: null });
    });

    for (const [id, list] of joins) {
      const ti = idxById.get(id);
      if (ti === undefined) continue;
      const t = candT[ti];
      for (const jn of list) {
        const q = jn.pad + limMil * SPREAD + 1e-6;
        for (const bi of queryGrid(grid, jn.box, q, cell)) {
          const it = items[bi];
          if (it.kind !== 'via') continue;
          const v = it.obj;
          if (t.net === v.net) continue;
          const g = polyPointDist(jn.poly, v.x, v.y) - jn.pad - v.diameter / 2;
          const key = `${ti}|${bi}`;
          let rec = pairMap.get(key);
          if (!rec) {
            rec = { ti, vi: bi, cornerMil: Infinity, hit: null };
            pairMap.set(key, rec);
            coverage.trackViaPairsFromCorner++;
          }
          if (g < rec.cornerMil) {
            rec.cornerMil = g;
            rec.hit = { side: id, ...jn };
          }
        }
      }
    }
    coverage.trackViaPairsCompared = pairMap.size;

    for (const rec of pairMap.values()) {
      const t = candT[rec.ti];
      const v = items[rec.vi].obj;
      const roundMil =
        pointSegDist(v.x, v.y, t.startX, t.startY, t.endX, t.endY) - t.lineWidth / 2 - v.diameter / 2;
      const buttMil = polyPointDist(rectsT[rec.ti], v.x, v.y) - v.diameter / 2;
      const upperMm = milToMm(buttMil);
      let lowerMil = roundMil;
      let hit = null;
      if (rec.cornerMil < lowerMil) {
        lowerMil = rec.cornerMil;
        hit = rec.hit;
      }
      const lowerMm = milToMm(lowerMil);
      if (upperMm === null || lowerMm === null) continue;
      if (hit) coverage.trackViaPairsCornerAffected++;

      let verdict;
      if (upperMm + uncMm < mTV.value) verdict = 'violation';
      else if (upperMm - uncMm < mTV.value) verdict = 'on_limit';
      else if (lowerMm - uncMm >= mTV.value) {
        verdict = (lowerMm - mTV.value) / mTV.value < MARGIN_RATIO ? 'thin' : 'ok';
      } else verdict = 'ambiguous';

      const key = groupKey('trackToVia', t.layerName);
      const member =
        `${t.primitiveId}（${t.net}，线宽 ${t.lineWidth} mil）↔ 过孔 ${v.primitiveId}（${v.net}，外径 ${v.diameter} mil）`;
      const boundsNote =
        `走线位于 ${t.layerName}；过孔为通孔，与所有层的走线相邻；` +
        `间隙区间 ${round(lowerMm, 4)}–${round(upperMm, 4)} mm` +
        `（下界按圆头端点${hit ? `并计入 ${hit.side} 在 ${round(hit.angleDeg, 1)}° 拐角处的斜接区域` : ''}，` +
        '上界按平头端点且拐角不连接；过孔是圆，铜皮边界精确）';
      const base = {
        item: '走线×过孔间距',
        layer: t.layerName,
        nets: [t.net, v.net],
        components: [],
        verdict,
        actualMm: verdict === 'thin' ? lowerMm : upperMm,
        lowerMm,
        upperMm,
        limitMm: mTV.value,
        limitLabel: 'Track×Via 安全间距',
        member,
        note: boundsNote,
        inexact: upperMm - lowerMm > 1e-9,
        corner: hit,
      };
      if (verdict === 'ok') {
        addCleared(`trackToVia|${t.layerName}`, {
          item: '走线×过孔间距',
          layer: t.layerName,
          actualMm: lowerMm,
          limitMm: mTV.value,
          member,
          note: boundsNote,
        });
        continue;
      }
      addGroup(key, base);
    }
  }

  // 6c. 过孔 × 过孔（异网络）
  if (mVV.value !== null && vias.length > 1) {
    const limMil = mVV.value / 0.0254;
    const cell = limMil * SPREAD + COORD_UNC_MIL + 1e-6;
    const cand = vias.filter((v) => v.net);
    const boxOf = (v) => ({
      left: v.x - v.diameter / 2,
      right: v.x + v.diameter / 2,
      top: v.y - v.diameter / 2,
      bottom: v.y + v.diameter / 2,
    });
    const grid = gridOf(cand, boxOf, cell);
    forEachPair(grid, cand, (i, j) => {
      const a = cand[i];
      const b = cand[j];
      if (a.net === b.net) return;
      if (boxGapMil(boxOf(a), boxOf(b)) > cell) return;
      coverage.viaPairsCompared++;

      const gapMil = Math.hypot(a.x - b.x, a.y - b.y) - (a.diameter + b.diameter) / 2;
      const actualMm = milToMm(gapMil);
      if (actualMm === null) return;
      const verdict = judge(actualMm, mVV.value, null, uncMm);
      const key = groupKey('viaToVia', null);
      const base = {
        item: '过孔×过孔间距',
        layer: null,
        nets: [a.net, b.net],
        components: [],
        verdict,
        actualMm,
        limitMm: mVV.value,
        limitLabel: 'Via×Via 安全间距',
        member: `过孔 ${a.primitiveId}（${a.net}）↔ 过孔 ${b.primitiveId}（${b.net}）`,
        note: '两个圆的间距是精确的',
        inexact: false,
      };
      if (verdict === 'ok') {
        addCleared('viaToVia', {
          item: '过孔×过孔间距',
          layer: null,
          actualMm,
          limitMm: mVV.value,
          member: base.member,
          note: base.note,
        });
        return;
      }
      addGroup(key, base);
    });
  }

  // 6d. 孔 × 孔（全部孔，与网络无关；槽孔按区间算术）
  if (holeToHole !== null && holes.length > 1) {
    const limMil = holeToHole / 0.0254;
    const cell = limMil * SPREAD + COORD_UNC_MIL + 1e-6;
    const boxOf = (h) => ({
      left: h.x - h.rMax,
      right: h.x + h.rMax,
      top: h.y - h.rMax,
      bottom: h.y + h.rMax,
    });
    const grid = gridOf(holes, boxOf, cell);
    forEachPair(grid, holes, (i, j) => {
      const a = holes[i];
      const b = holes[j];
      if (boxGapMil(boxOf(a), boxOf(b)) > cell) return;
      coverage.holePairsCompared++;

      const center = Math.hypot(a.x - b.x, a.y - b.y);
      const lowMm = milToMm(center - (a.rMax + b.rMax)); // 保守下界（包围圆）
      const highMm = milToMm(center - (a.rMin + b.rMin)); // 乐观上界（内切圆）
      if (lowMm === null || highMm === null) return;
      const exact = a.exact && b.exact;
      if (!exact) coverage.holePairsInexact++;

      // 区间算术：下界满足即满足（保守）；上界都越限才判越限；两者之间判踩线。
      let verdict;
      if (highMm + uncMm < holeToHole) verdict = 'violation';
      else if (lowMm - uncMm >= holeToHole) verdict = judge(lowMm, holeToHole, null, uncMm);
      else verdict = 'on_limit';

      const label = (h) => (h.src === 'via' ? `过孔 ${h.id}` : `${h.designator || '自由焊盘'} 焊盘孔 ${h.id}`);
      const key = groupKey('holeToHole', null);
      const base = {
        item: '孔×孔间距',
        layer: null,
        nets: [a.net, b.net].filter(Boolean),
        components: [a.designator, b.designator].filter(Boolean),
        verdict,
        actualMm: exact ? lowMm : highMm,
        limitMm: holeToHole,
        limitLabel: '孔间距 hole2Hole',
        member: `${label(a)} ↔ ${label(b)}`,
        note: exact
          ? '两个圆孔的间距是精确的'
          : `涉及槽孔，导出只有宽高没有方向：间隙落在 ${round(lowMm, 4)}–${round(highMm, 4)} mm 区间（包围圆到内切圆）`,
        inexact: !exact,
      };
      if (verdict === 'ok') {
        addCleared('holeToHole', {
          item: '孔×孔间距',
          layer: null,
          actualMm: lowMm,
          limitMm: holeToHole,
          member: base.member,
          note: base.note,
        });
        return;
      }
      addGroup(key, base);
    });
  }

  // ---------- 6e. 已排除项落成 checks（每项 × 层一条） ----------
  for (const [key, c] of [...clearedAgg.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const marginPct = round((c.actualMm - c.limitMm) / c.limitMm * 100, 1);
    checks.push({
      rule: 'process_margin',
      net: null,
      component: null,
      result: 'cleared',
      reason:
        `${c.item}${c.layer ? `（${c.layer}）` : ''}：已比较 ${c.count} 对，全部满足工艺限值 ${c.limitMm} mm；` +
        `其中最紧的一对余量 ${marginPct}%（${round(c.actualMm, 4)} mm）—— ${c.member}`,
      devices: [],
    });
    coverage.clearedGroups++;
  }

  // ---------- 7. 出结论 ----------
  const ordered = [...groups.entries()].sort((a, b) => {
    const r = VERDICT_RANK[b[1].verdict] - VERDICT_RANK[a[1].verdict];
    return r !== 0 ? r : a[0].localeCompare(b[0]);
  });

  const hasInterval = (g) => isNum(g.lowerMm) && isNum(g.upperMm) && g.upperMm - g.lowerMm > 1e-9;
  const joinStyleEvidence = (g) =>
    makeEvidence({
      level: 'unknown',
      kind: 'missing',
      source: null,
      parameter: '走线端头与拐角连接样式',
      note:
        '端头样式（平头 / 圆头）、拐角连接样式（圆角 / 斜切 / 斜接）与 miter limit 均未导出，' +
        '走线铜皮只能给区间：最小铜皮（平头端点、拐角不连接）到最大铜皮（圆头端点 + 拐角斜接）' +
        (g.corner
          ? `；本组最差的一处受 ${g.corner.side} 的 ${round(g.corner.angleDeg, 1)}° 拐角影响` +
            `（斜接尖端 ${round(g.corner.tip, 1)} mil${g.corner.sharp ? '，超过 4 倍半宽' : ''}）`
          : ''),
    });
  const slotEvidence = (g) =>
    makeEvidence({
      level: 'unknown',
      kind: 'missing',
      source: null,
      parameter: `${g.item}的精确几何`,
      note: '槽孔的方向未导出，间隙只能给区间；需按实际槽孔方向与尺寸复核',
    });

  for (const [key, g] of ordered) {
    if (g.verdict === 'violation') coverage.violations++;
    else if (g.verdict === 'on_limit') coverage.onLimit++;
    else if (g.verdict === 'ambiguous') coverage.ambiguous++;
    else coverage.thinMargin++;

    const marginPct = round((g.actualMm - g.limitMm) / g.limitMm * 100, 3);
    const chain = [
      geoEvidence(
        `pcb_topology.json：${g.item}${g.layer ? `（${g.layer}）` : ''} — ${g.member}`,
        `${g.item}实测值`,
        g.actualMm,
        `${g.note}；组内共 ${g.members.length} 处`
      ),
      limitEvidence(g.limitLabel, g.limitMm, '限值取自工程当前 DRC 规则配置，评审打开工程即可核验'),
    ];

    if (g.verdict === 'violation') {
      chain.push(
        makeEvidence({
          level: 'verified',
          kind: 'quantization',
          source: QUANT_SOURCE,
          parameter: '量化不确定度',
          value: round(uncMm, 8),
          unit: 'mm',
          note:
            `实测值加上不确定度 ${round(uncMm, 8)} mm 后仍低于限值，` +
            '因此不是坐标舍入造成的假象',
        })
      );
      // 越限结论必须建立在全部可核验证据上。
      if (chain.some((e) => e.level === 'inferred' || e.level === 'unknown')) {
        throw new Error(`工艺余量越限结论的证据链里出现了不可核验等级：${key}`);
      }
      if (!canSupportConfirmed(weakestLevel(chain))) {
        throw new Error(`工艺余量越限结论的证据等级不足以支撑 confirmed：${key}`);
      }
      findings.push({
        category: 'process_margin_insufficient',
        severity: SEVERITY.violation,
        status: 'confirmed',
        components: g.components,
        nets: g.nets,
        pins: [],
        evidence: toReportEvidence(chain),
        rationale:
          `${g.item}${g.layer ? `（${g.layer}）` : ''}按**最小铜皮**（平头端点、拐角不连接）计算也只有 ` +
          `${round(g.actualMm, 4)} mm，低于工程自身工艺配置的${g.limitLabel} ${g.limitMm} mm（余量 ${marginPct}%）。` +
          `加上坐标量化不确定度 ${round(uncMm, 8)} mm 后仍低于限值，因此不是舍入误差；` +
          '而实际铜皮只会比最小铜皮更大（圆头端头与拐角连接都只加铜、不减铜），所以真实间隙只会更小。' +
          `组内共 ${g.members.length} 处，最差的一处：${g.member}。` +
          '该限值来自工程当前 DRC 规则配置，换一套工艺规则结论会随之改变。',
        missing: [],
      });
      continue;
    }

    const missing = [];
    if (g.verdict === 'on_limit') {
      chain.push(quantEvidence(g.actualMm, g.limitMm));
      missing.push(
        `实测值与限值之差（${round(Math.abs(g.actualMm - g.limitMm), 8)} mm）小于坐标导出精度` +
          `（${round(uncMm, 8)} mm），无法区分「恰好踩线」与「略越限」—— 需在 EDA 里跑 DRC 或量实际铜皮`
      );
    } else if (g.verdict === 'ambiguous') {
      chain.push(joinStyleEvidence(g));
      missing.push(
        '走线端头样式、拐角连接样式与 miter limit 未导出，间隙区间跨过了限值 —— ' +
          '需在 EDA 里量实际铜皮或跑 DRC 确认'
      );
      if (g.corner && g.corner.sharp) {
        missing.push(
          `最差一处涉及 ${round(g.corner.angleDeg, 1)}° 的极尖拐角（按无限斜接算尖端达 ` +
            `${round(g.corner.tip, 1)} mil），任何渲染器都会在此截断，但导出里没有 miter limit`
        );
      }
    } else {
      chain.push(marginEvidence());
      missing.push(
        `「余量低于 ${MARGIN_RATIO * 100}% 算不足」是工程经验值；` +
          '实际可接受的余量取决于厂线能力与批量，需人工确认'
      );
    }
    // 结论还依赖几何区间时，把「区间从哪来」写进证据链 —— 这一条会把结论钉在 insufficient_evidence。
    if (g.verdict !== 'ambiguous' && g.inexact) {
      const isHole = g.item.startsWith('孔');
      chain.push(isHole ? slotEvidence(g) : joinStyleEvidence(g));
      missing.push(
        isHole ? '槽孔方向未导出，间隙只能给区间' : '走线端头与拐角连接样式未导出，间隙只能给区间'
      );
    }

    // 结构性保证：非越限结论必须被证据模型挡在 insufficient_evidence。
    if (canSupportConfirmed(weakestLevel(chain))) {
      throw new Error(`工艺余量的非越限结论不得输出 confirmed：${key} 的证据链等级被改高了`);
    }

    findings.push({
      category: 'process_margin_insufficient',
      severity: SEVERITY[g.verdict],
      status: 'insufficient_evidence',
      components: g.components,
      nets: g.nets,
      pins: [],
      evidence: toReportEvidence(chain),
      rationale:
        `${g.item}${g.layer ? `（${g.layer}）` : ''}：` +
        (hasInterval(g)
          ? `间隙落在 ${round(g.lowerMm, 4)}–${round(g.upperMm, 4)} mm 区间` +
            `（下界按最大铜皮：圆头端点 + 拐角斜接；上界按最小铜皮：平头端点、拐角不连接），` +
            `工程工艺配置的${g.limitLabel}为 ${g.limitMm} mm。`
          : `实测 ${round(g.actualMm, 4)} mm，工程工艺配置的${g.limitLabel}为 ${g.limitMm} mm，余量 ${marginPct}%。`) +
        (g.verdict === 'on_limit'
          ? '实测值与限值之差小于坐标导出精度，无法区分「恰好踩线」与「略越限」—— ' +
            'DRC 会判合规，但余量实质为零。'
          : g.verdict === 'ambiguous'
            ? '区间跨过了限值：按最小铜皮算满足，按最大铜皮算不满足，' +
              '结论完全取决于导出里没有的连接样式，因此既不判越限、也不判满足。'
            : `余量低于经验比例 ${MARGIN_RATIO * 100}%，DRC 判合规但余量偏薄。`) +
        `组内共 ${g.members.length} 处，最差的一处：${g.member}。` +
        '本规则只摆出实测值、限值与余量，不下「会报废」这类结论 —— 那需要厂线能力数据。',
      missing,
    });
  }

  return { findings, checks, coverage };
}

module.exports = {
  checkProcessMargin,
  matrixLimit,
  segDist,
  segDistInfo,
  pointSegDist,
  isParallel,
  parallelOverlap,
  holeOf,
  judge,
  // 区间模型与拐角识别（供测试直接断言几何事实）
  buildJoins,
  rectOf,
  lineIntersect,
  pointInConvex,
  polySegDist,
  polyPointDist,
  polyPolyDist,
  MARGIN_RATIO,
  COORD_QUANT_MIL,
  COORD_UNC_MIL,
  JOIN_TAU_MIL,
  JOIN_PREFILTER_MIL,
  COLLINEAR_DEG,
  STRAIGHT_DEG,
  SHARP_TIP_RATIO,
  SPREAD,
  VERDICT_RANK,
};
