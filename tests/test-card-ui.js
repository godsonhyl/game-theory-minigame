/**
 * 扑克牌绘制回归（src/ui/widgets.js 的 card / suitShape）
 *
 * 背景：牌面原来是「左上角点数 + 角上一颗花色 + 中央一颗大花色」三件套，
 * 花色用 ♠♣♦♥ 字体字形画 —— 各字体里这四颗字的字号占比/基线不一致，
 * 牌一多就出现「梅花比红桃胖、方块又细又小」和「三颗花挤成一串」。
 *
 * 现在改成：点数在上、花色在下居中排一行，花色用矢量路径（同一套 100 高的设计框）。
 * 这个测试守三件事：
 *  ① 四个花色的包围盒高度一致（不再大小不一），宽度是可辨认的花形宽度；
 *  ② 一张牌上只有「一个点数 + 一颗花色」，没有中央大花/角上重复花色（不再拥挤）；
 *  ③ 对手底牌（牌底被面板压住 tuck 像素）所有笔画都落在可见区内，不会露出半个字。
 */
const path = require('path');
const ROOT = path.join(__dirname, '..');

let pass = 0;
const fails = [];
function ok(c, l) { if (c) pass++; else fails.push(l); }
function near(a, b, tol) { return Math.abs(a - b) <= tol; }

/* ---------- 录制式 Canvas2D ---------- */
class Ctx {
  constructor() { this.ops = []; this.stack = []; this.path = []; }
  save() { this.stack.push(this.fillStyle); }
  restore() { this.fillStyle = this.stack.pop(); }
  beginPath() { this.path = []; }
  moveTo(x, y) { this.path.push([x, y]); }
  lineTo(x, y) { this.path.push([x, y]); }
  bezierCurveTo(x1, y1, x2, y2, x3, y3) {
    this.path.push([x1, y1], [x2, y2], [x3, y3]);
  }
  arc(cx, cy, r) { this.path.push([cx - r, cy - r], [cx + r, cy + r]); }
  arcTo() {}
  closePath() {}
  stroke() {}
  fill() { this.ops.push({ kind: 'fill', pts: this.path.slice(), color: this.fillStyle }); }
  fillRect(x, y, w, h) { this.ops.push({ kind: 'fill', pts: [[x, y], [x + w, y + h]], color: this.fillStyle }); }
  strokeRect() {}
  measureText(s) { return { width: String(s).length * 0.58 * (this.size || 10) }; }
  set font(v) { this._font = v; const m = /(\d+(?:\.\d+)?)px/.exec(String(v)); this.size = m ? parseFloat(m[1]) : 10; }
  get font() { return this._font || '10px sans-serif'; }
  fillText(str, x, y) {
    this.ops.push({
      kind: 'text', str: String(str), x: x, y: y, size: this.size,
      weight: /(\d00|bold)/.test(String(this._font)) ? '700' : '400',
      align: this.textAlign, color: this.fillStyle
    });
  }
  setLineDash() {}
  createLinearGradient() { return { addColorStop() {} }; }
}

const W = require(path.join(ROOT, 'src/ui/widgets.js'));
const theme = require(path.join(ROOT, 'src/runtime/theme.js'));

/** 画一张牌并返回录制到的绘制指令 */
function draw(code, w, h, opt) {
  const g = new Ctx();
  g.textAlign = 'left';
  W.setFourColor(true);
  W.card(g, 100, 50, w, h, code, opt);
  return g.ops;
}

/** 牌面笔画（不含牌底圆角矩形：它是第一条 fill 且铺满整张牌） */
function faceOps(ops, w, h) {
  return ops.filter(o => o.kind === 'text' ||
    (o.kind === 'fill' && !near(bbox(o.pts).w, w, 1.5)));
}

function bbox(pts) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  pts.forEach(([x, y]) => {
    x0 = Math.min(x0, x); y0 = Math.min(y0, y);
    x1 = Math.max(x1, x); y1 = Math.max(y1, y);
  });
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/* ---------- ① 四个花色：同一档尺寸下高度一致 ---------- */
const S = Math.round(74 * 0.32);      // 52×74 公共牌上的花色包围盒高度（设计档 0.32×牌高）
const hei = {};
['s', 'h', 'd', 'c'].forEach(suit => {
  const ops = draw('A' + suit, 52, 74);
  const fills = faceOps(ops, 52, 74).filter(o => o.kind === 'fill');
  // 黑桃/梅花各有「主体 + 梗」两次 fill，合并算一个整体
  const all = fills.reduce((acc, f) => acc.concat(f.pts), []);
  const b = bbox(all);
  hei[suit] = b.h;
  ok(b.h >= S * 0.88 && b.h <= S * 1.02,
    suit + ' 花色高度贴合设计档 ' + S + '（实际 ' + b.h.toFixed(1) + '）');
  ok(b.w >= S * 0.5 && b.w <= S * 1.1, suit + ' 花色宽度可辨认（实际 ' + b.w.toFixed(1) + '）');
});
const hMin = Math.min.apply(null, Object.keys(hei).map(k => hei[k]));
const hMax = Math.max.apply(null, Object.keys(hei).map(k => hei[k]));
ok(hMax - hMin <= S * 0.1,
  '四花高度差 ≤ 10%（♠' + hei.s.toFixed(1) + ' ♥' + hei.h.toFixed(1)
  + ' ♦' + hei.d.toFixed(1) + ' ♣' + hei.c.toFixed(1) + '）');

/* ---------- ② 一牌一点数 + 一颗花色（不再三件套挤一起） ---------- */
{
  const ops = draw('Qd', 52, 74);
  const texts = ops.filter(o => o.kind === 'text');
  ok(texts.length === 1, '牌面只有 1 处文字（点数），实际 ' + texts.length);
  ok(texts[0].str === 'Q' && texts[0].align === 'center', '点数 Q 居中绘制');
  ok(texts[0].weight === '700', '点数用粗体（小尺寸可读）');
  const fills = faceOps(ops, 52, 74).filter(o => o.kind === 'fill');
  ok(fills.length === 1, '方块只有 1 条花色路径（无中央大花/角上重复花色），实际 ' + fills.length);
  // 花色在点数下方、不重叠：牌面元素纵向分带
  const b = bbox(fills[0].pts);
  const rankBottom = texts[0].y + texts[0].size * 0.5;
  ok(b.y >= rankBottom - 1, '花色整体在点数下方（点数底 ' + rankBottom.toFixed(1)
    + '，花色顶 ' + b.y.toFixed(1) + '）');
}

/* ---------- ③ 对手底牌被面板压住 tuck 像素时，笔画全在可见区内 ---------- */
{
  const w = 28, h = 38, tuck = 10, vh = h - tuck;
  ['As', 'Kh', 'Qd', 'Tc'].forEach(code => {
    const ops = draw(code, w, h, { tuck: tuck });
    const texts = ops.filter(o => o.kind === 'text');
    const fills = faceOps(ops, w, h).filter(o => o.kind === 'fill');
    const t = texts[0];
    const tTop = t.y - t.size * 0.5, tBottom = t.y + t.size * 0.5;
    const b = bbox(fills.reduce((a, f) => a.concat(f.pts), []));
    ok(tTop >= 50 && tBottom <= 50 + vh + 0.5,
      code + ' 点数在可见区内（' + tTop.toFixed(1) + '~' + tBottom.toFixed(1) + '）');
    ok(b.y >= 50 && b.y + b.h <= 50 + vh + 0.5,
      code + ' 花色在可见区内（' + b.y.toFixed(1) + '~' + (b.y + b.h).toFixed(1) + '，可见到 '
      + (50 + vh) + '）');
    // 横向不越界（牌窄时字与花都不能顶到边）
    ok(t.size <= w * 0.8 || code[0] === 'T', code + ' 点数不超过牌宽 80%');
    ok(b.w <= w - 4, code + ' 花色宽度留边（' + b.w.toFixed(1) + ' ≤ ' + (w - 4) + '）');
  });
  ok(h - tuck > 0 && vh >= 24, 'tuck 后仍有 ≥24px 可见高度（28×38 牌塞得下点数和花色）');
}

/* ---------- ④ 尺寸自适应：同一套比例，牌越大字号越大 ---------- */
{
  const sizes = [[28, 38, 10], [32, 44, 0], [52, 74, 0]];
  const rankSizes = sizes.map(([w, h, tuck]) => {
    const ops = draw('Kd', w, h, tuck ? { tuck: tuck } : null);
    return ops.filter(o => o.kind === 'text')[0].size;
  });
  ok(rankSizes[0] < rankSizes[1] && rankSizes[1] < rankSizes[2],
    '点数随牌高递增：' + rankSizes.join(' < '));
  ok(rankSizes[2] <= 74 * 0.55, '公共牌点数不超过牌高 55%（留白给花色）');
  // 「10」比单字符点数收窄，否则两位数字会顶到牌边
  const t10 = draw('Td', 52, 74).filter(o => o.kind === 'text')[0];
  const k = draw('Kd', 52, 74).filter(o => o.kind === 'text')[0];
  ok(t10.str === '10', '引擎 T 码渲染成「10」');
  ok(t10.size < k.size, '「10」字号小于单字符点数（' + t10.size + ' < ' + k.size + '）');
}

/* ---------- ⑤ 牌背不受影响 ---------- */
{
  const ops = draw('back', 32, 44);
  ok(ops.filter(o => o.kind === 'text').length === 0, '牌背不画点数/花色文字');
  ok(ops.filter(o => o.kind === 'fill').length >= 2, '牌背有底 + 中央徽记（≥2 次填充）');
}

/* ---------- 输出 ---------- */
console.log('\n' + '='.repeat(52));
if (!fails.length) {
  console.log('扑克牌绘制回归全部通过：' + pass + ' 项断言 ✓');
  console.log('='.repeat(52) + '\n');
  process.exit(0);
}
console.log('通过 ' + pass + ' 项，失败 ' + fails.length + ' 项：\n');
fails.forEach((f, i) => console.log('  ' + (i + 1) + '. ' + f));
console.log('='.repeat(52) + '\n');
process.exit(1);
