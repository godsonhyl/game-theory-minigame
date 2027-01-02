'use strict';

/**
 * 好友房云端同步、等待室与房间生命周期（TableScene.prototype 注入）
 * 纯方法迁移自 table.js，行为逐字保持一致；由 table.js 末尾 install() 挂载。
 */
const { auth } = require('../../logic/utils/auth');
const roomSync = require('../../logic/utils/room-sync');
const hostMirror = require('../../logic/utils/host-mirror');
const tableView = require('../../logic/utils/table-view');
const opponentStats = require('../../logic/utils/opponent-stats');
const { BOT_NAMES, SNG_BLIND_SEC, HAND_END_DELAY_MS, TICK_MAX, sngBlindBb } = require('./table-constants');

function install(TableScene) {
  Object.assign(TableScene.prototype, {
  /**
   * 0.8.5 等待室换座 + 牌局中途入座；0.8.6 放宽到房主/接管者；
   * 0.8.7 机器人位可顶替；0.8.7+ 已参战玩家也可对局中站起或换座：
   *   本手原位按中途站起（引擎 advance 视作弃牌），筹码随人走并保留；
   *   新座位下一手按「跳庄 / 小盲位等待 / 大盲补盲」转正，不破坏当前手牌。
   * 座位号由服务端 poker_take_seat 事务化 CAS 决定，客户端只提交意图、不预占。
   */
  async takeSeat(seat, buyin, opts) {
    if (this.mode !== 'friend' || this.destroyed || this.leaving) return;
    if (this.phase === 'result') { this.router.toast('本桌已结算，暂不能换座'); return; }
    const s = Number(seat);
    if (!Number.isInteger(s) || s < -1 || s >= this.seatCount) return;
    const meP = this.game && this.game.players ? this.game.players.filter(p => p.seat === 0)[0] : null;
    const pendingSelf = !!(meP && meP.pendingJoin);
    const playing = this.phase !== 'waiting' || this._spectating;
    if (playing && s === this.myRoomSeat && s >= 0) return;
    if (this._seatBusy) return;
    this._seatBusy = true;
    try {
      // 中途换座 / 站起：把引擎当前筹码带回服务端行 stack，避免行内旧买入额覆盖实际余额
      const midSwitch = playing && this.myRoomSeat >= 0 && s !== -1 && !pendingSelf;
      const carry = midSwitch ? (meP && Number(meP.stack) >= 0 ? Number(meP.stack) : undefined) : undefined;
      const res = await roomSync.takeSeat(this.room, s, buyin, carry !== undefined ? { carry } : null);
      if (res && res.ok) {
        const prevSeat = this.myRoomSeat;
        // 权威端先按「旧 myRoomSeat → 新座位」判定是否对局中途换座，再更新锚点
        if (this.host) this._applyHostSeatChange(s, { stack: res.buyin });
        this.myRoomSeat = Number(res.seat);
        this.ready = false;
        this._lastAppliedSeq = 0;
        if (Number(res.buyin) > 0) {
          this.buyIn = Number(res.buyin);
          this.buyTotal = this.buyIn;
        }
        this._seatBuyIn = this.buyIn;
        this.seatModal = null;
        this.buyinModal = null;
        this.queueRank = 0;
        this._queueNotified = false;
        this.spectatorMirror = false;
        this._spectating = this.myRoomSeat < 0 && (this.phase === 'playing' || this.phase === 'result');
        const mid = res.pending === true || this.phase !== 'waiting' || this._spectating;
        const bot = res.replacedBot === true;
        const midMove = midSwitch && prevSeat >= 0 && s >= 0;
        this.router.toast(s < 0
          ? (res.queued ? '已站起并加入候位队列，有空位将优先通知'
            : (this.host ? '已站起观战，点任意空位可重新入座（仍主持本桌）' : '已站起，点空位可重新入座'))
          : (midMove ? ('已换到 ' + res.seat + ' 号位 · 本手原位按弃牌，下一手带 ' + this.buyIn + ' 加入')
            : (bot && mid ? ('已顶替 ' + res.seat + ' 号位机器人 · 带入 ' + this.buyIn + ' · 本手打完下一手接管')
              : mid ? ('已入座 ' + res.seat + ' 号位 · 带入 ' + this.buyIn + ' · 下一手自动加入')
                : (bot ? ('已顶替 ' + res.seat + ' 号位机器人 · 带入 ' + this.buyIn)
                  : ('已入座 ' + res.seat + ' 号位 · 带入 ' + this.buyIn)))));
        await this._pollFriend();       // 立刻刷新等待室布局，不等下一轮轮询
      } else {
        const r = (res && res.reason) || '';
        const msg = {
          taken: '该座位刚被占用，请选其他空位',
          room_playing: '牌局进行中，已入座后不能换座',
          queue_wait: '排队中，请等前面 ' + ((res && res.queue_rank) || 1) + ' 位先入座',
          seated: '已在座位上，无需排队',
          room_ended: '房间已结算结束',
          room_gone: '房间已结束',
          bad_buyin: '带入筹码不合法（500~50000）',
          bad_seat: '座位不可用',
          no_row: '入房状态异常，请重新进入'
        }[r] || ('换座失败：' + (r || '未知原因'));
        this.router.toast(msg);
      }
    } catch (e) {
      this.router.toast('换座失败：' + (e && e.message));
    } finally {
      this._seatBusy = false;
    }
  },
  standUp() { return this.takeSeat(-1); },
  /**
   * 点击空位：现金房先弹出「带入筹码」选择（1000 / 2000 / 5000），选定再走
   * takeSeat(seat, buyin)；SNG 固定 2000 直接入座（等额买入是赛制要求）。
   */
  pickSeat(seat) {
    if (this.mode !== 'friend') return;
    const s = Number(seat);
    if (!Number.isInteger(s) || s < 0 || s >= this.seatCount) return;
    if (this.sngMode) { this.takeSeat(s, 2000); return; }
    this.seatModal = { seat: s, options: [1000, 2000, 5000] };
  },
  cancelPickSeat() { this.seatModal = null; },
  /** 二次加买 / 调整带入（仅现金房在座者）：顶栏「加买」入口 */
  openBuyInModal() {
    if (this.mode !== 'friend' || this.sngMode || this.myRoomSeat < 0) return;
    this.buyinModal = { options: [1000, 2000, 5000] };
  },
  cancelBuyInModal() { this.buyinModal = null; },
  async applyBuyIn(delta) {
    if (this.mode !== 'friend' || this.sngMode || this._seatBusy) return;
    this._seatBusy = true;
    try {
      const res = await roomSync.setStack(this.room, { delta: Number(delta) });
      if (res && res.ok) {
        this.buyinModal = null;
        const mid = this.phase === 'playing';
        if (!mid) {
          this.buyIn = Number(res.stack);
          this.buyTotal = Number(res.stack);
        }
        this.router.toast(mid ? ('已加买 ' + delta + ' · 下一手生效（带入 ' + res.stack + '）')
          : ('带入已调整为 ' + res.stack));
        await this._pollFriend();
      } else {
        const msg = {
          bad_buyin: '调整后带入需在 500~50000 之间',
          sng_fixed_buyin: 'SNG 固定 2000 买入，不能调整'
        }[(res && res.reason) || ''] || ('调整带入失败：' + ((res && res.reason) || '未知原因'));
        this.router.toast(msg);
      }
    } catch (e) {
      this.router.toast('调整带入失败：' + (e && e.message));
    } finally { this._seatBusy = false; }
  },
  /** 满座排队候位：未入座者点「排队候位 / 取消排队」 */
  async toggleQueue() {
    if (this.mode !== 'friend' || this.myRoomSeat >= 0) return;
    const on = !this.queueRank;
    try {
      const res = await roomSync.setQueue(this.room, on);
      if (res && res.ok) {
        this.queueRank = res.queue_rank || 0;
        this._queueNotified = false;
        this.router.toast(on ? ('已加入候位队列 · 第 ' + (res.queue_rank || 1) + ' 位') : '已取消排队');
        await this._pollFriend();
      } else {
        this.router.toast('排队失败：' + ((res && res.reason) || '未知原因'));
      }
    } catch (e) {
      this.router.toast('排队失败：' + (e && e.message));
    }
  },
  /**
   * 权威端换座/站起后更新本地 0 号位与房间座位的锚点映射，并同步引擎里「我」的在座态。
   * 站起时本地 0 号位 sittingOut（保留 game 与广播权威，不销毁引擎）；
   * 重新入座时带入 row.stack，对局中置 pendingJoin 由引擎 startHand 按盲位规则转正。
   */
  _applyHostSeatChange(seat, myRow) {
    const s = Number(seat);
    // 对局中途换座：本手原座位按中途站起（引擎 advance 视作弃牌），映射必须保持
    // 稳定到下一手边界再重绑（立即 rebind 会把在局玩家的底牌/下注换到别的座位）。
    const midSwitch = this.phase === 'playing' && this.myRoomSeat >= 0 && s >= 0 && s !== this.myRoomSeat;
    if (!this._hostSeatMap) {
      this._hostSeatMap = hostMirror.buildFullSeatMap(s >= 0 ? s : 0, this.seatCount);
    } else if (s >= 0 && !midSwitch) {
      this._hostSeatMap = hostMirror.rebindHostSeat(this._hostSeatMap, s);
    }
    this._lastWaitFp = null;
    this._lastPlayFp = null;
    this._lastEndedFp = null;
    const me = this.game && this.game.players ? this.game.players.filter(p => p.seat === 0)[0] : null;
    if (!me) return;
    if (s < 0) {
      this._midgameMove = null;
      me.sittingOut = true;
      me.pendingJoin = false;
      return;
    }
    const b = myRow && Number(myRow.stack) > 0 ? Number(myRow.stack)
      : (Number(this._seatBuyIn) > 0 ? Number(this._seatBuyIn) : this.buyIn);
    if (midSwitch) {
      me.sittingOut = true;
      me.pendingJoin = false;
      this._midgameMove = { toRoom: s, stack: Number(me.stack) > 0 ? Number(me.stack) : b };
      return;
    }
    this._midgameMove = null;
    me.stack = b;
    me.buyIn = b;
    if (this.phase === 'playing') {
      me.sittingOut = true;
      me.pendingJoin = true;
    } else {
      me.sittingOut = false;
      me.pendingJoin = false;
    }
  },
  /**
   * 对局中途换座的落地：本手结算完成、下一手发牌前把「我=本地 0」的房间锚位
   * 重绑到新座位，并把当前筹码带到新座位。此时本手已结算，交换只涉及本地 0
   * 与空/机器人锚位，其他在局真人与机器人的映射保持不变。
   */
  _applyMidgameMove() {
    const mv = this._midgameMove;
    if (!mv || !this._hostSeatMap || !this.game) return;
    const me = this.game.seatOf(0);
    if (!me) return;
    this._hostSeatMap = hostMirror.rebindHostSeat(this._hostSeatMap, mv.toRoom);
    me.stack = Number(mv.stack) > 0 ? Number(mv.stack) : me.stack;
    me.buyIn = me.stack;
    me.sittingOut = false;
    me.pendingJoin = false;
    this._midgameMove = null;
    this.myRoomSeat = mv.toRoom;
    this._lastWaitFp = null;
    this._lastPlayFp = null;
    this._lastEndedFp = null;
  },
  /** 二次加买在下一手发牌前生效（对局中改行 stack 不改写当前手牌） */
  _applyPendingStack() {
    const ps = this._pendingStack;
    if (!ps || !this.game || !this.game.players) return;
    Object.keys(ps).forEach(k => {
      const p = this.game.seatOf(Number(k));
      const b = Number(ps[k]);
      if (p && b > 0) { p.stack = b; p.buyIn = b; }
    });
    this._pendingStack = {};
  },
  /** 某格是否可点（空位 / 机器人位，含权威端）：等待室 + 牌局中观战态均开放，渲染层与测试共用 */
  seatClickable(s) {
    if (this.mode !== 'friend') return false;
    const allowed = (this.phase === 'waiting' && !this._spectating) || this._spectating;
    if (!allowed) return false;
    const seat = Number(s && s.seat);
    if (!Number.isInteger(seat) || seat < 0 || seat >= this.seatCount) return false;
    const occupied = s.occupied !== undefined ? !!s.occupied : !s.empty;
    // 0.8.7：机器人占位可直接顶替（等待室立即生效，对局中本手打完下一手接管）
    if (s && s.isBot && occupied) return true;
    return !occupied;
  },
  /** 权威端本地座位 → 房间座位（原生房主在 0 号位时恒等；换座后走反映射） */
  _hostWaitSeat(local) {
    return this._hostSeatMap ? hostMirror.toRoomSeat(local, this._hostSeatMap) : Number(local);
  },
  /** 云端已被真人行占用的房间座位号（0.8.7 顶替机器人后，机器人位不再重复广播） */
  _humanRoomSeats() {
    const used = {};
    (this._lastRows || []).forEach(r => {
      if (r && r.owner_id !== this.myUid && Number(r.seat) >= 0) used[Number(r.seat)] = true;
    });
    return used;
  },
  _buildWaitSeats() {
    // 权威端本地等待室布局：我=本地 0（myRoomSeat<0 时站起）、机器人=本地 1..bots，
    // 统一换算成房间座位号，与 _waitState / buildWaitLayout 同源。
    // 0.8.7：真人顶替掉的机器人位不再画成机器人。
    const human = this._humanRoomSeats();
    const out = [];
    for (let i = 0; i < this.seatCount; i++) {
      const rs = this._hostWaitSeat(i);
      const isMe = i === 0 && this.myRoomSeat >= 0;
      const filled = i > 0 && i <= this.bots && !human[rs];
      out.push({
        seat: rs,
        name: isMe ? this._myName() : (filled ? BOT_NAMES[(i - 1) % BOT_NAMES.length] : ''),
        isMe, isBot: filled, occupied: isMe || filled, ready: isMe || filled, empty: !isMe && !filled
      });
    }
    out.sort((a, b) => a.seat - b.seat);
    this.waitSeats = out;
  },
  /**
   * 房主广播等待室状态（仅含机器人座位；真人身位来自各自行，buildWaitLayout 合并）。
   * 总是由本地机器人模型生成（this.bots / BOT_NAMES），与 _buildWaitSeats 同源——
   * 不依赖 waitSeats 里残留的 isBot/occupied 字段（guest 端被 buildWaitLayout 覆盖后
   * 字段形态可能不一致），保证两端口径稳定。座位号直接输出房间口径。
   */
  _waitState() {
    const human = this._humanRoomSeats();
    const seats = [];
    for (let i = 1; i <= this.bots && i < this.seatCount; i++) {
      const rs = this._hostWaitSeat(i);
      if (human[rs]) continue;         // 0.8.7：已被真人顶替，不重复广播机器人位
      seats.push({ seat: rs, kind: 'bot', name: BOT_NAMES[(i - 1) % BOT_NAMES.length] });
    }
    // 0.8.7+ 排队队列随等待室广播，好友端无需额外轮询即可看到排队名次
    const queue = roomSync.queueOrder(this._lastRows || [], Date.now())
      .map(q => ({ owner_id: q.owner_id, name: q.name, rank: q.rank }));
    return { kind: 'waiting', seats, maxSeats: this.seatCount, bots: this.bots,
      queue, seq: this._nextSeq() };
  },
  /**
   * 计算房间限时到点时间戳（好友房用）。
   * 房间行有 created_at 时按它作基（保证房主与好友两端算出的到点一致——
   * 房主端 Date.now() 入房那一刻与好友端时序上不同步，会导致两边到点差
   * 几秒甚至几十秒）；无 created_at（旧房 / 兜底）退到 Date.now()。dur<=0
   * 表示不限时，返回 0。
   */
  _computeRoomEndAt(durMin, createdAt) {
    const mins = Number(durMin) || 0;
    if (mins <= 0) return 0;
    const parsed = Date.parse(createdAt);
    const base = (parsed && parsed > 0) ? parsed : Date.now();
    return base + mins * 60000;
  },
  /**
   * 好友端选座时收集「已占用座位」：所有真人行里 seat>=0 的座位 + 房主
   * 广播 waiting 状态里机器人占的 1..bots 座位。两者合并后好友端选最小
   * 空位，避免选到房主加机器人已占的座位（旧实现只看真人行，会撞机器人）。
   */
  _usedRoomSeats(rows, hostState) {
    const used = {};
    (rows || []).forEach(r => {
      const s = Number(r && r.seat);
      if (s >= 0) used[s] = true;
    });
    if (hostState && hostState.kind === 'waiting' && Array.isArray(hostState.seats)) {
      hostState.seats.forEach(s => {
        const n = Number(s && s.seat);
        if (n >= 0) used[n] = true;
      });
    }
    return used;
  },
  /** 好友房：查房 → 入座 → 判定权威端/镜像端 */
  async _enterFriend() {
    try {
      const room = await auth.findRoom(this.room);
      if (!room) {
        this.router.toast('房间不存在或已结束');
        // 失败路径已置 leaving，避免 router.back() 重入触发 beforeBack 再弹确认
        // （_enterFriend 失败时栈里可能只有当前场景，back 返回 false 要走 reLaunch）
        this.leaving = true;
        this._exitToHome();
        return;
      }
      // 0.8.4：权威端口径 = 可迁移的 host_uid（旧房无该字段回落 owner_id）。
      // 房主离场后由服务端把 host_uid 改给在线真人好友，好友端据此继续镜像。
      this.roomOwnerUid = room.host_uid || room.owner_id || '';
      this.seatCount = room.max_players || this.seatCount;
      // 空房默认：进好友房不预填机器人，等房主在等待室自己加（或真人入座）
      this.bots = 0;
      // 赛制以**房间行**为准：好友端即使没带 sng/blindSec 入参（分享链接、旧入口、
      // 「我的房间」列表），也能按房主建房时选的赛制跟随，不至于一个房两种规则。
      if (room.game_mode === 'sng' && !this.sngMode) {
        this.sngMode = true;
        this.blindSec = Math.max(30, Number(room.blind_up_sec) || SNG_BLIND_SEC);
        this.buyIn = 2000;
        // 与 onEnter/startGame 同源：SNG 起始 10/20 = 100BB（0.8.2 遗漏过这里）
        this.bb = sngBlindBb(0);
        this.sb = Math.round(this.bb / 2);
        this.buyTotal = this.buyIn;
      }
      // 房间限时到点：以房间行 created_at 为基（房主与好友两端算出的到点一致），
      // 无 created_at 兜底 Date.now()。无 duration（普通玩法）则 roomEndAt=0。
      this.roomMinutes = Number(room.duration_min) || 0;
      const endAt = this._computeRoomEndAt(room.duration_min, room.created_at);
      this.roomEndAt = endAt || 0;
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
      // 0.8.6：权威端也能站起/换座，重入时以云端已有行的 seat 为准，不能强写 0
      // 去抢别人已占的座位；首次进房且 0 号位空闲才默认坐 0。
      let initialSeat = -1;
      if (this.host) {
        const now = Date.now();
        let preRows = [];
        try { preRows = await roomSync.poll(this.room); } catch (e) { /* 首建房无行 */ }
        const mine = preRows.find(r => this.myUid && r.owner_id === this.myUid);
        if (mine && Number(mine.seat) >= 0 && Number(mine.seat) < this.seatCount) {
          initialSeat = Number(mine.seat);
        } else if (!preRows.some(r => Number(r.seat) === 0 && roomSync.isOnline(r, now))) {
          initialSeat = 0;
        }
      }
      this.myRoomSeat = initialSeat;
      this._hostSeatMap = this.host
        ? hostMirror.buildFullSeatMap(initialSeat >= 0 ? initialSeat : 0, this.seatCount) : null;

      await roomSync.join(this.room, {
        seat: initialSeat,
        name: this._myName(),
        isHost: this.host,
        stack: this.buyIn
      });
      this._buildWaitSeats();
      this._startSyncLoop();
    } catch (e) {
      console.error('[table] 好友房初始化失败', e && e.message);
      this.router.toast('进入房间失败，请检查网络');
      // 失败路径同样置 leaving 后再 _exitToHome，避免 beforeBack 弹无限确认
      this.leaving = true;
      this._exitToHome();
    }
  },
  _startSyncLoop() {
    if (this.syncTimer) return;
    this.lastSeq = 0;          // 房主广播 seq 上一帧值（0 = 首帧必判变化）
    this.lastSeqAt = Date.now();
    this.syncStartedAt = this.lastSeqAt;
    this.syncTimer = true;   // 标记「循环在跑」：真正的中断由 _clearTimers 统一清
    this.syncErrors = 0;
    this._syncStep();
  },
  /** 切后台回前台：只主动补拉一次云端状态，不调用 _syncStep（避免与挂起的旧定时器形成双轮询循环） */
  onShow() {
    if (this.destroyed || !this.syncTimer) return;
    this._pollFriend().catch(e => console.error('[table] 回前台同步失败', e && e.message));
  },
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
  },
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
  },
  /**
   * 好友端：权威端僵死检测（心跳在线但 seq 长期不动）。
   * 0.8.4 起不再直接退房：先问服务端能否迁移权威（_resolveHostLoss），
   * 只有「纯 AI 桌 / 倒计时到点 / 权威仍活着但进程卡死」才收尾。
   * 判据只在 poll **成功**时计时，避免网络抖动被误判成权威掉线。
   */
  _checkHostStale(now) {
    if (this.host || this.destroyed || this.hostStaleLeft || this._handoverPending) return;
    const base = this.lastSeqAt || this.syncStartedAt || now;
    if (now - base <= roomSync.SYNC.HOST_STALE_EXIT_MS) return;
    this._resolveHostLoss(null, 'stale', now);
  },
  /** 好友端确认本桌确实无法继续：一次性提示 + 退房，幂等（hostStaleLeft 闸门）。 */
  _endOnHostLost(msg) {
    if (this.host || this.destroyed || this.hostStaleLeft) return;
    this.hostStaleLeft = true;
    this.router.toast(msg);
    this.leaveRoom();
  },
  /**
   * 权威端丢失后的唯一决策入口（0.8.4）。
   *
   * 旧语义「房主离场 = 本桌结束」只适用于纯 AI 对战房；好友房还有真人好友在座时，
   * 服务端会把 poker_rooms.host_uid 迁给「在线真人中座位号最小」的那位，由他
   * 接替发牌与广播，牌局一直打到整桌倒计时（roomEndAt）才收局。
   *
   * 只在权威异常时打一次 rpc；_handoverPending 防每轮 poll 并发调用，
   * 网络失败不结束房间（连续 8 次才兜底退出），下一轮重试。
   */
  async _resolveHostLoss(rows, status, now) {
    if (this.host || this.destroyed || this.hostStaleLeft || this._handoverPending) return;
    this._handoverPending = true;
    try {
      const res = await roomSync.handoverHost(this.room);
      if (res && res.ok && res.host_uid === this.myUid) {
        this._takeoverHost(rows || [], now, res);
        return;
      }
      if (res && (res.ok || res.reason === 'already_handed') && res.host_uid) {
        // 别人已接管：切到新权威 uid，下轮按他的行继续镜像（不结束房间）
        if (res.host_uid !== this.roomOwnerUid) {
          this.roomOwnerUid = res.host_uid;
          this._lastAppliedSeq = 0;     // 强制接受新房主第一张快照
        }
        this.sawHost = true;
        this.lastSeqAt = now;
        this._handoverFails = 0;
        return;
      }
      if (res && (res.reason === 'not_elected' || res.reason === 'host_alive')) {
        // stale 兜底：权威心跳还在线、rpc 也确认它仍活着，但 seq 已 30s 不动
        // ——进程卡死且未掉线，服务端不会迁移，只能明确收尾（否则每轮刷基线死循环）。
        if (res.reason === 'host_alive' && status === 'stale') {
          this._endOnHostLost('权威端无响应，房间已结束');
          return;
        }
        // 当选者还在走 rpc → 保持镜像，下一轮再问；
        // host_alive 表示权威其实已迁移给别人（我掉线期间发生的），直接切到新权威。
        if (res.reason === 'host_alive' && res.host_uid && res.host_uid !== this.roomOwnerUid) {
          this.roomOwnerUid = res.host_uid;
          this._lastAppliedSeq = 0;
        }
        this.sawHost = true;
        this.lastSeqAt = now;
        return;
      }
      const msg = res && res.reason === 'room_expired' ? '本桌时间到，房间已结束'
        : (res && res.reason === 'room_gone') ? '房间已结束'
          : '房主已离开，房间已结束（无真人好友接替）';
      this._endOnHostLost(msg);
    } catch (e) {
      console.error('[table] 权威迁移失败', e && e.message);
      this._handoverFails = (this._handoverFails || 0) + 1;
      if (this._handoverFails >= 8) this._endOnHostLost('无法连接房间，已退出');
    } finally {
      this._handoverPending = false;
    }
  },
  /**
   * 接管权威端：本地 game 保持「我=0 号位」的镜像重映射，不做引擎重建；
   * 只在广播/消化两侧挂 _hostSeatMap 反映射（见 logic/utils/host-mirror.js）。
   * 这样渲染层、输入层、AI 调度、结算单全部沿用既有本地座位口径。
   */
  _takeoverHost(rows, now, res) {
    const state = roomSync.hostStateOf(rows, this.roomOwnerUid);
    const snap = state && state.kind === 'playing' && state.snapshot ? state.snapshot : null;
    // 映射必须与 loadSnapshot 的 remap 同构：优先用镜像期缓存的映射（房主主动
    // 离场会删行、最后一张快照随之消失，只有本地缓存可靠），其次用旧快照，
    // 最后才按房间座位全集构造（waiting 态，我=0、其余按房间座位升序）。
    let map = this._mirrorSeatMap || hostMirror.buildSeatMap(snap, this.myRoomSeat);
    if (!map) {
      map = hostMirror.buildFullSeatMap(this.myRoomSeat, this.seatCount);
    }
    this._hostSeatMap = map;
    this.roomOwnerUid = this.myUid;
    this.host = true;
    this.remoteMode = false;
    this.hostStaleLeft = false;
    this.sawHost = true;
    this.lastSeqAt = now;
    this._lastAppliedSeq = 0;
    this._lastPlayFp = null;
    this._lastEndedFp = null;
    this._lastWaitFp = null;
    this._handoverFails = 0;
    if (res && Number(res.room_end_at) > 0) this.roomEndAt = Number(res.room_end_at);
    this._applyHostSngState((state && state.sngState) || this._mirrorSngState, map);

    // 镜像期的旧动作上行不该被新权威重复消费：把各行当前 action.seq 记为已应用。
    const applied = {};
    (rows || []).forEach(r => {
      if (r.action && Number(r.action.seq) > 0) applied[Number(r.seat)] = Number(r.action.seq);
    });
    this.appliedSeqBySeat = applied;
    this.pendingAct = false;
    this.remoteDeadline = 0;
    this.nextHandAt = 0;
    this._remotePrev = null;
    this.lastAction = {};
    this.turnStart = Date.now();
    this.tickLeft = 0;

    if (this.game && this.phase === 'playing') {
      // 本地镜像 game 已是「我=0」的同构状态，直接接着跑，无需重建引擎
      this.phase = 'playing';
    } else {
      // 等待室丢权威：清局回等待室，由新权威决定何时开下一局
      this.phase = 'waiting';
      this.game = null;
      this.bots = 0;
      this.ready = false;
      this._buildWaitSeats();
    }
    this.router.toast('房主已离场，由你接替主持本桌');
    // 立刻广播一张权威状态，别让其他好友端等下一轮 poll 才恢复
    this._later(() => this._pollFriend().catch(e => console.error('[table] 接管后广播失败', e && e.message)), 0);
  },
  /** 广播侧：本地镜像座位 → 房间座位（快照 / legal / 结算单 / 等待室机器人位） */
  _hostSnapshot(raw) { return hostMirror.toRoomSnapshot(raw, this._hostSeatMap); },
  _hostLegal(legal) { return hostMirror.toRoomLegal(legal, this._hostSeatMap); },
  _hostSummaryBySeat(sum) { return hostMirror.toRoomSummaryBySeat(sum, this._hostSeatMap); },
  _hostWaitState(wst) { return hostMirror.toRoomWaitState(wst, this._hostSeatMap); },
  /** SNG 名次/涨盲随权威一起迁移（否则接管后名次表清零、盲注从 10/20 重来） */
  _hostSngState() {
    if (!this.sngMode) return null;
    return {
      places: hostMirror.toRoomSngPlaces(this.sngPlaces, this._hostSeatMap),
      nextPlace: this.sngNextPlace,
      blindLevel: this.sngBlindLevel,
      blindLeftMs: this.blindSec > 0
        ? Math.max(0, (this.sngBlindAt || 0) + this.blindSec * 1000 - Date.now()) : 0,
      capped: !!this.sngBlindCapped
    };
  },
  _applyHostSngState(st, map) {
    if (!this.sngMode || !st) return;
    this.sngPlaces = hostMirror.toLocalSngPlaces(st.places || {}, map);
    if (Number(st.nextPlace) > 0) this.sngNextPlace = Number(st.nextPlace);
    this.sngBlindLevel = Math.max(0, Number(st.blindLevel) || 0);
    this.bb = sngBlindBb(this.sngBlindLevel);
    this.sb = Math.round(this.bb / 2);
    if (this.game) { this.game.sb = this.sb; this.game.bb = this.bb; }
    const left = Math.max(0, Number(st.blindLeftMs) || 0);
    this.sngBlindAt = this.blindSec > 0
      ? Date.now() - (this.blindSec * 1000 - left) : Date.now();
    this.sngBlindCapped = !!st.capped;
    if (this.sngPlaces[0] != null) this.sngPlacement = this.sngPlaces[0];
  },
  /**
   * 权威端按云端自身行同步房间座位与本地↔房间映射（0.8.6）。
   * 房主站起时座位=-1：冻结当前映射，仅当本地 0 锚定的房间空位被别人占走时
   * 与另一个空位交换，保证在局玩家的映射始终不变、广播里的座位始终准确。
   */
  _syncHostSeat(rows, now) {
    const me = rows.find(r => this.myUid && r.owner_id === this.myUid);
    if (!me) return;
    const s = Number(me.seat);
    const next = (s >= 0 && s < this.seatCount) ? s : -1;
    if (!this._hostSeatMap) {
      this._hostSeatMap = hostMirror.buildFullSeatMap(next >= 0 ? next : 0, this.seatCount);
    }
    if (next !== this.myRoomSeat) {
      if (next >= 0) this._applyHostSeatChange(next, me);
      this.myRoomSeat = next;
      this._lastWaitFp = null;
      this._lastPlayFp = null;
      this._lastEndedFp = null;
    }
    if (next < 0 && this.phase !== 'playing') {
      const occupied = {};
      rows.forEach(r => {
        if (r.owner_id !== this.myUid && Number(r.seat) >= 0 && roomSync.isOnline(r, now)) {
          occupied[Number(r.seat)] = true;
        }
      });
      const g = this.game;
      if (g && g.players) {
        g.players.forEach(p => {
          if (p.seat > 0 && !p.isHuman && !p.sittingOut) {
            const rs = hostMirror.toRoomSeat(p.seat, this._hostSeatMap);
            if (rs >= 0) occupied[rs] = true;
          }
        });
      }
      const fixed = hostMirror.rebindEmptyAnchor(this._hostSeatMap, Object.keys(occupied), this.seatCount);
      if (fixed !== this._hostSeatMap) {
        this._hostSeatMap = fixed;
        this._lastWaitFp = null;
        this._lastPlayFp = null;
      }
    }
    this._spectating = this.myRoomSeat < 0 && (this.phase === 'playing' || this.phase === 'result');
  },
  async _pollFriend() {
    const rows = await roomSync.poll(this.room);
    if (!rows.length) return;
    this._lastRows = rows;
    const now = Date.now();
    // 0.8.7+ 排队候位状态：名次、队列长度与当前是否有空位/可顶替机器人位
    const qOrder = roomSync.queueOrder(rows, now);
    const mineQ = qOrder.find(q => q.owner_id === this.myUid);
    this.queueRank = mineQ ? mineQ.rank : 0;
    this.queueTotal = qOrder.length;
    const usedSeats = {};
    rows.forEach(r => {
      if (roomSync.isOnline(r, now) && Number(r.seat) >= 0) usedSeats[Number(r.seat)] = true;
    });
    const botState = roomSync.hostStateOf(rows, this.roomOwnerUid);
    if (botState && botState.kind === 'waiting' && Array.isArray(botState.seats)) {
      botState.seats.forEach(s => { if (s && s.kind === 'bot') usedSeats[Number(s.seat)] = true; });
    } else if (botState && botState.kind === 'playing' && botState.snapshot && Array.isArray(botState.snapshot.players)) {
      botState.snapshot.players.forEach(p => {
        if (p && !p.isHuman && !p.sittingOut) usedSeats[Number(p.seat)] = true;
      });
    }
    let openCount = 0;
    for (let i = 0; i < this.seatCount; i++) if (!usedSeats[i]) openCount++;
    this.openSeatCount = openCount;
    if (this.queueRank === 1 && openCount > 0 && this.myRoomSeat < 0 && !this._queueNotified) {
      this._queueNotified = true;
      this.router.toast('排到队首，有空位可点空位带入入座');
    }
    if (now - this.heartbeatAt >= roomSync.SYNC.HEARTBEAT_MS) {
      this.heartbeatAt = now;
      roomSync.heartbeat(this.room).catch(e => console.error('[table] 心跳失败', e && e.message));
    }

    if (!this.host) {
      // 好友端：房间座位号以自己行的 seat 为准。0.8.5 起玩家在等待室点空位
      // 入座（服务端 rpc CAS），不再由客户端自动分配最小空位；seat=-1 表示站起
      // 观战，不参与镜像（playing 态下由 _pollFriend 的 myRoomSeat<0 分支处理）。
      const me = rows.find(r => this.myUid && r.owner_id === this.myUid);
      if (me) {
        const s = Number(me.seat);
        this.myRoomSeat = (s >= 0 && s < this.seatCount) ? s : -1;
      }
      // 旧版/残留行造成的同座位冲突收敛：确定性让 uid 较大者站起，重新选位。
      // 服务端 rpcTakeSeat 已保证新版本不会撞座，这里只兜历史数据。
      if (me && this.myRoomSeat >= 0 && this.myUid && !this._seatBusy) {
        const clash = rows.find(r => r.owner_id !== this.myUid &&
          Number(r.seat) === this.myRoomSeat && roomSync.isOnline(r, now));
        if (clash && String(this.myUid) > String(clash.owner_id)) {
          this._seatBusy = true;
          roomSync.takeSeat(this.room, -1)
            .then(() => { this.myRoomSeat = -1; this.router.toast('座位冲突，已站起，请重新选空位'); })
            .catch(e => console.error('[table] 撞座收敛失败', e && e.message))
            .then(() => { this._seatBusy = false; });
        }
      }

      // 权威行存在性判定（M3 + 0.8.4 接管）：行消失 / 心跳过期都说明权威端
      // 已不在，state 是最后一张快照、seq 永不再变。不能再直接退房——好友房
      // 还有真人好友时要由服务端迁移权威继续打到整桌倒计时；纯 AI 桌才收尾。
      // 心跳在线 → lastSeqAt 刷新，避免快照收敛后 seq 不变被误判成僵死。
      const hostStatus = roomSync.hostStatus(rows, this.roomOwnerUid, now);
      if (hostStatus !== 'online') {
        this.sawHost = false;
        await this._resolveHostLoss(rows, hostStatus, now);
        return;
      }
      this.sawHost = true;
      this.lastSeqAt = now;

      const state = roomSync.hostStateOf(rows, this.roomOwnerUid);
      if (!state) { this._checkHostStale(now); return; }
      // seq 变化即视为房主活着（心跳在线由上面 lastSeqAt 已兜底），刷新 stale 计时基线。
      if (state.seq !== this.lastSeq) { this.lastSeq = state.seq; this.lastSeqAt = now; }
      this._checkHostStale(now);

      // 旧版权威端（0.8.3）主动离场会广播 reason='host_left'：同样交给迁移决策，
      // 有真人好友就接管、没有再收尾，不直接停在结算面板让画面静止。
      if (state.kind === 'ended' && state.reason === 'host_left') {
        await this._resolveHostLoss(rows, 'host_left', now);
        return;
      }
      // 结算态：房主广播 kind:'ended'。0.8.7 观战者没有个人结算数据，
      // 退回等待室选位（避免把某位玩家的盈亏误显示成自己的），等下一局再入座。
      if (state.kind === 'ended' && this._spectating) {
        this.phase = 'waiting';
        this.remoteMode = false;
        this._spectating = false;
        this.spectatorMirror = false;
        this.summary = null;
        this.remoteDeadline = 0;
        this.nextHandAt = 0;
        if (state.roomEndAt !== undefined) this.roomEndAt = Number(state.roomEndAt) || 0;
        // 从观战牌桌退回等待室：按当前在线真人行重建座位表，避免沿用进入牌桌前的旧布局
        this.waitSeats = roomSync.buildWaitLayout(rows,
          { kind: 'waiting', seats: [], maxSeats: this.seatCount },
          this.seatCount, this.myRoomSeat, now, this.roomOwnerUid);
        this._lastAppliedSeq = state.seq;
        return;
      }
      if (state.kind === 'ended') {
        this.remoteMode = true;
        this.phase = 'result';
        // 好友端结算数据：优先用房主广播的按座位 summaryBySeat（房主端有完整
        // 本桌统计），回退到本地 game 现算的合理兜底（不再只照搬房主 summary，
        // 那是房主自己的数据）。state.roomEndAt 顺带同步。
        if (state.roomEndAt !== undefined) this.roomEndAt = Number(state.roomEndAt) || 0;
        this.remoteDeadline = 0;
        this.nextHandAt = 0;
        this.summary = this._summaryForGuest(state);
        this._lastAppliedSeq = state.seq;
        return;
      }

      if (state.kind === 'waiting') {
        this._spectating = false;
        this.spectatorMirror = false;
        // 之前是镜像 playing/result → 房主退回等待室（重开一局），同步回退。
        if (this.phase !== 'waiting') {
          this.phase = 'waiting';
          this.remoteMode = false;
          this.summary = null;
        }
        // roomEndAt 同步（房主重新计算后广播）。等待室无行动者 → 远端倒计时清零。
        if (state.roomEndAt !== undefined) this.roomEndAt = Number(state.roomEndAt) || 0;
        this.remoteDeadline = 0;
        this.nextHandAt = 0;
        // maxSeats 校正（房主端建/改房间后广播会带上）：好友从分享卡片进来时 URL 不带 max，
        // 默认 6 会让 4 人桌在他那边多画 2 个不存在的空位。校正不丢 myRoomSeat。
        if (state.maxSeats) this.seatCount = Math.min(9, Math.max(2, Number(state.maxSeats) || this.seatCount));
        this.waitSeats = roomSync.buildWaitLayout(rows, state, this.seatCount, this.myRoomSeat, now, this.roomOwnerUid);
        // readySeats 合并进 waitSeats（只标真人，机器人 ready 由渲染层 isBot 处理）。
        const readyMap = roomSync.readySeats(rows, this._nextHandNo(), now);
        this.waitSeats.forEach(s => {
          if (s && !s.isBot) s.ready = !!readyMap[s.seat];
        });
        // 按 me.ready_hand 同步 this.ready（房主已开局/已结算后回退时 ready 重置）。
        this.ready = !!(me && Number(me.ready_hand) === this._nextHandNo());
        if (Array.isArray(state.queue)) {
          const q = state.queue.find(x => x && x.owner_id === this.myUid);
          if (q) this.queueRank = Number(q.rank) || 0;
        }
        this._lastAppliedSeq = state.seq;
        return;
      }

      if (state.kind === 'playing' && state.snapshot) {
        // 0.8.7 观战实况镜像：未入座者（myRoomSeat<0）也进入只读牌桌，公共牌/筹码/
        // 下注/动作高亮/倒计时与在座端同步；引擎 loadSnapshot 用 spectator 恒等映射
        // 保持房间座位号，且清空非摊牌底牌、禁用行动栏，点空位或机器人位即可带入入座。
        const spec = this.myRoomSeat < 0;
        this._spectating = spec;
        this.spectatorMirror = spec;
        if (spec && state.maxSeats) {
          this.seatCount = Math.min(9, Math.max(2, Number(state.maxSeats) || this.seatCount));
        }
        // seq 未变时跳过全量 loadSnapshot/lastAction 清空（仅做 pendingAct 解锁判断），
        // 避免 1.5s 轮询每帧都重建游戏对象、清空动作标签。
        if (state.seq === this._lastAppliedSeq) {
          if (this.pendingAct && this.game &&
              (this.game.actionSeat !== 0 || this.game.handNo !== this._pendingHandNo ||
               Date.now() - (this._pendingAt || 0) > 6000)) {
            this.pendingAct = false;
          }
          return;
        }
        this._lastAppliedSeq = state.seq;
        this.phase = 'playing';
        this.remoteMode = true;
        if (!this.game) this.game = this._buildGame();
        // roomEndAt 同步（房主广播），远端行动截止时间戳（turnDeadline）也同步给 update 做倒计时。
        if (state.roomEndAt !== undefined) this.roomEndAt = Number(state.roomEndAt) || 0;
        this.remoteDeadline = Number(state.turnDeadline) || 0;
        // 单手结算单停留倒计时：房主广播 nextHandAt（绝对时间戳），好友端只读展示
        // 「房主约 N 秒后开下一手」。时钟偏差兜底：剩余量按本机时钟换算并夹在
        // 0..HAND_END_DELAY_MS，房主时钟偏快时不至于显示负数或离谱的大数。
        const remoteNha = Number(state.nextHandAt) || 0;
        this.nextHandAt = remoteNha > 0
          ? Date.now() + Math.max(0, Math.min(HAND_END_DELAY_MS, remoteNha - Date.now()))
          : 0;
        // diff 驱动的动作标签：loadSnapshot 前缓存上一帧基线，loadSnapshot 后比对
        // 出「谁弃牌/全下/加注/跟注/过牌」。换手/换街则整体清空（无上一帧则清空）。
        const prev = this._remotePrev || null;
        const oldActionSeat = prev ? prev.actionSeat : -1;
        // 引擎侧（loadSnapshot）会把 snap.log 回填进 game.log（座位号已按镜像重映射），
        // 好友端在本机用 Date.now() 标记新增日志，使 flashPhase 的脉冲高亮按本机时钟工作
        // （房主时钟与好友端不同步，不重打时间戳新条目不会闪）。loadSnapshot 生成全新
        // 对象数组，直接改 game.log 元素安全、不污染 prevLog。
        const prevLog = (this.game && Array.isArray(this.game.log)) ? this.game.log.slice() : [];
        // 缓存与 loadSnapshot 同构的座位映射 + 赛制状态：0.8.4 接管权威时
        // 旧房主行可能已被删除（快照随之消失），这两份本地缓存才是可靠来源。
        this._mirrorSeatMap = hostMirror.buildSeatMap(state.snapshot, this.myRoomSeat);
        this._mirrorSngState = state.sngState || null;
        this.game.loadSnapshot(state.snapshot, this.myRoomSeat, { legal: state.legal, spectator: spec });
        if (spec) {
          // 快照对真人座位下发底牌（权威端无 per-seat 掩码），观战端一律丢弃，
          // 只有 showdownReveal 明确公开的摊牌牌才随结算亮出。
          const reveal = this.game.showdownReveal || {};
          (this.game.players || []).forEach(p => {
            if (!reveal[p.seat]) p.hole = [];
          });
        }
        this._markNewRemoteLog(prevLog);
        if (!prev || prev.handNo !== this.game.handNo || prev.street !== this.game.street) {
          this.lastAction = {};
        } else {
          this.lastAction = {};
          const labels = tableView.diffActLabels(
            { bets: prev.bets, folded: prev.folded, allIn: prev.allIn, actionSeat: oldActionSeat },
            this.game.players, this.game.currentBet);
          labels.forEach(l => { this.lastAction[l.seat] = l.text; });
        }
        // 缓存本帧基线供下一帧 diff（座位已重映射为本地 0..N）。
        const bets = {}, folded = {}, allIn = {};
        this.game.players.forEach(p => {
          bets[p.seat] = p.bet; folded[p.seat] = p.folded; allIn[p.seat] = p.allIn;
        });
        this._remotePrev = { handNo: this.game.handNo, street: this.game.street, bets, folded, allIn, actionSeat: this.game.actionSeat };
        // 上行闸门解锁：房主已消化（轮到别人/换手）或等待超时（房主拒收时不至于永久锁死）
        if (this.pendingAct &&
            (this.game.actionSeat !== 0 || this.game.handNo !== this._pendingHandNo ||
             Date.now() - (this._pendingAt || 0) > 6000)) {
          this.pendingAct = false;
        }
      }
      return;
    }

    // 权威端：按自身行同步房间座位 / 映射（0.8.6 房主可站起换座）
    this._syncHostSeat(rows, now);
    // 把云端在线真人行同步到引擎 isHuman/name
    // （snapshot 只给真人下发底牌；AI 调度不碰真人座位）
    // 0.8.4 接管端本地座位 ≠ 房间座位，行上的 seat 要经 _roomSeatToLocal 转换。
    const selfSeated = this.myRoomSeat >= 0;
    const humanSeats = selfSeated ? { 0: true } : {};
    const names = selfSeated ? { 0: this._myName() } : {};
    const seatRows = {};      // 本地座位 → 在线真人行（带入筹码 stack / 名字来源）
    rows.forEach(row => {
      const s = Number(row.seat);
      if (s >= 0 && s < this.seatCount && roomSync.isOnline(row, now)) {
        const local = this._roomSeatToLocal(s);
        if (local <= 0) return;      // 0 = 我自己（本地座位），负 = 未知/空位
        humanSeats[local] = true;
        names[local] = row.name || ('好友' + s);
        seatRows[local] = row;
      }
    });
    // 0.8.7+ 二次加买：追踪行 stack 变化。等待室即时生效；对局中记入
    // _pendingStack，由 _startHand 在下一手发牌前应用，避免改写当前手牌/底池。
    const knownStack = this._knownRowStack || (this._knownRowStack = {});
    const pendingStack = this._pendingStack || (this._pendingStack = {});
    rows.forEach(row => {
      const uid = row.owner_id;
      const st = Number(row.stack);
      if (!uid || !(st > 0)) return;
      if (knownStack[uid] !== undefined && knownStack[uid] !== st && this.phase === 'playing') {
        const s = Number(row.seat);
        const local = s >= 0 ? this._roomSeatToLocal(s) : 0;
        if (local >= 0) pendingStack[local] = st;
      }
      knownStack[uid] = st;
    });
    if (!this.game) {
      this.game = this._buildGame({ humanSeats, names });
    } else {
      const active = this._activeSeats(humanSeats);
      const midGame = this.phase === 'playing';
      const takeover = this._botTakeoverQueue || (this._botTakeoverQueue = {});
      this.game.players.forEach(p => {
        const human = !!humanSeats[p.seat];
        // 0.8.7 对局中顶替机器人位：本手仍由机器人打完并结算，下一手才切为真人；
        // 立刻改 isHuman 会让 AI 调度停摆、本手底牌/盲位/注码归属错位。
        if (human && midGame && !p.isHuman && (p.sittingOut ? !!takeover[p.seat] : true)) {
          takeover[p.seat] = { row: seatRows[p.seat], name: names[p.seat] };
          return;
        }
        if (p.isHuman !== human) {
          p.isHuman = human;
          if (human) p.style = { aggro: 0.4, tight: 0.4 };
        }
        if (human && names[p.seat]) p.name = names[p.seat];
        // 我自己的在座态按权威端房间座位同步（0.8.6 站起 / 回桌入座）
        if (p.seat === 0) {
          const myRow = rows.find(r => this.myUid && r.owner_id === this.myUid);
          if (!selfSeated) {
            if (!p.sittingOut) p.sittingOut = true;
            p.pendingJoin = false;
          } else if (p.sittingOut) {
            const b = myRow && Number(myRow.stack) > 0 ? Number(myRow.stack) : this.buyIn;
            p.stack = b;
            p.buyIn = b;
            // 对局中回桌：保持 sittingOut + pendingJoin，由 startHand 按盲位规则决定
            // 哪一手转正（与 0.8.5 其他真人中途入座同口径，不能直接插进当前手牌）；
            // 等待室回桌：直接视为在座。
            if (!midGame && b > 0) {
              p.sittingOut = false;
              p.pendingJoin = false;
            } else if (midGame && !this._midgameMove && !p.pendingJoin) {
              p.pendingJoin = true;
            }
          } else if (!midGame && myRow && Number(myRow.stack) > 0) {
            // 等待室二次加买即时体现到引擎筹码（下一手 startFriendGame 也会带入）
            p.stack = Number(myRow.stack);
            p.buyIn = Number(myRow.stack);
          }
          return;
        }
        // 空位同步：真人走了 / 房主撤掉机器人 → 重新置 sittingOut（下一手起不发牌）
        const want = !active[p.seat];
        if (want) {
          // 离开座位/离线/撤机器人：中途站起由引擎 advance 按弃牌处理；未入座的取消排队
          if (!p.sittingOut) p.sittingOut = true;
          if (p.pendingJoin) p.pendingJoin = false;
          return;
        }
        if (!p.sittingOut) {
          // 等待室二次加买：已在座的其他真人即时更新筹码
          const row0 = seatRows[p.seat];
          if (!midGame && row0 && Number(row0.stack) > 0) {
            p.stack = Number(row0.stack);
            p.buyIn = Number(row0.stack);
          }
          return;               // 一直就在座，无需处理
        }
        if (!human) { p.sittingOut = false; return; }   // 机器人位（房主添加的）：沿用原逻辑
        // 0.8.5 中途入座的真人：不能突然插入正在进行的这一手（引擎无其底牌/下注），
        // 保留 sittingOut 并标 pendingJoin，由引擎 startHand 按「跳庄 / 小盲位等待 /
        // 大盲补盲」规则决定哪一手转正；带入筹码取行内 stack（抢座时写入）。
        const row = seatRows[p.seat];
        const b = row && Number(row.stack) > 0 ? Number(row.stack) : this.buyIn;
        p.stack = b;
        p.buyIn = b;
        if (midGame) {
          if (!p.pendingJoin) p.pendingJoin = true;
        } else {
          // 等待室阶段：直接视为在座（开局 startFriendGame 会按最新行重建 game）
          p.pendingJoin = false;
          p.sittingOut = false;
        }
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

    // 广播状态：按 phase 分派 playing/result/waiting 三态。
    // 用脏检查指纹（_lastPlayFp / _lastEndedFp / _lastWaitFp）避免 1.5s 轮询
    // 每帧空转写库——状态实质未变时跳过 publishState，省云端配额与 RTT。
    if (this.phase === 'playing' && this.game) {
      // 接管端广播前把本地压缩座位反映射回房间座位（其他好友按自己的
      // myRoomSeat 重映射），legal/sngState 同理；本地脏检查仍用本地口径。
      const snapshot = this._hostSnapshot(this.game.snapshot({ showAll: !!this.game.result }));
      const legal = this.game.actionSeat >= 0 ? this.game.legalActions(this.game.actionSeat) : null;
      const legalFp = legal ? [legal.seat, legal.toCall, legal.canRaise, legal.canAllIn, legal.minRaiseTo, legal.maxRaiseTo].join(':') : '';
      // turnDeadline：好友端用它做倒计时。0=无（结算态 / 行动者为 bot 时无意义）。
      // 轮到本人（actionSeat===0）按本机 turnStart + TICK_MAX；轮到远端好友按
      // roomSync.ACTION_TIMEOUT_SEC；bot 不传（好友端无 bot 倒计时）。
      let turnDeadline = 0;
      if (!this.game.result && this.game.actionSeat >= 0) {
        if (this.game.actionSeat === 0) {
          turnDeadline = (this.turnStart || Date.now()) + TICK_MAX * 1000;
        } else {
          const ap = this.game.seatOf(this.game.actionSeat);
          if (ap && ap.isHuman) {
            turnDeadline = (this.turnStart || Date.now()) + roomSync.SYNC.ACTION_TIMEOUT_SEC * 1000;
          }
        }
      }
      const fp = [
        snapshot.handNo, snapshot.street, snapshot.currentBet, snapshot.pot,
        snapshot.actionSeat, snapshot.sb, snapshot.bb,
        (snapshot.boardCodes || []).join(','),
        (snapshot.players || []).map(p => p.seat + ':' + p.stack + ':' + p.bet + ':' +
          (p.folded ? 1 : 0) + (p.allIn ? 1 : 0) + (p.sittingOut ? 1 : 0) +
          (p.pendingJoin ? 1 : 0) + (p.isHuman ? 1 : 0) + ':' + p.name + ':' + (p.buyIn || 0) +
          ':' + (p.hole ? p.hole.join('.') : '')).join('|'),
        snapshot.result ? 'r' + JSON.stringify(snapshot.result.winners) : '',
        snapshot.reveal ? JSON.stringify(snapshot.reveal) : '',
        legalFp,
        // turnStart / turnDeadline 入指纹：新回合 turnStart 刷新后必重发广播，
        // 否则好友端拿不到新的倒计时；result 时 turnDeadline=0 也会触发一次。
        this.turnStart || 0, turnDeadline,
        // roomEndAt 入指纹：限时到点变化时也要广播给好友端同步。
        this.roomEndAt || 0,
        // nextHandAt 入指纹：单手结算单弹出/被跳过时重发一次，好友端才能拿到倒计时。
        this.nextHandAt || 0
      ].join('#');
      if (this._lastPlayFp !== fp) {
        this._lastPlayFp = fp;
        roomSync.publishState(this.room, {
          kind: 'playing', snapshot, legal: this._hostLegal(legal), seq: this._nextSeq(),
          maxSeats: this.seatCount, turnDeadline, roomEndAt: this.roomEndAt || 0,
          nextHandAt: this.nextHandAt || 0, sngState: this._hostSngState()
        }).catch(e => console.error('[table] 广播失败', e && e.message));
      }
    } else if (this.phase === 'result') {
      // 结算态广播：好友端据此切到结算面板。summary 变化（_onMatchEnd 刚生成）才发。
      const summary = this.summary || this._buildSummary();
      // 按房间座位号的结算单（好友端优先用自己那份，不再误用权威端 summary）
      const summaryBySeat = this._hostSummaryBySeat(this._buildSummaryBySeat());
      const efp = JSON.stringify({ summary, summaryBySeat });
      if (this._lastEndedFp !== efp) {
        this._lastEndedFp = efp;
        roomSync.publishState(this.room, {
          kind: 'ended', summary, summaryBySeat,
          seq: this._nextSeq(), maxSeats: this.seatCount,
          roomEndAt: this.roomEndAt || 0
        }).catch(e => console.error('[table] 广播失败', e && e.message));
      }
    } else {
      // 等待室：机器人座位来自本地 _waitState（与 _buildWaitSeats 同源），真人身位
      // 由 buildWaitLayout 合并；readySeats 合并到 waitSeats 供渲染层标「已准备」。
      // 接管端把机器人本地座位反映射成房间座位后再广播/合并。
      // _waitState 已输出房间座位号（0.8.6），不再二次反映射。
      const wst = this._waitState();
      // 指纹纳入各行 stack / 排队队列 / roomEndAt：二次加买、排队变化都触发好友端同步。
      const rowFp = (this._lastRows || []).filter(r => r && Number(r.seat) >= 0)
        .map(r => r.owner_id + ':' + r.seat + ':' + (r.stack || 0)).sort().join(',');
      const wfp = wst.seats.map(s => s.seat + ':' + s.name).join('|') + '#' + wst.maxSeats
        + '#' + wst.bots + '#' + (this.roomEndAt || 0) + '#' + rowFp
        + '#' + JSON.stringify(wst.queue || []);
      if (this._lastWaitFp !== wfp) {
        this._lastWaitFp = wfp;
        roomSync.publishState(this.room, Object.assign({ roomEndAt: this.roomEndAt || 0 }, wst))
          .catch(e => console.error('[table] 广播失败', e && e.message));
      }
      this.waitSeats = roomSync.buildWaitLayout(rows, wst, this.seatCount, this.myRoomSeat, now, this.roomOwnerUid);
      // readySeats 只标真人（机器人 ready 显示由渲染层 isBot 处理，不污染 readySeats 语义）。
      const readyMap = roomSync.readySeats(rows, this._nextHandNo(), now);
      this.waitSeats.forEach(s => {
        if (s && !s.isBot) s.ready = !!readyMap[s.seat];
      });
    }

    // 0.8.7：本手已结算时应用对局中机器人位顶替（下一手 startHand 前还会兜一次）
    this._applyBotTakeover(rows);

    // 房主端离线行降级后补调度：phase==='playing' 且未结算时，若轮到的座位因离线
    // 刚被同步成 AI（isHuman=false）但 aiTimer 为空，看门狗补一手。result 状态不调度。
    // 必须带 !this.aiTimer：_scheduleIfNeeded 会先清旧 aiTimer 再重建，若每条 1.5s
    // 轮询都调，正在等待出手的 bot 延迟会被反复重置（极端时永远等不到出手）。
    if (this.phase === 'playing' && this.game && !this.game.result && !this.aiTimer) {
      this._scheduleIfNeeded();
    }
  },
  /**
   * 0.8.7 对局中顶替机器人位：本手机器人打完并结算后，把真人切到该座位。
   * 真人带入以行内 stack 为准，与机器人本手盈亏隔离；结算态保持
   * sittingOut + pendingJoin，由下一手 startHand 按「跳庄 / 小盲位等待 /
   * 大盲补盲」规则转正（复用 0.8.5 中途入座裁决）。
   * 本方法在 _pollFriend 末尾与本桌 _startHand 发牌前各调一次，保证不漏切。
   */
  _applyBotTakeover(rows) {
    const q = this._botTakeoverQueue;
    if (!q || !Object.keys(q).length || !this.game || !this.game.players) return;
    const list = rows || this._lastRows || [];
    const now = Date.now();
    const waiting = this.phase === 'waiting';
    const settled = !!(this.game && this.game.result);
    if (!waiting && !settled) return;
    Object.keys(q).forEach(k => {
      const local = Number(k);
      const entry = q[k];
      const p = this.game.seatOf(local);
      if (!entry || !entry.row || !p) { delete q[k]; return; }
      const rs = this._hostSeatMap ? hostMirror.toRoomSeat(local, this._hostSeatMap) : local;
      const cur = list.find(r => r.owner_id === entry.row.owner_id &&
        Number(r.seat) === rs && roomSync.isOnline(r, now));
      if (!cur) { delete q[k]; return; }
      const b = Number(cur.stack) > 0 ? Number(cur.stack) : (Number(entry.row.stack) || this.buyIn);
      p.isHuman = true;
      p.style = { aggro: 0.4, tight: 0.4 };
      p.name = cur.name || entry.name || ('好友' + rs);
      p.stack = b;
      p.buyIn = b;
      if (waiting) {
        p.sittingOut = false;
        p.pendingJoin = false;
      } else {
        p.sittingOut = true;
        p.pendingJoin = true;
      }
      this._lastPlayFp = null;
      this._lastWaitFp = null;
      delete q[k];
    });
  },
  /**
   * 房间座位号 → 权威端本地引擎座位号。
   * 权威端（原生房主或 0.8.4 接管端）本地永远是「我=0、其余按房间座位升序」，
   * 0.8.6 起原生房主也允许换座，故两者都必须走 _hostSeatMap 的 roomToLocal，
   * 否则动作会被打到错误的座位上。
   * 不可按「真人行数量」另算一套，否则有机器人占座时与 loadSnapshot 分叉。
   */
  _roomSeatToLocal(roomSeat) {
    const s = Number(roomSeat);
    if (s < 0 || s >= this.seatCount) return -1;
    return this._hostSeatMap ? hostMirror.toLocalSeat(s, this._hostSeatMap) : s;
  },
  /**
   * 按房间座位号构造结算单（房主端广播用）。
   * 房主广播 summary 是房主自己的数据，好友端拿到不能直接用——会显示成房主
   * 的 VPIP/盈亏。这里按 game.players 的 p.seat（房间座位号）逐座一份，好友
   * 端按 myRoomSeat 取自己那份。net/stack 等口径与 _buildSummary 一致；
   * SNG 名次取 this.sngPlaces[p.seat]（房主端赛制状态权威）。
   */
  _buildSummaryBySeat() {
    const g = this.game;
    if (!g) return null;
    const out = {};
    g.players.forEach(p => {
      if (p.seat === undefined || p.seat === null) return;
      const sum = this.stats ? opponentStats.summarize(this.stats, p.seat) : null;
      const spent = (p.seat === 0) ? (this.buyTotal || this.buyIn)
        : (Number(p.buyIn) > 0 ? Number(p.buyIn) : this.buyIn);
      out[p.seat] = {
        seat: p.seat,
        name: p.name,
        hands: g.handNo || 0,
        spent,
        stack: p.stack,
        net: p.stack - spent,
        vpip: sum ? sum.vpipPct : '—',
        agg: sum ? sum.aggText : '—',
        style: sum ? sum.styleLabel : '—',
        placement: this.sngMode ? (this.sngPlaces[p.seat] || 0) : 0
      };
    });
    return out;
  },
  /**
   * 好友端结算数据：优先用房主广播的 summaryBySeat（按房间座位号 key）里
   * 自己 myRoomSeat 的那一份；缺失时回退到本地 game 现算的兜底（不再
   * 优先用房主 summary，那是房主的数据）。sngMode 时若房主那份带 placement，
   * 顺带回写 this.sngPlacement 让结算面板标题显示我的名次。
   */
  _summaryForGuest(state) {
    const bySeat = state && state.summaryBySeat;
    if (bySeat && bySeat[this.myRoomSeat]) {
      const mine = bySeat[this.myRoomSeat];
      if (this.sngMode && Number(mine.placement) > 0) {
        this.sngPlacement = mine.placement;
      }
      return mine;
    }
    // 兜底：本地 game 现算（好友端无本桌统计 → vpip/agg/style 显示 —）
    const g = this.game;
    const me = g ? g.seatOf(0) : null;
    const spent = this.buyTotal || this.buyIn;
    const stack = me ? me.stack : 0;
    return {
      hands: g ? (g.handNo || 0) : 0,
      spent,
      stack,
      net: stack - spent,
      vpip: '—',
      agg: '—',
      style: '—',
      placement: this.sngPlacement || 0
    };
  },
  /**
   * 好友端 loadSnapshot 后，按 prevLog 标记新增日志条目的时间戳为本机 Date.now()。
   *
   * flashPhase(at, now) 用本机时钟算动作脉冲相位；房主端日志的 t 是房主时钟，
   * 与好友端有漂移——落后太多会一直不闪、超前太多会闪不停。loadSnapshot 回填
   * 的 log 是全新对象数组（座位号已按镜像重映射），故直接改 this.game.log 元素
   * 不会污染 prevLog。匹配规则：从 prevLog 最后一条 `{text, t}` 在新 log 里
   * 从后往前找第一个 text 相同的条目，匹配点之后即真正「新增」的条目；找不到
   * 匹配时只把最后一条标为 now（避免一屏全闪），保守不误闪。
   */
  _markNewRemoteLog(prevLog) {
    const log = (this.game && Array.isArray(this.game.log)) ? this.game.log : [];
    if (!log.length) return;
    const now = Date.now();
    if (!prevLog || !prevLog.length) {
      // 无基线：只标最后一条，避免一屏全闪
      log[log.length - 1].t = now;
      return;
    }
    // 找 prevLog 最后一条的 text 在新 log 里的匹配位置（按 text 字段比较）
    const lastText = prevLog[prevLog.length - 1];
    const lastStr = lastText && lastText.text;
    let matchIdx = -1;
    if (lastStr !== undefined) {
      for (let i = log.length - 1; i >= 0; i--) {
        if (String(log[i].text) === String(lastStr)) { matchIdx = i; break; }
      }
    }
    const start = matchIdx >= 0 ? matchIdx + 1 : Math.max(0, log.length - 1);
    for (let i = start; i < log.length; i++) {
      log[i].t = now;
    }
  },
  async addBot() {
    if (!this.host || this.bots >= this.seatCount - 1) return;
    this.bots++;
    this._buildWaitSeats();
    // 广播走 _waitState（含 seats 列表 + maxSeats），与 _pollFriend 的 waiting 分支同口径；
    // 作废 _lastWaitFp 保证本次广播必发（即便 seq 相同，机器人增减也要让好友端看到）。
    this._lastWaitFp = null;
    const st = this._waitState();
    await roomSync.publishState(this.room, st)
      .catch(e => console.error('[table] 更新机器人失败', e && e.message));
  },
  async removeBot() {
    if (!this.host || this.bots <= 0) return;
    this.bots--;
    this._buildWaitSeats();
    this._lastWaitFp = null;
    const st = this._waitState();
    await roomSync.publishState(this.room, st)
      .catch(e => console.error('[table] 更新机器人失败', e && e.message));
  },
  async leaveRoom() {
    // 主动离房标记：leaveRoom → _exitToHome 会再次进 beforeBack()，若不加这个
    // 闸门，「离开房间」确认框会无限重弹、永远退不出去（离房链是 back 里套 back）。
    this.leaving = true;
    this._clearTimers();
    // 0.8.4：不再广播 ended(host_left)。权威端离场后由好友端在下一轮 poll 触发
    // poker_handover_host：有在线真人好友就迁移权威继续打到整桌倒计时，纯 AI 桌
    // 才结束整桌。提前广播「已结束」会让好友端直接退房，与迁移语义冲突。
    try { await roomSync.leave(this.room); } catch (e) { console.error('[table] 离房失败', e && e.message); }
    this._exitToHome();
  },
  /** 返回拦截：好友房需清理云端座位，进行中的牌局需确认 */
  beforeBack() {
    if (this.leaving) return true;                   // 已在离房流程里，别再弹确认
    if (this.mode !== 'friend' || this.destroyed) return true;
    if (!this.game) { this.leaveRoom(); return false; }
    this.router.confirm('离开房间', '离开后本次牌局进度将不会保留，确定离开吗？', '离开')
      .then(ok => { if (ok) this.leaveRoom(); });
    return false;
  }
  });
}

module.exports = { install };
