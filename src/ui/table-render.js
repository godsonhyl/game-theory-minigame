/**
 * 牌桌 Canvas 渲染与命中注册
 *
 * 设计坐标 926×428（与 theme 一致）。座位环采用等角分布：
 *   我固定底部中央，对手自左下起按 2π/total 环绕，2~9 人桌均不重叠。
 * 与逻辑状态解耦：只读 scene 的公开字段，通过 input.addHit 回传用户意图。
 */
const theme = require('../runtime/theme');
const W = require('./widgets');
const P = require('../../logic/core/poker-core.js');

const C = theme.color;
const CX = 463;
const CY = 222;
const RX = 312;
const RY = 116;

/**
 * 座位与牌的尺寸（设计坐标）。牌一律不压在名字/筹码上：
 *   - 对手：牌悬浮在面板上方，底边被面板遮住 8px，形成「牌插在牌座里」的层次
 *   - 我：面板更宽更高，底牌放在面板右侧内部，尺寸最大
 * 改这些数字要同步 tests/test-minigame-runtime.js 的座位盒断言。
 */
const SEAT = {
  oppW: 104, oppH: 46,
  meW: 176, meH: 58,
  oppCardW: 28, oppCardH: 38,
  meCardW: 34, meCardH: 48,
  cardTuck: 8 // 对手牌被面板遮住的高度
};

/** 公共牌区：5 张牌 + 空槽占位 */
const BOARD = { w: 52, h: 74, gap: 9, y: 152 };

/** 座位盒（含悬浮牌块），供布局断言与调试用 */
function seatBoxes(total) {
  const pos = seatPositions(total);
  return pos.map((p, i) => {
    const me = i === 0;
    const w = me ? SEAT.meW : SEAT.oppW;
    const h = me ? SEAT.meH : SEAT.oppH;
    const rise = me ? 0 : SEAT.oppCardH - SEAT.cardTuck;
    return { x: p.x - w / 2, y: p.y - h / 2 - rise, w, h: h + rise, cx: p.x, cy: p.y };
  });
}

/** 计算 total 人桌的座位锚点（座位 0 = 我，固定底部中央） */
function seatPositions(total) {
  const n = Math.max(2, Math.min(9, total | 0));
  const out = [{ x: CX, y: 340 }];
  for (let i = 0; i < n - 1; i++) {
    const a = Math.PI / 2 + (i + 1) * (Math.PI * 2 / n);
    out.push({ x: CX + RX * Math.cos(a), y: CY + RY * Math.sin(a) });
  }
  return out;
}

function renderTable(g, input, scene) {
  const r = scene.router;
  const mgr = r._manager;
  W.beginFrame(mgr.input);
  const hit = mgr.input;
  // 四色牌开关（settings.fourColor）在场景入场时读取，切换后当帧即生效
  W.setFourColor(scene.fourColor !== false);

  // ── 牌桌底 ──
  g.save();
  g.fillStyle = C.bg;
  g.fillRect(0, 0, theme.DESIGN_W, theme.DESIGN_H);
  const grad = g.createRadialGradient(CX, CY - 20, 20, CX, CY, 380);
  grad.addColorStop(0, C.feltInner);
  grad.addColorStop(0.7, C.felt);
  grad.addColorStop(1, C.feltEdge);
  g.fillStyle = grad;
  g.beginPath();
  g.ellipse(CX, CY, 372, 168, 0, 0, Math.PI * 2);
  g.fill();
  g.strokeStyle = C.goldDim;
  g.lineWidth = 3;
  g.stroke();
  g.restore();

  const title = scene.mode === 'friend'
    ? '好友房 · ' + (scene.room || '')
    : (scene.mode === 'sng' ? 'SNG 淘汰赛' : 'AI 对战 · ' + levelName(scene.level));
  W.topBar(g, hit, title, {
    // 手数/街面/盲注/剩余时长收进副标题，把桌面中央让给公共牌与底池
    sub: tableSubtitle(scene),
    right: '设置',
    onRight: () => scene.openSettings(),
    extras: [{ label: '聊', onClick: () => scene.openChat() }]
  });

  if (scene.phase === 'waiting') {
    renderWaiting(g, hit, scene);
  } else {
    renderGame(g, hit, scene);
  }
  renderLog(g, scene);
  // 教学层：教练卡（仅练习模式）→ 读数卡 → 教练详情（后画的在上层，命中优先级同序）
  if (scene.phase !== 'waiting') renderCoach(g, hit, scene);
  if (scene.oppCard) renderOppCard(g, hit, scene);
  if (scene.coachOpen) renderCoachModal(g, hit, scene);
}

function levelName(level) {
  return { rookie: '新手', advanced: '进阶', expert: '高手' }[level] || '进阶';
}

function renderGame(g, hit, scene) {
  const game = scene.game;
  if (!game) return;
  const positions = seatPositions(scene.seatCount);
  // 座位可视边界（含悬浮牌），气泡/飘字按它对齐，不再写死 -50/-58 这类魔数
  const seatEdge = (idx, side) => {
    const p = positions[idx] || positions[0];
    const me = idx === 0;
    const h = me ? SEAT.meH : SEAT.oppH;
    const rise = me ? 0 : SEAT.oppCardH - SEAT.cardTuck;
    return side === 'top' ? p.y - h / 2 - rise : p.y + h / 2;
  };
  const seatTop = (idx) => seatEdge(idx, 'top');
  const seatBottom = (idx) => seatEdge(idx, 'bottom');

  // ── 中央公共牌：先画 5 个空槽，再落牌（空槽让发牌前后布局不跳动）──
  const showBoard = game.board || [];
  const totalW = 5 * BOARD.w + 4 * BOARD.gap;
  const startX = CX - totalW / 2;
  for (let i = 0; i < 5; i++) {
    const bx = startX + i * (BOARD.w + BOARD.gap);
    const dealt = showBoard[i] !== undefined && scene.dealAnim > i * 0.15;
    if (dealt) W.card(g, bx, BOARD.y, BOARD.w, BOARD.h, P.cardToCode(showBoard[i]));
    else W.roundRect(g, bx, BOARD.y, BOARD.w, BOARD.h, 6, 'rgba(255,255,255,0.035)', 'rgba(217,178,103,0.16)', 1);
  }

  // ── 底池与边池（本手结束后不再显示，由结算横幅接手）──
  const pot = game.potTotal ? game.potTotal() : 0;
  if (!game.result) {
    chipAt(g, CX, 232, '底池 ' + pot, { size: theme.font.md, h: 26 });
    // 边池分层：只在真有人全下时才显示，否则「盲注不同」也会冒出一层边池，纯噪音。
    // 引擎的 game.pots 只在摊牌时生成，这里按各人已投入的筹码实时推层。
    const anyAllIn = (game.players || []).some(p => p.allIn);
    const layers = anyAllIn ? livePotLayers(game) : [];
    if (layers.length > 1) {
      const labels = layers.map((amt, i) => (i === 0 ? '主池 ' : '边池' + i + ' ') + amt);
      layoutChips(g, 264, labels, { size: theme.font.xs, h: 18 });
    }
  }

  // ── 座位：对手牌悬浮在面板上方，我的牌在面板内右侧 ──
  const betChips = [];
  const tags = actionTagEntries(game);
  game.players.forEach((p, i) => {
    const pos = positions[i] || positions[0];
    const isMe = i === 0;
    const w = isMe ? SEAT.meW : SEAT.oppW;
    const h = isMe ? SEAT.meH : SEAT.oppH;
    const x = pos.x - w / 2;
    const y = pos.y - h / 2;
    const rise = isMe ? 0 : SEAT.oppCardH - SEAT.cardTuck;
    const active = game.actionSeat === p.seat && !game.result;
    const winner = game.result && game.result.winners && game.result.winners.indexOf(p.seat) >= 0;

    // 赢家外框：只有摊牌赢家套绿框；当前行动者靠面板自己的金色描边 + 头像金环
    if (winner) {
      W.roundRect(g, x - 4, y - rise - 4, w + 8, h + rise + 8, theme.radius.md, null, C.green, 2);
    }

    // 底牌（我必明，其他摊牌亮，否则牌背）
    const hole = p.hole || [];
    let visibleHole = null;
    if (isMe && hole.length) visibleHole = hole;
    else if (game.result && game.showdownReveal && game.showdownReveal[p.seat]) visibleHole = hole;
    // 对手的牌先画：面板随后盖住牌底 8px，形成「牌插在牌座里」的层次
    if (!isMe && hole.length) {
      const cx0 = pos.x - SEAT.oppCardW - 1;
      for (let k = 0; k < 2; k++) {
        const code = visibleHole && visibleHole[k] !== undefined ? P.cardToCode(visibleHole[k]) : 'back';
        W.card(g, cx0 + k * (SEAT.oppCardW + 3), y - rise, SEAT.oppCardW, SEAT.oppCardH,
          code, { tuck: true });
      }
    }

    W.panel(g, x, y, w, h, {
      radius: 8,
      fill: p.folded ? 'rgba(16,34,29,0.62)' : (active ? C.panelLight : C.panel),
      stroke: winner ? C.green : (active ? C.gold : C.panelBorder),
      lineWidth: active || winner ? 2 : 1
    });

    // 我的牌在面板内部右侧，必须画在面板之后
    if (isMe) {
      const cx0 = x + w - 2 * SEAT.meCardW - 4 - 8;
      for (let k = 0; k < 2; k++) {
        const code = visibleHole && visibleHole[k] !== undefined ? P.cardToCode(visibleHole[k]) : 'back';
        W.card(g, cx0 + k * (SEAT.meCardW + 4), y + 5, SEAT.meCardW, SEAT.meCardH, code);
      }
    }

    const ax = isMe ? 24 : 16;
    const ar = isMe ? 15 : 11;
    W.avatar(g, p.name, x + ax, y + (isMe ? 22 : 16), ar, { active });
    const tx = x + (isMe ? 46 : 32);
    const textW = w - (tx - x) - (isMe ? SEAT.meCardW * 2 + 14 : 8);
    W.text(g, p.name, tx, y + (isMe ? 17 : 14), {
      size: isMe ? theme.font.sm : theme.font.xs, weight: '600',
      color: p.folded ? C.dim : C.text, maxWidth: textW
    });
    W.text(g, String(p.stack), tx, y + (isMe ? 38 : 31), {
      size: isMe ? theme.font.md : theme.font.sm, weight: '700',
      color: p.folded ? C.dim : C.gold, maxWidth: textW
    });

    // 庄位/盲注标记：对手用右上角圆形按钮，我接在名字后面（面板右侧被牌占了）
    let tag = '';
    if (game.dealerSeat === p.seat) tag = 'D';
    else if (game.sbSeat === p.seat) tag = 'SB';
    else if (game.bbSeat === p.seat) tag = 'BB';
    if (tag && isMe) {
      W.pill(g, tag, tx + Math.min(textW, nameWidth(g, p.name, theme.font.sm, textW)) + 6,
        y + 10, { size: 9, h: 15, color: C.gold });
    } else if (tag) {
      // 对手的标记圆钮放右下角：右上角被悬浮的底牌占着
      g.save();
      g.beginPath();
      g.arc(x + w - 12, y + h - 12, 9, 0, Math.PI * 2);
      g.fillStyle = C.gold;
      g.fill();
      g.restore();
      W.text(g, tag, x + w - 12, y + h - 12, {
        size: tag.length > 1 ? 8 : 10, weight: '700', color: '#1b1408', align: 'center'
      });
    }

    // 下注胶囊：收集起来等所有座位画完再统一画，避免被隔壁座位的底牌压住。
    // 位置不能简单放在面板正下方——斜向座位环里，正下方正好是内侧邻座悬浮底牌的地盘；
    // 改成沿「座位→桌心」方向前推，让注码落在自己的牌和底池之间（牌桌语义也更对）。
    if (p.bet > 0) {
      if (isMe) {
        // 我的面板下方是行动栏，注码贴面板右侧竖排，避开左侧倒计时
        betChips.push({ cx: x + w + 8 + 17, y: y + h / 2 - 9, amount: p.bet });
      } else {
        const dx = CX - pos.x, dy = CY - pos.y;
        const dl = Math.hypot(dx, dy) || 1;
        let bx = pos.x + (dx / dl) * (w / 2 + 18);
        let by = pos.y + (dy / dl) * (h / 2 + 14);
        // 公共牌/底池区域留白：上方座位贴到公共牌上沿，下方座位让到底池之下
        if (bx > CX - 150 && bx < CX + 150) {
          if (pos.y < CY && by + 18 > BOARD.y - 4) by = BOARD.y - 6 - 18;
          else if (pos.y >= CY && by < BOARD.y + BOARD.h + 26) by = BOARD.y + BOARD.h + 30;
        }
        betChips.push({ cx: bx, y: by, amount: p.bet });
      }
    }
    // ── 动作标签：本手最后动作（下注/加注/跟注/过牌/全下/弃牌）挂在面板外侧 ──
    // 行动中的座位靠金框 + 倒计时，不再重复挂标签
    const sceneTag = scene.lastAction && scene.lastAction[p.seat];
    const label = (tags[p.seat] && tags[p.seat].label) ||
      (sceneTag && sceneTag !== '行动中' ? sceneTag : '') ||
      (p.folded ? '弃牌' : '');
    if (label && !active) {
      const lw = Math.max(30, nameWidth(g, label, theme.font.xs, 84) + 14);
      // 挂在「远离桌心」那一侧：左半区往右、右半区往左，都不会顶到屏幕边也不会压到自己的底牌
      const lx = isMe ? x - 8 - lw
        : (pos.x > CX + 40 ? x - 8 - lw : x + w + 4);
      const ly = pos.y - 16;
      const tone = actionColor(label);
      // 刚发生的动作闪一下：外扩光环 + 前 0.3 相位反色填充，1.4s 内收干净
      const k = flashPhase(tags[p.seat] && tags[p.seat].at);
      if (k !== null) {
        const grow = k * 5;
        g.save();
        g.globalAlpha = (1 - k) * 0.9;
        W.roundRect(g, lx - 2 - grow, ly - 2 - grow, lw + 4 + grow * 2, 17 + 4 + grow * 2,
          9 + grow, null, tone, k < 0.35 ? 2 : 1);
        g.restore();
      }
      // 强动作（下注/加注/全下/跟注）才反色打眼；过牌/弃牌只走光环，免得一直在闪
      const hot = k !== null && k < 0.35 && ACTION_TONE[label] !== 'muted' && ACTION_TONE[label] !== 'dim';
      W.roundRect(g, lx, ly, lw, 17, 8, hot ? tone : 'rgba(10,24,19,0.94)', tone, 1);
      W.text(g, label, lx + lw / 2, ly + 9, {
        size: theme.font.xs, weight: '600', color: hot ? '#101d18' : tone, align: 'center'
      });
    }
    // 倒计时：贴在面板右侧外面，不压牌也不压名字
    if (active && scene.tickLeft > 0 && !isMe) {
      const tw = 28;
      const txx = Math.min(theme.DESIGN_W - 8 - tw, x + w + 4);
      W.pill(g, scene.tickLeft + 's', txx, pos.y - 9, {
        size: 10, h: 18, w: tw,
        color: scene.tickLeft <= 5 ? C.red : C.gold,
        bg: 'rgba(10,24,19,0.94)',
        border: scene.tickLeft <= 5 ? C.red : C.goldDim
      });
    }
    // 长按对手面板 → 本桌读数卡
    if (!isMe) {
      hit.addHit(x, y, w, h, null, {
        tag: 'opp:' + (p.name || ''),
        onLongPress: () => scene.showOpponentCard(p.seat)
      });
    }
  });

  // 下注胶囊：统一在所有座位之上绘制（9 人桌斜向座位挨得近，先画会被邻座底牌盖掉）
  betChips.forEach(c => chipAt(g, c.cx, c.y, String(c.amount), {
    size: theme.font.xs, h: 18,
    bg: 'rgba(9,22,17,0.94)', color: C.gold, border: C.goldDim
  }));

  // ── 快捷聊天气泡（本地气泡，4 秒消失）──
  (scene.bubbles || []).forEach(b => {
    const idx = game.players.findIndex(p => p.seat === b.seat);
    if (idx < 0) return;
    const pos = positions[idx] || positions[0];
    const text = String(b.text || '');
    const bw = Math.min(180, 18 + text.length * 12);
    const bh = 24;
    const bx = Math.max(6, Math.min(theme.DESIGN_W - bw - 6, pos.x - bw / 2));
    const by = seatTop(idx) - bh - 4;
    W.roundRect(g, bx, by, bw, bh, 10, 'rgba(232,188,106,0.92)', null);
    W.text(g, text, bx + bw / 2, by + 12, {
      size: theme.font.xs, weight: '600', color: '#101d18', align: 'center', maxWidth: bw - 10
    });
  });

  // ── 结算飘字（+筹码 / 牌型名） ──
  (scene.flashes || []).forEach(f => {
    const idx = game.players.findIndex(p => p.seat === f.seat);
    if (idx < 0) return;
    const pos = positions[idx] || positions[0];
    const lines = [f.text].concat(f.name ? [f.name] : []);
    const bw = 90;
    const bh = lines.length > 1 ? 40 : 24;
    const bx = Math.max(6, Math.min(theme.DESIGN_W - bw - 6, pos.x - bw / 2));
    const by = seatBottom(idx) + 6;
    W.roundRect(g, bx, by, bw, bh, 10, 'rgba(6,16,13,0.88)', C.goldDim, 1);
    lines.forEach((t, k) => {
      W.text(g, t, bx + bw / 2, by + (k === 0 ? 12 : 29), {
        size: k === 0 ? theme.font.sm : theme.font.xs,
        weight: k === 0 ? '700' : '400',
        color: k === 0 ? C.gold : C.muted, align: 'center', maxWidth: bw - 8
      });
    });
  });

  // ── 结算横幅（仅「一手打完、还要继续」时；整局结束改由下面的结算卡接手） ──
  // 位置放在底池区（此时底池已结算为空），不再压住我的面板与行动栏。
  if (game.result && scene.phase !== 'result') {
    const winners = game.result.winners || [];
    const myWin = winners.indexOf(0) >= 0;
    const myAward = (game.result.awards || []).filter(a => a.seat === 0).reduce((s, a) => s + a.amount, 0);
    const bw = 372, bh = 62, bx = CX - bw / 2, by = 230;
    W.roundRect(g, bx, by, bw, bh, 12, 'rgba(9,22,18,0.95)', myWin ? C.green : C.goldDim, myWin ? 2 : 1);
    W.text(g, myWin ? `你赢下底池 +${myAward}` : '本手结束', bx + 16, by + 22, {
      size: theme.font.lg, weight: '700', color: myWin ? C.green : C.text
    });
    W.text(g, winners.map(s => (game.seatOf(s) || {}).name || ('座位' + s)).join('、') + ' 获胜',
      bx + 16, by + 44, { size: theme.font.xs, color: C.muted, maxWidth: bw - 128 });
    if (scene.remoteMode) {
      // 好友端不是权威端：本地推进引擎只会把镜像打乱，这里只提示等待房主
      W.text(g, '等待房主开下一手…', bx + bw - 16, by + 31, {
        size: theme.font.xs, color: C.dim, align: 'right'
      });
    } else {
      W.button(g, hit, {
        x: bx + bw - 104, y: by + 16, w: 88, h: 30, label: '下一手', variant: 'primary',
        fontSize: theme.font.sm, onClick: () => scene.nextHand()
      });
    }
  }

  // ── 行动栏 ──
  // 好友端也要能操作：动作经 roomSync.pushAction 上行，由房主权威端应用
  if (!game.result && game.actionSeat === 0) {
    renderActionBar(g, hit, scene);
  }
  // 站起观战中的提示（不占行动栏位置：站起时本人已弃牌，行动栏本来就不显示）
  if (scene.sittingOut && !game.result && scene.phase === 'playing') {
    W.text(g, '观战中 · 右上角设置可坐下', CX, 300, {
      size: theme.font.xs, color: C.goldDim, align: 'center'
    });
  }
  if (scene.raiseOpen) {
    renderRaisePanel(g, hit, scene);
  }
  if (scene.phase === 'result') {
    renderSettlement(g, hit, scene);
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
  const h = 190;
  const x = CX - w / 2;
  const y = 112;
  // 结算卡是模态结论，先把桌面压暗，避免和背后的座位/底池信息混在一起
  g.save();
  g.fillStyle = 'rgba(4,10,8,0.6)';
  g.fillRect(0, 46, theme.DESIGN_W, theme.DESIGN_H - 46);
  g.restore();
  W.panel(g, x, y, w, h);
  const title = scene.mode === 'sng' ? 'SNG 结束 · 第 ' + (scene.sngPlacement || 1) + ' 名' : '本桌结算';
  W.text(g, title, CX, y + 26, { size: theme.font.xl, weight: '700', color: C.gold, align: 'center' });
  if (s) {
    const rows = [
      ['手数', s.hands + ' 手'],
      ['累计买入', s.spent + ''],
      ['结余筹码', s.stack + ''],
      ['盈亏', (s.net >= 0 ? '+' : '') + s.net]
    ];
    rows.forEach((r, i) => {
      const ry = y + 50 + i * 20;
      W.text(g, r[0], x + 26, ry, { size: theme.font.sm, color: C.muted });
      W.text(g, r[1], x + w - 26, ry, {
        size: theme.font.sm, align: 'right',
        color: r[1].charAt(0) === '+' ? C.green : (r[1].charAt(0) === '-' ? C.red : C.text)
      });
    });
    // 高光与 VPIP/风格上下分两行：同一行会顶到按钮
    if (scene.highlight) {
      W.text(g, '★ 高光：' + scene.highlight.text, CX, y + 132, {
        size: theme.font.xs, color: C.gold, align: 'center'
      });
    }
    W.text(g, `VPIP ${s.vpip} · AGG ${s.agg} · ${s.style}`, CX, y + 150, {
      size: theme.font.xs, color: C.muted, align: 'center'
    });
  }
  W.button(g, hit, {
    x: CX - 130, y: y + 162, w: 80, h: 24, label: '再来一局', fontSize: theme.font.xs,
    variant: 'primary', onClick: () => scene.restart()
  });
  W.button(g, hit, {
    x: CX - 40, y: y + 162, w: 80, h: 24, label: '分享战绩', fontSize: theme.font.xs,
    variant: 'gold', onClick: () => scene.shareResult && scene.shareResult()
  });
  W.button(g, hit, {
    x: CX + 50, y: y + 162, w: 80, h: 24, label: '返回首页', fontSize: theme.font.xs,
    onClick: () => scene.router.reLaunch(require('../scenes/home').HomeScene)
  });
}

function renderActionBar(g, hit, scene) {
  const game = scene.game;
  const legal = scene._legal ? scene._legal() : game.legalActions(0);
  if (!legal) return;
  const me = game.seatOf(0);
  if (!me) return;

  // 好友端上行后先锁住按钮，避免同一动作在等房主确认的 1.5s 里被重复提交
  if (scene.remoteMode && scene.pendingAct) {
    W.text(g, '已提交，等待房主确认…', CX, 298, {
      size: theme.font.sm, color: C.muted, align: 'center'
    });
    return;
  }

  // 池比提示（旧版 C4：与跟注按钮同源 toCall，纯算术展示）
  const pot = game.potTotal ? game.potTotal() : 0;
  const barY = 378;
  const barH = 40;
  const gap = 10;
  const w = 108;
  const x0 = CX - (4 * w + 3 * gap) / 2;
  if (legal.toCall > 0) {
    const ratio = Math.round(legal.toCall / Math.max(1, pot + legal.toCall) * 100);
    W.text(g, `需跟注 ${legal.toCall} · 池比 ${ratio}%`, CX, 298, {
      size: theme.font.xs, color: ratio >= 34 ? C.orange : C.muted, align: 'center'
    });
  } else {
    W.text(g, '无需跟注 · 可过牌或下注', CX, 298, {
      size: theme.font.xs, color: C.muted, align: 'center'
    });
  }
  // 我的倒计时：贴在我面板左侧外面（对手的倒计时在各自面板右侧）
  if (scene.tickLeft > 0) {
    const me0 = seatPositions(scene.seatCount)[0];
    W.pill(g, scene.tickLeft + 's', me0.x - SEAT.meW / 2 - 38, me0.y - 9, {
      size: 10, h: 18, w: 30,
      color: scene.tickLeft <= 5 ? C.red : C.gold,
      bg: 'rgba(10,24,19,0.94)',
      border: scene.tickLeft <= 5 ? C.red : C.goldDim
    });
  }

  // 动作语义随街面变：有人下注叫「加注」，无人下注叫「下注」
  const verb = game.currentBet > 0 ? '加注' : '下注';

  W.button(g, hit, {
    x: x0, y: barY, w, h: barH, label: '弃牌', variant: 'danger', onClick: () => scene.act('fold')
  });
  W.button(g, hit, {
    x: x0 + (w + gap), y: barY, w, h: barH,
    label: legal.canCheck ? '过牌' : `跟注 ${legal.toCall}`,
    variant: 'green', onClick: () => scene.act(legal.canCheck ? 'check' : 'call')
  });
  W.button(g, hit, {
    x: x0 + 2 * (w + gap), y: barY, w, h: barH,
    label: legal.canRaise ? verb : '不可加注', variant: 'primary',
    disabled: !legal.canRaise, onClick: () => scene.openRaise()
  });
  W.button(g, hit, {
    x: x0 + 3 * (w + gap), y: barY, w, h: barH,
    label: '全下 ' + (me.bet + me.stack), variant: 'gold',
    disabled: !legal.canAllIn, onClick: () => scene.act('allin')
  });
}

function renderRaisePanel(g, hit, scene) {
  const legal = scene._legal ? scene._legal() : scene.game.legalActions(0);
  if (!legal) return;
  // 只压暗桌面区域（不压行动栏）：加注时弃牌/跟注仍可点，牌也还看得见
  g.save();
  g.fillStyle = 'rgba(4,10,8,0.5)';
  g.fillRect(0, 46, theme.DESIGN_W, 330);
  g.restore();
  const x = 296, y = 246, w = 334, h = 126;
  W.panel(g, x, y, w, h, { fill: '#0c1d18', stroke: C.gold, lineWidth: 2 });
  // 面板挡住了我自己的面板，所以把我的底牌搬进面板头部——加注时也得看得见自己的牌
  const meHole = (scene.game.players && scene.game.players[0] && scene.game.players[0].hole) || [];
  if (meHole.length >= 2) {
    W.card(g, x + 14, y + 9, 26, 36, P.cardToCode(meHole[0]));
    W.card(g, x + 42, y + 9, 26, 36, P.cardToCode(meHole[1]));
  }
  W.text(g, '加注至', x + 80, y + 30, { size: theme.font.md, color: C.muted });
  W.text(g, String(scene.raiseTo), x + 140, y + 28, {
    size: theme.font.xl, weight: '700', color: C.gold
  });
  W.text(g, `最小 ${legal.minRaiseTo} · 最大 ${legal.maxRaiseTo}`, x + w - 16, y + 30, {
    size: theme.font.xs, color: C.dim, align: 'right'
  });

  const presets = [
    { label: '最小', v: legal.minRaiseTo },
    { label: '半池', v: Math.min(legal.maxRaiseTo, Math.max(legal.minRaiseTo, scene.game.potTotal() / 2 + scene.game.currentBet)) },
    { label: '底池', v: Math.min(legal.maxRaiseTo, Math.max(legal.minRaiseTo, scene.game.potTotal() + scene.game.currentBet)) },
    { label: '全下', v: legal.maxRaiseTo }
  ];
  presets.forEach((p, i) => {
    W.button(g, hit, {
      x: x + 14 + i * 78, y: y + 52, w: 70, h: 26, label: p.label,
      fontSize: theme.font.xs, variant: 'gold', onClick: () => scene.setRaiseTo(p.v)
    });
  });
  W.button(g, hit, {
    x: x + 14, y: y + 90, w: 60, h: 28, label: '− 20', fontSize: theme.font.sm,
    onClick: () => scene.setRaiseTo(scene.raiseTo - 20)
  });
  W.button(g, hit, {
    x: x + 82, y: y + 90, w: 60, h: 28, label: '+ 20', fontSize: theme.font.sm,
    onClick: () => scene.setRaiseTo(scene.raiseTo + 20)
  });
  W.button(g, hit, {
    x: x + 152, y: y + 90, w: 78, h: 28, label: '取消', fontSize: theme.font.sm,
    onClick: () => { scene.raiseOpen = false; }
  });
  W.button(g, hit, {
    x: x + 238, y: y + 90, w: 82, h: 28, label: '确认加注', fontSize: theme.font.sm,
    variant: 'primary', onClick: () => scene.act('raise', scene.raiseTo)
  });
}

function renderWaiting(g, hit, scene) {
  const positions = seatPositions(scene.seatCount);
  const x = CX - 210, y = 72, w = 420, h = 286;
  W.panel(g, x, y, w, h, { fill: 'rgba(10,24,20,0.96)', stroke: C.goldDim });
  W.text(g, '等待室', CX, y + 26, { size: theme.font.xl, weight: '700', color: C.gold, align: 'center' });

  if (scene.mode === 'friend') {
    W.text(g, '房号：' + (scene.room || '未连接') + '  ·  ' + scene.seatCount + ' 人桌',
      CX, y + 52, { size: theme.font.sm, color: C.muted, align: 'center' });
    W.button(g, hit, {
      x: x + 20, y: y + 68, w: 120, h: 28, label: '复制房号', fontSize: theme.font.xs,
      onClick: () => { scene.router.setClipboard(scene.room); scene.router.toast('房号已复制'); }
    });
    W.button(g, hit, {
      x: x + 150, y: y + 68, w: 120, h: 28, label: '添加机器人', fontSize: theme.font.xs,
      onClick: () => scene.addBot()
    });
    W.button(g, hit, {
      x: x + 280, y: y + 68, w: 120, h: 28, label: '移除机器人', fontSize: theme.font.xs,
      onClick: () => scene.removeBot()
    });
  } else {
    W.text(g, scene.mode === 'sng' ? '固定 2000 筹码 · 3 分钟涨盲 · 最后存活夺冠'
      : `难度：${levelName(scene.level)} · 买入 1000 · 盲注 10/20`,
      CX, y + 54, { size: theme.font.sm, color: C.muted, align: 'center' });
  }

  const seats = scene.waitSeats || [];
  seats.forEach((s, i) => {
    const col = i % 2;
    const row = Math.floor(i / 2);
    const sx = x + 24 + col * 194;
    const sy = y + 112 + row * 28;
    W.panel(g, sx, sy, 178, 24, { radius: 6, fill: C.panelLight });
    W.text(g, `${s.name}${s.isMe ? '（我）' : ''}`, sx + 10, sy + 12, { size: theme.font.xs });
    W.text(g, s.ready ? '已准备' : (s.empty ? '空位' : '等待中'), sx + 168, sy + 12, {
      size: theme.font.xs, color: s.ready ? C.green : C.dim, align: 'right'
    });
  });

  if (scene.mode === 'friend') {
    W.button(g, hit, {
      x: x + 40, y: y + 240, w: 150, h: 34,
      label: scene.host ? '开始牌局' : (scene.ready ? '取消准备' : '准备'),
      variant: scene.host ? 'primary' : 'gold', onClick: () => scene.startFriendGame()
    });
    W.button(g, hit, {
      x: x + 230, y: y + 240, w: 150, h: 34, label: '离开房间', variant: 'danger',
      onClick: () => scene.leaveRoom()
    });
  } else {
    W.button(g, hit, {
      x: CX - 80, y: y + 240, w: 160, h: 34, label: '开始游戏', variant: 'primary',
      onClick: () => scene.startGame()
    });
  }
}

/** 按各人总投入切出底池层级（[主池, 边池1, ...]）。全下短码就会多出层。 */
function livePotLayers(game) {
  const invested = (game.players || []).map(p => (p.committed || 0) + (p.bet || 0));
  const levels = Array.from(new Set(invested.filter(a => a > 0))).sort((a, b) => a - b);
  const layers = [];
  let prev = 0;
  levels.forEach(level => {
    const count = invested.filter(a => a >= level).length;
    const amount = (level - prev) * count;
    if (amount > 0) layers.push(amount);
    prev = level;
  });
  return layers;
}

/** 顶部副标题：手数 / 街面 / 盲注 / 好友房剩余时长（原先挤在桌面中央） */
function tableSubtitle(scene) {
  if (scene.phase === 'waiting') {
    return scene.mode === 'friend' ? '房间 ' + (scene.room || '') + ' · 等待入座' : '等待开局';
  }
  const game = scene.game;
  if (!game) return '';
  const parts = [
    '第 ' + game.handNo + ' 手',
    P.STREET_CN[game.street] || '',
    '盲注 ' + game.sb + '/' + game.bb
  ];
  if (scene.roomEndAt) {
    parts.push('剩 ' + Math.max(0, Math.round((scene.roomEndAt - Date.now()) / 60000)) + '′');
  }
  return parts.filter(Boolean).join(' · ');
}

/**
 * 从引擎日志反推「本手每个座位最后一次动作」。
 * 引擎日志只有文本（`座位2 张三 加注 至 160`），没有结构化字段，所以按文案解析；
 * 好处是房主端和好友镜像端都能拿到（snapshot 带 log），不依赖各自维护的 UI 状态。
 * 只扫本手（`—— 第 N 手` 之后），避免上一手的动作残留成幽灵标签。
 * 返回 { 座位号: { label, at } }，at 是日志时间戳（用来做脉冲高亮）。
 */
function actionTagEntries(game) {
  const out = {};
  const log = (game && game.log) || [];
  let start = 0;
  const marker = '第 ' + (game && game.handNo) + ' 手';
  for (let i = log.length - 1; i >= 0; i--) {
    if (String(log[i].text).indexOf(marker) >= 0) { start = i; break; }
  }
  const re = /^座位(\d+)\s+\S+\s+(弃牌|过牌|跟注|全下|下注|加注)/;
  for (let i = start; i < log.length; i++) {
    const m = re.exec(String(log[i].text || ''));
    if (m) out[Number(m[1])] = { label: m[2], at: log[i].t || 0 };
  }
  return out;
}

/** 只要标签文案时用这个（{ 座位号: '加注' }） */
function actionTags(game) {
  const out = {};
  const entries = actionTagEntries(game);
  Object.keys(entries).forEach(seat => { out[seat] = entries[seat].label; });
  return out;
}

/**
 * 动作标签的「脉冲」相位：0 表示刚发生、1 表示刚好放完、null 表示不该闪。
 * 日志时间戳来自**动作发生那一端**的时钟，好友镜像端会有漂移：
 * 落后太多（正常历史）→ 不闪；超出未来容差（对端时钟快）→ 也不闪，
 * 否则会把一枚永远闪不停的 pill 印在屏幕上。
 */
const FLASH_MS = 1400;
const FLASH_FUTURE_TOL = 600;
function flashPhase(at, now) {
  if (!at) return null;
  const age = (now || Date.now()) - at;
  if (age < -FLASH_FUTURE_TOL || age > FLASH_MS) return null;
  return Math.max(0, Math.min(1, age / FLASH_MS));
}

const ACTION_TONE = {
  '弃牌': 'dim', '过牌': 'muted', '跟注': 'blue',
  '下注': 'gold', '加注': 'gold', '全下': 'orange'
};

function actionColor(label) {
  const C = theme.color;
  return { dim: C.dim, muted: C.muted, blue: C.blue, gold: C.gold, orange: C.orange }[ACTION_TONE[label]] || C.muted;
}

/** 下注胶囊：cx 为水平中心、y 为顶边的圆角牌 */
function chipAt(g, cx, y, str, o) {
  const opt = o || {};
  g.save();
  g.font = `600 ${opt.size || theme.font.xs}px ${theme.font.family}`;
  const w = Math.max(30, g.measureText(String(str)).width + 16);
  g.restore();
  W.chip(g, cx - w / 2, y, str, opt);
  return w;
}

/** 量一段文本在给定字号下的宽度（上限是 maxWidth，Canvas fillText 会压字） */
function nameWidth(g, str, size, maxWidth) {
  g.save();
  g.font = `600 ${size}px ${theme.font.family}`;
  const w = g.measureText(String(str || '')).width;
  g.restore();
  return Math.min(maxWidth, w);
}

/** 居中等宽排列一组胶囊（侧池/分层提示用），宽度按同一字体预量 */
function layoutChips(g, y, labels, opts) {  const o = opts || {};
  g.save();
  g.font = `600 ${o.size || theme.font.xs}px ${theme.font.family}`;
  const widths = labels.map(t => Math.max(30, g.measureText(String(t)).width + 16));
  const gap = 8;
  const total = widths.reduce((s, w) => s + w, 0) + gap * Math.max(0, labels.length - 1);
  let x = CX - total / 2;
  labels.forEach((t, i) => {
    W.chip(g, x, y, String(t), o);
    x += widths[i] + gap;
  });
  g.restore();
}

/**
 * 牌局动态：底部左侧一条窄条（两行）。
 * 旧版是一块 190×112 的不透明面板，压在牌桌椭圆和左下座位上，既挡牌又看不清。
 */
function renderLog(g, scene) {
  const log = (scene.game && scene.game.log) || [];
  if (!log.length) return;
  const lines = log.slice(-2);
  const x = 12, y = 372, w = 200, h = 46;
  W.panel(g, x, y, w, h, { radius: 8, fill: 'rgba(8,18,15,0.72)', stroke: 'rgba(42,86,70,0.75)' });
  lines.forEach((e, i) => {
    W.text(g, (i === 0 ? '· ' : '· ') + String(e.text), x + 10, y + 15 + i * 19, {
      size: theme.font.xs, color: e.kind === 'win' ? C.green : (i === 0 ? C.text : C.muted),
      maxWidth: w - 20
    });
  });
}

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

/** 对手读数卡：VPIP / AGG / 风格 / 马脚 */
function renderOppCard(g, hit, scene) {
  const card = scene.oppCard;
  if (!card) return;
  const DW = theme.DESIGN_W, DH = theme.DESIGN_H;
  g.save();
  g.fillStyle = C.mask;
  g.fillRect(0, 0, DW, DH);
  g.restore();
  hit.addHit(0, 0, DW, DH, () => scene.closeOppCard(), { tag: 'opp:mask' });

  const w = 396, h = 260, x = (DW - w) / 2, y = (DH - h) / 2;
  W.panel(g, x, y, w, h, { radius: 12, fill: C.panel, stroke: C.panelBorder });
  const s = card.sum;

  W.avatar(g, card.name, x + 34, y + 34, 16, { active: true });
  W.text(g, card.name, x + 60, y + 26, { size: theme.font.md, weight: '700', color: C.text, maxWidth: 220 });
  W.text(g, '座位 ' + card.seat + ' · 筹码 ' + card.stack + ' · ' + s.hands + ' 手样本',
    x + 60, y + 44, { size: theme.font.xs, color: C.muted, maxWidth: 280 });

  W.divider(g, x + 18, y + 60, w - 36);

  const rows = [
    ['翻前入池 VPIP', s.vpipPct],
    ['翻后激进度 AGG', s.aggText],
    ['风格标签', s.styleLabel],
    ['摊牌次数', s.showdownText]
  ];
  rows.forEach((r, i) => {
    const ry = y + 80 + i * 22;
    W.text(g, r[0], x + 20, ry, { size: theme.font.xs, color: C.muted });
    W.text(g, r[1], x + w - 20, ry, {
      size: theme.font.sm, weight: '600', color: i === 2 ? C.gold : C.text, align: 'right'
    });
  });

  // 马脚结论（结论性文案用一张浅底卡片承载，和上面四行数值区分开）
  const tw = w - 36, th = 56;
  const tx = x + 18, ty = y + 158;
  W.roundRect(g, tx, ty, tw, th, 8, 'rgba(232,188,106,0.08)', C.goldDim, 1);
  W.text(g, '读人提示', tx + 10, ty + 13, { size: 9, color: C.goldDim, weight: '600' });
  W.wrapText(g, card.tell, tx + 10, ty + 30, tw - 20, 14, {
    size: theme.font.xs, color: C.text
  });

  W.text(g, '点空白处关闭', x + 18, y + h - 8, { size: 9, color: C.dim });
  W.button(g, hit, {
    x: x + w - 106, y: y + h - 36, w: 88, h: 26,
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
  renderTable, seatPositions, seatBoxes, levelName, livePotLayers,
  actionTags, actionTagEntries, flashPhase, FLASH_MS, SEAT, BOARD
};
