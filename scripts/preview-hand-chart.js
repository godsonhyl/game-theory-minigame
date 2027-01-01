/**
 * 起手牌热力表视觉预览：复用 preview-table.js 的 Canvas2D→SVG 录制器，
 * 把真实的 HandChartScene.draw 录成 SVG 并截 PNG，便于肉眼核对布局。
 *   node scripts/preview-hand-chart.js [--out docs/preview]
 *   SELECT=72o node scripts/preview-hand-chart.js   # 指定选中起手牌
 * 不进小游戏包，不参与运行时。
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { Recorder } = require('./preview-table');
const theme = require('../src/runtime/theme');
const { HandChartScene } = require('../src/scenes/hand-chart');

const ROOT = path.join(__dirname, '..');
const argv = process.argv.slice(2);
const outIdx = argv.indexOf('--out');
const outDir = path.resolve(ROOT, outIdx >= 0 ? argv[outIdx + 1] : 'docs/preview');
fs.mkdirSync(outDir, { recursive: true });

class HitStub {
  constructor() { this.hits = []; }
  resetHits() { this.hits = []; }
  addHit(x, y, w, h, cb, meta) { this.hits.push({ x, y, w, h, cb, meta }); }
}

const input = new HitStub();
const scene = new HandChartScene({ _manager: { input }, push() {}, back() {} });
scene.onEnter({});
if (process.env.SELECT) {
  const cell = scene.matrix.flat().filter(Boolean)
    .reduce((acc, e) => acc.concat([e.pair, e.suited, e.offsuit].filter(Boolean)), [])
    .find(c => c.code === process.env.SELECT);
  if (cell) scene.selected = cell;
}
const g = new Recorder();
scene.draw(g);
const svg = g.toSVG();
const base = path.join(outDir, '15-hand-chart');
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
  console.log(`15-hand-chart: ${g.parts.length} 条绘制指令 → ${path.basename(base)}.png`);
} else {
  console.log(`15-hand-chart: ${g.parts.length} 条绘制指令 → ${path.basename(base)}.svg`);
}
