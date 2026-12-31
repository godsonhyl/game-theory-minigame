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
const opponentStats = require('../../logic/utils/opponent-stats');
const advisor = require('../../logic/utils/advisor');
const progressStore = require('../../logic/utils/progress-store');
const highlights = require('../../logic/utils/highlights');
const highlightStore = require('../../logic/utils/highlight-store');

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
    // 房间限时（建房时选的 30/60/90 分钟，0 = 不限时）：到点由房主端结束本桌
    this.roomMinutes = Number(params.duration) || 0;
    this.roomEndAt = this.roomMinutes ? Date.now() + this.roomMinutes * 60000 : 0;
    this.quick = !!params.quick;
    this.buyIn = this.mode === 'sng' ? 2000 : 1000;
    this.sb = this.mode === 'sng' ? 15 : 10;
    this.bb = this.mode === 'sng' ? 30 : 20;
    this.fourColor = settings.get().fourColor !== false;
    this.animation = settings.get().animation !== false;
    this.remoteMode = false;
    this.pendingAct = false;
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
    // 教学层状态：本桌读数、读数卡、教练卡、结算飘字
    this.stats = null;
    this.oppCard = null;      // { seat } 打开中的读数卡
    this.coachOpen = false;   // 教练卡展开态
    this.flashes = [];        // 结算飘字 { seat, text, name, till }
    this._adviceKey = '';
    this._adviceData = null;
    this._hintShown = false;
    // 站起观战 / 补码：buyTotal 是本桌累计投入（初始买入 + 补码），结算摘要的盈亏基准
    this.sittingOut = false;
    this.buyTotal = this.buyIn;
    this.summary = null;
    this.leaving = false;     // 离房流程中（避免 beforeBack 重复弹确认）
    // 高光：连胜计数 + 本手高光（结算面板/飘字用）
    this.winStreak = 0;
    this.highlight = null;
    // 快捷聊天气泡：{ seat, text, till }
    this.bubbles = [];

    if (this.mode === 'friend') {
      this._enterFriend();
    } else {
      this.restore = params.restore || null;      // 断线恢复的进度存档（首页「继续」入口）
      this._buildWaitSeats();
      this.game = this._buildGame(this.restore
        ? { stacks: this.restore.players, handNo: this.restore.handNo }
        : null);
      if (this.quick || this.restore) this.startGame();
      if (this.restore) this.router.toast('已恢复上次牌局：第 ' + (this.restore.handNo || 1) + ' 手');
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
    // 断线恢复：按座位号取回上次的筹码/名字（restore 只存手牌之间的状态，见 progress-store）
    const prev = o.stacks || [];
    const prevOf = seat => prev.filter(p => p && p.seat === seat)[0] || null;
    const players = [];
    for (let i = 0; i < this.seatCount; i++) {
      const isHuman = !!humanSeats[i];
      const base = prevOf(i);
      players.push({
        id: isHuman ? (i === 0 ? 'me' : 'human' + i) : 'bot' + i,
        name: names[i] || (base && base.name) || (i === 0 ? this._myName() : BOT_NAMES[(i - 1) % BOT_NAMES.length]),
        seat: i,
        stack: base && base.stack != null ? base.stack : this.buyIn,
        isHuman,
        style: i > 0 ? botProfiles.styleFor(i - 1, this.level) : { aggro: 0.4, tight: 0.4 }
      });
    }
    const g = P.createGame({
      players, sb: this.sb, bb: this.bb, dealerSeat: 0,
      seed: 'mg-' + Date.now() + '-' + Math.floor(Math.random() * 1e9)
    });
    // 恢复时续上手数（只影响显示与复盘编号，引擎内部按 startHand 自增）
    if (o.handNo != null) g.handNo = o.handNo;
    // 换桌/重开时重置本桌读数（座位维度统计）
    this.stats = opponentStats.createBook(g.players.map(p => p.seat));
    return g;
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
    this.lastSeqAt = Date.now();
    this.syncStartedAt = this.lastSeqAt;
    this.syncTimer = true;   // 标记「循环在跑」：真正的中断由 _clearTimers 统一清
    this.syncErrors = 0;
    this._syncStep();
  }

  /**
   * 好友房的轮询节奏（自适应档位）。
   * 固定 1500ms 的老做法会整段错过 1.4s 的动作脉冲高亮，而一直 600ms 又把云调用
   * 和电量烧在等待室里。所以按「现在最需要什么时效」分四档：
   *   轮到我 / 我的动作刚上行 → 600ms（房主消化要快，否则会以为卡住）
   *   本手进行中、别人在行动     → 900ms（跟上动作标签）
   *   本手已结束、等开下一手     → 1500ms
   *   等待室 / 无对局            → 2500ms
   * 连续失败按 200ms/次退避（上限 +800ms），网络抖时不至于把重试打满。
   */
  _syncDelay() {
    const S = roomSync.SYNC;
    if (this.pendingAct) return S.POLL_FAST_MS;
    if (this.phase === 'waiting' || !this.game) return S.POLL_IDLE_MS;
    if (this.game.result) return S.POLL_SLOW_MS;
    if (this.game.actionSeat === 0) return S.POLL_FAST_MS;
    if (this.game.actionSeat >= 0) return S.POLL_ACTIVE_MS;
    return S.POLL_SLOW_MS;
  }

  // 一次性 setTimeout 自调度，而不是 setInterval：每轮都能按当下状态换节奏
  _syncStep() {
    if (this.destroyed) return;
    this._pollFriend().then(() => {
      if (this.syncErrors) this.syncErrors = 0;
    }).catch(e => {
      this.syncErrors = (this.syncErrors || 0) + 1;
      console.error('[table] 同步失败', e && e.message);
    }).then(() => {
      if (this.destroyed) return;
      const backoff = Math.min(800, (this.syncErrors || 0) * 200);
      this._later(() => this._syncStep(), this._syncDelay() + backoff);
    });
  }

  /**
   * 好友端：房主僵死检测。
   * 房主每轮 poll 都会 publishState(seq=Date.now())，所以「seq 不再变化」等价于
   * 房主进程已经不在了（退出、断网、小程序被系统杀掉）。此时好友端的镜像永远
   * 停在最后一张快照上，连「下一手」都没人发牌——必须主动退房，否则用户会以为
   * 卡死。判据只在 poll **成功**时计时（poll 抛错会走 catch，不计 stale），
   * 避免网络抖动被误判成房主掉线。
   */
  _checkHostStale(now) {
    if (this.host || this.destroyed || this.hostStaleLeft) return;
    const base = this.lastSeqAt || this.syncStartedAt || now;
    if (now - base <= roomSync.SYNC.HOST_STALE_EXIT_MS) return;
    this.hostStaleLeft = true;
    this.router.toast('房主已离线，房间已结束');
    this.leaveRoom();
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
      if (!state) { this._checkHostStale(now); return; }
      // 房主还活着 = 云端状态在变（seq 每轮刷新）；seq 卡住超过 HOST_STALE_EXIT_MS
      // 说明房主已退出/断网，好友端不该继续挂在一个无人推进的房间里
      if (state.seq !== this.lastSeq) { this.lastSeq = state.seq; this.lastSeqAt = now; }
      this._checkHostStale(now);
      if (state.kind === 'waiting') {
        this.phase = 'waiting';
        this.waitSeats = roomSync.buildWaitLayout(rows, state, this.seatCount, this.myRoomSeat, now, this.roomOwnerUid);
      } else if (state.kind === 'playing' && state.snapshot) {
        // 还没分到座位号时不能镜像：没有任何座位能映射到本地 0 号位，整桌会错位
        if (this.myRoomSeat < 0) return;
        this.phase = 'playing';
        this.remoteMode = true;
        if (!this.game) this.game = this._buildGame();
        this.game.loadSnapshot(state.snapshot, this.myRoomSeat, { legal: state.legal });
        // 上行闸门解锁：房主已消化（轮到别人/换手）或等待超时（房主拒收时不至于永久锁死）
        if (this.pendingAct &&
            (this.game.actionSeat !== 0 || this.game.handNo !== this._pendingHandNo ||
             Date.now() - (this._pendingAt || 0) > 6000)) {
          this.pendingAct = false;
        }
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

    // 广播状态（带上当前行动者的合法性：好友端镜像算不出加注封锁等细节）
    const state = this.phase === 'playing' && this.game
      ? {
        kind: 'playing',
        snapshot: this.game.snapshot({ showAll: !!this.game.result }),
        legal: this.game.actionSeat >= 0 ? this.game.legalActions(this.game.actionSeat) : null,
        seq: Date.now()
      }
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
    // AI 桌筹码策略（settings.aiUnlimited，默认关 = 旧版「真枪实弹」）：
    //   开 → 每手把不足一个大盲的座位补回买入（无限练习）；
    //   关 → 不补筹，我输光即本桌结束（旧版 P0-1 语义），其余座位输光由引擎按 0 筹码跳过。
    if (this.mode === 'ai') {
      if (settings.get().aiUnlimited === true) {
        this.game.players.forEach(p => { if (p.stack < this.bb) p.stack = this.buyIn; });
      } else if (this.game.seatOf(0) && this.game.seatOf(0).stack <= 0) {
        this._onMatchEnd();
        return;
      }
    }
    const res = this.game.startHand();
    if (!res.ok) { this._onMatchEnd(); return; }
    this.phase = 'playing';
    if (this.stats) opponentStats.noteHandStart(this.stats);
    // 新手牌开始：收起上一手残留的读数卡/教练展开/飘字与建议缓存
    this.oppCard = null;
    this.coachOpen = false;
    this.flashes = [];
    this._adviceKey = '';
    // 首次开局给一条一次性提示（长按看读数 / 教练卡），之后不再刷屏
    if (!this._hintShown && this.mode === 'ai') {
      this._hintShown = true;
      if (this.game.log) {
        this.game.log.push({ text: '长按对手头像看本桌读数', kind: 'hint' });
      }
    }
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
    if (this.remoteMode) {
      // 好友端不是权威端：本地 startHand 会用本地牌堆重发一手、把镜像打乱
      // （phase==='result' 时更会走 restart() 直接脱离镜像），只能上行「已准备」等房主开牌。
      roomSync.markReadyRow(this.room, ((this.game && this.game.handNo) || 0) + 1)
        .then(() => this.router.toast('已准备，等待房主开下一手'))
        .catch(e => this.router.toast('准备失败：' + e.message));
      return;
    }
    if (this.phase === 'result') { this.restart(); return; }
    this._startHand();
  }

  /** 执行动作（本地权威端） */
  _act(seat, action, amount) {
    if (!this.game || this.game.result) return false;
    // 读数统计要在 act() 之前取街面：引擎在最后一个动作后会把 street 推进到下一街
    if (this.stats) opponentStats.noteAction(this.stats, seat, this.game.street, action);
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
      if (this.pendingAct) return;                 // 上一次上行还没被房主消化
      this.pendingAct = true;
      this._pendingHandNo = this.game.handNo;
      this._pendingAt = Date.now();
      roomSync.pushAction(this.room, {
        type: 'act', seat: this.myRoomSeat, action, amount: amount || 0
      }).catch(e => {
        this.pendingAct = false;
        this.router.toast('上行失败：' + e.message);
      });
      this.lastAction[0] = P.ACTION_CN[action] || action;
      return;
    }
    this._act(0, action, amount);
  }

  openRaise() {
    const legal = this._legal();
    if (!legal || !legal.canRaise) return;
    this.raiseTo = Math.min(legal.maxRaiseTo, Math.max(legal.minRaiseTo,
      Math.round((legal.minRaiseTo + legal.maxRaiseTo) / 2 / 10) * 10));
    this.raiseOpen = true;
  }

  setRaiseTo(v) {
    const legal = this._legal();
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
    if (winners.indexOf(0) >= 0 && settings.get().vibrate !== false) env.vibrate(false);

    // 读数：只认「真摊牌」（fold 结算没有 evals），避免把弃牌局算成摊牌样本
    if (this.stats && g.result) {
      const evals = g.result.evals || {};
      opponentStats.noteShowdown(this.stats, Object.keys(evals).map(Number), g.result.awards || []);
    }
    // 结算飘字：赢家座位上浮「+筹码 + 牌型名」，3.2s 后由 update 清掉
    if (g.result) {
      this.flashes = (g.result.awards || []).map(a => ({
        seat: a.seat,
        text: '+' + a.amount,
        name: (g.result.evals && g.result.evals[a.seat] && g.result.evals[a.seat].name) || '',
        till: Date.now() + 3200
      }));
    }

    // 本地复盘存档
    try { replayStore.addReplay(g, 0, this.mode); } catch (e) { /* 静默降级 */ }
    // 高光收割：连胜先更新（判定要用更新后的连续手数），再落存档
    const iWon = winners.indexOf(0) >= 0;
    this.winStreak = iWon ? (this.winStreak || 0) + 1 : 0;
    this.highlight = null;
    try {
      const type = highlights.detect(g, 0, { streak: this.winStreak });
      if (type) {
        highlightStore.addHighlight(g, 0, this.mode, type, this.winStreak);
        this.highlight = { type, text: highlights.label(type, this.winStreak) };
        if (this.flashes) {
          this.flashes.push({
            seat: 0, text: '★ ' + this.highlight.text, name: '高光',
            till: Date.now() + 3600
          });
        }
      }
    } catch (e) { /* 静默降级：高光是锦上添花，不能影响结算 */ }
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

    // 好友房云端复盘：房主端把本手事件流上云，好友（以及房主自己事后）可在
    // 复盘页按房号翻看。payload 里只有 myHole（replay-store 口径），不会泄露
    // 别人的底牌；auth.saveHandReplay 之前没有任何调用点，是死代码，这里接上。
    if (this.mode === 'friend' && this.host && this.room && g.result) {
      try {
        const payload = replayStore.buildReplayPayload(g, 0, 'friend');
        if (payload) {
          auth.saveHandReplay(this.room, g.handNo, payload)
            .catch(e => console.error('[table] 云端复盘保存失败', e && e.message));
        }
      } catch (e) { /* 静默降级 */ }
    }

    if (this.mode === 'sng') this._sngCheckFinalize();
    this._saveProgress();
    this.nextTimer = this._later(() => this.nextHand(), 3600);
  }

  /**
   * 存一份「手牌之间」的进度（断线恢复用）。
   * 只存 AI / SNG：好友房的权威状态在云纸牌桌，本地存档会和房主端打架。
   * 只在 hand end 存 → 恢复出来的永远是一手的开头，不会带着半截下注轮复活。
   */
  _saveProgress() {
    if (this.remoteMode || this.mode === 'friend' || !this.game) return;
    const g = this.game;
    if (g.over || this.phase === 'result') return;   // 一局结束就不该再「继续」了
    progressStore.save({
      mode: this.mode,
      level: this.level || 'normal',
      max: this.seatCount,
      seatCount: this.seatCount,
      buyIn: this.buyIn,
      sb: this.sb,
      bb: this.bb,
      handNo: g.handNo,
      players: g.players.map(p => ({ seat: p.seat, name: p.name, stack: p.stack }))
    });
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
        // 夺冠高光单独存一条（结算时 detect 只看手内牌型，看不到「整局第一」）
        try {
          if (highlightStore.addHighlight(this.game, 0, this.mode, 'sng_win', this.winStreak)) {
            this.highlight = { type: 'sng_win', text: highlights.label('sng_win', this.winStreak) };
          }
        } catch (e) { /* 忽略 */ }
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
    this.summary = this._buildSummary();
    progressStore.clear();   // 一局打完，没有「继续」可言
  }

  /**
   * 局级结算摘要（旧版 pages/table 的「本桌战绩」）。
   * 统计范围是本桌（stats book 按换桌重置），筹码口径用 buyTotal（含补码），
   * 否则补过码的盈亏会虚高——补进去的筹码不是赢来的。
   */
  _buildSummary() {
    const g = this.game;
    const me = g ? g.seatOf(0) : null;
    const s = this.stats ? opponentStats.summarize(this.stats, 0) : null;
    const spent = this.buyTotal || this.buyIn;
    const stack = me ? me.stack : 0;
    return {
      hands: g ? (g.handNo || 0) : 0,
      spent,
      stack,
      net: stack - spent,
      vpip: s ? s.vpipPct : '—',
      agg: s ? s.aggText : '—',
      style: s ? s.styleLabel : '—',
      placement: this.sngPlacement || 0
    };
  }

  restart() {
    this._clearTimers();
    progressStore.clear();
    this.sngPlacement = 0;
    this.sngBlindLevel = 0;
    this.sngBlindAt = Date.now();
    this.summary = null;
    this.buyTotal = this.buyIn;
    this.sittingOut = false;
    this.game = this._buildGame();
    this.startGame();
  }

  /** 当前可用的合法性数据：好友端优先用房主下发的（镜像算不出加注封锁细节） */
  _legal() {
    if (!this.game) return null;
    if (this.remoteMode && this.game.remoteLegal) return this.game.remoteLegal;
    return this.game.legalActions(0);
  }

  /** 长按对手头像 → 本桌读数卡（VPIP / AGG / 风格 / 马脚） */
  showOpponentCard(seat) {
    if (!this.stats || seat === 0 || !this.game) return null;
    const sum = opponentStats.summarize(this.stats, seat);
    if (!sum) return null;
    const p = this.game.seatOf(seat) || {};
    this.oppCard = {
      seat,
      name: p.name || ('座位' + seat),
      stack: p.stack,
      sum,
      tell: opponentStats.tell(this.stats, seat)
    };
    sfx.play('click');
    return this.oppCard;
  }

  closeOppCard() {
    this.oppCard = null;
  }

  /**
   * 教练建议（仅练习模式）：引擎 advise() 有 practiceMode 硬闸门，好友房 /
   * 竞技对局即使误调也拿不到结果，这里再挡一层（mode !== 'ai' 直接不请求）。
   * quickEquity 每次要跑 1800 次模拟，按「手数+街+底池+跟注额」缓存，避免逐帧重算。
   */
  _advice() {
    if (this.mode !== 'ai' || this.remoteMode) return null;
    if (!this.game || this.game.result || this.game.actionSeat !== 0) return null;
    const legal = this._legal();
    const key = [this.game.handNo, this.game.street, this.game.potTotal(),
      legal ? legal.toCall : 0].join(':');
    if (this._adviceKey === key) return this._adviceData;
    this._adviceKey = key;
    try {
      this._adviceData = P.advise(this.game, 0, { practiceMode: true });
    } catch (e) {
      this._adviceData = null;
    }
    return this._adviceData;
  }

  /** 教练卡展开：牌理解释 + 起手牌分类 */
  coachDetail() {
    const a = this._advice();
    if (!a) return null;
    const legal = this._legal();
    const tip = advisor.explainAdvice(a, {
      street: this.game.street,
      toCallZero: !legal || !legal.toCall
    });
    const me = this.game.seatOf(0);
    const cls = (this.game.street === 'preflop' && me && me.hole && me.hole.length === 2)
      ? advisor.classifyHole(me.hole) : null;
    return { advice: a, tip, cls };
  }

  openCoach() {
    if (!this._advice()) return;
    this.coachOpen = true;
    sfx.play('click');
  }

  closeCoach() {
    this.coachOpen = false;
  }

  /**
   * 牌桌菜单（右上「设置」入口）：牌桌设置 + 站起/坐下 + 补码 + 离桌。
   * 旧版 table 页把这几项塞在底部工具条上，小游戏里空间不够，收到一个 actionSheet
   * 里更清楚，也避免误触。
   */
  openSettings() {
    const { openTableSettings, openActionList } = require('../ui/settings-sheet');
    const me = this.game ? this.game.seatOf(0) : null;
    const canRebuy = !!me && this.mode !== 'friend' && me.stack < this.buyIn;
    const labels = ['牌桌设置'];
    const picks = [() => openTableSettings(this.router, cfg => {
      this.fourColor = cfg.fourColor !== false;
      this.animation = cfg.animation !== false;
      this.router.toast('设置已保存');
    })];
    if (this.mode !== 'friend' || this.host) {
      labels.push(this.sittingOut ? '坐下继续打' : '站起观战');
      picks.push(() => this.toggleSitOut());
    }
    if (canRebuy) {
      labels.push('补码到 ' + Math.round(this.buyIn / 100) * 100);
      picks.push(() => this.rebuy());
    }
    labels.push('离开牌桌');
    picks.push(() => this.router.back());
    openActionList(this.router, labels, idx => {
      const fn = picks[idx];
      if (fn) fn();
    });
  }

  /**
   * 站起 / 坐下。
   * 引擎对 sittingOut 的语义是跨手的「观战」：startHand 不会再给他发牌/轮盲，
   * 牌局进行中站起则在下一次轮到该座位时按弃牌处理（core 里 advance 已兜住，
   * 不会把行动权交给 legalActions 返回 null 的人）。
   */
  toggleSitOut() {
    if (!this.game || this.remoteMode) return;
    const me = this.game.seatOf(0);
    if (!me) return;
    this.sittingOut = !this.sittingOut;
    me.sittingOut = this.sittingOut;
    if (this.sittingOut && !this.game.result && !me.folded) {
      // 站起即弃牌：手上有注也认赔，不给「站起后白看牌」的口子
      me.folded = true;
      if (this.game.actionSeat === 0) {
        const legal = this.game.legalActions(0);
        if (legal) this._act(0, legal.canCheck ? 'check' : 'fold');
      }
    }
    sfx.play('click');
    this.router.toast(this.sittingOut ? '已站起，本桌继续但你不参与发牌' : '已坐下，下一手开始参与');
    this._saveProgress();
  }

  /** 补码：把筹码补回买入额，并累计本桌买入（结算摘要的盈亏口径） */
  rebuy() {
    if (!this.game || this.remoteMode) return 0;
    const me = this.game.seatOf(0);
    if (!me) return 0;
    const add = Math.max(0, this.buyIn - me.stack);
    if (add <= 0) return 0;
    me.stack += add;
    this.buyTotal = (this.buyTotal || this.buyIn) + add;
    // 补码后如果之前站起着，顺手坐下（没人补了码还站着看）
    if (this.sittingOut) {
      this.sittingOut = false;
      me.sittingOut = false;
    }
    sfx.play('chip');
    this.router.toast('已补码 +' + add);
    this._saveProgress();
    return add;
  }

  /** 快捷聊天（旧版 table 页的快捷语 + 表情）：本地气泡，AI 有一半概率接一句 */
  openChat() {
    const { openActionList } = require('../ui/settings-sheet');
    const PHRASES = ['👍 好牌', '😅 差一点', '😱 运气真好', '😎 稳了', '⏳ 想一下', '🤝 好局'];
    openActionList(this.router, PHRASES, idx => {
      const text = PHRASES[idx];
      if (!text) return;
      this.sendEmote(0, text);
      // AI 桌：随便挑一个在座的对手接一句（纯氛围，不参与决策）
      if (this.mode === 'ai' || this.mode === 'sng') {
        const others = this.game ? this.game.players.filter(p => p.seat !== 0 && !p.folded) : [];
        if (others.length && Math.random() < 0.5) {
          const pick = others[Math.floor(Math.random() * others.length)];
          const reply = ['😏 试试看', '😤 我加', '😐 …', '😂 又来', '🫡 稳'][Math.floor(Math.random() * 5)];
          this._later(() => this.sendEmote(pick.seat, reply), 700);
        }
      }
    });
  }

  /** 显示一条气泡（4 秒后由 update 清理） */
  sendEmote(seat, text) {
    if (!this.bubbles) this.bubbles = [];
    this.bubbles = this.bubbles.filter(b => b.seat !== seat);
    this.bubbles.push({ seat, text, till: Date.now() + 4000 });
  }

  /**
   * 分享本桌战绩。小游戏只能用 wx.shareAppMessage（没有小程序的
   * onShareTimeline 朋友圈 API——这是平台能力差异，不是没做）。
   */
  shareResult() {
    const s = this.summary || this._buildSummary();
    if (!s) return;
    const title = s.net >= 0
      ? `我在德州扑克小游戏赢了 ${s.net} 筹码（${s.hands} 手 · ${s.style}）`
      : `德州扑克小游戏：${s.hands} 手，盈亏 ${s.net}（${s.style}），来一局？`;
    if (typeof wx !== 'undefined' && wx.shareAppMessage) {
      // 不传 imageUrl：空串不是合法图片路径，交给平台用当前画面截图
      wx.shareAppMessage({ title });
      this.router.toast('已唤起分享');
    } else {
      this.router.toast('当前环境不支持分享');
    }
  }

  /** 好友端 mirror 气泡同样显示 */
  _tickBubbles() {
    if (!this.bubbles || !this.bubbles.length) return;
    const now = Date.now();
    this.bubbles = this.bubbles.filter(b => b.till > now);
  }

  toggleSound() {
    const next = settings.set({ sound: settings.get().sound === false });
    this.router.toast('音效已' + (next.sound ? '开启' : '关闭'));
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
    // 主动离房标记：leaveRoom → router.back() 会再次进 beforeBack()，若不加这个
    // 闸门，「离开房间」确认框会无限重弹、永远退不出去（离房链是 back 里套 back）。
    this.leaving = true;
    this._clearTimers();
    try { await roomSync.leave(this.room); } catch (e) { console.error('[table] 离房失败', e && e.message); }
    this.router.back();
  }

  /** 返回拦截：好友房需清理云端座位，进行中的牌局需确认 */
  beforeBack() {
    if (this.leaving) return true;                   // 已在离房流程里，别再弹确认
    if (this.mode !== 'friend' || this.destroyed) return true;
    if (!this.game) { this.leaveRoom(); return false; }
    this.router.confirm('离开房间', '离开后本次牌局进度将不会保留，确定离开吗？', '离开')
      .then(ok => { if (ok) this.leaveRoom(); });
    return false;
  }

  update(dt) {
    // 动画开关（settings.animation）关闭时发牌动效直接到位，不做逐帧推进
    if (this.dealAnim < 1) {
      this.dealAnim = this.animation === false ? 1 : Math.min(1, this.dealAnim + dt * 2.5);
    }
    // 结算飘字到期即清（不依赖手数/街变化，避免误留）
    if (this.flashes.length) {
      const now = Date.now();
      this.flashes = this.flashes.filter(f => f.till > now);
    }
    this._tickBubbles();

    // 房间限时到点：房主端结束本桌（好友端等房主最后一张快照，随 snapshot 收尾）
    if (this.roomEndAt && this.host && !this.remoteMode && Date.now() > this.roomEndAt &&
        this.phase === 'playing') {
      this.roomEndAt = 0;
      this.router.toast('本桌时间到，已结束本局');
      this._onMatchEnd();
      return;
    }
    if (this.phase !== 'playing' || !this.game || this.game.result) return;

    // 行动倒计时（到时自动过牌/弃牌）
    if (this.game.actionSeat === 0 && !this.remoteMode) {
      this.tickLeft = Math.max(0, TICK_MAX - Math.floor((Date.now() - this.turnStart) / 1000));
      if (this.tickLeft <= 0) {
        const legal = this.game.legalActions(0);
        if (legal) this._act(0, legal.canCheck ? 'check' : 'fold');
      }
    }

    // 好友行动超时（房主端兜底）：好友掉线/挂机时，不能因为一个远端座位不动作
    // 就整桌停摆——超时自动过牌（能过牌）或弃牌。计时按「行动座位变化」重置，
    // 不按帧数，否则同一回合会被反复重置。
    if (this.mode === 'friend' && !this.remoteMode) {
      const as = this.game.actionSeat;
      const rp = as > 0 ? this.game.seatOf(as) : null;
      if (rp && rp.isHuman) {
        if (!this.remoteTurn || this.remoteTurn.seat !== as || this.remoteTurn.handNo !== this.game.handNo) {
          this.remoteTurn = { seat: as, handNo: this.game.handNo, at: Date.now() };
        } else if (Date.now() - this.remoteTurn.at > roomSync.SYNC.ACTION_TIMEOUT_SEC * 1000) {
          const legal = this.game.legalActions(as);
          const name = rp.name || ('座位 ' + as);
          this.remoteTurn = null;
          if (legal) {
            this._act(as, legal.canCheck ? 'check' : 'fold');
            this.router.toast(name + ' 超时，自动' + (legal.canCheck ? '过牌' : '弃牌'));
          }
        }
      } else if (this.remoteTurn) {
        this.remoteTurn = null;
      }
    }

    // SNG 涨盲：每 SNG_BLIND_SEC 大盲翻倍（封顶 500），小盲跟随大盲的一半。
    // 旧实现把 cap 直接赋给 bb（30 → 480，SB/BB 变成 1:16），小盲只翻倍追不上，
    // 越到后期 SB 越接近 BB，2026-12-30 修正为等比递进。
    if (this.mode === 'sng' && Date.now() - this.sngBlindAt >= SNG_BLIND_SEC * 1000) {
      this.sngBlindAt = Date.now();
      this.sngBlindLevel++;
      this.bb = Math.min(500, this.bb * 2);
      this.sb = Math.round(this.bb / 2);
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
