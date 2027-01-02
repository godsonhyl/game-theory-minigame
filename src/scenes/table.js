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
const { renderTable } = require('../ui/table-render');
const P = require('../../logic/core/poker-core.js');
const { auth } = require('../../logic/utils/auth');
const { settings } = require('../../logic/utils/settings');
const sfx = require('../../logic/utils/sfx');
const actionSfx = require('../../logic/utils/action-sfx');
const replayStore = require('../../logic/utils/replay-store');
const botProfiles = require('../../logic/utils/bot-profiles');
const aiSchedule = require('../../logic/utils/ai-schedule');
const roomSync = require('../../logic/utils/room-sync');
const opponentStats = require('../../logic/utils/opponent-stats');
const opponentSignal = require('../../logic/utils/opponent-signal');
const progressStore = require('../../logic/utils/progress-store');
const highlights = require('../../logic/utils/highlights');
const highlightStore = require('../../logic/utils/highlight-store');
const { BOT_NAMES, TICK_MAX, SNG_BLIND_SEC, HAND_END_DELAY_MS, sngBlindBb } = require('./table-constants');

class TableScene extends Scene {
  onEnter(params) {
    super.onEnter(params);
    this.mode = params.mode || 'ai';
    this.level = params.level || 'advanced';
    // 好友房也能开 SNG 赛制（建房时选）：AI-SNG 与好友房-SNG 共用涨盲、淘汰名次、
    // 终局结算这套规则，所以统一落到 sngMode，而不是再散一堆 mode 判断。
    // mode 仍是 'friend'（进房/云同步/空位/房主权威都靠它），sngMode 只表示「赛制」。
    this.sngMode = this.mode === 'sng' || (this.mode === 'friend' && !!params.sng);
    // 涨盲间隔（秒）：AI-SNG 固定 3 分钟；好友房建房时可选 1/2/3/5 分钟
    this.blindSec = this.sngMode ? Math.max(30, Number(params.blindSec) || SNG_BLIND_SEC) : 0;
    this.seatCount = this.mode === 'sng' ? 9 : Math.max(2, Math.min(9, params.max || 6));
    this.room = params.room || '';
    this.host = !!params.host;
    // 房间限时（建房时选的 30/60/90 分钟，0 = 不限时）：到点由房主端结束本桌
    this.roomMinutes = Number(params.duration) || 0;
    this.roomEndAt = this.roomMinutes ? Date.now() + this.roomMinutes * 60000 : 0;
    this.quick = !!params.quick;
    this.buyIn = this.sngMode ? 2000 : 1000;
    // 2000 买入的 SNG 起始 10/20 = 100BB（标准深筹码起步）；AI 桌沿用 10/20。
    // 旧的 15/30 只有 ~67BB，一开局就逼着玩家进推牌区，与「概率与博弈」定位相悖。
    // 从盲注级别表 level 0 推导，保证 onEnter / startGame / 存档恢复三处同源。
    this.bb = sngBlindBb(0);
    this.sb = Math.round(this.bb / 2);
    this.fourColor = settings.get().fourColor !== false;
    this.animation = settings.get().animation !== false;
    this.remoteMode = false;
    this.pendingAct = false;
    this.phase = 'waiting';
    this.game = null;
    this.myRoomSeat = 0;
    this.roomOwnerUid = '';
    this.waitSeats = [];
    // 好友房默认空房（只坐我），AI 桌/SNG 默认满员。空位靠 sittingOut 表示，见 _activeSeats。
    this.bots = this.mode === 'friend' ? 0 : this.seatCount - 1;
    this.raiseOpen = false;
    this.raiseTo = 0;
    this.dealAnim = 0;
    this.tickLeft = 0;
    this.turnStart = 0;
    this.lastAction = {};
    this.nextTimer = null;
    // 单手结算单自动开下一手的截止时间戳（渲染层倒计时用）；0 = 未在结算单停留
    this.nextHandAt = 0;
    this.aiTimer = null;
    this.syncTimer = null;
    this.heartbeatAt = 0;
    this.appliedSeqBySeat = {};
    this.sngBlindAt = Date.now();
    this.sngBlindLevel = 0;
    this.sngPlacement = 0;
    this.timers = [];
    this.destroyed = false;
    // SNG 终局链路状态：sngPlaces 按座位记名次、sngNextPlace 从末位倒推、
    // _sngEnding 终局幂等位（防 _sngCheckFinalize → _onMatchEnd → _sngCheckFinalize 递归）。
    // 均在 startGame/restart 时复位（见各自实现），onEnter 处先置初值防首帧误判。
    this.sngPlaces = {};
    this.sngNextPlace = 0;
    this._sngEnding = false;
    // AI 决策种子递增计数（翻后蒙特卡洛可复现）：每次 aiDecide 自增，同手同座位两街不重复。
    this.aiStep = 0;
    // 房主快照广播脏检查指纹：_lastPlayFp 覆盖 playing 状态、_lastWaitFp 覆盖 waiting 状态、
    // _lastEndedFp 覆盖 result 状态。任一变化才 publishState，避免 1.5s 轮询每帧空转写库。
    this._lastPlayFp = null;
    this._lastWaitFp = null;
    this._lastEndedFp = null;
    this._pubSeq = 0;
    // 读人反制统计（仅 ai/sng 累计，好友房隔离）：人类翻前自愿入池计数 + 翻后双桶分布。
    this._humanVpipHands = 0;
    this._humanVpipCount = 0;
    this._humanActedThisHand = false;
    this._postByTexture = { dry: { fold: 0, call: 0, raise: 0 }, wet: { fold: 0, call: 0, raise: 0 } };
    this._postByStreet = { flop: { fold: 0, call: 0, raise: 0 }, turn: { fold: 0, call: 0, raise: 0 }, river: { fold: 0, call: 0, raise: 0 } };
    // 好友端镜像状态：remoteTurn 为房主端计远端好友行动超时用，sawHost 为好友端判房主行消失用。
    this.remoteTurn = null;
    this.sawHost = false;
    // 好友端「已准备」标志与上一帧房主广播 seq（用于跳过未变快照的全量 loadSnapshot）。
    this.ready = false;
    // 0.8.5：牌局中观战态 / 带入筹码选择弹层 / 本次入座带入额
    this._spectating = false;
    // 0.8.7：观战实况镜像标志 / 对局中顶替机器人位的待接管队列 / 最近一次轮询行
    this.spectatorMirror = false;
    this._botTakeoverQueue = {};
    this._lastRows = [];
    this.seatModal = null;
    // 0.8.7+：二次加买弹层 / 满座排队 / 对局中途换座与待生效带入
    this.buyinModal = null;
    this.queueRank = 0;
    this.queueTotal = 0;
    this.openSeatCount = 0;
    this._queueNotified = false;
    this._midgameMove = null;
    this._pendingStack = {};
    this._knownRowStack = {};
    this._seatBuyIn = 0;
    this._lastAppliedSeq = null;
    // 好友端 diff 驱动的动作标签上一帧基线（loadSnapshot 前缓存，diff 后更新）。
    this._remotePrev = null;
    // SNG 结算单幂等标记（_onMatchEnd 落档后置位，restart 复位，防重复入档）。
    this._sngSaved = false;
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
    // 高光幂等位：本手已在 _onHandEnd 落高光时记录 handNo，_sngCheckFinalize
    // 夺冠分支据此跳过重复的 sng_win 入档（一手只存一条高光）。
    this._highlightHandNo = 0;
    // 快捷聊天气泡：{ seat, text, till }
    this.bubbles = [];
    // 音效触发的边沿状态（详见 _tickSfx 系列）：
    //   _turnSfxOn      当前是否「已在我回合」——只在从别人→我这一下播 turn
    //   _sfxBoardHand/_sfxBoardLen  公共牌揭示音效的上一手/上一牌数基线
    //   _sfxTickKey/_sfxWarned      行动倒计时 5s/3s 提示音的去重（按回合重置）
    //   _clockWarned/_clockWarnedFor 限时局最后 60s 提示音（按 roomEndAt 只响一次）
    //   _chatSfxAt      收到对手气泡的限流时间戳
    this._turnSfxOn = false;
    this._sfxBoardHand = 0;
    this._sfxBoardLen = 0;
    this._sfxTickKey = '';
    this._sfxWarned = {};
    this._clockWarned = false;
    this._clockWarnedFor = 0;
    this._chatSfxAt = 0;
    // 好友端镜像远端行动截止时间戳（房主广播 turnDeadline）；0 = 无倒计时
    this.remoteDeadline = 0;
    // SNG 涨盲封顶标记：bb 到达 sngBlindCap() 后置 true，之后不再涨盲、只 toast 一次。
    this.sngBlindCapped = false;
    // 进度恢复 SNG 期间置 true：startGame 里的淘汰记账只写状态不播报/不终局
    // （名次表真正的存档真值由 _applyRestoreSng 覆盖回来，见 onEnter）。
    this._restoringSng = false;

    if (this.mode === 'friend') {
      this._enterFriend();
    } else {
      this.restore = params.restore || null;      // 断线恢复的进度存档（首页「继续」入口）
      // 进度恢复：在 _buildGame / startGame 之前把存档里的 sb/bb/buyIn/blindSec/
      // buyTotal 等基础参数复原，避免 startGame 用默认值覆盖存档（恢复 SNG 时
      // sngBlindLevel/盲注级才能正确续上）。startGame 会重置 sngPlaces/sngNextPlace
      // 等 SNG 赛制状态，故 sngPlaces/sngNextPlace 的恢复放到 startGame 之后
      // （_applyRestoreSng）——startGame 重置后再覆盖，避免被重置回默认值。
      if (this.restore) this._restoreBaseFields(this.restore);
      this._buildWaitSeats();
      this.game = this._buildGame(this.restore
        ? { stacks: this.restore.players, handNo: this.restore.handNo }
        : null);
      // SNG 恢复期间 startGame 会先按「重置后的空名次表」跑 _sngDetectEliminations，
      // 已淘汰座位会被按座位升序重记一遍名次并弹「被淘汰」toast/播音效——这些名次
      // 紧接着被 _applyRestoreSng 覆盖成存档真值，但 toast/音效是多余的（且名次
      // 可能报错）。置 _restoringSng 让淘汰记账只写状态、不播报、不终局。
      if (this.restore && this.sngMode) this._restoringSng = true;
      if (this.quick || this.restore) this.startGame();
      if (this.restore && this.sngMode) {
        this._applyRestoreSng(this.restore);
        this._restoringSng = false;
        // 存档若已是终局态（存活 <=1，仅损坏/手工存档会出现）补收尾；正常存档存活 >1，此处空转
        this._sngCheckFinalize();
      }
      if (this.restore) this.router.toast('已恢复上次牌局：第 ' + (this.restore.handNo || 1) + ' 手');
    }
  }

  onExit() {
    this.destroyed = true;
    this._clearTimers();
    // 好友房无论房主/好友端，离桌都要清理云端座位行；两分支函数体一致，合并一处。
    if (this.mode === 'friend') {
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

  /**
   * 统一退出回首页：好友房冷启动后栈深可能只剩 1 层（首页直接被 _enterFriend
   * 失败路径覆盖掉），router.back() 此时返回 false、什么也不做。退路是
   * router.reLaunch(HomeScene)，但测试用的 makeRouter 只 stub 了 back、
   * 没有 reLaunch，因此必须用 `!ok && typeof reLaunch === 'function'`
   * 守卫——否则在 mock 环境会报 undefined 不是函数。
   */
  _exitToHome() {
    const ok = this.router && typeof this.router.back === 'function' ? this.router.back() : false;
    if (!ok && this.router && typeof this.router.reLaunch === 'function') {
      const { HomeScene } = require('./home');
      this.router.reLaunch(HomeScene);
    }
  }

  /**
   * 进度恢复的基础字段（startGame 之前复原）：sb/bb/buyIn/买入额/涨盲间隔。
   * SNG 赛制状态（sngPlaces/sngNextPlace/sngBlindLevel/sngBlindAt）由
   * _applyRestoreSng 在 startGame 之后复原——startGame 会重置它们。
   */
  _restoreBaseFields(restore) {
    if (!restore) return;
    this.buyIn = Number(restore.buyIn) || this.buyIn;
    if (this.sngMode) {
      // SNG 盲注级一律从级别表按 sngBlindLevel 推导：旧存档的 15/30 起点已废弃，
      // 直接照搬会让恢复后的牌桌与级别表分叉（下一级按倍数应跳 40 而非 30）。
      this.bb = sngBlindBb(Number(restore.sngBlindLevel) || 0);
      this.sb = Math.round(this.bb / 2);
    } else {
      this.sb = Number(restore.sb) || this.sb;
      this.bb = Number(restore.bb) || this.bb;
    }
    this.buyTotal = Number(restore.buyTotal) || this.buyIn;
    if (restore.blindSec != null) {
      // SNG 涨盲间隔按存档恢复（非 SNG 始终为 0）；下限 30 秒，与 onEnter 口径一致。
      this.blindSec = this.sngMode ? Math.max(30, Number(restore.blindSec) || SNG_BLIND_SEC) : 0;
    }
    if (typeof restore.winStreak === 'number' && restore.winStreak > 0) this.winStreak = restore.winStreak;
  }

  /** 房主广播 seq：自增且不回退（取 Date.now 与 _pubSeq+1 的较大者），保证好友端按 seq 排序稳定。 */
  _nextSeq() {
    this._pubSeq = Math.max(Date.now(), (this._pubSeq || 0) + 1);
    return this._pubSeq;
  }

  /**
   * 在座人数去重统计（房主开局闸门用）。
   * 旧实现 `Object.keys(humanSeats).length + this.bots` 会在「真人座位与
   * 机器人座位重叠」（机器人 1 + 真人入座 1）时把同一座位算两遍，2 人
   * 实际只有 2 在座却得出 3。用 Set 收敛到唯一座位号，再取 size。
   */
  _occupiedCount(humanSeats, bots, seatCount) {
    const set = new Set();
    const hs = humanSeats || {};
    Object.keys(hs).forEach(k => {
      const s = Number(k);
      if (hs[k] && s >= 0 && s < seatCount) set.add(s);
    });
    // 机器人占 1..min(bots, seatCount-1)（房主永远 0 号位）
    const bMax = Math.min(Number(bots) || 0, seatCount - 1);
    for (let i = 1; i <= bMax; i++) set.add(i);
    return set.size;
  }

  /** 下一手手数（房主端 / 好友端 ready_hand 口径共用）：startHand 前的预估值。 */
  _nextHandNo() {
    return (this.game && this.game.handNo ? this.game.handNo + 1 : 1);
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
      const initStack = base && base.stack != null ? base.stack : this.buyIn;
      players.push({
        id: isHuman ? (i === 0 ? 'me' : 'human' + i) : 'bot' + i,
        name: names[i] || (base && base.name) || (i === 0 ? this._myName() : BOT_NAMES[(i - 1) % BOT_NAMES.length]),
        seat: i,
        stack: initStack,
        buyIn: initStack,       // 0.8.5：带入筹码（各人可不同，结算 spent 口径）
        isHuman,
        style: i > 0 ? botProfiles.styleFor(i - 1, this.level) : { aggro: 0.4, tight: 0.4 }
      });
    }
    const g = P.createGame({
      players, sb: this.sb, bb: this.bb, dealerSeat: 0,
      seed: 'mg-' + Date.now() + '-' + Math.floor(Math.random() * 1e9)
    });
    // 好友房空座：座位照样建出来（本地座位号必须等于房间座位号，loadSnapshot 靠它对齐），
    // 但不在座的人一律 sittingOut —— 引擎跳过其盲注/行动，渲染层画「空位」。
    if (this.mode === 'friend') {
      const active = o.activeSeats || this._activeSeats(humanSeats);
      g.players.forEach(p => {
        // 续局（断线恢复）时，上一局有过筹码的座位照旧在座，不因默认 bots=0 变空位
        const base = prevOf(p.seat);
        const revived = !!(base && base.stack != null && base.stack > 0);
        if (!active[p.seat] && !revived) p.sittingOut = true;
      });
    }
    // 恢复时续上手数（只影响显示与复盘编号，引擎内部按 startHand 自增）
    if (o.handNo != null) g.handNo = o.handNo;
    // 换桌/重开时重置本桌读数（座位维度统计）
    this.stats = opponentStats.createBook(g.players.map(p => p.seat));
    return g;
  }

  /**
   * 好友房「在座」座位表：我（仅在座时）+ 真人座位 + 房主加进来的机器人（本地 1..bots）。
   * 空房默认 bots=0，所以只有真正入座的人参与发牌。0.8.6 房主站起时本地 0 号位也置空。
   */
  _activeSeats(humanSeats) {
    const out = {};
    if (this.mode !== 'friend' || this.myRoomSeat >= 0) out[0] = true;
    const hs = humanSeats || {};
    Object.keys(hs).forEach(k => { if (hs[k] && Number(k) < this.seatCount) out[Number(k)] = true; });
    for (let i = 1; i <= this.bots && i < this.seatCount; i++) out[i] = true;
    return out;
  }

  /** 按钮：开始游戏（AI / SNG / 好友房房主）；opts 可传入开局时确认的真人座位表 */
  startGame(opts) {
    // 好友房等待室阶段 _pollFriend 可能已预建一份「仅房主在座」的 game；好友入座 /
    // 加机器人后若沿用旧对象，新座位仍是 sittingOut → startHand 报 not enough
    // players（SNG 下还会误走终局分支）。带 opts 开局时一律按最新座位表重建。
    if (opts || !this.game) this.game = this._buildGame(opts);
    // SNG 赛制状态每局重置：sngNextPlace 从人数末位起倒推（首个淘汰 = 末位名次），
    // sngPlaces 清空（不重置则 _sngDetectEliminations 判 undefined 永远不触发新一局淘汰）。
    if (this.sngMode) {
      this.sngPlaces = {};
      this.sngNextPlace = this.game.players.length;
      this.sngPlacement = 0;
      this._sngEnding = false;
      this._sngSaved = false;
      this.sngBlindCapped = false;
      this._highlightHandNo = 0;
    }
    this.phase = 'playing';
    this.remoteMode = false;
    this.sngBlindAt = Date.now();
    // 首帧必发广播：作废 playing 指纹（restart/startFriendGame 同口径）。
    this._lastPlayFp = null;
    this._lastEndedFp = null;
    this._lastAppliedSeq = null;
    this._remotePrev = null;
    this._startHand();
  }

  /**
   * 好友房主按钮：房主开局（在座不足 2 人时提示并不发牌）；好友端是 ready 切换。
   * 好友点「准备」/「取消准备」都只改自己行的 ready_hand——房主开局时用
   * roomSync.readySeats 计票展示，真正的「齐人就开局」由房主点按钮驱动。
   */
  async startFriendGame() {
    if (!this.host) {
      if (this.ready) {
        roomSync.markReadyRow(this.room, 0)
          .then(() => { this.ready = false; this.router.toast('已取消准备'); })
          .catch(e => this.router.toast('取消失败：' + e.message));
        return;
      }
      const nextHand = this._nextHandNo();
      roomSync.markReadyRow(this.room, nextHand)
        .then(() => { this.ready = true; this.router.toast('已准备，等待房主开始'); })
        .catch(e => this.router.toast('准备失败：' + e.message));
      return;
    }
    // 同步快速闸门：等待室明确只有我一人且没加机器人，直接提示，不必等云端 poll。
    // 好友刚入座而 waitSeats 尚未刷新的极端时序下，下一轮 poll 会合并其行，再点一次即可。
    const quickOccupied = (this.waitSeats || []).filter(s => s && s.occupied !== false && !s.empty).length;
    if (quickOccupied > 0 && quickOccupied < 2 && !this.bots) {
      this.router.toast('至少 2 人才能开始');
      return;
    }
    // 开局前按云端在线行刷新真人座位表：好友刚入座、首帧 _pollFriend 还没落地时
    // 直接 _buildGame 会把好友标成 sittingOut → 引擎报「不足 2 名玩家」，好友房
    // SNG 下更会误触发终局名次结算。这里以在线行作为权威，不带本地猜测。
    // 0.8.6：权威端房间座位 ≠ 本地座位，统一由 _roomSeatToLocal 换算后建局。
    const humanSeats = {};
    const names = {};
    const stacks = [];
    const addReal = (roomSeat, stack, name) => {
      if (roomSeat < 0 || roomSeat >= this.seatCount) return;
      const local = this._roomSeatToLocal(roomSeat);
      if (local < 0) return;
      humanSeats[local] = true;
      if (name) names[local] = name;
      if (!stacks.some(x => x.seat === local)) {
        stacks.push({ seat: local, stack: Number(stack) > 0 ? Number(stack) : this.buyIn, name });
      }
    };
    if (this.myRoomSeat >= 0) addReal(this.myRoomSeat, this.buyIn, this._myName());
    try {
      const rows = await roomSync.poll(this.room);
      const now = Date.now();
      (rows || []).forEach(row => {
        const s = Number(row.seat);
        if (s >= 0 && s < this.seatCount && roomSync.isOnline(row, now) &&
            !(this.myUid && row.owner_id === this.myUid && s === this.myRoomSeat)) {
          addReal(s, row.stack, row.name || ('好友' + s));
        }
      });
    } catch (e) { /* 云端不可用时退回 waitSeats 计数 */ }
    // 云端 poll 失败/尚未落地时，等待室里已合并过的真人行仍是权威线索：把在座真人
    // 补进 humanSeats。否则会出现「闸门按 waitSeats 的人数通过、建局却只把我算在座」
    // ——startHand 报人数不足，普通玩法直接判本桌结束，SNG 则退回等待室白折腾一趟。
    (this.waitSeats || []).forEach(row => {
      const s = Number(row && row.seat);
      if (s >= 0 && s < this.seatCount && row.occupied !== false && !row.empty && !row.isBot) {
        addReal(s, row.stack, row.name || ('好友' + s));
      }
    });
    const occupied = this._occupiedCount(humanSeats, this.bots, this.seatCount);
    if (occupied < 2) {
      this.router.toast('至少 2 人才能开始');
      return;
    }
    this.startGame({ humanSeats, names, stacks });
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
    // 0.8.7：对局中顶替机器人位的真人，在本手结算后、下一手发牌前接管座位
    if (this._applyBotTakeover) this._applyBotTakeover();
    // 0.8.7+：对局中途换座重绑锚位 + 二次加买在下一手发牌前生效
    if (this._applyMidgameMove) this._applyMidgameMove();
    if (this._applyPendingStack) this._applyPendingStack();
    const res = this.game.startHand();
    if (!res.ok) {
      // 本手根本没开成（在座不足 2 人）：SNG 下绝不能走 _sngDetectEliminations /
      // _sngFillMissingPlaces —— 所有人筹码都 >0，会被按 stack 降序硬塞 6..1 名，
      // 表现为「刚开局就被判第 6 名直接结算」。退回等待室让房主补人/加机器人。
      if (this.sngMode) {
        this.router.toast('无法开始下一手：' + (res.error || '人数不足'));
        this._abortToWaiting();
        return;
      }
      this._onMatchEnd();
      return;
    }
    this.phase = 'playing';
    // SNG 淘汰检测放 startHand 成功之后：引擎已把 stack<=0 座位标 folded，此刻
    // 检测「筹码归零且未记名次」者记淘汰名次；终局（存活 <=1）则由
    // _sngCheckFinalize 收尾。startGame 前不调（各座位尚是初始筹码，无人淘汰，
    // 也不会把刚开局的 9 人全部误判成终局）。
    if (this.sngMode) {
      this._sngDetectEliminations();
      if (this.phase === 'result') return;   // 终局已被 _sngCheckFinalize 收尾
    }
    // 人类 VPIP 手数统计在 startHand 边界累加（上手机的「上一手若行动过」计数），
    // 仅 ai/sng 统计（好友房隔离），样本喂给 expert 读人反制与 HUD 展示。
    if ((this.mode === 'ai' || this.mode === 'sng') && this._humanActedThisHand) {
      this._humanVpipHands++;
      this._humanActedThisHand = false;
    }
    if (this.stats) opponentStats.noteHandStart(this.stats);
    // 新手牌开始：收起上一手残留的读数卡/教练展开/飘字与建议缓存；
    // 结算单停留态（nextHandAt）随之结束，否则渲染层倒计时会残留在下一手
    this.oppCard = null;
    this.coachOpen = false;
    this.flashes = [];
    this.nextHandAt = 0;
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
    // 开局已响 deal 发牌声：若首行动就是我，不再叠 turn 提示音（避免两声挨在一起）；
    // 等行动转一圈回到我时再播 turn。同时把公共牌/倒计时音效基线对齐新手。
    this._turnSfxOn = this.game.actionSeat === 0 && !!this._legal();
    this._sfxBoardHand = this.game.handNo;
    this._sfxBoardLen = (this.game.board && this.game.board.length) || 0;
    this._sfxTickKey = '';
    this._sfxWarned = {};
    this._scheduleIfNeeded();
  }

  /**
   * 本手未开成（人数不足）时退回等待室：清定时器、让好友端同步回退，
   * 不写 SNG 名次、不生成结算单。房主补人/加机器人后可重新开局。
   */
  _abortToWaiting() {
    this._clearTimers();
    this.aiTimer = null;
    this.nextTimer = null;
    this.nextHandAt = 0;
    this.phase = 'waiting';
    this._lastPlayFp = null;
    this._lastEndedFp = null;
    this._buildWaitSeats();
    if (this.mode === 'friend' && !this.remoteMode && this.room) {
      roomSync.publishState(this.room, this._waitState())
        .catch(e => console.error('[table] 退回等待室广播失败', e && e.message));
    }
  }

  nextHand() {
    if (this.nextTimer) { clearTimeout(this.nextTimer); this.nextTimer = null; }
    this.nextHandAt = 0;
    if (this.remoteMode) {
      // 好友端不是权威端：本地 startHand 会用本地牌堆重发一手、把镜像打乱
      // （phase==='result' 时更会走 restart() 直接脱离镜像），只能上行「已准备」等房主开牌。
      roomSync.markReadyRow(this.room, this._nextHandNo())
        .then(() => this.router.toast('已准备，等待房主开下一手'))
        .catch(e => this.router.toast('准备失败：' + e.message));
      return;
    }
    if (this.phase === 'result') { this.restart(); return; }
    this._startHand();
  }

  /** 执行动作（本地权威端） */
  _act(seat, action, amount, opts) {
    if (!this.game || this.game.result) return false;
    // 读数统计要在 act() 之前取街面：引擎在最后一个动作后会把 street 推进到下一街
    if (this.stats) opponentStats.noteAction(this.stats, seat, this.game.street, action);
    // 音效分类同样要在 act() 前取街面/当前注（引擎会把 RAISE 统一归为 'raise'，
    // 这里据此区分 开池 / 下注 / 再加注）。
    const sfxCtx = { street: this.game.street, currentBet: this.game.currentBet, bb: this.game.bb };
    const res = this.game.act(seat, action, amount);
    if (!res.ok) {
      if (seat === 0) this.router.toast(res.error || '动作不合法');
      return false;
    }
    this.lastAction[seat] = P.ACTION_CN[action] || action;
    // 短码跟注会被引擎标全下：按实际结果播 allin，而不是柔和的 call
    const actor = this.game.seatOf ? this.game.seatOf(seat) : null;
    const actForSfx = (action === 'call' && actor && actor.allIn) ? 'allin' : action;
    const sfxName = actionSfx.actionSound(actForSfx, sfxCtx);
    if (sfxName && !(opts && opts.silent)) sfx.play(sfxName);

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
    // 人类读人样本采样（仅本机权威端 ai/sng）：street/纹理/legal 都必须取
    // _act 前的快照——引擎 act() 同步推进下一街（收街 call 会发下一街的牌），
    // act 后再取 boardTexture/street 会把动作记进错误的桶。
    const sampleVpip = !this.remoteMode && (this.mode === 'ai' || this.mode === 'sng');
    const streetBefore = sampleVpip ? this.game.street : '';
    const legalBefore = sampleVpip ? (this.game.legalActions(0) || null) : null;
    const toCallBefore = legalBefore ? legalBefore.toCall : 0;
    const texBefore = sampleVpip ? P.boardTexture(this.game.board) : '';
    const ok = this._act(0, action, amount);
    if (!ok || !sampleVpip) return;
    // 翻前自愿入池计数（口径同 style-analyzer：blind/check 不计，call/raise/allin 计）
    if (streetBefore === P.STREET.PREFLOP) {
      if (action === 'call' || action === 'raise' || action === 'allin') this._humanVpipCount++;
      this._humanActedThisHand = true;
    }
    // 翻后面对下注的动作计数（toCall>0 才计入分母；check 发生在 toCall=0）：
    // 干燥/湿润纹理桶与街道桶双轨并行记录，供 expert 反制按「街桶优先、纹理桶
    // 次之、聚合兜底」取用。桶不存在（如纹理异常值）则跳过，不抛错。
    if (streetBefore !== P.STREET.PREFLOP && toCallBefore > 0) {
      const bucket = this._postByTexture[texBefore];
      const sBucket = this._postByStreet[streetBefore];
      if (action === 'fold') {
        if (bucket) bucket.fold++;
        if (sBucket) sBucket.fold++;
      } else if (action === 'call') {
        if (bucket) bucket.call++;
        if (sBucket) sBucket.call++;
      } else if (action === 'raise' || action === 'allin') {
        if (bucket) bucket.raise++;
        if (sBucket) sBucket.raise++;
      }
    }
  }

  openRaise() {
    const legal = this._legal();
    if (!legal || !legal.canRaise) return;
    // 初始金额 = 最小加注（最保守的合法值）：中点起步容易一点就抬高注额，
    // 想加更多用预设档 / 点金额或「自定义」输入。
    this.raiseTo = Math.min(legal.maxRaiseTo, Math.max(legal.minRaiseTo, legal.minRaiseTo));
    this.raiseOpen = true;
  }

  setRaiseTo(v) {
    const legal = this._legal();
    if (!legal) return;
    // 四舍五入 + 合法区间夹取（±20 步进与 presetTarget 的吸附解耦，保留精确步进口感）。
    this.raiseTo = Math.min(legal.maxRaiseTo, Math.max(legal.minRaiseTo, Math.round(Number(v) || 0)));
  }

  /**
   * 按当前街重建加注预设档：翻前 BB 语言（最小/2.5BB/3BB/4BB/全下/自定义），
   * 翻后池比例语言（最小/33%/50%/67%/100%/全下/自定义）。档位表与渲染层
   * renderRaisePanel 共用——渲染按 scene.presetsForStreet(street) 取列表点击，
   * 调 scene.onPresetTap(k)（k==='custom' 时由 openCustomRaise 唤起输入框）。
   */
  presetsForStreet(street) {
    if (street === P.STREET.PREFLOP) {
      return [
        { k: 'min', t: '最小' }, { k: 'bb25', t: '2.5BB' }, { k: 'bb30', t: '3BB' },
        { k: 'bb40', t: '4BB' }, { k: 'allin', t: '全下' }, { k: 'custom', t: '自定义' }
      ];
    }
    return [
      { k: 'min', t: '最小' }, { k: 'p33', t: '33%' }, { k: 'p50', t: '50%' },
      { k: 'p67', t: '67%' }, { k: 'p100', t: '100%' }, { k: 'allin', t: '全下' }, { k: 'custom', t: '自定义' }
    ];
  }

  /**
   * 预设档 → 目标「加注到」金额。返回 null 表示该档非法（不改动任何状态）。
   *   - BB 档（bb25/bb30/bb40，翻前）：加注到 = 大盲 × 倍数，吸附小盲后夹合法区间。
   *   - 比例档（p33/p50/p67/p100，翻后）：加注到 = 当前最高下注 ×2 + 底池 × 比例，
   *     主流 App 的 sizing chips 口径（多轮加注后 currentBet 已抬高，×2+池×比例
   *     能保证叫的量始终是「池的百分之多少」）。
   *   - min/allin 直接取合法区间的两端，不吸附。
   */
  presetTarget(v) {
    const legal = this._legal();
    if (!legal) return null;
    const min = Number(legal.minRaiseTo) || 0;
    const max = Number(legal.maxRaiseTo) || 0;
    if (v === 'min') return min;
    if (v === 'allin') return max;
    const bbMult = { bb25: 2.5, bb30: 3, bb40: 4 }[v];
    if (bbMult !== undefined) {
      const bb = this.game && this.game.bb > 0 ? this.game.bb : 20;
      return Math.min(max, Math.max(min, this.snapToBlind(Math.min(bb * bbMult, max), max)));
    }
    const pct = { p33: 1 / 3, p50: 0.5, p67: 2 / 3, p100: 1 }[v];
    if (pct === undefined) return null;
    const raw = this.game.currentBet * 2 + this.game.potTotal() * pct;
    return Math.min(max, Math.max(min, this.snapToBlind(Math.min(raw, max), max)));
  }

  /**
   * 吸附到小盲注的整数倍（就近：不足半个盲注则进位，保证叫注不小于盲注粒度）。
   * 超过上限时回落为上限——上限是玩家剩余筹码，可能不是盲注倍数，不能被抬高一档。
   * maxOverride 由 presetTarget 传本帧 legal.maxRaiseTo，避免吸附时读到上一帧值。
   */
  snapToBlind(v, maxOverride) {
    const step = this.game && this.game.sb > 0 ? this.game.sb : 10;
    const n = Math.round(Number(v) || 0);
    if (step <= 1) return n;
    const snapped = Math.round(n / step) * step;
    const max = maxOverride !== undefined ? (Number(maxOverride) || 0)
      : (this._legal() ? Number(this._legal().maxRaiseTo) || 0 : 0);
    if (max && snapped > max) return max;
    return Math.max(step, snapped);
  }

  /** 预设档点击：custom 唤起输入框，其余按 presetTarget 算金额后 setRaiseTo。 */
  onPresetTap(k) {
    if (k === 'custom') { this.openCustomRaise(); return; }
    const target = this.presetTarget(k);
    if (target === null || target === undefined) return;
    this.setRaiseTo(target);
    sfx.play('click');
  }

  /**
   * 自定义加注：用 wx.showModal editable 输入（小游戏无 DOM input）。
   * 失败/取消静默降级（mock 环境的 showModal 回调 content:'' → Number('')=0 →
   * toast 并 return，不破坏测试）。
   */
  openCustomRaise() {
    this.router.prompt('自定义加注至', String(this.raiseTo), '输入加注到金额', 8)
      .then(v => {
        if (v == null) return;
        const n = Number(String(v).replace(/[^\d]/g, ''));
        if (!isFinite(n) || n <= 0) {
          this.router.toast('请输入有效金额');
          return;
        }
        const legal = this._legal();
        const min = legal ? Number(legal.minRaiseTo) || 0 : 0;
        const max = legal ? Number(legal.maxRaiseTo) || 0 : 0;
        this.setRaiseTo(n);
        // 越界不是错，直接夹到合法边界并明确告知，避免玩家以为输入没生效
        if (min && max && (n < min || n > max)) {
          this.router.toast(`超出范围，已取 ${this.raiseTo}（${min}~${max}）`);
        } else {
          this.router.toast('加注至 ' + this.raiseTo);
        }
        this.raiseOpen = true;
      });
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
    const p0 = this.game.seatOf(seat);
    // 角色档案（马脚用）：仅 ai/sng 取 botProfiles（SNG 同 AI 桌口径，好友房 bot 不进 profile）。
    // botIdx 按座位升序的 bot 序号（与 _buildGame 的 styleFor(i-1) 同口径）。
    const isAiBot = (this.mode === 'ai' || this.mode === 'sng') && p0 && !p0.isHuman;
    const botIdx = isAiBot
      ? Math.max(0, this.game.players.filter(x => !x.isHuman && x.seat <= seat).length - 1)
      : -1;
    const profile = botIdx >= 0 ? botProfiles.profileFor(botIdx) : null;
    const tell = (profile && profile.tellPattern) || {};
    const baseTalkRate = profile ? (profile.talkRate == null ? 0.35 : profile.talkRate) : 0.35;
    // 反应时间抖动（马脚）：诈唬急促（心虚）、强牌拖延（装犹豫）。
    // 整体节奏放慢：普通 1.05~1.80s、诈唬 0.55~0.95s、价值 1.35~2.15s
    //（旧值 0.62~1.14 / 0.30~0.54 / 0.80~1.40，AI 连着行动时像瞬发，看不清动作）。
    let delay = 1050 + Math.random() * 750;
    if (tell.bluffFast && /诈唬/.test((p0 && p0.lastReason) || '')) delay = 550 + Math.random() * 400;
    else if (/价值|强/.test((p0 && p0.lastReason) || '')) delay = 1350 + Math.random() * 800;
    this.aiTimer = this._later(() => {
      this.aiTimer = null;
      // 首帧守卫：结算/换手后定时器还在跑时不应执行（phase !== playing 也拦）。
      if (this.phase !== 'playing') return;
      if (!this.game || this.game.result || this.game.actionSeat !== seat) return;
      const legal = this.game.legalActions(seat);
      if (!legal) return;
      const p = this.game.seatOf(seat);
      const seats = this.game.inHandPlayers().map(x => x.seat);
      const pf = aiSchedule.positionFactor(seats, seat, this.game.dealerSeat, this.game.board.length);
      // expert 读人反制：仅 ai/sng 且 level==='expert' 且人类 VPIP 样本 >=3 手。
      // 按人类滚动 VPIP 调整 AI tight（松人收紧、紧人放松），翻后按街桶/纹理桶
      // 估对手弃牌率/侵略度，向中性基线收缩（小样本弱信号）。非 expert 不反制，
      // 三参传 null，引擎按默认行为决策。
      let aiStyle = p.style;
      let opponentTendency = null, opponentFoldFreq = null, opponentAggro = null;
      if ((this.mode === 'ai' || this.mode === 'sng') && this.level === 'expert' && this._humanVpipHands >= 3) {
        const humanVpip = this._humanVpipCount / this._humanVpipHands;
        aiStyle = opponentSignal.adjustTightByVpip(p.style, humanVpip);
        opponentTendency = humanVpip;
        // 桶优先级：街桶（样本多）> 纹理桶 > 聚合兜底；按 _shrinkPostSignal 收缩。
        const tex = P.boardTexture(this.game.board);
        const s = this._postByStreet[this.game.street];
        const nStreet = s ? s.fold + s.call + s.raise : 0;
        const b = this._postByTexture[tex];
        const nTex = b ? b.fold + b.call + b.raise : 0;
        const gAll = this._postByTexture.dry;
        const wAll = this._postByTexture.wet;
        const nAll = (gAll.fold + gAll.call + gAll.raise) + (wAll.fold + wAll.call + wAll.raise);
        let obsFold = null, obsAggro = null, nUsed = 0;
        if (nStreet >= nTex && nStreet >= 1) {
          obsFold = s.fold / nStreet; obsAggro = s.raise / nStreet; nUsed = nStreet;
        } else if (nTex >= 1) {
          obsFold = b.fold / nTex; obsAggro = b.raise / nTex; nUsed = nTex;
        } else if (nAll >= 3) {
          obsFold = (gAll.fold + wAll.fold) / nAll;
          obsAggro = (gAll.raise + wAll.raise) / nAll; nUsed = nAll;
        }
        if (obsFold !== null) {
          opponentFoldFreq = opponentSignal.shrinkPostSignal(obsFold, nUsed, 0.5, 4);
          // aggro 单独门槛 nUsed>=3：n=1 的收缩值仍越引擎 >0.35 高侵略阈值，
          // 一次 raise 不等于侵略型玩家，样本不足就不注入 aggro（fold 不变）。
          opponentAggro = nUsed >= 3
            ? opponentSignal.shrinkPostSignal(obsAggro, nUsed, 0.25, 4)
            : null;
        }
      }
      const d = P.aiDecide({
        hole: p.hole, board: this.game.board, pot: this.game.potTotal(),
        toCall: legal.toCall, stack: p.stack, currentBet: this.game.currentBet,
        numActive: this.game.activePlayers().length, positionFactor: pf,
        style: aiStyle, minRaiseTo: legal.minRaiseTo, maxRaiseTo: legal.maxRaiseTo,
        canRaise: legal.canRaise,
        // 加注权 & 大盲一并交给 AI：退化路径的估算区间不精确，传全后 aiDecide
        // 的夹取永远落在引擎合法区间内。
        bb: this.game.bb,
        facedRaise: this.game.board.length === 0 && this.game.currentBet > this.game.bb,
        opponentTendency, opponentFoldFreq, opponentAggro,
        // 翻后蒙特卡洛 rng 必须可复现：种子含 handNo+seat+第 n 次决策，同局回放
        // 逐位还原。翻后每次决策递增 aiStep，避免同手同座位两街种子相同。
        rng: P.createRng('mg-' + this.game.handNo + '-' + seat + '-' + (this.aiStep++))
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
      // AI 台词冒泡（仅 ai/sng 角色有 profile）：按角色基础话痨率 × 马脚（诈唬必沉默
      // 或诈唬话多）调整，触发即从场景桶随机取一句。sendEmote 4s 后由 update 清理。
      if ((this.mode === 'ai' || this.mode === 'sng') && profile && d.reason) {
        const thisBluff = /诈唬/.test(d.reason);
        const talkRate = aiSchedule.talkRateFor(baseTalkRate, tell, thisBluff);
        if (this.bubbles && Math.random() < talkRate) {
          const line = botProfiles.pickTalk(profile, botProfiles.sceneOf(d));
          if (line) this.sendEmote(seat, line);
        }
      }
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
    // 一手只存一条高光：本手若同时满足「牌力高光」与「sngWin 夺冠高光」，
    // highlights.detect 按优先级返回牌力类（quads > sng_win），存档只落这一条；
    // _sngCheckFinalize 夺冠分支据此（_highlightHandNo === handNo）跳过重复入档。
    const iWon = winners.indexOf(0) >= 0;
    this.winStreak = iWon ? (this.winStreak || 0) + 1 : 0;
    this.highlight = null;
    this._highlightHandNo = 0;
    let sngWin = false;
    if (this.sngMode && !this.remoteMode && g) {
      const alive = g.players.filter(x => x.stack > 0);
      const meP = g.seatOf(0);
      sngWin = alive.length <= 1 && !!meP && meP.stack > 0;
    }
    try {
      const type = highlights.detect(g, 0, { streak: this.winStreak, sngWin });
      if (type) {
        highlightStore.addHighlight(g, 0, this.mode, type, this.winStreak);
        this._highlightHandNo = g.handNo;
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

    if (this.sngMode) this._sngCheckFinalize();
    // SNG 终局：_sngCheckFinalize 已置 phase='result'（经 _onMatchEnd），不存进度、
    // 不挂 nextTimer 自动开新局——结算面板显示到玩家手动「再来一局」为止。
    if (this.phase === 'result') return;
    this._saveProgress();
    // 单手结算单先停 HAND_END_DELAY_MS 展示各玩家盈亏，再自动开下一手
    this.nextHandAt = Date.now() + HAND_END_DELAY_MS;
    this.nextTimer = this._later(() => this.nextHand(), HAND_END_DELAY_MS);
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
      level: this.level || 'advanced',
      max: this.seatCount,
      seatCount: this.seatCount,
      buyIn: this.buyIn,
      sb: this.sb,
      bb: this.bb,
      // 累计买入（含补码）：恢复后 buyTotal 必须续上，否则结算摘要的盈亏口径会回到初始买入。
      buyTotal: this.buyTotal,
      // SNG 涨盲间隔（非 SNG 为 0）：恢复后按存档续上盲注节奏。
      blindSec: this.blindSec,
      // SNG 涨盲级：恢复后按存档续涨（不再从 0 级开始）。
      sngBlindLevel: this.sngBlindLevel || 0,
      // SNG 名次表（浅拷贝）：恢复后已淘汰座位名次不丢失，避免 _startHand 重复记名次。
      sngPlaces: Object.assign({}, this.sngPlaces || {}),
      sngNextPlace: this.sngNextPlace || 0,
      // 涨盲剩余毫秒：恢复时反推 sngBlindAt 用，保证倒计时续上而非重置。
      sngBlindLeftMs: this.sngMode && this.blindSec > 0
        ? Math.max(0, (this.sngBlindAt || 0) + this.blindSec * 1000 - Date.now())
        : 0,
      handNo: g.handNo,
      players: g.players.map(p => ({ seat: p.seat, name: p.name, stack: p.stack }))
    });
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
    // 好友房 host 重开时保留人类座位与名字（机器人随 _buildGame 重建）：
    // 不收集则 _buildGame 走默认 humanSeats={0:true}，好友被踢回 AI bot 语义，
    // AI 会替他们代打、底牌也不再下发——镜像端整桌错位。
    let friendSeed = undefined;
    if (this.mode === 'friend' && !this.remoteMode && this.game) {
      const humanSeats = {};
      const names = {};
      const stacks = [];
      this.game.players.forEach(p => {
        if (p.isHuman) {
          humanSeats[p.seat] = true;
          names[p.seat] = p.name;
          // 0.8.5 各人带入筹码可能不同：重开时沿用各自 buyIn（缺省回落默认买入）
          stacks.push({ seat: p.seat, stack: Number(p.buyIn) > 0 ? Number(p.buyIn) : this.buyIn, name: p.name });
        }
      });
      if (Object.keys(humanSeats).length) friendSeed = { humanSeats, names, stacks };
    }
    // 全面复位：赛制状态、读人统计、盲注级、教学态、广播指纹均归零。
    this.sngPlacement = 0;
    this.sngPlaces = {};
    this.sngNextPlace = 0;
    this._sngEnding = false;
    this._sngSaved = false;
    this.sngBlindLevel = 0;
    this.sngBlindAt = Date.now();
    this.sngBlindCapped = false;
    // 盲注复位与 onEnter / _restoreBaseFields 同源（level 0 = 10/20）；
    // 旧实现这里还给 SNG 写 15/30，会把 100BB 起始重新打回 67BB，且首次涨盲
    // 按级别表跳 20/40 造成 sb 15→20、bb 30→40 的分叉。
    this.bb = sngBlindBb(0);
    this.sb = Math.round(this.bb / 2);
    this.summary = null;
    this.nextHandAt = 0;
    this.buyTotal = this.buyIn;
    this.sittingOut = false;
    this.winStreak = 0;
    this.highlight = null;
    this._highlightHandNo = 0;
    this.flashes = [];
    this.bubbles = [];
    this.oppCard = null;
    this.coachOpen = false;
    this._adviceKey = '';
    this._adviceData = null;
    this.lastAction = {};
    this.remoteTurn = null;
    this.raiseOpen = false;
    this.raiseTo = 0;
    this.aiStep = 0;
    this._lastPlayFp = null;
    this._lastWaitFp = null;
    this._lastEndedFp = null;
    this._lastAppliedSeq = null;
    this._remotePrev = null;
    this._humanVpipHands = 0;
    this._humanVpipCount = 0;
    this._humanActedThisHand = false;
    this._postByTexture = { dry: { fold: 0, call: 0, raise: 0 }, wet: { fold: 0, call: 0, raise: 0 } };
    this._postByStreet = { flop: { fold: 0, call: 0, raise: 0 }, turn: { fold: 0, call: 0, raise: 0 }, river: { fold: 0, call: 0, raise: 0 } };
    this.game = this._buildGame(friendSeed);
    this.startGame();
  }

  /** 当前可用的合法性数据：好友端优先用房主下发的（镜像算不出加注封锁细节） */
  _legal() {
    if (!this.game) return null;
    if (this.remoteMode && this.game.remoteLegal) return this.game.remoteLegal;
    return this.game.legalActions(0);
  }

  /** 公共牌揭示音效：按牌数增长播翻牌/转牌/河牌（全下跑马一次亮完只响一声） */
  _tickBoardSfx() {
    const g = this.game;
    if (!g) return;
    if (this._sfxBoardHand !== g.handNo) {
      this._sfxBoardHand = g.handNo;
      this._sfxBoardLen = 0;
    }
    const len = Array.isArray(g.board) ? g.board.length : 0;
    const name = actionSfx.boardSound(this._sfxBoardLen || 0, len);
    if (name) sfx.play(name);
    if (len !== this._sfxBoardLen) this._sfxBoardLen = len;
  }

  /** 限时局最后 60 秒提示音：同一 roomEndAt 只响一次，换房/重新计时后复位 */
  _tickClockSfx() {
    if (!this.roomEndAt) return;
    if (this._clockWarnedFor !== this.roomEndAt) {
      this._clockWarnedFor = this.roomEndAt;
      this._clockWarned = false;
    }
    if (this._clockWarned || this.phase !== 'playing') return;
    const rem = this.roomEndAt - Date.now();
    if (rem > 0 && rem <= 60000) {
      this._clockWarned = true;
      sfx.play('clock');
    }
  }

  /** 「轮到我行动」提示音：仅在行动权从别人转到我这一下响一次 */
  _tickTurnSfx() {
    const g = this.game;
    const mine = !!(g && !g.result && g.actionSeat === 0 && this.phase === 'playing' && this._legal());
    if (mine && !this._turnSfxOn) sfx.play('turn');
    this._turnSfxOn = mine;
  }

  /** 行动倒计时 5s/3s 嘀嗒提示：同一回合每个阈值只响一次 */
  _tickCountdownSfx() {
    const g = this.game;
    if (!g || g.result || g.actionSeat !== 0) return;
    const key = g.handNo + ':' + g.street + ':' + (g.currentBet || 0);
    if (this._sfxTickKey !== key) {
      this._sfxTickKey = key;
      this._sfxWarned = {};
    }
    const left = Number(this.tickLeft) || 0;
    if (left <= 0) return;
    if (left <= 5 && !this._sfxWarned.w5) {
      this._sfxWarned.w5 = true;
      sfx.play('warn');
    } else if (left <= 3 && !this._sfxWarned.w3) {
      this._sfxWarned.w3 = true;
      sfx.play('warn');
    }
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
    // 公共牌揭示音（翻牌/转牌/河牌）与限时局最后 60s 提示音：放在提前 return 之前，
    // 保证 all-in 跑马一次亮完牌/结算态也能响到对应的那一声。
    this._tickBoardSfx();
    this._tickClockSfx();

    // 房间限时到点：房主端结束本桌（好友端等房主最后一张快照，随 snapshot 收尾）
    // playing 态：结束本局并结算；waiting 态：好友房直接关房并离房（不调 _onMatchEnd
    // 避免未开局的等待室生成假 SNG 名次/存档）。
    if (this.roomEndAt && this.host && !this.remoteMode && Date.now() > this.roomEndAt) {
      if (this.phase === 'playing') {
        this.roomEndAt = 0;
        this.router.toast('本桌时间到，已结束本局');
        this._onMatchEnd();
        return;
      }
      if (this.phase === 'waiting' && this.mode === 'friend' && this.room) {
        this.roomEndAt = 0;
        this.router.toast('本桌时间到，房间已结束');
        auth.closeRoom(this.room)
          .catch(e => console.error('[table] 房间限时关闭失败', e && e.message));
        this.leaveRoom();
        return;
      }
    }
    if (this.phase !== 'playing' || !this.game || this.game.result) {
      // 好友端镜像倒计时仍在 playing+remoteMode 下处理；若上面 phase!=='playing'
      // 早退，镜像端在结算/等待态的 tickLeft 不会被清零——这里统一兜底：非 playing
      // 或无 game 时好友端倒计时归零（远端截止时间已无意义）。
      if (this.remoteMode) this.tickLeft = 0;
      return;
    }

    // 看门狗：当局势轮到 bot 且无 aiTimer 在跑时补调度（开局链路曾异常/定时器丢失）。
    // 仅本机权威端（remoteMode 不跑引擎），判断 !aiTimer 避免每帧重置延迟。
    if (!this.remoteMode && !this.aiTimer) {
      const as = this.game.actionSeat;
      if (as > 0) {
        const ap = this.game.seatOf(as);
        if (ap && !ap.isHuman) this._scheduleIfNeeded();
      }
    }

    // 行动倒计时（到时自动过牌/弃牌）
    if (this.game.actionSeat === 0 && !this.remoteMode) {
      this.tickLeft = Math.max(0, TICK_MAX - Math.floor((Date.now() - this.turnStart) / 1000));
      if (this.tickLeft <= 0) {
        const legal = this.game.legalActions(0);
        if (legal) {
          // 超时被动代弃：播专属的 timeout（下行双音），动作音效静默避免两声叠在一起
          sfx.play('timeout');
          this._act(0, legal.canCheck ? 'check' : 'fold', undefined, { silent: true });
        }
      }
    }

    // 好友端镜像倒计时：用房主广播的 turnDeadline 算剩余秒数，仅做显示与超时
    // 提示——动作本身走 pushAction 上行、由房主权威端应用，镜像端不代打。
    if (this.remoteMode && this.phase === 'playing' && this.game && !this.game.result) {
      const dl = Number(this.remoteDeadline) || 0;
      this.tickLeft = dl ? Math.max(0, Math.ceil((dl - Date.now()) / 1000)) : 0;
    }

    // 「轮到我」提示音 + 倒计时 5s/3s 嘀嗒（本地权威端与好友端镜像共用，按回合去重）
    this._tickTurnSfx();
    this._tickCountdownSfx();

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
            // 好友超时也播 timeout 提示（提醒房主「这是超时代打」，不是对方主动动作）
            sfx.play('timeout');
            this._act(as, legal.canCheck ? 'check' : 'fold', undefined, { silent: true });
            this.router.toast(name + ' 超时，自动' + (legal.canCheck ? '过牌' : '弃牌'));
          }
        }
      } else if (this.remoteTurn) {
        this.remoteTurn = null;
      }
    }

    // SNG 涨盲：每 blindSec 秒按 SNG_BLIND_LEVELS 推进一级（每级 ×2 翻倍），
    // 10/20 → 20/40 → 40/80 → 80/160 → 160/320 五级到顶；
    // 末级封顶后只 toast 一次、不再每周期重复提示。
    // 好友房 SNG 由房主端跑这段（房主权威），盲注随快照广播给好友端。
    if (this.sngMode && !this.remoteMode && this.blindSec > 0 && !this.sngBlindCapped &&
        Date.now() - this.sngBlindAt >= this.blindSec * 1000) {
      this.sngBlindAt = Date.now();
      const nextBb = sngBlindBb(this.sngBlindLevel + 1);
      if (nextBb <= this.bb) {
        // 已到顶：置 capped，之后周期不再触发涨盲，只 toast 一次。
        this.sngBlindCapped = true;
        this.router.toast('盲注已封顶：' + this.sb + '/' + this.bb);
      } else {
        this.sngBlindLevel++;
        this.bb = nextBb;
        this.sb = Math.round(this.bb / 2);
        this.game.sb = this.sb;
        this.game.bb = this.bb;
        sfx.play('blind');
        if (this.bb >= this.sngBlindCap()) {
          this.sngBlindCapped = true;
          this.router.toast('盲注上涨至封顶：' + this.sb + '/' + this.bb);
        } else {
          this.router.toast(`盲注上涨：${this.sb}/${this.bb}`);
        }
      }
    }

    // 牌局推进看门狗（好友房 / SNG 尤其重要）：任何原因（AI 定时器丢失、好友动作
    // 上行被吞、涨盲后两端状态不同步）让同一行动座位长时间无进展时，按合法动作
    // 强制过牌/弃牌，杜绝「加注后整桌不动」。常规 20s 本人倒计时 / 30s 好友超时
    // 会先兜底，这里只兜真正的异常路径（阈值略大于 30s）。
    if (!this.remoteMode && this.phase === 'playing' && this.game && !this.game.result) {
      const key = this.game.handNo + ':' + this.game.street + ':' + this.game.actionSeat +
        ':' + this.game.currentBet + ':' + this.game.totalPot;
      if (key !== this._stallKey) {
        this._stallKey = key;
        this._stallAt = Date.now();
      } else if (Date.now() - (this._stallAt || Date.now()) > 32000) {
        this._stallAt = Date.now();
        const as = this.game.actionSeat;
        const legal = as >= 0 ? this.game.legalActions(as) : null;
        if (legal) {
          const p = this.game.seatOf(as);
          const name = (p && p.name) || ('座位 ' + as);
          console.warn('[table] 牌局停滞，强制推进', {
            seat: as, handNo: this.game.handNo, street: this.game.street, isHuman: p && p.isHuman
          });
          this.router.toast(name + ' 超时，自动' + (legal.canCheck ? '过牌' : '弃牌'));
          this._act(as, legal.canCheck ? 'check' : 'fold');
        }
      }
    }
  }

  draw(g) {
    renderTable(g, this.router._manager.input, this);
  }
}

const friendSync = require('./table-friend-sync');
const sng = require('./table-sng');
const uiActions = require('./table-ui-actions');
friendSync.install(TableScene);
sng.install(TableScene);
uiActions.install(TableScene);

module.exports = { TableScene };
