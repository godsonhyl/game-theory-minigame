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
        const rows = await auth.listRoomReplays(this.params.room);
        this.list = Array.isArray(rows) ? rows.slice().reverse() : [];
      } else {
        this.list = (replayStore.listAll() || []).slice().reverse();
      }
    } catch (e) {
      this.list = [];
    } finally {
      this.loading = false;
    }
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
    W.divider(g, 276, 184, 612);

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
    const events = (rec.events || []).filter(e => this.tab === 'all' || e.street === this.tab || e.type === 'hand_start');
    let y = 208;
    let lastStreet = '';
    for (let i = 0; i < events.length && y < 392; i++) {
      const e = events[i];
      const st = STREET_ORDER[e.street] || e.street || '';
      if (st && st !== lastStreet) {
        W.text(g, '── ' + st + ' ──', 276, y, { size: theme.font.xs, weight: '600', color: C.gold });
        y += 18;
        lastStreet = st;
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
