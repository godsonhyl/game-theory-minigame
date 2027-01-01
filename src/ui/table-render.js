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
const tableView = require('../../logic/utils/table-view');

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
  meCardW: 32, meCardH: 44,
  cardTuck: 10 // 对手牌被面板遮住的高度（越大牌越「插进牌座」，面板区越干净）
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

/** 牌桌椭圆（只看横向可用宽度就够了：标签/注码都按「这一行的桌面边界」让位）。 */
const FELT = { rx: 372, ry: 168 };

/** 该行桌面（椭圆）左右可用边界，留 4px 内缩 */
function feltBand(y) {
  const t = Math.max(0, 1 - Math.pow((y - CY) / FELT.ry, 2));
  const half = FELT.rx * Math.sqrt(t);
  return { left: CX - half + 4, right: CX + half - 4 };
}

/**
 * 动作标签（跟注/加注/弃牌…）的挂位。三种候选按优先级挑第一个不越界的：
 *   1) 面板外侧同一行——右半区挂面板右、左半区（含我）挂面板左，和走径向的注码分处两侧；
 *   2) 面板下沿居中（跨底边 8px）——侧面中间那两个座位外侧已经没有桌面了（面板本身贴着桌沿），
 *      挂到桌外会像漂浮的贴纸，改成压在面板底边上、落在桌面上；
 *   3) 面板上沿居中——极少数情况（下沿正中撞公共牌列）兜底。
 * 抽成纯函数是为了让 tests 能直接断言几何，而不是靠人眼看截图。
 */
function actionPillRect(pos, isMe, lw) {
  const w = isMe ? SEAT.meW : SEAT.oppW;
  const h = isMe ? SEAT.meH : SEAT.oppH;
  const ph = 17;
  const x = pos.x - w / 2;
  // 标签实际占 pos.y-16..pos.y+1，取它自己的中线所在行的桌面宽度（比座位锚点那行更窄）
  const band = feltBand(pos.y - 7);
  const outwardRight = !isMe && pos.x > CX + 20;
  // 1) 外侧同一行；横向富余不够时先夹进桌面边界（最多贴面板边 14px，看着像挂在面板上）
  const lx1 = outwardRight ? x + w + 6 : x - 6 - lw;
  const bc = Math.max(band.left, Math.min(band.right - lw, lx1));
  const overlapPanel = outwardRight ? (x + w) - bc : (bc + lw) - x;
  if (overlapPanel <= 14) return { x: bc, y: pos.y - 16, w: lw, h: ph };
  // 2) 面板下沿居中（面板整个贴着桌沿的侧面座位走这条）
  const cx2 = Math.max(6, Math.min(theme.DESIGN_W - lw - 6, pos.x - lw / 2));
  const ly2 = pos.y + h / 2 - 8;
  const boardL = CX - 148, boardR = CX + 148;
  const hitsBoard = cx2 + lw > boardL && cx2 < boardR &&
    ly2 < BOARD.y + BOARD.h + 16 && ly2 + ph > BOARD.y - 10;
  if (!hitsBoard && ly2 + ph <= 374) return { x: cx2, y: ly2, w: lw, h: ph };
  // 3) 面板上沿居中
  return { x: cx2, y: pos.y - h / 2 - ph + 8, w: lw, h: ph };
}

/** 加注面板外框（渲染与测试共用）：压在底池/公共牌之下、行动栏之上。 */
const RAISE_PANEL = { w: 420, h: 117, y: 259 };

/**
 * 好友房空位：只画一个虚线感（低透明度描边）的空座位槽 + 「空位」字，
 * 不挂名字/筹码/倒计时/长按，避免空椅子看着像在座玩家。
 */
function drawEmptySeat(g, pos) {
  const w = 84, h = 34;
  const x = pos.x - w / 2, y = pos.y - h / 2;
  g.save();
  g.globalAlpha = 0.55;
  W.roundRect(g, x, y, w, h, 10, 'rgba(8,20,16,0.42)', 'rgba(214,178,104,0.30)', 1);
  g.restore();
  W.text(g, '空位', pos.x, pos.y + 4, {
    size: theme.font.xs, color: 'rgba(214,178,104,0.55)', align: 'center'
  });
}

/**
 * 牌桌底径向渐变按 ctx 缓存：底色/半径是静态的，每帧重建 + 3 次 addColorStop
 * 纯属浪费（Canvas 渐变对象与创建它的 context 绑定，所以用 WeakMap 按 ctx 存；
 * 拿不到/创建失败时返回 null，调用方退化为纯色兜底）。
 */
const feltGradCache = typeof WeakMap === 'function' ? new WeakMap() : null;
function feltGradient(g) {
  if (!feltGradCache) return null;
  try {
    let grad = feltGradCache.get(g);
    if (!grad) {
      grad = g.createRadialGradient(CX, CY - 20, 20, CX, CY, 380);
      grad.addColorStop(0, C.feltInner);
      grad.addColorStop(0.7, C.felt);
      grad.addColorStop(1, C.feltEdge);
      feltGradCache.set(g, grad);
    }
    return grad;
  } catch (e) { return null; }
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
  game.players.forEach((p) => {
    const pos = positions[p.seat] || positions[0];
    const isMe = p.seat === 0;
    const w = isMe ? SEAT.meW : SEAT.oppW;
    const h = isMe ? SEAT.meH : SEAT.oppH;
    const x = pos.x - w / 2;
    const y = pos.y - h / 2;
    const rise = isMe ? 0 : SEAT.oppCardH - SEAT.cardTuck;
    const active = game.actionSeat === p.seat && !game.result;
    const winner = game.result && game.result.winners && game.result.winners.indexOf(p.seat) >= 0;

    // 好友房空位（房主没加机器人的座位）：画淡描边空座槽就跳过，
    // 免得空椅子被当成在座玩家去长按看读数。
    if (!isMe && scene.mode === 'friend' && p.sittingOut) {
      drawEmptySeat(g, pos);
      return;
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
    // 对手的牌先画：面板随后盖住牌底 8px，形成「牌插在牌座里」的层次
    if (!isMe && hole.length) {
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

    // ── 动作标签：本手最后动作（下注/加注/跟注/过牌/全下/弃牌）挂在面板外侧 ──
    // 行动中的座位靠金框 + 倒计时，不再重复挂标签。这里先算出挂位，注码要让着它。
    const sceneTag = scene.lastAction && scene.lastAction[p.seat];
    const label = (tags[p.seat] && tags[p.seat].label) ||
      (sceneTag && sceneTag !== '行动中' ? sceneTag : '') ||
      (p.folded ? '弃牌' : '');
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
  if (!game.result && game.actionSeat === 0 && scene.phase === 'playing') {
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
  // 局级结算面板：phase==='result' 时显示在最上层（不要求 !game.result，
  // AI 桌 _onMatchEnd 可在 game.result 仍在场时进入 result 阶段）。
  if (scene.phase === 'result') renderSettlement(g, hit, scene);
}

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

/** 盈亏文案：正数带 +，负数原样带 -，零显示 0 */
function fmtHandNet(n) {
  const v = Number(n) || 0;
  return v > 0 ? '+' + v : String(v);
}

/**
 * 单行文本超宽时按省略号截断（替代 fillText 的 maxWidth——那会把字横向压扁，
 * 长昵称在结算单里变成「挤成一团」）。结果按 文案/字号/字重/宽度 记忆化，结算单
 * 每帧最多量 9 行且通常全部命中缓存；量不了（无 measureText 的宿主）原样返回。
 */
const fitTextCache = new Map();
function fitText(g, str, maxWidth, size, weight) {
  const s = String(str == null ? '' : str);
  const w = weight || '400';
  const key = size + '|' + w + '|' + maxWidth + '|' + s;
  const hit = fitTextCache.get(key);
  if (hit !== undefined) return hit;
  let out = s;
  try {
    if (s && g && typeof g.measureText === 'function') {
      const prevFont = g.font;
      g.font = `${w} ${size}px ${theme.font.family}`;
      if (g.measureText(s).width > maxWidth) {
        let n = s.length;
        while (n > 1 && g.measureText(s.slice(0, n) + '…').width > maxWidth) n--;
        out = s.slice(0, n) + '…';
      }
      g.font = prevFont;
    }
  } catch (e) { out = s; }
  if (fitTextCache.size > 400) fitTextCache.clear();
  fitTextCache.set(key, out);
  return out;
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
  const data = tableView.handSettlement(game, { revealMucked });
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
    if (scene.host && seated <= 1) {
      W.text(g, '空房：分享房号拉好友，或点「添加机器人」补位', CX, y + 58, {
        size: theme.font.xs, color: C.goldDim, align: 'center'
      });
    }
  } else {
    W.text(g, scene.sngMode
      ? '固定 2000 筹码 · ' + tableFormat.fmtMinutes(scene.blindSec || 180) + '涨盲 · 最后存活夺冠'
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
    const statusText = !occupied ? '空位'
      : (ready ? '已准备' : (s.isBot ? '机器人' : '等待中'));
    W.text(g, statusText, sx + w - 10, sy + h / 2, {
      size: theme.font.xs,
      color: !occupied ? C.dim : (ready ? C.green : (s.isBot ? C.goldDim : C.dim)),
      align: 'right'
    });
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
    W.button(g, hit, {
      x: x + 40, y: y + 236, w: 150, h: 34,
      label: scene.host ? '开始牌局' : (scene.ready ? '取消准备' : '准备'),
      variant: scene.host ? 'primary' : 'gold', onClick: () => scene.startFriendGame()
    });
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

/** 顶部副标题：手数 / 街面 / 盲注 / 涨盲倒计时（房主端）/ 好友房剩余时长 */
function tableSubtitle(scene) {
  if (scene.phase === 'waiting') {
    if (scene.mode === 'friend') {
      return '房间 ' + (scene.room || '') + ' · ' + (scene.sngMode ? 'SNG 淘汰赛' : '普通玩法') + ' · 等待入座';
    }
    return '等待开局';
  }
  const game = scene.game;
  if (!game) return '';
  const parts = [
    '第 ' + game.handNo + ' 手',
    P.STREET_CN[game.street] || '',
    '盲注 ' + game.sb + '/' + game.bb
  ];
  // 涨盲提示：房主端（权威端）给倒计时，好友镜像端只报间隔——镜像端的
  // sngBlindAt 是本地进房时刻，跟房主不同步，倒计时会越走越偏。
  if (scene.sngMode && scene.blindSec > 0) {
    if (scene.remoteMode) {
      parts.push('每 ' + tableFormat.fmtMinutes(scene.blindSec) + ' 涨盲');
    } else {
      const left = Math.max(0, Math.ceil((scene.sngBlindAt + scene.blindSec * 1000 - Date.now()) / 1000));
      parts.push('涨盲 ' + Math.floor(left / 60) + ':' + (left % 60 < 10 ? '0' : '') + (left % 60));
    }
  }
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
  // 引擎日志里「不足额全下」是另一个独立的动作标签（短码全下不重开加注权），
  // 必须在「全下」前匹配，否则正则交替分支按顺序匹配会先吃掉「全下」二字、
  // 把「不足额全下」拆错（label 仍是「全下」丢失语义）。
  const re = /^座位(\d+)\s+\S+\s+(弃牌|过牌|跟注|不足额全下|全下|下注|加注)/;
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
  '下注': 'gold', '加注': 'gold', '全下': 'orange',
  // 不足额全下（短码全下不重开加注权）：按强动作着色，区别于纯全下的橙色更强。
  '不足额全下': 'orange'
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
  const x = 12, w = 208, bottom = 418, inner = w - 20, lh = 19;
  const size = theme.font.xs;
  // 从最新一条往下排，总共最多 3 行：摊牌行（含 5 张最佳牌）常超宽，
  // 宁可折行也不要用 canvas 的 maxWidth 水平压缩——字被挤扁比换行难看得多。
  const picked = [];
  let rows = 0;
  for (let i = log.length - 1; i >= 0 && rows < 3; i--) {
    const str = '· ' + String(log[i].text);
    const need = wrapRows(g, str, size, inner);
    const use = Math.max(1, Math.min(need, 3 - rows));
    picked.push({ e: log[i], str: str, lines: use });
    rows += use;
  }
  picked.reverse();   // 画的时候旧的在上、新的在下
  const h = 12 + rows * lh;
  const y = bottom - h;
  W.panel(g, x, y, w, h, { radius: 8, fill: 'rgba(8,18,15,0.72)', stroke: 'rgba(42,86,70,0.75)' });
  let cy = y + 15;
  picked.forEach((p, i) => {
    const newest = i === picked.length - 1;
    W.wrapText(g, p.str, x + 10, cy, inner, lh, {
      size: size, maxLines: p.lines,
      color: p.e.kind === 'win' ? C.green : (newest ? C.text : C.muted)
    });
    cy += p.lines * lh;
  });
}

/** 只算折几行（不画）：给日志面板定高度用 */
function wrapRows(g, str, size, maxWidth) {
  g.save();
  g.font = `400 ${size}px ${theme.font.family}`;
  let n = 1, line = '';
  Array.from(String(str)).forEach(ch => {
    const next = line + ch;
    if (g.measureText(next).width > maxWidth && line) { n++; line = ch; } else { line = next; }
  });
  g.restore();
  return n;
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
  renderTable, seatPositions, seatBoxes, levelName, livePotLayers,
  actionTags, actionTagEntries, flashPhase, FLASH_MS, SEAT, BOARD,
  oppCardLayout, actionPillRect, feltBand, RAISE_PANEL, waitSplitMyRow, raiseAmountLayout,
  handSettlementLayout, fmtHandNet, fitText
};