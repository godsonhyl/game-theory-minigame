/**
 * 对手读数（本桌滚动统计）
 *
 * 定位：给「长按对手头像」的读数卡提供数据。旧小程序版这段逻辑内嵌在 table.js
 * 的 `_computeOppCard` 里（与页面 data 强耦合，无法单测），小游戏重写时把口径
 * 抽成无状态纯函数模块：入参是「谁在哪条街做了什么」，出参是可直接渲染的文案。
 *
 * 口径（与 style-analyzer 对齐，便于两处读数不打架）：
 *   - VPIP：翻前自愿进池手数 / 总手数。**被动投盲与免费过牌不计**；
 *     同一手内多次动作（先跟后加）只计一次 —— 用 vpipMark 记住「本手已计」。
 *   - AGG：翻后 (raise + allin) / max(call, 1)，与 style-analyzer 同式。
 *   - 摊牌：只统计真摊牌（result.evals 在场）的座位，弃牌结束不计。
 *
 * 说明：这是**本桌**读数，不是长期画像（长期画像在 profile 页用 replay-store 算）。
 * 样本 < 4 手时明确标注「样本少」，避免 2 手样本就给人贴标签。
 *
 * 纯函数 + 由调用方持有的可变 book，无 wx / 无 RNG / 无引擎依赖，可直接单测。
 */

/** VPIP 紧/松分界：本桌样本少，比 style-analyzer 的 0.28 略敏感 */
const VPIP_LOOSE = 0.24;
/** AGG 被动/主动分界 */
const AGG_PASSIVE = 0.8;
/** 低于此手数不贴风格标签 */
const MIN_SAMPLE = 4;

function create(seat) {
  return {
    seat,
    hands: 0,          // 参与的手数（noteHandStart 累加）
    vpipHands: 0,      // 翻前自愿进池手数
    vpipMark: -1,      // 本手是否已计入 vpipHands（存 handNo）
    preflopRaise: 0,
    postAgg: 0,
    postCall: 0,
    folds: 0,
    showdowns: 0,
    showdownWins: 0,
    last: []           // 最近 6 个动作（马脚判定用）
  };
}

function createBook(seats) {
  return (seats || []).map(create);
}

function noteHandStart(book) {
  (book || []).forEach(s => { s.hands++; });
}

/**
 * 记一次动作。
 * @param {number} seat 座位
 * @param {string} street 'preflop'|'flop'|'turn'|'river'|'showdown'
 * @param {string} action 'fold'|'check'|'call'|'raise'|'allin'
 */
function noteAction(book, seat, street, action) {
  const s = (book || [])[seat];
  if (!s || !action) return;
  const st = street || 'preflop';
  if (st === 'preflop') {
    if (action === 'call' || action === 'raise' || action === 'allin') {
      if (action === 'raise') s.preflopRaise++;
      if (s.vpipMark !== s.hands) { s.vpipMark = s.hands; s.vpipHands++; }
    }
  } else if (st !== 'showdown') {
    if (action === 'raise' || action === 'allin') s.postAgg++;
    else if (action === 'call') s.postCall++;
  }
  if (action === 'fold') s.folds++;
  s.last.push(action);
  if (s.last.length > 6) s.last.shift();
}

/** 真摊牌结算：seats 为参与摊牌的座位，awards 为结算分钱列表 */
function noteShowdown(book, seats, awards) {
  const won = {};
  (awards || []).forEach(a => { if (a && Number(a.amount) > 0) won[a.seat] = true; });
  (seats || []).forEach(seat => {
    const s = (book || [])[seat];
    if (!s) return;
    s.showdowns++;
    if (won[seat]) s.showdownWins++;
  });
}

/** 汇总成渲染用对象（不返回内部引用，调用方可随意缓存） */
function summarize(book, seat) {
  const s = (book || [])[seat];
  if (!s) return null;
  const hands = s.hands || 0;
  const vpip = hands ? s.vpipHands / hands : 0;
  const agg = s.postAgg / Math.max(1, s.postCall);
  const tight = vpip < VPIP_LOOSE;
  const passive = agg < AGG_PASSIVE;
  return {
    seat,
    hands,
    vpip,
    vpipPct: hands ? Math.round(vpip * 100) + '%' : '—',
    agg,
    aggText: (s.postAgg + s.postCall) > 0 ? agg.toFixed(2) + ' : 1' : '—',
    tight,
    passive,
    styleLabel: hands < MIN_SAMPLE ? '样本少' : (tight ? (passive ? '紧弱' : '紧凶') : (passive ? '松弱' : '松凶')),
    showdowns: s.showdowns,
    showdownText: s.showdowns ? s.showdowns + ' 次' : '—',
    sampleEnough: hands >= MIN_SAMPLE
  };
}

/**
 * 马脚提示：把统计翻成一句可执行的读人结论。
 * 规则按「最显著特征优先」排列，命中即返回，不做加权打分（避免假精确）。
 */
function tell(book, seat) {
  const s = (book || [])[seat];
  if (!s) return '';
  const sum = summarize(book, seat);
  if (!sum || s.hands < 3) return '刚上桌，读数还不足，先按紧手对待';

  const recent = s.last.slice(-3);
  if (recent.length === 3 && recent.every(a => a === 'fold')) {
    return '连着弃了几手，可能要反扑——他突然入池时别轻易放行';
  }
  if (sum.vpip >= 0.55 && sum.agg < 0.6) {
    return '翻前爱入池、翻后很少加注：跟注型，价值下注能收钱';
  }
  if (sum.vpip >= 0.5 && sum.agg >= 1.6) {
    return '又松又凶，范围很宽：拿到强牌别慢打，直接加注榨取';
  }
  if (sum.vpip < 0.15 && s.hands >= MIN_SAMPLE) {
    return '翻前极挑，一加注基本是真牌——中等牌别硬顶他的加注';
  }
  if (sum.agg >= 2) {
    return '翻后频繁加注，可能在用下注施压，别被尺度吓退';
  }
  if (s.showdowns >= 2 && s.showdownWins === 0) {
    return '摊牌还没赢过，留意他是否习惯带弱牌到摊牌';
  }
  if (sum.vpip >= 0.3) {
    return '入池频率偏高，位置不利时别给他便宜看牌';
  }
  return '打法平稳，没明显漏洞，按标准范围读他';
}

module.exports = {
  VPIP_LOOSE, AGG_PASSIVE, MIN_SAMPLE,
  createBook, noteHandStart, noteAction, noteShowdown, summarize, tell
};
