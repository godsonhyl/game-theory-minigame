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

  const title = scene.mode === 'friend' ? '好友房 · ' + (scene.room || '')
    : (scene.mode === 'sng' ? 'SNG 淘汰赛' : 'AI 对战 · ' + levelName(scene.level));
  W.topBar(g, hit, title, {
    right: scene.soundOn === false ? '音效关' : '音效开',
    onRight: () => scene.toggleSound()
  });

  if (scene.phase === 'waiting') {
    renderWaiting(g, hit, scene);
  } else {
    renderGame(g, hit, scene);
  }
  renderLog(g, scene);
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
  W.text(g, `${P.STREET_CN[game.street] || ''}  ·  第 ${game.handNo} 手  ·  盲注 ${game.sb}/${game.bb}`,
    CX, 278, { size: theme.font.xs, color: C.muted, align: 'center' });

  // ── 座位 ──
  game.players.forEach((p, i) => {
    const pos = positions[i] || positions[0];
    const isMe = i === 0;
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
  });

  // ── 结算横幅 ──
  if (game.result) {
    const winners = game.result.winners || [];
    const myWin = winners.indexOf(0) >= 0;
    const myAward = (game.result.awards || []).filter(a => a.seat === 0).reduce((s, a) => s + a.amount, 0);
    W.panel(g, CX - 170, 300, 340, 56, { fill: 'rgba(9,22,18,0.94)', stroke: myWin ? C.green : C.gold });
    W.text(g, myWin ? `你赢下底池 +${myAward}` : '本手结束', CX, 318, {
      size: theme.font.lg, weight: '700', color: myWin ? C.green : C.text, align: 'center'
    });
    W.text(g, winners.map(s => (game.seatOf(s) || {}).name || ('座位' + s)).join('、') + ' 获胜',
      CX, 340, { size: theme.font.xs, color: C.muted, align: 'center' });
    W.button(g, hit, {
      x: CX + 180, y: 312, w: 88, h: 32, label: '下一手', variant: 'primary',
      fontSize: theme.font.sm, onClick: () => scene.nextHand()
    });
  }

  // ── 行动栏 ──
  if (!game.result && game.actionSeat === 0 && !scene.remoteMode) {
    renderActionBar(g, hit, scene);
  }
  if (scene.raiseOpen) {
    renderRaisePanel(g, hit, scene);
  }
  if (scene.phase === 'result' && !game.result) {
    W.panel(g, CX - 120, 160, 240, 80);
    W.text(g, '比赛结束', CX, 186, { size: theme.font.xl, weight: '700', color: C.gold, align: 'center' });
    W.text(g, '名次：第 ' + (scene.sngPlacement || 1) + ' 名', CX, 212, { size: theme.font.md, align: 'center' });
    W.button(g, hit, {
      x: CX - 90, y: 224, w: 80, h: 28, label: '再来一局', fontSize: theme.font.xs,
      variant: 'primary', onClick: () => scene.restart()
    });
    W.button(g, hit, {
      x: CX + 10, y: 224, w: 80, h: 28, label: '返回首页', fontSize: theme.font.xs,
      onClick: () => scene.router.reLaunch(require('../scenes/home').HomeScene)
    });
  }
}

function renderActionBar(g, hit, scene) {
  const game = scene.game;
  const legal = game.legalActions(0);
  if (!legal) return;
  const y = 378;
  const h = 38;
  const x0 = 244;
  const gap = 10;
  const w = 102;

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
    label: legal.canRaise ? '加注' : '不可加注', variant: 'primary',
    disabled: !legal.canRaise, onClick: () => scene.openRaise()
  });
  W.button(g, hit, {
    x: x0 + 3 * (w + gap), y, w, h,
    label: '全下 ' + (game.seatOf(0).bet + game.seatOf(0).stack), variant: 'gold',
    disabled: !legal.canAllIn, onClick: () => scene.act('allin')
  });
}

function renderRaisePanel(g, hit, scene) {
  const legal = scene.game.legalActions(0);
  if (!legal) return;
  const x = 296, y = 246, w = 334, h = 126;
  W.panel(g, x, y, w, h, { fill: '#0c1d18', stroke: C.gold, lineWidth: 2 });
  W.text(g, '加注至', x + 16, y + 24, { size: theme.font.md, color: C.muted });
  W.text(g, String(scene.raiseTo), x + 92, y + 24, {
    size: theme.font.xl, weight: '700', color: C.gold
  });
  W.text(g, `最小 ${legal.minRaiseTo} · 最大 ${legal.maxRaiseTo}`, x + w - 16, y + 24, {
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
      x: x + 14 + i * 78, y: y + 44, w: 70, h: 26, label: p.label,
      fontSize: theme.font.xs, variant: 'gold', onClick: () => scene.setRaiseTo(p.v)
    });
  });
  W.button(g, hit, {
    x: x + 14, y: y + 84, w: 60, h: 28, label: '− 20', fontSize: theme.font.sm,
    onClick: () => scene.setRaiseTo(scene.raiseTo - 20)
  });
  W.button(g, hit, {
    x: x + 82, y: y + 84, w: 60, h: 28, label: '+ 20', fontSize: theme.font.sm,
    onClick: () => scene.setRaiseTo(scene.raiseTo + 20)
  });
  W.button(g, hit, {
    x: x + 152, y: y + 84, w: 78, h: 28, label: '取消', fontSize: theme.font.sm,
    onClick: () => { scene.raiseOpen = false; }
  });
  W.button(g, hit, {
    x: x + 238, y: y + 84, w: 82, h: 28, label: '确认加注', fontSize: theme.font.sm,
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

module.exports = { renderTable, seatPositions, levelName };
