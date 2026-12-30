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
const { seatPositions } = require('../src/ui/table-render');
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

/* ---------- 2) 座位环几何（2~9 人桌不重叠） ---------- */
for (let n = 2; n <= 9; n++) {
  const pts = seatPositions(n);
  ok(pts.length === n, '座位环人数 = ' + n);
  let overlap = false;
  const bw = 100, bh = 50;
  for (let i = 0; i < pts.length; i++) {
    for (let j = i + 1; j < pts.length; j++) {
      if (Math.abs(pts[i].x - pts[j].x) < bw && Math.abs(pts[i].y - pts[j].y) < bh) {
        overlap = true;
      }
    }
  }
  ok(!overlap, n + ' 人桌座位块无重叠');
}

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
