'use strict';

/**
 * 好友房云端同步、等待室与房间生命周期（TableScene.prototype 注入）
 * 纯方法迁移自 table.js，行为逐字保持一致；由 table.js 末尾 install() 挂载。
 */
const { auth } = require('../../logic/utils/auth');
const roomSync = require('../../logic/utils/room-sync');
const tableView = require('../../logic/utils/table-view');
const opponentStats = require('../../logic/utils/opponent-stats');
const { BOT_NAMES, SNG_BLIND_SEC, HAND_END_DELAY_MS, TICK_MAX } = require('./table-constants');

function install(TableScene) {
  Object.assign(TableScene.prototype, {
  _buildWaitSeats() {
    // 房主端本地等待室布局：我固定 0 号位、机器人按 this.bots 占 1..bots、其余空位。
    // 补 seat/isBot/occupied 字段以便渲染层与 _waitState() 同源（guest 端见 room-sync.buildWaitLayout）。
    const out = [{ seat: 0, name: this._myName(), isMe: true, isBot: false, occupied: true, ready: true, empty: false }];
    for (let i = 1; i < this.seatCount; i++) {
      const filled = i <= this.bots;
      out.push({
        seat: i,
        name: filled ? BOT_NAMES[(i - 1) % BOT_NAMES.length] : '',
        isMe: false, isBot: filled, occupied: filled, ready: filled, empty: !filled
      });
    }
    this.waitSeats = out;
  },
  /**
   * 房主广播等待室状态（仅含机器人座位；真人身位来自各自行，buildWaitLayout 合并）。
   * 总是由本地机器人模型生成（this.bots / BOT_NAMES），与 _buildWaitSeats 同源——
   * 不依赖 waitSeats 里残留的 isBot/occupied 字段（guest 端被 buildWaitLayout 覆盖后
   * 字段形态可能不一致），保证两端口径稳定。
   */
  _waitState() {
    const seats = [];
    for (let i = 1; i <= this.bots && i < this.seatCount; i++) {
      seats.push({ seat: i, kind: 'bot', name: BOT_NAMES[(i - 1) % BOT_NAMES.length] });
    }
    return { kind: 'waiting', seats, maxSeats: this.seatCount, bots: this.bots, seq: this._nextSeq() };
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
      this.roomOwnerUid = room.owner_id || '';
      this.seatCount = room.max_players || this.seatCount;
      // 空房默认：进好友房不预填机器人，等房主在等待室自己加（或真人入座）
      this.bots = 0;
      // 赛制以**房间行**为准：好友端即使没带 sng/blindSec 入参（分享链接、旧入口、
      // 「我的房间」列表），也能按房主建房时选的赛制跟随，不至于一个房两种规则。
      if (room.game_mode === 'sng' && !this.sngMode) {
        this.sngMode = true;
        this.blindSec = Math.max(30, Number(room.blind_up_sec) || SNG_BLIND_SEC);
        this.buyIn = 2000;
        this.sb = 15;
        this.bb = 30;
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
  },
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
      // 房主广播的等待室状态：选座要避开房主加机器人已占的座位，否则会撞座
      const state0 = roomSync.hostStateOf(rows, this.roomOwnerUid);
      if (me && Number(me.seat) >= 0) {
        this.myRoomSeat = Number(me.seat);
      } else if (me && Number(me.seat) < 0) {
        // 好友入座时 seat=-1；RLS 只能改自己行，因此由好友端自选最小空位
        const used = this._usedRoomSeats(rows, state0);
        let chosen = -1;
        for (let s = 1; s < this.seatCount; s++) {
          if (!used[s]) { chosen = s; break; }
        }
        if (chosen >= 0) {
          this.myRoomSeat = chosen;
          roomSync.moveSeat(this.room, chosen, this.buyIn)
            .catch(e => console.error('[table] 选座失败', e && e.message));
        }
      } else if (me && Number(me.seat) >= 0 && this.myUid) {
        // 选座竞态收敛：两个好友同分到一个座位时，按 uid 字符串比较让「较大」者
        // 重新选最小空位（确定性，避免双方同时换座再撞）。uid 为空时跳过（不收敛）。
        const mySeat = Number(me.seat);
        const clash = rows.find(r => r.owner_id !== this.myUid && Number(r.seat) === mySeat &&
          roomSync.isOnline(r, now));
        if (clash && String(this.myUid) > String(clash.owner_id)) {
          const used = this._usedRoomSeats(rows, state0);
          let chosen = -1;
          for (let s = 1; s < this.seatCount; s++) {
            if (!used[s]) { chosen = s; break; }
          }
          if (chosen >= 0 && chosen !== mySeat) {
            this.myRoomSeat = chosen;
            roomSync.moveSeat(this.room, chosen, this.buyIn)
              .catch(e => console.error('[table] 选座失败', e && e.message));
          }
        }
      }

      // 房主行存在性判定（M3 + 僵死检测）：host 行消失 → 房主已离开/解散，退房；
      // 行在但心跳超时 → 走 _checkHostStale 的 30s 宽限；心跳在线 → lastSeqAt 刷新，
      // 避免快照收敛后 seq 不变被误判成僵死。
      const host = roomSync.hostRow(rows, this.roomOwnerUid);
      if (!host) {
        if (this.sawHost) {
          this.sawHost = false;
          this.router.toast('房主已离开，房间解散');
          this.leaveRoom();
        }
        return;
      }
      this.sawHost = true;
      if (roomSync.isOnline(host, now)) this.lastSeqAt = now;

      const state = roomSync.hostStateOf(rows, this.roomOwnerUid);
      if (!state) { this._checkHostStale(now); return; }
      // seq 变化即视为房主活着（心跳在线由上面 lastSeqAt 已兜底），刷新 stale 计时基线。
      if (state.seq !== this.lastSeq) { this.lastSeq = state.seq; this.lastSeqAt = now; }
      this._checkHostStale(now);

      // 结算态：房主广播 kind:'ended'，好友端切到结算面板（不调 leaveRoom，保留当前 game 显示）。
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
        this._lastAppliedSeq = state.seq;
        return;
      }

      if (state.kind === 'playing' && state.snapshot) {
        // 还没分到座位号时不能镜像：没有任何座位能映射到本地 0 号位，整桌会错位
        if (this.myRoomSeat < 0) return;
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
        this.game.loadSnapshot(state.snapshot, this.myRoomSeat, { legal: state.legal });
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
      const active = this._activeSeats(humanSeats);
      this.game.players.forEach(p => {
        const human = !!humanSeats[p.seat];
        if (p.isHuman !== human) {
          p.isHuman = human;
          if (human) p.style = { aggro: 0.4, tight: 0.4 };
        }
        if (human && names[p.seat]) p.name = names[p.seat];
        // 空位同步：真人走了 / 房主撤掉机器人 → 重新置 sittingOut（下一手起不发牌）；
        // 我自己的 sittingOut 由站起/坐下控制，这里不碰。
        if (p.seat !== 0) {
          const want = !active[p.seat];
          if (p.sittingOut !== want) p.sittingOut = want;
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
      const snapshot = this.game.snapshot({ showAll: !!this.game.result });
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
          kind: 'playing', snapshot, legal, seq: this._nextSeq(),
          maxSeats: this.seatCount, turnDeadline, roomEndAt: this.roomEndAt || 0,
          nextHandAt: this.nextHandAt || 0
        }).catch(e => console.error('[table] 广播失败', e && e.message));
      }
    } else if (this.phase === 'result') {
      // 结算态广播：好友端据此切到结算面板。summary 变化（_onMatchEnd 刚生成）才发。
      const summary = this.summary || this._buildSummary();
      // 按房间座位号的结算单（好友端优先用自己那份，不再误用房主 summary）
      const summaryBySeat = this._buildSummaryBySeat();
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
      const wst = this._waitState();
      // roomEndAt 入等待室指纹：限时到点变化（建房时设的时长）也让好友端同步。
      const wfp = wst.seats.map(s => s.seat + ':' + s.name).join('|') + '#' + wst.maxSeats + '#' + wst.bots + '#' + (this.roomEndAt || 0);
      if (this._lastWaitFp !== wfp) {
        this._lastWaitFp = wfp;
        roomSync.publishState(this.room, Object.assign({ roomEndAt: this.roomEndAt || 0 }, wst))
          .catch(e => console.error('[table] 广播失败', e && e.message));
      }
      this.waitSeats = roomSync.buildWaitLayout(rows, wst, this.seatCount, 0, now, this.roomOwnerUid);
      // readySeats 只标真人（机器人 ready 显示由渲染层 isBot 处理，不污染 readySeats 语义）。
      const readyMap = roomSync.readySeats(rows, this._nextHandNo(), now);
      this.waitSeats.forEach(s => {
        if (s && !s.isBot) s.ready = !!readyMap[s.seat];
      });
    }

    // 房主端离线行降级后补调度：phase==='playing' 且未结算时，若轮到的座位因离线
    // 刚被同步成 AI（isHuman=false）但 aiTimer 为空，看门狗补一手。result 状态不调度。
    // 必须带 !this.aiTimer：_scheduleIfNeeded 会先清旧 aiTimer 再重建，若每条 1.5s
    // 轮询都调，正在等待出手的 bot 延迟会被反复重置（极端时永远等不到出手）。
    if (this.phase === 'playing' && this.game && !this.game.result && !this.aiTimer) {
      this._scheduleIfNeeded();
    }
  },
  /**
   * 房间座位号 → 房主本地引擎座位号。
   * 房主即房间 owner（myRoomSeat=0），建局时直接按房间座位号建 0..seatCount-1，
   * 故两者恒等；不可按「真人行数量」压缩，否则有机器人占座时会错位。
   */
  _roomSeatToLocal(roomSeat) {
    const s = Number(roomSeat);
    return s >= 0 && s < this.seatCount ? s : -1;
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
      const spent = (p.seat === 0) ? (this.buyTotal || this.buyIn) : this.buyIn;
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
