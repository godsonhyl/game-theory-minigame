'use strict';

/** 牌桌几何常量、座位盒与缓存工具（渲染子模块共享） */
const theme = require('../runtime/theme');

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

/**
 * 庄位/盲注标记圆钮（D / SB / BB）的统一锚点。
 * 旧版我的标记用 W.pill 接在名字后面，会直接压在面板右侧第一张底牌上；
 * 对手标记放面板右下角又贴着筹码数字。现在两端统一放「面板左下角」：
 *   - 对手：头像下方、名字/筹码文字（x+32 起）左侧，且远离悬浮底牌（面板上方）
 *   - 我：头像下方、名字/筹码文字（x+46 起）左侧，远离面板内右侧两张底牌（x+98 起）
 * 抽成纯函数供渲染与几何断言共用；改尺寸必须同步 tests 的 blindTagRect 断言。
 */
const BLIND_TAG_R = 9;
function blindTagRect(pos, isMe) {
  const w = isMe ? SEAT.meW : SEAT.oppW;
  const h = isMe ? SEAT.meH : SEAT.oppH;
  const x = pos.x - w / 2, y = pos.y - h / 2;
  const cx = x + (isMe ? 24 : 13);
  // 与头像下沿留 1~2px 间隙（浮点座位锚点下，紧贴会被判成 1e-14 级相交）
  const cy = y + h - (isMe ? 10 : 9);
  return {
    x: cx - BLIND_TAG_R, y: cy - BLIND_TAG_R,
    w: BLIND_TAG_R * 2, h: BLIND_TAG_R * 2,
    cx, cy, r: BLIND_TAG_R
  };
}

/** 加注面板外框（渲染与测试共用）：压在底池/公共牌之下、行动栏之上。 */
const RAISE_PANEL = { w: 420, h: 117, y: 259 };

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

function levelName(level) {
  return { rookie: '新手', advanced: '进阶', expert: '高手' }[level] || '进阶';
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

module.exports = {
  C,
  CX,
  CY,
  RX,
  RY,
  SEAT,
  BOARD,
  FELT,
  RAISE_PANEL,
  BLIND_TAG_R,
  blindTagRect,
  seatBoxes,
  seatPositions,
  feltBand,
  actionPillRect,
  feltGradient,
  levelName,
  fmtHandNet,
  fitText
};
