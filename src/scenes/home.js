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

  /** 从牌桌/复盘页返回时刷新本地派生数据（进度存档、复盘条数）并重拉我的房间列表。
   *  myRooms 在牌桌/复盘页期间可能变动（好友解散/对战结束转入复盘期），返回时若不
   *  重拉，首页列表会停在过期数据上——_loadRooms 内部已 try/catch 并会 await 登录，
   *  不会抛错，也不阻塞 onResume 的同步返回。 */
  onResume() {
    this._refreshLocal();
    this._loadRooms();
  }

  /** 切后台回前台：与从子场景返回同样刷新进度、复盘数与我的房间列表 */
  onShow() {
    this.onResume();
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

  /** AI 对战：两步选择——先难度再人数（与建房的人数档保持同一组桌面尺寸）。
   *  wx.showActionSheet 上限 6 项，人数 5 档合法；任一步取消（idx < 0）直接放弃。 */
  async _aiMode() {
    const di = await this.router.actionSheet(['新手场', '进阶场', '高手场']);
    if (di < 0) return;
    const level = ['rookie', 'advanced', 'expert'][di];
    const sizes = [2, 4, 6, 8, 9];
    const si = await this.router.actionSheet(sizes.map(n => n + ' 人桌'));
    if (si < 0) return;
    const { TableScene } = require('./table');
    this.router.push(TableScene, { mode: 'ai', level, max: sizes[si] });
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
    // 三步建桌：人数 → 赛制 →（普通）时长 /（SNG）涨盲间隔。
    // 旧版固定 6 人桌 + 只有时长档；现在好友房也能开 SNG 淘汰赛，赛制是房间字段
    // （服务端 poker_rooms.game_mode / blind_up_sec），入房的好友按房间行跟随。
    const sizes = [2, 4, 6, 8, 9];
    const si = await this.router.actionSheet(sizes.map(n => n + ' 人桌'));
    if (si < 0) return;
    const maxPlayers = sizes[si];
    const gi = await this.router.actionSheet([
      '普通玩法（不涨盲）', 'SNG 淘汰赛（涨盲 · 打到冠军）'
    ]);
    if (gi < 0) return;
    const isSng = gi === 1;
    let durationMin = 0;
    let blindUpSec = 0;
    if (isSng) {
      // 涨盲间隔自定义：输入 1~10 分钟（服务端 poker_create_room 钳 30..600 秒）。
      // 取消返回 null 直接不建房；非法输入给提示后返回，不默默套默认值。
      const raw = await this.router.prompt('SNG 涨盲间隔', '3', '输入涨盲分钟数（1~10）', 4);
      if (raw == null) return;
      // 只保留数字与小数点：手输「3」「3.5」「3分钟」都能认，且不会把 1.5 误读成 15
      const mins = Number(String(raw).replace(/[^\d.]/g, ''));
      if (!isFinite(mins) || mins < 1 || mins > 10) {
        this.router.toast('请输入 1~10 之间的分钟数');
        return;
      }
      blindUpSec = Math.round(mins * 60);
    } else {
      const durs = [0, 30, 60, 90];
      const di = await this.router.actionSheet(['不限时', '30 分钟', '60 分钟', '90 分钟']);
      if (di < 0) return;
      durationMin = durs[di];
    }
    this.router.showLoading('建房中');
    try {
      const room = await auth.createRoom('friend', maxPlayers, durationMin,
        isSng ? 'sng' : 'cash', blindUpSec);
      this.router.hideLoading();
      if (this.router.app.globalData.profile && room.roomCards != null) {
        this.router.app.globalData.profile.room_cards = room.roomCards;
      }
      const { TableScene } = require('./table');
      this.router.push(TableScene, {
        mode: 'friend', room: room.room_no, max: room.max_players,
        duration: room.duration_min, host: true,
        sng: room.game_mode === 'sng', blindSec: room.blind_up_sec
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
      this.router.push(TableScene, this._roomParams(room, false));
    } catch (e) {
      this.router.toast('加入失败：' + (e && e.message ? e.message : '请重试'));
    }
  }

  /** 房间行 → TableScene 入参（赛制/涨盲间隔跟随房间字段，不靠本地推测） */
  _roomParams(room, host) {
    return {
      mode: 'friend', room: room.room_no, max: room.max_players,
      duration: room.duration_min, host: !!host,
      sng: room.game_mode === 'sng', blindSec: room.blind_up_sec
    };
  }

  /**
   * 我的房间：两级菜单 + 分页。
   * wx.showActionSheet 的 itemList 上限是 6 项（超了真机直接 fail，表现为点开没反应），
   * 所以每页最多 5 个房间 + 1 个翻页项，索引严格按当前页 list 取，不越界。
   */
  async _myRooms(page = 0, refresh = true) {
    if (!this._ensureLogin()) return;
    if (refresh) await this._refreshRooms();
    if (!this.myRooms.length) { this.router.toast('暂无进行中的房间'); return; }
    const PAGE_ROOMS = 5;
    const start = page * PAGE_ROOMS;
    const list = this.myRooms.slice(start, start + PAGE_ROOMS);
    const labels = list.map(r =>
      `房号 ${r.room_no} · ${r.status === 'ended' ? '复盘期' : '进行中'} · ${r.max_players}人桌`);
    const hasNext = start + PAGE_ROOMS < this.myRooms.length;
    if (hasNext) labels.push(`更多房间（还有 ${this.myRooms.length - start - PAGE_ROOMS} 个）`);
    else if (page > 0) labels.push('返回第一页');
    const idx = await this.router.actionSheet(labels);
    if (idx < 0) return;
    if (idx === list.length) return this._myRooms(hasNext ? page + 1 : 0, false);
    const room = list[idx];
    if (!room) return;
    // 二级菜单：进房 / 解散·删除。首页列表只放得下 4 行，房间多了靠这里管理。
    const ops = room.status === 'ended'
      ? ['看复盘', '删除房间（连同复盘）']
      : ['进入牌桌', '解散房间'];
    const op = await this.router.actionSheet(ops);
    if (op === 0) this._enterRoom(room);
    else if (op === 1) await this._removeRoom(room);
  }

  /** 进入房间：进行中 → 牌桌续局；复盘期 → 复盘页 */
  _enterRoom(room) {
    if (!room) return;
    if (room.status === 'ended') {
      const { ReplayScene } = require('./replay');
      this.router.push(ReplayScene, { room: room.room_no });
      return;
    }
    const { TableScene } = require('./table');
    this.router.push(TableScene, this._roomParams(room, true));
  }

  /** 房间列表重读（解散/删除后立刻刷新，不必等下次进首页） */
  async _refreshRooms() {
    try { this.myRooms = await auth.listMyRooms(); } catch (e) { /* 保留旧列表 */ }
    return this.myRooms;
  }

  /**
   * 删除 / 解散房间（房主权限，服务端按 owner_id 校验）
   *  - 进行中（active）→ 解散：closeRoom。有对战记录的置 ended（保留 7 天复盘），
   *    没开打的直接 closed 从列表消失。
   *  - 复盘期（ended）→ 删除：purgeRoom 真删除，连复盘记录一起清掉。
   */
  async _removeRoom(room) {
    if (!room || !room.room_no) return;
    if (!this._ensureLogin()) return;
    const ended = room.status === 'ended';
    const okGo = await this.router.confirm(
      ended ? '删除房间' : '解散房间',
      ended
        ? `房号 ${room.room_no} 与它的复盘记录会被彻底删除，无法恢复。`
        : `房号 ${room.room_no} 将立即解散，房间里的对局中断（已开打的保留 7 天复盘）。`,
      ended ? '删除' : '解散'
    );
    if (!okGo) return;
    this.router.showLoading(ended ? '删除中' : '解散中');
    try {
      if (ended) await auth.purgeRoom(room.room_no);
      else await auth.closeRoom(room.room_no);
      this.router.hideLoading();
      this.router.toast(ended ? '房间已删除' : '房间已解散');
      await this._refreshRooms();
    } catch (e) {
      this.router.hideLoading();
      this.router.toast((ended ? '删除失败：' : '解散失败：') + (e && e.message ? e.message : '请重试'));
    }
  }

  /** 改名（首页昵称还是占位值时的入口；微信昵称拿不到就只能手填） */
  async _editNickname() {
    if (!this._ensureLogin()) return;
    const nick = await this.router.prompt('设置昵称', this._profile().nickname === '玩家' ? '' : (this._profile().nickname || ''), '请输入昵称（牌桌上显示）', 16);
    if (!nick) return;
    try {
      await auth.saveNickname(nick);
      this.router.toast('昵称已保存');
    } catch (e) {
      this.router.toast('保存失败：' + (e && e.message ? e.message : '请重试'));
    }
  }

  async _settings() {
    const idx = await this.router.actionSheet([
      '修改昵称', '领取每日房卡', '牌桌设置', '合规说明'
    ]);
    if (idx === 0) {
      this._editNickname();
    } else if (idx === 1) {
      if (!this._ensureLogin()) return;
      try {
        const res = await auth.claimDailyCards();
        // rpc 真实契约：已领过也返回 ok:true,gained:0,roomCards——判 gained 而非 ok，
        // 否则会给已领用户 toast「+0 张房卡」。服务端回传的 roomCards 是权威余额，
        // 回写本地 profile 让首页房卡数立即刷新（不用等下次登录拉档案）。
        if (res && res.roomCards != null) {
          this.router.app.globalData.profile = Object.assign(
            {}, this.router.app.globalData.profile || {}, { room_cards: res.roomCards });
        }
        this.router.toast(res && res.gained > 0
          ? '已领取每日房卡 +' + res.gained : '今日已领取');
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
    // 昵称还是占位值：给一个显式入口。微信昵称能读到会自动补（auth.autoNickname），
    // 读不到（2022-10 后默认返回匿名数据）就只能由玩家手填一次。
    if (auth.isDefaultNickname(p.nickname) && r.app.globalData.user) {
      W.button(g, mgr.input, {
        x: 248, y: 74, w: 74, h: 22, label: '设昵称', variant: 'gold', fontSize: theme.font.xs,
        onClick: () => this._editNickname()
      });
    }
    W.text(g, r.app.globalData.loginError || (r.app.globalData.ready ? '云端已连接' : '正在登录…'),
      88, 108, { size: theme.font.xs, color: r.app.globalData.loginError ? C.red : C.muted });
    W.chip(g, 88, 122, '房卡 ' + (p.room_cards == null ? '-' : p.room_cards), { size: theme.font.sm });
    W.chip(g, 176, 122, '对局 ' + (p.total_hands == null ? '-' : p.total_hands), {
      size: theme.font.sm, border: C.panelBorder, color: C.muted
    });

    W.divider(g, 32, 156, 288);
    // 「快速开局」的位置留给「继续牌局」（有未打完的本地进度时）——
    // 有进度 = 继续上次的筹码与手数，无进度 = 一键入桌。
    // 7 个入口统一按 35px 步距、28px 高排布（164 + 6*35 + 28 = 402，面板底 410）。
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
      } },
      { label: '起手牌表', sub: '169 种翻前起手牌分档', variant: 'ghost',
        tag: 'home:hand-chart', act: () => {
          const { HandChartScene } = require('./hand-chart');
          r.push(HandChartScene);
        } }
    ];
    buttons.forEach((b, i) => {
      const y = 164 + i * 35;
      W.button(g, mgr.input, {
        x: 32, y, w: 124, h: 28, label: b.label, variant: b.variant, fontSize: theme.font.sm,
        tag: b.tag, onClick: b.act
      });
      W.text(g, b.sub, 166, y + 14, { size: theme.font.xs, color: C.muted });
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
    if (this.myRooms.length > 4) {
      W.text(g, `共 ${this.myRooms.length} 个 · 列表只显示 4 个，点「我的房间」管理`, 468, 218,
        { size: theme.font.xs, color: C.dim });
    }
    if (!this.myRooms.length) {
      W.text(g, '暂无房间，创建一个并分享房号给好友吧', 372, 248, { size: theme.font.sm, color: C.dim });
    } else {
      this.myRooms.slice(0, 4).forEach((room, i) => {
        const y = 238 + i * 32;
        const ended = room.status === 'ended';
        W.panel(g, 372, y, 512, 26, { radius: 6, fill: C.panelLight });
        W.text(g, `房号 ${room.room_no}`, 384, y + 13, { size: theme.font.sm, weight: '600', color: C.gold });
        W.text(g, `${room.max_players} 人桌 · ${ended ? '复盘期' : '进行中'}`, 476, y + 13,
          { size: theme.font.sm, color: C.muted });
        if (room.game_mode === 'sng') {
          W.chip(g, 'SNG', 616, y + 4, { size: theme.font.xs, color: C.gold });
        }
        // 每行两颗小按钮：进入/复盘 + 解散/删除（房主操作，服务端按 owner_id 校验）
        W.button(g, mgr.input, {
          x: 756, y: y + 3, w: 52, h: 20, label: ended ? '复盘' : '进入', fontSize: theme.font.xs,
          tag: 'room:enter:' + room.room_no, onClick: () => this._enterRoom(room)
        });
        W.button(g, mgr.input, {
          x: 814, y: y + 3, w: 62, h: 20, label: ended ? '删除' : '解散', variant: 'danger',
          fontSize: theme.font.xs, tag: 'room:del:' + room.room_no, onClick: () => this._removeRoom(room)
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
