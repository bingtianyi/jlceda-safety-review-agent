'use strict';

// 器件分类 —— 单一事实来源。
//
// 原本 classify 在 src/topology/analyze.js 与 src/engine/rails.js 各写了一份，
// 两份逻辑略有差异（analyze.js 多一层长前缀优先的注释，rails.js 多了 props 兜底）。
// 分类结果直接影响「哪些器件定义电压域」「哪些器件参与电源轨溯源」，
// 两份实现漂移会让同一个器件在不同模块里得到不同结论。
// 因此收敛到本模块，两处都从这里引用。

const DESIGNATOR_CLASS = {
  R: 'resistor',
  C: 'capacitor',
  L: 'inductor',
  D: 'diode',
  LED: 'led',
  Q: 'transistor',
  U: 'ic',
  DC: 'connector',
  P: 'connector',
  J: 'connector',
  CON: 'connector',
  // 真实工程里连接器位号远不止 J/CON：CN（mSATA/M.2 等）、USB（HDMI/USB 座）都很常见。
  // 2026-12-24 在立创·泰山派 4M 真实板上实测：CN2/CN3/USB2/USB4/USB5 全被判成 unknown，
  // 导致缺端接规则把「链路经电容接到连接器」误判成「完全在板内」。
  CN: 'connector',
  USB: 'connector',
  SW: 'switch',
  S: 'switch',
  F: 'fuse',
  FB: 'ferrite',
  X: 'crystal',
  Y: 'crystal',
  T: 'transformer',
};

// 多字母前缀必须优先于单字母匹配，否则 "LED1" 会先被 "L" 命中成电感。
const MULTI_CHAR_PREFIXES = ['LED', 'CON', 'FB', 'SW', 'DC', 'CN', 'USB'];

// 器件库字段里「这个器件本身是什么」的强信号。
// 2026-12-24 真板语料实测：位号前缀并不可靠 ——
//   · 电赛板把电源插座 MR30PW 命名为 U2 → 被判成 IC；
//   · 把 2x17P 排针（PM254-2-17-Z-8.5）命名为 U9 → 被判成 IC。
// 两处都直接导致「该轨有无板内电源来源」「链路是否出板」判错。
//
// 【为什么必须锚定位置】
// 第一版只要文本里出现「连接器 / connector」就判连接器，结果把
// 负向测试里描述为「负向测试：把出板连接器换成本板节点」的合成 IC 也判成了连接器，
// 直接把降级阀触发、评测链路失真。自由文本里**提到**连接器不等于它**是**连接器，
// 因此只认「型号名以类别词开头」「描述里明写连接器类型」「3D 模型标题为 CONN-*」
// 「N×M P 排针写法」这几类强信号。
function libraryText(props) {
  const p = props || {};
  return [
    p.Description,
    p['LCSC Part Name'],
    p['3D Model Title'],
    p['Supplier Footprint'],
    p['Manufacturer Part'],
  ]
    .filter(Boolean)
    .map(String)
    .join(' ');
}

const CATEGORY_WORD = /^\s*(连接器|排针|排母|插座|端子|connector|header|socket)\b/i;
const HEADER_RE = /(^|[^\d])\d+\s*[xX×]\s*\d+\s*P\b/; // "2x17P 间距:2.54mm 直插"
const TRANSFORMER_WORD = /^\s*(变压器|transformer|balun|巴伦)\b/i;

function librarySaysConnector(props) {
  const p = props || {};
  const name = String(p['LCSC Part Name'] || '');
  const desc = String(p.Description || '');
  const title = String(p['3D Model Title'] || '');
  if (/^CONN[-_]/i.test(title)) return true;
  if (CATEGORY_WORD.test(name) || CATEGORY_WORD.test(desc)) return true;
  if (/连接器类型|连接器\s*[:：]/.test(desc)) return true;
  if (HEADER_RE.test(name)) return true;
  return false;
}

function librarySaysTransformer(props) {
  const p = props || {};
  const name = String(p['LCSC Part Name'] || '');
  const desc = String(p.Description || '');
  if (TRANSFORMER_WORD.test(name) || TRANSFORMER_WORD.test(desc)) return true;
  if (/变压器类型|变压器\s*[:：]/.test(desc)) return true;
  return false;
}

function classify(designator, props) {
  const lib = libraryText(props);

  // 器件库明确声明类别时优先于位号前缀（只覆盖连接器与变压器两类，
  // 这两类在真板上最常被 U 前缀误判；电阻/电容/电感仍按位号前缀判，
  // 避免描述里偶然出现的字样把无源件判错）。
  if (librarySaysConnector(props)) return 'connector';
  if (librarySaysTransformer(props)) return 'transformer';

  const m = String(designator || '').match(/^([A-Za-z]+)/);
  const prefix = m ? m[1].toUpperCase() : '';

  for (const key of MULTI_CHAR_PREFIXES) {
    if (prefix === key) return DESIGNATOR_CLASS[key];
  }
  if (DESIGNATOR_CLASS[prefix]) return DESIGNATOR_CLASS[prefix];

  // 位号前缀无法判定时，用器件库描述兜底
  if (/电容|capacitor/i.test(lib)) return 'capacitor';
  if (/电阻|resistor/i.test(lib)) return 'resistor';
  if (/电感|inductor/i.test(lib)) return 'inductor';
  return 'unknown';
}

// 需要读手册才有意义的类别。
// 电阻/电容/电感的额定值在器件库 props 里通常已经够用，
// 真正缺 abs_max 的是 IC、二极管、晶体管 —— 优先抽这些。
const DATASHEET_PRIORITY = ['ic', 'transistor', 'diode', 'led', 'connector'];

module.exports = { classify, DESIGNATOR_CLASS, DATASHEET_PRIORITY };
