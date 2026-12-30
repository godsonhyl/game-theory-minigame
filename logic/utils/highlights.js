/**
 * 高光判定（纯函数，无副作用）
 *
 * highlight-store 只负责「存」，判定规则放这里，便于单测与后续调参。
 * 判定输入是结算态的引擎 game（g.result 已就绪），输出 type 或 null。
 *
 * 类型（与 highlight-store.summarize 的文案一一对应）：
 *   royal_flush   皇家同花顺（且赢下底池）
 *   quads         四条（且赢下底池）
 *   streak5       连续第 5 手以上赢牌（streak 由 table.js 维护）
 *   bluff_success 我下注/加注后全场弃牌，直接拿下底池
 *   sng_win       SNG 夺冠
 *
 * 优先级：牌力类 > 连胜 > 诈唬 > SNG 夺冠。一手牌只存一条高光，
 * 否则「四条 + 连胜 5」会写两条一样的牌局，战绩页看起来像刷屏。
 */
const ROYAL = 'royal_flush';
const QUADS = 'quads';
const STREAK5 = 'streak5';
const BLUFF = 'bluff_success';
const SNG_WIN = 'sng_win';

const TYPE_CN = {
  [ROYAL]: '皇家同花顺',
  [QUADS]: '四条',
  [STREAK5]: '连胜',
  [BLUFF]: '诈唬成功',
  [SNG_WIN]: 'SNG 夺冠'
};

/** 我这一手的牌型名（未摊牌 / 未赢时为空串） */
function evalName(g, seat) {
  const evals = (g && g.result && g.result.evals) || {};
  const e = evals[seat];
  return (e && e.name) || '';
}

/** 本手我最后一次下注/加注/全下的事件（找不到返回 null） */
function lastAggression(g, seat) {
  const ev = (g && g.events) || [];
  for (let i = ev.length - 1; i >= 0; i--) {
    const e = ev[i];
    if (e.type === 'hand_start') break;   // events 跨手累计，只看本手
    if (e.type === 'action' && e.seat === seat &&
        (e.action === 'bet' || e.action === 'raise' || e.action === 'allin')) {
      return e;
    }
  }
  return null;
}

function won(g, seat) {
  return !!g && !!g.result && (g.result.winners || []).indexOf(seat) >= 0;
}

/**
 * @param {object} g 结算态引擎 game（需 g.result）
 * @param {number} mySeat 我的座位号
 * @param {object} [opts] { streak: 连胜手数, sngWin: 是否 SNG 夺冠 }
 * @returns {string|null} 高光类型
 */
function detect(g, mySeat, opts) {
  const o = opts || {};
  if (!g || !g.result) return null;
  const seat = Number(mySeat) | 0;
  const isWin = won(g, seat);
  const name = evalName(g, seat);

  if (isWin && name === '皇家同花顺') return ROYAL;
  if (isWin && name === '四条') return QUADS;
  if (o.sngWin) return SNG_WIN;
  if (isWin && (Number(o.streak) || 0) >= 5) return STREAK5;
  if (isWin && g.result.type === 'fold' && lastAggression(g, seat)) return BLUFF;
  return null;
}

/** 徽章/飘字文案：`皇家同花顺`、`连胜 5 手` */
function label(type, streak) {
  if (type === STREAK5) return '连胜 ' + (Number(streak) || 5) + ' 手';
  return TYPE_CN[type] || '高光时刻';
}

module.exports = { detect, label, lastAggression, evalName, TYPE_CN,
  ROYAL, QUADS, STREAK5, BLUFF, SNG_WIN };
