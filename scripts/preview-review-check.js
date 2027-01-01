/**
 * 复盘「决策体检」视觉预览：复用 preview-table.js 的 Canvas2D→SVG 录制器，
 * 把真实的 ReplayScene.draw（showCheck=true）录成 SVG 并截 PNG，肉眼核对布局。
 *   node scripts/preview-review-check.js [--out docs/preview]
 * 不进小游戏包，不参与运行时。
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { Recorder } = require('./preview-table');
const theme = require('../src/runtime/theme');
const { ReplayScene } = require('../src/scenes/replay');

const ROOT = path.join(__dirname, '..');
const argv = process.argv.slice(2);
const outIdx = argv.indexOf('--out');
const outDir = path.resolve(ROOT, outIdx >= 0 ? argv[outIdx + 1] : 'docs/preview');
fs.mkdirSync(outDir, { recursive: true });

const rec = {
  handNo: 7, mode: 'ai', mySeat: 0, date: 1767225600000, sb: 10, bb: 20,
  players: [
    { seat: 0, name: '我', isBot: false, endStack: 1420 },
    { seat: 1, name: '苏晴', isBot: true, endStack: 980 },
    { seat: 2, name: '陈默', isBot: true, endStack: 600 }
  ],
  board: [0, 4, 8, 12, 16], myHole: [48, 44],
  result: {
    type: 'showdown', winners: [0], awards: [{ seat: 0, amount: 320 }],
    board: [0, 4, 8, 12, 16],
    evals: { 0: { name: '两对', hand: [] }, 1: { name: '一对', hand: [] } }
  },
  events: [
    { type: 'hand_start', seq: 1, sb: 1, bb: 2 },
    { type: 'action', seq: -1, street: 'preflop', seat: 1, action: 'blind', amount: 10 },
    { type: 'action', seq: -1, street: 'preflop', seat: 2, action: 'blind', amount: 20 },
    { type: 'action', seq: 2, street: 'preflop', seat: 0, action: 'raise', amount: 60 },
    { type: 'action', seq: 3, street: 'preflop', seat: 1, action: 'call', amount: 50 },
    { type: 'action', seq: 4, street: 'preflop', seat: 2, action: 'fold', amount: 0 },
    { type: 'deal', seq: 5, street: 'flop', cards: [0, 4, 8] },
    { type: 'action', seq: 6, street: 'flop', seat: 1, action: 'bet', amount: 80 },
    { type: 'action', seq: 7, street: 'flop', seat: 0, action: 'call', amount: 80 },
    { type: 'deal', seq: 8, street: 'turn', cards: [12] },
    { type: 'action', seq: 9, street: 'turn', seat: 1, action: 'check', amount: 0 },
    { type: 'action', seq: 10, street: 'turn', seat: 0, action: 'bet', amount: 120 },
    { type: 'action', seq: 11, street: 'turn', seat: 1, action: 'call', amount: 120 },
    { type: 'deal', seq: 12, street: 'river', cards: [16] },
    { type: 'action', seq: 13, street: 'river', seat: 1, action: 'check', amount: 0 },
    { type: 'action', seq: 14, street: 'river', seat: 0, action: 'check', amount: 0 },
    { type: 'hand_end', seq: 15, winners: [0], awards: [{ seat: 0, amount: 320 }] }
  ]
};

class HitStub {
  constructor() { this.hits = []; }
  resetHits() { this.hits = []; }
  addHit(x, y, w, h, cb, meta) { this.hits.push({ x, y, w, h, cb, meta }); }
}

const input = new HitStub();
const scene = new ReplayScene({ _manager: { input }, push() {}, back() {}, reLaunch() {} });
scene.onEnter({ record: rec });
scene.showCheck = true;
const g = new Recorder();
scene.draw(g);
const svg = g.toSVG();
const base = path.join(outDir, '17-replay-check');
fs.writeFileSync(base + '.svg', svg, 'utf8');

const html = `<!doctype html><html><head><meta charset="utf-8"><style>
  html,body{margin:0;padding:0;background:${theme.color.bg};}
  svg{display:block;width:${theme.DESIGN_W * 2}px;height:${theme.DESIGN_H * 2}px;}
  </style></head><body>${svg}</body></html>`;
const htmlPath = base + '.html';
fs.writeFileSync(htmlPath, html, 'utf8');

const candidates = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe'
];
const browser = candidates.find(p => fs.existsSync(p));
if (browser) {
  execFileSync(browser, [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--default-background-color=00000000',
    `--screenshot=${base}.png`, `--window-size=${theme.DESIGN_W * 2},${theme.DESIGN_H * 2}`,
    '--force-device-scale-factor=1', `file:///${htmlPath.replace(/\\/g, '/')}`
  ], { stdio: 'ignore', timeout: 60000 });
  console.log(`17-replay-check: ${g.parts.length} 条绘制指令 → ${path.basename(base)}.png`);
} else {
  console.log(`17-replay-check: ${g.parts.length} 条绘制指令 → ${path.basename(base)}.svg`);
}
