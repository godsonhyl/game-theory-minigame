/**
 * 复盘场景（替代 pages/replay）
 *
 * 数据源：本地 replay-store（AI / SNG / 好友房结算收割）或
 * 云端 poker_hand_replays（params.room 时读取房主存档）。
 * 纯展示逐街事件流，不重跑引擎。
 */
const { Scene } = require('../runtime/scene');
const theme = require('../runtime/theme');
const W = require('../ui/widgets');
const P = require('../../logic/core/poker-core.js');
const replayStore = require('../../logic/utils/replay-store');
const reviewCheck = require('../../logic/utils/review-check');
const { auth } = require('../../logic/utils/auth');

const C = theme.color;
const STREET_ORDER = { preflop: '翻牌前', flop: '翻牌圈', turn: '转牌圈', river: '河牌圈', showdown: '摊牌' };
// 街次过滤：'all' 看整手，其余只看该街并只亮到该街的公共牌
const TABS = [
  { key: 'all', label: '全部' },
  { key: 'preflop', label: '翻前' },
  { key: 'flop', label: '翻牌' },
  { key: 'turn', label: '转牌' },
  { key: 'river', label: '河牌' }
];
const STREET_CARDS = { all: 5, preflop: 0, flop: 3, turn: 4, river: 5 };

class ReplayScene extends Scene {
  onEnter(params) {
    super.onEnter(params);
    this.list = [];
    this.selected = 0;
    this.loading = true;
    this.tab = 'all';        // 街次过滤
    this.godView = false;    // 亮牌视角（只亮摊牌过的座位，见 draw）
    this.showCheck = false;  // 决策体检（替换事件流区域，二者不叠加）
    this._checkCache = null; // decisionCheck 结果缓存（蒙特卡洛不能每帧重算）
    this._checkKey = '';
    // 复盘页也可能从好友房分享链接进来（params.room），转发分享时透传房号。
    // 放在 record 早退之前：高光单条记录直接进场景时也要带 room。
    this.room = this.params.room || '';
    // 从战绩页的高光徽章进来时直接看单条（高光自带 events，不依赖 replay 缓存）
    if (this.params.record) {
      this.list = [this.params.record];
      this.loading = false;
      return;
    }
    this._load();
  }

  async _load() {
    try {
      if (this.params.room) {
        // auth.listRoomReplays 返回云端行数组 [{ owner_id, room_no, hand_no, payload, created_at }]，
        // 真正的复盘记录在 payload 里（{ handNo, mode, mySeat, date, sb, bb, players, board,
        // myHole, result, events }）。旧实现直接把行对象当记录用，导致 rec.events 全是 undefined。
        // 兼容已是裸记录的形态（如本地高光直接塞入）；没有 events 的条目（SNG 结算单等）过滤掉。
        const rows = await auth.listRoomReplays(this.params.room);
        const list = (Array.isArray(rows) ? rows : [])
          .map(r => (r && r.payload) ? r.payload : r)
          .filter(r => r && Array.isArray(r.events));
        this.list = list.reverse();
      } else {
        this.list = (replayStore.listAll() || []).slice().reverse();
      }
    } catch (e) {
      this.list = [];
    } finally {
      this.loading = false;
    }
  }

  /**
   * 把复盘记录的事件流按街归属标准化。
   *
   * ⚠️ 真实引擎的 action 事件**不带 street 字段**（只有 street 事件携带街名），
   * 旧 draw 直接用 `e.street === this.tab` 过滤会把所有动作都漏掉（undefined !== 'flop'）。
   * 这里按 legacy `pages/replay/replay.js` 的 buildStreets 口径跟踪当前街：
   *   - 维护 curStreet，遇 `type === 'street'` 推进；事件自带 street 也尊重
   *     （测试构造的事件直接带 street 而没有 street 事件）并同步推进 curStreet，
   *     让其后无 street 字段的收尾事件（hand_end 等）也归入正确的街；
   *   - 每个事件标注 `_street = e.street || curStreet`；
   *   - deal 事件的 e.cards 累计到 boardByStreet（按 e.street || curStreet 归入）；
   *   - action 事件的 amount 累计到 potByStreet（含补录的虚拟 blind）。
   * 返回 { events, boardByStreet, potByStreet }。events 是浅拷贝（不改原 rec.events）。
   */
  _buildStreets(rec) {
    const evs = Array.isArray(rec && rec.events) ? rec.events : [];
    const boardByStreet = { preflop: [], flop: [], turn: [], river: [], showdown: [] };
    const potByStreet = { preflop: 0, flop: 0, turn: 0, river: 0, showdown: 0 };
    let cur = 'preflop';
    const out = [];
    for (let i = 0; i < evs.length; i++) {
      const e = evs[i] || {};
      // 任何自带 street 的事件都视为「当前街」推进（不只 street 事件）：
      // 测试/高光伪造的事件流可能只有 action 自带 street 而没有 street 事件，
      // 此时让 cur 跟上，后续无 street 字段的收尾事件（如 hand_end）才能
      // 归入正确的街，draw 里才不会在「结束」行前打出错位的街标题。
      if (e.street) cur = e.street;
      const st = e.street || cur;
      // 浅拷贝避免污染 rec.events（与高光存档共用同一份 events 引用）
      out.push(Object.assign({}, e, { _street: st }));
      if (e.type === 'deal') {
        if (boardByStreet[st]) {
          (e.cards || []).forEach(c => { if (boardByStreet[st].indexOf(c) < 0) boardByStreet[st].push(c); });
        }
      } else if (e.type === 'action') {
        const amt = Number(e.amount) || 0;
        if (potByStreet[st] !== undefined) potByStreet[st] += amt;
      }
    }
    return { events: out, boardByStreet, potByStreet };
  }

  /**
   * 决策体检结果：按 选中记录 + 手数/日期 缓存，切页签/亮牌/重绘都复用同一份。
   * 每条街 600 次蒙特卡洛模拟，每帧算会明显掉帧，必须只在记录变化时算一次。
   */
  _reviewCheck(rec) {
    const key = this.selected + ':' + (rec && rec.handNo) + ':' + (rec && rec.date);
    if (this._checkKey !== key || !this._checkCache) {
      this._checkKey = key;
      try { this._checkCache = reviewCheck.decisionCheck(rec); }
      catch (e) { this._checkCache = { rows: [], reason: '体检计算失败' }; }
    }
    return this._checkCache;
  }

  /** 决策体检面板：与事件流共用右侧下半区，避免挤占已有信息层级 */
  _drawCheck(g, rec) {
    const check = this._reviewCheck(rec);
    W.text(g, '决策体检 · 当时胜率与所需赔率', 276, 208,
      { size: theme.font.xs, weight: '600', color: C.gold });
    if (!check.rows.length) {
      W.text(g, check.reason || '本手没有可体检的决策', 276, 240,
        { size: theme.font.sm, color: C.dim });
      return;
    }
    const toneColor = { strong: C.green, draw: C.blue, weak: C.red, neutral: C.muted };
    check.rows.forEach((r, i) => {
      const ry = 228 + i * 42;
      W.panel(g, 270, ry, 618, 38, { radius: 6, fill: C.bg, stroke: C.panelBorder });
      // 两行布局：第一行街次/动作 + 与推荐的差距；第二行胜率赔率 + 一句牌理。
      // 牌理放在右半区而不是第三行，避免 4 行 × 3 行文字挤到相邻面板边框。
      W.text(g, `${r.streetCn} · ${r.actionCn}${r.amount ? ' ' + r.amount : ''}`, 280, ry + 11,
        { size: theme.font.xs, weight: '600', color: C.gold });
      W.text(g, r.verdict.text, 878, ry + 11,
        { size: 9, color: toneColor[r.verdict.cls] || C.muted, align: 'right' });
      W.text(g, `胜率 ${r.equityPct} · 所需赔率 ${r.potOdds} · 推荐 ${r.recommended}`,
        280, ry + 28, { size: 9, color: C.muted, maxWidth: 270 });
      W.text(g, r.tip, 566, ry + 28, { size: 9, color: C.dim, maxWidth: 312 });
    });
  }

  draw(g) {
    const hit = this.router._manager.input;
    W.beginFrame(hit);
    W.topBar(g, hit, '对局复盘');

    // ── 左侧局列表 ──
    W.panel(g, 18, 58, 224, 352);
    W.text(g, '对局列表（' + this.list.length + '）', 32, 82, { size: theme.font.md, weight: '600', color: C.gold });
    if (!this.list.length) {
      W.text(g, this.loading ? '加载中…' : '还没有复盘记录', 32, 116, { size: theme.font.sm, color: C.dim });
    } else {
      this.list.slice(0, 11).forEach((r, i) => {
        const y = 100 + i * 27;
        const sel = i === this.selected;
        W.panel(g, 28, y, 204, 23, {
          radius: 5, fill: sel ? C.panelLight : C.bg,
          stroke: sel ? C.gold : C.panelBorder
        });
        W.text(g, `第 ${r.handNo} 手 · ${r.mode === 'sng' ? 'SNG' : r.mode === 'friend' ? '好友房' : 'AI'}`,
          38, y + 11, { size: theme.font.xs, color: sel ? C.gold : C.text });
        hit.addHit(28, y, 204, 23, () => { this.selected = i; }, { tag: 'replay:' + i });
      });
    }

    // ── 右侧详情 ──
    W.panel(g, 256, 58, 652, 352);
    const rec = this.list[this.selected];
    if (!rec) {
      W.text(g, '完成一局后即可在此逐街复盘', 582, 230, { size: theme.font.md, color: C.dim, align: 'center' });
      return;
    }

    const boardAll = rec.board || [];
    // 街次过滤下的公共牌：只显示到所选街为止
    const shownBoard = boardAll.slice(0, Math.min(boardAll.length, STREET_CARDS[this.tab] == null ? 5 : STREET_CARDS[this.tab]));
    const myHole = (rec.myHole || []).map(id => P.cardToStr(id)).join(' ');
    const board = (this.tab === 'all' ? boardAll : shownBoard).map(id => P.cardToStr(id)).join(' ');
    const winners = (rec.result && rec.result.winners) || [];
    const awards = (rec.result && rec.result.awards) || [];
    const myAward = awards.filter(a => a.seat === rec.mySeat).reduce((s, a) => s + a.amount, 0);
    const playerName = seat => {
      const p = (rec.players || []).find(x => x.seat === seat);
      return p ? p.name : ('座位' + seat);
    };

    W.text(g, `第 ${rec.handNo} 手  ·  ${new Date(rec.date || Date.now()).toLocaleString()}`,
      276, 82, { size: theme.font.md, weight: '700', color: C.gold });
    W.text(g, '我的底牌：' + (myHole || '—'), 276, 108, { size: theme.font.sm, color: C.white });
    W.text(g, '公共牌：' + (board || '—'), 276, 128, { size: theme.font.sm, color: C.text });
    W.text(g, winners.map(playerName).join('、') + ' 获胜' +
      (myAward ? `（我 +${myAward}）` : ''), 276, 148, {
      size: theme.font.sm, weight: '600', color: myAward ? C.green : C.muted
    });

    // 街次页签 + 上帝视角开关
    TABS.forEach((t, i) => {
      const x = 276 + i * 66;
      const on = this.tab === t.key;
      W.panel(g, x, 158, 60, 20, {
        radius: 5, fill: on ? C.panelLight : C.bg, stroke: on ? C.gold : C.panelBorder
      });
      W.text(g, t.label, x + 30, 168, {
        size: theme.font.xs, color: on ? C.gold : C.muted, align: 'center'
      });
      hit.addHit(x, 158, 60, 20, () => { this.tab = t.key; }, { tag: 'replay:tab:' + t.key });
    });
    const godOn = this.godView;
    W.panel(g, 616, 158, 96, 20, {
      radius: 5, fill: godOn ? C.panelLight : C.bg, stroke: godOn ? C.green : C.panelBorder
    });
    W.text(g, '亮牌视角', 664, 168, {
      size: theme.font.xs, color: godOn ? C.green : C.muted, align: 'center'
    });
    hit.addHit(616, 158, 96, 20, () => { this.godView = !this.godView; }, { tag: 'replay:god' });
    const checkOn = this.showCheck;
    W.panel(g, 720, 158, 96, 20, {
      radius: 5, fill: checkOn ? C.panelLight : C.bg, stroke: checkOn ? C.blue : C.panelBorder
    });
    W.text(g, '决策体检', 768, 168, {
      size: theme.font.xs, color: checkOn ? C.blue : C.muted, align: 'center'
    });
    hit.addHit(720, 158, 96, 20, () => { this.showCheck = !this.showCheck; }, { tag: 'replay:check' });
    W.divider(g, 276, 184, 612);

    // 决策体检与逐街事件流共用右侧下半区：同一时刻只看一种，不叠加不遮挡。
    if (this.showCheck) {
      this._drawCheck(g, rec);
      return;
    }

    // 亮牌视角：只显示「摊牌过的座位」（result.evals 的 key）的底牌。
    // 复盘记录本身只存我的底牌——别人没摊牌就没有底牌数据，这里不编造，
    // 用「摊牌座位」这个真实口径，避免出现「上帝视角却没有数据源」的空壳。
    if (this.godView) {
      const evals = (rec.result && rec.result.evals) || {};
      const seats = Object.keys(evals).map(Number).filter(s => s !== rec.mySeat);
      const txt = seats.length
        ? seats.map(s => playerName(s) + ' ' + String((evals[s] && evals[s].name) || '')).join('   ')
        : '本手无人摊牌（弃牌结束）';
      W.text(g, '摊牌：' + txt, 276, 192, { size: theme.font.xs, color: C.gold, maxWidth: 600 });
    }

    // 逐街事件（按街次过滤）
    // ⚠️ 引擎 action 事件不带 street 字段，必须用 _buildStreets 标准化后的 _street 过滤。
    const built = this._buildStreets(rec);
    const normEvents = built.events;
    const events = normEvents.filter(e =>
      this.tab === 'all' || e._street === this.tab || e.type === 'hand_start');
    let y = 208;
    let lastStreet = '';
    for (let i = 0; i < events.length && y < 392; i++) {
      const e = events[i];
      // street 事件：只做街标题分隔，不打印自身
      if (e.type === 'street') {
        const st = STREET_ORDER[e._street] || e._street || '';
        if (st && st !== lastStreet) {
          W.text(g, '── ' + st + ' ──', 276, y, { size: theme.font.xs, weight: '600', color: C.gold });
          y += 18;
          lastStreet = st;
        }
        continue;
      }
      // 动作/结束事件：街变化时先打街标题（事件自带 street 而无 street 事件时也能分组）
      if (e.type !== 'hand_start') {
        const st = STREET_ORDER[e._street] || e._street || '';
        if (st && st !== lastStreet) {
          W.text(g, '── ' + st + ' ──', 276, y, { size: theme.font.xs, weight: '600', color: C.gold });
          y += 18;
          lastStreet = st;
        }
      }
      if (e.type === 'action' || e.type === 'hand_end') {
        const label = e.action === 'blind' ? (e.amount + ' 盲注')
          : (P.ACTION_CN[e.action] || e.action || '结束') + (e.amount ? ' ' + e.amount : '');
        const who = e.seat !== undefined && e.seat !== null ? playerName(e.seat) : '系统';
        W.text(g, who + '  ' + label, 290, y, { size: theme.font.xs, color: C.muted });
        y += 17;
      }
    }
  }
}

module.exports = { ReplayScene };
