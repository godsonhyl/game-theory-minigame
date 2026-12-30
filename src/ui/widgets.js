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
const SUIT_FOUR = { s: '#1c2421', h: '#c8443f', d: '#2f6fb0', c: '#1f7a4d' };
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
    input.addHit(o.x, o.y, o.w, h, o.onClick, { tag: o.tag || ('btn:' + o.label) });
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

/** 扑克牌：code 形如 'As'/'Th'（引擎 cardToCode），'back' 或 null 画牌背 */
function card(g, x, y, w, h, code, o) {
  const opt = o || {};
  const c = theme.color;
  g.save();
  if (opt.shadow !== false) {
    g.shadowColor = 'rgba(0,0,0,0.4)';
    g.shadowBlur = 4;
    g.shadowOffsetY = 2;
  }
  const highlight = !!opt.highlight;
  roundRect(g, x, y, w, h, opt.radius == null ? 5 : opt.radius,
    code && code !== 'back' ? c.cardFace : c.cardBack,
    highlight ? c.gold : (opt.border || (code && code !== 'back' ? '#d7d5c8' : c.cardBackEdge)),
    highlight ? 2 : 1);
  g.shadowColor = 'transparent';

  if (!code || code === 'back') {
    g.strokeStyle = 'rgba(217,178,103,0.35)';
    g.lineWidth = 1;
    const m = Math.max(3, w * 0.14);
    roundRect(g, x + m, y + m, w - 2 * m, h - 2 * m, 3, null, 'rgba(217,178,103,0.35)', 1);
    for (let i = -h; i < w + h; i += 8) {
      g.beginPath();
      g.moveTo(x + Math.max(m, i), y + h - m);
      g.lineTo(x + Math.min(w - m, i + h - 2 * m), y + m);
      g.stroke();
    }
  } else {
    const rank = code[0] === 'T' ? '10' : code[0];
    const suit = code[1];
    const glyph = SUIT_GLYPH[suit] || '';
    const color = fourColor ? (SUIT_FOUR[suit] || '#1c2421')
      : (SUIT_RED[suit] ? c.red : '#1c2421');
    const big = Math.round(h * 0.44);
    text(g, rank, x + 4, y + big * 0.55 + 2, { color, size: Math.max(9, Math.round(w * 0.42)), weight: '700' });
    text(g, glyph, x + w - 4, y + h - big * 0.45 - 2, {
      color, size: Math.max(9, Math.round(w * 0.42)), align: 'right'
    });
    text(g, glyph, x + w / 2, y + h / 2 + 1, { color, size: big, align: 'center' });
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
  g.save();
  g.fillStyle = c.panel;
  g.fillRect(0, 0, theme.DESIGN_W, h);
  divider(g, 0, h, theme.DESIGN_W, c.panelBorder);
  text(g, title, theme.DESIGN_W / 2, h / 2, {
    color: c.gold, size: theme.font.lg, weight: '700', align: 'center'
  });
  if (opt.back !== false) {
    button(g, input, {
      x: 12, y: 8, w: 62, h: 30, label: '‹ 返回', fontSize: theme.font.sm,
      variant: 'ghost', onClick: () => input._sceneBack ? input._sceneBack() : opt.onBack && opt.onBack()
    });
  }
  if (opt.right) {
    button(g, input, {
      x: theme.DESIGN_W - 96, y: 8, w: 84, h: 30, label: opt.right,
      fontSize: theme.font.sm, variant: 'gold', onClick: opt.onRight
    });
  }
  // 右上辅助按钮（排在主按钮左侧）：牌桌上的「聊」这类次要入口
  (opt.extras || []).forEach((e, i) => {
    const w = e.w || 56;
    const x = theme.DESIGN_W - 96 - (i + 1) * (w + 6);
    button(g, input, {
      x, y: 8, w, h: 30, label: e.label, fontSize: theme.font.sm,
      variant: e.variant || 'ghost', onClick: e.onClick
    });
  });
  g.restore();
}

module.exports = {
  beginFrame, roundRect, text, wrapText, button, panel, divider,
  pill, card, avatar, chip, topBar, setFourColor, SUIT_GLYPH, SUIT_RED
};
