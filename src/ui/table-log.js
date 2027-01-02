'use strict';

/** 动作标签、底池层级与手牌日志 */
const theme = require('../runtime/theme');
const W = require('./widgets');
const P = require('../../logic/core/poker-core.js');
const tableFormat = require('../../logic/utils/table-format');
const { C, CX } = require('./table-layout');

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
      return '房间 ' + (scene.room || '') + ' · ' + (scene.sngMode ? 'SNG 淘汰赛' : '普通玩法')
        + (scene._spectating ? ' · 观战中' : ' · 等待入座');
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
  if (scene.spectatorMirror) parts.unshift('观战中');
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
 * 牌局动态：底部左侧一条窄条（折叠 3 行 / 展开 12 行历史）。
 * 旧版是一块 190×112 的不透明面板，压在牌桌椭圆和左下座位上，既挡牌又看不清。
 * 折叠态保持窄条，点右上角「展开」切成半透明历史面板，解决「刚才谁加注了多少」
 * 查不到的问题（docs/review-2026-12-30-minigame.md 的待办）。
 * hit 可选：不传时只画不注册命中（旧调用点/离线录制器兼容）。
 */
const LOG_MAX_ROWS = 12;
const LOG_COLLAPSE_ROWS = 3;

function renderLog(g, scene, hit) {
  const log = (scene.game && scene.game.log) || [];
  if (!log.length) return;
  const expanded = !!scene.logExpanded;
  const x = 12, w = expanded ? 300 : 208, bottom = 418, inner = w - 20, lh = 19;
  const maxRows = expanded ? LOG_MAX_ROWS : LOG_COLLAPSE_ROWS;
  const size = theme.font.xs;
  // 从最新一条往下排：摊牌行（含 5 张最佳牌）常超宽，宁可折行也不要用
  // canvas 的 maxWidth 水平压缩——字被挤扁比换行难看得多。
  const picked = [];
  let rows = 0;
  for (let i = log.length - 1; i >= 0 && rows < maxRows; i--) {
    const str = '· ' + String(log[i].text);
    const need = wrapRows(g, str, size, inner);
    const use = Math.max(1, Math.min(need, maxRows - rows));
    picked.push({ e: log[i], str: str, lines: use });
    rows += use;
  }
  picked.reverse();   // 画的时候旧的在上、新的在下
  // 顶部 16px 是标题带（标题 + 展开按钮），日志正文从其下开始，长行折行不会顶到按钮。
  const headH = 16;
  const h = headH + 8 + rows * lh;
  const y = bottom - h;
  W.panel(g, x, y, w, h, {
    radius: 8,
    fill: expanded ? 'rgba(8,18,15,0.90)' : 'rgba(8,18,15,0.72)',
    stroke: 'rgba(42,86,70,0.75)'
  });
  W.text(g, expanded ? '牌局动态 · 最近 ' + picked.length + ' 条' : '牌局动态',
    x + 10, y + headH / 2, { size: 9, color: C.dim });
  let cy = y + headH + 12;
  picked.forEach((p, i) => {
    const newest = i === picked.length - 1;
    W.wrapText(g, p.str, x + 10, cy, inner, lh, {
      size: size, maxLines: p.lines,
      color: p.e.kind === 'win' ? C.green : (newest ? C.text : C.muted)
    });
    cy += p.lines * lh;
  });
  // 展开/收起按钮：贴在面板右上角。命中区在 renderTable 中早于结算单的
  // settle:skip 注册，所以结算单弹出时点这里会按「跳过下一手」处理，不会误展开。
  const bw = 36, bh = 14, bx = x + w - bw - 6, by = y + 1;
  W.roundRect(g, bx, by, bw, bh, 4,
    expanded ? 'rgba(232,188,106,0.18)' : 'rgba(255,255,255,0.05)', 'rgba(214,178,104,0.35)', 1);
  W.text(g, expanded ? '收起' : '展开', bx + bw / 2, by + bh / 2, {
    size: 9, color: expanded ? C.gold : C.muted, align: 'center'
  });
  if (hit) {
    hit.addHit(bx, by, bw, bh, () => { scene.logExpanded = !scene.logExpanded; },
      { tag: 'log:toggle' });
  }
}

/**
 * 只算折几行（不画）：给日志面板定高度用。
 * 每帧对最近 3 条逐字符 measureText 是热路径，按 文本/字号/宽度 记忆化；
 * 字体族固定 theme.font.family，故不入 key。上限 600 条，够了就清空防内存增长。
 */
const wrapRowsCache = new Map();
const WRAP_CACHE_MAX = 600;

function wrapRows(g, str, size, maxWidth) {
  const s = String(str);
  const key = s + '\u0000' + size + '\u0000' + maxWidth;
  const hit = wrapRowsCache.get(key);
  if (hit !== undefined) return hit;
  g.save();
  g.font = `400 ${size}px ${theme.font.family}`;
  let n = 1, line = '';
  Array.from(s).forEach(ch => {
    const next = line + ch;
    if (g.measureText(next).width > maxWidth && line) { n++; line = ch; } else { line = next; }
  });
  g.restore();
  if (wrapRowsCache.size >= WRAP_CACHE_MAX) wrapRowsCache.clear();
  wrapRowsCache.set(key, n);
  return n;
}

module.exports = {
  FLASH_MS,
  FLASH_FUTURE_TOL,
  ACTION_TONE,
  flashPhase,
  actionColor,
  chipAt,
  nameWidth,
  layoutChips,
  livePotLayers,
  tableSubtitle,
  actionTagEntries,
  actionTags,
  renderLog,
  LOG_MAX_ROWS,
  LOG_COLLAPSE_ROWS,
  wrapRows
};
