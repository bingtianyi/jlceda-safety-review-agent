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
  SW: 'switch',
  S: 'switch',
  F: 'fuse',
  FB: 'ferrite',
  X: 'crystal',
  Y: 'crystal',
  T: 'transformer',
};

// 多字母前缀必须优先于单字母匹配，否则 "LED1" 会先被 "L" 命中成电感。
const MULTI_CHAR_PREFIXES = ['LED', 'CON', 'FB', 'SW', 'DC'];

function classify(designator, props) {
  const m = String(designator || '').match(/^([A-Za-z]+)/);
  const prefix = m ? m[1].toUpperCase() : '';

  for (const key of MULTI_CHAR_PREFIXES) {
    if (prefix === key) return DESIGNATOR_CLASS[key];
  }
  if (DESIGNATOR_CLASS[prefix]) return DESIGNATOR_CLASS[prefix];

  // 位号前缀无法判定时，用器件库描述兜底
  const p = props || {};
  const desc = String(p.Description || '') + String(p['LCSC Part Name'] || '');
  if (/电容|capacitor/i.test(desc)) return 'capacitor';
  if (/电阻|resistor/i.test(desc)) return 'resistor';
  if (/电感|inductor/i.test(desc)) return 'inductor';
  return 'unknown';
}

// 需要读手册才有意义的类别。
// 电阻/电容/电感的额定值在器件库 props 里通常已经够用，
// 真正缺 abs_max 的是 IC、二极管、晶体管 —— 优先抽这些。
const DATASHEET_PRIORITY = ['ic', 'transistor', 'diode', 'led', 'connector'];

module.exports = { classify, DESIGNATOR_CLASS, DATASHEET_PRIORITY };
