/**
 * 首页场景（替代 pages/index）
 *
 * 布局：左侧玩家与模式入口，右侧好友房与合规说明。
 * 云端能力（登录/建房/查房/签到/昵称）全部复用 logic/utils/auth.js。
 */
const { Scene } = require('../runtime/scene');
const theme = require('../runtime/theme');
const W = require('../ui/widgets');
const { auth } = require('../../logic/utils/auth');
const { puzzleForDate } = require('../../logic/utils/puzzles');
const replayStore = require('../../logic/utils/replay-store');
const progressStore = require('../../logic/utils/progress-store');

const C = theme.color;

class HomeScene extends Scene {
  onEnter(params) {
    super.onEnter(params);
    this.myRooms = [];
    this._refreshLocal();
    this._loadRooms();
  }

  /** 从牌桌/复盘页返回时刷新本地派生数据（进度存档、复盘条数） */
  onResume() {
    this._refreshLocal();
  }

  /**
   * 首页是逐帧重绘的，wx.getStorageSync 是同步调用的本地 IO：
   * 放在 draw 里等于每帧读一次存储（小白条卡顿的来源）。缓存到生命周期钩子里，
   * 只在进页面/返回时刷新。
   */
  _refreshLocal() {
    this.progress = progressStore.load();
    this.replayCount = (replayStore.listAll() || []).length;
  }

  async _loadRooms() {
    try {
      if (!this.router.app.globalData.ready) {
        await this.router.app.login();
      }
      this.myRooms = await auth.listMyRooms();
    } catch (e) {
      this.myRooms = [];
    }
  }

  _profile() {
    return this.router.app.globalData.profile || {};
  }

  _ensureLogin() {
    const gd = this.router.app.globalData;
    if (!gd.ready || !gd.user) {
      this.router.toast(gd.loginError || '正在登录，请稍候再试');
      return false;
    }
    return true;
  }

  _aiMode() {
    this.router.actionSheet(['新手场', '进阶场', '高手场']).then(idx => {
      if (idx < 0) return;
      const level = ['rookie', 'advanced', 'expert'][idx];
      const { TableScene } = require('./table');
      this.router.push(TableScene, { mode: 'ai', level, max: 6 });
    });
  }

  _quickStart() {
    const { TableScene } = require('./table');
    this.router.push(TableScene, { mode: 'ai', quick: true, level: 'advanced', max: 6 });
  }

  /** 继续上次未完的本地牌局（进度存档见 logic/utils/progress-store.js） */
  _resume(prog) {
    const { TableScene } = require('./table');
    this.router.push(TableScene, {
      mode: prog.mode || 'ai',
      level: prog.level || 'advanced',
      max: prog.max || prog.seatCount || 6,
      restore: prog
    });
  }

  _sng() {
    const { TableScene } = require('./table');
    this.router.push(TableScene, { mode: 'sng' });
  }

  async _createRoom() {
    if (!this._ensureLogin()) return;
    // 两步建桌：先人数（2~9，服务端 rpc 会按桌型钳取），再时长档。
    // 旧版只有一个固定 6 人桌，好友多了坐不下、想打短局也没法设时限。
    const sizes = [2, 4, 6, 8, 9];
    const si = await this.router.actionSheet(sizes.map(n => n + ' 人桌'));
    if (si < 0) return;
    const maxPlayers = sizes[si];
    const durs = [0, 30, 60, 90];
    const di = await this.router.actionSheet(['不限时', '30 分钟', '60 分钟', '90 分钟']);
    if (di < 0) return;
    const durationMin = durs[di];
    this.router.showLoading('建房中');
    try {
      const room = await auth.createRoom('friend', maxPlayers, durationMin);
      this.router.hideLoading();
      if (this.router.app.globalData.profile && room.roomCards != null) {
        this.router.app.globalData.profile.room_cards = room.roomCards;
      }
      const { TableScene } = require('./table');
      this.router.push(TableScene, {
        mode: 'friend', room: room.room_no, max: room.max_players,
        duration: room.duration_min, host: true
      });
    } catch (e) {
      this.router.hideLoading();
      this.router.toast('建房失败：' + (e && e.message ? e.message : '请重试'));
    }
  }

  async _joinRoom() {
    if (!this._ensureLogin()) return;
    const roomNo = await this.router.prompt('输入好友房号', '', '6 位房间号', 12);
    if (!roomNo) return;
    try {
      const room = await auth.findRoom(roomNo.trim());
      if (!room) { this.router.toast('房间不存在或已结束'); return; }
      const { TableScene } = require('./table');
      this.router.push(TableScene, {
        mode: 'friend', room: room.room_no, max: room.max_players,
        duration: room.duration_min, host: false
      });
    } catch (e) {
      this.router.toast('加入失败：' + (e && e.message ? e.message : '请重试'));
    }
  }

  async _myRooms() {
    if (!this._ensureLogin()) return;
    try { this.myRooms = await auth.listMyRooms(); } catch (e) { /* 用缓存 */ }
    if (!this.myRooms.length) { this.router.toast('暂无进行中的房间'); return; }
    const labels = this.myRooms.slice(0, 8).map(r =>
      `房号 ${r.room_no} · ${r.status === 'ended' ? '复盘期' : '进行中'} · ${r.max_players}人桌`);
    const idx = await this.router.actionSheet(labels);
    if (idx < 0) return;
    const room = this.myRooms[idx];
    if (room.status === 'ended') {
      const { ReplayScene } = require('./replay');
      this.router.push(ReplayScene, { room: room.room_no });
      return;
    }
    const { TableScene } = require('./table');
    this.router.push(TableScene, {
      mode: 'friend', room: room.room_no, max: room.max_players,
      duration: room.duration_min, host: true
    });
  }

  async _settings() {
    const idx = await this.router.actionSheet([
      '修改昵称', '领取每日房卡', '牌桌设置', '合规说明'
    ]);
    if (idx === 0) {
      if (!this._ensureLogin()) return;
      const nick = await this.router.prompt('设置昵称', this._profile().nickname || '', '请输入昵称', 16);
      if (nick) {
        try {
          await auth.saveNickname(nick);
          this.router.toast('昵称已保存');
        } catch (e) {
          this.router.toast('保存失败：' + (e && e.message ? e.message : '请重试'));
        }
      }
    } else if (idx === 1) {
      if (!this._ensureLogin()) return;
      try {
        const res = await auth.claimDailyCards();
        this.router.toast(res && res.ok ? '已领取每日房卡' : '今日已领取');
      } catch (e) {
        this.router.toast('领取失败：' + (e && e.message ? e.message : '请重试'));
      }
    } else if (idx === 2) {
      const { openTableSettings } = require('../ui/settings-sheet');
      openTableSettings(this.router);
    } else if (idx === 3) {
      await this.router.confirm('合规说明',
        '本产品为概率与博弈教学演练，练习模式不提供实时行动建议，不涉及任何充值、房卡买卖或货币化。',
        '知道了');
    }
  }

  draw(g) {
    const mgr = this._manager();
    W.beginFrame(mgr.input);
    const p = this._profile();
    const r = this.router;

    // 背景与横幅
    g.fillStyle = C.bg;
    g.fillRect(0, 0, theme.DESIGN_W, theme.DESIGN_H);
    // 装饰椭圆牌桌
    g.save();
    g.fillStyle = C.feltEdge;
    g.beginPath();
    g.ellipse(660, 270, 310, 160, 0, 0, Math.PI * 2);
    g.fill();
    g.strokeStyle = C.goldDim;
    g.lineWidth = 2;
    g.stroke();
    g.restore();

    W.topBar(g, mgr.input, '概率与博弈', { right: '设置', onRight: () => this._settings() });

    // ── 左侧：玩家档案 + 主模式 ──
    W.panel(g, 18, 58, 316, 352);
    const name = p.nickname && p.nickname !== '玩家' ? p.nickname : (r.app.globalData.user ? '玩家' : '未登录');
    W.avatar(g, name, 52, 96, 24);
    W.text(g, name, 88, 86, { size: theme.font.lg, weight: '700' });
    W.text(g, r.app.globalData.loginError || (r.app.globalData.ready ? '云端已连接' : '正在登录…'),
      88, 108, { size: theme.font.xs, color: r.app.globalData.loginError ? C.red : C.muted });
    W.chip(g, 88, 122, '房卡 ' + (p.room_cards == null ? '-' : p.room_cards), { size: theme.font.sm });
    W.chip(g, 176, 122, '对局 ' + (p.total_hands == null ? '-' : p.total_hands), {
      size: theme.font.sm, border: C.panelBorder, color: C.muted
    });

    W.divider(g, 32, 156, 288);
    // 「快速开局」的位置留给「继续牌局」（有未打完的本地进度时）——
    // 不新增第 7 个按钮（左栏 166+6*39=400 已顶到面板底边），而是复用这一格：
    // 有进度 = 继续上次的筹码与手数，无进度 = 一键入桌。
    const prog = this.progress;
    const buttons = [
      { label: 'AI 对战', sub: '选择难度 · 边池 / 牌力分析', variant: 'primary', act: () => this._aiMode() },
      prog
        ? { label: '继续牌局', sub: progressStore.summary(prog), variant: 'gold', act: () => this._resume(prog) }
        : { label: '快速开局', sub: '一键入桌，立即开打', variant: 'gold', act: () => this._quickStart() },
      { label: 'SNG 淘汰赛', sub: '固定筹码 · 涨盲 · 争冠', variant: 'ghost', act: () => this._sng() },
      { label: '每日一题', sub: '静态局面胜率与赔率练习', variant: 'ghost', act: () => {
        const { PuzzleScene } = require('./puzzle');
        r.push(PuzzleScene, { puzzle: puzzleForDate() });
      } },
      { label: '我的战绩', sub: '胜率 / 盈亏 / 高光徽章', variant: 'ghost', act: () => {
        const { ProfileScene } = require('./profile');
        r.push(ProfileScene);
      } },
      { label: '对局复盘', sub: (this.replayCount || 0) + ' 局本地存档', variant: 'ghost', act: () => {
        const { ReplayScene } = require('./replay');
        r.push(ReplayScene);
      } }
    ];
    buttons.forEach((b, i) => {
      const y = 166 + i * 39;
      W.button(g, mgr.input, {
        x: 32, y, w: 124, h: 32, label: b.label, variant: b.variant, fontSize: theme.font.sm,
        onClick: b.act
      });
      W.text(g, b.sub, 166, y + 16, { size: theme.font.xs, color: C.muted });
    });

    // ── 右侧：好友房 ──
    W.panel(g, 348, 58, 560, 352);
    W.text(g, '好友房', 372, 86, { size: theme.font.xl, weight: '700', color: C.gold });
    W.text(g, '房主端权威逻辑 · 云端房间快照同步', 372, 112, { size: theme.font.sm, color: C.muted });

    W.button(g, mgr.input, {
      x: 372, y: 136, w: 160, h: 44, label: '创建好友房', variant: 'primary',
      onClick: () => this._createRoom()
    });
    W.button(g, mgr.input, {
      x: 546, y: 136, w: 160, h: 44, label: '输入房号加入', variant: 'gold',
      onClick: () => this._joinRoom()
    });
    W.button(g, mgr.input, {
      x: 720, y: 136, w: 164, h: 44, label: '我的房间', variant: 'ghost',
      onClick: () => this._myRooms()
    });

    W.divider(g, 372, 198, 512);
    W.text(g, '进行中的房间', 372, 218, { size: theme.font.md, weight: '600' });
    if (!this.myRooms.length) {
      W.text(g, '暂无房间，创建一个并分享房号给好友吧', 372, 248, { size: theme.font.sm, color: C.dim });
    } else {
      this.myRooms.slice(0, 4).forEach((room, i) => {
        const y = 238 + i * 32;
        W.panel(g, 372, y, 512, 26, { radius: 6, fill: C.panelLight });
        W.text(g, `房号 ${room.room_no}`, 384, y + 13, { size: theme.font.sm, weight: '600', color: C.gold });
        W.text(g, `${room.max_players} 人桌 · ${room.status === 'ended' ? '复盘期' : '进行中'}`, 490, y + 13,
          { size: theme.font.sm, color: C.muted });
        W.button(g, mgr.input, {
          x: 810, y: y + 3, w: 66, h: 20, label: '进入', fontSize: theme.font.xs,
          onClick: () => {
            const { TableScene } = require('./table');
            r.push(TableScene, { mode: 'friend', room: room.room_no, max: room.max_players });
          }
        });
      });
    }

    W.divider(g, 372, 368, 512);
    W.text(g, '练习模式 · 无充值、无房卡买卖、无实时行动建议，仅供概率与博弈教学',
      372, 390, { size: theme.font.xs, color: C.dim });
  }

  _manager() {
    return this.router._manager;
  }
}

module.exports = { HomeScene };
