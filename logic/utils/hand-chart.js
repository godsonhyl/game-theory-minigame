/**
 * 起手牌热力表数据（纯逻辑、零状态、零 wx 依赖，可直接单测）
 *
 * 定位：把 advisor.classifyHole 的 169 种翻前起手牌五档分桶可视化成一张静态教学表。
 * 不在对局中调用、不产实时行动建议——只做翻前牌力分档科普，与每日一题同属教学模块。
 *
 * 分档口径完全复用 advisor.classifyHole，不另起一套评分（避免表内与教练卡说法打架）。
 * 对子 13 种 + 非同花 78 种 + 同花 78 种 = 169 种组合。
 */
const P = require('../core/poker-core.js');
const { classifyHole } = require('./advisor');

const RANKS = P.RANK_NAMES.slice().reverse();   // ['A','K',...,'2']，从大到小
const TIERS = [
  { tier: 1, tag: 'premium', name: '顶档', hint: '翻前主动加注掌控底池，位置有利时尤其值得入场' },
  { tier: 2, tag: 'strong', name: '强牌', hint: '多数位置可入场，面对大额再加注再权衡' },
  { tier: 3, tag: 'playable', name: '可玩', hint: '看位置与对手松紧决定，别在无位置时硬打' },
  { tier: 4, tag: 'marginal', name: '边际', hint: '便宜看牌或弃牌，需要翻牌配合才继续' },
  { tier: 5, tag: 'trash', name: '垃圾', hint: '翻前基本弃掉，别因「同花 / 连张」高估' }
];
const TIER_BY_TAG = {};
TIERS.forEach(t => { TIER_BY_TAG[t.tag] = t; });

/**
 * 单格起手牌数据。hi/lo 为 rank 索引 0..12（2..A），调用方保证 hi >= lo。
 * suited 对对子无效（对子只算一次），对非对子区分同花(s)/非同花(o)。
 * 返回 { key, code, hi, lo, suited, pair, label, tag, tier, hint, sample:[code,code] }。
 */
function handCell(hi, lo, suited) {
  if (!(hi >= 0 && hi <= 12 && lo >= 0 && lo <= 12 && hi >= lo)) return null;
  const pair = hi === lo;
  const s = pair ? true : !!suited;
  const rh = P.RANK_NAMES[hi];
  const rl = P.RANK_NAMES[lo];
  const code = pair ? rh + rl : rh + rl + (s ? 's' : 'o');
  // 示例牌固定取 ♠/♣（同花取同花色），保证同一格每次渲染一致、且不与其它格撞牌语义
  const sample = pair
    ? [P.cardToCode(P.cardId(hi, 0)), P.cardToCode(P.cardId(lo, 1))]
    : s
      ? [P.cardToCode(P.cardId(hi, 0)), P.cardToCode(P.cardId(lo, 0))]
      : [P.cardToCode(P.cardId(hi, 0)), P.cardToCode(P.cardId(lo, 1))];
  const c = classifyHole(sample.map(P.codeToCard));
  const info = TIER_BY_TAG[c.tag] || TIERS[4];
  return {
    key: code, code, hi, lo, suited: s, pair,
    label: c.label, tag: c.tag, tier: c.tier, hint: info.hint,
    sample
  };
}

/** 13×13 矩阵：行=高张(RANKS[i]), 列=低张(RANKS[j])；下三角(j>i)为 null。
 *  有效格 { pair:cell, suited:cell, offsuit:cell }，对子时 suited/offsuit 为 null。 */
function chartMatrix() {
  const rows = [];
  for (let hi = 12; hi >= 0; hi--) {
    const row = [];
    for (let lo = 12; lo >= 0; lo--) {
      if (lo > hi) { row.push(null); continue; }
      if (hi === lo) {
        const cell = handCell(hi, lo, true);
        row.push({ pair: cell, suited: null, offsuit: null });
      } else {
        row.push({ pair: null, suited: handCell(hi, lo, true), offsuit: handCell(hi, lo, false) });
      }
    }
    rows.push(row);
  }
  return rows;
}

/** 全部 169 种起手牌（扁平数组，便于遍历/统计/断言） */
function allCells() {
  const out = [];
  chartMatrix().forEach(row => row.forEach(entry => {
    if (!entry) return;
    if (entry.pair) out.push(entry.pair);
    if (entry.suited) out.push(entry.suited);
    if (entry.offsuit) out.push(entry.offsuit);
  }));
  return out;
}

module.exports = { RANKS, TIERS, TIER_BY_TAG, handCell, chartMatrix, allCells };
