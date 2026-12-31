/**
 * Canvas UI 组件库
 *
 * 用纯绘制函数替代 WXML/WXSS 模板。所有可点击组件通过 input.addHit 注册命中区，
 * 后绘制的组件位于上层（命中逆序检测）。无 DOM、无 CSS 重排，单帧全量重绘。
 */
const theme = require('../runtime/theme');
const { roundRectPath } = require('../runtime/scene');

const SUIT_GLYPH = { s: '♠', c: '♣', d: '♦', h: '♥' };
const SUIT_RED = { d: true, h: true };
/** 四色牌（settings.fourColor）：黑桃黑 / 红桃红 / 梅花绿 / 方块蓝，读牌更快 */
const SUIT_FOUR = { s: '#161b19', h: '#c62f2c', d: '#1f6fb8', c: '#157a49' };
let fourColor = false;
function setFourColor(v) { fourColor = !!v; }

function beginFrame(input) {
  input.resetHits();
}

function roundRect(g, x, y, w, h, r, fill, stroke, lw) {
  g.save();
  roundRectPath(g, x, y, w, h, r);
  if (fill) { g.fillStyle = fill; g.fill(); }
  if (stroke) { g.strokeStyle = stroke; g.lineWidth = lw || 1; g.stroke(); }
  g.restore();
}

function text(g, str, x, y, opts) {
  const o = opts || {};
  g.save();
  g.font = `${o.weight || '400'} ${o.size || theme.font.md}px ${theme.font.family}`;
  g.fillStyle = o.color || theme.color.text;
  g.textAlign = o.align || 'left';
  g.textBaseline = o.baseline || 'middle';
  if (o.shadow) {
    g.shadowColor = 'rgba(0,0,0,0.45)';
    g.shadowBlur = 3;
    g.shadowOffsetY = 1;
  }
  g.fillText(String(str == null ? '' : str), x, y, o.maxWidth);
  g.restore();
}

function wrapText(g, str, x, y, maxWidth, lineHeight, opts) {
  const s = String(str == null ? '' : str);
  const o = opts || {};
  const maxLines = o.maxLines || 0;
  g.save();
  g.font = `${o.weight || '400'} ${o.size || theme.font.md}px ${theme.font.family}`;
  const chars = Array.from(s);
  let line = '';
  let cy = y;
  let count = 0;
  // 统一的「行满即截断」：maxLines 为 0/缺省时保持原有不截断行为。
  // 旧实现只在自动折行分支检查 maxLines，显式 '\n' 分支绕过了上限——
  // 多行文案（如读数卡「滚动结论 + 马脚提示」）会一路画到卡片外。
  for (let i = 0; i < chars.length; i++) {
    if (chars[i] === '\n') {
      text(g, line, x, cy, o);
      line = '';
      count++;
      cy += lineHeight;
      if (maxLines && count >= maxLines) { g.restore(); return cy; }
      continue;
    }
    const next = line + chars[i];
    if (g.measureText(next).width > maxWidth && line) {
      text(g, line, x, cy, o);
      count++;
      cy += lineHeight;
      if (maxLines && count >= maxLines) { g.restore(); return cy; }
      line = chars[i];
    } else {
      line = next;
    }
  }
  if (line) text(g, line, x, cy, o);
  g.restore();
  return cy;
}

function button(g, input, o) {
  const c = theme.color;
  const h = o.h || theme.btn.h;
  const variant = o.variant || 'ghost';
  const disabled = !!o.disabled;
  let bg = c.panelLight;
  let fg = c.text;
  let border = c.panelBorder;
  if (variant === 'primary') { bg = c.gold; fg = '#1b1408'; border = c.gold; }
  else if (variant === 'danger') { bg = '#7a2b2b'; fg = '#fff1ee'; border = c.red; }
  else if (variant === 'green') { bg = '#1d7c54'; fg = '#f2fff8'; border = c.green; }
  else if (variant === 'gold') { bg = 'rgba(232,188,106,0.14)'; fg = c.gold; border = c.gold; }
  if (disabled) { bg = '#1b2b25'; fg = c.dim; border = '#274036'; }

  roundRect(g, o.x, o.y, o.w, h, o.radius == null ? theme.radius.md : o.radius, bg, border, 1);
  text(g, o.label, o.x + o.w / 2, o.y + h / 2, {
    color: fg, size: o.fontSize || theme.font.md, weight: o.weight || '600', align: 'center'
  });
  if (!disabled && o.onClick) {
    // 自定义 tag（如题目页的 puzzle:answer）不吞掉 btn:<label>：两条命中区共用同一个
    // onClick，派发时只取最后一条命中区，所以点一次仍只触发一次。
    const labelTag = 'btn:' + o.label;
    input.addHit(o.x, o.y, o.w, h, o.onClick, { tag: o.tag || labelTag });
    if (o.tag && o.tag !== labelTag) input.addHit(o.x, o.y, o.w, h, o.onClick, { tag: labelTag });
  }
}

function panel(g, x, y, w, h, o) {
  const opt = o || {};
  roundRect(g, x, y, w, h, opt.radius == null ? theme.radius.lg : opt.radius,
    opt.fill || theme.color.panel, opt.stroke || theme.color.panelBorder, opt.lineWidth || 1);
}

function divider(g, x, y, w, color) {
  g.save();
  g.strokeStyle = color || theme.color.panelBorder;
  g.lineWidth = 1;
  g.beginPath();
  g.moveTo(x, y);
  g.lineTo(x + w, y);
  g.stroke();
  g.restore();
}

function pill(g, str, x, y, o) {
  const opt = o || {};
  const size = opt.size || theme.font.xs;
  g.save();
  g.font = `600 ${size}px ${theme.font.family}`;
  const w = opt.w || Math.max(34, g.measureText(String(str)).width + 18);
  const h = opt.h || 20;
  roundRect(g, x, y, w, h, h / 2, opt.bg || 'rgba(16,34,29,0.92)',
    opt.border || theme.color.panelBorder, 1);
  text(g, str, x + w / 2, y + h / 2, {
    color: opt.color || theme.color.text, size, weight: '600', align: 'center'
  });
  g.restore();
  return w;
}

/**
 * 花色矢量绘制：s = 花色包围盒高度，四花共用同一套「100 高、宽按形状给」的设计框，
 * 所以同一 s 下四个花色所占的高度完全一致，只有宽窄不同（就像印在真牌上的四种花）。
 *
 * 为什么不用 ♠♣♦♥ 字形：这四颗字在各字体里的字号占比、基线、字宽都不一样，
 * 同一 fontSize 画出来梅花比红桃胖一圈、方块又细又小 —— 牌一多就是「大小不一」。
 */
/** 花梗（黑桃的三角、梅花的梯形）：单独一条子路径单独 fill，避免绕向抵消 */
function stemPath(g, X, Y, axL, axR, baseHalf, yTop, yBottom) {
  g.beginPath();
  g.moveTo(X(axL), Y(yTop));
  g.lineTo(X(axR), Y(yTop));
  g.lineTo(X(baseHalf), Y(yBottom));
  g.lineTo(X(-baseHalf), Y(yBottom));
  g.closePath();
  g.fill();
}

function suitShape(g, suit, cx, cy, s, color) {
  if (!s || s <= 0) return;
  const k = s / 100;               // 设计框 100 高 → 实际
  const X = v => cx + v * k;
  const Y = v => cy + v * k;
  g.save();
  g.fillStyle = color;
  g.beginPath();
  if (suit === 'd') {
    // 方块：四边微弧的菱形（纯直线在高对比下像两块三角拼起来），宽 84
    g.moveTo(X(0), Y(-50));
    g.bezierCurveTo(X(9), Y(-26), X(30), Y(-8), X(42), Y(0));
    g.bezierCurveTo(X(30), Y(8), X(9), Y(26), X(0), Y(50));
    g.bezierCurveTo(X(-9), Y(26), X(-30), Y(8), X(-42), Y(0));
    g.bezierCurveTo(X(-30), Y(-8), X(-9), Y(-26), X(0), Y(-50));
    g.closePath();
    g.fill();
  } else if (suit === 'c') {
    // 梅花：三圆相叠（每个圆独立子路径，否则会被连成一条折线），梗单独填
    const r = 22 * k;
    [[0, -25], [-25, 9], [25, 9]].forEach(([px, py]) => {
      g.moveTo(X(px) + r, Y(py));
      g.arc(X(px), Y(py), r, 0, Math.PI * 2);
    });
    g.fill();
    // 梗要从三圆「中心那个洞」往上接住（顶到上圆的实心区里），
    // 否则圆与梗交界处会露出白色缝或小三角缺口
    stemPath(g, X, Y, -9, 9, 13, -14, 50);
  } else if (suit === 's') {
    // 黑桃：心形上下翻转（体 -50..27、宽 ±40，比红桃窄），底下接一根梗到 +50。
    // 两瓣在中心收拢到 (0,26) 不留缺口，梗从 +24 起插进主体，交界处不会露白缝；
    // 梗单独 fill：与主体同一次 fill 时两段子路径绕向相反，重叠区会被挖空。
    g.moveTo(X(0), Y(-50));
    g.bezierCurveTo(X(-15), Y(-33), X(-40), Y(-15), X(-40), Y(3));
    g.bezierCurveTo(X(-40), Y(18), X(-26), Y(27), X(-11), Y(27));
    g.bezierCurveTo(X(-4), Y(27), X(0), Y(26.5), X(0), Y(26));
    g.bezierCurveTo(X(0), Y(26.5), X(4), Y(27), X(11), Y(27));
    g.bezierCurveTo(X(26), Y(27), X(40), Y(18), X(40), Y(3));
    g.bezierCurveTo(X(40), Y(-15), X(15), Y(-33), X(0), Y(-50));
    g.closePath();
    g.fill();
    stemPath(g, X, Y, -8, 8, 6, 24, 50);
  } else {
    // 红桃：一颗心，宽 ±48、高 ±50
    g.moveTo(X(0), Y(50));
    g.bezierCurveTo(X(-16), Y(38), X(-48), Y(16), X(-48), Y(-8));
    g.bezierCurveTo(X(-48), Y(-34), X(-32), Y(-50), X(-15), Y(-50));
    g.bezierCurveTo(X(-5), Y(-50), X(0), Y(-43), X(0), Y(-34));
    g.bezierCurveTo(X(0), Y(-43), X(5), Y(-50), X(15), Y(-50));
    g.bezierCurveTo(X(32), Y(-50), X(48), Y(-34), X(48), Y(-8));
    g.bezierCurveTo(X(48), Y(16), X(16), Y(38), X(0), Y(50));
    g.closePath();
    g.fill();
  }
  g.restore();
}

/**
 * 扑克牌：code 形如 'As'/'Th'（引擎 cardToCode），'back' 或 null 画牌背。
 *
 * 牌面排版：点数在上、花色在下，竖向居中（不再堆「左上角数 + 小角花 + 中央大花」）。
 * 小牌上三样东西挤在一起就是真机看到的「♦♣ 挤成一串」；两颗元素分带摆放，
 * 从 28×38 的对手底牌到 52×74 的公共牌都是同一套比例，视觉体量一致。
 * opt.tuck 传数字 = 牌底被座位面板盖住的高度，字与花都收进可见区，不再露出半个字。
 */
function card(g, x, y, w, h, code, o) {
  const opt = o || {};
  const c = theme.color;
  const back = !code || code === 'back';
  const highlight = !!opt.highlight;
  const r = opt.radius == null ? Math.max(3, Math.min(8, Math.round(w * 0.11))) : opt.radius;
  g.save();

  if (back) {
    // 牌背：竖向渐变底 + 金色细内框 + 中央菱形徽记，任何尺寸都干净可辨
    const grad = g.createLinearGradient(x, y, x, y + h);
    grad.addColorStop(0, c.cardBackTop);
    grad.addColorStop(1, c.cardBack);
    roundRect(g, x, y, w, h, r, grad, highlight ? c.gold : c.cardBackEdge, highlight ? 2 : 1);
    const m = Math.max(2, Math.round(w * 0.11));
    const ir = Math.max(2, Math.min(5, r - 2));
    roundRect(g, x + m, y + m, w - 2 * m, h - 2 * m, ir, null, 'rgba(217,178,103,0.42)', 1);
    // 中央菱形（用牌宽定尺寸，牌窄时自动缩小，不会糊）
    const cx = x + w / 2;
    const cy = y + h / 2;
    const s = Math.max(3, Math.round(Math.min(w * 0.24, h * 0.16)));
    g.beginPath();
    g.moveTo(cx, cy - s);
    g.lineTo(cx + s * 0.68, cy);
    g.lineTo(cx, cy + s);
    g.lineTo(cx - s * 0.68, cy);
    g.closePath();
    g.fillStyle = 'rgba(217,178,103,0.78)';
    g.fill();
    if (w >= 34) {
      g.beginPath();
      g.arc(cx, cy - s * 1.9, Math.max(1, s * 0.22), 0, Math.PI * 2);
      g.arc(cx, cy + s * 1.9, Math.max(1, s * 0.22), 0, Math.PI * 2);
      g.fill();
    }
  } else {
    const rank = code[0] === 'T' ? '10' : code[0];
    const suit = code[1];
    const color = fourColor ? (SUIT_FOUR[suit] || '#161b19')
      : (SUIT_RED[suit] ? c.red : '#161b19');
    roundRect(g, x, y, w, h, r, c.cardFace, highlight ? c.gold : c.cardFaceEdge, highlight ? 2 : 1);

    // 可见区 = 牌高 - 被面板压掉的高度（对手底牌插在牌座里，底部看不见）
    const tuck = typeof opt.tuck === 'number' ? opt.tuck
      : (opt.tuck ? Math.round(h * 0.26) : 0);
    const vh = Math.max(12, h - tuck);
    const cx = x + w / 2;
    const isTen = rank === '10';
    // 点数占可见区 ~52%（「10」两位数字收窄到 44%，否则顶到牌边）；花色 ~32%
    const rankSize = Math.max(9, Math.round(vh * (isTen ? 0.44 : 0.52)));
    const suitSize = Math.max(7, Math.round(vh * 0.32));
    text(g, rank, cx, y + Math.round(vh * 0.35), {
      color, size: rankSize, weight: '700', align: 'center'
    });
    suitShape(g, suit, cx, y + Math.round(vh * 0.76), suitSize, color);
  }
  g.restore();
}

function avatar(g, name, x, y, r, o) {
  const opt = o || {};
  const c = theme.color;
  const palette = ['#2c6e58', '#7c5a3a', '#3a5d7c', '#6b4261', '#4d6b39', '#7a4b42'];
  let sum = 0;
  for (let i = 0; i < name.length; i++) sum += name.charCodeAt(i);
  const bg = opt.bg || palette[sum % palette.length];
  g.save();
  g.beginPath();
  g.arc(x, y, r, 0, Math.PI * 2);
  g.fillStyle = bg;
  g.fill();
  g.strokeStyle = opt.ring || theme.color.panelBorder;
  g.lineWidth = opt.active ? 2 : 1;
  g.stroke();
  text(g, String(name || '?').slice(0, 1), x, y + 1, {
    color: c.white, size: Math.round(r * 1.05), weight: '600', align: 'center'
  });
  g.restore();
}

function chip(g, x, y, amount, o) {
  const opt = o || {};
  const s = String(amount == null ? '' : amount);
  if (!s) return 0;
  g.save();
  g.font = `600 ${opt.size || theme.font.xs}px ${theme.font.family}`;
  const w = Math.max(30, g.measureText(s).width + 16);
  const h = opt.h || 18;
  roundRect(g, x, y, w, h, h / 2, opt.bg || 'rgba(10, 24, 19, 0.9)',
    opt.border || theme.color.goldDim, 1);
  text(g, s, x + w / 2, y + h / 2, { color: opt.color || theme.color.gold, size: opt.size || theme.font.xs, align: 'center' });
  g.restore();
  return w;
}

function topBar(g, input, title, o) {
  const opt = o || {};
  const c = theme.color;
  const h = opt.h || 46;
  // 右上胶囊 / 刘海安全区在 canvas.resize 时换算成设计坐标 insets，
  // topBar 按此内缩：返回/主按钮/额外按钮都避开胶囊与刘海，避免被遮挡命中区。
  // 缺字段 / 默认窗口下 insets 全 0，保持现有布局与按钮命中区不变。
  const insets = (input && input.view && input.view.insets) || {};
  const padL = Math.max(0, Number(insets.left) || 0);
  const padR = Math.max(0, Number(insets.right) || 0);
  g.save();
  g.fillStyle = c.panel;
  g.fillRect(0, 0, theme.DESIGN_W, h);
  divider(g, 0, h, theme.DESIGN_W, c.panelBorder);
  // 有副标题时标题上移，两行都居中：副标题承载「第 N 手 · 街面 · 盲注」这类状态信息
  text(g, title, theme.DESIGN_W / 2, opt.sub ? 16 : h / 2, {
    color: c.gold, size: theme.font.lg, weight: '700', align: 'center'
  });
  if (opt.sub) {
    text(g, opt.sub, theme.DESIGN_W / 2, 33, {
      color: c.muted, size: theme.font.xs, align: 'center'
    });
  }
  if (opt.back !== false) {
    button(g, input, {
      x: 12 + padL, y: 8, w: 62, h: 30, label: '‹ 返回', fontSize: theme.font.sm,
      variant: 'ghost', onClick: () => input._sceneBack ? input._sceneBack() : opt.onBack && opt.onBack()
    });
  }
  if (opt.right) {
    button(g, input, {
      x: theme.DESIGN_W - 92 - padR, y: 8, w: 80, h: 30, label: opt.right,
      fontSize: theme.font.sm, variant: 'gold', onClick: opt.onRight
    });
  }
  // 右上辅助按钮（排在主按钮左侧）：牌桌上的「聊」这类次要入口
  (opt.extras || []).forEach((e, i) => {
    const w = e.w || 56;
    const x = theme.DESIGN_W - 92 - padR - 6 - (i + 1) * (w + 6);
    button(g, input, {
      x, y: 8, w, h: 30, label: e.label, fontSize: theme.font.sm,
      variant: e.variant || 'ghost', onClick: e.onClick
    });
  });
  g.restore();
}

module.exports = {
  beginFrame, roundRect, text, wrapText, button, panel, divider,
  pill, card, suitShape, avatar, chip, topBar,
  setFourColor, SUIT_GLYPH, SUIT_RED
};
