/**
 * 牌局动作 → 音效名映射（纯函数，无 wx 依赖，可单测）
 *
 * 引擎的 RAISE 同时覆盖「翻前开池 / 翻后下注 / 再加注」三种语义，
 * 直接一律播 raise 听感太单一；这里按动作前街面与当前注细分：
 *   - 翻前且无人加注（currentBet <= bb）→ open（开池加注）
 *   - 翻前已有人加注（currentBet > bb） → raise（再加注 / 3-bet）
 *   - 翻后无人下注（currentBet === 0） → bet（下注）
 *   - 翻后已有人下注（currentBet > 0） → raise（加注 / check-raise）
 * 跟注 / 过牌 / 弃牌 / 全下各自对应同名音色。
 */
function actionSound(action, ctx) {
  if (action === 'fold') return 'fold';
  if (action === 'check') return 'check';
  if (action === 'allin') return 'allin';
  if (action === 'call') return 'call';
  if (action === 'raise' || action === 'bet') {
    const c = ctx || {};
    const street = c.street;
    const preflop = street === 'preflop' || street === 0 || street === undefined || street === null;
    const curBet = Number(c.currentBet) || 0;
    const bb = Number(c.bb) || 0;
    if (preflop) return (bb > 0 && curBet > bb) ? 'raise' : 'open';
    return curBet > 0 ? 'raise' : 'bet';
  }
  return null;
}

/**
 * 公共牌揭示音效：按牌数从 prev 增长到 next 判定翻牌 / 转牌 / 河牌。
 * 一次亮完多张（全下跑马）按最终张数只取一个音，不叠加三连响。
 */
function boardSound(prevLen, nextLen) {
  const prev = Number(prevLen) || 0;
  const next = Number(nextLen) || 0;
  if (next <= prev) return null;
  if (next >= 5) return 'riverCard';
  if (next === 4) return 'turnCard';
  if (next >= 3) return 'flop';
  return null;
}

module.exports = { actionSound, boardSound };
