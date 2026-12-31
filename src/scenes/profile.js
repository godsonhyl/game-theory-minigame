/**
 * 战绩场景（替代 pages/profile）
 *
 * 数据源：云端 poker_records（auth.listRecords）+ 本地 SNG 结算单。
 * 图表计算完全复用 logic/utils/chart-stats.js 纯函数，用 Canvas 柱状绘制。
 */
const { Scene } = require('../runtime/scene');
const theme = require('../runtime/theme');
const W = require('../ui/widgets');
const { auth } = require('../../logic/utils/auth');
const chartStats = require('../../logic/utils/chart-stats');
const sngStore = require('../../logic/utils/sng-store');
const highlightStore = require('../../logic/utils/highlight-store');
const styleAnalyzer = require('../../logic/utils/style-analyzer');   // 打法画像（吃本地复盘缓存存量）
const replayStore = require('../../logic/utils/replay-store');        // 风格画像的数据源

const C = theme.color;

class ProfileScene extends Scene {
  onEnter(params) {
    super.onEnter(params);
    this.records = [];
    this.loading = true;
    // 风格画像：吃本地复盘缓存的行为统计（纯客户端、无网络），同步计算一次，
    // 这样测试在 _load（拉云端战绩）完成前也能读到 styleAnalysis。
    // analyze 在样本 < styleAnalyzer.VPipMin(10) 时返回 { sample, insufficient: true }。
    try {
      this.styleAnalysis = styleAnalyzer.analyze(replayStore.listAll() || []);
    } catch (e) {
      this.styleAnalysis = { sample: 0, insufficient: true };
    }
    this._load();
  }

  async _load() {
    try {
      if (!this.router.app.globalData.ready) await this.router.app.login();
      this.records = await auth.listRecords(20);
    } catch (e) {
      this.records = [];
    } finally {
      this.loading = false;
    }
  }

  draw(g) {
    const hit = this.router._manager.input;
    W.beginFrame(hit);
    W.topBar(g, hit, '我的战绩', { right: '签到领卡', onRight: () => this._claim() });

    const p = this.router.app.globalData.profile || {};
    const rows = this.records;
    const win = chartStats.computeWinRate(rows);
    const types = chartStats.computeHandTypes(rows);
    const net = chartStats.computeNetTrend(rows);

    // ── 左侧：档案 + 汇总 ──
    W.panel(g, 18, 58, 274, 352);
    const name = p.nickname || '玩家';
    W.avatar(g, name, 60, 98, 26);
    W.text(g, name, 98, 88, { size: theme.font.lg, weight: '700' });
    W.text(g, '房卡 ' + (p.room_cards == null ? '-' : p.room_cards) +
      '  ·  累计 ' + (p.total_hands == null ? rows.length : p.total_hands) + ' 手',
      98, 112, { size: theme.font.xs, color: C.muted });
    W.divider(g, 32, 138, 246);

    W.text(g, '总胜率', 34, 164, { size: theme.font.sm, color: C.muted });
    W.text(g, win.overallPct + '%', 276, 164, {
      size: theme.font.xl, weight: '700', color: C.gold, align: 'right'
    });
    W.text(g, '累计净盈亏', 34, 198, { size: theme.font.sm, color: C.muted });
    W.text(g, net.sumText, 276, 198, {
      size: theme.font.xl, weight: '700',
      color: net.sum >= 0 ? C.green : C.red, align: 'right'
    });
    W.divider(g, 32, 222, 246);
    W.text(g, '牌型分布', 34, 242, { size: theme.font.md, weight: '600', color: C.gold });
    if (!types.length) {
      W.text(g, '暂无战绩数据', 34, 262, { size: theme.font.sm, color: C.dim });
    } else {
      // 最多 5 行、紧凑行距（行高 16、进度条高 6），为底部「打法画像」腾出空间。
      // 旧实现 7 行 × 行高 20 会占到 y=386，挤掉了画像区块（面板底边 410）。
      types.slice(0, 5).forEach((t, i) => {
        const y = 262 + i * 16;
        W.text(g, t.name, 34, y, { size: theme.font.xs });
        W.text(g, String(t.count), 276, y, { size: theme.font.xs, color: C.muted, align: 'right' });
        W.roundRect(g, 110, y - 3, 120, 6, 3, C.panelLight);
        W.roundRect(g, 110, y - 3, Math.max(2, 120 * t.pct / 100), 6, 3, C.gold);
      });
    }

    // 打法画像：吃本地复盘缓存的行为统计（VPIP / AGG / 摊牌胜率 → 四象限）。
    // 样本 < 10 局时 analyze 返回 insufficient，显示「样本不足」提示，不硬算。
    W.divider(g, 32, 338, 246);
    W.text(g, '打法画像', 34, 350, { size: theme.font.sm, weight: '600', color: C.gold });
    const sa = this.styleAnalysis;
    if (!sa || sa.insufficient) {
      const n = sa && typeof sa.sample === 'number' ? sa.sample : 0;
      W.wrapText(g, '样本不足（' + n + '/10 局），多打几局再看风格画像', 34, 364, 240, 14,
        { size: theme.font.xs, color: C.dim, maxLines: 2 });
    } else {
      // 第一行：象限 + VPIP + AGG（金色文本色，maxWidth 防溢出）
      W.text(g, sa.quadrant + ' · VPIP ' + sa.vpipPct + ' · AGG ' + sa.aggText,
        34, 366, { size: theme.font.xs, color: C.gold, maxWidth: 246 });
      // 第二行：首条行为观察（描述性、不评判），单行截断
      if (sa.observations && sa.observations[0]) {
        W.text(g, sa.observations[0], 34, 380,
          { size: theme.font.xs, color: C.dim, maxWidth: 240 });
      } else if (sa.sdWinPct) {
        W.text(g, '摊牌胜率 ' + sa.sdWinPct, 34, 380,
          { size: theme.font.xs, color: C.dim, maxWidth: 240 });
      }
    }

    // ── 右上：胜率曲线 + 盈亏走势 ──
    W.panel(g, 306, 58, 602, 168);
    W.text(g, '胜率曲线（每 10 手）', 324, 82, { size: theme.font.md, weight: '600', color: C.gold });
    const chunks = win.chunks.slice(-12);
    chunks.forEach((c, i) => {
      const bw = 36, gap = 8;
      const bx = 324 + i * (bw + gap);
      const maxH = 56;
      const h = Math.max(2, maxH * c.pct / 100);
      W.roundRect(g, bx, 146 - h, bw, h, 3, c.color || C.green);
      W.text(g, c.pct + '%', bx + bw / 2, 152, { size: 9, color: C.muted, align: 'center' });
    });
    W.divider(g, 324, 172, 566);
    W.text(g, '盈亏走势', 324, 192, { size: theme.font.sm, color: C.muted });
    const bars = net.bars.slice(-16);
    const baseY = 212;
    bars.forEach((b, i) => {
      const bw = 24, gap = 8;
      const bx = 430 + i * (bw + gap);
      const bh = Math.max(2, 14 * b.scale);
      W.roundRect(g, bx, b.cls === 'up' ? baseY - bh : baseY, bw, bh, 2,
        b.cls === 'up' ? C.green : C.red);
    });

    // ── 右下：最近战绩 + SNG 结算 ──
    W.panel(g, 306, 238, 602, 172);
    W.text(g, '最近战绩', 324, 260, { size: theme.font.md, weight: '600', color: C.gold });
    const sngs = sngStore.list();
    if (sngs.length) {
      // 防御性：sng-store 旧格式存 me.placement，新格式可能改用 myPlace，两者都兜住。
      const last = sngs[0];
      const place = last.me ? last.me.placement : (last.myPlace || 1);
      W.text(g, '最近 SNG：第 ' + place + ' 名', 886, 260, {
        size: theme.font.xs, color: C.gold, align: 'right'
      });
    }
    // 高光徽章：本地 highlight-store 的条数（单条记录派生，天然一致），点开可回放
    const hls = highlightStore.listAll();
    if (hls.length) {
      W.text(g, '★ 高光 ' + hls.length + ' 条', 700, 260, {
        size: theme.font.xs, color: C.gold, align: 'right'
      });
      hit.addHit(612, 248, 100, 20, () => this._openHighlights(hls), { tag: 'highlights' });
    }
    if (!rows.length) {
      W.text(g, this.loading ? '加载中…' : '还没有对局记录，去 AI 对战打一手吧',
        324, 296, { size: theme.font.sm, color: C.dim });
    } else {
      rows.slice(0, 5).forEach((r, i) => {
        const y = 280 + i * 24;
        const won = !!r.won;
        W.text(g, won ? '胜' : '负', 326, y, {
          size: theme.font.xs, weight: '700', color: won ? C.green : C.red
        });
        W.text(g, (r.hand_type || (won ? '获胜' : '未中牌')) + '  ·  ' +
          String(r.created_at || '').slice(0, 16).replace('T', ' '), 356, y,
          { size: theme.font.xs, color: C.muted });
        W.text(g, (Number(r.net) >= 0 ? '+' : '') + (r.net || 0), 886, y, {
          size: theme.font.sm, weight: '700',
          color: Number(r.net) >= 0 ? C.green : C.red, align: 'right'
        });
      });
    }
  }

  /** 高光列表：点一条直接进复盘页看那一手（不依赖 replay 缓存，高光自带 events） */
  _openHighlights(list) {
    const recent = list.slice(-5).reverse();
    const labels = recent.map(r => {
      const d = new Date(r.date || Date.now());
      return highlightStore.summarize(r, r.type) + ' · 第 ' + r.handNo + ' 手 · ' +
        (d.getMonth() + 1) + '/' + d.getDate();
    });
    this.router.actionSheet(labels).then(idx => {
      if (idx < 0 || !recent[idx]) return;
      const { ReplayScene } = require('./replay');
      this.router.push(ReplayScene, { record: recent[idx] });
    });
  }

  /** 签到领卡：rpc 真实契约是已领过仍 ok:true,gained:0,roomCards——判 gained 而非 ok，
   *  否则会给已领用户 toast「+0 张房卡」。服务端回传的 roomCards 是权威余额，
   *  回写本地 profile 让本页「房卡 N」立即刷新（不用等下次登录拉档案）。 */
  async _claim() {
    try {
      const res = await auth.claimDailyCards();
      if (res && res.roomCards != null) {
        this.router.app.globalData.profile = Object.assign(
          {}, this.router.app.globalData.profile || {}, { room_cards: res.roomCards });
      }
      this.router.toast(res && res.gained > 0
        ? '已领取每日房卡 +' + res.gained : '今日已领取');
    } catch (e) {
      this.router.toast('领取失败：' + (e && e.message ? e.message : '请重试'));
    }
  }
}

module.exports = { ProfileScene };
