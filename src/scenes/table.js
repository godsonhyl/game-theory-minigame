/**
 * 牌桌场景（替代 pages/table，微信小游戏 Canvas 版）
 *
 * 复用已验证的纯逻辑：
 *   - logic/core/poker-core.js：牌局状态机、边池、AI 决策、事件溯源
 *   - logic/utils/bot-profiles / ai-schedule / sfx / replay-store / settings
 *   - logic/utils/auth / room-sync：云端战绩、好友房跨设备同步
 * 仅 UI 与调度时序改写为小游戏主循环驱动（update/draw + setTimeout 槽位）。
 */
const { Scene } = require('../runtime/scene');
const env = require('../runtime/env');
const { renderTable, seatPositions } = require('../ui/table-render');
const P = require('../../logic/core/poker-core.js');
const { auth } = require('../../logic/utils/auth');
const { settings } = require('../../logic/utils/settings');
const sfx = require('../../logic/utils/sfx');
const replayStore = require('../../logic/utils/replay-store');
const botProfiles = require('../../logic/utils/bot-profiles');
const aiSchedule = require('../../logic/utils/ai-schedule');
const roomSync = require('../../logic/utils/room-sync');

const BOT_NAMES = ['林小满', '陈默', '苏晴', '赵岩', '周叙', '顾清', '沈舟', '陆离', '许安'];
const TICK_MAX = 20;
const SNG_BLIND_SEC = 180;

class TableScene extends Scene {
  onEnter(params) {
    super.onEnter(params);
    this.mode = params.mode || 'ai';
    this.level = params.level || 'advanced';
    this.seatCount = this.mode === 'sng' ? 9 : Math.max(2, Math.min(9, params.max || 6));
    this.room = params.room || '';
    this.host = !!params.host;
    this.quick = !!params.quick;
    this.buyIn = this.mode === 'sng' ? 2000 : 1000;
    this.sb = this.mode === 'sng' ? 15 : 10;
    this.bb = this.mode === 'sng' ? 30 : 20;
    this.soundOn = settings.get('soundOn') !== false;
    this.remoteMode = false;
    this.phase = 'waiting';
    this.game = null;
    this.myRoomSeat = 0;
    this.roomOwnerUid = '';
    this.waitSeats = [];
    this.bots = this.seatCount - 1;
    this.raiseOpen = false;
    this.raiseTo = 0;
    this.dealAnim = 0;
    this.tickLeft = 0;
    this.turnStart = 0;
    this.lastAction = {};
    this.nextTimer = null;
    this.aiTimer = null;
    this.syncTimer = null;
    this.heartbeatAt = 0;
    this.appliedSeqBySeat = {};
    this.sngBlindAt = Date.now();
    this.sngBlindLevel = 0;
    this.sngPlacement = 0;
    this.timers = [];
    this.destroyed = false;

    if (this.mode === 'friend') {
      this._enterFriend();
    } else {
      this._buildWaitSeats();
      this.game = this._buildGame();
      if (this.quick) this.startGame();
    }
  }

  onExit() {
    this.destroyed = true;
    this._clearTimers();
    if (this.mode === 'friend' && !this.remoteMode) {
      roomSync.leave(this.room).catch(e => console.error('[table] 离房失败', e && e.message));
    } else if (this.mode === 'friend') {
      roomSync.leave(this.room).catch(e => console.error('[table] 离房失败', e && e.message));
    }
  }

  _later(fn, ms) {
    const id = setTimeout(() => {
      this.timers = this.timers.filter(t => t !== id);
      if (!this.destroyed) fn();
    }, ms);
    this.timers.push(id);
    return id;
  }

  _clearTimers() {
    this.timers.forEach(id => clearTimeout(id));
    this.timers.length = 0;
    this.aiTimer = null;
    this.nextTimer = null;
    this.syncTimer = null;
  }

  _myName() {
    try { return auth.myName('你'); } catch (e) { return '你'; }
  }

  _buildWaitSeats() {
    const out = [{ name: this._myName(), isMe: true, ready: true, empty: false }];
    for (let i = 1; i < this.seatCount; i++) {
      const filled = i <= this.bots;
      out.push({
        name: filled ? BOT_NAMES[(i - 1) % BOT_NAMES.length] : '',
        isMe: false, ready: filled, empty: !filled
      });
    }
    this.waitSeats = out;
  }

  /**
   * 构造牌局。好友房房主端需把云端在座真人标为 isHuman=true：
   *   - 引擎 snapshot 只对 isHuman 玩家下发其底牌（好友才能看到自己的牌）
   *   - AI 调度只跑 isHuman=false 的座位（不能替好友代打）
   */
  _buildGame(opts) {
    const o = opts || {};
    const humanSeats = o.humanSeats || { 0: true };
    const names = o.names || {};
    const players = [];
    for (let i = 0; i < this.seatCount; i++) {
      const isHuman = !!humanSeats[i];
      players.push({
        id: isHuman ? (i === 0 ? 'me' : 'human' + i) : 'bot' + i,
        name: names[i] || (i === 0 ? this._myName() : BOT_NAMES[(i - 1) % BOT_NAMES.length]),
        seat: i, stack: this.buyIn, isHuman,
        style: i > 0 ? botProfiles.styleFor(i - 1, this.level) : { aggro: 0.4, tight: 0.4 }
      });
    }
    return P.createGame({
      players, sb: this.sb, bb: this.bb, dealerSeat: 0,
      seed: 'mg-' + Date.now() + '-' + Math.floor(Math.random() * 1e9)
    });
  }

  /** 好友房：查房 → 入座 → 判定权威端/镜像端 */
  async _enterFriend() {
    try {
      const room = await auth.findRoom(this.room);
      if (!room) {
        this.router.toast('房间不存在或已结束');
        this.router.back();
        return;
      }
      this.roomOwnerUid = room.owner_id || '';
      this.seatCount = room.max_players || this.seatCount;
      this.bots = this.seatCount - 1;
      // 房主权威 = poker_rooms.owner_id；建房/「我的房间」入口会带 host=true，
      // 若运行时能取到当前 uid 则以 owner_id 精确比对为准。
      let uid = '';
      try {
        const session = await auth.getSession();
        const s = session && session.data ? session.data : session;
        uid = (s && ((s.user && (s.user.id || s.user.openid)) || s.user_id || s.uid)) || '';
      } catch (e) { /* 回退 params.host */ }
      this.myUid = uid;
      this.host = (uid && this.roomOwnerUid) ? (uid === this.roomOwnerUid) : !!this.params.host;
      this.myRoomSeat = this.host ? 0 : -1;

      await roomSync.join(this.room, {
        seat: this.host ? 0 : -1,
        name: this._myName(),
        isHost: this.host,
        stack: this.buyIn
      });
      this._buildWaitSeats();
      this._startSyncLoop();
    } catch (e) {
      console.error('[table] 好友房初始化失败', e && e.message);
      this.router.toast('进入房间失败，请检查网络');
      this.router.back();
    }
  }

  _startSyncLoop() {
    if (this.syncTimer) return;
    this.syncTimer = setInterval(() => {
      if (!this.destroyed) this._pollFriend().catch(e => console.error('[table] 同步失败', e && e.message));
    }, roomSync.SYNC.POLL_MS);
    this.timers.push(this.syncTimer);
    this._pollFriend().catch(e => console.error('[table] 首次同步失败', e && e.message));
  }

  async _pollFriend() {
    const rows = await roomSync.poll(this.room);
    if (!rows.length) return;
    const now = Date.now();
    if (now - this.heartbeatAt >= roomSync.SYNC.HEARTBEAT_MS) {
      this.heartbeatAt = now;
      roomSync.heartbeat(this.room).catch(e => console.error('[table] 心跳失败', e && e.message));
    }

    if (!this.host) {
      // 好友端：确认自己的房间座位号（房主分配或写入 action 时带 seat）
      const me = rows.find(r => this.myUid && r.owner_id === this.myUid);
      if (me && Number(me.seat) >= 0) {
        this.myRoomSeat = Number(me.seat);
      } else if (me && Number(me.seat) < 0) {
        // 好友入座时 seat=-1；RLS 只能改自己行，因此由好友端自选最小空位
        const used = {};
        rows.forEach(r => { if (Number(r.seat) >= 0) used[Number(r.seat)] = true; });
        let chosen = -1;
        for (let s = 1; s < this.seatCount; s++) {
          if (!used[s]) { chosen = s; break; }
        }
        if (chosen >= 0) {
          this.myRoomSeat = chosen;
          roomSync.moveSeat(this.room, chosen, this.buyIn)
            .catch(e => console.error('[table] 选座失败', e && e.message));
        }
      }

      const state = roomSync.hostStateOf(rows, this.roomOwnerUid);
      if (!state) return;
      if (state.kind === 'waiting') {
        this.phase = 'waiting';
        this.waitSeats = roomSync.buildWaitLayout(rows, state, this.seatCount, this.myRoomSeat, now, this.roomOwnerUid);
      } else if (state.kind === 'playing' && state.snapshot) {
        this.phase = 'playing';
        this.remoteMode = true;
        if (!this.game) this.game = this._buildGame();
        this.game.loadSnapshot(state.snapshot, this.myRoomSeat, { legal: state.legal });
        this.lastAction = {};
        const act = state.snapshot.actionSeat;
        if (act !== undefined && act >= 0) this.lastAction[act] = '行动中';
      }
      return;
    }

    // 房主端：把云端在线真人行同步到引擎 isHuman/name
    // （snapshot 只给真人下发底牌；AI 调度不碰真人座位）
    const humanSeats = { 0: true };
    const names = { 0: this._myName() };
    rows.forEach(row => {
      const s = Number(row.seat);
      if (s > 0 && s < this.seatCount && roomSync.isOnline(row, now)) {
        humanSeats[s] = true;
        names[s] = row.name || ('好友' + s);
      }
    });
    if (!this.game) {
      this.game = this._buildGame({ humanSeats, names });
    } else {
      this.game.players.forEach(p => {
        const human = !!humanSeats[p.seat];
        if (p.isHuman !== human) {
          p.isHuman = human;
          if (human) p.style = { aggro: 0.4, tight: 0.4 };
        }
        if (human && names[p.seat]) p.name = names[p.seat];
      });
    }

    // 房主端：消化好友上行动作（以行内 rowSeat 为准，防座位伪冒）
    const pending = roomSync.pendingActions(rows, this.appliedSeqBySeat);
    Object.assign(this.appliedSeqBySeat, pending.nextBySeat);
    for (const a of pending.actions) {
      if (!this.game || this.phase !== 'playing' || this.game.result) continue;
      const localSeat = this._roomSeatToLocal(a.rowSeat);
      if (localSeat < 0 || localSeat === 0) continue;
      if (String(a.type) !== 'act') continue;
      const legal = this.game.legalActions(localSeat);
      if (!legal) continue;
      this._act(localSeat, a.action, a.amount);
    }

    // 广播状态
    const state = this.phase === 'playing' && this.game
      ? { kind: 'playing', snapshot: this.game.snapshot({ showAll: !!this.game.result }), seq: Date.now() }
      : { kind: 'waiting', bots: this.bots, seq: Date.now() };
    roomSync.publishState(this.room, state).catch(e => console.error('[table] 广播失败', e && e.message));
    if (this.phase === 'waiting') {
      this.waitSeats = roomSync.buildWaitLayout(rows, state, this.seatCount, 0, now, this.roomOwnerUid);
    }
  }

  /**
   * 房间座位号 → 房主本地引擎座位号。
   * 房主即房间 owner（myRoomSeat=0），建局时直接按房间座位号建 0..seatCount-1，
   * 故两者恒等；不可按「真人行数量」压缩，否则有机器人占座时会错位。
   */
  _roomSeatToLocal(roomSeat) {
    const s = Number(roomSeat);
    return s >= 0 && s < this.seatCount ? s : -1;
  }

  /** 按钮：开始游戏（AI / SNG / 好友房房主） */
  startGame() {
    if (!this.game) this.game = this._buildGame();
    this.phase = 'playing';
    this.remoteMode = false;
    this.sngBlindAt = Date.now();
    this._startHand();
  }

  startFriendGame() {
    if (!this.host) {
      const nextHand = (this.game && this.game.handNo + 1) || 1;
      roomSync.markReadyRow(this.room, nextHand)
        .then(() => this.router.toast('已准备，等待房主开始'))
        .catch(e => this.router.toast('准备失败：' + e.message));
      return;
    }
    this.startGame();
  }

  _startHand() {
    if (!this.game || this.game.over) return;
    // AI 桌演示态补筹，避免破产后卡死；SNG / 好友房不补
    if (this.mode === 'ai') {
      this.game.players.forEach(p => { if (p.stack < this.bb) p.stack = this.buyIn; });
    }
    const res = this.game.startHand();
    if (!res.ok) { this._onMatchEnd(); return; }
    this.phase = 'playing';
    this.dealAnim = 0;
    this.lastAction = {};
    this.raiseOpen = false;
    this.turnStart = Date.now();
    this.tickLeft = TICK_MAX;
    sfx.play('deal');
    this._scheduleIfNeeded();
  }

  nextHand() {
    if (this.nextTimer) { clearTimeout(this.nextTimer); this.nextTimer = null; }
    if (this.phase === 'result') { this.restart(); return; }
    this._startHand();
  }

  /** 执行动作（本地权威端） */
  _act(seat, action, amount) {
    if (!this.game || this.game.result) return false;
    const res = this.game.act(seat, action, amount);
    if (!res.ok) {
      if (seat === 0) this.router.toast(res.error || '动作不合法');
      return false;
    }
    this.lastAction[seat] = P.ACTION_CN[action] || action;
    sfx.play(action === 'fold' ? 'fold' : action === 'allin' ? 'allin'
      : action === 'raise' ? 'raise' : action === 'check' ? 'check' : 'bet');

    if (this.game.result) {
      this._onHandEnd();
      return true;
    }
    this.turnStart = Date.now();
    this.tickLeft = TICK_MAX;
    this._scheduleIfNeeded();
    return true;
  }

  /** 我的操作按钮 */
  act(action, amount) {
    if (!this.game || this.game.result) return;
    this.raiseOpen = false;
    if (this.remoteMode) {
      roomSync.pushAction(this.room, {
        type: 'act', seat: this.myRoomSeat, action, amount: amount || 0
      }).catch(e => this.router.toast('上行失败：' + e.message));
      this.lastAction[0] = P.ACTION_CN[action] || action;
      return;
    }
    this._act(0, action, amount);
  }

  openRaise() {
    const legal = this.game && this.game.legalActions(0);
    if (!legal || !legal.canRaise) return;
    this.raiseTo = Math.min(legal.maxRaiseTo, Math.max(legal.minRaiseTo,
      Math.round((legal.minRaiseTo + legal.maxRaiseTo) / 2 / 10) * 10));
    this.raiseOpen = true;
  }

  setRaiseTo(v) {
    const legal = this.game && this.game.legalActions(0);
    if (!legal) return;
    this.raiseTo = Math.min(legal.maxRaiseTo, Math.max(legal.minRaiseTo, Math.round(Number(v) || 0)));
  }

  _scheduleIfNeeded() {
    if (this.aiTimer) { clearTimeout(this.aiTimer); this.aiTimer = null; }
    if (!this.game || this.game.result || this.phase !== 'playing') return;
    const seat = this.game.actionSeat;
    if (seat < 0 || seat === 0 || this.remoteMode) return;
    const p = this.game.seatOf(seat);
    if (!p || p.isHuman) return;   // 真人座位（含好友房好友）由本人操作，AI 不代打
    this._scheduleAI(seat);
  }

  _scheduleAI(seat) {
    const delay = 620 + Math.random() * 520;
    this.aiTimer = this._later(() => {
      this.aiTimer = null;
      if (!this.game || this.game.result || this.game.actionSeat !== seat) return;
      const legal = this.game.legalActions(seat);
      if (!legal) return;
      const p = this.game.seatOf(seat);
      const seats = this.game.inHandPlayers().map(x => x.seat);
      const pf = aiSchedule.positionFactor(seats, seat, this.game.dealerSeat, this.game.board.length);
      const d = P.aiDecide({
        hole: p.hole, board: this.game.board, pot: this.game.potTotal(),
        toCall: legal.toCall, stack: p.stack, currentBet: this.game.currentBet,
        numActive: this.game.activePlayers().length, positionFactor: pf,
        style: p.style, minRaiseTo: legal.minRaiseTo, maxRaiseTo: legal.maxRaiseTo,
        canRaise: legal.canRaise
      });
      let action = d.action;
      let amount = d.amount;
      // 合法性兜底：任何决策输出过 act() 前必须夹取（引擎历史三 bug 之一）
      if (action === P.ACTION.RAISE && (!legal.canRaise || amount < legal.minRaiseTo || amount > legal.maxRaiseTo)) {
        action = legal.toCall > 0 ? (legal.toCall >= p.stack ? P.ACTION.ALLIN : P.ACTION.CALL) : P.ACTION.CHECK;
        amount = 0;
      }
      if (action === P.ACTION.CALL && legal.toCall === 0) action = P.ACTION.CHECK;
      p.lastReason = d.reason || '';
      this._act(seat, action, amount);
    }, delay);
  }

  _onHandEnd() {
    const g = this.game;
    const winners = (g.result && g.result.winners) || [];
    const myAward = ((g.result && g.result.awards) || [])
      .filter(a => a.seat === 0).reduce((s, a) => s + a.amount, 0);
    sfx.play(winners.indexOf(0) >= 0 ? 'win' : 'end');
    if (winners.indexOf(0) >= 0) env.vibrate(false);

    // 本地复盘存档
    try { replayStore.addReplay(g, 0, this.mode); } catch (e) { /* 静默降级 */ }
    // 云端战绩（仅登录用户，失败静默）
    if (this.router.app.globalData.ready && g.result) {
      const me = g.seatOf(0);
      auth.saveRecord({
        tableId: this.room || (this.mode + '-local'),
        handNo: g.handNo,
        seat: 0,
        hole: (me && me.hole || []).map(P.cardToCode).join(''),
        board: g.board.map(P.cardToCode).join(''),
        handType: (g.result.evals && g.result.evals[0] && g.result.evals[0].name) || '',
        net: myAward - (me ? me.committed : 0),
        won: winners.indexOf(0) >= 0
      }).catch(e => console.error('[table] 战绩保存失败', e && e.message));
    }

    if (this.mode === 'sng') this._sngCheckFinalize();
    this.nextTimer = this._later(() => this.nextHand(), 3600);
  }

  _sngCheckFinalize() {
    const alive = this.game.players.filter(p => p.stack > 0);
    if (this.game.seatOf(0).stack <= 0 && !this.sngPlacement) {
      this.sngPlacement = alive.length + 1;
      sfx.play('eliminate');
    }
    if (alive.length <= 1) {
      if (alive.length === 1 && alive[0].seat === 0 && !this.sngPlacement) {
        this.sngPlacement = 1;
        sfx.play('champion');
      }
      this.phase = 'result';
      try {
        const rows = this.game.players.map(p => ({ name: p.name, stack: p.stack }))
          .sort((a, b) => b.stack - a.stack);
        rows.forEach((r, i) => { r.placement = i + 1; });
        const meRow = rows.find(r => r.name === this._myName()) || rows[0];
        require('../../logic/utils/sng-store').save({
          id: 'sng-' + Date.now(), ts: Date.now(), rows,
          me: { placement: meRow.placement, startStack: this.buyIn, endStack: meRow.stack }
        });
      } catch (e) { /* 忽略 */ }
    }
  }

  _onMatchEnd() {
    this.phase = 'result';
    this.sngPlacement = this.sngPlacement || 1;
  }

  restart() {
    this._clearTimers();
    this.sngPlacement = 0;
    this.sngBlindLevel = 0;
    this.sngBlindAt = Date.now();
    this.game = this._buildGame();
    this.startGame();
  }

  toggleSound() {
    this.soundOn = !this.soundOn;
    settings.set('soundOn', this.soundOn);
    this.router.toast('音效已' + (this.soundOn ? '开启' : '关闭'));
  }

  async addBot() {
    if (!this.host || this.bots >= this.seatCount - 1) return;
    this.bots++;
    this._buildWaitSeats();
    await roomSync.publishState(this.room, { kind: 'waiting', bots: this.bots, seq: Date.now() })
      .catch(e => console.error('[table] 更新机器人失败', e && e.message));
  }

  async removeBot() {
    if (!this.host || this.bots <= 0) return;
    this.bots--;
    this._buildWaitSeats();
    await roomSync.publishState(this.room, { kind: 'waiting', bots: this.bots, seq: Date.now() })
      .catch(e => console.error('[table] 更新机器人失败', e && e.message));
  }

  async leaveRoom() {
    this._clearTimers();
    try { await roomSync.leave(this.room); } catch (e) { console.error('[table] 离房失败', e && e.message); }
    this.router.back();
  }

  /** 返回拦截：好友房需清理云端座位，进行中的牌局需确认 */
  beforeBack() {
    if (this.mode !== 'friend' || this.destroyed) return true;
    if (!this.game) { this.leaveRoom(); return false; }
    this.router.confirm('离开房间', '离开后本次牌局进度将不会保留，确定离开吗？', '离开')
      .then(ok => { if (ok) this.leaveRoom(); });
    return false;
  }

  update(dt) {
    if (this.dealAnim < 1) this.dealAnim = Math.min(1, this.dealAnim + dt * 2.5);
    if (this.phase !== 'playing' || !this.game || this.game.result) return;

    // 行动倒计时（到时自动过牌/弃牌）
    if (this.game.actionSeat === 0 && !this.remoteMode) {
      this.tickLeft = Math.max(0, TICK_MAX - Math.floor((Date.now() - this.turnStart) / 1000));
      if (this.tickLeft <= 0) {
        const legal = this.game.legalActions(0);
        if (legal) this._act(0, legal.canCheck ? 'check' : 'fold');
      }
    }

    // SNG 涨盲
    if (this.mode === 'sng' && Date.now() - this.sngBlindAt >= SNG_BLIND_SEC * 1000) {
      this.sngBlindAt = Date.now();
      this.sngBlindLevel++;
      const cap = Math.max(30, Math.min(this.bb * 16, 500));
      this.sb = Math.min(cap / 2, this.sb * 2);
      this.bb = cap;
      this.game.sb = this.sb;
      this.game.bb = this.bb;
      sfx.play('blind');
      this.router.toast(`盲注上涨：${this.sb}/${this.bb}`);
    }
  }

  draw(g) {
    renderTable(g, this.router._manager.input, this);
  }
}

module.exports = { TableScene };
