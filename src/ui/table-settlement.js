'use strict';

/** 单手结算单与局级结算面板 */
const theme = require('../runtime/theme');
const W = require('./widgets');
const tableView = require('../../logic/utils/table-view');
const { settlementTip } = require('../../logic/utils/review-check');
const { C, CX, fitText, fmtHandNet } = require('./table-layout');

/**
 * 单手结算单布局（渲染与单测共用）：按玩家行数自适应该卡高度，纵向居中在
 * 顶栏（46）以下的可视区。卡内分四段：标题行 → 公共牌带（5 张）→ 列表头 →
 * 玩家行（每行：玩家名 + 两张底牌 + 牌型/结果 + 投入/赢得/盈亏）→ 底部操作区。
 * 最多 9 行时 h=378、y=48、底边 426，仍在 926×428 内（上下各留 2px）；1 行时 h=154 居中。
 * 每行底牌 20×26（9 人桌 18×23 时花色几乎分不清，放大到 20×26 并把行高 26→28），
 * 头部压紧 4px（84）、底部 42，9 行总高 84+252+42=378 仍不超屏。
 * 改行高/列位必须同步 tests/test-minigame-runtime.js 的 handSettlementLayout 断言。
 */
const HAND_SETTLE = {
  w: 520, headerH: 84, rowH: 28, footerH: 42, padX: 16,
  boardW: 26, boardH: 36, boardGap: 5,
  cardW: 20, cardH: 26, cardGap: 2,
  cols: { cards: 92, hand: 140, commit: 300, won: 396, net: 504 },
  btnW: 96, btnH: 30
};

function handSettlementLayout(rowCount) {
  const n = Math.max(1, Math.min(9, rowCount | 0));
  const w = HAND_SETTLE.w;
  const h = HAND_SETTLE.headerH + n * HAND_SETTLE.rowH + HAND_SETTLE.footerH;
  const top = 46, bottom = theme.DESIGN_H;
  const x = Math.round(CX - w / 2);
  const y = Math.round(top + Math.max(0, (bottom - top - h) / 2));
  const rowsBottom = y + HAND_SETTLE.headerH + n * HAND_SETTLE.rowH;
  return {
    w, h, x, y,
    rowH: HAND_SETTLE.rowH,
    titleY: y + 15,
    // 公共牌带：卡内左侧「公共牌」标签，右侧 5 个牌位（与每行底牌列左对齐）
    boardLabelY: y + 40,
    boardY: y + 25,
    boardW: HAND_SETTLE.boardW,
    boardH: HAND_SETTLE.boardH,
    boardGap: HAND_SETTLE.boardGap,
    // 每行两张小底牌
    cardW: HAND_SETTLE.cardW,
    cardH: HAND_SETTLE.cardH,
    cardGap: HAND_SETTLE.cardGap,
    colHeaderY: y + 71,
    dividerY: y + 78,
    rowsY: y + HAND_SETTLE.headerH,
    footerY: rowsBottom,
    cols: {
      name: x + HAND_SETTLE.padX,
      cards: x + HAND_SETTLE.cols.cards,
      hand: x + HAND_SETTLE.cols.hand,
      commit: x + HAND_SETTLE.cols.commit,
      won: x + HAND_SETTLE.cols.won,
      net: x + HAND_SETTLE.cols.net
    },
    // 按钮在底部区（h-42 ~ h）内垂直居中：上下各 6px，独占整条底部操作区
    // 的视觉重心。
    btn: {
      x: x + w - HAND_SETTLE.padX - HAND_SETTLE.btnW,
      y: y + h - HAND_SETTLE.footerH + Math.round((HAND_SETTLE.footerH - HAND_SETTLE.btnH) / 2),
      w: HAND_SETTLE.btnW, h: HAND_SETTLE.btnH
    },
    hintX: x + HAND_SETTLE.padX,
    hintY: y + h - HAND_SETTLE.footerH + HAND_SETTLE.footerH / 2
  };
}

/**
 * 单手结算单（每手结束弹层）：逐位玩家展示本手 投入 / 赢得 / 盈亏。
 *
 * - 数据口径单一来源是 logic/utils/table-view.js 的 handSettlement（与引擎写
 *   p.net 的公式一致：赢得 − 投入），本地权威端与好友镜像端共用同一份推导，
 *   镜像端 result / committed / evals 已由引擎 loadSnapshot 按本地座位重映射。
 * - 只画不改状态：本地权威端除「下一手」按钮外，顶栏以下全屏注册跳过命中
 *   （点结算单/遮罩任意处立即下一手，见 settle:skip）；好友端（remoteMode）
 *   不显示按钮也不注册跳过，只提示等待房主（有 nextHandAt 时显示剩余秒数）。
 * - 触发条件在 renderTable：phase==='playing' && game.result——局级结算
 *   （phase==='result'）由 renderSettlement 接管，两者不叠加。
 */
function renderHandSettlement(g, hit, scene) {
  const game = scene.game;
  // 单机 AI / SNG 桌展示弃牌者底牌（方便复盘 AI 为什么弃牌）；好友房保持
  // muck 礼仪（只亮我 + 摊牌已亮牌者），不在结算单里泄露好友弃掉的牌。
  const revealMucked = scene.mode === 'ai' || scene.mode === 'sng';
  const data = tableView.handSettlement(game, {
    revealMucked, spectator: !!scene.spectatorMirror
  });
  if (!data || !data.rows.length) return;
  const L = handSettlementLayout(data.rows.length);
  // 跳过结算：点结算单/遮罩任意处（顶栏以下）立即开下一手。命中区必须先于底部
  // 「下一手」按钮注册——命中按逆序派发，后注册的按钮才能优先拿到自己的点击。
  // 只在本地权威端注册：好友端不推进引擎，跳过没有意义（等房主）。
  // onLongPress 空实现吞掉长按，避免「长按看结算」松手时被当成点击直接跳过。
  if (!scene.remoteMode) {
    hit.addHit(0, 46, theme.DESIGN_W, theme.DESIGN_H - 46, () => scene.nextHand(), {
      tag: 'settle:skip', onLongPress: () => {}
    });
  }
  // 模态压暗：只压顶栏以下，顶栏的手数/盲注仍可见（与 renderSettlement 同口径）
  g.save();
  g.fillStyle = 'rgba(4,10,8,0.62)';
  g.fillRect(0, 46, theme.DESIGN_W, theme.DESIGN_H - 46);
  g.restore();
  W.panel(g, L.x, L.y, L.w, L.h, { radius: 12, fill: C.panel, stroke: C.goldDim });

  // ── 标题行：第 N 手结算 + 底池/人数 ──
  W.text(g, `第 ${game.handNo != null ? game.handNo : '-'} 手结算`, L.x + HAND_SETTLE.padX, L.titleY, {
    size: theme.font.md, weight: '700', color: C.gold
  });
  W.text(g, `共 ${data.rows.length} 人 · 底池 ${data.pot}`, L.x + L.w - HAND_SETTLE.padX, L.titleY, {
    size: theme.font.xs, color: C.muted, align: 'right'
  });

  // ── 公共牌带：标签 + 5 个牌位（未发的牌位画空槽，布局不跳动）──
  // 赢家最佳五张：每位赢家的 best（摊牌才有）取并集 → 公共牌带里属于成手的那几张
  // 套金框；赢家自己底牌里属于 best 的也在下面套金框，一眼看出「哪 5 张赢了」。
  const rowBests = data.rows.map(r => (r.isWinner && Array.isArray(r.best) && r.best.length === 5)
    ? new Set(r.best) : null);
  const board = data.board || [];
  const boardHi = new Set();
  rowBests.forEach(set => {
    if (!set) return;
    board.forEach(c => { if (set.has(c)) boardHi.add(c); });
  });
  W.text(g, '公共牌', L.cols.name, L.boardLabelY, { size: 9, color: C.dim });
  // 教学角标：一句静态牌理解释「这手为什么赢」，与最佳五张金框呼应。
  // 只在本手结束后展示，不给对局中的实时行动建议（合规口径同起手牌热力表）。
  W.text(g, settlementTip(data), L.x + L.w - HAND_SETTLE.padX, L.boardLabelY, {
    size: 9, color: C.goldDim, align: 'right', maxWidth: 248
  });
  for (let i = 0; i < 5; i++) {
    const bx = L.cols.cards + i * (L.boardW + L.boardGap);
    if (board[i]) {
      W.card(g, bx, L.boardY, L.boardW, L.boardH, board[i],
        boardHi.has(board[i]) ? { highlight: true } : undefined);
    } else {
      W.roundRect(g, bx, L.boardY, L.boardW, L.boardH, 5,
        'rgba(255,255,255,0.035)', 'rgba(217,178,103,0.16)', 1);
    }
  }

  // ── 列表头 ──
  const col = L.cols;
  W.text(g, '玩家', col.name, L.colHeaderY, { size: 9, color: C.dim });
  W.text(g, '底牌', col.cards, L.colHeaderY, { size: 9, color: C.dim });
  W.text(g, '牌型/结果', col.hand, L.colHeaderY, { size: 9, color: C.dim });
  W.text(g, '投入', col.commit, L.colHeaderY, { size: 9, color: C.dim, align: 'right' });
  W.text(g, '赢得', col.won, L.colHeaderY, { size: 9, color: C.dim, align: 'right' });
  W.text(g, '盈亏', col.net, L.colHeaderY, { size: 9, color: C.dim, align: 'right' });
  W.divider(g, L.x + 14, L.dividerY, L.w - 28, 'rgba(42,86,70,0.55)');

  // ── 玩家行（赢家在前）：每行附两张底牌 ──
  data.rows.forEach((r, i) => {
    const ry = L.rowsY + i * L.rowH;
    const cy = ry + L.rowH / 2;
    if (r.isWinner || r.isMe) {
      W.roundRect(g, L.x + 10, ry + 1, L.w - 20, L.rowH - 2, 6,
        r.isWinner ? 'rgba(65,200,137,0.13)' : 'rgba(232,188,106,0.09)', null);
    }
    if (r.isWinner) {
      W.roundRect(g, L.x + 12, ry + 4, 3, L.rowH - 8, 2, C.green, null);
    }
    const name = r.name + (r.isMe ? '（我）' : '');
    const nameW = r.isMe || r.isWinner ? '700' : '400';
    // 昵称超宽用省略号截断（不再让 fillText maxWidth 把字横向压扁）
    W.text(g, fitText(g, name, 76, theme.font.sm, nameW), col.name, cy, {
      size: theme.font.sm,
      weight: nameW,
      color: r.isMe ? C.gold : (r.folded && !r.isWinner ? C.muted : C.text),
      maxWidth: 76
    });
    // 底牌：可见者画明牌；未公开（好友房弃牌 / muck）画半透明牌背。
    // 赢家的 best 里包含的底牌（20×26 小牌上）套金框，与公共牌带高亮同一套「最佳五张」。
    const cardY = Math.round(ry + (L.rowH - L.cardH) / 2);
    const myBest = rowBests[i];
    for (let k = 0; k < 2; k++) {
      const cx = col.cards + k * (L.cardW + L.cardGap);
      const code = r.hole && r.hole[k] ? r.hole[k] : null;
      if (code) {
        W.card(g, cx, cardY, L.cardW, L.cardH, code,
          myBest && myBest.has(code) ? { highlight: true } : undefined);
      } else {
        g.save();
        g.globalAlpha = 0.5;
        W.card(g, cx, cardY, L.cardW, L.cardH, 'back');
        g.restore();
      }
    }
    // 赢家不是只靠绿色区分（色弱不友好）：牌型名后补「· 胜」，没有牌型名时仍写「获胜」
    const status = (r.isWinner && r.handName)
      ? (r.handName + ' · 胜')
      : (r.handName || (r.isWinner ? '获胜' : (r.folded ? '弃牌' : '—')));
    W.text(g, status, col.hand, cy, {
      size: theme.font.xs,
      color: r.isWinner ? C.green : C.muted,
      maxWidth: 92
    });
    W.text(g, String(r.committed), col.commit, cy, {
      size: theme.font.xs, color: r.committed > 0 ? C.muted : C.dim, align: 'right'
    });
    W.text(g, r.awarded > 0 ? String(r.awarded) : '—', col.won, cy, {
      size: theme.font.xs, color: r.awarded > 0 ? C.text : C.dim, align: 'right'
    });
    W.text(g, fmtHandNet(r.net), col.net, cy, {
      size: theme.font.sm, weight: '700', align: 'right',
      color: r.net > 0 ? C.green : (r.net < 0 ? C.red : C.muted)
    });
  });

  // ── 底部：自动开下一手倒计时 + 「下一手」按钮（好友端只等房主）──
  W.divider(g, L.x + 14, L.footerY, L.w - 28, 'rgba(42,86,70,0.55)');
  if (scene.remoteMode) {
    // 好友端不是权威端：本地推进引擎只会把镜像打乱，这里只提示等待房主；
    // 房主广播了 nextHandAt（停留倒计时）时显示还剩几秒，避免像卡住。
    const rleft = scene.nextHandAt
      ? Math.max(0, Math.ceil((scene.nextHandAt - Date.now()) / 1000)) : 0;
    W.text(g, rleft > 0 ? `房主约 ${rleft} 秒后开下一手…` : '等待房主开下一手…', L.x + L.w / 2, L.hintY, {
      size: theme.font.sm, color: C.muted, align: 'center'
    });
  } else {
    const left = scene.nextHandAt
      ? Math.max(0, Math.ceil((scene.nextHandAt - Date.now()) / 1000)) : 0;
    W.text(g, left > 0 ? `${left} 秒后自动开始下一手 · 点击跳过` : '即将自动开始下一手 · 点击跳过', L.hintX, L.hintY, {
      size: theme.font.xs, color: C.dim
    });
    W.button(g, hit, {
      x: L.btn.x, y: L.btn.y, w: L.btn.w, h: L.btn.h, label: '下一手', variant: 'primary',
      fontSize: theme.font.sm, onClick: () => scene.nextHand()
    });
  }
}

/**
 * 局级结算面板：名次 + 本桌手数 / 累计买入 / 结余 / 盈亏 + 自己的 VPIP·风格。
 * 旧版在 table 页底部弹「本桌战绩」，这里收成一张居中卡，避免和小游戏顶部
 * 状态条抢空间。
 *
 * 触发条件只看 `phase === 'result'`（不看 game.result 是否为空）：
 *   - AI 桌输光 → `_startHand` 里 `_onMatchEnd` 早退，此时 game.result 仍是上一手的
 *   - SNG 夺冠/被淘汰 → `_sngCheckFinalize` 直接在结算态里置 phase
 * 两种情况下 game.result 都非空，早先 `&& !game.result` 的写法会让结算卡永远不显示。
 */
function renderSettlement(g, hit, scene) {
  const s = scene.summary || (scene._buildSummary ? (scene.summary = scene._buildSummary()) : null);
  const w = 300;
  // 高度 190 + 纵向重排：数值行距 18，VPIP 行在 y+122、高光行在 y+140，
  // 两者各占一行（同一行会顶到按钮），按钮统一贴底（y+h-32）。
  const h = 190;
  const x = CX - w / 2;
  const y = 112;
  // 结算卡是模态结论，先把桌面压暗，避免和背后的座位/底池信息混在一起
  g.save();
  g.fillStyle = 'rgba(4,10,8,0.6)';
  g.fillRect(0, 46, theme.DESIGN_W, theme.DESIGN_H - 46);
  g.restore();
  W.panel(g, x, y, w, h);
  const title = scene.sngMode ? 'SNG 结束 · 第 ' + (scene.sngPlacement || (s && s.placement) || 1) + ' 名' : '本桌结算';
  W.text(g, title, CX, y + 24, { size: theme.font.xl, weight: '700', color: C.gold, align: 'center' });
  if (s) {
    const rows = [
      ['手数', s.hands + ' 手'],
      ['累计买入', s.spent + ''],
      ['结余筹码', s.stack + ''],
      ['盈亏', (s.net >= 0 ? '+' : '') + s.net]
    ];
    rows.forEach((r, i) => {
      const ry = y + 46 + i * 18;
      W.text(g, r[0], x + 26, ry, { size: theme.font.sm, color: C.muted });
      W.text(g, r[1], x + w - 26, ry, {
        size: theme.font.sm, align: 'right',
        color: r[1].charAt(0) === '+' ? C.green : (r[1].charAt(0) === '-' ? C.red : C.text)
      });
    });
    W.text(g, `VPIP ${s.vpip} · AGG ${s.agg} · ${s.style}`, CX, y + 122, {
      size: theme.font.xs, color: C.muted, align: 'center'
    });
  }
  if (scene.highlight) {
    W.text(g, '★ 高光：' + scene.highlight.text, CX, y + 140, {
      size: theme.font.xs, color: C.gold, align: 'center'
    });
  }
  // 按钮布局：好友端 remoteMode 下不显示「再来一局」（点击会脱离镜像、无意义），
  // 只放「分享战绩」+「返回首页」两个居中按钮；非 remoteMode 保留三按钮。
  const btnY = y + h - 32;
  if (scene.remoteMode) {
    W.button(g, hit, {
      x: CX - 100, y: btnY, w: 96, h: 26, label: '分享战绩', fontSize: theme.font.xs,
      variant: 'gold', onClick: () => scene.shareResult && scene.shareResult()
    });
    W.button(g, hit, {
      x: CX + 4, y: btnY, w: 96, h: 26, label: '返回首页', fontSize: theme.font.xs,
      onClick: () => scene.router.reLaunch(require('../scenes/home').HomeScene)
    });
  } else {
    W.button(g, hit, {
      x: CX - 130, y: btnY, w: 80, h: 26, label: '再来一局', fontSize: theme.font.xs,
      variant: 'primary', onClick: () => scene.restart()
    });
    W.button(g, hit, {
      x: CX - 40, y: btnY, w: 80, h: 26, label: '分享战绩', fontSize: theme.font.xs,
      variant: 'gold', onClick: () => scene.shareResult && scene.shareResult()
    });
    W.button(g, hit, {
      x: CX + 50, y: btnY, w: 80, h: 26, label: '返回首页', fontSize: theme.font.xs,
      onClick: () => scene.router.reLaunch(require('../scenes/home').HomeScene)
    });
  }
}

module.exports = {
  HAND_SETTLE,
  handSettlementLayout,
  fmtHandNet,
  renderHandSettlement,
  renderSettlement
};
