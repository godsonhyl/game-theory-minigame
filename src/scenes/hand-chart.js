/**
 * 起手牌热力表场景（静态教学页，零后端、零实时建议）
 *
 * 13×13 矩阵复用 logic/utils/hand-chart.js（口径同 advisor.classifyHole）：
 *   - 行 = 高张 A..2，列 = 低张 A..2；下三角留空，上三角为 91 种起手牌组合；
 *   - 非对子格上半 = 同花(s)、下半 = 非同花(o)，对角 = 口袋对子；
 *   - 点任意半格/对子格，右侧显示示例牌面、五档分档、牌理与同点数 s/o 对照。
 * 合规：只展示翻前静态牌力分档，不在对局中调用，不给实时行动建议。
 */
const { Scene } = require('../runtime/scene');
const theme = require('../runtime/theme');
const W = require('../ui/widgets');
const { settings } = require('../../logic/utils/settings');
const chart = require('../../logic/utils/hand-chart');

const C = theme.color;

/** 五档配色（沿用 theme 色板；深色文案压在亮色块上，保证对比度） */
const TIER_STYLE = {
  premium:  { bg: C.gold,   fg: '#1b1408' },
  strong:   { bg: C.green,  fg: '#08271a' },
  playable: { bg: C.blue,   fg: '#0a2030' },
  marginal: { bg: C.orange, fg: '#2a1605' },
  trash:    { bg: '#31574a', fg: '#9ab5a8' }
};

/** 矩阵几何（渲染与单测共用） */
const LAYOUT = {
  x: 64, y: 106, cellW: 42, cellH: 23,
  colY: 94, rowX: 48,
  detail: { x: 626, y: 52, w: 276, h: 356 }
};

function chartLayout(row, col) {
  return {
    x: LAYOUT.x + col * LAYOUT.cellW,
    y: LAYOUT.y + row * LAYOUT.cellH,
    w: LAYOUT.cellW,
    h: LAYOUT.cellH
  };
}

class HandChartScene extends Scene {
  onEnter(params) {
    super.onEnter(params);
    W.setFourColor(settings.get().fourColor !== false);
    this.matrix = chart.chartMatrix();
    this.selected = chart.handCell(12, 11, true) || null;   // 默认 AKs
  }

  /** 点格子切换选中的起手牌（对子整格，非对子按上/下半区分同花/非同花） */
  _select(row, col, half) {
    const entry = this.matrix[row] && this.matrix[row][col];
    if (!entry) return;
    const cell = entry.pair || entry[half];
    if (cell) this.selected = cell;
  }

  draw(g) {
    const input = this.router._manager.input;
    W.beginFrame(input);
    W.topBar(g, input, '起手牌热力表');

    // ── 图例与格位说明 ──
    chart.TIERS.forEach((t, i) => {
      const x = 24 + i * 116;
      const st = TIER_STYLE[t.tag];
      W.roundRect(g, x, 55, 12, 12, 3, st.bg);
      W.text(g, t.name, x + 18, 61, { size: theme.font.sm, color: C.text });
    });
    W.text(g, '上=同花(s) · 下=非同花(o) · 对角=口袋对子 · 点格子看牌理',
      24, 78, { size: theme.font.xs, color: C.dim });

    // ── 列/行点数标签 ──
    chart.RANKS.forEach((rank, i) => {
      W.text(g, rank, LAYOUT.x + i * LAYOUT.cellW + LAYOUT.cellW / 2, LAYOUT.colY,
        { size: theme.font.xs, color: C.muted, align: 'center', weight: '600' });
      W.text(g, rank, LAYOUT.rowX, LAYOUT.y + i * LAYOUT.cellH + LAYOUT.cellH / 2,
        { size: theme.font.xs, color: C.muted, align: 'center', weight: '600' });
    });

    // ── 13×13 热力矩阵 ──
    for (let row = 0; row < 13; row++) {
      for (let col = 0; col < 13; col++) {
        const b = chartLayout(row, col);
        const entry = this.matrix[row][col];
        if (!entry) {
          W.roundRect(g, b.x + 1, b.y + 1, b.w - 2, b.h - 2, 3,
            'rgba(255,255,255,0.02)', 'rgba(217,178,103,0.06)', 1);
          continue;
        }
        if (entry.pair) {
          this._drawCell(g, input, b, entry.pair, row, col, 'pair', true);
        } else {
          // 上半同花、下半非同花：两条各占半个格高，中间留 1px 暗缝
          const top = { x: b.x, y: b.y, w: b.w, h: Math.floor(b.h / 2) };
          const bot = { x: b.x, y: b.y + top.h, w: b.w, h: b.h - top.h };
          this._drawCell(g, input, top, entry.suited, row, col, 'suited', false);
          this._drawCell(g, input, bot, entry.offsuit, row, col, 'offsuit', false);
          g.save();
          g.strokeStyle = 'rgba(8,20,16,0.75)';
          g.lineWidth = 1;
          g.beginPath();
          g.moveTo(b.x, b.y + top.h);
          g.lineTo(b.x + b.w, b.y + top.h);
          g.stroke();
          g.restore();
        }
        // 选中格整格外框 + 选中半格白色角标（金色顶档格上金框对比不足，角标保证可辨认）
        const inRow = this.selected && this.selected.hi === 12 - row;
        const inCol = this.selected && this.selected.lo === 12 - col;
        if (inRow && inCol) {
          W.roundRect(g, b.x - 1, b.y - 1, b.w + 2, b.h + 2, 4,
            null, C.gold, 2);
          const halfH = Math.floor(b.h / 2);
          const hy = (!this.selected.pair && !this.selected.suited) ? b.y + halfH : b.y;
          g.save();
          g.fillStyle = C.white;
          g.beginPath();
          g.moveTo(b.x + 1, hy + 1);
          g.lineTo(b.x + 8, hy + 1);
          g.lineTo(b.x + 1, hy + 8);
          g.closePath();
          g.fill();
          g.restore();
        }
      }
    }

    // ── 右侧详解面板 ──
    const d = LAYOUT.detail;
    W.panel(g, d.x, d.y, d.w, d.h);
    const cell = this.selected;
    if (!cell) return;
    const st = TIER_STYLE[cell.tag];
    const info = chart.TIER_BY_TAG[cell.tag];

    W.text(g, '起手牌详解', d.x + 20, d.y + 24,
      { size: theme.font.lg, weight: '700', color: C.gold });
    W.text(g, cell.code, d.x + 20, d.y + 60,
      { size: theme.font.xxl, weight: '700', color: C.white });
    W.roundRect(g, d.x + 168, d.y + 48, 88, 24, 12, st.bg);
    W.text(g, info.name + ' · T' + cell.tier, d.x + 212, d.y + 60,
      { size: theme.font.xs, weight: '700', color: st.fg, align: 'center' });

    // 示例牌面
    cell.sample.forEach((code, i) => {
      W.card(g, d.x + 20 + i * 54, d.y + 86, 44, 60, code);
    });
    W.text(g, cell.label, d.x + 140, d.y + 108,
      { size: theme.font.md, weight: '600', color: C.text });
    W.text(g, cell.pair ? '口袋对子' : (cell.suited ? '同花起手' : '非同花起手'),
      d.x + 140, d.y + 130, { size: theme.font.xs, color: C.muted });

    W.divider(g, d.x + 20, d.y + 164, d.w - 40);
    W.wrapText(g, info.hint, d.x + 20, d.y + 184, d.w - 40, 18,
      { size: theme.font.sm, color: C.text, maxLines: 4 });

    // 同点数 s/o 对照：直观看出「同花让这手牌升/降了哪一档」
    W.divider(g, d.x + 20, d.y + 254, d.w - 40);
    W.text(g, '同点数对照', d.x + 20, d.y + 274,
      { size: theme.font.xs, color: C.muted });
    if (cell.pair) {
      W.text(g, '对子不区分花色，同点数仅此一档', d.x + 20, d.y + 298,
        { size: theme.font.sm, color: C.dim });
    } else {
      const other = chart.handCell(cell.hi, cell.lo, !cell.suited);
      const oInfo = chart.TIER_BY_TAG[other.tag];
      const oStyle = TIER_STYLE[other.tag];
      W.roundRect(g, d.x + 20, d.y + 290, 10, 10, 2, oStyle.bg);
      W.text(g, other.code + '  ' + oInfo.name + '（T' + other.tier + '）',
        d.x + 36, d.y + 295, { size: theme.font.sm, color: oInfo.name === info.name ? C.muted : C.gold });
      const sCell = cell.suited ? cell : other;
      const oCell = cell.suited ? other : cell;
      const diff = sCell.tier < oCell.tier ? '同花比非同花高 ' + (oCell.tier - sCell.tier) + ' 档'
        : sCell.tier > oCell.tier ? '非同花比同花高 ' + (sCell.tier - oCell.tier) + ' 档'
          : '同花与否同档';
      W.text(g, diff, d.x + 20, d.y + 318, { size: theme.font.xs, color: C.dim });
    }
    W.text(g, '静态翻前分档教学 · 非对局实时建议', d.x + 20, d.y + d.h - 18,
      { size: theme.font.xs, color: C.dim });
  }

  /** 画一个热力半格 / 对子格并登记命中 */
  _drawCell(g, input, b, cell, row, col, half, isPair) {
    const st = TIER_STYLE[cell.tag];
    W.roundRect(g, b.x + 1, b.y + 1, b.w - 2, b.h - 2, isPair ? 3 : 2, st.bg);
    if (isPair) {
      W.text(g, cell.code, b.x + b.w / 2, b.y + b.h / 2,
        { size: 11, weight: '700', color: st.fg, align: 'center' });
    }
    // 用整格坐标系登记点击，点击命中的上/下半再映射到 suited/offsuit
    const full = chartLayout(row, col);
    const hitBox = isPair ? full
      : (half === 'suited'
        ? { x: full.x, y: full.y, w: full.w, h: Math.floor(full.h / 2) }
        : { x: full.x, y: full.y + Math.floor(full.h / 2), w: full.w,
          h: full.h - Math.floor(full.h / 2) });
    input.addHit(hitBox.x, hitBox.y, hitBox.w, hitBox.h,
      () => this._select(row, col, half), { tag: 'chart:' + cell.code });
  }
}

module.exports = { HandChartScene, LAYOUT, TIER_STYLE, chartLayout };
