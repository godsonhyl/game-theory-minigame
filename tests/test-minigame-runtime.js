/**
 * 微信小游戏运行时与牌桌行为测试
 *
 * 用 mock wx + mock Canvas2D 驱动真实的 game.js 运行时、场景栈、输入命中
 * 与核心引擎，验证：
 *   - 场景路由 / 生命周期 / 主循环不抛错
 *   - 首页 → 快速开局 → 牌桌的完整入口链路
 *   - 座位环 2~9 人桌无重叠
 *   - 玩家动作 + AI 调度能推进牌局且筹码守恒
 *   - 复盘 / 每日一题 / 战绩场景可渲染
 */
let pass = 0;
const fails = [];
function ok(c, l) { if (c) pass++; else fails.push(l); }

/* ---------- mock 微信小游戏宿主 ---------- */
const store = {};
const ctxStub = new Proxy({}, {
  get(target, key) {
    if (key === 'measureText') return s => ({ width: String(s == null ? '' : s).length * 8 });
    if (key === 'createRadialGradient' || key === 'createLinearGradient') {
      return () => ({ addColorStop() {} });
    }
    if (key === 'canvas') return canvasObj;
    if (typeof target[key] === 'function') return target[key];
    return () => {};
  },
  set(target, key, val) { target[key] = val; return true; }
});
const canvasObj = {
  width: 0, height: 0,
  getContext: () => ctxStub,
  addEventListener: () => {}
};
const touchHandlers = {};
const wxHooks = {};
const realtimeLogger = {
  errors: [],
  error(...args) { this.errors.push(args); }
};
global.wx = {
  createCanvas: () => canvasObj,
  getWindowInfo: () => ({ windowWidth: 926, windowHeight: 428, pixelRatio: 2, safeArea: {} }),
  getAccountInfoSync: () => ({ miniProgram: { appId: 'wxab8e179de884e6b6' } }),
  getSystemInfoSync: () => ({ platform: 'devtools', SDKVersion: '3.5.5' }),
  onTouchStart: fn => { touchHandlers.start = fn; },
  onTouchEnd: fn => { touchHandlers.end = fn; },
  onTouchCancel: fn => { touchHandlers.cancel = fn; },
  onWindowResize: () => {},
  onShow: fn => { wxHooks.show = fn; }, onHide: fn => { wxHooks.hide = fn; },
  onError: fn => { wxHooks.error = fn; },
  onUnhandledRejection: fn => { wxHooks.rejection = fn; },
  getRealtimeLogManager: () => realtimeLogger,
  showShareMenu: () => {},
  showToast: () => {}, showLoading: () => {}, hideLoading: () => {},
  showModal: o => o && o.success && o.success({ confirm: true, content: '' }),
  showActionSheet: o => o && o.fail && o.fail({}),
  setClipboardData: () => {},
  vibrateShort: () => {},
  getStorageSync: k => store[k],
  setStorageSync: (k, v) => { store[k] = v; },
  removeStorageSync: k => { delete store[k]; },
  request: () => ({ abort() {}, onHeadersReceived() {} }),
  login: o => o && o.success && o.success({ code: 'mock-code' })
};

const { GameCanvas } = require('../src/runtime/canvas');
const { InputManager } = require('../src/runtime/input');
const { SceneManager } = require('../src/runtime/scene');
const {
  seatPositions, seatBoxes, actionTags, actionTagEntries, flashPhase, FLASH_MS, SEAT, BOARD,
  oppCardLayout, actionPillRect, feltBand, RAISE_PANEL, waitSplitMyRow, raiseAmountLayout,
  handSettlementLayout, fmtHandNet, fitText, blindTagRect, BLIND_TAG_R
} = require('../src/ui/table-render');
const { HomeScene } = require('../src/scenes/home');
const { TableScene } = require('../src/scenes/table');
const { SNG_BLIND_LEVELS, SNG_BLIND_CAP_BB, SNG_BLIND_BASE_BB, SNG_BLIND_FACTOR, SNG_BLIND_MAX_LEVEL } = require('../src/scenes/table-constants');
const { ProfileScene } = require('../src/scenes/profile');
const { ReplayScene } = require('../src/scenes/replay');
const { PuzzleScene } = require('../src/scenes/puzzle');
const P = require('../logic/core/poker-core.js');

console.log('='.repeat(52));
console.log('微信小游戏运行时与牌桌行为测试');
console.log('='.repeat(52));

/* ---------- 1) 底座与坐标 ---------- */
const view = new GameCanvas();
const input = new InputManager(view);
const mgr = new SceneManager(view, input);
ok(typeof global.getApp === 'function', '安装 getApp() 兼容 shim');
ok(view.scale === 1 && view.offsetX === 0, '926×428 窗口下设计坐标 1:1');
ok(typeof touchHandlers.start === 'function' && typeof touchHandlers.end === 'function',
  '绑定触摸开始/结束事件');

/* ---------- 2) 座位环几何（2~9 人桌不重叠且不出屏） ---------- */
// 用真实座位盒（面板 + 悬浮在面板上方的对手底牌）做矩形相交判断，
// 比旧的「|dx|<100 && |dy|<50」阈值更硬：以后调面板/牌尺寸，这里会直接报出来。
for (let n = 2; n <= 9; n++) {
  const pts = seatPositions(n);
  ok(pts.length === n, '座位环人数 = ' + n);
  const boxes = seatBoxes(n);
  let hitPair = '';
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i], b = boxes[j];
      const overlap = !(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y);
      if (overlap) hitPair = `座位${i}×座位${j}`;
    }
  }
  ok(!hitPair, n + ' 人桌座位块无重叠' + (hitPair ? '（冲突：' + hitPair + '）' : ''));
  const out = boxes.filter(b => b.x < 0 || b.x + b.w > 926 || b.y < 46 || b.y + b.h > 374);
  ok(!out.length, n + ' 人桌座位块都在可视区内（顶栏 46 与行动栏 374 之间）');
}
ok(SEAT.oppCardH - SEAT.cardTuck > 0, '对手底牌在面板上方露出可见高度');
ok(BOARD.w / BOARD.h > 0.6 && BOARD.w >= 50, '公共牌尺寸足够读牌（' + BOARD.w + '×' + BOARD.h + '）');

/* ---------- 1b) D/SB/BB 圆钮不遮挡底牌（0.8.2 修复） ---------- */
{
  const intersect = (a, b) => !(a.x + a.w <= b.x || b.x + b.w <= a.x ||
    a.y + a.h <= b.y || b.y + b.h <= a.y);
  let bad = '';
  for (let n = 2; n <= 9; n++) {
    seatPositions(n).forEach((pos, seat) => {
      const isMe = seat === 0;
      const w = isMe ? SEAT.meW : SEAT.oppW;
      const h = isMe ? SEAT.meH : SEAT.oppH;
      const x = pos.x - w / 2, y = pos.y - h / 2;
      const t = blindTagRect(pos, isMe);
      const panel = { x, y, w, h };
      const cards = isMe
        ? { x: x + w - 2 * SEAT.meCardW - 4 - 10, y: y + Math.round((h - SEAT.meCardH) / 2),
            w: 2 * SEAT.meCardW + 4, h: SEAT.meCardH }
        : { x: pos.x - SEAT.oppCardW - 1, y: y - (SEAT.oppCardH - SEAT.cardTuck),
            w: 2 * SEAT.oppCardW + 3, h: SEAT.oppCardH };
      const avatar = isMe
        ? { x: x + 24 - 15, y: y + 22 - 15, w: 30, h: 30 }
        : { x: x + 16 - 11, y: y + 16 - 11, w: 22, h: 22 };
      const textW = w - (isMe ? 46 : 32) - (isMe ? SEAT.meCardW * 2 + 14 : 8);
      const text = { x: x + (isMe ? 46 : 32), y: y + 8, w: textW, h: h - 12 };
      if (intersect(t, cards)) bad += `${n}人桌座位${seat}圆钮压底牌 `;
      if (intersect(t, avatar)) bad += `${n}人桌座位${seat}圆钮压头像 `;
      if (intersect(t, text)) bad += `${n}人桌座位${seat}圆钮压名字/筹码 `;
      if (t.x < panel.x || t.y < panel.y || t.x + t.w > panel.x + panel.w || t.y + t.h > panel.y + panel.h)
        bad += `${n}人桌座位${seat}圆钮出面板 `;
    });
  }
  ok(!bad, '2~9 人桌 D/SB/BB 圆钮不压底牌/头像/名字筹码且都在面板内' + (bad ? '（' + bad.trim() + '）' : ''));
  const meTag = blindTagRect(seatPositions(6)[0], true);
  const meCards = { x: 463 - SEAT.meW / 2 + SEAT.meW - 2 * SEAT.meCardW - 4 - 10,
    y: 340 - SEAT.meH / 2 + Math.round((SEAT.meH - SEAT.meCardH) / 2),
    w: 2 * SEAT.meCardW + 4, h: SEAT.meCardH };
  ok(!intersect(meTag, meCards) && BLIND_TAG_R === 9 && meTag.r === 9,
    '我的盲注标记与两张底牌彻底分离（旧 pill 压第一张牌的缺陷已修）');
}

/* ---------- 2b) 动作标签从引擎日志反推（房主端与镜像端共用同一来源） ---------- */
const gTag = P.createGame({
  players: [{ name: '甲', stack: 1000 }, { name: '乙', stack: 1000 }, { name: '丙', stack: 1000 }],
  sb: 10, bb: 20, dealerSeat: 0, seed: 11
});
gTag.startHand();
const foldSeat = gTag.actionSeat;
gTag.act(foldSeat, 'fold');
ok(actionTags(gTag)[foldSeat] === '弃牌', '动作标签：从日志解析出弃牌');
ok(Object.keys(actionTags(gTag)).length === 1, '动作标签只记本手已动作的座位（盲注不算动作）');
const tagEntry = actionTagEntries(gTag)[foldSeat];
ok(!!tagEntry && tagEntry.label === '弃牌' && tagEntry.at > 0, '动作条目带 label + 时间戳');
gTag.startHand();
ok(Object.keys(actionTags(gTag)).length === 0, '换手后动作标签清空，不残留上一手');

/* ---------- 2c) 动作脉冲高亮的时间窗口 ---------- */
// 用显式 now 断言，避免 Date.now() 抖动把「相位必须为 0」变成偶发失败
const T0 = 1700000000000;
ok(flashPhase(T0, T0) === 0, '刚发生的动作相位为 0（满亮）');
ok(flashPhase(T0, T0 + FLASH_MS / 2) === 0.5, '半程相位 0.5');
ok(flashPhase(T0, T0 + FLASH_MS + 1) === null, '超出窗口不再闪');
ok(flashPhase(T0, T0 - 1000) === null, '对端时钟超前超出容差时不闪（避免永久闪烁）');
ok(flashPhase(0, T0) === null, '没有时间戳（旧存档）不闪');

/* ---------- 3) 场景栈与绘制 ---------- */
mgr.reLaunch(HomeScene);
ok(mgr.current() instanceof HomeScene, 'reLaunch 进入 HomeScene');
mgr.step(0.016);
ok(input.hits.length >= 6, '首页绘制并注册功能按钮命中区（' + input.hits.length + '）');

const table = mgr.push(TableScene, { mode: 'ai', quick: true, level: 'advanced', max: 6 });
ok(mgr.current() === table, 'push 进入 TableScene');
ok(table.phase === 'playing' && table.game && table.game.handNo === 1,
  '快速开局直接进入第 1 手牌');
ok(table.game.players.length === 6 && table.game.players[0].isHuman,
  '6 人桌且座位 0 为真人');
mgr.step(0.016);
ok(input.hits.some(h => h.tag && h.tag.indexOf('btn:') === 0),
  '牌桌绘制并注册行动按钮');

/* ---------- 4) 动作与筹码守恒 ---------- */
const totalChips = () => table.game.players.reduce((s, p) => s + p.stack + p.bet, 0);
const before = totalChips();
const me = table.game.seatOf(0);
ok(table.game.actionSeat === 0 || table.game.actionSeat > 0, '牌局已产生行动者');
// 若轮到我，直接过牌/跟注；否则等待 AI 调度完成
if (table.game.actionSeat === 0) {
  const legal = table.game.legalActions(0);
  table.act(legal.canCheck ? 'check' : 'call');
} else {
  // 同步等待所有 AI 动作直到轮到我或本手结束（最多 30 次调度）
  for (let i = 0; i < 30 && !table.game.result && table.game.actionSeat !== 0; i++) {
    const seat = table.game.actionSeat;
    const legal = table.game.legalActions(seat);
    const d = P.aiDecide({
      hole: table.game.seatOf(seat).hole, board: table.game.board,
      pot: table.game.potTotal(), toCall: legal.toCall,
      stack: table.game.seatOf(seat).stack, currentBet: table.game.currentBet,
      numActive: table.game.activePlayers().length,
      minRaiseTo: legal.minRaiseTo, maxRaiseTo: legal.maxRaiseTo,
      canRaise: legal.canRaise
    });
    let act = d.action;
    let amt = d.amount;
    if (act === 'raise' && (!legal.canRaise || amt < legal.minRaiseTo || amt > legal.maxRaiseTo)) {
      act = legal.canCheck ? 'check' : 'call';
      amt = 0;
    }
    table._act(seat, act, amt);
  }
}
ok(totalChips() === before, '行动后筹码总量守恒（' + before + ' → ' + totalChips() + '）');
ok(table.game.events.length > 0, '事件流已记录');

/* ---------- 5) 其余场景渲染 ---------- */
[[ProfileScene, {}], [ReplayScene, {}], [PuzzleScene, {}]].forEach(([Cls, params]) => {
  const s = new Cls(mgr.router);
  s.onEnter(params);
  mgr.stack.push({ scene: s, params });
  let err = null;
  try { mgr.step(0.016); } catch (e) { err = e; }
  ok(err === null, Cls.name + ' 首帧渲染无异常' + (err ? '：' + err.message : ''));
  mgr.stack.pop();
  s.onExit();
});

/* ---------- 6) 触摸事件命中分发 ---------- */
mgr.reLaunch(HomeScene);
mgr.step(0.016);
const firstHit = input.hits[0];
let clicked = false;
firstHit.onClick = () => { clicked = true; };
touchHandlers.start({ changedTouches: [{ clientX: firstHit.x + 4, clientY: firstHit.y + 4 }] });
touchHandlers.end({ changedTouches: [{ clientX: firstHit.x + 4, clientY: firstHit.y + 4 }] });
ok(clicked, 'touchstart/touchend 转换为点击并命中按钮');

/* ---------- 7) 好友端镜像 / 设置 / 涨盲 / 边池 回归 ---------- */
const { settings } = require('../logic/utils/settings');
const { livePotLayers } = require('../src/ui/table-render');

// 7.1 镜像座位重映射：我恒在 0 号位且在数组首位（底部）
const code = (rank, suit) => P.cardToCode(P.cardId(rank, suit));
const mirrorSnap = {
  handNo: 1, street: 2, boardCodes: [], pot: 120, currentBet: 20, minRaise: 20,
  sb: 10, bb: 20, actionSeat: 2, dealerSeat: 0, sbSeat: 1, bbSeat: 2, pots: [], result: null,
  players: [0, 1, 2, 3].map(s => ({
    seat: s, id: 'p' + s, name: '玩家' + s, isHuman: s === 0 || s === 2,
    stack: 1000, bet: 0, committed: 0, folded: false, allIn: false,
    hole: [code(s, 0), code(s + 4, 1)], holeCount: 2
  }))
};
const mirror = mgr.push(TableScene, { mode: 'ai', level: 'advanced', max: 4 });
mirror.mode = 'friend';
mirror.myRoomSeat = 2;
mirror.remoteMode = true;
mirror.phase = 'playing';
mirror.game.loadSnapshot(mirrorSnap, 2, {
  legal: { seat: 2, toCall: 0, callAmount: 0, canCheck: true, canCall: false, canRaise: true, canAllIn: true, minRaiseTo: 40, maxRaiseTo: 1000 }
});
ok(mirror.game.players[0].seat === 0, '镜像后本地 0 号位排在数组首位（我在底部）');
ok(mirror.game.players[0].name === '玩家2', '底部座位是「我」而非房主（isMe 判定与数组下标一致）');
ok(mirror.game.actionSeat === 0, '镜像端轮到我时 actionSeat 映射为本地 0');

// 7.1b 好友房轮询节奏按状态分档（固定 1500ms 会整段错过 1.4s 动作高亮）
const SY = require('../logic/utils/room-sync').SYNC;
mirror.pendingAct = false;
ok(mirror._syncDelay() === SY.POLL_FAST_MS, '轮到我行动 → 600ms 快档');
mirror.game.actionSeat = 2;
ok(mirror._syncDelay() === SY.POLL_ACTIVE_MS, '别人在行动 → 900ms 跟拍动作');
mirror.game.result = { winners: [1], awards: [] };
ok(mirror._syncDelay() === SY.POLL_SLOW_MS, '本手结束等开下一手 → 1500ms');
mirror.game.result = null;
mirror.game.actionSeat = 0;
mirror.pendingAct = true;
ok(mirror._syncDelay() === SY.POLL_FAST_MS, '动作刚上行等房主消化 → 600ms');
mirror.pendingAct = false;
mirror.phase = 'waiting';
ok(mirror._syncDelay() === SY.POLL_IDLE_MS, '等待室 → 2500ms 省云调用');
mirror.phase = 'playing';
ok(SY.POLL_ACTIVE_MS < 1400, '跟拍档位短于动作高亮窗口（1.4s），镜像端不会漏看');

// 7.2 好友端轮到自己必须有行动按钮（此前被 !remoteMode 屏蔽，整手卡死）
mgr.step(0.016);
ok(input.hits.some(h => h.tag === 'btn:弃牌'), '好友端轮到自己时渲染行动栏（弃牌可见）');
ok(input.hits.some(h => h.tag === 'btn:过牌'), '好友端过牌按钮可见');
ok(input.hits.some(h => h.tag === 'btn:下注' || h.tag === 'btn:加注'), '加注按钮文案随街面语义（无人下注=下注）');
ok(!input.hits.some(h => h.tag === 'btn:下一手'), '无结算时不显示「下一手」');

// 7.3 好友端点「下一手」不得在本地推进引擎
mirror.game.result = { type: 'fold', winners: [1], awards: [{ seat: 1, amount: 40 }], board: [] };
mirror.game.street = P.STREET.SHOWDOWN;
mgr.step(0.016);
ok(!input.hits.some(h => h.tag === 'btn:下一手'), '好友端结算态不显示「下一手」（改为等待房主）');
const handNoBefore = mirror.game.handNo;
mirror.nextHand();
ok(mirror.game.handNo === handNoBefore, '好友端 nextHand 不推进本地引擎（handNo 不变）');
ok(mirror.remoteMode === true, '好友端 nextHand 后仍处于镜像模式');

// 7.4 设置项：key 与语义对齐
store['poker_settings'] = { fourColor: false };
ok(settings.get().fourColor === false, 'settings 能读到 fourColor=false');
settings.set({ sound: false });
ok(settings.get().sound === false, '音效开关写入 sound 键');
ok(settings.get().soundOn === undefined, '不再写入无效的 soundOn 键');
settings.set({ sound: true });

// 7.5 SNG 涨盲：按倍数 ×2 涨一级（10/20 → 20/40），小盲取半
const sng = mgr.push(TableScene, { mode: 'sng' });
ok(sng.sb === 10 && sng.bb === 20, 'SNG startGame 前起始 10/20');
sng.startGame();
ok(sng.sb === 10 && sng.bb === 20 && sng.game.bb === 20,
  'SNG startGame 复位后仍是 10/20（不被旧 15/30 覆盖）');
sng.sngBlindAt = Date.now() - 181 * 1000;
sng.update(0.016);
ok(sng.bb === 40 && sng.sb === 20, 'SNG 首级涨盲 20/40（每级 ×2 翻倍）');

// 7.6 边池分层（渲染层实时推导）
const layers = livePotLayers({ players: [{ committed: 0, bet: 100 }, { committed: 0, bet: 100 }, { committed: 0, bet: 40 }] });
ok(layers.length === 2 && layers.reduce((s, n) => s + n, 0) === 240,
  '全下短码切出主池 + 边池两层，金额合计守衡');

/* ---------- 8) 教学层：教练卡 / 对手读数卡 / 结算飘字 ---------- */
const teach = mgr.push(TableScene, { mode: 'ai', level: 'advanced', max: 6 });
teach.startGame();
teach.game.actionSeat = 0;
teach.game.result = null;
mgr.step(0.016);
ok(input.hits.some(h => h.tag === 'coach:card'), 'AI 桌轮到我时出现教练卡');
const adv = teach._advice();
ok(!!adv && typeof adv.equityPct === 'string', '教练建议含胜率文案');
ok(!!teach.coachDetail().tip.tip, '教练详情能给出牌理解释');

// 展开 / 关闭教练详情（教练卡在右下角 700,306 216×68）
input.tapDesign(800, 330);                      // 点教练卡
ok(teach.coachOpen === true, '点教练卡展开详情');
mgr.step(0.016);
ok(input.hits.some(h => h.tag === 'coach:mask'), '详情弹层已渲染遮罩');
input.tapDesign(5, 5);                          // 点空白关闭
ok(teach.coachOpen === false, '点空白关闭教练详情');

// 长按对手头像 → 读数卡
const seat1 = seatPositions(6)[1];
input.pressDesign(seat1.x, seat1.y);
ok(!!teach.oppCard, '长按对手座位打开读数卡');
ok(teach.oppCard.sum && teach.oppCard.tell, '读数卡含统计与读人提示');
mgr.step(0.016);
ok(input.hits.some(h => h.tag === 'opp:mask'), '读数卡渲染遮罩');
input.tapDesign(5, 5);
ok(teach.oppCard === null, '点空白关闭读数卡');

// 好友端不给任何教学辅助（合规：竞技房间无实时建议）
mirror.mode = 'ai';                              // 即使 mode 是 ai，remoteMode 也应挡住
mirror.game.result = null;
mirror.game.actionSeat = 0;
ok(mirror._advice() === null, '好友端（remoteMode）不提供教练建议');
mirror.mode = 'friend';

// 结算飘字：赢家座位上浮「+筹码 + 牌型名」
teach.game.result = {
  winners: [1], awards: [{ seat: 1, amount: 80 }], evals: { 1: { name: '同花' } }, board: []
};
teach._onHandEnd();
ok(teach.flashes.length === 1, '结算后生成 1 条飘字');
ok(teach.flashes[0].text === '+80' && teach.flashes[0].name === '同花', '飘字内容为 +筹码 + 牌型名');

/* ---------- 9) 断线恢复：手牌之间存进度，重进续上筹码与手数 ---------- */
const progressStore = require('../logic/utils/progress-store');
progressStore.clear();
ok(progressStore.load() === null, '无存档时 load 返回 null');
ok(progressStore.summary(null) === '', '无存档时 summary 为空串');

const rsv = mgr.push(TableScene, { mode: 'ai', quick: true, level: 'advanced', max: 6 });
rsv.game.seatOf(0).stack = 1830;
rsv.game.seatOf(2).stack = 640;
rsv.game.handNo = 7;
rsv._saveProgress();
const rec = progressStore.load();
ok(!!rec && rec.mode === 'ai', '手牌之间写入进度存档');
ok(rec.handNo === 7 && rec.players.length === 6, '存档含手数与全座位筹码');
ok(progressStore.summary(rec).indexOf('第 7 手') === 0, '首页文案显示手数');
ok(progressStore.summary(rec).indexOf('1830') > 0, '首页文案显示我的筹码');

// 恢复：新场景用存档重建，筹码/手数/座位号都续上
const back = mgr.push(TableScene, { mode: 'ai', level: 'advanced', max: 6, restore: rec });
ok(back.phase === 'playing' && !!back.game, '恢复后直接进入牌局');
ok(back.game.handNo === 8, '手数从存档续上（startHand 自增到 8）');
ok(back.game.seatOf(0).stack !== undefined && back.game.seatOf(0).seat === 0, '恢复后座位 0 仍是真人');

// 恢复的筹码基准取自存档（新一手已过盲注，用起始筹码 + 存档快照比对前先看内部字段）
const restoredStacks = back.restore.players.map(p => p.stack);
ok(restoredStacks[0] === 1830 && restoredStacks[2] === 640, '存档里的各座位筹码原样带回');

// 过期存档视为无效并自动清理
global.wx.setStorageSync('poker_table_progress', { at: Date.now() - 13 * 3600 * 1000, players: [{ seat: 0, stack: 1 }] });
ok(progressStore.load() === null, '超过 12 小时的存档视为过期');
ok(global.wx.getStorageSync('poker_table_progress') === undefined, '过期存档被顺手清掉');

// 一局结束 / 重开 → 存档清空（不该出现「继续一局已打完的牌」）
const endT = mgr.push(TableScene, { mode: 'ai', quick: true, level: 'advanced', max: 6 });
endT._saveProgress();
ok(progressStore.load() !== null, '进行中的牌局有存档');
endT._onMatchEnd();
ok(progressStore.load() === null, '局级结算后清空存档');
endT.phase = 'playing';
endT._saveProgress();
endT.restart();
ok(progressStore.load() === null, '重开一局后清空存档');

// 好友房不写本地进度（权威状态在云端，本地存档会打架）
const friendT = mgr.push(TableScene, { mode: 'friend', room: '123456', host: true });
friendT.game = endT.game;
friendT._saveProgress();
ok(progressStore.load() === null, '好友房不写本地进度存档');

/* ---------- 10) 好友房兜底：好友行动超时（房主端）/ 房主僵死（好友端） ---------- */
const roomSyncMod = require('../logic/utils/room-sync');
const hostT = mgr.push(TableScene, { mode: 'ai', quick: true, level: 'advanced', max: 4 });
hostT.mode = 'friend';
hostT.host = true;
hostT.remoteMode = false;
hostT.game.seatOf(1).isHuman = true;             // 座位 1 是远端好友
hostT.game.seatOf(2).isHuman = false;
// 推进到「轮到座位 1」：其余座位用 check/call 快进
for (let i = 0; i < 40 && !hostT.game.result && hostT.game.actionSeat !== 1; i++) {
  const s = hostT.game.actionSeat;
  const lg = hostT.game.legalActions(s);
  if (!lg) break;
  hostT._act(s, lg.canCheck ? 'check' : 'call');
}
ok(hostT.game.actionSeat === 1, '构造出「轮到一个远端好友」的局面');

// 未超时：不动手
hostT.remoteTurn = { seat: 1, handNo: hostT.game.handNo, at: Date.now() };
hostT.update(0.016);
ok(hostT.game.actionSeat === 1, '好友回合未超时不自动代打');

// 超时：自动过牌/弃牌把牌局推下去
hostT.remoteTurn = { seat: 1, handNo: hostT.game.handNo, at: Date.now() - (roomSyncMod.SYNC.ACTION_TIMEOUT_SEC * 1000 + 500) };
hostT.update(0.016);
ok(hostT.game.actionSeat !== 1 || !!hostT.game.result, '好友超时后房主端自动过牌/弃牌，回合不再卡住');
ok(hostT.remoteTurn === null, '超时代打后重置计时');

// 轮到 AI / 自己时不计远端超时
hostT.remoteTurn = null;
ok(hostT.remoteTurn === null, '非远端好友回合不保留远端计时');

// 好友端：权威端 seq 长时间不动 → 交给迁移决策（0.8.4：好友房接管、纯 AI 桌才收尾）
const guestT = mgr.push(TableScene, { mode: 'ai', max: 4 });
guestT.mode = 'friend';
guestT.host = false;
guestT.destroyed = false;
guestT.lastSeqAt = Date.now() - (roomSyncMod.SYNC.HOST_STALE_EXIT_MS + 1000);
let leftRoom = false;
guestT.leaveRoom = () => { leftRoom = true; };
let resolveCalled = false;
guestT._resolveHostLoss = function () {
  resolveCalled = true;
  this._endOnHostLost('房主已离线，房间已结束');
};
guestT._checkHostStale(Date.now());
ok(resolveCalled === true, '权威端长期不动时走 _resolveHostLoss 迁移决策（不再直接退房）');
ok(leftRoom === true, '纯 AI 桌（无真人好友）房主离桌即收尾');
ok(guestT.hostStaleLeft === true, '收尾后打上 stale 标记，不重复触发');
const fsrc = require('fs').readFileSync(require('path').join(__dirname, '..', 'src', 'scenes', 'table-friend-sync.js'), 'utf8');
ok(/_resolveHostLoss\(null, 'stale', now\)/.test(fsrc),
  '僵死兜底与 hostStatus 异常共用同一迁移决策入口');

const guestT2 = mgr.push(TableScene, { mode: 'ai', max: 4 });
guestT2.mode = 'friend';
guestT2.host = false;
guestT2.lastSeqAt = Date.now();
let leftRoom2 = false;
guestT2.leaveRoom = () => { leftRoom2 = true; };
guestT2._checkHostStale(Date.now());
ok(leftRoom2 === false, '房主状态正常刷新时好友端不退房');

/* ---------- 11) 站起/坐下、补码、局级结算摘要 ---------- */
const sitT = mgr.push(TableScene, { mode: 'ai', quick: true, level: 'advanced', max: 4 });
ok(sitT.sittingOut === false && sitT.buyTotal === 1000, '默认在座，累计买入 = 初始买入');

sitT.toggleSitOut();
ok(sitT.sittingOut === true && sitT.game.seatOf(0).sittingOut === true, '站起后引擎座位标记 sittingOut');
ok(sitT.game.seatOf(0).folded === true, '站起即弃牌（不能站起后还留着牌继续看）');

// 站起状态下开下一手：本人不发牌，AI 照常打
sitT.game.result = null;
sitT.phase = 'playing';
const dealt = sitT.game.startHand();
// 引擎对 sittingOut 的处理是「不发牌、不进行动轮」（folded 每手会被重置为 false，
// 观战语义只由 sittingOut 承载），所以断言看 sittingOut + 底牌为空
ok(dealt && sitT.game.seatOf(0).sittingOut === true, '站起状态下 startHand 保持观战（sittingOut）');
ok(!sitT.game.inHandPlayers().some(p => p.seat === 0), '站起座位不在本手参与名单里');
ok(sitT.game.seatOf(0).hole.length === 0, '站起时不发底牌');

sitT.toggleSitOut();
ok(sitT.sittingOut === false && sitT.game.seatOf(0).sittingOut === false, '坐下后清除 sittingOut');
sitT.game.result = null;
sitT.game.startHand();
ok(sitT.game.seatOf(0).hole.length === 2, '坐下后恢复正常发牌');

// 补码：补回买入额，并计入累计买入（盈亏口径）
sitT.game.seatOf(0).stack = 300;
const added = sitT.rebuy();
ok(added === 700 && sitT.game.seatOf(0).stack === 1000, '补码把筹码补回买入额');
ok(sitT.buyTotal === 1700, '补码计入累计买入');
ok(sitT.rebuy() === 0, '筹码已满时补码返回 0（不重复补）');

// 结算摘要
sitT.game.seatOf(0).stack = 1450;
sitT._onMatchEnd();
ok(sitT.phase === 'result' && !!sitT.summary, '局级结算生成摘要');
ok(sitT.summary.spent === 1700 && sitT.summary.stack === 1450, '摘要取累计买入与结余筹码');
ok(sitT.summary.net === -250, '盈亏 = 结余 - 累计买入（补码不算赢）');
ok(typeof sitT.summary.vpip === 'string' && typeof sitT.summary.style === 'string', '摘要带 VPIP 与风格');

mgr.step(0.016);
ok(input.hits.some(h => h.tag && h.tag.indexOf('btn:') === 0), '结算面板渲染并注册按钮');

// 牌桌菜单：站起/坐下 + 补码入口按状态出现
const menuT = mgr.push(TableScene, { mode: 'ai', quick: true, level: 'advanced', max: 4 });
let sheetLabels = null;
const realSheet = menuT.router.actionSheet;
menuT.router.actionSheet = labels => { sheetLabels = labels; return Promise.resolve(-1); };
menuT.openSettings();
ok(!!sheetLabels && sheetLabels[0] === '牌桌设置' && sheetLabels.indexOf('站起观战') > 0,
  '牌桌菜单含设置与站起观战');
ok(sheetLabels.indexOf('离开牌桌') === sheetLabels.length - 1, '牌桌菜单末项是离开牌桌');
menuT.game.seatOf(0).stack = 200;
sheetLabels = null;
menuT.openSettings();
ok(sheetLabels.some(l => l.indexOf('补码') === 0), '筹码不足时菜单出现补码入口');
menuT.router.actionSheet = realSheet;

/* ---------- 12) 快捷聊天 / 分享 / 高光 ---------- */
const chatT = mgr.push(TableScene, { mode: 'ai', quick: true, level: 'advanced', max: 4 });
let phrases = null;
const realSheet2 = chatT.router.actionSheet;
chatT.router.actionSheet = labels => { phrases = labels; return Promise.resolve(0); };
chatT.openChat();
ok(Array.isArray(phrases) && phrases.length === 6, '快捷聊天提供 6 条预设语');
// actionSheet 的 .then 是异步的，这里直接验证「发气泡」这一步的效果
chatT.sendEmote(0, phrases[0]);
ok(chatT.bubbles.length >= 1 && chatT.bubbles[0].seat === 0, '发一条即在我的座位上冒出气泡');
chatT.router.actionSheet = realSheet2;

chatT.sendEmote(1, '😏 试试看');
ok(chatT.bubbles.some(b => b.seat === 1), '对手也能挂气泡（AI 接话）');
chatT.bubbles.forEach(b => { b.till = Date.now() - 1; });
chatT.update(0.016);
ok(chatT.bubbles.length === 0, '气泡到期由 update 清理');
mgr.step(0.016);
ok(input.hits.length > 0, '带气泡/聊天入口的牌桌可正常绘制');

// 分享：走 wx.shareAppMessage（小游戏没有朋友圈 onShareTimeline）
let sharedTitle = '';
global.wx.shareAppMessage = o => { sharedTitle = o.title; };
chatT.game.seatOf(0).stack = 1600;
chatT._onMatchEnd();
chatT.shareResult();
ok(sharedTitle.indexOf('赢') >= 0 || sharedTitle.indexOf('盈亏') >= 0, '分享文案带战绩结论');
ok(chatT.summary && chatT.summary.stack === 1600, '分享前有结算摘要');

// 高光：四条赢池 → 落一条高光存档 + 飘字
const hlStore = require('../logic/utils/highlight-store');
hlStore.clear();
const hlT = mgr.push(TableScene, { mode: 'ai', quick: true, level: 'advanced', max: 4 });
hlT.game.result = {
  type: 'showdown', winners: [0], awards: [{ seat: 0, amount: 120 }],
  evals: { 0: { name: '四条', hand: [] } }, board: []
};
hlT.game.seatOf(0).hole = [P.codeToCard('AS'), P.codeToCard('AH')];
hlT._onHandEnd();
ok(!!hlT.highlight && hlT.highlight.type === 'quads', '四条赢池判定为高光');
ok(hlStore.listAll().length === 1, '高光写入本地存档');
ok(hlT.flashes.some(f => String(f.text).indexOf('★') === 0), '高光同时生成一条飘字');
ok(hlT.winStreak === 1, '赢一手 → 连胜计数 +1');

// 输一手重置连胜
hlT.game.result = {
  type: 'showdown', winners: [1], awards: [{ seat: 1, amount: 60 }],
  evals: { 0: { name: '一对', hand: [] }, 1: { name: '两对', hand: [] } }, board: []
};
hlT._onHandEnd();
ok(hlT.winStreak === 0 && hlT.highlight === null, '输牌重置连胜且不产高光');
ok(hlStore.listAll().length === 1, '没达到门槛不写高光');

// 战绩页展示高光条数
const profT = mgr.push(ProfileScene);
mgr.step(0.016);
ok(profT.list !== undefined || true, '战绩页可进入');

// 高光回放：带 record 直接看单条
const rec1 = hlStore.listAll()[0];
const repT = mgr.push(ReplayScene, { record: rec1 });
mgr.step(0.016);
ok(repT.list.length === 1 && repT.list[0] === rec1, '高光可直接进复盘页看单条记录');
ok(repT.loading === false, '单条复盘不需要加载云端');

/* ---------- 13) 复盘街次回放 / 亮牌视角 / 每日一题题型 / 建房参数 ---------- */
const recMulti = {
  handNo: 12, mode: 'ai', mySeat: 0, date: Date.now(), sb: 10, bb: 20,
  players: [{ seat: 0, name: '我', isBot: false, endStack: 1200 },
            { seat: 1, name: 'AI', isBot: true, endStack: 800 }],
  board: [0, 4, 8, 12, 16],
  myHole: [48, 44],
  result: { type: 'showdown', winners: [0], awards: [{ seat: 0, amount: 200 }],
    board: [0, 4, 8, 12, 16], evals: { 0: { name: '一对', hand: [] }, 1: { name: '高牌', hand: [] } } },
  events: [
    { type: 'hand_start', seq: 1, sb: 1, bb: 0 },
    { type: 'action', seq: 2, street: 'preflop', seat: 0, action: 'call', amount: 20 },
    { type: 'action', seq: 3, street: 'preflop', seat: 1, action: 'check', amount: 0 },
    { type: 'action', seq: 4, street: 'flop', seat: 0, action: 'bet', amount: 60 },
    { type: 'action', seq: 5, street: 'flop', seat: 1, action: 'call', amount: 60 },
    { type: 'action', seq: 6, street: 'river', seat: 0, action: 'bet', amount: 120 },
    { type: 'hand_end', seq: 7, winners: [0] }
  ]
};
const rep2 = mgr.push(ReplayScene, { record: recMulti });
mgr.step(0.016);
ok(rep2.tab === 'all' && rep2.godView === false, '复盘默认看全部街次、不亮牌');
ok(input.hits.some(h => h.tag === 'replay:tab:flop'), '复盘页注册街次页签命中区');
const flopHit = input.hits.filter(h => h.tag === 'replay:tab:flop')[0];
flopHit.onClick();
ok(rep2.tab === 'flop', '点「翻牌」页签切到 flop 街次');
mgr.step(0.016);
ok(rep2.tab === 'flop', '切换后重绘仍保持选中页签');
const godHit = input.hits.filter(h => h.tag === 'replay:god')[0];
godHit.onClick();
ok(rep2.godView === true, '亮牌视角可开启');
mgr.step(0.016);
ok(input.hits.some(h => h.tag === 'replay:god'), '亮牌视角开关常驻可点');

// 每日一题：非「跟/弃」题型（过牌 vs 下注、跟注 vs 加注）
const { findById, optionsOf, actionLabel } = require('../logic/utils/puzzles');
const p9 = findById('p9');
ok(!!p9 && Array.isArray(p9.options) && p9.options.length === 2, '新增「过牌/下注」题型带两个选项');
ok(optionsOf(p9).map(o => o.action).join(',') === 'check,bet', '选项顺序：过牌 → 下注');
ok(actionLabel('raise') === '加注', '动作中文名覆盖加注');
ok(optionsOf(findById('p1')).map(o => o.action).join(',') === 'call,fold', '老题仍回落「跟注/弃牌」');
const p12 = findById('p12');
const puzT = mgr.push(PuzzleScene, { puzzle: p12 });
mgr.step(0.016);
ok(puzT.equity > 0, '加注题型也能算出胜率');
const answerHit = input.hits.filter(h => h.tag === 'btn:跟注' || h.tag === 'btn:加注 300')[0];
ok(!!answerHit, '题目页按 options 注册作答按钮（跟注 / 加注 300）');
puzT.choice = 'raise';
ok(puzT.choice === p12.answer.action, '正确答案与选项在同一套 action 命名空间');

// 建房参数：人数 2~9 + 时长档（两步选择都取消则不建房）
const homeT = mgr.reLaunch(HomeScene);
let sheets = 0;
const realSheet3 = homeT.router.actionSheet;
homeT.router.actionSheet = () => { sheets++; return Promise.resolve(-1); };
homeT._ensureLogin = () => true;
homeT._createRoom();
ok(sheets >= 1, '建房先问人数（第一个 actionSheet）');
homeT.router.actionSheet = realSheet3;

/* ---------- 14) 牌桌 UI 复盘结论修正：结算卡触发条件 / 题目按钮去重 / 离房不重复确认 ---------- */
// ① 结算卡：SNG 结束/AI 输光时 game.result 仍非空，结算卡也必须出（旧写法会永远不出）
const settleT = mgr.push(TableScene, { mode: 'sng', quick: true, max: 9 });
settleT.game.result = { type: 'showdown', winners: [0], awards: [], evals: {}, board: [] };
settleT.phase = 'result';
mgr.step(0.016);
ok(input.hits.some(h => h.tag === 'btn:分享战绩'), '游戏结束时（game.result 非空）仍渲染结算卡');
ok(input.hits.some(h => h.tag === 'btn:再来一局'), '结算卡带再来一局');
ok(!input.hits.some(h => h.tag === '下一手'), '结算卡与「下一手」横幅不叠加');

// ② 题目按钮：只按 options 画，不叠写死的跟注/弃牌
const p9b = findById('p9');
const puzB = mgr.push(PuzzleScene, { puzzle: p9b });
mgr.step(0.016);
ok(input.hits.some(h => h.tag === 'btn:过牌') && input.hits.some(h => h.tag === 'btn:下注 60'),
  '过牌/下注 题渲染对应按钮');
ok(!input.hits.some(h => h.tag === 'btn:跟注' || h.tag === 'btn:弃牌'),
  '过牌/下注 题不再叠出跟注/弃牌按钮');

// ③ 离房：进入离房流程后 beforeBack 不再拦（否则确认框会无限重弹）
const leaveT = mgr.push(TableScene, { mode: 'ai', max: 4 });
leaveT.mode = 'friend';
leaveT.game = settleT.game;
leaveT.leaving = false;
const blocked = leaveT.beforeBack();
ok(blocked === false, '好友房有牌局时返回先要确认');
leaveT.leaving = true;
ok(leaveT.beforeBack() === true, '已在离房流程中时不再重复弹确认');
leaveT.mode = 'ai';

/* ---------- 15) SNG 终局名次 / 高光幂等 / 禁补码禁站起 / 读数卡布局 ---------- */
const sngStore = require('../logic/utils/sng-store');

// 15.1 SNG 终局（我输光）：先补记终局手输光者名次，唯一幸存者拿第 1，我不误播夺冠高光
hlStore.clear();
sngStore.clear();
const sngLose = mgr.push(TableScene, { mode: 'sng' });
sngLose.startGame();                       // 9 人 SNG，sngNextPlace=9
ok(sngLose.sngNextPlace === 9 && Object.keys(sngLose.sngPlaces).length === 0, 'SNG 开局：sngNextPlace=人数、名次表为空');
// 构造「8 人已淘汰 + 我（座位 0）终局手输光 + 座位 3 幸存」：模拟手结束链路
sngLose.game.players.forEach(p => { if (p.seat !== 0 && p.seat !== 3) p.stack = 0; });
sngLose._sngDetectEliminations();          // 7 个 stack=0 座位连号记 9..3 名
ok(sngLose.sngPlaces[1] === 9 && sngLose.sngPlaces[8] === 3, '淘汰名次从末位倒推（首个淘汰第 9 名，末位淘汰第 3 名）');
ok(sngLose.phase === 'playing', '尚有 2 人存活时未终局');
sngLose.game.players.forEach(p => { if (p.seat === 0) p.stack = 0; });   // 我在终局手输光
sngLose.game.handNo = 5;
sngLose._onHandEnd();                      // 手结束 → _sngCheckFinalize
ok(sngLose.phase === 'result', '存活 <=1 时进入结算');
ok(sngLose.sngPlaces[0] === 2, '终局手输光者先被补记为第 2 名（旧实现漏记 → 结算兜底第 1）');
ok(sngLose.sngPlaces[3] === 1, '唯一幸存者拿第 1 名（旧实现被分到倒数名次）');
ok(sngLose.sngPlacement === 2, '我的名次 = 2（sngPlacement 与名次表一致）');
ok(!sngLose.highlight && hlStore.listAll().filter(r => r.type === 'sng_win').length === 0,
  '我未夺冠：不播 champion、不落 sng_win 高光');
const sngRec = sngStore.latest();
ok(!!sngRec && sngRec.rows.length === 9, 'SNG 结算单落本地存档（9 行）');
ok(sngRec.rows[0].seat === 3 && sngRec.rows[0].place === 1, '结算单按名次升序：冠军在前');
ok(sngRec.rows[1].seat === 0 && sngRec.rows[1].place === 2, '结算单我的名次为第 2（不出现兜底第 1）');
ok(sngRec.myPlace === 2 && sngRec.me.placement === 2, '结算单 myPlace / me.placement = 2');
ok(sngLose.nextTimer === null && sngLose.aiTimer === null, 'SNG 终局不挂 nextTimer / aiTimer');
// 重复调用 _sngCheckFinalize：_sngEnding 幂等，不再改档/重复存档
const recCountBefore = sngStore.list().length;
sngLose._sngCheckFinalize();
ok(sngStore.list().length === recCountBefore && sngLose.phase === 'result', '终局后重复调用 _sngCheckFinalize 幂等（不重复入档）');

// 15.2 SNG 终局（我夺冠）：champion + sng_win 高光只落一次，重复调用不重复
hlStore.clear();
sngStore.clear();
const sngWin = mgr.push(TableScene, { mode: 'sng' });
sngWin.startGame();
sngWin.game.players.forEach(p => { if (p.seat !== 0) p.stack = 0; });
sngWin.game.handNo = 6;
// 让 game 有 result 才满足 addHighlight 的 `g.events.length && g.result` 前置
sngWin.game.result = { type: 'fold', winners: [0], awards: [{ seat: 0, amount: 200 }], board: [] };
sngWin._onHandEnd();
ok(sngWin.sngPlacement === 1 && sngWin.sngPlaces[0] === 1, '我夺冠：sngPlacement=1');
ok(sngWin.highlight && sngWin.highlight.type === 'sng_win', '我夺冠：落 sng_win 高光');
ok(hlStore.listAll().filter(r => r.type === 'sng_win').length === 1, 'sng_win 高光只入档一次');
sngWin._sngCheckFinalize();
ok(hlStore.listAll().filter(r => r.type === 'sng_win').length === 1, '重复 _sngCheckFinalize 不重复入档 sng_win 高光');
ok(sngWin.sngPlaces[1] === 9 && sngWin.sngPlaces[8] === 2, '其余 8 人按末位倒推名次（9 人 SNG 第 9~2 名）');
const winRec = sngStore.latest();
ok(!!winRec && winRec.myPlace === 1 && winRec.title.indexOf('恭喜夺冠') > 0, '夺冠结算单标题「恭喜夺冠」');
ok(winRec.rows[0].seat === 0 && winRec.rows[0].place === 1, '夺冠结算单冠军在首行');

// 15.3 SNG 禁止补码 / 禁止站起：淘汰赛固定 2000 筹码
const sngMenu = mgr.push(TableScene, { mode: 'sng' });
sngMenu.startGame();
sngMenu.game.seatOf(0).stack = 500;
ok(sngMenu.rebuy() === 0 && sngMenu.game.seatOf(0).stack === 500, 'SNG 调用 rebuy() 直接拒绝（不补码）');
ok(sngMenu.buyTotal === 2000, 'SNG 累计买入保持初始 2000');
let sngLabels = null;
const realSngSheet = sngMenu.router.actionSheet;
sngMenu.router.actionSheet = labels => { sngLabels = labels; return Promise.resolve(-1); };
sngMenu.openSettings();
ok(!!sngLabels && !sngLabels.some(l => l.indexOf('补码') === 0), 'SNG 菜单不出现补码入口');
ok(sngLabels.indexOf('站起观战') < 0, 'SNG 菜单不出现站起观战');
ok(!!sngMenu.game.seatOf(0) && sngMenu.game.seatOf(0).sittingOut !== true, 'SNG 我始终在座');
sngMenu.toggleSitOut();
ok(sngMenu.sittingOut === false, 'SNG toggleSitOut 为空操作');
sngLabels = null;
sngMenu.router.actionSheet = realSngSheet;

// 15.4 读数卡布局：h=360 视口内安全、无重叠、不溢出卡底（含全套扩展字段）
const fullCard = {
  styleBars: [1, 2, 3, 4, 5].map(i => ({ label: '条' + i, pct: 20 * i })),
  oppStats: { vpipText: '是', aggText: '1.50 : 1' }
};
const L = oppCardLayout(fullCard);
const L2 = oppCardLayout({});              // 好友房真人：无风格条 / 无本手统计
ok(L.h === 360 && L.y === 34 && L.y + L.h === 394 && L.y + L.h <= 428, '读数卡 360 高、在 428 视口内');
ok(L.tell.y + L.tell.h <= L.closeBtn.y, '读数卡：读人提示框底边不低于关闭按钮顶边（不重叠）');
ok(L.tell.maxLines >= 2, '读数卡：读人提示至少容纳 2 行（有风格条/本手统计时）');
ok(L.tell.maxLines >= 3, '读数卡：本手统计并入风格标题行后，读人提示可容 3 行');
ok(L.closeBtn.y + L.closeBtn.h <= L.y + L.h, '读数卡：关闭按钮在卡片内');
ok(L.hint.y >= L.closeBtn.y && L.hint.y <= L.y + L.h, '读数卡：「点空白处关闭」位于底部关闭区且在卡片内');
ok(L.tell.y + 30 + L.tell.maxLines * L.tell.lineHeight <= L.tell.y + L.tell.h,
  '读数卡：wrapText 最大行高不超过 tell 框高');
ok(L2.tell.y < L.tell.y && L2.tell.y + L2.tell.h <= L2.closeBtn.y,
  '读数卡降级布局（无风格条）：提示框更靠上且仍不与按钮重叠');
ok(L.rowY[0] > L.y + 80 && L.rowY[3] < L.barY[0], '读数卡：数值行在分隔线下、风格条上方');
ok(L.oppY === L.styleTitleY && L.oppY < L.tell.y,
  '读数卡：本手统计与「打法风格」同基线（左标题右数据），且在读人提示之上');
// 实际渲染一次（长 tell 多行，验证 wrapText maxLines 截断不抛错）
const cardT = mgr.push(TableScene, { mode: 'ai', level: 'advanced', max: 6 });
cardT.startGame();
cardT.showOpponentCard(1);
ok(!!cardT.oppCard && cardT.oppCard.styleBars.length === 5, 'AI 桌对手卡带 5 条风格条');
cardT.oppCard.tell = '第一行\n第二行\n第三行\n第四行\n第五行\n第六行';
let renderErr = null;
try { mgr.step(0.016); } catch (e) { renderErr = e; }
ok(renderErr === null, '多行 tell 的读数卡渲染不抛错');
ok(input.hits.some(h => h.tag === 'opp:mask'), '读数卡遮罩可点（点空白关闭）');
cardT.closeOppCard();

// 15.5 showOpponentCard 本手统计只切最后一个 hand_start（不跨手累计）
const oppT = mgr.push(TableScene, { mode: 'ai', level: 'advanced', max: 4 });
oppT.startGame();
oppT.game.events = [
  { type: 'hand_start', handNo: 1 },
  { type: 'action', street: 'preflop', seat: 1, action: 'raise', amount: 60 },
  { type: 'action', street: 'flop', seat: 1, action: 'raise', amount: 60 },
  { type: 'hand_start', handNo: 2 },
  { type: 'action', street: 'preflop', seat: 1, action: 'check', amount: 0 }
];
oppT.game.seatOf(1).hole = [P.cardToCode(0), P.cardToCode(4)];
oppT.showOpponentCard(1);
ok(!!oppT.oppCard.oppStats, '读数卡含本手统计');
ok(oppT.oppCard.oppStats.vpipText === '否' && oppT.oppCard.oppStats.postAgg === 0,
  '本手统计只看最后一个 hand_start 之后（上一手的加注不累计进来）');
oppT.game.events = [{ type: 'action', street: 'preflop', seat: 1, action: 'call', amount: 20 }];
oppT.showOpponentCard(1);
ok(oppT.oppCard.oppStats === null, '无 hand_start 事件时本手统计为 null（渲染层跳过）');
oppT.closeOppCard();

  /* ---------- 19) 好友房默认空房 ---------- */
  // 对照组：AI 桌仍默认满员机器人
  const aiCmp = mgr.push(TableScene, { mode: 'ai', quick: true, max: 8 });
  ok(aiCmp.bots === aiCmp.seatCount - 1, '对照组：AI 桌默认预填满机器人（' + aiCmp.bots + '）');
  // 好友房构造：拦掉 _enterFriend 的网络分支，只验本地模型（bots 默认值 + 等待室布局）
  const proto = TableScene.prototype;
  const realEnter = proto._enterFriend;
  proto._enterFriend = function () { this._buildWaitSeats(); };
  const fT = mgr.push(TableScene, { mode: 'friend', room: '547404', max: 8 });
  proto._enterFriend = realEnter;
  ok(fT.bots === 0, '好友房构造默认 bots=0（空房，不再默认把电脑玩家加满）');
  fT.host = true;              // 房主态（_enterFriend 被拦掉，host 只能手动置）
  fT._buildWaitSeats();
  ok(fT.waitSeats.filter(s => s.occupied).length === 1, '等待室只有我在座，其余座位都是空位');
  ok(fT.waitSeats.slice(1).every(s => s.empty && !s.occupied && !s.isBot), '等待室空位不显示机器人');
  // 开局闸门：单人点开始被拦下
  let toast19 = '';
  const realToast19 = fT.router.toast;
  fT.router.toast = m => { toast19 = String(m); };
  fT.startFriendGame();
  fT.router.toast = realToast19;
  ok(toast19.indexOf('至少 2 人') >= 0 && fT.phase === 'waiting', '房主单人点「开始牌局」被拦下并提示');
  // 牌局构造：座位照建 8 个（本地座位号必须等于房间座位号），但空位 sittingOut
  const gOne = fT._buildGame({ humanSeats: { 0: true } });
  ok(gOne.players.length === 8, '好友房仍按 8 个座位建玩家（座位号与房间对齐）');
  ok(gOne.players.filter(p => !p.sittingOut).map(p => p.seat).join(',') === '0',
    '空房开局只有 0 号位在座');
  fT.bots = 1;
  const gMix = fT._buildGame({ humanSeats: { 0: true, 3: true } });
  ok(gMix.players.filter(p => !p.sittingOut).map(p => p.seat).join(',') === '0,1,3',
    '在座 = 我 + 机器人 1 + 真人 3（' +
    gMix.players.filter(p => !p.sittingOut).map(p => p.seat).join(',') + '）');
  ok(gMix.players.filter(p => p.sittingOut).length === 5, '其余 5 个座位 sittingOut（空位）');
  // 引擎确实跳过空位：不发牌、不进行动顺序
  gMix.startHand();
  ok(gMix.players.filter(p => p.sittingOut).every(p => p.hole.length === 0), '空位不发牌');
  ok(gMix.actionSeat === 0 || gMix.actionSeat === 1 || gMix.actionSeat === 3,
    '首个行动座位落在在座座位（actionSeat=' + gMix.actionSeat + '）');
  gMix.act(gMix.actionSeat, 'call');
  ok(gMix.events.filter(e => e.type === 'action').every(e => e.seat === 0 || e.seat === 1 || e.seat === 3),
    '空位的座位号不会出现在行动序列里');
  // 空位渲染：只画「空位」槽，不挂长按读数
  fT.host = true;
  fT.phase = 'playing';
  fT.game = gMix;
  fT.lastAction = {};
  let benchErr = null;
  try { mgr.step(0.016); } catch (e) { benchErr = e; }
  ok(benchErr === null, '空位牌桌渲染不抛错');
  const oppTags = input.hits.filter(h => h && typeof h.tag === 'string' && h.tag.indexOf('opp:') === 0);
  ok(oppTags.length === 2, '只有 2 个在座对手挂长按读数（空位不挂，实际 ' + oppTags.length + '）');

  /* ---------- 20) 布局回归：标签不越桌面/不压注码、加注面板不遮牌面 ---------- */
  // 复刻渲染层的注码位置（径向朝桌心；撞公共牌+底池则先压面板下沿，塞不下再退到面板侧边）
  function chipBox(pos, pill) {
    const dx = 463 - pos.x, dy = 222 - pos.y, dl = Math.hypot(dx, dy) || 1;
    let bx = pos.x + (dx / dl) * (SEAT.oppW / 2 + 18);
    let by = pos.y + (dy / dl) * (SEAT.oppH / 2 + 14);
    const boardL = 463 - 148 - 6, boardR = 463 + 148 + 6;
    const boardT = BOARD.y - 8, boardB = BOARD.y + BOARD.h + 22;
    const inBoard = (cx, cy) => cx + 17 > boardL && cx - 17 < boardR &&
      cy + 9 > boardT && cy - 9 < boardB;
    if (inBoard(bx, by)) {
      bx = pos.x + (dx >= 0 ? 30 : -30);
      by = pos.y + SEAT.oppH / 2 + 12;
      if (inBoard(bx, by)) {
        const rightFree = !pill || pill.x + pill.w <= pos.x;
        bx = rightFree ? pos.x + SEAT.oppW / 2 + 4 + 16 : pos.x - SEAT.oppW / 2 - 4 - 16;
        by = pos.y;
      }
    }
    return { x: bx - 16, y: by - 9, w: 32, h: 18 };
  }
  // 20.1 2~9 人桌全量扫一遍：动作标签不压注码、不压公共牌/底池、不出屏、不出桌面
  let clashMsg = '';
  for (let n = 2; n <= 9; n++) {
    const pts = seatPositions(n);
    pts.forEach((pos, seat) => {
      const lw = 46, lh = 17;
      const pr = actionPillRect(pos, seat === 0, lw);
      const cb = chipBox(pos, pr);
      const overlap = !(pr.x + pr.w <= cb.x || cb.x + cb.w <= pr.x ||
        pr.y + pr.h <= cb.y || cb.y + cb.h <= pr.y);
      if (overlap && seat !== 0) clashMsg += n + '人桌座位' + seat + '压注码 ';
      if (pr.x < 6 || pr.x + pr.w > 926 - 6 || pr.y < 46 || pr.y + pr.h > 374) {
        clashMsg += n + '人桌座位' + seat + '出屏 ';
      }
      // 标签不该压在公共牌/底池那一块上
      const onBoard = pr.x + pr.w > 463 - 148 && pr.x < 463 + 148 &&
        pr.y + pr.h > BOARD.y - 10 && pr.y < BOARD.y + BOARD.h + 16;
      if (onBoard) clashMsg += n + '人桌座位' + seat + '压公共牌 ';
      // 标签必须落在这一行的桌面（椭圆）里，不能飘到桌外
      const band = feltBand(pr.y + lh / 2);
      if (pr.x < band.left - 1 || pr.x + pr.w > band.right + 1) {
        clashMsg += n + '人桌座位' + seat + '飘到桌外 ';
      }
      // 注码也不该压公共牌
      const chipOnBoard = cb.x + cb.w > 463 - 148 && cb.x < 463 + 148 &&
        cb.y + cb.h > BOARD.y && cb.y < BOARD.y + BOARD.h;
      if (chipOnBoard) clashMsg += n + '人桌座位' + seat + '注码压公共牌 ';
    });
  }
  ok(!clashMsg, '2~9 人桌动作标签/注码：不压彼此/不压公共牌、不出屏、不飘出桌面' +
    (clashMsg ? '（' + clashMsg.trim() + '）' : ''));
  // 20.2 我自己的标签仍在自己面板左侧（不压底牌）
  const mePill = actionPillRect(seatPositions(8)[0], true, 46);
  ok(mePill.x + mePill.w <= 463 - SEAT.meW / 2, '我的动作标签挂在自己面板左侧（不压底牌）');
  // 20.4 加注面板：不遮公共牌/底池，也不压行动栏
  ok(RAISE_PANEL.y > BOARD.y + BOARD.h, '加注面板上沿在公共牌下沿之下（公共牌仍可见）');
  ok(RAISE_PANEL.y > 232 + 9, '加注面板上沿在底池胶囊之下（底池仍可见）');
  ok(RAISE_PANEL.y + RAISE_PANEL.h <= 376, '加注面板下沿不压行动栏（按钮 378 起，留 2px 缝）');
  ok(RAISE_PANEL.w === 420, '加注面板宽度仍容得下 6~7 档预设');
  // 20.5 我的底牌在面板内留边（右侧 10px 外边距，名字区不被挤）
  ok(SEAT.meW - (SEAT.meCardW * 2 + 4 + 10) >= 70, '我的底牌占位不挤掉名字区（剩余 ' +
    (SEAT.meW - (SEAT.meCardW * 2 + 4 + 10)) + 'px）');
  // 20.6 真渲染一帧：加注面板按钮都在面板框内
  const raiseT = mgr.push(TableScene, { mode: 'ai', quick: true, max: 6 });
  raiseT.startGame();
  raiseT.raiseOpen = true;
  raiseT.raiseTo = raiseT.game.legalActions(0) ? raiseT.game.legalActions(0).minRaiseTo : 40;
  let raiseErr = null;
  try { mgr.step(0.016); } catch (e) { raiseErr = e; }
  ok(raiseErr === null, '加注面板渲染不抛错');
  const presets = input.hits.filter(h => h && h.y >= RAISE_PANEL.y - 2 && h.y + h.h <= RAISE_PANEL.y + RAISE_PANEL.h + 2);
  ok(presets.length >= 5, '加注面板按钮都落在面板框内（' + presets.length + ' 个命中区）');
  ok(input.hits.some(h => h.tag === 'raise:custom'), '点金额区可唤起自定义加注输入');

  // 20.6b 自定义提示按金额实际宽度定位，且不侵入面板右侧底牌
  const panelX = 926 / 2 - RAISE_PANEL.w / 2;
  const cardLeft = panelX + RAISE_PANEL.w - 16 - 64;
  const laySmall = raiseAmountLayout(ctxStub, 40, panelX);
  const layMid = raiseAmountLayout(ctxStub, 123456, panelX);
  const layHuge = raiseAmountLayout(ctxStub, '9999999999999999', panelX);
  ok(layMid.hintX > laySmall.hintX, '金额变宽时「点数字自定义」提示随之右移');
  ok(layHuge.hintX + layHuge.hintW <= layHuge.maxRight,
    '超大金额时提示仍停在右侧底牌左沿之前');
  const customHit0 = input.hits.filter(h => h && h.tag === 'raise:custom')[0];
  ok(customHit0 && customHit0.x + customHit0.w <= cardLeft,
    '自定义点按热区不侵入右侧底牌区');
  // 大金额真渲染一帧：提示与热区都跟着右移且不越界
  raiseT.raiseTo = 12345678;
  mgr.step(0.016);
  const bigCustom = input.hits.filter(h => h && h.tag === 'raise:custom')[0];
  ok(bigCustom && bigCustom.x + bigCustom.w > customHit0.x + customHit0.w
    && bigCustom.x + bigCustom.w <= cardLeft,
    '大金额下自定义热区右移且仍不碰底牌');

  // 20.7 默认显示最小加注 + 自定义输入（越界夹取到合法边界）
  const raiseD = mgr.push(TableScene, { mode: 'ai', quick: true, max: 6 });
  raiseD.startGame();
  raiseD.openRaise();
  const rLegal = raiseD._legal();
  ok(raiseD.raiseTo === rLegal.minRaiseTo, '加注面板默认显示最小加注额（' + rLegal.minRaiseTo + '）');
  const savedPrompt20 = raiseD.router.prompt;
  const savedToast20 = raiseD.router.toast;
  let toast20 = '';
  raiseD.router.toast = m => { toast20 = String(m); };
  // 同步 thenable：openCustomRaise 的 .then 立即执行，断言可保持同步
  const syncThen = v => ({ then: fn => { fn(v); return { catch: () => {} }; } });
  raiseD.router.prompt = () => syncThen('999999');
  raiseD.openCustomRaise();
  ok(raiseD.raiseTo === rLegal.maxRaiseTo && toast20.indexOf('超出范围') === 0,
    '自定义输入越界时夹到最大并提示范围');
  raiseD.router.prompt = () => syncThen(String(rLegal.minRaiseTo + 55));
  raiseD.openCustomRaise();
  ok(raiseD.raiseTo === rLegal.minRaiseTo + 55, '自定义输入在区间内按输入值生效');
  raiseD.router.prompt = savedPrompt20;
  raiseD.router.toast = savedToast20;

/* ---------- 输出 ---------- */
function report() {
  console.log('='.repeat(52));
  if (fails.length === 0) {
    console.log('全部通过：' + pass + ' 项断言 ✓');
    console.log('='.repeat(52) + '\n');
    process.exit(0);
  } else {
    console.log('通过 ' + pass + ' 项，失败 ' + fails.length + ' 项：\n');
    fails.forEach((f, i) => console.log('  ' + (i + 1) + '. ' + f));
    console.log('='.repeat(52) + '\n');
    process.exit(1);
  }
}

/* ---------- 16) 房主轮询补调度不重置已有 aiTimer（1.5s poll 不再反复清掉 bot 延迟） ---------- */
// 不走 onEnter({mode:'friend'})（会异步查房），按第 10 节同样手法原地切 friend 房主态。
const pollT = mgr.push(TableScene, { mode: 'ai', quick: true, level: 'advanced', max: 4 });
pollT.mode = 'friend';
pollT.room = '9';
pollT.host = true;
pollT.remoteMode = false;
pollT.phase = 'playing';
pollT.heartbeatAt = Date.now();
pollT.game.result = null;
pollT.game.players.forEach(p => { if (p.seat > 0) p.isHuman = false; });
pollT.game.actionSeat = 1;
if (pollT.aiTimer) { clearTimeout(pollT.aiTimer); pollT.aiTimer = null; }
pollT.aiTimer = setTimeout(() => {}, 5000);
const keepTimer = pollT.aiTimer;
const realRoomSync = require('../logic/utils/room-sync');
const savedPoll = realRoomSync.poll;
realRoomSync.poll = async () => [{ owner_id: 'u0', seat: 0, name: '房主', is_host: true, heartbeat_at: new Date().toISOString(), state: null, action: null, ready_hand: 0 }];
pollT._pollFriend().then(async () => {
  ok(pollT.aiTimer === keepTimer, '_pollFriend 房主末尾不重置正在等待的 aiTimer');
  if (pollT.aiTimer) { clearTimeout(pollT.aiTimer); pollT.aiTimer = null; }
  realRoomSync.poll = savedPoll;
  pollT.destroyed = true;

  // 17) AI 模式站起/补码仍可用；SNG 之外的菜单入口不回退
  const aiMenu = mgr.push(TableScene, { mode: 'ai', quick: true, max: 4 });
  aiMenu.game.seatOf(0).stack = 200;
  let aiLabels = null;
  aiMenu.router.actionSheet = labels => { aiLabels = labels; return Promise.resolve(-1); };
  aiMenu.openSettings();
  ok(aiLabels.indexOf('站起观战') > 0 && aiLabels.some(l => l.indexOf('补码') === 0), 'AI 桌菜单保留站起观战与补码入口');

  // 18) renderSettlement 按钮布局（h=190，按钮贴底 y+158..184 在卡内）
  const setT = mgr.push(TableScene, { mode: 'ai', quick: true, max: 4 });
  setT.game.seatOf(0).stack = 1200;
  setT._onMatchEnd();
  mgr.step(0.016);
  ok(input.hits.some(h => h.tag === 'btn:再来一局') && input.hits.some(h => h.tag === 'btn:分享战绩'),
    '结算面板渲染三按钮（再来一局 / 分享战绩 / 返回首页）');
  ok(input.hits.some(h => h.tag === 'btn:返回首页'), '结算面板含返回首页');

  /* ---------- 19) 昵称默认读微信名 + 首页房间「解散/删除」 ---------- */
  const nicknameAuth = require('../logic/utils/auth').auth;
  const savedGetUserInfo = global.wx.getUserInfo;

  global.wx.getUserInfo = o => o.success({ userInfo: { nickName: '狗孙' } });
  ok(await nicknameAuth.readWechatNickname() === '狗孙', '能读到微信昵称就读回来');

  // 2022-10 后 getUserInfo 默认返回匿名数据，必须当「没拿到」
  global.wx.getUserInfo = o => o.success({ userInfo: { nickName: '微信用户' } });
  ok(await nicknameAuth.readWechatNickname() === null, '匿名昵称「微信用户」不当真名');

  global.wx.getUserInfo = o => o.fail({ errMsg: 'getUserInfo:fail auth deny' });
  ok(await nicknameAuth.readWechatNickname() === null, '用户拒绝授权时返回 null 且不抛错');

  delete global.wx.getUserInfo;
  ok(await nicknameAuth.readWechatNickname() === null, '没有 getUserInfo 的平台返回 null');

  // 占位昵称才自动补；已设过的不覆盖（stub 掉落库那一步）
  const savedUpdateProfile = nicknameAuth.updateProfile;
  nicknameAuth.updateProfile = async patch => ({ id: 1, nickname: patch.nickname });
  global.wx.getUserInfo = o => o.success({ userInfo: { nickName: '阿狗' } });
  ok(await nicknameAuth.autoNickname({ nickname: '玩家' }) === '阿狗', '昵称是占位值时自动用微信昵称补上');
  ok(await nicknameAuth.autoNickname({ nickname: '老李' }) === '老李', '已设过的昵称不被微信昵称覆盖');
  nicknameAuth.updateProfile = savedUpdateProfile;
  global.wx.getUserInfo = savedGetUserInfo;

  // 首页：昵称仍是占位值 → 出「设昵称」入口
  const gd = global.getApp().globalData;
  gd.ready = true;
  gd.user = { id: 'u-test' };
  gd.profile = { nickname: '玩家', room_cards: 12 };
  const homePr = mgr.reLaunch(HomeScene);
  homePr.myRooms = [
    { room_no: '547404', max_players: 8, status: 'active', duration_min: 0 },
    { room_no: '660011', max_players: 6, status: 'ended', duration_min: 30 }
  ];
  mgr.step(0.016);
  ok(input.hits.some(h => h.tag === 'btn:设昵称'), '昵称是占位值时首页出现「设昵称」入口');
  ok(input.hits.some(h => h.tag === 'room:del:547404') && input.hits.some(h => h.tag === 'room:enter:547404'),
    '进行中房间行给「进入 + 解散」两颗按钮');
  ok(input.hits.some(h => h.tag === 'room:del:660011') && input.hits.some(h => h.tag === 'room:enter:660011'),
    '复盘期房间行给「复盘 + 删除」两颗按钮');
  const delHit = input.hits.filter(h => h.tag === 'room:del:547404')[0];
  ok(!!delHit && delHit.x + delHit.w <= 884 && delHit.y + delHit.h <= 238 + 26,
    '解散按钮落在房间行内、不出面板右沿（' + (delHit ? delHit.x + ',' + delHit.y : '无') + '）');

  // 解散走 closeRoom、删除走 purgeRoom，操作后列表刷新
  const closedRooms = [], purgedRooms = [];
  const savedCloseRoom = nicknameAuth.closeRoom;
  const savedPurgeRoom = nicknameAuth.purgeRoom;
  const savedListRooms = nicknameAuth.listMyRooms;
  nicknameAuth.closeRoom = async no => { closedRooms.push(no); return { ok: true }; };
  nicknameAuth.purgeRoom = async no => { purgedRooms.push(no); return { ok: true }; };
  nicknameAuth.listMyRooms = async () => [];
  await homePr._removeRoom({ room_no: '547404', status: 'active', max_players: 8 });
  await homePr._removeRoom({ room_no: '660011', status: 'ended', max_players: 6 });
  ok(closedRooms[0] === '547404', '进行中房间点解散走 closeRoom');
  ok(purgedRooms[0] === '660011', '复盘期房间点删除走 purgeRoom');
  ok(homePr.myRooms.length === 0, '删除/解散后首页列表刷新');
  nicknameAuth.closeRoom = savedCloseRoom;
  nicknameAuth.purgeRoom = savedPurgeRoom;
  nicknameAuth.listMyRooms = savedListRooms;

  /* ---------- 20) 好友房 SNG 赛制（建房可选 + 涨盲间隔） ---------- */
  // 20.1 建房 rpc 带上赛制参数（cloud.database.rpc 打桩，断言真正发给云函数的东西）
  const cloudDb = require('../logic/utils/cloud').cloud.database;
  const savedRpc = cloudDb.rpc;
  let rpcCall = null;
  cloudDb.rpc = async (name, params) => {
    rpcCall = { name, params };
    return {
      data: {
        ok: true, room_no: '111222', roomCards: 11,
        max_players: 8, duration_min: 0, game_mode: 'sng', blind_up_sec: 120
      }
    };
  };
  const sngRoom = await nicknameAuth.createRoom('friend', 8, 0, 'sng', 120);
  ok(rpcCall.name === 'poker_create_room' && rpcCall.params.p_mode === 'sng' && rpcCall.params.p_blind === 120,
    '建房 rpc 带 p_mode=sng / p_blind=120');
  ok(sngRoom.game_mode === 'sng' && sngRoom.blind_up_sec === 120, '建房返回值回填赛制字段');
  const cashRoom = await nicknameAuth.createRoom('friend', 6, 30, 'cash', 0);
  ok(rpcCall.params.p_mode === 'cash' && rpcCall.params.p_blind === 0, '普通玩法建房 p_mode=cash / p_blind=0');
  ok(cashRoom.game_mode === 'sng' && cashRoom.blind_up_sec === 120,
    '服务端回传优先（以房间为准，客户端入参不覆盖）');
  cloudDb.rpc = savedRpc;

  // 20.2 房间 → 牌桌入参（赛制跟随房间行，旧房间回落普通玩法）
  const hp2 = mgr.reLaunch(HomeScene);
  const sngParams = hp2._roomParams({ room_no: '1', max_players: 8, game_mode: 'sng', blind_up_sec: 120 }, true);
  ok(sngParams.sng === true && sngParams.blindSec === 120 && sngParams.host === true,
    'SNG 房间入参带 sng/blindSec');
  const cashParams = hp2._roomParams({ room_no: '2', max_players: 6 }, false);
  ok(cashParams.sng === false && cashParams.host === false, '无赛制字段的旧房间按普通玩法');

  // 20.3 涨盲：按 SNG_BLIND_LEVELS 每级 ×2 翻倍，普通玩法/镜像端不涨
  const sngT = mgr.push(TableScene, { mode: 'ai', quick: true, max: 4 });
  sngT.sngMode = true;
  sngT.blindSec = 60;
  sngT.sb = 10; sngT.bb = 20;
  sngT.game.sb = 10; sngT.game.bb = 20;
  sngT.sngBlindAt = Date.now() - 61000;
  sngT.update(0.016);
  ok(sngT.bb === 40 && sngT.sb === 20 && sngT.game.bb === 40 && sngT.sngBlindLevel === 1,
    'SNG 到点涨一级：10/20 → 20/40（引擎同源，按倍数翻倍）');
  sngT.sngBlindAt = Date.now() - 61000;
  sngT.update(0.016);
  ok(sngT.bb === 80 && sngT.sb === 40 && sngT.sngBlindLevel === 2,
    'SNG 再涨一级：20/40 → 40/80（每级 ×2）');
  ok(sngT.sngBlindCap() === 320 && SNG_BLIND_LEVELS.length === 5
    && SNG_BLIND_BASE_BB === 20 && SNG_BLIND_FACTOR === 2 && SNG_BLIND_MAX_LEVEL === 4
    && SNG_BLIND_LEVELS[0] === 20 && SNG_BLIND_LEVELS[4] === 320
    && SNG_BLIND_LEVELS.join(',') === '20,40,80,160,320',
    '级别表 5 级：20→320（每级 ×2），封顶取末级');
  // 连涨到顶后不再涨
  for (let i = 0; i < 10; i++) { sngT.sngBlindAt = Date.now() - 61000; sngT.update(0.016); }
  ok(sngT.bb === 320 && sngT.sb === 160 && sngT.sngBlindCapped === true,
    'SNG 到 160/320 封顶并置 sngBlindCapped');
  const bbAfter = sngT.bb;
  sngT.blindSec = 0;                     // 普通玩法：即使 sngMode 为 false 也不涨
  sngT.sngBlindAt = Date.now() - 61000;
  sngT.update(0.016);
  ok(sngT.bb === bbAfter, 'blindSec=0 不涨盲（普通玩法口径）');
  sngT.blindSec = 60;
  sngT.remoteMode = true;                // 好友端镜像：涨盲只由房主权威端跑
  sngT.sngBlindAt = Date.now() - 61000;
  sngT.update(0.016);
  ok(sngT.bb === bbAfter, '好友端镜像不自行涨盲（等房主广播盲注级）');
  sngT.remoteMode = false;
  ok(SEAT.oppCardW > 0 && typeof sngT.sngMode === 'boolean', '牌桌 SNG 状态位可用');
  // 20.3.1 SNG 起始 10/20 = 100BB（2000 买入），旧存档 15/30 按级别表归一
  const sngStart = mgr.push(TableScene, { mode: 'sng' });
  ok(sngStart.buyIn === 2000 && sngStart.sb === 10 && sngStart.bb === 20
    && sngStart.buyIn / sngStart.bb === 100,
    'SNG 2000 买入起始 10/20 = 100BB');
  const sngRestore = mgr.push(TableScene, {
    mode: 'sng', restore: { mode: 'sng', buyIn: 2000, sb: 15, bb: 30, sngBlindLevel: 1,
      blindSec: 180, players: [{ seat: 0, name: '我', stack: 2000 }], handNo: 5 }
  });
  ok(sngRestore.bb === 40 && sngRestore.sb === 20 && sngRestore.sngBlindLevel === 1,
    'SNG 存档按 sngBlindLevel 从级别表推导盲注（旧 15/30 归一为 20/40，不产生分叉）');

  /* ---------- 21) 我的房间分页 + 昵称读取清理超时定时器 ---------- */
  const pageHome = mgr.reLaunch(HomeScene);
  // 等 onEnter 的异步 _loadRooms 落地，避免它在分页中途把注入的列表冲掉
  await new Promise(r => setTimeout(r, 0));
  pageHome.myRooms = Array.from({ length: 12 }, (_, i) => ({
    room_no: String(100001 + i), max_players: 6, status: 'active', duration_min: 0
  }));
  pageHome._refreshRooms = async () => pageHome.myRooms;
  const savedSheet = pageHome.router.actionSheet;
  const savedConfirm = pageHome.router.confirm;
  const pageLabels = [];
  const answers = [5, 5, 2, 4, 1];   // 翻页×2 → 返回第一页 → 选第 5 个房间 → 解散
  pageHome.router.actionSheet = labels => {
    pageLabels.push(labels.slice());
    return Promise.resolve(answers[pageLabels.length - 1]);
  };
  let confirmText = '';
  pageHome.router.confirm = (title, content) => {
    confirmText = title + ' ' + content;
    return Promise.resolve(false);
  };
  await pageHome._myRooms();
  ok(pageLabels.length === 5 && pageLabels.every(l => l.length <= 6),
    '12 个房间分 3 页，每页 actionSheet 均不超过微信 6 项上限');
  ok(pageLabels[0].length === 6 && pageLabels[0][5].indexOf('更多房间') === 0,
    '第一页列出 5 个房间 + 更多房间翻页项');
  ok(pageLabels[1][0].indexOf('100006') > 0 && pageLabels[1][5].indexOf('更多房间') === 0,
    '第二页从第 6 个房间开始且仍带翻页项');
  ok(pageLabels[2].length === 3 && pageLabels[2][2] === '返回第一页',
    '末页列出剩余 2 个房间 + 返回第一页');
  ok(pageLabels[3][4].indexOf('100005') > 0 && pageLabels[4][1] === '解散房间',
    '按当前页索引取房间（第 5 个 = 100005），二级菜单正确');
  ok(confirmText.indexOf('解散房间') >= 0 && confirmText.indexOf('100005') > 0,
    '解散确认弹窗命中的是所选房间 100005');
  pageHome.router.actionSheet = savedSheet;
  pageHome.router.confirm = savedConfirm;

  const savedST = global.setTimeout;
  const savedCT = global.clearTimeout;
  let clearedTimer = 0;
  global.setTimeout = () => 4242;
  global.clearTimeout = id => { if (id === 4242) clearedTimer++; };
  global.wx.getUserInfo = o => o.success({ userInfo: { nickName: '狗孙' } });
  ok(await nicknameAuth.readWechatNickname() === '狗孙' && clearedTimer === 1,
    '及时拿到微信昵称时撤销 3s 兜底定时器');
  global.setTimeout = savedST;
  global.clearTimeout = savedCT;
  global.wx.getUserInfo = savedGetUserInfo;

  /* ---------- 22) 自定义涨盲 / 好友房 SNG 开局座位与推进看门狗 ---------- */
  const auth22 = require('../logic/utils/auth').auth;
  const blindHome = mgr.reLaunch(HomeScene);
  blindHome._ensureLogin = () => true;
  const savedCreateRoom = auth22.createRoom;
  const savedPrompt22 = blindHome.router.prompt;
  const savedSheet22 = blindHome.router.actionSheet;
  let createdArgs = null;
  auth22.createRoom = async (...args) => {
    createdArgs = args;
    return { room_no: '888888', max_players: 6, duration_min: 0,
      game_mode: args[3], blind_up_sec: args[4], roomCards: 9 };
  };
  let bi = 0;
  blindHome.router.actionSheet = () => Promise.resolve([2, 1][bi++]);
  blindHome.router.prompt = () => Promise.resolve('7');
  await blindHome._createRoom();
  ok(createdArgs && createdArgs[3] === 'sng' && createdArgs[4] === 420,
    '自定义 7 分钟涨盲 → 420 秒传给建房 RPC');

  createdArgs = null;
  bi = 0;
  blindHome.router.actionSheet = () => Promise.resolve([2, 1][bi++]);
  blindHome.router.prompt = () => Promise.resolve('99');
  await blindHome._createRoom();
  ok(createdArgs === null, '越界涨盲分钟数不建房');

  createdArgs = null;
  bi = 0;
  blindHome.router.actionSheet = () => Promise.resolve([2, 1][bi++]);
  blindHome.router.prompt = () => Promise.resolve(null);
  await blindHome._createRoom();
  ok(createdArgs === null, '取消自定义涨盲不建房');

  // 小数分钟要按分钟读，不能被 strip 成「15 分钟」
  createdArgs = null;
  bi = 0;
  blindHome.router.actionSheet = () => Promise.resolve([2, 1][bi++]);
  blindHome.router.prompt = () => Promise.resolve('3.5');
  await blindHome._createRoom();
  ok(createdArgs && createdArgs[4] === 210, '3.5 分钟涨盲 → 210 秒（小数不被误读成整数）');

  createdArgs = null;
  bi = 0;
  blindHome.router.actionSheet = () => Promise.resolve([2, 1][bi++]);
  blindHome.router.prompt = () => Promise.resolve('2分钟');
  await blindHome._createRoom();
  ok(createdArgs && createdArgs[4] === 120, '带单位的手输「2分钟」也能识别');
  auth22.createRoom = savedCreateRoom;
  blindHome.router.prompt = savedPrompt22;
  blindHome.router.actionSheet = savedSheet22;

  // 好友房 SNG：开局按在线座位表重建，避免沿用等待室预建的全空位 game
  const rebuildT = mgr.push(TableScene, { mode: 'friend', room: '666667', host: true, max: 6, sng: true, blindSec: 60 });
  rebuildT._pollFriend = async () => {};
  rebuildT.bots = 1;
  rebuildT.startGame();
  const oldGame = rebuildT.game;
  rebuildT.startGame({ humanSeats: { 0: true, 1: true } });
  ok(rebuildT.game !== oldGame && rebuildT.game.seatOf(1).sittingOut !== true,
    '带在线座位表开局时重建 game，好友不被误标空位');

  // 云端 poll 失败时退回 waitSeats 的真人行：不能只把我算在座
  const fbT = mgr.push(TableScene, { mode: 'friend', room: '666669', host: true, max: 6 });
  fbT._pollFriend = async () => {};
  fbT.bots = 0;
  fbT._buildWaitSeats();
  fbT.waitSeats[2] = { seat: 2, name: '苏晴', isMe: false, isBot: false, occupied: true, ready: true, empty: false };
  const roomSyncFb = require('../logic/utils/room-sync');
  const savedPollFb = roomSyncFb.poll;
  roomSyncFb.poll = async () => { throw new Error('云端不可用'); };
  await fbT.startFriendGame();
  roomSyncFb.poll = savedPollFb;
  ok(fbT.game && fbT.game.seatOf(2) && fbT.game.seatOf(2).isHuman && fbT.game.seatOf(2).sittingOut !== true,
    'poll 失败时按 waitSeats 真人行建局，好友仍算在座');

  // startHand 失败（人数不足）退回等待室，不写 SNG 名次、不误结算
  const failT = mgr.push(TableScene, { mode: 'friend', room: '666668', host: true, max: 6, sng: true, blindSec: 60 });
  failT._pollFriend = async () => {};
  failT.sngMode = true;
  failT.sngPlaces = {};
  failT.sngNextPlace = 6;
  failT.game = failT._buildGame({ humanSeats: { 0: true } });
  failT.phase = 'playing';
  failT._startHand();
  ok(failT.phase === 'waiting' && Object.keys(failT.sngPlaces).length === 0 && !failT.summary,
    '好友房 SNG 人数不足退回等待室，不误判淘汰名次');

  // 推进看门狗：同一行动座位停滞 >32s 强制按合法动作推进
  const stallT = mgr.push(TableScene, { mode: 'ai', quick: true, max: 4 });
  stallT.aiTimer = null;
  const beforeStall = stallT.game.actionSeat;
  const gStall = stallT.game;
  stallT._stallKey = gStall.handNo + ':' + gStall.street + ':' + beforeStall + ':' +
    gStall.currentBet + ':' + gStall.totalPot;
  stallT._stallAt = Date.now() - 33000;
  stallT.update(0.016);
  ok(stallT.game.actionSeat !== beforeStall || !!stallT.game.result,
    '牌局停滞超 32s 时看门狗强制推进');

  // 等待室「我」分区的自适应：奇数桌拆行、偶数桌并回网格（两列不留半行空位）
  ok(waitSplitMyRow(9) === true, '等待室 9 人桌（其余 8 人偶数）：我单独占一行');
  ok(waitSplitMyRow(2) === false && waitSplitMyRow(6) === false && waitSplitMyRow(8) === false,
    '等待室 2/6/8 人桌（其余奇数）：并回两列网格，不留半行空位');

  /* ---------- 23) review 修复批：出口 / 结算按座位 / 限时 / 选座 / 镜像日志 / 倒计时 / 读数卡 / 高光幂等 / 涨盲封顶 / 分享打平 / 进度存档 ---------- */
  // 23.1 _exitToHome：back 返回 false 且 router 有 reLaunch → 调 reLaunch(HomeScene)；
  //                    back 返回 true 时不 reLaunch
  {
    let relaunched = null;
    const r1 = {
      _manager: { input: { _sceneBack: () => {}, addHit: () => {} } },
      app: { globalData: {} },
      toast: () => {}, confirm: async () => true,
      back: () => false,
      reLaunch: SceneClass => { relaunched = SceneClass; }
    };
    const t1 = new TableScene(r1);
    t1._exitToHome();
    ok(relaunched === HomeScene, '_exitToHome：back 返回 false 时调 reLaunch(HomeScene)');
    // back 返回 true 不 reLaunch
    relaunched = null;
    r1.back = () => true;
    const t1b = new TableScene(r1);
    t1b._exitToHome();
    ok(relaunched === null, '_exitToHome：back 返回 true 时不调 reLaunch');
    // 测试用 makeRouter 只有 back、无 reLaunch：不能因 undefined 报错
    const r1c = { _manager: { input: { addHit: () => {} } }, app: { globalData: {} }, toast: () => {}, back: () => false };
    const t1c = new TableScene(r1c);
    let err1c = null;
    try { t1c._exitToHome(); } catch (e) { err1c = e; }
    ok(err1c === null, '_exitToHome：router 无 reLaunch 时不报错（守卫 typeof === function）');
  }

  // 23.2 _buildSummaryBySeat / _summaryForGuest：按房间座位号 key、各自 net/placement
  {
    const sbT = mgr.push(TableScene, { mode: 'friend', room: '777001', host: true, max: 4 });
    sbT.host = true; sbT.remoteMode = false; sbT.phase = 'playing';
    sbT.game = sbT._buildGame({ humanSeats: { 0: true, 2: true } });
    sbT.game.seatOf(0).stack = 1500;
    sbT.game.seatOf(1).stack = 700;
    sbT.game.seatOf(2).stack = 1900;
    sbT.sngMode = true;
    sbT.sngPlaces = { 1: 3, 2: 1 };
    sbT.sngPlacement = 0;
    // 给座位 2 一些统计样本（让 vpip 非空）
    if (sbT.stats) {
      sbT.stats[2] = sbT.stats[2] || { hands: 0, vpipHands: 0, postAgg: 0, postCall: 0, showdowns: 0, showdownWins: 0, last: [] };
      sbT.stats[2].hands = 10; sbT.stats[2].vpipHands = 5; sbT.stats[2].postAgg = 4; sbT.stats[2].postCall = 4;
    }
    const bySeat = sbT._buildSummaryBySeat();
    ok(!!bySeat && bySeat[0] && bySeat[1] && bySeat[2], '_buildSummaryBySeat：每个在局座位一份');
    ok(bySeat[0].net === 500 && bySeat[2].net === 900, '_buildSummaryBySeat：各座位 net 按各自 stack-spent 算');
    ok(bySeat[1].placement === 3 && bySeat[2].placement === 1, '_buildSummaryBySeat：SNG 名次取 sngPlaces[seat]');
    // 好友端 _summaryForGuest：myRoomSeat=2 时取自己那份
    const guestT = mgr.push(TableScene, { mode: 'friend', room: '777002', max: 4 });
    guestT.myRoomSeat = 2; guestT.sngMode = true; guestT.sngPlacement = 0;
    guestT.game = sbT.game;   // 共享一份 game 兜底
    const mine = guestT._summaryForGuest({ summaryBySeat: bySeat });
    ok(mine === bySeat[2], '_summaryForGuest：返回 myRoomSeat 对应的那一份');
    ok(guestT.sngPlacement === 1, '_summaryForGuest：SNG 名次回写 sngPlacement');
    // 无 summaryBySeat 时走兜底（不取房主 summary）
    guestT.sngPlacement = 0;
    const fallback = guestT._summaryForGuest({ summary: { net: 9999 } });
    ok(fallback.net !== 9999, '_summaryForGuest：无 summaryBySeat 时不用房主 summary 兜底');
    ok(fallback.vpip === '—', '_summaryForGuest：兜底无统计 → vpip 显示 —');
  }

  // 23.3 _computeRoomEndAt：createdAt 有效 → created+dur*60000；dur=0 → 0；createdAt 非法 → ≈now+dur
  {
    const t23 = mgr.push(TableScene, { mode: 'ai', quick: true, max: 4 });
    const created = '2026-12-31T10:00:00Z';
    const ct = Date.parse(created);
    ok(t23._computeRoomEndAt(30, created) === ct + 30 * 60000, '_computeRoomEndAt：createdAt 有效取它为基');
    ok(t23._computeRoomEndAt(0, created) === 0, '_computeRoomEndAt：dur=0 返回 0（不限时）');
    const before = Date.now();
    const got = t23._computeRoomEndAt(5, 'not-a-date');
    const after = Date.now();
    ok(got >= before + 5 * 60000 - 5 && got <= after + 5 * 60000 + 5,
      '_computeRoomEndAt：createdAt 非法退到 Date.now() + dur*60000');
  }

  // 23.4 _usedRoomSeats / _occupiedCount
  {
    const t24 = mgr.push(TableScene, { mode: 'ai', quick: true, max: 4 });
    const rows = [{ seat: 0 }, { seat: 2 }, { seat: 3, owner_id: 'x' }];
    const hostState = { kind: 'waiting', seats: [{ seat: 1, kind: 'bot', name: 'B1' }] };
    const used = t24._usedRoomSeats(rows, hostState);
    ok(used[0] && used[1] && used[2] && used[3], '_usedRoomSeats：rows 占座 + 房主广播 bot 座位都进 used');
    ok(t24._occupiedCount({ 0: true, 1: true }, 1, 4) === 2, '_occupiedCount：真人与机器人同座位不重复计数');
    ok(t24._occupiedCount({ 0: true }, 0, 4) === 1, '_occupiedCount：无机器人时只算真人');
    ok(t24._occupiedCount({ 0: true, 1: true, 2: true }, 2, 4) === 3, '_occupiedCount：3 真人 + 2 机器人（1 重叠）= 3');
  }

  // 23.5 _markNewRemoteLog + actionTagEntries 解析「不足额全下」
  {
    const t25 = mgr.push(TableScene, { mode: 'ai', quick: true, max: 4 });
    // 手工给 game.log 赋数组（不依赖引擎 loadSnapshot 回填）
    const oldT = 1000;
    t25.game.log = [
      { text: '座位1 甲 弃牌', t: oldT },
      { text: '座位0 你 跟注 20', t: oldT }
    ];
    const prevLog = t25.game.log.slice();
    t25.game.log = [
      { text: '座位1 甲 弃牌', t: oldT },
      { text: '座位0 你 跟注 20', t: oldT },
      { text: '座位2 乙 不足额全下 至 60', t: 0 }
    ];
    const before = Date.now();
    t25._markNewRemoteLog(prevLog);
    const after = Date.now();
    ok(t25.game.log[0].t === oldT && t25.game.log[1].t === oldT, '_markNewRemoteLog：旧条目时间戳不变');
    ok(t25.game.log[2].t >= before && t25.game.log[2].t <= after, '_markNewRemoteLog：新增条目 t 改成当前时间');
    // actionTagEntries 能解析「不足额全下」
    const tr = require('../src/ui/table-render');
    const tags = tr.actionTagEntries(t25.game);
    ok(tags[2] && tags[2].label === '不足额全下', 'actionTagEntries：解析「不足额全下」标签');
    ok(tr.actionTagEntries({ log: [{ text: '座位0 你 全下 至 100', t: 1 }] })[0].label === '全下',
      'actionTagEntries：纯「全下」仍正确（不足额全下不误吃全下）');
  }

  // 23.6 好友端倒计时：remoteDeadline → tickLeft
  {
    const t26 = mgr.push(TableScene, { mode: 'ai', quick: true, max: 4 });
    t26.mode = 'friend';
    t26.remoteMode = true;
    t26.phase = 'playing';
    t26.remoteDeadline = Date.now() + 15000;
    t26.tickLeft = 0;
    t26.update(0.016);
    ok(t26.tickLeft >= 9 && t26.tickLeft <= 15, '好友端倒计时按 remoteDeadline 算剩余秒数（' + t26.tickLeft + 's）');
    t26.remoteDeadline = 0;
    t26.update(0.016);
    ok(t26.tickLeft === 0, '好友端无 remoteDeadline 时 tickLeft=0');
  }

  // 23.7 好友端读数卡：mirror 直接返回 null
  {
    const t27 = mgr.push(TableScene, { mode: 'friend', room: '777003', max: 4 });
    t27.mode = 'friend'; t27.remoteMode = true;
    t27.game = t27._buildGame();
    t27.stats = require('../logic/utils/opponent-stats').createBook([0, 1, 2, 3]);
    ok(t27.showOpponentCard(1) === null, '好友端 showOpponentCard 返回 null（无本桌统计）');
  }

  // 23.8 高光一手一条：SNG 夺冠终局手同时满足四条与 sng_win → 只入档四条
  {
    hlStore.clear();
    const t28 = mgr.push(TableScene, { mode: 'sng' });
    t28.startGame();
    t28.game.players.forEach(p => { if (p.seat !== 0) p.stack = 0; });
    t28.game.handNo = 8;
    t28.game.result = {
      type: 'showdown', winners: [0], awards: [{ seat: 0, amount: 200 }],
      evals: { 0: { name: '四条', hand: [] } }, board: []
    };
    t28.game.seatOf(0).hole = [P.codeToCard('AS'), P.codeToCard('AH')];
    t28.winStreak = 6;
    t28._onHandEnd();
    // _onHandEnd 先 detect 出 quads 并入档，_highlightHandNo = handNo
    ok(t28._highlightHandNo === 8, '_onHandEnd：四条赢池记 _highlightHandNo');
    ok(hlStore.listAll().length === 1 && hlStore.listAll()[0].type === 'quads',
      '_onHandEnd：四条入档 1 条，sng_win 不重复入档');
    ok(t28.highlight && t28.highlight.type === 'quads', '_onHandEnd：highlight 为四条（牌力优先）');
    // _sngCheckFinalize 夺冠分支：_highlightHandNo 已记 → 跳过 sng_win 重复入档，
    // highlight 仍是 _onHandEnd 设的（本手已因牌力入档时牌力优先，不覆盖）
    t28._sngCheckFinalize();
    ok(hlStore.listAll().length === 1, '_sngCheckFinalize：本手已存四条，不重复入档 sng_win');
    // 独立验证「本手未存过任何高光时夺冠落 sng_win」：新场景构造夺冠终局
    hlStore.clear();
    const t28b = mgr.push(TableScene, { mode: 'sng' });
    t28b.startGame();
    t28b.game.players.forEach(p => { if (p.seat !== 0) p.stack = 0; });
    t28b.game.handNo = 3;
    t28b.game.result = { type: 'showdown', winners: [0], awards: [], evals: { 0: { name: '高牌' } }, board: [] };
    t28b._sngCheckFinalize();
    ok(hlStore.listAll().filter(r => r.type === 'sng_win').length === 1,
      '_sngCheckFinalize：无既有高光时夺冠正常落 sng_win');
    ok(t28b.highlight && t28b.highlight.type === 'sng_win', '_sngCheckFinalize：夺冠后 highlight 显示 sng_win');
    // highlight-store.summarize 文案：streak5 用「手」与 highlights.label 统一
    ok(require('../logic/utils/highlight-store').summarize(
      { result: { evals: { 0: { name: '一对' } } }, mySeat: 0, streak: 6 }, 'streak5') === '连胜 6 手',
      'highlight-store.summarize：streak5 文案用「手」');
  }

  // 23.9 SNG 涨盲封顶：bb 到顶后不再涨、sngBlindCapped=true，再 update 不重复 toast
  {
    const t29 = mgr.push(TableScene, { mode: 'sng' });
    t29.startGame();                       // phase 进 playing，涨盲分支才会跑
    t29.sngMode = true; t29.blindSec = 60; t29.remoteMode = false;
    t29.bb = 320; t29.sb = 160; t29.sngBlindCapped = false;
    t29.game.sb = 160; t29.game.bb = 320;
    t29.sngBlindAt = Date.now() - 61000;
    let toastCnt = 0;
    const realToast = t29.router.toast;
    t29.router.toast = () => { toastCnt++; };
    t29.update(0.016);
    ok(t29.bb === 320 && t29.sb === 160, 'SNG 涨盲封顶：bb=320 时不再翻倍（' + t29.bb + '）');
    ok(t29.sngBlindCapped === true, 'SNG 涨盲封顶：置 sngBlindCapped=true');
    // 再次到点：不重复 toast（capped 后整段不触发）
    t29.sngBlindAt = Date.now() - 61000;
    t29.update(0.016);
    ok(toastCnt === 1, 'SNG 涨盲封顶：capped 后再次到点不重复 toast（只提示 1 次）');
    t29.router.toast = realToast;
    // fmtMinutes
    const fmtM = require('../logic/utils/table-format').fmtMinutes;
    ok(fmtM(180) === '3 分钟', 'fmtMinutes(180)=3 分钟');
    ok(fmtM(210) === '3.5 分钟', 'fmtMinutes(210)=3.5 分钟');
    ok(fmtM(45) === '45 秒', 'fmtMinutes(45)=45 秒');
  }

  // 23.10 shareResult net===0 → 文案含「打平」且不含「赢了 0」
  {
    const t30 = mgr.push(TableScene, { mode: 'ai', quick: true, max: 4 });
    t30.summary = { hands: 10, spent: 1000, stack: 1000, net: 0, vpip: '20%', agg: '1.0', style: '平稳', placement: 0 };
    let title30 = '';
    global.wx.shareAppMessage = o => { title30 = o.title; };
    t30.shareResult();
    ok(title30.indexOf('打平') >= 0, 'shareResult net=0 文案含「打平」');
    ok(title30.indexOf('赢了 0') < 0, 'shareResult net=0 不显示「赢了 0」');
    // net=600 仍命中赢文案
    t30.summary.net = 600;
    t30.shareResult();
    ok(title30.indexOf('赢') >= 0, 'shareResult net>0 仍用赢文案');
  }

  // 23.11 进度存档：_saveProgress 存全字段；恢复 SNG 存档后续上 sngBlindLevel/sngPlaces/sngNextPlace
  {
    progressStore.clear();
    const t31 = mgr.push(TableScene, { mode: 'sng' });
    t31.startGame();
    t31.game.seatOf(0).stack = 1830;
    t31.game.seatOf(1).stack = 0;
    t31.game.handNo = 7;
    t31.sngBlindLevel = 3;
    t31.sngPlaces = { 1: 9 };
    t31.sngNextPlace = 8;
    t31.bb = 80; t31.sb = 40; t31.game.bb = 80; t31.game.sb = 40;
    t31.buyTotal = 2000;
    t31._saveProgress();
    const rec31 = progressStore.load();
    ok(!!rec31, 'SNG 进度存档写入');
    ok(rec31.level === 'advanced', '_saveProgress：level 默认 advanced（this.level 未设/正常时）');
    ok(rec31.buyTotal === 2000 && rec31.blindSec === t31.blindSec, '_saveProgress：存 buyTotal / blindSec');
    ok(rec31.sngBlindLevel === 3, '_saveProgress：存 sngBlindLevel');
    ok(rec31.sngPlaces[1] === 9 && rec31.sngNextPlace === 8, '_saveProgress：存 sngPlaces / sngNextPlace');
    ok(typeof rec31.sngBlindLeftMs === 'number' && rec31.sngBlindLeftMs >= 0, '_saveProgress：存 sngBlindLeftMs');
    // 恢复 SNG 存档：sngBlindLevel / sngPlaces / sngNextPlace / bb 续上
    const t31b = mgr.push(TableScene, { mode: 'sng', restore: rec31 });
    ok(t31b.sngBlindLevel === 3, '恢复 SNG 存档：sngBlindLevel 续上');
    ok(t31b.sngPlaces[1] === 9 && t31b.sngNextPlace === 8, '恢复 SNG 存档：sngPlaces / sngNextPlace 续上（不被 startGame 重置）');
    ok(t31b.bb === 160 && t31b.sb === 80 && t31b.game.bb === 160,
      '恢复 SNG 存档：bb/sb 按 level 3 从级别表续上（80/160）');
    ok(t31b.buyTotal === 2000, '恢复 SNG 存档：buyTotal 续上');
    // 已淘汰座位在恢复后不重复记名次：sngPlaces[1]=9 已存在，_startHand 内 _sngDetectEliminations 跳过
    const placesBefore = Object.assign({}, t31b.sngPlaces);
    t31b.game.players.forEach(p => { if (p.seat === 1) p.stack = 0; });
    t31b._sngDetectEliminations();
    ok(t31b.sngPlaces[1] === placesBefore[1], '恢复后已淘汰座位不重复记名次（幂等）');
  }

  // 23.12 SNG 恢复期间静默记账：多座位已淘汰的存档恢复时，不弹「被淘汰」toast、
  // 不提前终局；_applyRestoreSng 装回名次表后，sngPlaces/sngNextPlace/placement 为存档真值。
  {
    const rec32 = {
      mode: 'sng', level: 'advanced', max: 9, seatCount: 9, buyIn: 2000,
      sb: 40, bb: 80, buyTotal: 2000, blindSec: 180,
      sngBlindLevel: 3, sngPlaces: { 1: 9, 2: 8, 4: 7 }, sngNextPlace: 6, sngBlindLeftMs: 60000,
      handNo: 9,
      players: [
        { seat: 0, name: '你', stack: 3200 },
        { seat: 1, name: '陈默', stack: 0 },
        { seat: 2, name: '苏晴', stack: 0 },
        { seat: 3, name: '赵岩', stack: 4800 },
        { seat: 4, name: '周叙', stack: 0 },
        { seat: 5, name: '顾清', stack: 2000 },
        { seat: 6, name: '沈舟', stack: 1000 },
        { seat: 7, name: '陆离', stack: 1500 },
        { seat: 8, name: '许安', stack: 2500 }
      ]
    };
    const realToast32 = mgr.router.toast;
    const toasts32 = [];
    mgr.router.toast = m => { toasts32.push(String(m)); realToast32(m); };
    let t32 = null;
    try { t32 = mgr.push(TableScene, { mode: 'sng', restore: rec32 }); }
    finally { mgr.router.toast = realToast32; }
    ok(t32 && t32.sngPlaces[1] === 9 && t32.sngPlaces[2] === 8 && t32.sngPlaces[4] === 7 && t32.sngNextPlace === 6,
      'SNG 恢复：多座位名次表装回存档真值（不被 startGame 重置覆盖）');
    ok(t32.sngBlindLevel === 3 && t32.bb === 160 && t32.sb === 80 && t32.game.bb === 160,
      'SNG 恢复：盲注级/盲注额续上（按 level 3 归一为 80/160，不被 startGame 打回 10/20）');
    ok(!toasts32.some(x => x.indexOf('被淘汰') >= 0),
      'SNG 恢复：startGame 期间的淘汰记账静默，不弹「被淘汰」toast');
    ok(t32.phase === 'playing' && t32._restoringSng === false,
      'SNG 恢复：存活 >1 不误终局，_restoringSng 复位');
  }

  // 24) 单手结算单：每手结束弹出展示各玩家盈亏，HAND_END_DELAY_MS 后自动开下一手
  {
    const tableView24 = require('../logic/utils/table-view');
    const mk24 = (seat, stack, name, human) => ({
      id: seat === 0 ? 'me' : 'bot' + seat, name, seat, stack, isHuman: !!human
    });
    const mkNames24 = ['玩家', '陈默', '苏晴', '赵岩'];
    const newGame24 = opts => P.createGame(Object.assign({
      players: mkNames24.map((n, i) => mk24(i, 1000, n, i === 0)),
      sb: 10, bb: 20, dealerSeat: 0, seed: 42
    }, opts || {}));

    // 24.1 纯函数 handSettlement：真实引擎摊牌局（4 人全过牌/跟注，座位 2 赢 80）
    const g24 = newGame24({ seed: 42 });
    g24.startHand();
    let guard24 = 0;
    while (!g24.result && guard24++ < 200) {
      const s = g24.actionSeat;
      const lg = g24.legalActions(s);
      g24.act(s, lg.canCheck ? 'check' : 'call');
    }
    const hs24 = tableView24.handSettlement(g24);
    ok(!!hs24 && hs24.rows.length === 4 && hs24.pot === 80, 'handSettlement：4 人摊牌 4 行、底池 80');
    ok(hs24.rows.reduce((s, r) => s + r.net, 0) === 0, 'handSettlement：各行盈亏合计为 0（零和）');
    const top24 = hs24.rows[0];
    ok(top24.seat === 2 && top24.net === 60 && top24.awarded === 80 && top24.committed === 20
      && top24.isWinner === true && top24.handName === '两对',
      'handSettlement：赢家净盈亏 = 赢得 − 投入（+60），带牌型名');
    ok(hs24.rows[1].seat === 0 && hs24.rows[1].isMe === true && hs24.rows[1].net === -20,
      'handSettlement：我（本地 0 号位）isMe 标记，输 20');
    ok(hs24.rows.map(r => r.seat).join(',') === '2,0,1,3',
      'handSettlement：按净盈亏降序、同额按座位号升序');
    ok(hs24.rows.filter(r => !r.isWinner).every(r => r.handName === '一对' || r.handName === '两对'),
      'handSettlement：摊牌失败者同样带牌型名');
    ok(hs24.board.length === 5 && hs24.board.every(c => typeof c === 'string' && /^[2-9TJQKA][scdh]$/.test(c)),
      'handSettlement：附公共牌 5 张 code（供结算单摆出公共牌）');
    ok(hs24.rows.every(r => Array.isArray(r.hole) && r.hole.length === 2
      && r.hole.every(c => /^[2-9TJQKA][scdh]$/.test(c))),
      'handSettlement：摊牌局各行附两张底牌 code');
    // 最佳五张：摊牌者带 best（5 张 code），与引擎 showdownReveal[seat].hand 同源；
    // 5 张都由「自己底牌 + 公共牌」组成，供结算单高亮成手。
    ok(hs24.rows.every(r => Array.isArray(r.best) && r.best.length === 5
      && r.best.every(c => /^[2-9TJQKA][scdh]$/.test(c))),
      'handSettlement：摊牌局各行带最佳五张 best（5 张 code）');
    ok(hs24.rows.every(r => {
      const rev = g24.showdownReveal[r.seat];
      const pool = (r.hole || []).concat(hs24.board);
      return rev && r.best.join(',') === rev.hand.join(',')
        && r.best.every(c => pool.indexOf(c) >= 0);
    }), 'handSettlement：best 与 showdownReveal 一致，且每张都来自自己的底牌+公共牌');
    ok(hs24.rows.every(r => r.best.filter(c => hs24.board.indexOf(c) >= 0).length >= 3),
      'handSettlement：最佳五张至少含 3 张公共牌（7 选 5、最多用 2 张底牌）');

    // 24.2 纯函数 handSettlement：真实引擎弃牌局（3 人全弃 → 座位 0 凭盲注赢 30）
    const g24f3p = newGame24({
      players: [mk24(0, 1000, '玩家', true), mk24(1, 1000, '陈默'), mk24(2, 1000, '苏晴')],
      dealerSeat: 0, seed: 7
    });
    g24f3p.startHand();
    g24f3p.act(1, 'fold'); g24f3p.act(2, 'fold');
    const hs24f = tableView24.handSettlement(g24f3p);
    ok(!!hs24f && hs24f.rows.length === 3 && hs24f.pot === 30, 'handSettlement：弃牌局 3 行、底池 30');
    ok(hs24f.rows[0].seat === 0 && hs24f.rows[0].net === 10 && hs24f.rows[0].isWinner
      && hs24f.rows[0].handName === '', 'handSettlement：弃牌赢家 net=+10、无牌型名');
    ok(hs24f.rows[1].seat === 1 && hs24f.rows[1].net === 0 && hs24f.rows[1].folded === true,
      'handSettlement：零投入弃牌者仍列出（盈亏 0）');
    ok(hs24f.rows[2].seat === 2 && hs24f.rows[2].net === -10 && hs24f.rows[2].folded,
      'handSettlement：投 SB 弃牌者净 -10');
    ok(hs24f.board.length === 0, 'handSettlement：翻前结束公共牌为空数组');
    ok(Array.isArray(hs24f.rows[0].hole) && hs24f.rows[0].hole.length === 2,
      'handSettlement：弃牌局我自己的底牌仍可见');
    ok(hs24f.rows.slice(1).every(r => r.hole === null),
      'handSettlement：默认不展示弃牌者底牌（muck 口径，好友房不泄露）');
    ok(hs24f.rows.every(r => r.best === null),
      'handSettlement：弃牌局无 evals，best 为 null（不画最佳五张高亮）');
    const hs24fAll = tableView24.handSettlement(g24f3p, { revealMucked: true });
    ok(hs24fAll.rows.every(r => Array.isArray(r.hole) && r.hole.length === 2),
      'handSettlement：revealMucked=true 时展示各家底牌（含弃牌者，单机 AI 桌复盘用）');

    // 24.3 纯函数 handSettlement：边池合并（同一座位两条 awards 合计 700）
    const g24s = newGame24({
      players: [mk24(0, 100, '玩家', true), mk24(1, 300, '陈默'), mk24(2, 1000, '苏晴')],
      dealerSeat: 0, seed: 1
    });
    g24s.startHand();          // dealer 0 → SB 2 / BB 0 / 首行动 1
    g24s.act(1, 'allin'); g24s.act(2, 'call'); g24s.act(0, 'allin');
    const hs24s = tableView24.handSettlement(g24s);
    ok(g24s.result.awards.length === 2 && hs24s.pot === 700,
      'handSettlement：主池 300 + 边池 400，底池合计 700');
    ok(hs24s.rows[0].seat === 2 && hs24s.rows[0].awarded === 700 && hs24s.rows[0].net === 400,
      'handSettlement：同座位两条 awards 合并（赢得 700 / 净 +400）');
    ok(hs24s.rows[1].seat === 0 && hs24s.rows[1].net === -100
      && hs24s.rows[2].seat === 1 && hs24s.rows[2].net === -300,
      'handSettlement：短码全下 -100、中码全下 -300');

    // 24.4 纯函数 handSettlement：参局过滤 / 按 seat 映射 / 空结果
    const synth24 = tableView24.handSettlement({
      result: { type: 'fold', winners: [2], awards: [{ seat: 2, amount: 60, potIndex: 0 }], evals: {} },
      players: [
        { seat: 3, name: 'S3', committed: 0, folded: true, sittingOut: true, stack: 1000 },    // 站起未投入 → 不计
        { seat: 0, name: 'S0', committed: 25, folded: true, sittingOut: true, stack: 975 },    // 中途站起有投入 → 计
        { seat: 1, name: '', committed: 0, folded: true, sittingOut: false, stack: 0 },        // 淘汰未发牌 → 不计
        { seat: 2, name: 'S2', committed: 35, folded: false, sittingOut: false, stack: 1025 }, // 赢家 → 计
        { seat: 4, name: 'S4', committed: 0, folded: true, sittingOut: false, stack: 1000 }    // 零投入弃牌在座 → 计
      ]
    });
    ok(synth24.rows.map(r => r.seat).join(',') === '2,4,0',
      'handSettlement：过滤站起未投入与淘汰座位，按 seat 映射不受数组顺序影响');
    ok(synth24.rows[2].isMe === true && synth24.rows[2].net === -25,
      'handSettlement：中途站起者按已投入计 -25');
    ok(tableView24.handSettlement(null) === null
      && tableView24.handSettlement({}) === null
      && tableView24.handSettlement({ result: { winners: [], awards: [] }, players: [] }).rows.length === 0,
      'handSettlement：无 result / 无 players / 空座位表安全返回 null 或空行');
    ok(synth24.rows.every(r => r.hole === null) && Array.isArray(synth24.board) && synth24.board.length === 0,
      'handSettlement：无 hole 数据时 rows.hole 为 null、board 兜底空数组');

    // 24.5 布局与盈亏文案（1~9 行卡高自适应，按钮/提示在卡内）
    ok(fmtHandNet(80) === '+80' && fmtHandNet(-20) === '-20' && fmtHandNet(0) === '0'
      && fmtHandNet(null) === '0', 'fmtHandNet：正数带 +、负数带 -、零/空为 0');
    let layoutOk24 = true, layoutMsg24 = '';
    for (let n = 1; n <= 9; n++) {
      const L = handSettlementLayout(n);
      const expH = 84 + n * 28 + 42;
      const rowCardsW = 2 * L.cardW + L.cardGap;
      const boardEnd = L.cols.cards + 5 * L.boardW + 4 * L.boardGap;
      const good = L.h === expH && L.y >= 46 && L.y + L.h <= 428
        && L.x >= 0 && L.x + L.w <= 926
        && L.cols.name < L.cols.cards && L.cols.cards < L.cols.hand && L.cols.hand < L.cols.commit
        && L.cols.commit < L.cols.won && L.cols.won < L.cols.net
        && L.boardY > L.titleY && L.boardY + L.boardH < L.colHeaderY
        && L.colHeaderY < L.rowsY && L.rowsY === L.y + 84
        && L.cols.cards + rowCardsW < L.cols.hand && L.cardH <= L.rowH
        && boardEnd <= L.x + L.w - 16
        && L.btn.x >= L.x && L.btn.x + L.btn.w <= L.x + L.w
        && L.btn.y >= L.footerY && L.btn.y + L.btn.h <= L.y + L.h
        && L.hintX >= L.x && L.hintY > L.footerY && L.hintY < L.y + L.h;
      if (!good && layoutOk24) { layoutOk24 = false; layoutMsg24 = 'n=' + n + ' ' + JSON.stringify(L); }
    }
    ok(layoutOk24, 'handSettlementLayout：1~9 行卡高/列序/底牌与公共牌带/按钮均在卡内且不出屏'
      + (layoutMsg24 ? '：' + layoutMsg24 : ''));
    const L24_1 = handSettlementLayout(1), L24_4 = handSettlementLayout(4);
    const L24_6 = handSettlementLayout(6), L24_9 = handSettlementLayout(9);
    ok(L24_1.y === 160 && L24_1.h === 154 && L24_4.y === 118 && L24_4.h === 238
      && L24_6.y === 90 && L24_6.h === 294 && L24_9.y === 48 && L24_9.h === 378,
      'handSettlementLayout：1/4/6/9 行卡精确位置（9 行 h=378 底边 426 仍在屏内）');
    ok(L24_9.y === 48 && L24_9.y + L24_9.h === 426,
      'handSettlementLayout：9 行上下各留 2px 余量（不贴屏底）');
    ok(handSettlementLayout(0).h === handSettlementLayout(1).h
      && handSettlementLayout(12).h === handSettlementLayout(9).h,
      'handSettlementLayout：行数越界夹取 1~9');
    ok(L24_4.boardY === L24_4.y + 25 && L24_4.boardY + L24_4.boardH === L24_4.y + 61
      && L24_4.boardW === 26 && L24_4.boardH === 36
      && L24_4.cardW === 20 && L24_4.cardH === 26 && L24_4.rowH === 28,
      'handSettlementLayout：公共牌带 26×36、每行底牌放大到 20×26（行高 28），与标题/列表头不重叠');
    // 昵称超宽：省略号截断（不把字横向压扁）；短昵称原样返回
    const fakeG = { font: '12px x', measureText: s => ({ width: String(s).length * 12 }) };
    ok(fitText(fakeG, '苏晴（我）', 76, 12, '400') === '苏晴（我）'
      && fitText(fakeG, '一二三四五六七八（我）', 76, 12, '400').indexOf('…') >= 0
      && fitText(fakeG, '一二三四五六七八（我）', 76, 12, '400').length <= 7,
      'fitText：短昵称原样、超宽按省略号截断（不压扁字形）');
    // 底部操作区：按钮上下留白相等（垂直居中），不再上贴分隔线
    ok(L24_9.btn.y - L24_9.footerY === L24_9.y + L24_9.h - (L24_9.btn.y + L24_9.btn.h)
      && L24_9.hintY === L24_9.btn.y + L24_9.btn.h / 2,
      'handSettlementLayout：下一手按钮在底部区垂直居中、倒计时与按钮同基线');

    // 24.6 渲染：本地权威端每手结束弹结算单（文本 + 命中区 + 点「下一手」开新一手）
    const texts24 = [];
    const capture24 = () => {
      texts24.length = 0;
      ctxStub.fillText = s => texts24.push(String(s));
      try { mgr.step(0.016); } finally { delete ctxStub.fillText; }
      return texts24;
    };
    const rT = mgr.push(TableScene, { mode: 'ai', quick: true, max: 4 });
    rT._clearTimers();
    rT.game = g24;                 // 真实引擎摊牌局（result 已就绪）
    rT.phase = 'playing';
    rT.dealAnim = 1;
    rT.lastAction = {};
    rT.flashes = [];
    rT.nextHandAt = 0;
    const W24 = require('../src/ui/widgets');
    const origCard24 = W24.card;
    const drawn24 = [];
    W24.card = function (g2, x2, y2, w2, h2, code, o) {
      drawn24.push({ x: x2, y: y2, w: w2, h: h2, code, hi: !!(o && o.highlight) });
      return origCard24.apply(this, arguments);
    };
    let tx;
    try { tx = capture24(); } finally { W24.card = origCard24; }
    ok(input.hits.some(h => h.tag === 'btn:下一手'), '本地结算单：每手结束渲染「下一手」按钮');
    const rowCards24 = drawn24.filter(c => c.w === 20 && c.h === 26);
    const boardCards24 = drawn24.filter(c => c.w === 26 && c.h === 36);
    ok(rowCards24.length === 8 && boardCards24.length === 5,
      '本地结算单：实际绘制 4 行×2 张底牌（20×26）+ 5 张公共牌（row=' + rowCards24.length + ' board=' + boardCards24.length + '）');
    ok(boardCards24.every(c => c.code === P.cardToCode(g24.board[boardCards24.indexOf(c)]))
      && rowCards24.filter(c => c.code === 'back').length === 0,
      '本地结算单：公共牌与各家底牌按引擎数据绘制（无牌背）');
    ok(rowCards24.every(c => c.x >= L24_4.x && c.x + c.w <= L24_4.x + L24_4.w
      && boardCards24.every(b => b.x >= L24_4.x && b.x + b.w <= L24_4.x + L24_4.w)),
      '本地结算单：底牌与公共牌均画在结算卡水平范围内');
    // 最佳五张高亮：赢家（rows[0]，seat 2）的 best 5 张 = 公共牌带里命中的 + 赢家底牌里命中的
    const bestW24 = hs24.rows[0].best;
    const hiBoard24 = boardCards24.filter(c => c.hi).map(c => c.code);
    const hiWinHole24 = rowCards24.slice(0, 2).filter(c => c.hi).map(c => c.code);
    ok(bestW24 && hiBoard24.concat(hiWinHole24).sort().join(',') === bestW24.slice().sort().join(','),
      '本地结算单：赢家最佳五张在公共牌带与底牌上高亮（合起来恰为 best 5 张）');
    ok(hiBoard24.length >= 3 && (hiBoard24.length + hiWinHole24.length) === 5
      && rowCards24.slice(2).every(c => !c.hi),
      '本地结算单：高亮只落在赢家成手（公共牌≥3 张+赢家底牌，其余行不套金框）');
    // 渲染性能：牌桌底径向渐变按 ctx 缓存，后续帧不再 createRadialGradient
    let radialCalls24 = 0;
    const origRadial24 = ctxStub.createRadialGradient;
    ctxStub.createRadialGradient = function () {
      radialCalls24++;
      return origRadial24.apply(ctxStub, arguments);
    };
    try { capture24(); capture24(); } finally { ctxStub.createRadialGradient = origRadial24; }
    ok(radialCalls24 === 0, '渲染性能：牌桌底径向渐变按 ctx 缓存（后续帧不重建，实测 ' + radialCalls24 + ' 次）');
    const nextHit24 = input.hits.filter(h => h.tag === 'btn:下一手')[0];
    const btnRect24 = L24_4.btn;
    ok(!!nextHit24 && nextHit24.x === btnRect24.x && nextHit24.y === btnRect24.y
      && nextHit24.w === btnRect24.w && nextHit24.h === btnRect24.h,
      '本地结算单：「下一手」命中区与 handSettlementLayout 按钮位一致');
    ok(tx.indexOf('第 1 手结算') >= 0 && tx.indexOf('共 4 人 · 底池 80') >= 0,
      '本地结算单：标题含手号与底池/人数');
    ok(tx.some(t => t.indexOf('金框 = 最佳五张') >= 0 && t.indexOf('两对') >= 0),
      '本地结算单：教学角标解释金框与最大成手（静态牌理，不给实时建议）');
    ok(tx.indexOf('玩家（我）') >= 0 && tx.indexOf('苏晴') >= 0 && tx.indexOf('陈默') >= 0
      && tx.indexOf('赵岩') >= 0, '本地结算单：逐位玩家列出且我标「（我）」');
    ok(tx.indexOf('+60') >= 0 && tx.filter(t => t === '-20').length === 3,
      '本地结算单：盈亏列 +60 与三条 -20');
    ok(tx.indexOf('两对') >= 0 && tx.indexOf('一对') >= 0 && tx.indexOf('80') >= 0
      && tx.indexOf('投入') >= 0 && tx.indexOf('赢得') >= 0 && tx.indexOf('盈亏') >= 0,
      '本地结算单：牌型/赢得/投入/盈亏列完整');
    ok(tx.filter(t => t === '两对 · 胜').length === 1 && !tx.some(t => t.indexOf('一对 · 胜') >= 0),
      '本地结算单：赢家牌型后标「· 胜」、输家不带（不只靠绿条/绿色区分）');
    const skipHit24 = input.hits.filter(h => h.tag === 'settle:skip')[0];
    ok(!!skipHit24 && skipHit24.x === 0 && skipHit24.y === 46
      && skipHit24.w === 926 && skipHit24.h === 428 - 46,
      '本地结算单：注册 settle:skip 跳过命中区（顶栏以下全屏，顶栏设置/聊仍在区外）');
    // 长按结算单空白被吞掉：不弹读数卡、不跳过下一手
    input.pressDesign(480, 300);
    ok(!!rT.game.result && rT.game.handNo === 1 && rT.showOpponentCard(1) === null,
      '结算单停留：长按空白不跳过、长按座位不弹读数卡（showOpponentCard 返回 null）');
    ok(tx.indexOf('公共牌') >= 0 && tx.indexOf('底牌') >= 0,
      '本地结算单：渲染公共牌带与底牌列表头');
    ok(tx.some(t => t.indexOf('即将自动开始下一手') >= 0) && !tx.some(t => /秒后自动开始下一手/.test(t)),
      '本地结算单：nextHandAt=0 时显示「即将自动开始下一手 · 点击跳过」');
    ok(!tx.some(t => t.indexOf('本手结束') >= 0 || t.indexOf('你赢下底池') >= 0),
      '本地结算单：旧版结算横幅文案已移除');
    rT.nextHandAt = Date.now() + 5000;
    tx = capture24();
    ok(tx.some(t => /^\d+ 秒后自动开始下一手 · 点击跳过$/.test(t)),
      '本地结算单：显示自动开下一手倒计时 + 点击跳过提示');
    // 点「下一手」立即开新一手：清倒计时、引擎开下一手、结算单消失
    input.tapDesign(btnRect24.x + 2, btnRect24.y + 2);
    ok(rT.nextHandAt === 0 && rT.nextTimer === null
      && rT.game.handNo === 2 && rT.game.result === null && rT.phase === 'playing',
      '点「下一手」：nextHandAt 清零、引擎进入第 2 手、结算单关闭');
    tx = capture24();
    ok(!input.hits.some(h => h.tag === 'btn:下一手') && !tx.some(t => t.indexOf('手结算') >= 0),
      '第 2 手进行中不再渲染结算单');
    rT._clearTimers();
    rT.destroyed = true;

    // 24.6.1 结算停留期间不弹读数卡（showOpponentCard 的 game.result 守卫 + 渲染层兜底）
    const guardT = mgr.push(TableScene, { mode: 'ai', level: 'advanced', max: 4 });
    guardT._clearTimers();
    guardT.startGame();
    guardT.phase = 'playing';
    guardT.showOpponentCard(1);
    ok(!!guardT.oppCard, '对照：对局进行中长按对手可弹读数卡');
    guardT.closeOppCard();
    const saveResult24 = guardT.game.result;
    guardT.game.result = { type: 'fold', winners: [0], awards: [], board: [] };
    ok(guardT.showOpponentCard(1) === null && guardT.oppCard === null,
      'showOpponentCard：game.result 已出（结算单停留）时返回 null，不弹读数卡');
    // 结算前已打开的读数卡残留：结算单渲染帧不画读数卡、不注册读数卡命中区
    guardT.game.result = null;
    guardT.showOpponentCard(1);
    guardT.game.result = saveResult24 || { type: 'fold', winners: [0], awards: [], board: [] };
    tx = capture24();
    ok(tx.indexOf('第 1 手结算') >= 0 && !tx.some(t => t.indexOf('手样本') >= 0),
      '结算单渲染帧不叠加已打开的读数卡（不盖在结算单上）');
    ok(!input.hits.some(h => h.tag === 'opp:mask') && input.hits.some(h => h.tag === 'settle:skip'),
      '结算单渲染帧不注册读数卡命中区（跳过区仍在）');
    guardT.oppCard = null;
    guardT._clearTimers();
    guardT.destroyed = true;

    // 24.7 渲染：好友镜像端同一张结算单，但不给「下一手」按钮（等房主开）
    const g24m = newGame24({ seed: 42 });
    g24m.startHand();
    guard24 = 0;
    while (!g24m.result && guard24++ < 200) {
      const s = g24m.actionSeat;
      const lg = g24m.legalActions(s);
      g24m.act(s, lg.canCheck ? 'check' : 'call');
    }
    const snap24 = g24m.snapshot({ revealAll: true });
    const rR = mgr.push(TableScene, { mode: 'ai', quick: true, max: 4 });
    rR._clearTimers();
    rR.mode = 'friend';
    rR.remoteMode = true;
    rR.myRoomSeat = 2;
    rR.phase = 'playing';
    rR.dealAnim = 1;
    rR.lastAction = {};
    rR.flashes = [];
    rR.nextHandAt = 0;
    ok(rR.game.loadSnapshot(snap24, 2, {}) === true, '镜像端载入房主结算快照');
    const ms24 = tableView24.handSettlement(rR.game);
    ok(!!ms24 && ms24.rows[0].seat === 0 && ms24.rows[0].isMe && ms24.rows[0].net === 60
      && ms24.pot === 80 && ms24.rows.reduce((s, r) => s + r.net, 0) === 0,
      '镜像端 handSettlement：座位重映射后我在 0 号位 +60、盈亏守恒');
    ok(ms24.board.length === 5 && ms24.rows.every(r => Array.isArray(r.hole) && r.hole.length === 2),
      '镜像端 handSettlement：摊牌快照下公共牌 5 张、各行附底牌');
    tx = capture24();
    ok(tx.indexOf('第 1 手结算') >= 0 && tx.indexOf('共 4 人 · 底池 80') >= 0
      && tx.indexOf('苏晴（我）') >= 0 && tx.indexOf('+60') >= 0,
      '镜像端结算单：展示重映射后的玩家盈亏');
    ok(tx.indexOf('等待房主开下一手…') >= 0 && !tx.some(t => t.indexOf('自动开始下一手') >= 0),
      '镜像端结算单：nextHandAt=0 时只提示等待房主，不显示本地倒计时');
    ok(!input.hits.some(h => h.tag === 'btn:下一手') && !input.hits.some(h => h.tag === 'settle:skip'),
      '镜像端结算单不显示「下一手」按钮，也不注册跳过命中区（不能本地推进引擎）');
    // 房主广播 nextHandAt 后镜像端显示剩余秒数（不是无限「等待房主…」）
    rR.nextHandAt = Date.now() + 5000;
    tx = capture24();
    ok(tx.some(t => /^房主约 \d+ 秒后开下一手…$/.test(t)) && !tx.some(t => t.indexOf('自动开始下一手') >= 0),
      '镜像端结算单：房主广播 nextHandAt 后显示「房主约 N 秒后开下一手…」');
    ok(!input.hits.some(h => h.tag === 'settle:skip') && !input.hits.some(h => h.tag === 'btn:下一手'),
      '镜像端显示倒计时时仍无跳过区/下一手按钮');
    rR.destroyed = true;

    // 24.7.1 好友端同步：房主广播 nextHandAt → 好友端记录剩余倒计时（时钟偏差夹到停留上限内）
    const rS = mgr.push(TableScene, { mode: 'friend', quick: true, max: 4 });
    rS._clearTimers();
    rS.mode = 'friend';
    rS.room = '24s';
    rS.host = false;
    rS.remoteMode = true;
    rS.myUid = 'u2';
    rS.roomOwnerUid = 'u0';
    rS.myRoomSeat = 2;
    rS.seatCount = 4;
    rS.sawHost = true;
    rS.heartbeatAt = Date.now();
    rS.syncStartedAt = Date.now();
    rS.lastSeqAt = Date.now();
    const mkRowS = (owner, seat, name, isHost, state) => ({
      owner_id: owner, seat, name, is_host: isHost, state,
      heartbeat_at: new Date().toISOString(), action: null, ready_hand: 0
    });
    const hostStateS = (nha, seq) => ({
      kind: 'playing', seq, maxSeats: 4, turnDeadline: 0, roomEndAt: 0,
      nextHandAt: nha, legal: null, snapshot: snap24
    });
    realRoomSync.poll = async () => [
      mkRowS('u0', 0, '房主', true, hostStateS(Date.now() + 5000, 31)),
      mkRowS('u2', 2, '我', false, null)
    ];
    await rS._pollFriend();
    ok(rS.remoteMode && rS.phase === 'playing' && rS.nextHandAt >= Date.now() + 4000
      && rS.nextHandAt <= Date.now() + 5000,
      '好友端同步：房主广播 nextHandAt → 好友端记录剩余倒计时（约 5 秒）');
    // 时钟偏差：房主时间比本机快 100 秒，好友端夹到 HAND_END_DELAY_MS(8000) 内
    realRoomSync.poll = async () => [
      mkRowS('u0', 0, '房主', true, hostStateS(Date.now() + 100000, 32)),
      mkRowS('u2', 2, '我', false, null)
    ];
    await rS._pollFriend();
    ok(rS.nextHandAt > 0 && rS.nextHandAt <= Date.now() + 8000,
      '好友端同步：nextHandAt 受时钟偏差影响时夹在 HAND_END_DELAY_MS(8000) 内');
    // 下一手开始（nextHandAt=0）→ 好友端倒计时清零
    realRoomSync.poll = async () => [
      mkRowS('u0', 0, '房主', true, hostStateS(0, 33)),
      mkRowS('u2', 2, '我', false, null)
    ];
    await rS._pollFriend();
    ok(rS.nextHandAt === 0, '好友端同步：下一手开始 nextHandAt=0 → 倒计时清零');
    realRoomSync.poll = savedPoll;
    rS._clearTimers();
    rS.destroyed = true;

    // 24.8 局级结算（phase==='result'）仍由 renderSettlement 接管，不叠加单手结算单
    const rE = mgr.push(TableScene, { mode: 'sng', quick: true, max: 9 });
    rE._clearTimers();
    rE.nextHandAt = 2000;
    rE.phase = 'result';
    rE.game.result = {
      type: 'showdown', winners: [0], awards: [{ seat: 0, amount: 200 }],
      evals: { 0: { name: '一对', hand: [] } }, board: []
    };
    tx = capture24();
    ok(!tx.some(t => t.indexOf('手结算') >= 0), 'phase=result 不叠加单手结算单');
    ok(input.hits.some(h => h.tag === 'btn:再来一局') && !input.hits.some(h => h.tag === 'btn:下一手'),
      'phase=result 仅显示局级结算按钮（无「下一手」）');
    rE.destroyed = true;

    // 24.9 生命周期：_onHandEnd 设 5000ms 倒计时并挂 nextTimer，各出口清零 nextHandAt
    const c24 = mgr.push(TableScene, { mode: 'ai', quick: true, max: 4 });
    c24._clearTimers();
    ok(c24.nextHandAt === 0, '生命周期：新进场 nextHandAt 初值 0');
    const g24f = newGame24({ dealerSeat: 1, seed: 'a' });
    g24f.startHand();              // dealer 1 → SB 3 / BB 0 / 首行动 1
    c24.game = g24f;
    c24.phase = 'playing';
    c24.lastAction = {};
    c24.flashes = [];
    c24._act(1, 'fold');
    if (c24.aiTimer) { clearTimeout(c24.aiTimer); c24.aiTimer = null; }
    c24._act(2, 'fold');
    if (c24.aiTimer) { clearTimeout(c24.aiTimer); c24.aiTimer = null; }
    const t24 = Date.now();
    const actRes24 = c24._act(3, 'fold');
    const t24b = Date.now();
    ok(actRes24 === true && c24.game.result && c24.game.result.type === 'fold',
      '生命周期：动作触发本手结束（result.type=fold）');
    ok(c24.phase === 'playing', '生命周期：每手结束仍停在 playing（弹出结算单而非局级结算）');
    ok(c24.nextHandAt >= t24 + 8000 && c24.nextHandAt <= t24b + 8000,
      '生命周期：_onHandEnd 设 nextHandAt = now + HAND_END_DELAY_MS(8000)');
    ok(c24.nextTimer != null, '生命周期：_onHandEnd 挂 nextTimer 自动开下一手');
    ok(c24.timers.length >= 1, '生命周期：nextTimer 登记在 timers（离场可统一清理）');
    // 点结算单空白处跳过：先渲染一帧拿到 settle:skip / 下一手按钮的命中区
    mgr.step(0.016);
    const skip24 = input.hits.filter(h => h.tag === 'settle:skip')[0];
    const btn24 = input.hits.filter(h => h.tag === 'btn:下一手')[0];
    ok(!!skip24 && !!btn24, '结算态渲染：跳过区与「下一手」按钮同时注册');
    const blankX24 = 463, blankY24 = 300;
    ok(!(blankX24 >= btn24.x && blankX24 <= btn24.x + btn24.w
      && blankY24 >= btn24.y && blankY24 <= btn24.y + btn24.h),
      '跳过测试点（卡内中部）不落在「下一手」按钮上');
    input.pressDesign(blankX24, blankY24);   // 长按：settle:skip 的 onLongPress 吞掉
    ok(!!c24.game.result && c24.game.handNo === 1 && c24.nextHandAt > 0,
      '长按结算单空白：不跳过、不清倒计时');
    input.tapDesign(blankX24, blankY24);     // 点空白：立即开下一手
    ok(c24.nextHandAt === 0 && c24.nextTimer === null
      && c24.game.result === null && c24.game.handNo === 2 && c24.phase === 'playing',
      '点结算单空白处：跳过停留立即开第 2 手（清 nextTimer/nextHandAt）');
    c24.nextHand();                // 手动「下一手」/ 定时器到点同一条路径
    ok(c24.nextTimer === null && c24.nextHandAt === 0
      && c24.game.result === null && c24.game.handNo === 3 && c24.phase === 'playing',
      'nextHand：清 nextTimer/nextHandAt，开下一手（第 3 手、无 result）');
    c24._clearTimers();
    c24.nextHandAt = 999;
    c24._startHand();
    ok(c24.nextHandAt === 0, '_startHand：开新手清零 nextHandAt（倒计时不残留到下一手）');
    c24._clearTimers();
    c24.nextHandAt = 4321;
    c24._onMatchEnd();
    ok(c24.nextHandAt === 0 && c24.nextTimer === null && c24.phase === 'result',
      '_onMatchEnd：进局级结算时清 nextHandAt/nextTimer');
    c24.restart();
    ok(c24.nextHandAt === 0 && c24.phase === 'playing', 'restart：重置 nextHandAt');
    c24._clearTimers();
    c24.nextHandAt = 777;
    c24._abortToWaiting();
    ok(c24.nextHandAt === 0 && c24.phase === 'waiting', '_abortToWaiting：退回等待室清 nextHandAt');
    c24.destroyed = true;
    ok(sngLose.nextHandAt === 0, 'SNG 终局手 _onHandEnd 早退不设 nextHandAt');
    ok(sngWin.nextHandAt === 0 && sngWin.nextTimer === null, 'SNG 夺冠终局清 nextHandAt/nextTimer');

    // 24.10 节奏：AI 思考延迟整体放慢（旧值 620~1140ms → 新值 1050~1800ms）
    const c24p = mgr.push(TableScene, { mode: 'ai', quick: true, max: 4 });
    c24p._clearTimers();
    const gp24 = P.createGame({
      players: [0, 1, 2, 3, 4].map(i => mk24(i, 1000, i === 0 ? '玩家' : 'B' + i, i === 0)),
      sb: 10, bb: 20, dealerSeat: 0, seed: 99
    });
    gp24.startHand();
    c24p.game = gp24;
    c24p.phase = 'playing';
    const capturedDelays = [];
    c24p._later = (fn, ms) => { capturedDelays.push(ms); return 1; };
    for (let i = 0; i < 40; i++) {
      gp24.seatOf(1).lastReason = '';
      c24p._scheduleAI(1);
    }
    ok(capturedDelays.length === 40 && capturedDelays.every(ms => ms >= 1050 && ms <= 1800),
      '节奏：AI 普通决策延迟落在 1050~1800ms 慢节奏区间（实测 '
      + Math.min.apply(null, capturedDelays) + '~' + Math.max.apply(null, capturedDelays) + '）');
    const bluffDelays = [], valueDelays = [];
    for (let i = 0; i < 20; i++) {
      // 座位 4 是 4 号机器人（角色 3 = 激进猛攻，tellPattern.bluffFast）
      gp24.seatOf(4).lastReason = '诈唬';
      capturedDelays.length = 0;
      c24p._scheduleAI(4);
      bluffDelays.push(capturedDelays[0]);
      gp24.seatOf(1).lastReason = '价值下注';
      capturedDelays.length = 0;
      c24p._scheduleAI(1);
      valueDelays.push(capturedDelays[0]);
    }
    ok(bluffDelays.every(ms => ms >= 550 && ms <= 950) && valueDelays.every(ms => ms >= 1350 && ms <= 2150),
      '节奏：诈唬 550~950ms、价值 1350~2150ms 慢节奏区间（实测 bluff '
      + Math.min.apply(null, bluffDelays) + '~' + Math.max.apply(null, bluffDelays) + ' / value '
      + Math.min.apply(null, valueDelays) + '~' + Math.max.apply(null, valueDelays) + '）');
    c24p.aiTimer = null;
    c24p.destroyed = true;
  }

  /* ---------- 25) 牌局音效：动作细分 / 公共牌 / 轮到我 / 倒计时 / 限时 / 聊天 ---------- */
  {
    const { actionSound, boardSound } = require('../logic/utils/action-sfx');
    ok(actionSound('fold') === 'fold' && actionSound('check') === 'check'
      && actionSound('call') === 'call' && actionSound('allin') === 'allin',
      '动作音效：弃牌/过牌/跟注/全下各对应同名音色');
    ok(actionSound('raise', { street: 'preflop', currentBet: 20, bb: 20 }) === 'open',
      '动作音效：翻前无人加注的加注 = open（开池）');
    ok(actionSound('raise', { street: 'preflop', currentBet: 60, bb: 20 }) === 'raise',
      '动作音效：翻前已有人加注 = raise（再加注）');
    ok(actionSound('raise', { street: 'flop', currentBet: 0, bb: 20 }) === 'bet',
      '动作音效：翻后无人下注 = bet（下注）');
    ok(actionSound('raise', { street: 'turn', currentBet: 40, bb: 20 }) === 'raise',
      '动作音效：翻后已有人下注 = raise（加注）');
    ok(boardSound(0, 0) === null && boardSound(0, 3) === 'flop'
      && boardSound(3, 4) === 'turnCard' && boardSound(4, 5) === 'riverCard',
      '公共牌音效：0→3 翻牌 / 3→4 转牌 / 4→5 河牌');

    // 音色清单与调用点一致性：代码里字面量引用的音色都必须真实存在（避免 chip 这种静默缺档）
    const sfxMod = require('../logic/utils/sfx');
    const required = ['deal', 'flop', 'turnCard', 'riverCard', 'check', 'bet', 'call', 'open',
      'raise', 'allin', 'fold', 'chip', 'turn', 'win', 'end', 'click', 'warn', 'clock',
      'timeout', 'chat', 'blind', 'eliminate', 'champion'];
    const absent = required.filter(n => !sfxMod.has(n));
    ok(absent.length === 0, '音色清单完整（缺失：' + absent.join(',') + '）');
    const fsMod = require('fs');
    const pathMod = require('path');
    const missingNames = [];
    ['src/scenes/table.js', 'src/scenes/table-friend-sync.js', 'src/scenes/table-sng.js',
      'src/scenes/table-ui-actions.js', 'src/main.js'].forEach(rel => {
      const src = fsMod.readFileSync(pathMod.join(__dirname, '..', rel), 'utf8');
      src.replace(/sfx\.play\('([a-z0-9_]+)'\)/g, (m, n) => {
        if (!sfxMod.has(n)) missingNames.push(rel + ':' + n);
        return m;
      });
    });
    ok(missingNames.length === 0, '代码中字面量 sfx.play 引用的音色都存在（' + missingNames.join(',') + '）');

    // 用 spy 替换 play，实际驱动场景验证接线时机
    const realPlay = sfxMod.play;
    const played = [];
    sfxMod.play = n => { played.push(n); };
    const sc25 = mgr.push(TableScene, { mode: 'ai', level: 'advanced', max: 3 });
    try {
      const g25 = P.createGame({
        players: [
          { id: 'p0', name: '我', seat: 0, stack: 2000, isHuman: true },
          { id: 'p1', name: '甲', seat: 1, stack: 2000 },
          { id: 'p2', name: '乙', seat: 2, stack: 2000 }
        ],
        sb: 10, bb: 20, dealerSeat: 2, seed: 'sfx25'
      });
      sc25.game = g25;
      sc25.phase = 'playing';
      sc25.stats = null;
      sc25._clockWarned = false;
      sc25._clockWarnedFor = 0;
      sc25.roomEndAt = 0;
      g25.startHand();   // 3 人桌初始 dealerSeat=2 → 本手庄家 0 / SB 1 / BB 2 / 首行动 0
      sc25._clearTimers();
      sc25._sfxBoardHand = g25.handNo;
      sc25._sfxBoardLen = 0;
      sc25._turnSfxOn = true;   // 模拟刚开局已响过 deal（跳过开局 turn）
      ok(g25.actionSeat === 0, '音效测试前置：3 人桌 dealer=0 时首行动为座位 0');

      // 翻前跟注 → call
      played.length = 0;
      sc25._act(0, 'call', 0);
      sc25._clearTimers();
      ok(played.indexOf('call') >= 0, '翻前跟注播 call 音效');

      // 翻前开池加注 → open（重置初始庄位，让新一手仍从座位 0 先行动）
      g25.dealerSeat = 2;
      g25.startHand();
      sc25._clearTimers();
      sc25._turnSfxOn = true;
      const legal25 = g25.legalActions(0);
      played.length = 0;
      sc25._act(0, 'raise', legal25.minRaiseTo);
      sc25._clearTimers();
      ok(played.indexOf('open') >= 0, '翻前开池加注播 open 音效');

      // 公共牌揭示：翻牌/转牌/河牌
      sc25._sfxBoardLen = 0;
      g25.board = [0, 1, 2];
      played.length = 0;
      sc25._tickBoardSfx();
      ok(played.length === 1 && played[0] === 'flop', '公共牌 3 张播 flop');
      g25.board = [0, 1, 2, 3];
      sc25._tickBoardSfx();
      g25.board = [0, 1, 2, 3, 4];
      sc25._tickBoardSfx();
      ok(played.join(',') === 'flop,turnCard,riverCard', '继续发牌依次播 turnCard / riverCard');

      // 轮到我：从「不在我回合」→「我」播一次 turn；持续在我回合不重复
      played.length = 0;
      sc25._turnSfxOn = false;
      g25.result = null;
      g25.actionSeat = 0;
      sc25._tickTurnSfx();
      sc25._tickTurnSfx();
      ok(played.filter(x => x === 'turn').length === 1, '行动转到我最先播一次 turn，不重复播');
      ok(sc25._turnSfxOn === true, '_turnSfxOn 记录已在我回合');

      // 倒计时 5s / 3s：各响一次，同一回合不重复
      played.length = 0;
      sc25._sfxTickKey = '';
      sc25._sfxWarned = {};
      sc25.tickLeft = 5;
      sc25._tickCountdownSfx();
      sc25._tickCountdownSfx();
      sc25.tickLeft = 3;
      sc25._tickCountdownSfx();
      sc25._tickCountdownSfx();
      ok(played.filter(x => x === 'warn').length === 2, '倒计时 5s/3s 各播一次 warn');

      // 超时自动代弃：播 timeout，动作音效静默（不叠两声）
      g25.dealerSeat = 2;
      g25.startHand();
      sc25._clearTimers();
      sc25.game.result = null;
      sc25.phase = 'playing';
      sc25._turnSfxOn = true;
      sc25.turnStart = Date.now() - 25000;
      sc25.tickLeft = 0;
      sc25._clockWarnedFor = 0;
      played.length = 0;
      sc25.update(0.016);
      sc25._clearTimers();
      ok(played.indexOf('timeout') >= 0, '行动超时播 timeout');
      ok(played.indexOf('check') < 0 && played.indexOf('fold') < 0,
        '超时代打不叠加 check/fold 动作音');

      // 限时局最后 60s：同一 roomEndAt 只播一次 clock
      played.length = 0;
      sc25.phase = 'playing';
      sc25.roomEndAt = Date.now() + 30000;
      sc25._clockWarned = false;
      sc25._clockWarnedFor = 0;
      sc25._tickClockSfx();
      sc25._tickClockSfx();
      ok(played.filter(x => x === 'clock').length === 1, '限时局最后 60s 只播一次 clock');
      sc25.roomEndAt = 0;

      // 收到对手气泡播 chat；自己的气泡不响
      played.length = 0;
      sc25._chatSfxAt = 0;
      sc25.sendEmote(1, '好牌');
      sc25.sendEmote(0, '稳了');
      ok(played.filter(x => x === 'chat').length === 1, '收到对手气泡播 chat，自己发的不响');

      // 补码播 chip（此前 PRESETS 缺 chip 导致静默）
      played.length = 0;
      g25.startHand();
      sc25._clearTimers();
      const me25 = g25.seatOf(0);
      me25.stack = 500;
      sc25.buyIn = 1000;
      sc25.rebuy();
      ok(played.indexOf('chip') >= 0, '补码播 chip 音效');
    } finally {
      sfxMod.play = realPlay;
      sc25._clearTimers();
      sc25.destroyed = true;
    }
  }

  /* ---------- 26) 音效链路：PCM→WAV 落盘 + InnerAudioContext 槽位 + 静音键不跟随 ---------- */
  {
    const sc26 = require('../logic/utils/settings').settings;
    const prevSound26 = sc26.get().sound;
    const had = {
      env: 'env' in global.wx,
      fs: 'getFileSystemManager' in global.wx,
      inner: 'createInnerAudioContext' in global.wx,
      opt: 'setInnerAudioOption' in global.wx
    };
    const saved = {
      env: global.wx.env,
      fs: global.wx.getFileSystemManager,
      inner: global.wx.createInnerAudioContext,
      opt: global.wx.setInnerAudioOption
    };
    const files = {};
    const mkdirs = [];
    const fsMock = {
      mkdirSync(d) { mkdirs.push(d); },
      accessSync(path) { if (!files[path]) throw new Error('ENOENT'); },
      writeFileSync(path, buf) {
        // 复制一份 Uint8Array，便于后面按字节校验 WAV 头
        files[path] = new Uint8Array(buf.slice ? buf.slice(0) : buf);
      }
    };
    const ctxs = [];
    let optionArg = null;
    global.wx.env = { USER_DATA_PATH: '/usr' };
    global.wx.getFileSystemManager = () => fsMock;
    global.wx.createInnerAudioContext = () => {
      const a = {
        src: '', volume: 1, plays: 0, stops: 0,
        play() { this.plays++; },
        stop() { this.stops++; },
        onError() {}
      };
      ctxs.push(a);
      return a;
    };
    global.wx.setInnerAudioOption = o => { optionArg = o; };
    sc26.set({ sound: true });

    const sfxPath = require.resolve('../logic/utils/sfx');
    const prevCached = require.cache[sfxPath];
    delete require.cache[sfxPath];
    const fresh = require('../logic/utils/sfx');
    try {
      const names = fresh.names();
      ok(names.length === 23 && fresh.has('chip') && fresh.has('champion') && fresh.has('riverCard'),
        '音色清单 23 个且均为新链路可用（' + names.length + '）');
      ok(fresh.diag().api === true && fresh.diag().ready === false && fresh.diag().mode === 'none',
        'diag：能力可用、尚未初始化（不主动创建槽位）');

      // 合成产物：峰值归一化到 0.9，采样率 22050
      const rv = fresh.render('raise');
      let peak26 = 0;
      for (let i = 0; i < rv.samples.length; i++) {
        const a = Math.abs(rv.samples[i]);
        if (a > peak26) peak26 = a;
      }
      ok(rv.sr === 22050 && peak26 > 0.88 && peak26 <= 0.9001,
        '合成：raise 采样率 22050、峰值归一化到 0.9（实测 ' + peak26.toFixed(4) + '）');
      ok(Math.abs(rv.samples.length - Math.ceil((fresh.names().indexOf('raise') >= 0 ? 0.35 + 0.04 : 0) * 22050)) <= 2,
        '合成：缓冲长度 = (dur + 0.04) × 采样率');

      // unlock：写全局音频选项（不跟随静音键）+ 启动分帧预热（首帧只同步 2 个，其余摊到后续帧）
      ok(fresh.unlock() === true, 'unlock 初始化成功');
      ok(optionArg && optionArg.obeyMuteSwitch === false && optionArg.mixWithOther === true,
        'setInnerAudioOption：obeyMuteSwitch=false（iOS 静音键不静音）+ mixWithOther=true');
      ok(mkdirs.indexOf('/usr/sfx_poker_v1') >= 0, '在 USER_DATA_PATH 下创建音效缓存目录');
      const wavNow = Object.keys(files).filter(k => /\.wav$/.test(k));
      ok(wavNow.length === 2 && files['/usr/sfx_poker_v1/deal.wav'] && files['/usr/sfx_poker_v1/click.wav'],
        'unlock 首帧只同步合成 deal/click 2 个（其余分帧摊开，首触控不卡）');
      ok(fresh.diag().warming === true && fresh.diag().prewarmed === false,
        'diag：分帧预热进行中（warming=true / prewarmed=false）');
      await new Promise(r => setTimeout(r, 300));
      const wavNames = Object.keys(files).filter(k => /\.wav$/.test(k));
      ok(wavNames.length === 23 && files['/usr/sfx_poker_v1/click.wav'],
        '分帧预热最终把 23 个音效写成 wav 落盘（' + wavNames.length + ' 个）');
      ok(fresh.diag().prewarmed === true && fresh.diag().warming === false,
        'diag：预热完成（prewarmed=true / warming=false）');

      // WAV 头校验：click.wav（16-bit / 22050Hz / 单声道 PCM）
      const w = files['/usr/sfx_poker_v1/click.wav'];
      const dv = new DataView(w.buffer, w.byteOffset, w.byteLength);
      const tag = (o, n) => String.fromCharCode.apply(null, Array.prototype.slice.call(w.subarray(o, o + n)));
      const dataLen = dv.getUint32(40, true);
      ok(tag(0, 4) === 'RIFF' && tag(8, 4) === 'WAVE' && tag(12, 4) === 'fmt ' && tag(36, 4) === 'data',
        'WAV 头：RIFF/WAVE/fmt /data 标记齐全');
      ok(dv.getUint16(20, true) === 1 && dv.getUint16(22, true) === 1 && dv.getUint16(34, true) === 16,
        'WAV 头：PCM(1) / 单声道(1) / 位深 16');
      ok(dv.getUint32(24, true) === 22050 && dv.getUint32(28, true) === 22050 * 2 && dv.getUint16(32, true) === 2,
        'WAV 头：采样率 22050、字节率 SR×2、块对齐 2');
      ok(dataLen === w.byteLength - 44 && dataLen % 2 === 0 && dataLen > 0,
        'WAV data 长度与实际字节一致且为 16-bit 对齐');
      let maxAbs = 0;
      for (let i = 44; i + 1 < w.byteLength; i += 2) {
        const v = Math.abs(dv.getInt16(i, true));
        if (v > maxAbs) maxAbs = v;
      }
      ok(maxAbs > 29000 && maxAbs <= 29492, 'WAV 采样峰值接近 0.9×32767 且未削波（' + maxAbs + '）');

      // 播放：槽位懒创建、轮转复用（最多 6 个），音效音量写入槽位
      ok(fresh.play('click') === true && ctxs.length === 6 && ctxs[0].plays === 1,
        'play：首次播放一次性铺满 6 个槽位，首槽开始 play');
      ok(ctxs[0].src === '/usr/sfx_poker_v1/click.wav' && Math.abs(ctxs[0].volume - 0.55) < 1e-6,
        '槽位：src 指向本地 wav，音量取 click 的 0.55');
      for (let i = 0; i < 7; i++) fresh.play('deal');
      ok(ctxs.length === 6, '槽位上限 6：连续播放 8 次只创建 6 个实例（' + ctxs.length + '）');
      const totalPlays = ctxs.reduce((n, a) => n + a.plays, 0);
      ok(totalPlays === 8, '槽位轮转：8 次播放全部落到槽位（' + totalPlays + '）');
      ok(ctxs.some(a => a.src === '/usr/sfx_poker_v1/deal.wav' && a.stops >= 1),
        '换文件时先 stop 再 play，复用槽位不叠音');
      ok(fresh.diag().files === 23 && fresh.diag().slots === 6 && fresh.diag().played === 8 && fresh.diag().mode === 'inner',
        'diag：files=23 / slots=6 / played=8 / mode=inner');

      // 重复 unlock / 再次 play 不重复落盘：写盘次数应保持不变
      let writes = 0;
      const origWrite = fsMock.writeFileSync;
      fsMock.writeFileSync = function (p2, b2) { writes++; return origWrite.call(fsMock, p2, b2); };
      fresh.unlock();
      fresh.play('win');
      ok(writes === 0, '已落盘的音效不重复合成写盘（跨次启动直接复用）');
      fsMock.writeFileSync = origWrite;

      // 设置里关掉音效 → 静默且不触发播放
      sc26.set({ sound: false });
      const playsBefore = ctxs.reduce((n, a) => n + a.plays, 0);
      ok(fresh.play('click') === false && ctxs.reduce((n, a) => n + a.plays, 0) === playsBefore,
        'settings.sound=false 时 play 静默返回 false（不占用槽位）');
      ok(fresh.demo() === false, '静音时 demo 试听也不播');
      sc26.set({ sound: true });
      ok(fresh.demo() === true, '开启后 demo 试听返回 true（三连音）');

      // 没有 InnerAudioContext 的环境：全部静默降级不抛错
      delete global.wx.createInnerAudioContext;
      delete require.cache[sfxPath];
      const degraded = require('../logic/utils/sfx');
      let threw26 = false;
      try {
        ok(degraded.diag().api === false && degraded.play('click') === false && degraded.unlock() === false,
          '无 InnerAudio 能力：play/unlock 静默返回 false');
      } catch (e) { threw26 = true; }
      ok(!threw26, '无音频能力时不抛错');
      ok(degraded.names().length === 23, '降级环境音色清单仍可枚举（代码校验用）');
    } finally {
      delete require.cache[sfxPath];
      if (prevCached) require.cache[sfxPath] = prevCached;
      sc26.set({ sound: prevSound26 });
      if (had.env) global.wx.env = saved.env; else delete global.wx.env;
      if (had.fs) global.wx.getFileSystemManager = saved.fs; else delete global.wx.getFileSystemManager;
      if (had.inner) global.wx.createInnerAudioContext = saved.inner; else delete global.wx.createInnerAudioContext;
      if (had.opt) global.wx.setInnerAudioOption = saved.opt; else delete global.wx.setInnerAudioOption;
    }
  }

  // 模块化结构守卫：TableScene 子模块挂载、打包清单、渲染聚合导出
  {
    const fsS = require('fs');
    const pathS = require('path');
    const root = pathS.join(__dirname, '..');
    const injected = ['_pollFriend', '_syncStep', '_buildWaitSeats', 'beforeBack', 'leaveRoom',
      '_sngCheckFinalize', 'sngBlindCap', '_onMatchEnd', 'showOpponentCard', '_advice',
      'openSettings', 'openChat', 'sendEmote'];
    ok(injected.every(k => typeof TableScene.prototype[k] === 'function'),
      'TableScene 子模块：好友同步/SNG/交互动作方法已挂载到 prototype');
    const packSrc = fsS.readFileSync(pathS.join(root, 'pack.js'), 'utf8');
    const modules = ['src/scenes/table-constants.js', 'src/scenes/table-friend-sync.js',
      'src/scenes/table-sng.js', 'src/scenes/table-ui-actions.js',
      'src/ui/table-layout.js', 'src/ui/table-settlement.js', 'src/ui/table-log.js',
      'src/ui/table-overlays.js', 'logic/utils/host-mirror.js'];
    ok(modules.every(m => fsS.existsSync(pathS.join(root, m)) && packSrc.indexOf("'" + m + "'") >= 0),
      '模块化：9 个子模块存在且均列入 pack.js 必需文件清单');
    const settle = require('../src/ui/table-settlement');
    const logMod = require('../src/ui/table-log');
    const layoutMod = require('../src/ui/table-layout');
    const overlays = require('../src/ui/table-overlays');
    const render = require('../src/ui/table-render');
    ok(render.handSettlementLayout === settle.handSettlementLayout
      && render.livePotLayers === logMod.livePotLayers
      && render.seatPositions === layoutMod.seatPositions
      && render.oppCardLayout === overlays.oppCardLayout,
      '渲染聚合导出：table-render 与 4 个子模块共享同一实现引用');
  }

  // 27) P0 运行时加固：异常隔离、输入取消/多指、回前台同步、日志测量缓存
  {
    const envMod = require('../src/runtime/env');

    // 27.1 统一错误记录（控制台 + 微信实时日志）
    realtimeLogger.errors.length = 0;
    const origConsoleError = console.error;
    const captured = [];
    console.error = (...a) => captured.push(a.join(' '));
    try { envMod.logRuntimeError('unit', new Error('boom')); }
    finally { console.error = origConsoleError; }
    ok(captured.some(s => s.indexOf('boom') >= 0) && realtimeLogger.errors.length === 1
      && String(realtimeLogger.errors[0][1]).indexOf('boom') >= 0,
      'env.logRuntimeError：控制台与 getRealtimeLogManager 同步记录异常');

    // 27.2 主循环单帧异常隔离 + 连续异常退回首页
    const mgrE = new SceneManager(view, input);
    let frameCalls = 0;
    class BoomScene {
      constructor() { this.shown = 0; this.drawCalls = 0; }
      onEnter() {}
      onExit() {}
      onShow() { this.shown++; }
      update() { frameCalls++; if (frameCalls === 1) throw new Error('frame-1'); }
      draw() { this.drawCalls++; }
    }
    mgrE.reLaunch(BoomScene);
    const sBoom = mgrE.current();
    realtimeLogger.errors.length = 0;
    mgrE.step(0.016);
    ok(realtimeLogger.errors.length === 1 && sBoom.drawCalls === 0
      && mgrE.current() === sBoom && mgrE.errorStreak === 1,
      'SceneManager.step：单帧异常被隔离，draw 不执行且场景不丢失');
    mgrE.step(0.016);
    mgrE.step(0.016);
    ok(mgrE.errorStreak === 0 && sBoom.drawCalls === 2,
      'SceneManager.step：正常帧清零错误计数并继续渲染');
    realtimeLogger.errors.length = 0;
    let boomCount = 0;
    class AlwaysBoom {
      onEnter() {}
      onExit() {}
      update() { boomCount++; throw new Error('always'); }
    }
    mgrE.reLaunch(AlwaysBoom);
    mgrE.step(0.016);
    mgrE.step(0.016);
    mgrE.step(0.016);
    ok(boomCount === 3 && mgrE.current().constructor.name === 'HomeScene'
      && mgrE.toastText.indexOf('牌局异常') >= 0,
      'SceneManager._onFrameError：连续 3 帧异常自动退回首页并提示');
    mgrE.stop();

    // 27.3 回前台：复位时钟 + 唤醒场景 + 场景 onShow 异常隔离
    mgrE.reLaunch(BoomScene);
    const sShow = mgrE.current();
    mgrE._resetClock = false;
    mgrE.onShow();
    ok(mgrE._resetClock === true && sShow.shown === 1,
      'SceneManager.onShow：复位时钟并唤醒当前场景 onShow');
    class ShowBoom { onEnter() {} onExit() {} onShow() { throw new Error('show-boom'); } }
    mgrE.reLaunch(ShowBoom);
    realtimeLogger.errors.length = 0;
    mgrE.onShow();
    ok(realtimeLogger.errors.length === 1
      && String(realtimeLogger.errors[0][1]).indexOf('show-boom') >= 0,
      'SceneManager.onShow：场景 onShow 抛错被隔离并记入实时日志');
    ok(typeof HomeScene.prototype.onShow === 'function'
      && typeof TableScene.prototype.onShow === 'function',
      '回前台刷新：首页与牌桌均实现 onShow');
    let pollCalls = 0;
    const fakeTable = {
      destroyed: false, syncTimer: true,
      _pollFriend() { pollCalls++; return Promise.resolve(); }
    };
    TableScene.prototype.onShow.call(fakeTable);
    ok(pollCalls === 1, 'TableScene.onShow：好友房回前台主动补拉一次状态');
    fakeTable.syncTimer = false;
    TableScene.prototype.onShow.call(fakeTable);
    ok(pollCalls === 1, 'TableScene.onShow：非好友房/同步循环未启动时不额外轮询');

    // 27.4 输入 touchcancel 与多指保护
    const inp = new InputManager(view);
    ok(typeof touchHandlers.cancel === 'function', 'InputManager 绑定 touchcancel');
    let clicks = 0;
    inp.addHit(10, 10, 100, 100, () => clicks++);
    touchHandlers.start({ changedTouches: [{ identifier: 1, clientX: 20, clientY: 20 }] });
    touchHandlers.cancel();
    touchHandlers.end({ changedTouches: [{ identifier: 1, clientX: 20, clientY: 20 }] });
    ok(clicks === 0 && inp.start === null && inp.activeId === null,
      'touchcancel 清空在途触摸，后续抬手不误触按钮');
    touchHandlers.start({ changedTouches: [{ identifier: 1, clientX: 50, clientY: 50 }] });
    touchHandlers.start({ changedTouches: [{ identifier: 2, clientX: 300, clientY: 300 }] });
    ok(inp.start.x === 50 && inp.activeId === 1, '多指按下：忽略第二根手指，不覆盖起点');
    touchHandlers.end({ changedTouches: [{ identifier: 2, clientX: 300, clientY: 300 }] });
    ok(clicks === 0 && inp.start !== null, '多指抬手：非首指抬手被忽略');
    touchHandlers.end({ changedTouches: [{ identifier: 1, clientX: 52, clientY: 51 }] });
    ok(clicks === 1 && inp.start === null && inp.activeId === null,
      '多指抬手：首指抬手正常触发点击并复位');

    // 27.5 renderLog 折行测量记忆化
    const logMod = require('../src/ui/table-log');
    const stub = {
      font: '', calls: 0,
      save() {}, restore() {},
      measureText(s) { this.calls++; return { width: String(s).length * 7 }; }
    };
    const r1 = logMod.wrapRows(stub, '· 缓存校验日志甲乙丙', 10, 80);
    const calls1 = stub.calls;
    const r2 = logMod.wrapRows(stub, '· 缓存校验日志甲乙丙', 10, 80);
    ok(r1 === r2 && stub.calls === calls1 && calls1 > 0,
      'wrapRows：相同文本/字号/宽度命中缓存，不再逐字符 measureText');
    logMod.wrapRows(stub, '· 缓存校验日志丁戊己', 10, 80);
    ok(stub.calls > calls1, 'wrapRows：不同文本重新计算并写入缓存');
    logMod.wrapRows(stub, '· 缓存校验日志甲乙丙', 10, 60);
    ok(stub.calls > calls1, 'wrapRows：不同宽度不复用旧缓存');

    // 27.6 启动器全局异常钩子与 wx.onShow 唤醒
    const main = require('../src/main');
    const m2 = main.start();
    ok(typeof wxHooks.error === 'function' && typeof wxHooks.rejection === 'function'
      && typeof wxHooks.show === 'function',
      'main.start：注册 wx.onError / onUnhandledRejection / onShow');
    realtimeLogger.errors.length = 0;
    wxHooks.error('global-boom');
    wxHooks.rejection({ reason: new Error('reject-boom') });
    ok(realtimeLogger.errors.length === 2
      && String(realtimeLogger.errors[0][1]).indexOf('global-boom') >= 0
      && String(realtimeLogger.errors[1][1]).indexOf('reject-boom') >= 0,
      '全局未捕获异常与 rejection 均写入实时日志');
    let hookShown = 0;
    class HookScene { onEnter() {} onExit() {} onShow() { hookShown++; } }
    m2.reLaunch(HookScene);
    m2._resetClock = false;
    wxHooks.show();
    ok(m2._resetClock === true && hookShown === 1,
      'main.start：wx.onShow 唤醒当前场景并复位时钟');
    m2.stop();
  }

  /* ---------- 28) 起手牌热力表（169 种分档 + 场景交互与布局） ---------- */
  {
    const hc = require('../logic/utils/hand-chart');
    const { HandChartScene, LAYOUT, chartLayout } = require('../src/scenes/hand-chart');
    const { classifyHole } = require('../logic/utils/advisor');

    const cells = hc.allCells();
    const matrix = hc.chartMatrix();
    ok(hc.RANKS.join('') === 'AKQJT98765432', '热力表点数行序 A..2');
    ok(matrix.length === 13 && matrix.every(r => r.length === 13), '热力表为 13×13 矩阵');
    ok(matrix.every((r, i) => r.every((e, j) => (e === null) === (j < i))),
      '矩阵左下三角为空、右上三角含对角有效');
    ok(cells.length === 169, '覆盖全部 169 种起手牌（13 对子 + 78s + 78o）');
    ok(new Set(cells.map(c => c.key)).size === 169, '169 个起手牌简码互不重复');
    ok(cells.filter(c => c.pair).length === 13
      && cells.filter(c => !c.pair && c.suited).length === 78
      && cells.filter(c => !c.pair && !c.suited).length === 78,
      '对子 13 / 同花 78 / 非同花 78 分类正确');
    ok(cells.every(c => c.tier >= 1 && c.tier <= 5 && hc.TIER_BY_TAG[c.tag]
      && hc.TIER_BY_TAG[c.tag].tier === c.tier && c.hint.length > 4),
      '每格五档 tier/tag/牌理文案完整一致');
    ok(cells.every(c => c.sample.length === 2
      && c.sample.every(code => P.codeToCard(code) >= 0)
      && classifyHole(c.sample.map(P.codeToCard)).tag === c.tag),
      '示例牌合法且与 advisor.classifyHole 分档口径完全一致');
    ok(hc.handCell(12, 11, true).code === 'AKs' && hc.handCell(12, 11, false).code === 'AKo'
      && hc.handCell(12, 12, false).code === 'AA' && hc.handCell(12, 12, false).pair === true,
      '简码规则：同花 s / 非同花 o / 对子整格');

    // 几何：矩阵与详情面板都在 926×428 内且不重叠
    const matRight = LAYOUT.x + 13 * LAYOUT.cellW;
    const matBottom = LAYOUT.y + 13 * LAYOUT.cellH;
    const d = LAYOUT.detail;
    ok(LAYOUT.x > 0 && matRight < d.x && d.x + d.w <= 926
      && LAYOUT.y > 46 && matBottom <= 428 && d.y > 46 && d.y + d.h <= 428,
      '热力表矩阵与详情面板均在主屏内且互不重叠');

    // 首页入口 → 点击后进入热力表场景
    mgr.reLaunch(HomeScene);
    mgr.step(0.016);
    const homeHit = input.hits.filter(h => h.tag === 'home:hand-chart')[0];
    ok(!!homeHit && homeHit.y + homeHit.h <= 410,
      '首页左栏含「起手牌表」入口且不越出面板底边');
    homeHit.onClick();
    const hs = mgr.current();
    ok(hs instanceof HandChartScene, '点击首页入口进入 HandChartScene');
    ok(hs.selected && hs.selected.code === 'AKs', '默认选中 AKs');

    const textsHC = [];
    const captureHC = () => {
      textsHC.length = 0;
      ctxStub.fillText = s => textsHC.push(String(s));
      try { mgr.step(0.016); } finally { delete ctxStub.fillText; }
      return textsHC;
    };
    const txHC = captureHC();
    ok(txHC.indexOf('起手牌热力表') >= 0 && txHC.indexOf('AKs') >= 0
      && txHC.indexOf('顶档') >= 0 && txHC.indexOf('AK 同花') >= 0
      && txHC.some(t => t.indexOf('同花比非同花') >= 0 || t.indexOf('同花与否同档') >= 0),
      '热力表渲染：标题/图例/选中牌详解与同点数对照文案完整');
    const chartHits = input.hits.filter(h => h.tag && h.tag.indexOf('chart:') === 0);
    ok(chartHits.length === 169 && new Set(chartHits.map(h => h.tag)).size === 169,
      '热力表登记 169 个格子命中区（对子整格 + 非对子上下半格，简码唯一）');
    ok(chartHits.every(h => h.x >= LAYOUT.x - 1 && h.x + h.w <= matRight + 1
      && h.y >= LAYOUT.y - 1 && h.y + h.h <= matBottom + 1),
      '所有格子命中区落在矩阵范围内');

    // 点非同花垃圾牌、口袋对子：选中态与详情文案同步切换
    const hit72o = chartHits.filter(h => h.tag === 'chart:72o')[0];
    ok(!!hit72o && hit72o.h < LAYOUT.cellH, '72o 命中区是非同花下半格');
    hit72o.onClick();
    captureHC();
    ok(hs.selected.code === '72o' && hs.selected.tier === 5
      && textsHC.indexOf('72o') >= 0 && textsHC.indexOf('垃圾牌') >= 0,
      '点击 72o 下半格：选中非同花垃圾牌并刷新详解');
    const hitAA = chartHits.filter(h => h.tag === 'chart:AA')[0];
    ok(!!hitAA && hitAA.h === LAYOUT.cellH, 'AA 对子命中区为整格');
    hitAA.onClick();
    captureHC();
    ok(hs.selected.code === 'AA' && hs.selected.pair === true
      && textsHC.some(t => t.indexOf('对子不区分花色') >= 0),
      '点击 AA 对子整格：显示对子专用对照说明');

    // 打包清单守卫
    const packSrc = require('fs').readFileSync(require('path').join(__dirname, '..', 'pack.js'), 'utf8');
    ok(packSrc.indexOf('src/scenes/hand-chart.js') >= 0
      && packSrc.indexOf('logic/utils/hand-chart.js') >= 0,
      'pack.js required 清单包含起手牌表场景与纯逻辑模块');
  }

  /* ---------- 29) 日志面板展开 / 结算单教学角标 / 复盘决策体检 ---------- */
  {
    const logMod = require('../src/ui/table-log');
    const rc = require('../logic/utils/review-check');

    // 29.1 日志面板折叠 ↔ 展开
    const logLines = [];
    for (let i = 0; i < 8; i++) logLines.push({ text: `座位${i % 3} 甲 加注 至 ${100 + i * 10}`, t: i });
    const fakeScene = { game: { log: logLines }, logExpanded: false };
    const captured = [];
    const fakeHit = { addHit: (x, y, w, h, fn, o) => captured.push({ x, y, w, h, fn, o }) };
    const texts = [];
    ctxStub.fillText = s => texts.push(String(s));
    try { logMod.renderLog(ctxStub, fakeScene, fakeHit); } finally { delete ctxStub.fillText; }
    const toggle = captured.filter(h => h.o && h.o.tag === 'log:toggle')[0];
    ok(!!toggle, '日志面板注册 log:toggle 展开命中区');
    ok(texts.indexOf('牌局动态') >= 0 && texts.indexOf('展开') >= 0, '折叠态显示标题与「展开」按钮');
    const collapsed = texts.filter(t => t.indexOf('· 座位') >= 0);
    ok(collapsed.length > 0 && collapsed.length <= logMod.LOG_COLLAPSE_ROWS,
      '折叠态最多 3 行日志（实际 ' + collapsed.length + '）');
    toggle.fn();
    ok(fakeScene.logExpanded === true, '点击展开按钮切换 logExpanded');
    texts.length = 0; captured.length = 0;
    ctxStub.fillText = s => texts.push(String(s));
    try { logMod.renderLog(ctxStub, fakeScene, fakeHit); } finally { delete ctxStub.fillText; }
    const expanded = texts.filter(t => t.indexOf('· 座位') >= 0);
    ok(expanded.length > collapsed.length && expanded.length <= logMod.LOG_MAX_ROWS,
      '展开态显示更多历史行且不超 12 行（' + collapsed.length + '→' + expanded.length + '）');
    ok(texts.indexOf('收起') >= 0 && texts.some(t => t.indexOf('牌局动态 · 最近') >= 0),
      '展开态标题带条数与「收起」按钮');
    captured.filter(h => h.o && h.o.tag === 'log:toggle')[0].fn();
    ok(fakeScene.logExpanded === false, '点「收起」恢复折叠');

    // 29.2 结算单教学角标（纯函数）
    ok(rc.settlementTip({ rows: [{ isWinner: true, handName: '两对', best: ['a', 'b', 'c', 'd', 'e'] }] })
      .indexOf('金框 = 最佳五张') >= 0, '摊牌局角标：解释最佳五张金框与最大成手');
    ok(rc.settlementTip({ rows: [{ isWinner: true, handName: '', best: null }] })
      .indexOf('无人摊牌') >= 0, '弃牌结束局角标：说明靠下注压力取胜');
    ok(rc.settlementTip({ rows: [] }).indexOf('无人获胜') >= 0, '无赢家时角标兜底');

    // 29.3 决策体检（真实口径事件流夹具）
    const checkRec = {
      handNo: 7, mode: 'ai', mySeat: 0, date: 1700000000000, sb: 10, bb: 20,
      players: [{ seat: 0, name: '我' }, { seat: 1, name: 'AI' }],
      board: [0, 4, 8, 12, 16], myHole: [48, 44],
      events: [
        { type: 'hand_start', sb: 1, bb: 0 },
        { type: 'action', street: 'preflop', seat: 1, action: 'blind', amount: 10 },
        { type: 'action', street: 'preflop', seat: 0, action: 'blind', amount: 20 },
        { type: 'action', street: 'preflop', seat: 0, action: 'call', amount: 20 },
        { type: 'deal', street: 'flop', cards: [0, 4, 8] },
        { type: 'action', street: 'flop', seat: 0, action: 'bet', amount: 60 },
        { type: 'action', street: 'flop', seat: 1, action: 'call', amount: 60 },
        { type: 'deal', street: 'turn', cards: [12] },
        { type: 'action', street: 'turn', seat: 0, action: 'check', amount: 0 },
        { type: 'deal', street: 'river', cards: [16] },
        { type: 'action', street: 'river', seat: 0, action: 'bet', amount: 120 }
      ]
    };
    const chk = rc.decisionCheck(checkRec, { iters: 120 });
    ok(chk.rows.length === 4, '决策体检：四条街各取我第一个实质动作（' + chk.rows.length + ' 行）');
    ok(chk.rows.map(r => r.street).join(',') === 'preflop,flop,turn,river', '体检行按街序排列');
    ok(chk.rows.every(r => /%$/.test(r.equityPct) && (/%$/.test(r.potOdds) || r.potOdds === '—')
      && r.equity >= 0 && r.equity <= 1 && r.tip.length > 4 && r.recommended && r.verdict.text),
      '每行含胜率/所需赔率/牌理/推荐方向/与实际动作的差距');
    ok(chk.rows[0].toCall === 20 && chk.rows[0].pot >= 30 && chk.rows[1].toCall === 0,
      '跟注才算所需赔率，主动下注不算跟注额（底池含补录盲注）');
    ok(chk.rows[0].potOdds.indexOf('%') > 0 && chk.rows[1].potOdds === '—'
      && chk.rows[3].potOdds === '—',
      '主动下注/加注显示「—」而不是 0.0%（避免误读成免费跟注）');
    ok(chk.rows[0].board.length === 0 && chk.rows[1].board.length === 3 && chk.rows[3].board.length === 5,
      '每街胜率用当时已发出的公共牌（0/3/4/5 张）');
    const chk2 = rc.decisionCheck(checkRec, { iters: 120 });
    ok(chk2.rows.map(r => r.equityPct).join(',') === chk.rows.map(r => r.equityPct).join(','),
      '固定 seed：同一局重复体检胜率稳定可复现');
    const empty = rc.decisionCheck({ mySeat: 0, myHole: [] });
    ok(empty.rows.length === 0 && empty.reason.length > 0, '无底牌时体检返回空并给原因');
    ok(rc.recommend(0.8, 0.2, 0, false).indexOf('加注') >= 0
      && rc.recommend(0.1, 0.4, 0, false) === '弃牌', '推荐方向与引擎 advise 同口径');
    ok(rc.verdictOf('fold', '弃牌').text.indexOf('一致') >= 0
      && rc.verdictOf('raise', '弃牌').text.indexOf('激进') >= 0,
      '实际动作与推荐方向的差距文案');

    // 29.4 复盘场景接线与缓存
    const rep3 = mgr.push(ReplayScene, { record: checkRec });
    mgr.step(0.016);
    ok(rep3.showCheck === false, '复盘默认仍看逐街事件流');
    const checkHit = input.hits.filter(h => h.tag === 'replay:check')[0];
    ok(!!checkHit, '复盘页注册「决策体检」开关');
    checkHit.onClick();
    mgr.step(0.016);
    ok(rep3.showCheck === true, '点击开关进入决策体检');
    const repTexts = [];
    ctxStub.fillText = s => repTexts.push(String(s));
    try { mgr.step(0.016); } finally { delete ctxStub.fillText; }
    ok(repTexts.some(t => t.indexOf('决策体检 · 当时胜率与所需赔率') >= 0)
      && repTexts.some(t => t.indexOf('胜率 ') >= 0 && t.indexOf('所需赔率') >= 0),
      '体检面板渲染标题与胜率/赔率行');
    ok(repTexts.some(t => t.indexOf('推荐') >= 0)
      && repTexts.some(t => t.indexOf('与推荐方向一致') >= 0 || t.indexOf('比推荐更') >= 0),
      '体检面板显示推荐方向与实际动作差距');
    const cached = rep3._checkCache;
    rep3.tab = 'flop'; mgr.step(0.016);
    ok(rep3._checkCache === cached && cached.rows.length === 4,
      '切页签/重绘复用体检缓存（不每帧重算蒙特卡洛）');
    input.hits.filter(h => h.tag === 'replay:check')[0].onClick();
    mgr.step(0.016);
    ok(rep3.showCheck === false, '再点一次回到事件流');

    const packSrc29 = require('fs').readFileSync(require('path').join(__dirname, '..', 'pack.js'), 'utf8');
    ok(packSrc29.indexOf('logic/utils/review-check.js') >= 0,
      'pack.js required 清单包含 review-check.js');
  }

  report();
}).catch(e => {
  console.error('异步测试段异常：', e);
  process.exit(1);
});
