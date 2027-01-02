'use strict';

/**
 * 好友房「权威端接管」的座位反映射（0.8.4）
 *
 * 背景：房主端引擎按房间座位号建 0..seatCount-1，广播的 snapshot 里 seat 就是
 * 房间座位号；好友端 loadSnapshot(snap, myRoomSeat) 会把「我」压到本地 0 号位，
 * 其余按房间座位升序排 1..N（渲染层与输入层硬编码「本地 0 = 我」）。
 *
 * 房主离场后由某位好友接管发牌：他手上的 game 是**镜像重映射过**的，不能改回
 * 房间座位号（否则 UI 会把别人画成自己）。所以接管者保留本地座位，只在
 * 「广播出去」和「消化云端行」两侧做一层反映射：
 *   local → room  广播快照 / legal / 结算单 / 机器人座位
 *   room  → local 好友上行动作 / 在线真人座位同步
 *
 * 本文件全是纯函数，不碰云、不碰场景对象，便于单测覆盖全部座位字段。
 */

/**
 * 由「最后一张权威快照 + 我的房间座位」重建与引擎 loadSnapshot 完全同构的映射。
 * 同构是关键：本地 game 的每个座位号必须能在 localToRoom 里找回房间座位号。
 * @returns {{roomToLocal: Object, localToRoom: Object}|null}
 */
function buildSeatMap(snap, myRoomSeat) {
  if (!snap || !Array.isArray(snap.players)) return null;
  const roomToLocal = {};
  const localToRoom = {};
  const roomSeats = snap.players.map(p => Number(p.seat))
    .filter(s => Number.isFinite(s) && s >= 0)
    .sort((a, b) => a - b);
  let nextLocal = 1;
  roomSeats.forEach(s => {
    const local = (s === Number(myRoomSeat)) ? 0 : nextLocal++;
    roomToLocal[s] = local;
    localToRoom[local] = s;
  });
  return { roomToLocal, localToRoom };
}

/**
 * 全房间座位 0..seatCount-1 的本地↔房间映射：本地 0 = myRoomSeat，其余按房间座位升序。
 * 0.8.6 起原生房主（以及迁移后的权威端）也可以站起 / 换到任意空位，故其本地引擎
 * （「我=本地 0」）与房间座位号不再恒等，统一走与 loadSnapshot 同构的映射。
 */
function buildFullSeatMap(myRoomSeat, seatCount) {
  const players = [];
  for (let s = 0; s < Number(seatCount); s++) players.push({ seat: s });
  return buildSeatMap({ players }, myRoomSeat);
}

/**
 * 权威端换座：把「我」（本地 0）锚定的房间座位改绑到 newRoomSeat。
 * 仅交换本地 0 与 newRoomSeat 当前所属的本地座位，其他玩家的本地↔房间关系不变；
 * 前提 newRoomSeat 当前是空位（服务端 poker_take_seat 已用座位锁 CAS 保证），
 * 所以不会挤动在局玩家的座位、筹码或底牌。
 */
function rebindHostSeat(map, newRoomSeat) {
  if (!map || !map.localToRoom || !map.roomToLocal) return map;
  const want = Number(newRoomSeat);
  const l2 = toLocalSeat(want, map);
  if (l2 < 0 || l2 === 0) return map;
  const old = map.localToRoom[0];
  const localToRoom = Object.assign({}, map.localToRoom);
  localToRoom[0] = want;
  localToRoom[l2] = old;
  const roomToLocal = {};
  Object.keys(localToRoom).forEach(k => { roomToLocal[localToRoom[k]] = Number(k); });
  return { roomToLocal, localToRoom };
}

/**
 * 权威端站起观战期间：本地 0 锚定的房间座位若被别的在线真人/机器人占走，
 * 把它与另一个空房间座位交换，保证本地 0 永远锚在空位上、在局玩家映射不变。
 */
function rebindEmptyAnchor(map, occupiedRoomSeats, seatCount) {
  if (!map || !map.localToRoom) return map;
  const occ = {};
  (occupiedRoomSeats || []).forEach(s => { occ[Number(s)] = true; });
  const anchor = map.localToRoom[0];
  if (!occ[anchor]) return map;
  for (let s = 0; s < Number(seatCount); s++) {
    if (occ[s]) continue;
    const l = toLocalSeat(s, map);
    if (l > 0) return rebindHostSeat(map, s);
  }
  return map;
}

function toRoomSeat(seat, map) {
  if (seat === undefined || seat === null || seat < 0) return -1;
  const m = map && map.localToRoom;
  if (!m) return Number(seat);                 // 非接管端：本地座位即房间座位
  const r = m[Number(seat)];
  return r === undefined ? -1 : r;
}

function toLocalSeat(seat, map) {
  if (seat === undefined || seat === null || seat < 0) return -1;
  const m = map && map.roomToLocal;
  if (!m) return Number(seat);
  const l = m[Number(seat)];
  return l === undefined ? -1 : l;
}

/** 日志文本里的「座位N / 座位N、M」按本地 → 房间口径改写（未知座位原样保留） */
function toRoomLogText(text, map) {
  if (!map) return String(text == null ? '' : text);
  return String(text == null ? '' : text).replace(/座位(\d+(?:、\d+)*)/g, (m, digits) =>
    '座位' + digits.split('、').map(n => {
      const r = toRoomSeat(Number(n), map);
      return r >= 0 ? String(r) : n;
    }).join('、'));
}

function mapKeys(obj, fn) {
  const out = {};
  if (!obj || typeof obj !== 'object') return out;
  Object.keys(obj).forEach(k => { out[fn(k)] = obj[k]; });
  return out;
}

/**
 * 把本地镜像 game.snapshot() 反映射成「房间座位号」快照，供其他好友镜像。
 * 所有带座位语义的字段都必须走这里，漏一个就会出现「牌贴错人 / 行动者错位」。
 */
function toRoomSnapshot(snap, map) {
  if (!snap) return snap;
  if (!map) return snap;
  const L = s => toRoomSeat(s, map);
  const out = Object.assign({}, snap);
  out.players = (snap.players || []).map(p => Object.assign({}, p, { seat: L(p.seat) }));
  ['actionSeat', 'dealerSeat', 'sbSeat', 'bbSeat'].forEach(k => {
    if (snap[k] !== undefined) out[k] = L(snap[k]);
  });
  if (Array.isArray(snap.pots)) {
    out.pots = snap.pots.map(p => Object.assign({}, p, {
      eligible: (p.eligible || []).map(L)
    }));
  }
  if (snap.result) {
    const r = snap.result;
    out.result = Object.assign({}, r, {
      winners: (r.winners || []).map(L),
      awards: (r.awards || []).map(a => Object.assign({}, a, { seat: L(a.seat) }))
    });
    if (r.evals) out.result.evals = mapKeys(r.evals, k => L(Number(k)));
  }
  if (snap.reveal) out.reveal = mapKeys(snap.reveal, k => L(Number(k)));
  if (Array.isArray(snap.log)) {
    out.log = snap.log.map(e => (e && typeof e === 'object' && !Array.isArray(e))
      ? Object.assign({}, e, { text: toRoomLogText(e.text, map) })
      : toRoomLogText(e, map));
  }
  return out;
}

/** 房主下发的 legal（给镜像端判断「轮到我了」）也带 seat，需同步反映射 */
function toRoomLegal(legal, map) {
  if (!legal || !map) return legal;
  return Object.assign({}, legal, { seat: toRoomSeat(legal.seat, map) });
}

/** 按本地座位生成的逐座结算单 → 按房间座位号（好友端据此取自己那份） */
function toRoomSummaryBySeat(summary, map) {
  if (!summary || !map) return summary;
  const out = {};
  Object.keys(summary).forEach(k => {
    const roomSeat = toRoomSeat(Number(k), map);
    const row = summary[k];
    out[roomSeat] = (row && typeof row === 'object')
      ? Object.assign({}, row, { seat: roomSeat }) : row;
  });
  return out;
}

/** 按本地座位记录的 SNG 名次表 → 按房间座位号（随广播迁移） */
function toRoomSngPlaces(places, map) {
  if (!places || !map) return places;
  const out = {};
  Object.keys(places).forEach(k => { out[toRoomSeat(Number(k), map)] = places[k]; });
  return out;
}

/** 房间座位号的 SNG 名次表 → 本地座位号（接管者恢复用） */
function toLocalSngPlaces(places, map) {
  if (!places || !map) return places;
  const out = {};
  Object.keys(places).forEach(k => {
    const l = toLocalSeat(Number(k), map);
    if (l >= 0) out[l] = places[k];
  });
  return out;
}

/** 等待室机器人座位（本地 1..bots）→ 房间座位号 */
function toRoomWaitState(wst, map) {
  if (!wst || !map) return wst;
  return Object.assign({}, wst, {
    seats: (wst.seats || []).map(s => Object.assign({}, s, { seat: toRoomSeat(s.seat, map) }))
  });
}

module.exports = {
  buildSeatMap, buildFullSeatMap, rebindHostSeat, rebindEmptyAnchor,
  toRoomSeat, toLocalSeat, toRoomLogText,
  toRoomSnapshot, toRoomLegal, toRoomSummaryBySeat,
  toRoomSngPlaces, toLocalSngPlaces, toRoomWaitState
};
