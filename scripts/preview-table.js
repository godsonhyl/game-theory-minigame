/**
 * 牌桌视觉预览：把真实的 widgets/table-render 绘制指令录成 SVG，再用本地 Chrome 截成 PNG。
 *
 * 用途：UI 调整时肉眼校验（小游戏真机不方便每改一次就上传），也可作为视觉回归基线。
 *   node scripts/preview-table.js                # 输出到 docs/preview/*.png
 *   node scripts/preview-table.js --out tmp/ui   # 指定输出目录
 *   node scripts/preview-table.js --scale 1      # 1x（默认 2x）
 *
 * 只依赖 node 内置模块 + 本机 Chrome/Edge，不进包、不参与 minigame 运行时。
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const theme = require(path.join(ROOT, 'src/runtime/theme.js'));
const W = require(path.join(ROOT, 'src/ui/widgets.js'));
const R = require(path.join(ROOT, 'src/ui/table-render.js'));
const P = require(path.join(ROOT, 'logic/core/poker-core.js'));

// ───────────────────────── Canvas2D → SVG 录制器 ─────────────────────────
const FONT_RE = /^(\d+(?:\.\d+)?)px/;

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** 粗略字宽估计：CJK/全角≈1em，数字与空格≈0.55em，大写/符号≈0.62em */
function estWidth(str, size) {
  let w = 0;
  for (const ch of String(str)) {
    const code = ch.codePointAt(0);
    if (code > 0x2e80) w += 1.0;
    else if (ch === ' ') w += 0.3;
    else if (/[0-9]/.test(ch)) w += 0.56;
    else if (/[A-Z]/.test(ch)) w += 0.66;
    else if (/[a-z]/.test(ch)) w += 0.54;
    else w += 0.62;
  }
  return w * size;
}

class Recorder {
  constructor() {
    this.parts = [];
    this.defs = [];
    this.stack = [];
    this.d = [];
    this.fillStyle = '#000000';
    this.strokeStyle = '#000000';
    this.lineWidth = 1;
    this.font = `10px ${theme.font.family}`;
    this.textAlign = 'left';
    this.textBaseline = 'middle';
    this.globalAlpha = 1;
    this.fontSize = 10;
    this.gradSeq = 0;
  }

  // 状态栈
  save() {
    this.stack.push({
      fillStyle: this.fillStyle, strokeStyle: this.strokeStyle, lineWidth: this.lineWidth,
      font: this.font, fontSize: this.fontSize, textAlign: this.textAlign,
      textBaseline: this.textBaseline, globalAlpha: this.globalAlpha
    });
  }

  restore() {
    const s = this.stack.pop();
    if (s) Object.assign(this, s);
  }

  set font(v) {
    this._font = v;
    const m = FONT_RE.exec(String(v));
    this.fontSize = m ? parseFloat(m[1]) : 12;
    this._weight = /(\d00|bold)/.test(String(v)) ? '600' : '400';
  }

  get font() { return this._font || `10px ${theme.font.family}`; }

  // 路径
  beginPath() { this.d = []; }

  moveTo(x, y) { this.d.push(`M ${round(x)} ${round(y)}`); }

  lineTo(x, y) { this.d.push(`L ${round(x)} ${round(y)}`); }

  /** Canvas 三次贝塞尔 → SVG 的 C 指令（花色路径要用） */
  bezierCurveTo(x1, y1, x2, y2, x, y) {
    this.d.push(`C ${round(x1)} ${round(y1)} ${round(x2)} ${round(y2)} ${round(x)} ${round(y)}`);
  }

  closePath() { this.d.push('Z'); }

  /** 用折线近似圆弧；紧接在当前子路径后（否则填充轮廓会断成多段） */
  arc(cx, cy, r, a0, a1, ccw) {
    const steps = Math.max(8, Math.ceil(Math.abs(a1 - a0) / (Math.PI / 24)));
    if (ccw) { const t = a0; a0 = a1; a1 = t; }
    for (let i = 0; i <= steps; i++) {
      const a = a0 + (a1 - a0) * (i / steps);
      this._point(cx + Math.cos(a) * r, cy + Math.sin(a) * r);
    }
  }

  ellipse(cx, cy, rx, ry, rot, a0, a1) {
    const steps = 64;
    for (let i = 0; i <= steps; i++) {
      const a = a0 + (a1 - a0) * (i / steps);
      this._point(cx + Math.cos(a) * rx, cy + Math.sin(a) * ry);
    }
  }

  /** 追加一个点：子路径已闭合或还没开始时用 M，否则接 L */
  _point(x, y) {
    const last = this.d[this.d.length - 1];
    const fresh = !last || last === 'Z';
    this.d.push(`${fresh ? 'M' : 'L'} ${round(x)} ${round(y)}`);
  }

  /** 圆角：按 Canvas arcTo 语义取切点后连弧 */
  arcTo(x1, y1, x2, y2, r) {
    const last = this._lastPoint();
    if (!last) { this.moveTo(x1, y1); return; }
    const [px, py] = last;
    const v1 = [x1 - px, y1 - py];
    const v2 = [x2 - x1, y2 - y1];
    const l1 = Math.hypot(v1[0], v1[1]);
    const l2 = Math.hypot(v2[0], v2[1]);
    if (!l1 || !l2 || !r) { this.lineTo(x1, y1); return; }
    const u1 = [v1[0] / l1, v1[1] / l1];
    const u2 = [v2[0] / l2, v2[1] / l2];
    const dot = Math.max(-1, Math.min(1, u1[0] * u2[0] + u1[1] * u2[1]));
    const theta = Math.acos(dot);
    const tan = r / Math.tan(theta / 2);
    const t1 = [x1 - u1[0] * tan, y1 - u1[1] * tan];
    const t2 = [x1 + u2[0] * tan, y1 + u2[1] * tan];
    this.lineTo(t1[0], t1[1]);
    const bis = [(u2[0] - u1[0]) / 2, (u2[1] - u1[1]) / 2];
    const bl = Math.hypot(bis[0], bis[1]) || 1;
    const dist = r / Math.sin(theta / 2);
    // 圆心在拐角 P1 的角平分线内侧，距 P1 为 r/sin(θ/2)
    const c = [x1 + (bis[0] / bl) * dist, y1 + (bis[1] / bl) * dist];
    let a0 = Math.atan2(t1[1] - c[1], t1[0] - c[0]);
    let a1 = Math.atan2(t2[1] - c[1], t2[0] - c[0]);
    // 取劣弧
    let da = a1 - a0;
    while (da > Math.PI) da -= Math.PI * 2;
    while (da < -Math.PI) da += Math.PI * 2;
    this.arc(c[0], c[1], r, a0, a0 + da);
  }

  _lastPoint() {
    if (!this.d.length) return null;
    const m = /([ML]) ([\d.-]+) ([\d.-]+)$/.exec(this.d[this.d.length - 1]);
    return m ? [parseFloat(m[2]), parseFloat(m[3])] : null;
  }

  rect(x, y, w, h) {
    this.d = [`M ${round(x)} ${round(y)}`, `L ${round(x + w)} ${round(y)}`,
      `L ${round(x + w)} ${round(y + h)}`, `L ${round(x)} ${round(y + h)}`, 'Z'];
  }

  fillRect(x, y, w, h) {
    const d = this.d;
    this.rect(x, y, w, h);
    this.fill();
    this.d = d;
  }

  strokeRect(x, y, w, h) {
    const d = this.d;
    this.rect(x, y, w, h);
    this.stroke();
    this.d = d;
  }

  _paint(style) {
    if (style && typeof style === 'object' && style.__grad) { this.defs.push(style.svg()); return `url(#${style.id})`; }
    return style || '#000';
  }

  fill() {
    if (!this.d.length) return;
    this.parts.push(`<path d="${this.d.join(' ')}" fill="${this._paint(this.fillStyle)}" ${this.globalAlpha < 1 ? `opacity="${this.globalAlpha}"` : ''}/>`);
  }

  stroke() {
    if (!this.d.length) return;
    this.parts.push(`<path d="${this.d.join(' ')}" fill="none" stroke="${this._paint(this.strokeStyle)}" stroke-width="${round(this.lineWidth)}" stroke-linecap="butt" ${this.globalAlpha < 1 ? `opacity="${this.globalAlpha}"` : ''}/>`);
  }

  fillText(str, x, y) {
    const anchor = this.textAlign === 'center' ? 'middle'
      : (this.textAlign === 'right' || this.textAlign === 'end') ? 'end' : 'start';
    const baseline = this.textBaseline === 'middle' ? 'central'
      : this.textBaseline === 'top' ? 'text-before-edge'
        : this.textBaseline === 'bottom' ? 'text-after-edge' : 'alphabetic';
    this.parts.push(`<text x="${round(x)}" y="${round(y)}" font-family='${theme.font.family}' `
      + `font-size="${round(this.fontSize)}" font-weight="${this._weight || '400'}" `
      + `fill="${this._paint(this.fillStyle)}" text-anchor="${anchor}" dominant-baseline="${baseline}">${esc(str)}</text>`);
  }

  measureText(str) { return { width: estWidth(str, this.fontSize) }; }

  createLinearGradient(x0, y0, x1, y1) { return new Grad(this, 'linear', [x0, y0, x1, y1]); }

  createRadialGradient(x0, y0, r0, x1, y1, r1) { return new Grad(this, 'radial', [x0, y0, r0, x1, y1, r1]); }

  setLineDash() {}

  clearRect() {}

  toSVG() {
    return `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="${theme.DESIGN_W}" height="${theme.DESIGN_H}" viewBox="0 0 ${theme.DESIGN_W} ${theme.DESIGN_H}">`
      + `<defs>${this.defs.join('')}</defs>${this.parts.join('')}</svg>`;
  }
}

class Grad {
  constructor(ctx, kind, args) {
    this.ctx = ctx;
    this.kind = kind;
    this.args = args;
    this.stops = [];
    this.__grad = true;
    ctx.gradSeq += 1;
    this.id = `g${ctx.gradSeq}`;
  }

  addColorStop(off, color) { this.stops.push([off, color]); }

  svg() {
    const stops = this.stops.map(([o, c]) => `<stop offset="${o}" stop-color="${c}"/>`).join('');
    const a = this.args;
    if (this.kind === 'radial') {
      return `<radialGradient id="${this.id}" gradientUnits="userSpaceOnUse" cx="${a[3]}" cy="${a[4]}" r="${a[5]}" fx="${a[0]}" fy="${a[1]}">${stops}</radialGradient>`;
    }
    return `<linearGradient id="${this.id}" gradientUnits="userSpaceOnUse" x1="${a[0]}" y1="${a[1]}" x2="${a[2]}" y2="${a[3]}">${stops}</linearGradient>`;
  }
}

class HitStub {
  constructor() { this.hits = []; }
  resetHits() { this.hits = []; }
  addHit(x, y, w, h, cb, meta) { this.hits.push({ x, y, w, h, cb, meta }); }
}

function makeScene(game, extra) {
  const hit = new HitStub();
  const scene = Object.assign({
    game,
    seatCount: game.players.length,
    mode: 'ai',
    level: 'advanced',
    phase: 'playing',
    fourColor: true,
    tickLeft: 0,
    dealAnim: 99,
    lastAction: {},
    bubbles: [],
    flashes: [],
    raiseOpen: false,
    raiseTo: 0,
    remoteMode: false,
    pendingAct: null,
    oppCard: null,
    coachOpen: false,
    host: true,
    ready: true,
    router: { _manager: { input: hit }, toast() {}, setClipboard() {} },
    _legal() { return this.game.legalActions(0); },
    _advice() { return null; },
    act() {}, openRaise() {}, openSettings() {}, openChat() {},
    showOpponentCard() {}, setRaiseTo() {}, startGame() {}, startFriendGame() {},
    addBot() {}, removeBot() {}, leaveRoom() {}
  }, extra || {});
  return { scene, hit };
}

// ───────────────────────── 造局 ─────────────────────────
function newGame(n, opts) {
  const o = opts || {};
  const names = ['苏晴', '陈默', '赵岩', '周叙', '林小满', '徐白', '何川', 'Anne', '沈栎'];
  const players = [];
  for (let i = 0; i < n; i++) {
    players.push({ id: i, name: names[i % names.length], seat: i, stack: 2000, isHuman: i === 0, style: 'balanced' });
  }
  const game = P.createGame({ players, sb: 10, bb: 20, dealerSeat: o.dealer || 0, seed: o.seed || 20261231 });
  game.startHand();
  return game;
}

function playTo(game, boardCount) {
  let guard = 0;
  while (!game.result && game.board.length < boardCount && guard++ < 200) {
    const s = game.actionSeat;
    if (s == null || s < 0) break;
    const lg = game.legalActions(s);
    game.act(s, lg.canCheck ? 'check' : 'call');
  }
}

/** 推进到「轮到 0 号位行动」，用于预览行动栏 */
function playToHero(game) {
  let guard = 0;
  while (!game.result && game.actionSeat !== 0 && guard++ < 200) {
    const s = game.actionSeat;
    if (s == null || s < 0) break;
    const lg = game.legalActions(s);
    game.act(s, lg.canCheck ? 'check' : 'call');
  }
}

/**
 * 预览是静态帧：把日志时间整体推旧，让动作 pill 停在「已收干净」的常态，
 * 只留 freshSeat 那一枚保持新鲜，用来展示脉冲高亮的样子。
 */
function ageActions(game, freshSeat) {
  const log = (game && game.log) || [];
  log.forEach(e => { e.t = Date.now() - 6000; });
  if (freshSeat == null) return;
  const re = /^座位(\d+)\s+\S+\s+(弃牌|过牌|跟注|全下|下注|加注)/;
  for (let i = log.length - 1; i >= 0; i--) {
    const m = re.exec(String(log[i].text || ''));
    if (m && Number(m[1]) === freshSeat) { log[i].t = Date.now(); break; }
  }
}

function svgToPng(svg, outBase) {
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
  html,body{margin:0;padding:0;background:${theme.color.bg};}
  svg{display:block;width:${theme.DESIGN_W * 2}px;height:${theme.DESIGN_H * 2}px;}
  </style></head><body>${svg}</body></html>`;
  const htmlPath = outBase + '.html';
  fs.writeFileSync(htmlPath, html, 'utf8');

  const candidates = [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe'
  ];
  const browser = candidates.find(p => fs.existsSync(p));
  if (!browser) { console.log('未找到 Chrome/Edge，跳过 PNG（已生成 SVG）'); return null; }
  const pngPath = outBase + '.png';
  execFileSync(browser, [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--default-background-color=00000000',
    `--screenshot=${pngPath}`, `--window-size=${theme.DESIGN_W * 2},${theme.DESIGN_H * 2}`,
    '--force-device-scale-factor=1', `file:///${htmlPath.replace(/\\/g, '/')}`
  ], { stdio: 'ignore', timeout: 60000 });
  return fs.existsSync(pngPath) ? pngPath : null;
}

function round(n) { return Math.round(n * 100) / 100; }

function render(name, scene, outDir) {
  const g = new Recorder();
  R.renderTable(g, { _sceneBack() {} }, scene);
  const svg = g.toSVG();
  const base = path.join(outDir, name);
  fs.writeFileSync(base + '.svg', svg, 'utf8');
  const png = svgToPng(svg, base);
  console.log(`${name}: ${g.parts.length} 条绘制指令 → ${png ? path.basename(png) : '.svg'}`);
}

function main() {
  const argv = process.argv.slice(2);
  const outIdx = argv.indexOf('--out');
  const outDir = outIdx >= 0 ? path.resolve(argv[outIdx + 1]) : path.join(ROOT, 'docs/preview');
  fs.mkdirSync(outDir, { recursive: true });

  // 1) 6 人桌 · 翻牌圈轮到我跟注
  const g1 = newGame(6, { seed: 7 });
  playTo(g1, 3);
  prepareHero(g1, 'Kd', 'Kh');
  playToHero(g1);
  const s1 = makeScene(g1, { mode: 'sng', coachOpen: false });
  s1.scene.tickLeft = 12;
  ageActions(g1, 1);   // 只让 1 号位（陈默跟注）保持新鲜，展示反色 + 光环的脉冲高亮
  render('01-6max-flop', s1.scene, outDir);

  // 2) 6 人桌 · 河牌摊牌（亮牌 + 赢家 + 飘字）
  const g2 = newGame(6, { seed: 11 });
  playTo(g2, 5);
  let guard = 0;
  while (!g2.result && guard++ < 60) {
    const s = g2.actionSeat;
    if (s == null || s < 0) break;
    const lg = g2.legalActions(s);
    g2.act(s, lg.canCheck ? 'check' : 'call');
  }
  prepareHero(g2, 'Kd', 'Kh');
  const s2 = makeScene(g2, { mode: 'sng' });
  s2.scene.flashes = [{ seat: 0, text: '+1580', name: '一对 K' }];
  s2.scene.bubbles = [{ seat: 2, text: '好牌', t: Date.now() }];
  ageActions(g2);
  render('02-6max-showdown', s2.scene, outDir);

  // 3) 9 人桌 · 翻前（最挤的布局）
  const g3 = newGame(9, { seed: 3 });
  prepareHero(g3, 'Qd', 'Jc');
  const s3 = makeScene(g3, { mode: 'friend', room: '4821', roomEndAt: Date.now() + 42 * 60000 });
  s3.scene.tickLeft = 9;
  render('03-9max-preflop', s3.scene, outDir);

  // 4) 教练卡（练习模式）
  const g4 = newGame(4, { seed: 21 });
  const s4 = makeScene(g4, { mode: 'ai', level: 'advanced' });
  s4.scene._advice = () => ({
    seat: 0, equity: 0.68, equityPct: 68, potOdds: 0.25, draws: [], iters: 3000, computeMs: 12,
    text: '顶对顶踢脚，领先范围不小：建议加注到 120~160，把听牌赶走。', tone: 'strong'
  });
  render('04-coach-card', s4.scene, outDir);

  // 5) 加注面板（浮在行动栏之上）
  const g5 = newGame(6, { seed: 33 });
  playTo(g5, 3);
  prepareHero(g5, 'Ah', 'Kd');
  playToHero(g5);
  const s5 = makeScene(g5, { mode: 'sng' });
  s5.scene.raiseOpen = true;
  s5.scene.raiseTo = Number(process.env.RAISE_TO || 160);
  render('05-raise-panel', s5.scene, outDir);

  // 6) 局级结算卡
  const g6 = newGame(6, { seed: 41 });
  const s6 = makeScene(g6, { mode: 'sng', phase: 'result' });
  s6.scene.summary = { hands: 18, spent: 2000, stack: 2640, net: 640, vpip: 28, agg: 1.6, style: '紧凶' };
  s6.scene.highlight = { text: '皇家同花顺' };
  s6.scene.sngPlacement = 2;
  render('06-settlement', s6.scene, outDir);

  // 7) 对手读数卡（长按对手面板；第五批 oppCardLayout 布局 + 本轮配色）
  const g7 = newGame(6, { seed: 47 });
  playTo(g7, 3);
  const s7 = makeScene(g7, { mode: 'ai', level: 'advanced' });
  s7.scene.oppCard = {
    seat: 2, name: '赵岩', trait: '松凶型', desc: '翻前爱 3-bet，翻后不中牌也常开第二枪',
    stack: 1980,
    sum: { hands: 24, vpipPct: '62%', aggText: '2.40 : 1', styleLabel: '松凶', showdownText: '3 次' },
    styleBars: [
      { label: '激进度', pct: 78 }, { label: '紧度', pct: 34 }, { label: '诈唬', pct: 61 },
      { label: '跟注度', pct: 46 }, { label: '摊牌率', pct: 22 }
    ],
    oppStats: { vpipText: '是', aggText: '2 次加注' },
    tell: '连续两手在翻牌圈抢先开小注：多半在听牌，给他价格就好。\n河牌圈突然过牌：警惕慢打，别用中等牌力付大注。'
  };
  s7.scene.closeOppCard = () => {};
  render('07-opp-card', s7.scene, outDir);

  // 8) 8 人好友房：3 个空位 + 多座位注码/动作标签同时在场（真机「拥挤/加注被遮盖」的那个场面）
  const g8 = (() => {
    const names = ['我', '苏晴', '陈默', '赵岩', '周叙', '林小满', '徐白', '何川'];
    const players = names.map((nm, i) => ({
      id: i, name: nm, seat: i, stack: 1000, isHuman: i === 0, style: 'balanced'
    }));
    const g = P.createGame({ players, sb: 10, bb: 20, dealerSeat: 0, seed: 20261233 });
    [5, 6, 7].forEach(s => { g.players[s].sittingOut = true; });   // 房主没加机器人的空位
    g.startHand();
    return g;
  })();
  // 两三个座位先跟注/加注：注码胶囊与动作标签会同时挂在环上
  for (let i = 0; i < 3 && g8.actionSeat >= 0; i++) {
    const s = g8.actionSeat;
    const lg = g8.legalActions(s);
    g8.act(s, i === 1 && lg.canRaise ? 'raise' : (lg.canCheck ? 'check' : 'call'),
      i === 1 && lg.canRaise ? lg.minRaiseTo : 0);
  }
  ageActions(g8, null);
  const s8 = makeScene(g8, { mode: 'friend', room: '547404', host: true });
  s8.scene.tickLeft = 12;
  render('08-8max-empty-seats', s8.scene, outDir);

  // 9) 好友房等待室（默认空房：只有我在座，其余空位 + 补位提示）
  const g9 = newGame(8, { seed: 53 });
  const waitSeats = [{ seat: 0, name: '我', isMe: true, isBot: false, occupied: true, ready: true, empty: false }];
  for (let i = 1; i < 8; i++) {
    waitSeats.push({ seat: i, name: '', isMe: false, isBot: false, occupied: false, ready: false, empty: true });
  }
  const s9 = makeScene(g9, { mode: 'friend', room: '547404', phase: 'waiting', host: true, waitSeats });
  render('09-waiting-empty-room', s9.scene, outDir);

  // 10) 好友房 SNG 淘汰赛（赛制随房间行：顶栏带 SNG、副标题带涨盲倒计时）
  const g10 = (() => {
    const names = ['我', '苏晴', '陈默', '赵岩', '周叙', '林小满'];
    const players = names.map((nm, i) => ({
      id: i, name: nm, seat: i, stack: 2000, isHuman: i === 0, style: 'balanced'
    }));
    const g = P.createGame({ players, sb: 10, bb: 20, dealerSeat: 0, seed: 20261261 });
    g.startHand();
    return g;
  })();
  for (let i = 0; i < 3 && g10.actionSeat >= 0; i++) {
    const s = g10.actionSeat;
    const lg = g10.legalActions(s);
    g10.act(s, lg.canCheck ? 'check' : 'call');
  }
  prepareHero(g10, 'Qs', 'Qh');
  const s10 = makeScene(g10, {
    mode: 'friend', room: '541203', host: true, blindSec: 120,
    sngMode: true, sngBlindAt: Date.now() + 78 * 1000
  });
  ageActions(g10);
  render('10-friend-sng', s10.scene, outDir);

  // 11) SNG 等待室（9 人）：「我」单独一行 + 其他玩家两列对齐（真机截图那个场面）
  const g11 = newGame(9, { seed: 71 });
  const wait11 = ['你', '林小满', '陈默', '苏晴', '赵岩', '周叙', '顾清', '沈舟', '陆离']
    .map((nm, i) => ({
      seat: i, name: nm, isMe: i === 0, isBot: false, occupied: true, ready: true, empty: false
    }));
  const s11 = makeScene(g11, { mode: 'sng', phase: 'waiting', waitSeats: wait11, sngMode: true, blindSec: 180 });
  render('11-sng-waiting', s11.scene, outDir);

  // 12) 好友房 8 人坐满（偶数桌）：自适应并回两列网格，我描金但不单独占行
  const g12 = newGame(8, { seed: 73 });
  const wait12 = ['你', '苏晴', '陈默', '赵岩', '周叙', '林小满', '徐白', '何川']
    .map((nm, i) => ({
      seat: i, name: nm, isMe: i === 0, isBot: false, occupied: true, ready: i === 0 ? false : true,
      empty: false
    }));
  const s12 = makeScene(g12, { mode: 'friend', phase: 'waiting', room: '547404', host: true, waitSeats: wait12 });
  render('12-friend-8max-waiting', s12.scene, outDir);

  // 13) 单手结算单（6 人桌摊牌）：每手结束弹层，展示公共牌、各家底牌与本手盈亏
  const g13 = newGame(6, { seed: 51 });
  playTo(g13, 3);
  prepareHero(g13, 'Ah', 'Kh');
  let guard13 = 0;
  while (!g13.result && guard13++ < 200) {
    const s = g13.actionSeat;
    if (s == null || s < 0) break;
    const lg = g13.legalActions(s);
    g13.act(s, lg.canCheck ? 'check' : 'call');
  }
  const s13 = makeScene(g13, { mode: 'ai', nextHandAt: Date.now() + 8000 });
  render('13-hand-settlement', s13.scene, outDir);

  // 14) 单手结算单（9 人桌，最多行数的最挤情况）
  const g14 = newGame(9, { seed: 53 });
  let guard14 = 0;
  while (!g14.result && guard14++ < 300) {
    const s = g14.actionSeat;
    if (s == null || s < 0) break;
    const lg = g14.legalActions(s);
    g14.act(s, lg.canCheck ? 'check' : 'call');
  }
  const s14 = makeScene(g14, { mode: 'ai', nextHandAt: Date.now() + 8000 });
  render('14-hand-settlement-9max', s14.scene, outDir);

  // 16) 日志面板展开态：12 行半透明历史（点「展开」后的样子）
  const g16 = newGame(6, { seed: 61 });
  playTo(g16, 3);
  g16.log = [];
  for (let i = 0; i < 10; i++) {
    g16.log.push({
      text: `座位${i % 3} ${['苏晴', '陈默', '赵岩'][i % 3]} ${i % 4 === 0 ? '加注 至' : '跟注'} ${60 + i * 20}`,
      t: Date.now() - i * 1000, kind: i % 5 === 0 ? 'win' : ''
    });
  }
  const s16 = makeScene(g16, { logExpanded: true });
  render('16-log-expanded', s16.scene, outDir);

  // 17) 牌局进行中观战（0.8.7）：只读实况牌桌（公共牌/注码/动作同步，底牌全隐藏），
  //     空位与机器人位可点带入筹码入座，下一手按盲位规则加入
  const g17 = newGame(4, { seed: 67 });
  playTo(g17, 3);
  g17.players.forEach(p => { p.hole = []; });   // 观战端清空底牌
  const s17 = makeScene(g17, {
    mode: 'friend', room: '541203', phase: 'playing', host: false, myRoomSeat: -1,
    seatCount: 6, remoteMode: true, spectatorMirror: true, _spectating: true,
    ready: false, sngMode: false, roomEndAt: 0, blindSec: 180,
    seatModal: null,
    seatClickable(s) { return !s.occupied || !!s.isBot; },
    pickSeat() {}, standUp() {}, takeSeat() {}, cancelPickSeat() {}
  });
  render('17-friend-spectating', s17.scene, outDir);

  // 18) 观战带入筹码选择弹层（现金房点空位/机器人位后弹出三档 1000/2000/5000）
  const s18 = makeScene(g17, {
    mode: 'friend', room: '541203', phase: 'playing', host: false, myRoomSeat: -1,
    seatCount: 6, remoteMode: true, spectatorMirror: true, _spectating: true,
    ready: false, sngMode: false, roomEndAt: 0, blindSec: 180,
    seatModal: { seat: 4, options: [1000, 2000, 5000] },
    seatClickable(s) { return !s.occupied || !!s.isBot; },
    pickSeat() {}, standUp() {}, takeSeat() {}, cancelPickSeat() {}
  });
  render('18-seat-buyin-modal', s18.scene, outDir);

  // 19) 二次加买弹层（0.8.7+，好友现金房顶栏「加买」入口）
  const s19 = makeScene(newGame(6, { seed: 71 }), {
    mode: 'friend', room: '541203', phase: 'playing', host: false, myRoomSeat: 0,
    seatCount: 6, ready: false, sngMode: false, roomEndAt: 0, blindSec: 180,
    buyIn: 3000, buyinModal: { options: [1000, 2000, 5000] },
    openBuyInModal() {}, applyBuyIn() {}, cancelBuyInModal() {}
  });
  render('19-buyin-topup-modal', s19.scene, outDir);

  // 20) 满座排队候位（0.8.7+，等待室满座且我候位第 2 位）
  const wait20 = [
    { seat: 0, name: '房主', isMe: false, isBot: false, occupied: true, ready: true, isHost: true },
    { seat: 1, name: '好友甲', isMe: false, isBot: false, occupied: true, ready: true },
    { seat: 2, name: '好友乙', isMe: false, isBot: false, occupied: true, ready: false },
    { seat: 3, name: '好友丙', isMe: false, isBot: false, occupied: true, ready: false }
  ];
  const s20 = makeScene(newGame(4, { seed: 73 }), {
    mode: 'friend', room: '541203', phase: 'waiting', host: false, myRoomSeat: -1,
    seatCount: 4, ready: false, sngMode: false, roomEndAt: 0, blindSec: 180,
    _spectating: false, waitSeats: wait20, queueRank: 2, queueTotal: 2, openSeatCount: 0,
    openBuyInModal() {}, toggleQueue() {},
    seatClickable(s) { return !s.occupied; },
    pickSeat() {}, standUp() {}
  });
  render('20-friend-waitlist', s20.scene, outDir);

  console.log('\n输出目录：' + outDir);
}

/** 让 0 号位的底牌固定成两张指定牌（构造预览用） */
function prepareHero(game, c1, c2) {
  const p = game.players[0];
  if (!p) return;
  const id1 = cardIdOf(c1);
  const id2 = cardIdOf(c2);
  p.hole = [id1, id2];
  const others = game.players.slice(1).map(x => x.hole || []).flat();
  // 若与对手撞牌，把对手那张换成没被占用的牌
  game.players.slice(1).forEach(o => {
    if (!o.hole) return;
    o.hole = o.hole.map(c => (c === id1 || c === id2 ? spareCard([id1, id2, ...others]) : c));
  });
}

function cardIdOf(code) {
  const ranks = '23456789TJQKA';
  const suits = 'scdh';
  const r = ranks.indexOf(code[0].toUpperCase());
  const s = suits.indexOf(code[1].toLowerCase());
  return r * 4 + s;
}

function spareCard(used) {
  for (let i = 0; i < 52; i++) if (used.indexOf(i) < 0) return i;
  return 0;
}

function seatActions(game, verb) {
  const out = {};
  (game.players || []).forEach(p => {
    if (p.seat !== 0 && p.folded) out[p.seat] = '弃牌';
    else if (p.seat !== 0 && (p.bet || 0) > 0) out[p.seat] = verb;
  });
  return out;
}

module.exports = { Recorder, makeScene, newGame, playTo, playToHero };
if (require.main === module) main();
