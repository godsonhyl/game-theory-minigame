'use strict';

/** 教练卡、对手读数卡与教练详情弹层 */
const theme = require('../runtime/theme');
const W = require('./widgets');
const { C } = require('./table-layout');

/** 教练卡（仅练习模式 AI 桌）：胜率/赔率结论 + 点击展开牌理 */
function renderCoach(g, hit, scene) {
  if (scene.mode !== 'ai' || scene.remoteMode) return;
  const advice = scene._advice ? scene._advice() : null;
  if (!advice) return;
  // 放在右下角空档（行动栏右侧），避开右上角的座位与顶部状态区
  const x = 700, y = 306, w = 214, h = 68;
  const toneColor = advice.tone === 'strong' ? C.green
    : advice.tone === 'weak' ? C.red
      : advice.tone === 'draw' ? C.gold : C.muted;
  W.panel(g, x, y, w, h, { radius: 10, fill: 'rgba(10,24,20,0.92)', stroke: toneColor });
  W.text(g, `教练建议 · 胜率 ${advice.equityPct}%`, x + 12, y + 14, {
    size: 9, color: C.goldDim, weight: '600'
  });
  W.wrapText(g, advice.text, x + 12, y + 32, w - 24, 15, {
    size: theme.font.xs, color: C.text, maxLines: 2
  });
  hit.addHit(x, y, w, h, () => scene.openCoach(), { tag: 'coach:card' });
}

/**
 * 读数卡布局（纯几何，渲染与单测共用）。
 *
 * 纵向流式排版：标题区 → 数值行 → 风格条（可选）→ 本手统计（可选）→ 读人提示框
 * → 底部关闭区。读人提示框吃掉剩余高度，wrapText 的 maxLines 按框高反算，
 * 保证任意组合（有无 styleBars / oppStats、tell 多行）都不重叠、不溢出卡片。
 * 旧实现固定 h=300 + 填满 styleBars 后 tell 框只剩 26px 高，关闭按钮与
 * 「点空白处关闭」压在 tell 框上、多行 tell 画到卡底之外。
 */
function oppCardLayout(card) {
  const DW = theme.DESIGN_W, DH = theme.DESIGN_H;
  const w = 396, h = 360;
  const x = (DW - w) / 2, y = (DH - h) / 2;
  const hasBars = !!(card && card.styleBars && card.styleBars.length);
  const hasOpp = !!(card && card.oppStats);
  let cur = y + 90;                  // 分隔线 y+80 之后
  const rowY = [];
  for (let i = 0; i < 4; i++) rowY.push(cur + 8 + i * 15);
  cur += 3 * 15 + 8;                 // 数值行块结束（最后一行落在 y+143）
  let styleTitleY = 0;
  const barY = [];
  if (hasBars) {
    // 标题与条行之间留 12px：9px 字号下「打法风格」才不会贴着「激进度」
    styleTitleY = cur + 10;
    cur += 22;
    const n = Math.min(5, card.styleBars.length);
    for (let i = 0; i < n; i++) barY.push(cur + i * 16);   // 行距 16，9px 标签不再互相贴
    cur += (n - 1) * 16 + 10;
  }
  // 本手统计不再单独占一行：和「打法风格」同一行右侧对齐（左标题右数据），
  // 省下的 14px 全部让给读人提示框——原来 tell 只剩 2 行，两句马脚被挤在一起。
  let oppY = 0;
  if (hasOpp) {
    if (hasBars) {
      oppY = styleTitleY;                // 借「打法风格」那一行的右侧
    } else {
      oppY = cur + 10;                   // 没有风格条时才独占一行
      cur += 16;
    }
  }
  const footH = 44;                  // 底部关闭区：按钮 26 + 上下留白
  const tell = {
    x: x + 18, y: cur + 2, w: w - 36,
    h: Math.max(44, (y + h - footH) - (cur + 2)),
    titleY: 0, textY: 0, lineHeight: 12, maxLines: 1
  };
  tell.titleY = tell.y + 12;
  tell.textY = tell.y + 28;
  tell.maxLines = Math.max(1, Math.min(5, Math.floor((tell.h - 32) / tell.lineHeight)));
  return {
    w, h, x, y,
    avatar: { x: x + 34, y: y + 34, r: 16 },
    rowY,
    styleTitleY,
    barY,
    oppY,
    tell,
    closeBtn: { x: x + w - 106, y: y + h - 36, w: 88, h: 26 },
    hint: { x: x + 18, y: y + h - 12 }
  };
}

/**
 * 对手读数卡：VPIP / AGG / 风格 / 马脚 + 角色档案扩展（trait / desc / 风格条 / 本手统计）。
 * 布局几何由 oppCardLayout 统一给出（360 高，428 视口内安全）；扩展字段缺失
 * （好友房真人无档案）时自动降级只展示四行数值 + 读人提示，不抛错。
 */
function renderOppCard(g, hit, scene) {
  const card = scene.oppCard;
  if (!card) return;
  const DW = theme.DESIGN_W, DH = theme.DESIGN_H;
  g.save();
  g.fillStyle = C.mask;
  g.fillRect(0, 0, DW, DH);
  g.restore();
  hit.addHit(0, 0, DW, DH, () => scene.closeOppCard(), { tag: 'opp:mask' });

  const L = oppCardLayout(card);
  const w = L.w, x = L.x, y = L.y;
  W.panel(g, x, y, w, L.h, { radius: 12, fill: C.panel, stroke: C.panelBorder });
  const s = card.sum;

  W.avatar(g, card.name, L.avatar.x, L.avatar.y, L.avatar.r, { active: true });
  W.text(g, card.name, x + 60, y + 22, { size: theme.font.md, weight: '700', color: C.text, maxWidth: 200 });
  // 角色档案扩展行：trait（人设标签）+ desc（描述），好友房真人回退固定文案。
  W.text(g, card.trait || '真人', x + 60, y + 40, { size: theme.font.xs, color: C.gold, maxWidth: 300 });
  if (card.desc) {
    W.text(g, card.desc, x + 60, y + 54, { size: 9, color: C.dim, maxWidth: 320 });
  }
  W.text(g, '座位 ' + card.seat + ' · 筹码 ' + card.stack + ' · ' + s.hands + ' 手样本',
    x + 60, y + 68, { size: theme.font.xs, color: C.muted, maxWidth: 300 });

  W.divider(g, x + 18, y + 80, w - 36);

  const rows = [
    ['翻前入池 VPIP', s.vpipPct],
    ['翻后激进度 AGG', s.aggText],
    ['风格标签', s.styleLabel],
    ['摊牌次数', s.showdownText]
  ];
  rows.forEach((r, i) => {
    const ry = L.rowY[i];
    W.text(g, r[0], x + 20, ry, { size: theme.font.xs, color: C.muted });
    W.text(g, r[1], x + w - 20, ry, {
      size: theme.font.sm, weight: '600', color: i === 2 ? C.gold : C.text, align: 'right'
    });
  });

  // 风格条（botProfiles/table-view 的 buildStyleBars 产出 5 条 {label, pct}）：
  // 数值行下方画 5 条小进度条，直观展示激进度/紧度/诈唬等；缺失时跳过。
  if (L.barY.length) {
    W.text(g, '打法风格', x + 20, L.styleTitleY, { size: 9, color: C.goldDim, weight: '600' });
    const barW = w - 200;
    card.styleBars.slice(0, 5).forEach((b, i) => {
      const by = L.barY[i];
      W.text(g, b.label, x + 20, by + 4, { size: 9, color: C.muted });
      // 背景槽 + 前景填充（roundRect 简易进度条，pct 0~100 夹取）
      W.roundRect(g, x + 64, by, barW, 7, 3, 'rgba(42,86,70,0.55)', null);
      const pct = Math.max(0, Math.min(100, Number(b.pct) || 0));
      if (pct > 0) {
        W.roundRect(g, x + 64, by, Math.max(3, barW * pct / 100), 7, 3, C.gold, null);
      }
      W.text(g, String(pct) + '%', x + 64 + barW + 8, by + 4, { size: 9, color: C.dim });
    });
  }

  // 本手统计：与「打法风格」同一行的右侧（左标题 / 右数据），不再单独占一行
  if (card.oppStats) {
    const os = card.oppStats;
    W.text(g, '本手 入池 ' + (os.vpipText || '—') + ' · ' + (os.aggText || '—'),
      x + w - 20, L.oppY, { size: 9, color: C.muted, align: 'right' });
  }

  // 马脚结论（结论性文案用一张浅底卡片承载，和上面数值区分开）。
  // tell 可能含档案 tellHints 的多行内容（table.js 拼接），wrapText 支持换行；
  // maxLines 由布局按剩余高度算好，超出的行被截断，不会画到卡底之外。
  const T = L.tell;
  W.roundRect(g, T.x, T.y, T.w, T.h, 8, 'rgba(232,188,106,0.08)', C.goldDim, 1);
  W.text(g, '读人提示', T.x + 10, T.titleY, { size: 9, color: C.goldDim, weight: '600' });
  W.wrapText(g, card.tell, T.x + 10, T.textY, T.w - 20, T.lineHeight, {
    size: theme.font.xs, color: C.text, maxLines: T.maxLines
  });

  W.text(g, '点空白处关闭', L.hint.x, L.hint.y, { size: 9, color: C.dim });
  W.button(g, hit, {
    x: L.closeBtn.x, y: L.closeBtn.y, w: L.closeBtn.w, h: L.closeBtn.h,
    label: '关闭', variant: 'primary', fontSize: theme.font.xs,
    onClick: () => scene.closeOppCard()
  });
}

/** 教练详情：牌理 + 起手牌分类 + 合规声明 */
function renderCoachModal(g, hit, scene) {
  const d = scene.coachDetail ? scene.coachDetail() : null;
  if (!d) return;
  const DW = theme.DESIGN_W, DH = theme.DESIGN_H;
  g.save();
  g.fillStyle = C.mask;
  g.fillRect(0, 0, DW, DH);
  g.restore();
  hit.addHit(0, 0, DW, DH, () => scene.closeCoach(), { tag: 'coach:mask' });

  const w = 440, h = 244, x = (DW - w) / 2, y = (DH - h) / 2;
  W.panel(g, x, y, w, h, { radius: 12, fill: C.panel, stroke: C.goldDim });
  W.text(g, '教练为什么这么建议', x + 18, y + 22, {
    size: theme.font.md, weight: '700', color: C.gold
  });
  W.wrapText(g, d.advice.text, x + 18, y + 46, w - 36, 18, {
    size: theme.font.sm, color: C.text
  });

  let ly = y + 92;
  if (d.cls) {
    W.text(g, '起手牌：' + d.cls.label, x + 18, ly, { size: theme.font.sm, weight: '600', color: C.gold });
    ly += 20;
  }
  W.text(g, '胜率 ' + d.advice.equityPct + '  ·  所需赔率 ' + d.advice.potOdds +
    (d.advice.draws && d.advice.draws.outs ? '  ·  ' + d.advice.draws.desc + '（' + d.advice.draws.outs + ' 张补牌）' : ''),
  x + 18, ly, { size: theme.font.xs, color: C.muted });
  ly += 18;
  W.wrapText(g, (d.tip && d.tip.tip) || '', x + 18, ly, w - 36, 16, {
    size: theme.font.xs, color: C.text
  });

  W.text(g, '仅练习模式提供建议 · 竞技房间不含任何辅助', x + 18, y + h - 22, {
    size: 9, color: C.dim
  });
  W.button(g, hit, {
    x: x + w - 104, y: y + h - 40, w: 86, h: 28,
    label: '知道了', variant: 'primary', fontSize: theme.font.xs,
    onClick: () => scene.closeCoach()
  });
}

module.exports = {
  renderCoach,
  oppCardLayout,
  renderOppCard,
  renderCoachModal
};
