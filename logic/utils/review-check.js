'use strict';

/**
 * 复盘决策体检 + 结算单教学角标（纯函数，不依赖引擎实例、不产实时行动建议）
 *
 * 数据来源只有复盘记录 rec.events / rec.myHole / rec.board / rec.players 和引擎的
 * 静态工具 quickEquity / detectDraws；胜率用固定 seed 的蒙特卡洛（同局同街结果稳定，
 * 复盘来回切换不会跳数字）。牌理文案复用 advisor.explainAdvice，与练习模式教练卡同口径。
 * 合规边界同「每日一题」/「起手牌热力表」：只在对局结束后做静态复盘科普，
 * 不在对局中调用、不给实时该出什么牌的提示。
 */
const P = require('../core/poker-core.js');
const advisor = require('./advisor');

const STREET_CN = { preflop: '翻牌前', flop: '翻牌圈', turn: '转牌圈', river: '河牌圈', showdown: '摊牌' };
const ACTION_CN = {
  blind: '盲注', call: '跟注', check: '过牌', bet: '下注',
  raise: '加注', allin: '全下', fold: '弃牌'
};
// 街名 → 该街应亮出的公共牌张数（事件流缺 deal 时按 rec.board 兜底切）
const STREET_BOARD = { preflop: 0, flop: 3, turn: 4, river: 5, showdown: 5 };
const EQUITY_ITERS = 600;

/** 把复盘事件标准化成带 _street 的浅拷贝（与 ReplayScene._buildStreets 同口径） */
function normalizeEvents(rec) {
  const evs = Array.isArray(rec && rec.events) ? rec.events : [];
  let cur = 'preflop';
  return evs.map(e => {
    const x = e || {};
    if (x.street) cur = x.street;
    return Object.assign({}, x, { _street: x.street || cur });
  });
}

/** 该街应该看到的公共牌：优先用事件里真实发出的 deal，缺则按街名切 rec.board */
function boardForStreet(rec, street, dealt) {
  if (dealt.length) return dealt.slice(0, 5);
  const n = STREET_BOARD[street];
  return ((rec && rec.board) || []).slice(0, n == null ? 0 : n);
}

/**
 * 从胜率与所需赔率推「推荐方向」，口径与 P.advise 一致（±12% / 0.6 倍阈值）。
 * 只做复盘对照，不生成给玩家在对局中看的实时建议。
 */
function recommend(eq, odds, drawOuts, toCallZero) {
  if (eq > odds + 0.12) return toCallZero ? '下注' : '加注/跟注';
  if (drawOuts >= 8 && odds > 0) return '听牌跟注';
  if (eq < odds * 0.6) return '弃牌';
  return toCallZero ? '过牌' : '跟注/过牌';
}

/** 实际动作与推荐方向的差距（粗粒度：继续投入 / 退出） */
function verdictOf(action, rec) {
  const invest = action === 'call' || action === 'bet' || action === 'raise' || action === 'allin';
  const recInvest = rec.indexOf('弃牌') < 0;
  if (invest === recInvest) return { text: '与推荐方向一致', cls: 'strong' };
  return invest
    ? { text: '比推荐更激进', cls: 'draw' }
    : { text: '比推荐更保守', cls: 'neutral' };
}

/**
 * 决策体检：找出「我」在每条街的第一个实质动作，回算当时胜率 / 所需赔率 / 牌理。
 * @param {Object} rec 复盘记录（replay-store.buildReplayPayload 的产出）
 * @param {Object} [opts] { iters } 迭代次数（测试可缩小）
 * @returns {{ rows: Array, reason: string }} rows 最多 4 条（四条街各一条）
 */
function decisionCheck(rec, opts) {
  const o = opts || {};
  const mySeat = rec && rec.mySeat;
  const hole = rec && rec.myHole;
  if (!rec || mySeat === undefined || mySeat === null
    || !Array.isArray(hole) || hole.length !== 2) {
    return { rows: [], reason: '本局没有我的底牌，无法体检' };
  }
  const evs = normalizeEvents(rec);
  if (!evs.length) return { rows: [], reason: '本局没有事件流' };

  const players = Array.isArray(rec.players) ? rec.players : [];
  const folded = new Set();
  const dealt = [];
  let pot = 0;
  let streetStartPot = 0;   // 本街开始时已进池的筹码（用来判断「是否有人下注到我」）
  let lastStreet = '';
  const seen = new Set();
  const rows = [];

  for (let i = 0; i < evs.length; i++) {
    const e = evs[i];
    const st = e._street;
    if (st !== lastStreet) { streetStartPot = pot; lastStreet = st; }
    if (e.type === 'deal') {
      (e.cards || []).forEach(c => { if (dealt.indexOf(c) < 0) dealt.push(c); });
    } else if (e.type === 'action') {
      const amt = Number(e.amount) || 0;
      const mine = e.seat === mySeat;
      const action = e.action;
      // 我这条街的第一个实质动作（盲注不算主动决策）就是体检点。
      // potBefore = 我行动前已进池的筹码（含补录的盲注与本街对手先手投入）。
      if (mine && action && action !== 'blind' && !seen.has(st)) {
        seen.add(st);
        const potBefore = pot;
        const facingBet = potBefore > streetStartPot;
        const toCall = action === 'call' ? amt : 0;
        const odds = (potBefore + toCall) > 0 ? toCall / (potBefore + toCall) : 0;
        const board = boardForStreet(rec, st, dealt);
        // 对手数 = 在座玩家减去已弃牌者与自己，至少 1 才有意义
        const alive = players.filter(p => p && p.seat !== mySeat && !folded.has(p.seat)).length;
        const opponents = Math.max(1, alive || 1);
        let eq = 0;
        try {
          const seed = String(rec.handNo || 0) + ':' + st + ':' + String(rec.date || 0);
          const r = P.quickEquity(hole, board, opponents, o.iters || EQUITY_ITERS, P.createRng(seed));
          eq = r.equity;
        } catch (err) { eq = 0; }
        const draws = (() => { try { return P.detectDraws(hole, board); } catch (e2) { return { outs: 0, desc: '' }; } })();
        const equityPct = (eq * 100).toFixed(1) + '%';
        // 主动下注/加注/过牌时没有「跟注所需赔率」，写 — 而不是 0.0%（会被误读成免费跟注）。
        const potOdds = toCall > 0 ? (odds * 100).toFixed(1) + '%' : '—';
        const toCallZero = !facingBet;
        let tone = 'neutral';
        if (toCallZero) tone = eq > 0.65 ? 'strong' : 'neutral';
        else if (eq > odds + 0.12) tone = 'strong';
        else if (draws.outs >= 8) tone = 'draw';
        else if (eq < odds * 0.6) tone = 'weak';
        const advice = {
          equityPct, potOdds, tone, drawOuts: draws.outs || 0,
          drawDesc: draws.desc || '', text: ''
        };
        const ex = advisor.explainAdvice(advice, { street: st, toCallZero });
        const recDir = recommend(eq, odds, draws.outs || 0, toCallZero);
        rows.push({
          street: st,
          streetCn: STREET_CN[st] || st,
          action,
          actionCn: ACTION_CN[action] || action || '动作',
          amount: amt,
          pot: potBefore,
          toCall,
          opponents,
          equity: eq,
          equityPct,
          potOdds,
          board: board.slice(),
          tip: ex.tip,
          cls: ex.cls,
          recommended: recDir,
          verdict: verdictOf(action, recDir)
        });
      }
      pot += amt;
      if (action === 'fold' && e.seat !== undefined && e.seat !== null) folded.add(e.seat);
    }
  }
  return {
    rows: rows.slice(0, 4),
    reason: rows.length ? '' : '本手没有我的主动决策（可能全程盲注或中途站起）'
  };
}

/**
 * 结算单教学角标：一句静态牌理，说明「这手为什么赢」。
 * 只在手牌结束后显示，不构成实时辅助；数据来自 handSettlement 的 rows/board。
 */
function settlementTip(data) {
  const rows = (data && data.rows) || [];
  const winner = rows.filter(r => r.isWinner)[0];
  if (!winner) return '本手无人获胜';
  const showdown = rows.some(r => r.isWinner && Array.isArray(r.best) && r.best.length === 5);
  if (!showdown) return '无人摊牌 · 靠下注压力让对手弃牌取胜';
  return '金框 = 最佳五张 · ' + (winner.handName || '成手') + ' 是本手最大成手';
}

module.exports = {
  STREET_CN, ACTION_CN, STREET_BOARD, EQUITY_ITERS,
  normalizeEvents, boardForStreet, recommend, verdictOf,
  decisionCheck, settlementTip
};
