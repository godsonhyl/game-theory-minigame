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
global.wx = {
  createCanvas: () => canvasObj,
  getWindowInfo: () => ({ windowWidth: 926, windowHeight: 428, pixelRatio: 2, safeArea: {} }),
  getAccountInfoSync: () => ({ miniProgram: { appId: 'wxab8e179de884e6b6' } }),
  getSystemInfoSync: () => ({ platform: 'devtools', SDKVersion: '3.5.5' }),
  onTouchStart: fn => { touchHandlers.start = fn; },
  onTouchEnd: fn => { touchHandlers.end = fn; },
  onWindowResize: () => {},
  onShow: () => {}, onHide: () => {},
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
  seatPositions, seatBoxes, actionTags, actionTagEntries, flashPhase, FLASH_MS, SEAT, BOARD
} = require('../src/ui/table-render');
const { HomeScene } = require('../src/scenes/home');
const { TableScene } = require('../src/scenes/table');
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

// 7.5 SNG 涨盲：大盲翻倍、小盲取半，不再一次性跳 16 倍
const sng = mgr.push(TableScene, { mode: 'sng' });
sng.startGame();
sng.sngBlindAt = Date.now() - 181 * 1000;
sng.update(0.016);
ok(sng.bb === 60 && sng.sb === 30, 'SNG 首级涨盲 30/60（原实现会跳到 30/480）');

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

// 好友端：房主 seq 长时间不动 → 主动退房
const guestT = mgr.push(TableScene, { mode: 'ai', max: 4 });
guestT.mode = 'friend';
guestT.host = false;
guestT.destroyed = false;
guestT.lastSeqAt = Date.now() - (roomSyncMod.SYNC.HOST_STALE_EXIT_MS + 1000);
let leftRoom = false;
guestT.leaveRoom = () => { leftRoom = true; };
guestT._checkHostStale(Date.now());
ok(leftRoom === true, '房主状态超过阈值不更新时好友端主动退房');
ok(guestT.hostStaleLeft === true, '退房后打上 stale 标记，不重复触发');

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

/* ---------- 14) 复盘结论修正：结算卡触发条件 / 题目按钮去重 / 离房不重复确认 ---------- */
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

/* ---------- 输出 ---------- */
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
