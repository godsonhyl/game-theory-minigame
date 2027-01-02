'use strict';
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
const tableFormat = require('../../logic/utils/table-format');
const { C, CX, CY, SEAT, BOARD, RAISE_PANEL, BLIND_TAG_R, blindTagRect, seatBoxes, seatPositions, feltBand,
  actionPillRect, feltGradient, levelName, fitText } = require('./table-layout');
const { renderHandSettlement, renderSettlement, handSettlementLayout, fmtHandNet } = require('./table-settlement');
const { livePotLayers, tableSubtitle, actionTags, actionTagEntries, flashPhase, FLASH_MS,
  ACTION_TONE, actionColor, chipAt, nameWidth, layoutChips, renderLog } = require('./table-log');
const { renderCoach, oppCardLayout, renderOppCard, renderCoachModal } = require('./table-overlays');

/**
 * 好友房空位：只画一个虚线感（低透明度描边）的空座位槽 + 「空位」字，
 * 不挂名字/筹码/倒计时/长按，避免空椅子看着像在座玩家。
 */
function drawEmptySeat(g, pos, label) {
  const w = 84, h = 34;
  const x = pos.x - w / 2, y = pos.y - h / 2;
  g.save();
  g.globalAlpha = 0.55;
  W.roundRect(g, x, y, w, h, 10, 'rgba(8,20,16,0.42)', 'rgba(214,178,104,0.30)', 1);
  g.restore();
  W.text(g, label || '空位', pos.x, pos.y + 4, {
    size: theme.font.xs, color: 'rgba(214,178,104,0.55)', align: 'center'
  });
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
  const grad = feltGradient(g);
  g.fillStyle = grad || C.felt;
  g.beginPath();
  g.ellipse(CX, CY, 372, 168, 0, 0, Math.PI * 2);
  g.fill();
  g.strokeStyle = C.goldDim;
  g.lineWidth = 3;
  g.stroke();
  g.restore();

  const title = scene.mode === 'friend'
    ? '好友房 · ' + (scene.room || '') + (scene.sngMode ? ' · SNG' : '')
    : (scene.mode === 'sng' ? 'SNG 淘汰赛' : 'AI 对战 · ' + levelName(scene.level));
  const extras = [];
  // 0.8.7+ 二次加买 / 满座候位：顶栏常驻入口，等待室与牌局中均可点
  if (scene.mode === 'friend' && !scene.sngMode && scene.myRoomSeat >= 0 && scene.openBuyInModal) {
    extras.push({ label: '加买', w: 56, onClick: () => scene.openBuyInModal() });
  }
  if (scene.mode === 'friend' && scene.myRoomSeat < 0 && scene.openSeatCount === 0 && scene.toggleQueue) {
    extras.push({
      label: scene.queueRank > 0 ? ('候位' + scene.queueRank) : '候位', w: 68,
      onClick: () => scene.toggleQueue()
    });
  }
  extras.push({ label: '聊', onClick: () => scene.openChat() });
  W.topBar(g, hit, title, {
    // 手数/街面/盲注/剩余时长收进副标题，把桌面中央让给公共牌与底池
    sub: tableSubtitle(scene),
    right: '设置',
    onRight: () => scene.openSettings(),
    extras
  });

  if (scene.phase === 'waiting') {
    renderWaiting(g, hit, scene);
  } else {
    renderGame(g, hit, scene);
  }
  renderLog(g, scene, hit);
  // 单手结算单：每手结束弹出（画在日志之后盖住它，又在读数卡/教练详情之前
  // 让这两个弹层仍能在其上打开）。局级结算（phase==='result'）由 renderSettlement
  // 接管，两者条件互斥、不叠加。
  const handSettling = scene.phase === 'playing' && !!scene.game && !!scene.game.result;
  if (handSettling) {
    renderHandSettlement(g, hit, scene);
  }
  // 教学层：教练卡（仅练习模式）→ 读数卡 → 教练详情（后画的在上层，命中优先级同序）
  if (scene.phase !== 'waiting') renderCoach(g, hit, scene);
  // 结算单停留期间不画读数卡：否则长按残留的读数卡会盖在结算单上（showOpponentCard
  // 同步在 game.result 存在时返回 null，这里只是兜住「结算前已打开」的残留）。
  if (scene.oppCard && !handSettling) renderOppCard(g, hit, scene);
  if (scene.seatModal) renderSeatModal(g, hit, scene);
  if (scene.buyinModal) renderBuyInModal(g, hit, scene);
  if (scene.coachOpen) renderCoachModal(g, hit, scene);
}

/** 二次加买弹层（0.8.7+，现金房顶栏「加买」入口；对局中加买下一手生效） */
function renderBuyInModal(g, hit, scene) {
  const modal = scene.buyinModal;
  if (!modal) return;
  const w = 372, h = 236;
  const x = CX - w / 2, y = 142;
  g.save();
  g.fillStyle = 'rgba(4,12,10,0.62)';
  g.fillRect(0, 0, theme.DESIGN_W, theme.DESIGN_H);
  g.restore();
  W.panel(g, x, y, w, h, { radius: 14, fill: 'rgba(10,24,20,0.98)', stroke: C.gold });
  W.text(g, '二次加买', CX, y + 28, {
    size: theme.font.lg, weight: '700', color: C.gold, align: 'center'
  });
  W.text(g, '当前带入 ' + (scene.buyIn || 0) + ' · 追加筹码（上限 50000）',
    CX, y + 52, { size: theme.font.xs, color: C.muted, align: 'center' });
  const opts = modal.options || [1000, 2000, 5000];
  const bw = 104, gap = 12;
  const totalW = opts.length * bw + (opts.length - 1) * gap;
  const bx0 = CX - totalW / 2;
  opts.forEach((v, i) => {
    const bx = bx0 + i * (bw + gap);
    W.button(g, hit, {
      x: bx, y: y + 76, w: bw, h: 60, label: '+' + v, fontSize: theme.font.lg,
      variant: 'gold', tag: 'buyin:add:' + v,
      onClick: () => scene.applyBuyIn(v)
    });
    W.text(g, Math.round(v / 20) + 'BB', bx + bw / 2, y + 122, {
      size: theme.font.xs, color: C.dim, align: 'center'
    });
  });
  W.text(g, scene.phase === 'playing' ? '对局中加买：下一手发牌前生效'
    : '等待室加买：立即更新开局带入', CX, y + 152, {
    size: theme.font.xs, color: C.goldDim, align: 'center'
  });
  W.button(g, hit, {
    x: CX - 70, y: y + 176, w: 140, h: 34, label: '取消', variant: 'ghost',
    tag: 'buyin:cancel', onClick: () => scene.cancelBuyInModal()
  });
}

/**
 * 带入筹码选择弹层（0.8.5，好友房现金房点空位入座时弹出）。
 * 选项来自 scene.seatModal.options（1000 / 2000 / 5000），确认后 takeSeat(seat, buyin)；
 * 取消回到待选状态（不改云端座位）。SNG 固定 2000 不弹此层（pickSeat 直接入座）。
 */
function renderSeatModal(g, hit, scene) {
  const modal = scene.seatModal;
  if (!modal) return;
  const w = 372, h = 218;
  const x = CX - w / 2, y = 150;
  // 遮罩：挡住下层等待室按钮的误触
  g.save();
  g.fillStyle = 'rgba(4,12,10,0.62)';
  g.fillRect(0, 0, theme.DESIGN_W, theme.DESIGN_H);
  g.restore();
  W.panel(g, x, y, w, h, { radius: 14, fill: 'rgba(10,24,20,0.98)', stroke: C.gold });
  W.text(g, '带入筹码 · 座位 ' + modal.seat, CX, y + 28, {
    size: theme.font.lg, weight: '700', color: C.gold, align: 'center'
  });
  W.text(g, scene._spectating ? '牌局进行中：坐下后下一手自动加入' : '入座筹码（盲注 10/20）',
    CX, y + 52, { size: theme.font.xs, color: C.muted, align: 'center' });
  const opts = modal.options || [1000, 2000, 5000];
  const bw = 104, gap = 12;
  const totalW = opts.length * bw + (opts.length - 1) * gap;
  const bx0 = CX - totalW / 2;
  opts.forEach((v, i) => {
    const bx = bx0 + i * (bw + gap);
    W.button(g, hit, {
      x: bx, y: y + 76, w: bw, h: 60, label: String(v), fontSize: theme.font.lg,
      variant: 'gold', tag: 'seat:buy:' + v,
      onClick: () => scene.takeSeat(modal.seat, v)
    });
    W.text(g, Math.round(v / 20) + 'BB', bx + bw / 2, y + 122, {
      size: theme.font.xs, color: C.dim, align: 'center'
    });
  });
  W.button(g, hit, {
    x: CX - 70, y: y + 150, w: 140, h: 34, label: '取消', variant: 'ghost',
    tag: 'seat:cancel', onClick: () => scene.cancelPickSeat()
  });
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

  // ── 底池与边池（本手结束后不再显示，由结算单接手）──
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
  // 按 p.seat 取座位锚点（座位号可能不连续，引擎 players 数组下标不等于 seat）。
  // 0.8.7 观战实况镜像：观战者没有「我」的座位，所有座位（含房间 0 号）一律
  // 按对手口径渲染牌背，行动栏与长按读数卡都不开放。
  const spec = !!scene.spectatorMirror;
  let specOpenCount = 0;
  const specEmptyHit = (roomSeat, pos) => {
    if (!spec || game.result || !scene.seatClickable || !scene.seatClickable({ seat: roomSeat, empty: true })) return;
    specOpenCount++;
    hit.addHit(pos.x - 42, pos.y - 17, 84, 34,
      () => scene.pickSeat(roomSeat), { tag: 'spectator:seat:' + roomSeat });
  };
  game.players.forEach((p) => {
    const pos = positions[p.seat] || positions[0];
    const isMe = p.seat === 0 && !spec;
    const w = isMe ? SEAT.meW : SEAT.oppW;
    const h = isMe ? SEAT.meH : SEAT.oppH;
    const x = pos.x - w / 2;
    const y = pos.y - h / 2;
    const rise = isMe ? 0 : SEAT.oppCardH - SEAT.cardTuck;
    const active = game.actionSeat === p.seat && !game.result;
    const winner = game.result && game.result.winners && game.result.winners.indexOf(p.seat) >= 0;

    // 好友房空位（房主没加机器人的座位）：画淡描边空座槽就跳过，
    // 免得空椅子被当成在座玩家去长按看读数。0.8.5 中途入座待转正者画「待入座」。
    if (!isMe && scene.mode === 'friend' && p.sittingOut) {
      const canSit = spec && !game.result && !p.pendingJoin
        && scene.seatClickable && scene.seatClickable({ seat: p.seat, empty: true });
      drawEmptySeat(g, pos, canSit ? '空位·入座' : '空位');
      if (p.pendingJoin) {
        W.text(g, '待入座', pos.x, pos.y + 21, {
          size: theme.font.xs, color: C.gold, align: 'center'
        });
      }
      if (canSit) specEmptyHit(p.seat, pos);
      return;
    }

    // 0.8.7 观战实况：机器人位也可点顶替，本手机器人打完、下一手真人接管
    if (spec && !game.result && !p.pendingJoin && !p.isHuman && scene.seatClickable &&
        scene.seatClickable({ seat: p.seat, isBot: true, occupied: true })) {
      hit.addHit(x, y, w, h, () => scene.pickSeat(p.seat), { tag: 'spectator:bot:' + p.seat });
    }

    // 赢家外框：只有摊牌赢家套绿框；当前行动者靠面板自己的金色描边 + 头像金环
    if (winner) {
      W.roundRect(g, x - 4, y - rise - 4, w + 8, h + rise + 8, theme.radius.md, null, C.green, 2);
    }

    // 底牌（我必明，其他摊牌亮，否则牌背）
    const hole = p.hole || [];
    let visibleHole = null;
    if (isMe && hole.length) visibleHole = hole;
    else if (game.result && game.showdownReveal && game.showdownReveal[p.seat]) visibleHole = hole;
    // 对手的牌先画：面板随后盖住牌底 8px，形成「牌插在牌座里」的层次。
    // 观战端非摊牌座位的 hole 已清空，用 holeCount/2 画牌背占位。
    if (!isMe && (hole.length || (spec && (p.holeCount || 2)))) {
      const cx0 = pos.x - SEAT.oppCardW - 1;
      for (let k = 0; k < 2; k++) {
        const code = visibleHole && visibleHole[k] !== undefined ? P.cardToCode(visibleHole[k]) : 'back';
        W.card(g, cx0 + k * (SEAT.oppCardW + 3), y - rise, SEAT.oppCardW, SEAT.oppCardH,
          code, { tuck: SEAT.cardTuck });
      }
    }

    W.panel(g, x, y, w, h, {
      radius: 8,
      fill: p.folded ? 'rgba(16,34,29,0.62)' : (active ? C.panelLight : C.panel),
      stroke: winner ? C.green : (active ? C.gold : C.panelBorder),
      lineWidth: active || winner ? 2 : 1
    });

    // 我的牌在面板内部右侧，必须画在面板之后（右边留 10px，竖向居中）
    if (isMe) {
      const cx0 = x + w - 2 * SEAT.meCardW - 4 - 10;
      const cy0 = y + Math.round((h - SEAT.meCardH) / 2);
      for (let k = 0; k < 2; k++) {
        const code = visibleHole && visibleHole[k] !== undefined ? P.cardToCode(visibleHole[k]) : 'back';
        W.card(g, cx0 + k * (SEAT.meCardW + 4), cy0, SEAT.meCardW, SEAT.meCardH, code);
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

    // 庄位/盲注标记：两端统一用面板左下角的金色圆钮（blindTagRect）。
    // 旧版我接在名字后面会压住第一张底牌，对手放右下角贴着筹码数字；
    // 新锚点保证与底牌、头像、名字/筹码文字都不相交（见 table-layout.js 注释与单测）。
    let tag = '';
    if (game.dealerSeat === p.seat) tag = 'D';
    else if (game.sbSeat === p.seat) tag = 'SB';
    else if (game.bbSeat === p.seat) tag = 'BB';
    if (tag) {
      const t = blindTagRect(pos, isMe);
      g.save();
      g.beginPath();
      g.arc(t.cx, t.cy, t.r, 0, Math.PI * 2);
      g.fillStyle = C.gold;
      g.fill();
      g.restore();
      W.text(g, tag, t.cx, t.cy, {
        size: tag.length > 1 ? 8 : 10, weight: '700', color: '#1b1408', align: 'center'
      });
    }

    // ── 动作标签：本手最后动作（下注/加注/跟注/过牌/全下/弃牌）挂在面板外侧 ──
    // 行动中的座位靠金框 + 倒计时，不再重复挂标签。这里先算出挂位，注码要让着它。
    const sceneTag = scene.lastAction && scene.lastAction[p.seat];
    const label = (tags[p.seat] && tags[p.seat].label) ||
      (sceneTag && sceneTag !== '行动中' ? sceneTag : '') ||
      (p.pendingJoin ? '待入座' : (p.folded ? '弃牌' : ''));
    const showLabel = !!label && !active;
    const lw = showLabel ? Math.max(30, nameWidth(g, label, theme.font.xs, 84) + 14) : 0;
    const pillRect = showLabel ? actionPillRect(pos, isMe, lw) : null;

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
        // 公共牌 + 底池当成一整块受保护区：胶囊露一点边都算撞上。
        const CW = 17, CH = 9;
        const boardL = CX - 148 - 6, boardR = CX + 148 + 6;
        const boardT = BOARD.y - 8, boardB = BOARD.y + BOARD.h + 22;
        const inBoard = (cx, cy) => cx + CW > boardL && cx - CW < boardR && cy + CH > boardT && cy - CH < boardB;
        if (inBoard(bx, by)) {
          // 先试「压在面板下沿、往桌心那侧偏 30」：斜向座位（9 人桌左上/右上）面板与牌列之间
          // 只剩 20px，径向再怎么推都会压牌角或盖住 SB/BB 圆钮，只能借面板下沿的空白。
          // 顶端正中的座位面板离公共牌只有 20px，这一招也塞不下，退到面板侧边、躲开标签。
          let c1x = pos.x + (dx >= 0 ? 30 : -30);
          let c1y = pos.y + h / 2 + 12;
          if (inBoard(c1x, c1y)) {
            const rightFree = !pillRect || pillRect.x + pillRect.w <= pos.x;
            c1x = rightFree ? pos.x + w / 2 + 4 + 16 : pos.x - w / 2 - 4 - 16;
            c1y = pos.y;
          }
          bx = c1x; by = c1y;
        }
        betChips.push({ cx: bx, y: by, amount: p.bet });
      }
    }
    if (showLabel) {
      const lx = pillRect.x, ly = pillRect.y;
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
    // 倒计时：与动作标签同一套挂位（行动中的座位本来没有标签，同一格不撞）
    if (active && scene.tickLeft > 0 && !isMe) {
      const tw = 28;
      const tr = actionPillRect(pos, isMe, tw);
      W.pill(g, scene.tickLeft + 's', tr.x, tr.y + 1, {
        size: 10, h: 18, w: tw,
        color: scene.tickLeft <= 5 ? C.red : C.gold,
        bg: 'rgba(10,24,19,0.94)',
        border: scene.tickLeft <= 5 ? C.red : C.goldDim
      });
    }
    // 长按对手面板 → 本桌读数卡
    // 好友端镜像（friend + remoteMode）没有本桌读人统计（stats 不在镜像端累计），
    // 长按会拿到空读数卡；房主端好友房仍可长按（房主端 _act 喂 stats）。AI/SNG 不受影响。
    if (!isMe && !(scene.mode === 'friend' && scene.remoteMode)) {
      hit.addHit(x, y, w, h, null, {
        tag: 'opp:' + (p.name || ''),
        onLongPress: () => scene.showOpponentCard(p.seat)
      });
    }
  });

  // 0.8.7 观战实况：快照按房间座位号恒等映射，没有出现在 players 里的座位
  // 就是纯空位，补画虚线空座槽并注册「点空位带入筹码入座」命中区。
  if (spec && scene.mode === 'friend') {
    const inGame = {};
    game.players.forEach(p => { inGame[p.seat] = true; });
    for (let s = 0; s < scene.seatCount; s++) {
      if (inGame[s]) continue;
      const pos = positions[s];
      drawEmptySeat(g, pos, game.result ? '空位' : '空位·入座');
      specEmptyHit(s, pos);
    }
  }

  // 下注胶囊：统一在所有座位之上绘制（9 人桌斜向座位挨得近，先画会被邻座底牌盖掉）
  betChips.forEach(c => chipAt(g, c.cx, c.y, String(c.amount), {
    size: theme.font.xs, h: 18,
    bg: 'rgba(9,22,17,0.94)', color: C.gold, border: C.goldDim
  }));

  // ── 快捷聊天气泡（本地气泡，4 秒消失）──
  (scene.bubbles || []).forEach(b => {
    const pos = positions[b.seat] || positions[0];
    const text = String(b.text || '');
    const bw = Math.min(180, 18 + text.length * 12);
    const bh = 24;
    const bx = Math.max(6, Math.min(theme.DESIGN_W - bw - 6, pos.x - bw / 2));
    // 顶栏高 46，气泡顶边钳到 ≥48，留 2px 缝——顶排座位（seatTop 接近 56）
    // 时气泡会探进顶栏被裁掉，钳制后整体下移不压顶栏。
    const by = Math.max(48, seatTop(b.seat) - bh - 4);
    W.roundRect(g, bx, by, bw, bh, 10, 'rgba(232,188,106,0.92)', null);
    W.text(g, text, bx + bw / 2, by + 12, {
      size: theme.font.xs, weight: '600', color: '#101d18', align: 'center', maxWidth: bw - 10
    });
  });

  // ── 结算飘字（+筹码 / 牌型名） ──
  (scene.flashes || []).forEach(f => {
    const pos = positions[f.seat] || positions[0];
    const lines = [f.text].concat(f.name ? [f.name] : []);
    const bw = 90;
    const bh = lines.length > 1 ? 40 : 24;
    const bx = Math.max(6, Math.min(theme.DESIGN_W - bw - 6, pos.x - bw / 2));
    const by = seatBottom(f.seat) + 6;
    W.roundRect(g, bx, by, bw, bh, 10, 'rgba(6,16,13,0.88)', C.goldDim, 1);
    lines.forEach((t, k) => {
      W.text(g, t, bx + bw / 2, by + (k === 0 ? 12 : 29), {
        size: k === 0 ? theme.font.sm : theme.font.xs,
        weight: k === 0 ? '700' : '400',
        color: k === 0 ? C.gold : C.muted, align: 'center', maxWidth: bw - 8
      });
    });
  });

  // ── 行动栏 ──
  // 好友端也要能操作：动作经 roomSync.pushAction 上行，由房主权威端应用。
  // 仅在牌局进行中（phase==='playing'）且轮到我时渲染，结算/等待阶段不显示。
  if (!spec && !game.result && game.actionSeat === 0 && scene.phase === 'playing') {
    renderActionBar(g, hit, scene);
  }
  // 0.8.7 观战实况镜像：只读牌桌，点空位带入筹码入座（下一手按盲位规则加入）
  if (spec && !game.result && scene.phase === 'playing') {
    W.text(g, specOpenCount > 0
      ? (scene.queueRank === 1 ? '观战中 · 轮到你了，点空位或机器人位带入入座'
        : '观战中 · 点空位或机器人位带入筹码入座，下一手加入')
      : (scene.queueRank > 0 ? ('观战中 · 牌桌已满，候位第 ' + scene.queueRank + ' 位，空位将优先通知')
        : '观战中 · 牌桌已满，点右上角「候位」排队等空位'), CX, 402, {
      size: theme.font.xs, color: (specOpenCount > 0 || scene.queueRank > 0) ? C.gold : C.goldDim, align: 'center'
    });
  }
  // 站起观战中的提示（不占行动栏位置：站起时本人已弃牌，行动栏本来就不显示）
  if (!spec && scene.sittingOut && !game.result && scene.phase === 'playing') {
    W.text(g, '观战中 · 右上角设置可坐下', CX, 300, {
      size: theme.font.xs, color: C.goldDim, align: 'center'
    });
  }
  // 0.8.5 中途入座：已坐下、等下一手转正（或本手落在小盲位顺延一手）
  const meP = (game.players || []).filter(p => p.seat === 0)[0];
  if (!spec && scene.mode === 'friend' && meP && meP.pendingJoin && !game.result && scene.phase === 'playing') {
    W.text(g, '已入座 · 等待下一手入座', CX, 300, {
      size: theme.font.xs, color: C.gold, align: 'center'
    });
  }
  if (scene.raiseOpen) {
    renderRaisePanel(g, hit, scene);
  }
  // 局级结算面板：phase==='result' 时显示在最上层（不要求 !game.result，
  // AI 桌 _onMatchEnd 可在 game.result 仍在场时进入 result 阶段）。
  if (scene.phase === 'result') renderSettlement(g, hit, scene);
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

/**
 * 加注金额与「点数字自定义」提示的横向布局（渲染与单测共用）。
 * 提示紧跟在金额的实际绘制宽度之后，并夹在右侧底牌左沿之前，避免大金额时叠字/压牌。
 */
function raiseAmountLayout(g, amount, panelX) {
  const amountX = panelX + 76;
  const maxRight = panelX + RAISE_PANEL.w - 16 - 64 - 8; // 右侧底牌左沿再留 8px
  const text = String(amount == null ? '' : amount);
  const measure = (str, font) => {
    if (!g || typeof g.measureText !== 'function') return 0;
    if (typeof g.save === 'function') g.save();
    g.font = font;
    const width = g.measureText(str).width || 0;
    if (typeof g.restore === 'function') g.restore();
    return width;
  };
  const rawAmountW = measure(text, `700 ${theme.font.xl}px ${theme.font.family}`)
    || text.length * theme.font.xl * 0.6;
  const hintW = measure('点数字自定义', `400 9px ${theme.font.family}`) || 54;
  const maxAmountW = Math.max(40, maxRight - 8 - hintW - amountX);
  const amountW = Math.min(rawAmountW, maxAmountW);
  const hintX = Math.min(amountX + amountW + 12, maxRight - hintW);
  return { amountX, amountW, hintX, hintW, maxRight };
}

function renderRaisePanel(g, hit, scene) {
  const legal = scene._legal ? scene._legal() : scene.game.legalActions(0);
  if (!legal) return;
  // 只压暗桌面区域（不压行动栏）：加注时弃牌/跟注仍可点，公共牌也还看得见
  g.save();
  g.fillStyle = 'rgba(4,10,8,0.55)';
  g.fillRect(0, 46, theme.DESIGN_W, 330);
  g.restore();
  // 面板 420×117，y 259..376：顶边让开底池胶囊（232..258，原来 248 会把底池切掉半行），
  // 底边停在行动栏（378）上沿。加注时底池/公共牌/四个动作按钮全都看得见，只有我自己的
  // 座位面板被面板接管（自己的牌搬到面板头部右侧）。
  // 选档行要放 6~7 档（翻前 BB 语言 / 翻后池比例语言），宽度必须给足 420。
  const x = CX - RAISE_PANEL.w / 2, y = RAISE_PANEL.y, w = RAISE_PANEL.w, h = RAISE_PANEL.h;
  W.panel(g, x, y, w, h, { fill: '#0c1d18', stroke: C.gold, lineWidth: 2 });
  // 我的底牌搬进面板头部右侧：面板盖住了我的座位面板，加注时也必须看得见自己的牌
  const meHole = (scene.game.players && scene.game.players[0] && scene.game.players[0].hole) || [];
  for (let k = 0; k < 2; k++) {
    if (meHole[k] === undefined) continue;
    W.card(g, x + w - 16 - 64 + k * 34, y + 6, 30, 40, P.cardToCode(meHole[k]));
  }
  // 标题行：加注至 + 当前金额（金额本身可点，直接唤起自定义输入）；下面一行最小/最大
  const amt = raiseAmountLayout(g, scene.raiseTo, x);
  W.text(g, '加注至', x + 16, y + 22, { size: theme.font.md, color: C.muted });
  W.text(g, String(scene.raiseTo), amt.amountX, y + 20, {
    size: theme.font.xl, weight: '700', color: C.gold, maxWidth: amt.amountW
  });
  // 点金额 = 自定义：提示按金额实际宽度跟随，热区覆盖金额与提示，不碰右侧底牌
  W.text(g, '点数字自定义', amt.hintX, y + 22, { size: 9, color: C.dim });
  const customX = amt.amountX - 10;
  hit.addHit(customX, y + 8, amt.hintX + amt.hintW + 4 - customX, 28,
    () => { if (scene.openCustomRaise) scene.openCustomRaise(); },
    { tag: 'raise:custom' });
  W.text(g, `最小 ${legal.minRaiseTo} · 最大 ${legal.maxRaiseTo}`, x + 16, y + 40, {
    size: theme.font.xs, color: C.dim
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
      x: innerX + i * (bw + gap), y: y + 48, w: bw, h: 24, label: p.t,
      fontSize: 9, variant: 'gold', onClick: () => scene.onPresetTap && scene.onPresetTap(p.k)
    });
  });

  // 第三行：±20 / 取消 / 确认加注（12+66+6+66+6+84+6+162+12 = 420）
  W.button(g, hit, {
    x: x + 12, y: y + 78, w: 66, h: 26, label: '− 20', fontSize: theme.font.sm,
    onClick: () => scene.setRaiseTo(scene.raiseTo - 20)
  });
  W.button(g, hit, {
    x: x + 84, y: y + 78, w: 66, h: 26, label: '+ 20', fontSize: theme.font.sm,
    onClick: () => scene.setRaiseTo(scene.raiseTo + 20)
  });
  W.button(g, hit, {
    x: x + 156, y: y + 78, w: 84, h: 26, label: '取消', fontSize: theme.font.sm,
    onClick: () => { scene.raiseOpen = false; }
  });
  W.button(g, hit, {
    x: x + 246, y: y + 78, w: 162, h: 26, label: '确认加注', fontSize: theme.font.sm,
    variant: 'primary', onClick: () => scene.act('raise', scene.raiseTo)
  });

  // 底部不再放「池 / 需跟注 / 池比」提示行：面板底边到 376、行动栏 378 起，
  // 那一行会被按钮压掉半截。池与需跟注在桌面上本来就有（底池胶囊 + 行动栏提示），
  // 加注时不需要重复一遍。
}

/**
 * 等待室是否把「我」拆成单独一行（纯规则，渲染与单测共用）。
 * 两列布局下「我」占满一行会多出一行，所以只在总数**奇数**（其余玩家偶数个、
 * 两列刚好排满）时才拆；总数偶数时并回网格，避免最后一行只剩半格。
 * @param {number} total 座位总数（含我）
 */
function waitSplitMyRow(total) {
  return total > 2 && total % 2 === 1;
}

function renderWaiting(g, hit, scene) {
  const positions = seatPositions(scene.seatCount);
  const x = CX - 210, y = 72, w = 420, h = 286;
  W.panel(g, x, y, w, h, { fill: 'rgba(10,24,20,0.96)', stroke: C.goldDim });
  W.text(g, '等待室', CX, y + 26, { size: theme.font.xl, weight: '700', color: C.gold, align: 'center' });

  if (scene.mode === 'friend') {
    W.text(g, '房号：' + (scene.room || '未连接') + '  ·  ' + scene.seatCount + ' 人桌'
      + (scene.sngMode ? '  ·  SNG 淘汰赛（' + tableFormat.fmtMinutes(scene.blindSec || 180) + '涨盲）' : ''),
      CX, y + 44, { size: theme.font.sm, color: C.muted, align: 'center' });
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
    // 空房提示：默认不加机器人，只有房主一人时明确告诉房主怎么补位
    // （放在房号行下方那一行，不挤座位列表；座位列表起始行固定在 y+112）
    const seated = (scene.waitSeats || [])
      .filter(s => s && (s.isBot || (s.occupied !== false && !s.empty))).length;
    if (scene.queueRank > 0) {
      W.text(g, scene.openSeatCount > 0
        ? ('轮到你了 · 点空位或机器人位带入入座（候位第 1 位）')
        : ('候位中 · 第 ' + scene.queueRank + ' 位' + (scene.queueTotal > 1 ? '（共 ' + scene.queueTotal + ' 人）' : '') + '，有空位优先通知'),
      CX, y + 58, { size: theme.font.xs, color: C.gold, align: 'center' });
    } else if (scene._spectating) {
      W.text(g, '观战中 · 点空位或机器人位带入筹码，下一手加入', CX, y + 58, {
        size: theme.font.xs, color: C.gold, align: 'center'
      });
    } else if (scene.host && scene.myRoomSeat < 0) {
      W.text(g, '点任意空位或机器人位可重新入座（仍主持本桌）', CX, y + 58, {
        size: theme.font.xs, color: C.goldDim, align: 'center'
      });
    } else if (scene.host && seated <= 1) {
      W.text(g, '空房：分享房号拉好友，或点「添加机器人」补位', CX, y + 58, {
        size: theme.font.xs, color: C.goldDim, align: 'center'
      });
    } else if (scene.host) {
      W.text(g, '点空位换座 · 点机器人位可顶替 · 点自己站起', CX, y + 58, {
        size: theme.font.xs, color: C.goldDim, align: 'center'
      });
    } else {
      W.text(g, scene.myRoomSeat >= 0 ? '点其他空位可换座 · 点自己可站起'
        : '点空位或机器人位入座，坐下后可准备',
      CX, y + 58, { size: theme.font.xs, color: C.goldDim, align: 'center' });
    }
  } else {
    W.text(g, scene.sngMode
      ? '固定 2000 筹码 · 起始 10/20（100BB） · ' + tableFormat.fmtMinutes(scene.blindSec || 180) + '涨盲'
      : `难度：${levelName(scene.level)} · 买入 1000 · 盲注 10/20`,
      CX, y + 54, { size: theme.font.sm, color: C.muted, align: 'center' });
  }

  const seats = (scene.waitSeats || []).filter(Boolean);
  // 自适应分区：
  //  - 其他玩家是**偶数**个（总数奇数，如 9 人桌）→ 我单独占一行、其余两列刚好满行；
  //  - 其他玩家是**奇数**个（总数偶数，如 8/6/2 人桌）→ 把我并回网格，总数偶数两列不留
  //    半行空位（原来那种「我空一行 + 第 8 个人孤零零占左半格」更难看），只把我那格描金区分。
  const mine = seats.filter(s => s.isMe)[0] || null;
  const others = seats.filter(s => !s.isMe);
  const splitMine = !!mine && waitSplitMyRow(seats.length);
  const cellH = 22;
  const listMinTop = scene.mode === 'friend' ? y + 100 : y + 70;
  const listMaxBottom = y + 228;   // 按钮上沿（y+236）再留 8px

  // 一格座位：空位/准备/机器人三态与「我」的金框金名，两种布局共用，保证口径一致
  const drawSeat = (s, sx, sy, w, h, isMine) => {
    W.panel(g, sx, sy, w, h, { radius: 6, fill: C.panelLight, stroke: isMine ? C.gold : null });
    W.text(g, isMine ? `${s.name || '你'}（我）` : (s.name || ''), sx + 10, sy + h / 2, {
      size: isMine ? theme.font.sm : theme.font.xs,
      weight: isMine ? '700' : null,
      color: isMine ? C.gold : C.text
    });
    // 兼容两种布局对象（_buildWaitSeats 带 empty、buildWaitLayout 带 occupied）
    const occupied = s.occupied !== undefined ? !!s.occupied : !s.empty;
    const ready = occupied && (s.ready || s.isMe);
    const clickable = !!scene.seatClickable && scene.seatClickable(s);
    const botTakeover = !!s.isBot && clickable;
    const canStand = occupied && !!s.isMe && scene.mode === 'friend'
      && scene.phase === 'waiting' && !scene._spectating;
    // 0.8.5：空位可点入座、点自己可站起（换座 = 直接点另一个空位）；
    // 0.8.6：房主同样可站起/换任意空位（主持权绑定 uid 不绑定座位）；
    // 0.8.7：机器人占位也可点顶替（等待室立即生效，对局中下一手接管）；
    // 牌局进行中观战态不注册「站起」，只开放空位/机器人位入座。
    const statusText = botTakeover ? '顶替机器人'
      : !occupied ? (clickable ? '点击入座' : '空位')
      : canStand ? '站起'
        : (s.isHost ? '主持' : (ready ? '已准备' : (s.isBot ? '机器人' : '等待中')));
    W.text(g, statusText, clickable ? sx + w / 2 : sx + w - 10, sy + h / 2, {
      size: theme.font.xs,
      color: (clickable || canStand) ? C.gold
        : (!occupied ? C.dim : (ready ? C.green : (s.isBot ? C.goldDim : C.dim))),
      align: clickable ? 'center' : 'right'
    });
    if (clickable) {
      hit.addHit(sx, sy, w, h, () => scene.pickSeat(s.seat), { tag: 'wait:seat:' + s.seat });
    } else if (canStand) {
      hit.addHit(sx, sy, w, h, () => scene.standUp(), { tag: 'wait:stand' });
    }
  };

  if (splitMine) {
    // 我这一行占满整宽（372），下面一条分隔线，其余两列 178 等宽
    const gridRows = Math.max(1, Math.ceil(others.length / 2));
    const rowStep = gridRows > 1 ? Math.min(24, Math.floor((86 - cellH) / (gridRows - 1))) : 0;
    // 整块（我 + 分隔线 + 网格）在「副标题下沿 ~ 按钮上沿」之间垂直居中：
    // 硬编码起点会让 9 人桌内容贴着顶端、下方空一大块，看着像没排完。
    const blockH = 40 + (gridRows - 1) * rowStep + cellH;
    const listTop = listMinTop + Math.max(0, Math.floor((listMaxBottom - listMinTop - blockH) / 2));
    drawSeat(mine, x + 24, listTop, 372, 26, true);
    W.divider(g, x + 24, listTop + 32, 372, C.goldDim);
    others.forEach((s, i) => {
      drawSeat(s, x + 24 + (i % 2) * 194, listTop + 40 + Math.floor(i / 2) * rowStep, 178, cellH, false);
    });
  } else {
    // 并回单一网格：总数偶数，两列刚好排满；「我」在最前面那格（座位 0）
    const rows = Math.max(1, Math.ceil(seats.length / 2));
    const rowStep = rows > 1 ? Math.min(24, Math.floor((128 - cellH) / (rows - 1))) : 0;
    const blockH = (rows - 1) * rowStep + cellH;
    const listTop = listMinTop + Math.max(0, Math.floor((listMaxBottom - listMinTop - blockH) / 2));
    seats.forEach((s, i) => {
      drawSeat(s, x + 24 + (i % 2) * 194, listTop + Math.floor(i / 2) * rowStep, 178, cellH, !!s.isMe);
    });
  }

  if (scene.mode === 'friend') {
    if (scene.myRoomSeat < 0 && scene.queueRank > 0) {
      W.button(g, hit, {
        x: x + 40, y: y + 236, w: 150, h: 34, label: '取消排队', variant: 'ghost',
        onClick: () => scene.toggleQueue && scene.toggleQueue()
      });
    } else if (scene.myRoomSeat < 0 && scene.openSeatCount === 0 && scene.toggleQueue) {
      W.button(g, hit, {
        x: x + 40, y: y + 236, w: 150, h: 34, label: '排队候位', variant: 'gold',
        onClick: () => scene.toggleQueue()
      });
    } else if (scene._spectating) {
      // 牌局进行中观战：未入座不能准备，先点空位带入筹码入座
      W.button(g, hit, {
        x: x + 40, y: y + 236, w: 150, h: 34, label: '先选空位入座', disabled: true
      });
    } else {
      W.button(g, hit, {
        x: x + 40, y: y + 236, w: 150, h: 34,
        label: scene.host ? '开始牌局' : (scene.ready ? '取消准备' : '准备'),
        variant: scene.host ? 'primary' : 'gold', onClick: () => scene.startFriendGame()
      });
    }
    W.button(g, hit, {
      x: x + 230, y: y + 236, w: 150, h: 34, label: '离开房间', variant: 'danger',
      onClick: () => scene.leaveRoom()
    });
  } else {
    W.button(g, hit, {
      x: CX - 80, y: y + 236, w: 160, h: 34, label: '开始游戏', variant: 'primary',
      onClick: () => scene.startGame()
    });
  }
}
module.exports = {
  renderTable, seatPositions, seatBoxes, levelName, livePotLayers,
  actionTags, actionTagEntries, flashPhase, FLASH_MS, SEAT, BOARD,
  oppCardLayout, actionPillRect, feltBand, RAISE_PANEL, waitSplitMyRow, raiseAmountLayout,
  handSettlementLayout, fmtHandNet, fitText, blindTagRect, BLIND_TAG_R
};
