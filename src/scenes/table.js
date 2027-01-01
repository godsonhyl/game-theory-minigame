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
const actionSfx = require('../../logic/utils/action-sfx');
const replayStore = require('../../logic/utils/replay-store');
const botProfiles = require('../../logic/utils/bot-profiles');
const aiSchedule = require('../../logic/utils/ai-schedule');
const roomSync = require('../../logic/utils/room-sync');
const opponentStats = require('../../logic/utils/opponent-stats');
const opponentSignal = require('../../logic/utils/opponent-signal');
const tableView = require('../../logic/utils/table-view');
const advisor = require('../../logic/utils/advisor');
const progressStore = require('../../logic/utils/progress-store');
const highlights = require('../../logic/utils/highlights');
const highlightStore = require('../../logic/utils/highlight-store');
const sngStore = require('../../logic/utils/sng-store');
const styleAnalyzer = require('../../logic/utils/style-analyzer');

const BOT_NAMES = ['林小满', '陈默', '苏晴', '赵岩', '周叙', '顾清', '沈舟', '陆离', '许安'];
const TICK_MAX = 20;
const SNG_BLIND_SEC = 180;
// 单手结算单停留时长（毫秒）：每手结束弹出结算单展示各玩家盈亏，到点自动开下一手；
// 玩家也可点「下一手」立即继续。9 人桌逐行读完 投入/赢得/盈亏约需这几秒，别调太短。
// 单手结算单停留时长：结算单现在带各家底牌与公共牌，要给玩家时间看完再自动开下一手。
const HAND_END_DELAY_MS = 8000;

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
    this.sb = this.sngMode ? 15 : 10;
    this.bb = this.sngMode ? 30 : 20;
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
    this.sb = Number(restore.sb) || this.sb;
    this.bb = Number(restore.bb) || this.bb;
    this.buyTotal = Number(restore.buyTotal) || this.buyIn;
    if (restore.blindSec != null) {
      // SNG 涨盲间隔按存档恢复（非 SNG 始终为 0）；下限 30 秒，与 onEnter 口径一致。
      this.blindSec = this.sngMode ? Math.max(30, Number(restore.blindSec) || SNG_BLIND_SEC) : 0;
    }
    if (typeof restore.winStreak === 'number' && restore.winStreak > 0) this.winStreak = restore.winStreak;
  }

  /**
   * SNG 赛制状态恢复（startGame 之后调用）。
   * startGame 开头会把 sngPlaces/sngNextPlace/sngPlacement 重置回初始值，
   * 所以这些字段必须在 startGame 之后覆盖回来。sngBlindAt 按存档的剩余
   * 涨盲毫秒数反推：存档时刻 = sngBlindAt + blindSec*1000 - sngBlindLeftMs。
   *
   * 已淘汰座位的 sngPlaces 必须恢复，否则 _startHand → _sngDetectEliminations
   * 会在 startHand 里把 stack<=0 的座位按「sngNextPlace = players.length」重新
   * 记一遍名次（名次倒着发），覆盖掉存档里的真实淘汰顺序。恢复后 sngNextPlace
   * 已落在已淘汰名次的下界，_sngDetectEliminations 对已记名次的座位跳过，
   * 不会重复记。
   */
  _applyRestoreSng(restore) {
    if (!this.sngMode || !restore) return;
    if (restore.sngPlaces && typeof restore.sngPlaces === 'object') {
      this.sngPlaces = Object.assign({}, restore.sngPlaces);
    }
    if (Number(restore.sngNextPlace) > 0) this.sngNextPlace = Number(restore.sngNextPlace);
    const lv = Number(restore.sngBlindLevel);
    if (lv > 0) this.sngBlindLevel = lv;
    if (this.sngPlaces[0] != null) this.sngPlacement = this.sngPlaces[0];
    const leftMs = Math.max(0, Number(restore.sngBlindLeftMs) || 0);
    if (this.blindSec > 0) {
      // 反推 sngBlindAt 使得下一次到点 ≈ 现在加上剩余时长
      this.sngBlindAt = Date.now() - (this.blindSec * 1000 - leftMs);
    }
  }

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
  }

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
  }

  /** 房主广播 seq：自增且不回退（取 Date.now 与 _pubSeq+1 的较大者），保证好友端按 seq 排序稳定。 */
  _nextSeq() {
    this._pubSeq = Math.max(Date.now(), (this._pubSeq || 0) + 1);
    return this._pubSeq;
  }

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
  }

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
   * 好友房「在座」座位表：我 + 真人座位 + 房主加进来的机器人（占座位 1..bots）。
   * 空房默认 bots=0，所以只有真正入座的人参与发牌。
   */
  _activeSeats(humanSeats) {
    const out = { 0: true };
    const hs = humanSeats || {};
    Object.keys(hs).forEach(k => { if (hs[k] && Number(k) < this.seatCount) out[Number(k)] = true; });
    for (let i = 1; i <= this.bots && i < this.seatCount; i++) out[i] = true;
    return out;
  }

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
  }

  _startSyncLoop() {
    if (this.syncTimer) return;
    this.lastSeq = 0;          // 房主广播 seq 上一帧值（0 = 首帧必判变化）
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
    const humanSeats = { 0: true };
    const names = { 0: this._myName() };
    try {
      const rows = await roomSync.poll(this.room);
      const now = Date.now();
      (rows || []).forEach(row => {
        const s = Number(row.seat);
        if (s > 0 && s < this.seatCount && roomSync.isOnline(row, now)) {
          humanSeats[s] = true;
          names[s] = row.name || ('好友' + s);
        }
      });
    } catch (e) { /* 云端不可用时退回 waitSeats 计数 */ }
    // 云端 poll 失败/尚未落地时，等待室里已合并过的真人行仍是权威线索：把在座真人
    // 补进 humanSeats。否则会出现「闸门按 waitSeats 的人数通过、建局却只把我算在座」
    // ——startHand 报人数不足，普通玩法直接判本桌结束，SNG 则退回等待室白折腾一趟。
    (this.waitSeats || []).forEach(row => {
      const s = Number(row && row.seat);
      if (s > 0 && s < this.seatCount && row.occupied !== false && !row.empty && !row.isBot) {
        humanSeats[s] = true;
        if (!names[s]) names[s] = row.name || ('好友' + s);
      }
    });
    const occupied = this._occupiedCount(humanSeats, this.bots, this.seatCount);
    if (occupied < 2) {
      this.router.toast('至少 2 人才能开始');
      return;
    }
    this.startGame({ humanSeats, names });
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
   * SNG 淘汰记账：遍历座位，对筹码归零且尚未记名次者按 sngNextPlace 从末位倒推
   * 记名次（每淘汰一人播 eliminate 音色 + toast）。纯记账、幂等，不触发终局收尾；
   * 供 _sngDetectEliminations 与 _sngCheckFinalize 共用。
   *
   * 为什么终局收尾前也要先调它：终局手的手结束路径（_onHandEnd → _sngCheckFinalize）
   * 不经过 startHand 的淘汰检测，若只遍历存活者补名次，刚输光的座位 sngPlaces 为空
   * → 结算单兜底成第 1 名、唯一幸存者反被按 sngNextPlace 分到倒数名次（名次倒置）。
   */
  _sngRecordEliminations() {
    if (!this.sngMode || !this.game) return 0;
    let recorded = 0;
    this.game.players.forEach(p => {
      if (p.seat === undefined) return;
      if (p.stack <= 0 && this.sngPlaces[p.seat] === undefined) {
        // 新淘汰者：记当前名次（从末位倒推，下限 2——第 1 名只属于唯一幸存者）。
        const place = Math.max(2, this.sngNextPlace > 0 ? this.sngNextPlace-- : 2);
        this.sngPlaces[p.seat] = place;
        recorded++;
        if (this._restoringSng) return;   // 恢复期间静默记账：不播音效/不弹 toast（forEach 回调返回）
        sfx.play('eliminate');
        this.router.toast((p.name || ('座位' + p.seat)) + ' 被淘汰（第' + place + '名）');
      }
    });
    return recorded;
  }

  /**
   * SNG 淘汰检测：startHand 成功后由 _startHand 调用（引擎已把 stack<=0 座位标
   * folded），先记账再判终局（存活 <=1 由 _sngCheckFinalize 收尾夺冠）。
   * 仅在 mode==='sng' 且本机权威端（非 remoteMode）调用；startGame 前不调。
   */
  _sngDetectEliminations() {
    if (!this.sngMode || !this.game || this.remoteMode) return;
    this._sngRecordEliminations();
    this._sngCheckFinalize();
  }

  /**
   * SNG 终局检测：存活者（stack>0）<=1 时收尾夺冠。
   * 顺序：① 先补记筹码归零但未记名次的座位（终局手的输光者）；② 再给存活者按
   * 筹码降序分配剩余名次（唯一幸存者拿 1）；③ 我的名次写进 sngPlacement；
   * ④ 我夺冠时播 champion + 落 sng_win 高光；⑤ 置 _sngEnding 并收尾结算。
   *
   * 幂等守卫 _sngEnding 放在最前（而非旧实现那样在 champion/高光之后）：终局后
   * 任何重复调用都不再重播 champion、不重复入档 sng_win 高光。
   */
  _sngCheckFinalize() {
    if (!this.sngMode || !this.game || this.remoteMode) return;
    if (this._sngEnding) return;   // 已进入终局收尾，幂等
    // 恢复过程中（名次表尚未由 _applyRestoreSng 装回）不判终局：startGame 的
    // sngNextPlace 已被重置为初始值，此刻终局分配名次会用错号。恢复结束后 onEnter 再补判。
    if (this._restoringSng) return;
    // 先补记终局手输光者：不先记的话唯一幸存者会被分到倒数名次（见 _sngRecordEliminations）。
    this._sngRecordEliminations();
    const alive = this.game.players.filter(p => p.stack > 0);
    if (alive.length > 1) return;   // 尚未终局，不写 sngPlacement
    // 收尾：补齐未被淘汰检测记到的存活者名次（冠军=1，依此类推），按筹码降序分配。
    const survivors = alive.slice().sort((a, b) => b.stack - a.stack);
    let nextPlace = this.sngNextPlace > 0 ? this.sngNextPlace : 1;
    survivors.forEach(p => {
      if (this.sngPlaces[p.seat] === undefined) {
        const place = Math.max(1, nextPlace);
        this.sngPlaces[p.seat] = place;
        if (place > 1 && nextPlace > 1) nextPlace--;
      }
    });
    this.sngNextPlace = Math.max(1, nextPlace);
    // 我的名次：sngPlaces[0]（我=seat 0）——补记后必已写入（输光=淘汰名次，存活=分配名次）
    this.sngPlacement = this.sngPlaces[0] != null ? this.sngPlaces[0] : 1;
    // 我夺冠：播 champion + 落 sng_win 高光（幂等，失败 try/catch 忽略）。
    // 一手只存一条高光：若 _onHandEnd 已因本手牌力（四条/连胜/或 sngWin=true
    // 落过 sng_win）入档，_highlightHandNo === game.handNo，这里跳过重复入档，
    // 并保留 _onHandEnd 设的 this.highlight（四条等牌力高光不被 sng_win 覆盖）。
    if (this.sngPlacement === 1) {
      sfx.play('champion');
      try {
        if (this._highlightHandNo !== this.game.handNo) {
          highlightStore.addHighlight(this.game, 0, this.mode, 'sng_win', this.winStreak);
          this._highlightHandNo = this.game.handNo;
          this.highlight = { type: 'sng_win', text: highlights.label('sng_win', this.winStreak) };
        }
        // 本手已存过（四条/连胜/sng_win）：保留 _onHandEnd 设的 highlight，不覆盖
      } catch (e) { /* 高光是锦上添花，不影响结算 */ }
    }
    this._sngEnding = true;
    this._onMatchEnd();
  }

  /**
   * SNG 涨盲封顶：与旧 CLAUDE.md 的 bbCapOf = max(初始bb, min(初始bb×16, buyIn/2)) 对齐。
   * 初始大盲 30、买入 2000：min(30×16=480, 2000/2=1000)=480，max(30, 480)=480。
   * 到顶后盲注不再翻倍，SB/BB 维持 240/480，避免筹码量级失控（无限涨盲会让单手
   * 盲注超过全桌筹码，破坏淘汰赛的渐进结构）。
   */
  sngBlindCap() {
    const startBb = 30;
    const mult = 16;
    return Math.max(startBb, Math.min(startBb * mult, this.buyIn / 2));
  }

  /**
   * SNG 名次兜底补齐：极端收尾路径（startHand 失败 / 站起致开局人数不足等）下
   * 仍有未记名次的座位时，按当前筹码降序从 sngNextPlace 分配剩余名次。正常终局
   * 所有座位已在 _sngCheckFinalize 记完，本函数为空操作。保证结算单名次不重复。
   */
  _sngFillMissingPlaces() {
    if (!this.sngMode || !this.game) return;
    const unplaced = this.game.players
      .filter(p => p.seat !== undefined && this.sngPlaces[p.seat] === undefined)
      .sort((a, b) => b.stack - a.stack);
    if (!unplaced.length) return;
    let nextPlace = this.sngNextPlace > 0 ? this.sngNextPlace : unplaced.length;
    unplaced.forEach(p => {
      this.sngPlaces[p.seat] = Math.max(1, nextPlace);
      if (nextPlace > 1) nextPlace--;
    });
    this.sngNextPlace = Math.max(1, nextPlace);
  }

  _onMatchEnd() {
    // 幂等：已生成 summary 则不重复（restart 后 summary=null 才可再次触发）。
    if (this.phase === 'result' && this.summary) return;
    // 清掉本局残留的 AI 调度与「下一手」定时器：结算面板要静态展示到玩家操作。
    // timers 数组保留对应 id 不影响（_clearTimers 会一并清，这里只单独清槽位指针）。
    if (this.aiTimer) { clearTimeout(this.aiTimer); this.aiTimer = null; }
    if (this.nextTimer) { clearTimeout(this.nextTimer); this.nextTimer = null; }
    this.nextHandAt = 0;
    this.phase = 'result';
    // SNG：先兜底补齐未记名次座位（极端路径：startHand 失败 / 站起致开局人数不足），
    // 并把我的名次从 sngPlaces 回填 sngPlacement，再生成 summary——否则摘要里的
    // placement 会取到兜底 1，与结算单/存档口径不一致。
    if (this.sngMode && this.game) {
      this._sngFillMissingPlaces();
      if (this.sngPlaces[0] != null) this.sngPlacement = this.sngPlaces[0];
    }
    this.sngPlacement = this.sngPlacement || 1;
    this.summary = this._buildSummary();
    // SNG 结算单落本地存档（幂等：_sngSaved 标记，restart 复位）。
    // 记录结构与 profile.js（战绩页「最近 SNG」）兼容，含 legacy 字段供复盘页回看。
    if (this.sngMode && !this._sngSaved && this.game) {
      const g = this.game;
      const myPlace = this.sngPlacement;
      const meP = g.seatOf(0);
      const myStack = meP ? meP.stack : 0;
      const myNet = myStack - this.buyIn;
      const rows = g.players.map(p => ({
        seat: p.seat,
        name: p.name,
        place: this.sngPlaces[p.seat] != null ? this.sngPlaces[p.seat] : 1,
        placeText: '第 ' + (this.sngPlaces[p.seat] != null ? this.sngPlaces[p.seat] : 1) + ' 名',
        buyIn: this.buyIn,
        stack: p.stack,
        net: p.stack - this.buyIn,
        isMe: p.seat === 0,
        left: false
      })).sort((a, b) => a.place - b.place);   // 名次升序：冠军在前
      if (rows.length) {
        try {
          sngStore.save({
            id: 'sng-' + Date.now(),
            ts: Date.now(),
            mode: 'sng',
            handNo: g.handNo,
            title: myPlace === 1 ? 'SNG 结束 · 恭喜夺冠！' : 'SNG 结束 · 淘汰赛结算',
            sub: '共 ' + g.handNo + ' 手 · 按淘汰顺序排名',
            rows,
            myPlace,
            myPlaceText: '第 ' + myPlace + ' 名',
            myNet,
            myNetText: (myNet >= 0 ? '+' : '') + myNet,
            myBuyIn: this.buyIn,
            myStack,
            me: { placement: myPlace, startStack: this.buyIn, endStack: myStack }
          });
          this._sngSaved = true;
        } catch (e) { /* 本地存档失败静默降级，不影响结算 */ }
      }
    }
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
  }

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
  }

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
      this.game.players.forEach(p => {
        if (p.isHuman) {
          humanSeats[p.seat] = true;
          names[p.seat] = p.name;
        }
      });
      if (Object.keys(humanSeats).length) friendSeed = { humanSeats, names };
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
    this.sb = this.sngMode ? 15 : 10;
    this.bb = this.sngMode ? 30 : 20;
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

  /** 长按对手头像 → 本桌读数卡（VPIP / AGG / 风格 / 马脚 + 角色档案） */
  showOpponentCard(seat) {
    // 好友端镜像无本桌统计（stats 不在镜像端累计），长按会拿到空读数卡——直接拦。
    if (this.remoteMode) return null;
    // 单手结算单停留期间（game.result 已出）不弹读数卡：读数卡会盖在结算单上，
    // 且此刻玩家看的是本手结果而非对手马脚；点结算单/遮罩还会被当成「跳下一手」。
    if (this.game && this.game.result) return null;
    if (!this.stats || seat === 0 || !this.game) return null;
    const sum = opponentStats.summarize(this.stats, seat);
    if (!sum) return null;
    const p = this.game.seatOf(seat) || {};
    // 角色档案（仅 ai/sng 的 bot 进 profile，好友房 bot 与真人好友无固定档案）。
    const isAiBot = (this.mode === 'ai' || this.mode === 'sng') && p && !p.isHuman;
    const profile = isAiBot ? botProfiles.profileFor(seat - 1) : null;
    // tell 文案保留 opponentStats 的滚动马脚结论（不能为空，渲染层与测试都依赖）。
    const tellText = opponentStats.tell(this.stats, seat);
    const tellHints = profile ? botProfiles.tellHints(profile) : [];
    // 把角色档案的 tellHints 拼到 tell 后，统一展示在「读人提示」区，避免两处割裂。
    const tell = tellHints.length ? (tellText + '\n· ' + tellHints.join('\n· ')) : tellText;
    // 本手事件统计：只切最后一个 hand_start 之后的事件（analyzeOpponent 不按
    // hand_start 分段，传全量 events 会把上一手甚至上几手的动作累计进来）。
    // 无 hand_start（如首手前/空事件流）返回 null，渲染层跳过本行。
    let oppStats = null;
    try {
      const evs = this.game.events || [];
      let lastStart = -1;
      for (let i = evs.length - 1; i >= 0; i--) {
        if (evs[i] && evs[i].type === 'hand_start') { lastStart = i; break; }
      }
      if (lastStart >= 0) oppStats = styleAnalyzer.analyzeOpponent(evs.slice(lastStart), seat);
    } catch (e) { /* 静默降级 */ }
    this.oppCard = {
      seat,
      name: p.name || ('座位' + seat),
      stack: p.stack,
      sum,
      tell,
      // 角色档案扩展字段（渲染层 renderOppCard 用，缺失时降级展示本桌读数）。
      trait: profile ? profile.trait : '',
      desc: profile ? profile.desc : '真人好友 · 无固定角色档案',
      styleBars: tableView.buildStyleBars(p.style),
      tellHints,
      oppStats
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
    // 补码仅 AI 桌开放：SNG 是固定 2000 筹码的淘汰赛，补码会破坏筹码守恒与
    // 淘汰名次（输光却还能补回 2000 续命）；好友房的补筹走云端动作通道（未实现）。
    const canRebuy = !!me && this.mode === 'ai' && me.stack < this.buyIn;
    const labels = ['牌桌设置'];
    const picks = [() => openTableSettings(this.router, cfg => {
      this.fourColor = cfg.fourColor !== false;
      this.animation = cfg.animation !== false;
      this.router.toast('设置已保存');
    })];
    // 站起/坐下仅 AI 桌与好友房房主开放：SNG 是固定 2000 筹码的淘汰赛，站起会让
    // 下一手 startHand 因可行动人数不足而 game.over，被误判成终局（且观战者筹码
    // 未清零却拿名次）。好友端同样不开放（权威端不知情）。
    if (!this.sngMode && (this.mode === 'ai' || (this.mode === 'friend' && this.host))) {
      labels.push(this.sittingOut ? '坐下继续打' : '站起观战');
      picks.push(() => this.toggleSitOut());
    }
    if (canRebuy) {
      labels.push('补码到 ' + Math.round(this.buyIn / 100) * 100);
      picks.push(() => this.rebuy());
    }
    labels.push('离开牌桌');
    // 好友房走 beforeBack（保留「确认是否离开」弹窗后 leaveRoom→_exitToHome）；
    // 其余模式（AI/SNG）直接 back 回上一场景（首页 / 等待室）。
    picks.push(() => {
      if (this.mode === 'friend' && !this.destroyed) this.beforeBack();
      else this.router.back();
    });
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
    if (this.sngMode) return;   // SNG 淘汰赛不可站起（口径同步 openSettings）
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

  /** 补码：把筹码补回买入额，并累计本桌买入（结算摘要的盈亏口径）。仅 AI 桌开放 */
  rebuy() {
    if (this.mode !== 'ai') return 0;   // SNG 淘汰赛/好友房不补码（口径同 openSettings.canRebuy）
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
    // 收到对手/AI 气泡播轻短「啵」；自己发的不响，且 400ms 限流防连发叠音
    if (seat !== 0) {
      const now = Date.now();
      if (!this._chatSfxAt || now - this._chatSfxAt > 400) {
        this._chatSfxAt = now;
        sfx.play('chat');
      }
    }
  }

  /**
   * 分享本桌战绩。小游戏只能用 wx.shareAppMessage（没有小程序的
   * onShareTimeline 朋友圈 API——这是平台能力差异，不是没做）。
   */
  shareResult() {
    const s = this.summary || this._buildSummary();
    if (!s) return;
    // 三档文案：赢用「赢了 N」、打平用「N 手打平」、亏用「盈亏 N 来一局」。
    // 旧实现 net>=0 一律用赢文案，net=0 时显示「赢了 0 筹码」很别扭。
    const title = s.net > 0
      ? `我在「概率与博弈」赢了 ${s.net} 筹码（${s.hands} 手 · ${s.style}）`
      : (s.net === 0
        ? `「概率与博弈」：${s.hands} 手打平（${s.style}），来一局？`
        : `「概率与博弈」：${s.hands} 手，盈亏 ${s.net}（${s.style}），来一局？`);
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
  }

  async removeBot() {
    if (!this.host || this.bots <= 0) return;
    this.bots--;
    this._buildWaitSeats();
    this._lastWaitFp = null;
    const st = this._waitState();
    await roomSync.publishState(this.room, st)
      .catch(e => console.error('[table] 更新机器人失败', e && e.message));
  }

  async leaveRoom() {
    // 主动离房标记：leaveRoom → _exitToHome 会再次进 beforeBack()，若不加这个
    // 闸门，「离开房间」确认框会无限重弹、永远退不出去（离房链是 back 里套 back）。
    this.leaving = true;
    this._clearTimers();
    try { await roomSync.leave(this.room); } catch (e) { console.error('[table] 离房失败', e && e.message); }
    this._exitToHome();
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

    // SNG 涨盲：每 blindSec 秒大盲翻倍，封顶 sngBlindCap()（=max(初始bb, min(初始bb×16, buyIn/2))），
    // 小盲跟随大盲的一半。旧实现把 cap 直接赋给 bb（30 → 480，SB/BB 变成 1:16），
    // 小盲只翻倍追不上，越到后期 SB 越接近 BB，2026-12-30 修正为等比递进；
    // 2026-12-31 再加 sngBlindCapped 标记，到顶后只 toast 一次、不再每周期重复提示。
    // 好友房 SNG 由房主端跑这段（房主权威），盲注随快照广播给好友端。
    if (this.sngMode && !this.remoteMode && this.blindSec > 0 && !this.sngBlindCapped &&
        Date.now() - this.sngBlindAt >= this.blindSec * 1000) {
      this.sngBlindAt = Date.now();
      const cap = this.sngBlindCap();
      const nextBb = Math.min(cap, this.bb * 2);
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
        if (this.bb >= cap) {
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

module.exports = { TableScene };
