/**
 * 牌桌视图派生纯函数（game / 状态 → view model 映射）
 *
 * 定位：把 table.js 内与实例状态、渲染时序、wx API 无关的「视图对象/列表派生组装」
 * 抽到这里，与 table-format（标量格式化）、table-geometry（几何坐标）同属一类
 * 可独立单测的纯函数模块。
 *
 * 约束：
 *  - 无 this、无页面 data、无 wx 调用、无闭包可变状态；入参进、结果出。
 *  - markBest 原地写传入卡片对象的 hi 字段，属调用方持有对象，不产生外部副作用。
 *  - table.js 保留同名方法薄转发，页面内既有 `this.xxx(...)` 调用点不动，
 *    把回归面压到最小；单一实现来源在本模块。
 */

const P = require('../core/poker-core.js');

/**
 * _mirrorDiffActs 的纯推断核心（可单测）。返回 [{seat, text, cls}]。
 * 对比上一帧基线 prev 与当前 players，推断弃牌/全下/跟注/加注/下注/过牌文案。
 *
 * @param {Object} prev 上一帧基线：bets/folded/allIn 按座位索引，actionSeat 上一行动权座
 * @param {Array} players 当前座位：seat/bet/folded/allIn
 * @param {number} currentBet 街内最高注
 */
function diffActLabels(prev, players, currentBet) {
  const out = [];
  players.forEach(p => {
    const beforeBet = Number(prev.bets[p.seat]);
    const wasFolded = !!prev.folded[p.seat];
    const wasAllIn = !!prev.allIn[p.seat];
    if (!wasFolded && p.folded) {
      out.push({ seat: p.seat, text: '弃牌', cls: 'act-f' });
      return;
    }
    if (!wasAllIn && p.allIn) {
      out.push({ seat: p.seat, text: '全下', cls: 'act-a' });
      return;
    }
    if (p.bet > beforeBet) {
      if (p.bet >= currentBet) {
        // += 到达当前注：增前街内有注是加注，无注是首个下注（与 actLabel 同口径）
        const verb = beforeBet > 0 ? '加注 ' : '下注 ';
        out.push({ seat: p.seat, text: verb + p.bet, cls: 'act-r' });
      } else {
        out.push({ seat: p.seat, text: '跟注', cls: '' });
      }
    } else if (p.bet === beforeBet && p.seat === prev.actionSeat &&
               currentBet === p.bet) {
      // bet 不变且该座位上一帧持有行动权且注 = 街内最高注 → 过牌。
      // 附 currentBet===p.bet 防 preflop 盲注位被误标（盲注推入后 bet=currentBet
      // 但从不是他的主动动作……严格说盲注位 actionSeat afterEach 会离开，正常
      // 帧序下不会命中；此判据宁空不错，边角漏标不误导）。
      out.push({ seat: p.seat, text: '过牌', cls: '' });
    }
  });
  return out;
}

/** 摊牌时把「最佳成手 5 张」标出来：传入 code 集合，给牌数据打 hi 标记 */
function markBest(cards, bestSet) {
  if (!bestSet) return cards;
  return cards.map(c => {
    c.hi = bestSet.has(c.code);
    return c;
  });
}

/** 展示串花色字形 → 机读码字母（引擎 result.evals[].hand 存的是 'A♠' 这类展示串） */
const SUIT_GLYPH_CODE = { '♠': 's', '♣': 'c', '♦': 'd', '♥': 'h' };

/**
 * 摊牌「最佳五张」转成 code 数组（5 张，缺失/异常返回 null）。
 * 优先 showdownReveal[seat].hand（引擎写的是 cardToCode 结果，好友镜像端也已重建）；
 * 回退 result.evals[seat].hand（展示串，'10' 归一成 'T'、花色字形换字母）。
 */
function bestFive(ev, reveal) {
  let arr = null;
  if (reveal && Array.isArray(reveal.hand) && reveal.hand.length === 5) {
    arr = reveal.hand;
  } else if (ev && Array.isArray(ev.hand) && ev.hand.length === 5) {
    arr = ev.hand.map(s => {
      if (typeof s !== 'string') return '';
      const t = s.replace(/^10/, 'T');
      if (t.length !== 2) return '';
      const suit = SUIT_GLYPH_CODE[t[1]] || t[1];
      return /^[2-9TJQKA]$/.test(t[0].toUpperCase()) && /^[scdh]$/.test(suit)
        ? t[0].toUpperCase() + suit : '';
    });
  }
  if (!arr) return null;
  const codes = arr.filter(c => typeof c === 'string' && /^[2-9TJQKA][scdh]$/.test(c));
  return codes.length === 5 ? codes : null;
}

/** 把 style 字段转风格条数组（每项 {label, pct}），pct = 字段值*100 取整。 */
function buildStyleBars(style) {
  if (!style) return [];
  return [
    { label: '激进', pct: Math.round((style.aggro || 0) * 100) },
    { label: '紧度', pct: Math.round((style.tight || 0) * 100) },
    { label: '诈唬', pct: Math.round((style.bluffFreq || 0) * 100) },
    { label: '英雄跟', pct: Math.round((style.heroCall || 0) * 100) },
    { label: '慢打', pct: Math.round((style.slowplay || 0) * 100) }
  ];
}

/**
 * 单手结算单数据（每手结束弹层）：从 game.result + 当前 players 推导每位玩家的本手盈亏。
 *
 * 口径与引擎写 p.net 一致：net = 本手赢得（awards 合计）− 本手投入（committed）。
 * 正常结算 awards 合计 === 全体 committed 合计，所有行 net 之和恒为 0；引擎
 * 「无人可赢按出资退回」的防御性退款分支不产生 awards 行（属损坏态兜底），
 * 这里不做额外修正，保持与 p.net 同源同口径。
 *
 * 参局判定（本地权威端与镜像端同口径，不依赖 hole 是否可见——镜像端弃牌者的
 * hole 会被快照置 null）：
 *   - 空位 / 提前站起且本手无投入无赢得（sittingOut）不计；
 *   - 已淘汰未发牌的座位（stack<=0 且 folded 且无投入无赢得）不计；
 *   - 中途站起者本手已投入筹码（committed>0）仍计入，否则账面不守恒；
 *   - 弃牌但零投入的在座玩家（stack>0）仍计入（盈亏 0），保证「各个玩家」齐全。
 * 底牌展示口径（与牌桌同源的 muck 礼仪）：
 *   - 我一定可见（seat === 0）；
 *   - 摊牌时写进 game.showdownReveal 的座位可见；
 *   - 其余弃牌/muck 座位 hole=null，渲染层画半透明牌背（不泄露信息）；
 *   - opts.revealMucked=true 时（单机 AI / SNG 桌，无真人对手隐私）所有在座者
 *     有 hole 就展示，方便复盘 AI 为什么弃牌。好友房必须保持 false。
 *   - 镜像端 p.hole 已由 loadSnapshot 重建为数字 id，公开者才有两张；muck 为空。
 * 公共牌取 game.board（缺失时回退 result.board），转成 code 字符串供渲染。
 * 最佳五张：摊牌者带 best（5 张 code，来自 showdownReveal[seat].hand / evals[seat].hand），
 * 渲染层据此在公共牌带与赢家底牌上套金框；弃牌局无 evals → best=null。
 *
 * 排序：净盈亏降序（赢家在前），同额按座位号升序。
 *
 * @param {Object} game 含 result（winners/awards/evals）与 players（seat/name/committed/folded/sittingOut/stack/hole）
 * @param {Object} [opts] { revealMucked:boolean } 是否展示弃牌者底牌（仅单机模式）
 * @returns {null|{rows: Array<{seat:number,name:string,committed:number,awarded:number,
 *   net:number,isMe:boolean,isWinner:boolean,folded:boolean,handName:string,
 *   hole:?string[],best:?string[]}>, pot:number, board:string[]}}
 */
function handSettlement(game, opts) {
  const result = game && game.result;
  if (!result || !Array.isArray(game.players)) return null;
  const revealMucked = !!(opts && opts.revealMucked);
  // 0.8.7 观战实况镜像：观战者没有自己的座位，不能把房间 0 号位当成「我」
  // （既会误标「（我）」，也会借 seat===0 泄露该真人的底牌）。
  const spectator = !!(opts && opts.spectator);
  const awardBySeat = {};
  (result.awards || []).forEach(a => {
    const s = Number(a && a.seat);
    if (!isFinite(s)) return;
    awardBySeat[s] = (awardBySeat[s] || 0) + (Number(a.amount) || 0);
  });
  const winSet = {};
  (result.winners || []).forEach(s => { winSet[Number(s)] = true; });
  const evals = result.evals || {};
  const rows = [];
  const toCode = c => (typeof c === 'string' ? c : P.cardToCode(c));
  game.players.forEach(p => {
    const seat = Number(p && p.seat);
    if (!isFinite(seat)) return;
    const awarded = awardBySeat[seat] || 0;
    const committed = Number(p.committed) || 0;
    if (p.sittingOut && committed <= 0 && awarded <= 0) return;
    if (p.folded && committed <= 0 && awarded <= 0 && (Number(p.stack) || 0) <= 0) return;
    const ev = evals[seat];
    // 底牌可见性：我 / 已亮牌 / 单机允许看弃牌
    const exposed = (!spectator && seat === 0) || revealMucked
      || !!(game.showdownReveal && game.showdownReveal[seat]);
    let hole = null;
    if (exposed && Array.isArray(p.hole) && p.hole.length === 2) {
      const codes = p.hole.slice(0, 2).map(toCode);
      if (codes.every(c => typeof c === 'string' && c.length === 2)) hole = codes;
    }
    rows.push({
      seat,
      name: p.name || ('座位' + seat),
      committed,
      awarded,
      net: awarded - committed,
      isMe: !spectator && seat === 0,
      isWinner: !!winSet[seat],
      folded: !!p.folded,
      handName: (ev && ev.name) || '',
      hole,
      best: bestFive(ev, game.showdownReveal && game.showdownReveal[seat])
    });
  });
  rows.sort((a, b) => (b.net - a.net) || (a.seat - b.seat));
  const rawBoard = (Array.isArray(game.board) && game.board.length)
    ? game.board : ((result && Array.isArray(result.board)) ? result.board : []);
  const board = rawBoard
    .map(toCode)
    .filter(c => typeof c === 'string' && c.length === 2);
  return { rows, pot: rows.reduce((s, r) => s + r.awarded, 0), board };
}

module.exports = {
  diffActLabels,
  markBest,
  buildStyleBars,
  handSettlement
};
