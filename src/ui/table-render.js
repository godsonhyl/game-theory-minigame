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
const CY = 216;
const RX = 310;
const RY = 124;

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
    ? '好友房 · ' + (scene.room || '') + (scene.roomEndAt
      ? ' · 剩 ' + Math.max(0, Math.round((scene.roomEndAt - Date.now()) / 60000)) + '′'
      : '')
    : (scene.mode === 'sng' ? 'SNG 淘汰赛' : 'AI 对战 · ' + levelName(scene.level));
  W.topBar(g, hit, title, {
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

  // ── 中央公共牌与底池 ──
  const showBoard = game.board || [];
  const cardW = 44, cardH = 62, gap = 6;
  const totalW = 5 * cardW + 4 * gap;
  const startX = CX - totalW / 2;
  const cardY = 158;
  for (let i = 0; i < 5; i++) {
    const code = showBoard[i] !== undefined ? P.cardToCode(showBoard[i]) : 'back';
    const visible = showBoard[i] !== undefined || (scene.dealAnim > i * 0.15);
    if (visible) {
      W.card(g, startX + i * (cardW + gap), cardY, cardW, cardH,
        showBoard[i] !== undefined ? code : 'back');
    }
  }
  const pot = game.potTotal ? game.potTotal() : 0;
  W.chip(g, CX - 46, 236, '底池 ' + pot, { size: theme.font.md, h: 24 });
  // 边池分层：引擎的 game.pots 只在摊牌时生成，这里按各人已投入的筹码实时推层，
  // 让全下短码造成的分池在牌局进行中就能看到（旧小程序版行为）。
  const layers = livePotLayers(game);
  if (layers.length > 1) {
    const labels = layers.map((amt, i) => (i === 0 ? '主池 ' : '边池' + i + ' ') + amt);
    layoutChips(g, 262, labels, { size: theme.font.xs, h: 18 });
  }
  W.text(g, `${P.STREET_CN[game.street] || ''}  ·  第 ${game.handNo} 手  ·  盲注 ${game.sb}/${game.bb}`,
    CX, 284, { size: theme.font.xs, color: C.muted, align: 'center' });

  // ── 座位 ──
  // 按 p.seat 取座位锚点（座位号可能不连续，引擎 players 数组下标不等于 seat）。
  game.players.forEach((p) => {
    const pos = positions[p.seat] || positions[0];
    const isMe = p.seat === 0;
    const w = isMe ? 148 : 96;
    const h = isMe ? 48 : 46;
    const x = pos.x - w / 2;
    const y = pos.y - h / 2;
    const active = game.actionSeat === p.seat && !game.result;
    const winner = game.result && game.result.winners && game.result.winners.indexOf(p.seat) >= 0;

    // 行动者高亮外框
    if (active || winner) {
      W.roundRect(g, x - 3, y - 3, w + 6, h + 6, theme.radius.md, null,
        winner ? C.green : C.gold, 2);
    }

    W.panel(g, x, y, w, h, {
      radius: 8,
      fill: p.folded ? 'rgba(16,34,29,0.65)' : (active ? C.panelLight : C.panel),
      stroke: winner ? C.green : (active ? C.gold : C.panelBorder)
    });

    W.avatar(g, p.name, x + 18, y + 18, 12, { active });
    W.text(g, p.name, x + 34, y + 15, {
      size: theme.font.xs, weight: '600',
      color: p.folded ? C.dim : C.text, maxWidth: w - 40
    });
    W.text(g, String(p.stack), x + 34, y + 32, {
      size: theme.font.sm, weight: '700', color: p.folded ? C.dim : C.gold
    });

    // 庄位 / 盲注标记
    let tag = '';
    if (game.dealerSeat === p.seat) tag = 'D';
    else if (game.sbSeat === p.seat) tag = 'SB';
    else if (game.bbSeat === p.seat) tag = 'BB';
    if (tag) W.pill(g, tag, x + w - 28, y + 4, { size: 9, h: 15, color: C.gold });

    // 底牌（我必明，其他摊牌亮，否则牌背）
    const hole = p.hole || [];
    let visibleHole = null;
    if (isMe && hole.length) visibleHole = hole;
    else if (game.result && game.showdownReveal && game.showdownReveal[p.seat]) visibleHole = hole;
    const cw = isMe ? 24 : 17, ch = isMe ? 34 : 24;
    const hx = isMe ? x + w - 2 * cw - 8 : x + w - 2 * cw - 5;
    const hy = y + (h - ch) / 2;
    if (isMe) {
      for (let k = 0; k < 2; k++) {
        const code = visibleHole && visibleHole[k] !== undefined ? P.cardToCode(visibleHole[k]) : 'back';
        W.card(g, hx + k * (cw + 3), hy, cw, ch, code, { shadow: false });
      }
    } else if (hole.length) {
      for (let k = 0; k < 2; k++) {
        const code = visibleHole && visibleHole[k] !== undefined ? P.cardToCode(visibleHole[k]) : 'back';
        W.card(g, hx + k * (cw + 2), hy, cw, ch, code, { shadow: false });
      }
    }

    // 下注胶囊
    if (p.bet > 0) {
      W.chip(g, pos.x - 22, y + h + 3, String(p.bet), {
        size: theme.font.xs, h: 17,
        bg: 'rgba(232,188,106,0.18)', color: C.gold, border: C.goldDim
      });
    }
    // 动作标签
    const act = scene.lastAction && scene.lastAction[p.seat];
    if (act) {
      W.pill(g, act, x + 4, y + h + 4, {
        size: 9, h: 15,
        color: act === '弃牌' ? C.dim : (act === '全下' ? C.red : C.gold)
      });
    }
    // 倒计时
    if (active && scene.tickLeft > 0) {
      W.text(g, scene.tickLeft + 's', x + w / 2, y - 12, {
        size: theme.font.sm, weight: '700', color: scene.tickLeft <= 5 ? C.red : C.gold, align: 'center'
      });
    }
    // 长按对手头像 → 本桌读数卡（我不是对手，跳过）
    if (!isMe) {
      hit.addHit(x, y, w, h, null, {
        tag: 'opp:' + (p.name || ''),
        onLongPress: () => scene.showOpponentCard(p.seat)
      });
    }
  });

  // ── 快捷聊天气泡（本地气泡，4 秒消失） ──
  (scene.bubbles || []).forEach(b => {
    const pos = positions[b.seat] || positions[0];
    const text = String(b.text || '');
    const bw = Math.min(180, 18 + text.length * 12);
    const bh = 24;
    const bx = Math.max(6, Math.min(theme.DESIGN_W - bw - 6, pos.x - bw / 2));
    const isMe = b.seat === 0;
    const by = (isMe ? pos.y - 58 : pos.y - 50) - bh;
    W.roundRect(g, bx, by, bw, bh, 10, 'rgba(232,188,106,0.92)', null);
    W.text(g, text, bx + bw / 2, by + 12, {
      size: theme.font.xs, weight: '600', color: '#101d18', align: 'center', maxWidth: bw - 10
    });
  });

  // ── 结算飘字（+筹码 / 牌型名） ──
  (scene.flashes || []).forEach(f => {
    const pos = positions[f.seat] || positions[0];
    const lines = [f.text].concat(f.name ? [f.name] : []);
    const bw = 84;
    const bh = lines.length > 1 ? 38 : 24;
    const bx = pos.x - bw / 2;
    const isMe = f.seat === 0;
    const by = (isMe ? pos.y - 46 : pos.y - 52) - bh / 2;
    W.roundRect(g, bx, by, bw, bh, 10, 'rgba(6,16,13,0.86)', C.goldDim, 1);
    lines.forEach((t, k) => {
      W.text(g, t, pos.x, by + (k === 0 ? 11 : 27), {
        size: k === 0 ? theme.font.sm : theme.font.xs,
        weight: k === 0 ? '700' : '400',
        color: k === 0 ? C.gold : C.muted, align: 'center', maxWidth: bw - 8
      });
    });
  });

  // ── 结算横幅：只在牌局内（game.result）且尚未进入局级结算（phase!=='result'）显示 ──
  // 局级结算由 renderSettlement 接管，避免两层叠加把「下一手」与「再来一局」并列。
  if (game.result && scene.phase !== 'result') {
    const winners = game.result.winners || [];
    const myWin = winners.indexOf(0) >= 0;
    const myAward = (game.result.awards || []).filter(a => a.seat === 0).reduce((s, a) => s + a.amount, 0);
    W.panel(g, CX - 170, 300, 340, 56, { fill: 'rgba(9,22,18,0.94)', stroke: myWin ? C.green : C.gold });
    W.text(g, myWin ? `你赢下底池 +${myAward}` : '本手结束', CX, 318, {
      size: theme.font.lg, weight: '700', color: myWin ? C.green : C.text, align: 'center'
    });
    W.text(g, winners.map(s => (game.seatOf(s) || {}).name || ('座位' + s)).join('、') + ' 获胜',
      CX, 340, { size: theme.font.xs, color: C.muted, align: 'center' });
    if (scene.remoteMode) {
      // 好友端不是权威端：本地推进引擎只会把镜像打乱，这里只提示等待房主
      W.text(g, '等待房主开下一手…', CX + 224, 328, {
        size: theme.font.xs, color: C.dim, align: 'center'
      });
    } else {
      W.button(g, hit, {
        x: CX + 180, y: 312, w: 88, h: 32, label: '下一手', variant: 'primary',
        fontSize: theme.font.sm, onClick: () => scene.nextHand()
      });
    }
  }

  // ── 行动栏 ──
  // 好友端也要能操作：动作经 roomSync.pushAction 上行，由房主权威端应用。
  // 仅在牌局进行中（phase==='playing'）且轮到我时渲染，结算/等待阶段不显示。
  if (!game.result && game.actionSeat === 0 && scene.phase === 'playing') {
    renderActionBar(g, hit, scene);
  }
  // 站起观战中的提示（不占行动栏位置：站起时本人已弃牌，行动栏本来就不显示）
  if (scene.sittingOut && !game.result && scene.phase === 'playing') {
    W.text(g, '观战中 · 右上角设置可坐下', CX, 372, {
      size: theme.font.xs, color: C.goldDim, align: 'center'
    });
  }
  if (scene.raiseOpen) {
    renderRaisePanel(g, hit, scene);
  }
  // 局级结算面板：phase==='result' 时显示在最上层（不要求 !game.result，
  // AI 桌 _onMatchEnd 可在 game.result 仍在场时进入 result 阶段）。
  if (scene.phase === 'result') renderSettlement(g, hit, scene);
}

/**
 * 局级结算面板：名次 + 本桌手数 / 累计买入 / 结余 / 盈亏 + 自己的 VPIP·风格。
 * 旧版在 table 页底部弹「本桌战绩」，这里收成一张居中卡，避免和小游戏顶部
 * 状态条抢空间。
 */
function renderSettlement(g, hit, scene) {
  const s = scene.summary || scene._buildSummary && scene._buildSummary();
  const w = 300;
  // 高度 188 + 纵向重排：旧版 h=168 时高光行（y+h-44）与 VPIP 行（y+134）只差
  // 10px、按钮从 y+h-30 起，三行挤在一起；现在数值行距收紧到 18，底部留出高光行
  // 与按钮区的独立间距。
  const h = 188;
  const x = CX - w / 2;
  const y = 120;
  W.panel(g, x, y, w, h);
  const title = scene.mode === 'sng' ? 'SNG 结束 · 第 ' + (scene.sngPlacement || (s && s.placement) || 1) + ' 名' : '本桌结算';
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

function renderActionBar(g, hit, scene) {
  const game = scene.game;
  const legal = scene._legal ? scene._legal() : game.legalActions(0);
  if (!legal) return;
  const me = game.seatOf(0);
  if (!me) return;

  // 好友端上行后先锁住按钮，避免同一动作在等房主确认的 1.5s 里被重复提交
  if (scene.remoteMode && scene.pendingAct) {
    W.text(g, '已提交，等待房主确认…', CX, 300, {
      size: theme.font.sm, color: C.muted, align: 'center'
    });
    return;
  }

  // 池比提示（旧版 C4：与跟注按钮同源 toCall，纯算术展示）
  const pot = game.potTotal ? game.potTotal() : 0;
  if (legal.toCall > 0) {
    const ratio = Math.round(legal.toCall / Math.max(1, pot + legal.toCall) * 100);
    W.text(g, `需跟注 ${legal.toCall} · 池比 ${ratio}%`, CX, 300, {
      size: theme.font.xs, color: ratio >= 34 ? C.orange : C.muted, align: 'center'
    });
  } else {
    W.text(g, '无需跟注 · 可过牌或下注', CX, 300, {
      size: theme.font.xs, color: C.muted, align: 'center'
    });
  }

  const y = 378;
  const h = 38;
  const x0 = 244;
  const gap = 10;
  const w = 102;
  // 动作语义随街面变：有人下注叫「加注」，无人下注叫「下注」
  const verb = game.currentBet > 0 ? '加注' : '下注';

  W.button(g, hit, {
    x: x0, y, w, h, label: '弃牌', variant: 'danger', onClick: () => scene.act('fold')
  });
  W.button(g, hit, {
    x: x0 + (w + gap), y, w, h,
    label: legal.canCheck ? '过牌' : `跟注 ${legal.toCall}`,
    variant: 'green', onClick: () => scene.act(legal.canCheck ? 'check' : 'call')
  });
  W.button(g, hit, {
    x: x0 + 2 * (w + gap), y, w, h,
    label: legal.canRaise ? verb : '不可加注', variant: 'primary',
    disabled: !legal.canRaise, onClick: () => scene.openRaise()
  });
  W.button(g, hit, {
    x: x0 + 3 * (w + gap), y, w, h,
    label: '全下 ' + (me.bet + me.stack), variant: 'gold',
    disabled: !legal.canAllIn, onClick: () => scene.act('allin')
  });
}

function renderRaisePanel(g, hit, scene) {
  const legal = scene._legal ? scene._legal() : scene.game.legalActions(0);
  if (!legal) return;
  // 面板尺寸 420×144：放在行动栏（y=378）上方，y 232..376 刚好不遮行动栏。
  const x = CX - 210, y = 232, w = 420, h = 144;
  W.panel(g, x, y, w, h, { fill: '#0c1d18', stroke: C.gold, lineWidth: 2 });
  // 标题行：加注至 + 当前金额 + 最小/最大信息
  W.text(g, '加注至', x + 16, y + 18, { size: theme.font.md, color: C.muted });
  W.text(g, String(scene.raiseTo), x + 78, y + 18, {
    size: theme.font.xl, weight: '700', color: C.gold
  });
  W.text(g, `最小 ${legal.minRaiseTo} · 最大 ${legal.maxRaiseTo}`, x + w - 16, y + 18, {
    size: theme.font.xs, color: C.dim, align: 'right'
  });

  // 预设档位（按街面）：翻前 BB 语言 / 翻后池比例语言，由 scene.presetsForStreet 取。
  // table.js 已实现该方法；防御性回退旧四预设（万一 scene 未实现）。
  let presets = (typeof scene.presetsForStreet === 'function')
    ? scene.presetsForStreet(scene.game.street)
    : [{ k: 'min', t: '最小' }, { k: 'p50', t: '50%' }, { k: 'p100', t: '100%' }, { k: 'allin', t: '全下' }];
  // 限制最多 7 个，避免极端情况下按钮被挤到不可见
  if (!Array.isArray(presets) || !presets.length) presets = [{ k: 'min', t: '最小' }, { k: 'allin', t: '全下' }];
  const innerX = x + 12, innerW = w - 24;
  const n = presets.length;
  const gap = 4;
  const bw = Math.floor((innerW - gap * (n - 1)) / n);
  presets.forEach((p, i) => {
    W.button(g, hit, {
      x: innerX + i * (bw + gap), y: y + 42, w: bw, h: 26, label: p.t,
      fontSize: 9, variant: 'gold', onClick: () => scene.onPresetTap && scene.onPresetTap(p.k)
    });
  });

  // 第二行：±20 / 取消 / 确认加注，按新宽度分布（总和 12+66+6+66+6+84+6+162+12 = 420）。
  W.button(g, hit, {
    x: x + 12, y: y + 84, w: 66, h: 28, label: '− 20', fontSize: theme.font.sm,
    onClick: () => scene.setRaiseTo(scene.raiseTo - 20)
  });
  W.button(g, hit, {
    x: x + 84, y: y + 84, w: 66, h: 28, label: '+ 20', fontSize: theme.font.sm,
    onClick: () => scene.setRaiseTo(scene.raiseTo + 20)
  });
  W.button(g, hit, {
    x: x + 156, y: y + 84, w: 84, h: 28, label: '取消', fontSize: theme.font.sm,
    onClick: () => { scene.raiseOpen = false; }
  });
  W.button(g, hit, {
    x: x + 246, y: y + 84, w: 162, h: 28, label: '确认加注', fontSize: theme.font.sm,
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
    // 「添加/移除机器人」仅房主可点（guest 只看不控）——房主端 bots 是本地权威模型，
    // 好友端 scene.bots 无意义（由 buildWaitLayout 合并），点了也改不了房主端。
    if (scene.host) {
      W.button(g, hit, {
        x: x + 150, y: y + 68, w: 120, h: 28, label: '添加机器人', fontSize: theme.font.xs,
        onClick: () => scene.addBot()
      });
      W.button(g, hit, {
        x: x + 280, y: y + 68, w: 120, h: 28, label: '移除机器人', fontSize: theme.font.xs,
        onClick: () => scene.removeBot()
      });
    }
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
    const name = s.name || '';
    W.text(g, `${name}${s.isMe ? '（我）' : ''}`, sx + 10, sy + 12, { size: theme.font.xs });
    // 兼容两种布局对象（_buildWaitSeats 带 empty、buildWaitLayout 带 occupied）：
    // 空位显示「空位」，已占座按 ready/isBot/普通三类显示状态文案与配色。
    const occupied = s.occupied !== undefined ? !!s.occupied : !s.empty;
    const statusText = !occupied ? '空位'
      : (s.ready ? '已准备' : (s.isBot ? '机器人' : '等待中'));
    W.text(g, statusText, sx + 168, sy + 12, {
      size: theme.font.xs,
      color: !occupied ? C.dim : (s.ready ? C.green : (s.isBot ? C.goldDim : C.dim)),
      align: 'right'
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

/** 居中等宽排列一组胶囊（侧池/分层提示用），宽度按同一字体预量 */
function layoutChips(g, y, labels, opts) {
  const o = opts || {};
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

function renderLog(g, scene) {
  const log = (scene.game && scene.game.log) || [];
  if (!log.length) return;
  const lines = log.slice(-3);
  const x = 14, y = 300, w = 190, h = 112;
  W.panel(g, x, y, w, h, { radius: 8, fill: 'rgba(8,18,15,0.78)' });
  W.text(g, '牌局动态', x + 10, y + 14, { size: theme.font.xs, color: C.goldDim, weight: '600' });
  lines.forEach((e, i) => {
    W.text(g, '· ' + String(e.text).slice(0, 20), x + 10, y + 34 + i * 24, {
      size: theme.font.xs, color: e.kind === 'win' ? C.green : C.muted, maxWidth: w - 20
    });
  });
}

/** 教练卡（仅练习模式 AI 桌）：胜率/赔率结论 + 点击展开牌理 */
function renderCoach(g, hit, scene) {
  if (scene.mode !== 'ai' || scene.remoteMode) return;
  const advice = scene._advice ? scene._advice() : null;
  if (!advice) return;
  const x = 620, y = 44, w = 292, h = 74;
  const toneColor = advice.tone === 'strong' ? C.green
    : advice.tone === 'weak' ? C.red
      : advice.tone === 'draw' ? C.gold : C.muted;
  W.panel(g, x, y, w, h, { radius: 10, fill: 'rgba(10,24,20,0.94)', stroke: toneColor });
  W.text(g, '教练建议 · 点开看为什么', x + 12, y + 15, {
    size: 9, color: C.goldDim, weight: '600'
  });
  W.wrapText(g, advice.text, x + 12, y + 34, w - 24, 15, {
    size: theme.font.xs, color: C.text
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
  for (let i = 0; i < 4; i++) rowY.push(cur + 8 + i * 16);
  cur += 4 * 16;                     // 数值行块结束
  let styleTitleY = 0;
  const barY = [];
  if (hasBars) {
    styleTitleY = cur + 8;
    cur += 14;
    const n = Math.min(5, card.styleBars.length);
    for (let i = 0; i < n; i++) barY.push(cur + i * 12);
    cur += n * 12 + 2;
  }
  let oppY = 0;
  if (hasOpp) {
    oppY = cur + 6;
    cur += 14;
  }
  const footH = 44;                  // 底部关闭区：按钮 26 + 上下留白
  const tell = {
    x: x + 18, y: cur + 2, w: w - 36,
    h: Math.max(44, (y + h - footH) - (cur + 2)),
    titleY: 0, textY: 0, lineHeight: 13, maxLines: 1
  };
  tell.titleY = tell.y + 12;
  tell.textY = tell.y + 26;
  tell.maxLines = Math.max(1, Math.min(5, Math.floor((tell.h - 30) / tell.lineHeight)));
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

  // 本手统计（styleAnalyzer.analyzeOpponent 产出：入池是/否 + 翻后激进度）
  if (card.oppStats) {
    const os = card.oppStats;
    W.text(g, '本手：入池 ' + (os.vpipText || '—') + ' · 翻后 ' + (os.aggText || '—'),
      x + 20, L.oppY, { size: 9, color: C.muted });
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

module.exports = { renderTable, seatPositions, levelName, livePotLayers, oppCardLayout };
