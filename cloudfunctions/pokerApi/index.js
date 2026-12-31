/**
 * 云函数 pokerApi —— 「概率与博弈」小游戏后端（微信云开发，复用 condemned-mite 环境）
 *
 * 结构：单个云函数按 action 分发
 *   - action = 'login' / 'whoami'：返回调用方 openid（跨账号环境共享下取 FROM_OPENID）
 *   - action = 'db'：给客户端 cloud.js 的轻量查询构造器用（select/insert/update/delete），
 *                    服务端强制 owner_id = 调用方 openid，并复刻 004 触发器（is_host 由房间 owner 决定）
 *   - action = 'rpc'：复刻原 PostgreSQL 的 10 个 poker_* rpc（房卡/战绩/建房/复盘/房间保留）
 *
 * 集合：poker_profiles / poker_records / poker_rooms / poker_room_seats /
 *       poker_card_ledger / poker_hand_replays（pgdoc：文档 API 由 PostgreSQL 承载）
 */
const cloud = require('wx-server-sdk');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

const ALLOWED_APPIDS = ['wxab8e179de884e6b6'];

const C = {
  profile: 'poker_profiles',
  record: 'poker_records',
  room: 'poker_rooms',
  seat: 'poker_room_seats',
  ledger: 'poker_card_ledger',
  replay: 'poker_hand_replays'
};

function nowIso() { return new Date().toISOString(); }
function addDaysIso(days) { return new Date(Date.now() + days * 24 * 3600 * 1000).toISOString(); }
/** 北京时间日期 YYYY-MM-DD（每日领卡幂等键 daily:<date>） */
function beijingDate() {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  const p = n => (n < 10 ? '0' : '') + n;
  return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate());
}
function same(a, b) {
  if (a === b) return true;
  if (a == null || b == null) return false;
  if (typeof a === 'number' || typeof b === 'number') return Number(a) === Number(b);
  return String(a) === String(b);
}

/* ---------------- 基础读写 ---------------- */

async function getAll(coll, where) {
  const r = await db.collection(coll).where(where || {}).limit(1000).get();
  return r.data || [];
}

async function findOne(coll, where) {
  const rows = await getAll(coll, where);
  return rows[0] || null;
}

function applyFilters(rows, filters) {
  let out = rows;
  (filters || []).forEach(f => {
    if (!f) return;
    if (f.op === 'eq') out = out.filter(r => same(r[f.k], f.v));
    else if (f.op === 'neq') out = out.filter(r => !same(r[f.k], f.v));
    else if (f.op === 'lt') out = out.filter(r => r[f.k] !== undefined && r[f.k] !== null && r[f.k] < f.v);
  });
  return out;
}

function applyOrders(rows, orders) {
  let out = rows.slice();
  (orders || []).forEach(o => {
    if (!o || !o.k) return;
    const dir = o.asc === false ? -1 : 1;
    out.sort((a, b) => {
      const x = a[o.k], y = b[o.k];
      if (x === y) return 0;
      if (x === undefined || x === null) return 1;
      if (y === undefined || y === null) return -1;
      return x < y ? -dir : dir;
    });
  });
  return out;
}

async function getProfile(uid) {
  if (!uid) return null;
  const rows = await getAll(C.profile, { owner_id: uid });
  if (!rows.length) return null;
  rows.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  return rows[0];
}

async function updateProfileDoc(id, patch) {
  await db.collection(C.profile).doc(id).update({ data: patch });
}

/* ---------------- 10 个 rpc（复刻 migrations 001~004 语义） ---------------- */

async function rpcConsumeRoomCard(uid, p) {
  const count = Number(p.p_count);
  const token = p.p_token == null ? null : String(p.p_token);
  if (!uid) return { ok: false, reason: '未登录' };
  if (!count || count <= 0) return { ok: false, reason: '扣减数量非法' };
  const profile = await getProfile(uid);
  if (!profile) return { ok: false, reason: '档案不存在' };
  if (token) {
    const dup = await findOne(C.ledger, { owner_id: uid, token });
    if (dup) return { ok: true, roomCards: Number(profile.room_cards) || 0, reason: '幂等命中' };
  }
  const cur = Number(profile.room_cards) || 0;
  if (cur < count) return { ok: false, reason: '房卡不足' };
  const next = cur - count;
  await updateProfileDoc(profile._id, { room_cards: next });
  await db.collection(C.ledger).add({
    data: { owner_id: uid, delta: -count, reason: 'consume_room', token, balance_after: next, created_at: nowIso() }
  });
  return { ok: true, roomCards: next };
}

async function rpcClaimDaily(uid) {
  if (!uid) return { ok: false, reason: '未登录' };
  const profile = await getProfile(uid);
  if (!profile) return { ok: false, reason: '档案不存在' };
  const day = beijingDate();
  const token = 'daily:' + day;
  const cur = Number(profile.room_cards) || 0;
  if (await findOne(C.ledger, { owner_id: uid, token })) {
    return { ok: true, gained: 0, roomCards: cur, reason: '今日已领取' };
  }
  const next = cur + 2;
  await updateProfileDoc(profile._id, { room_cards: next, last_checkin: day });
  await db.collection(C.ledger).add({
    data: { owner_id: uid, delta: 2, reason: 'daily', token, balance_after: next, created_at: nowIso() }
  });
  return { ok: true, gained: 2, roomCards: next };
}

async function rpcClaimHands(uid) {
  if (!uid) return { ok: false, reason: '未登录' };
  const profile = await getProfile(uid);
  if (!profile) return { ok: false, reason: '档案不存在' };
  const cards = Number(profile.room_cards) || 0;
  const hands = Number(profile.total_hands) || 0;
  const base = Number(profile.bonus_base) || 0;
  const diff = Math.max(0, hands - base);
  const n = Math.min(5, Math.floor(diff / 10));
  if (n <= 0) {
    return { ok: true, gained: 0, roomCards: cards, reason: '还差 ' + (10 - (diff % 10)) + ' 手' };
  }
  const nextBase = base + n * 10;
  const next = cards + n;
  await updateProfileDoc(profile._id, { room_cards: next, bonus_base: nextBase });
  await db.collection(C.ledger).add({
    data: { owner_id: uid, delta: n, reason: 'hand_bonus', token: 'hands:' + nextBase, balance_after: next, created_at: nowIso() }
  });
  return { ok: true, gained: n, roomCards: next };
}

async function rpcRecordHand(uid, p) {
  if (!uid) return { ok: false, reason: '未登录' };
  const row = (p && p.p_row) || {};
  const won = !!row.won;
  const net = Number(row.net) || 0;
  const doc = {
    owner_id: uid,
    table_id: row.table_id || '',
    hand_no: Number(row.hand_no) || 1,
    seat: Number(row.seat) || 0,
    hole_cards: row.hole_cards || '',
    board: row.board || '',
    hand_type: row.hand_type || '',
    net,
    won,
    created_at: nowIso()
  };
  const add = await db.collection(C.record).add({ data: doc });
  doc._id = add && add._id;
  const profile = await getProfile(uid);
  if (profile) {
    await updateProfileDoc(profile._id, {
      total_hands: (Number(profile.total_hands) || 0) + 1,
      total_wins: (Number(profile.total_wins) || 0) + (won ? 1 : 0),
      total_net: (Number(profile.total_net) || 0) + net
    });
  }
  return doc;
}

async function rpcCreateRoom(uid, p) {
  if (!uid) return { ok: false, reason: '未登录' };
  const profile = await getProfile(uid);
  if (!profile) return { ok: false, reason: '档案不存在' };
  const cards = Number(profile.room_cards) || 0;
  if (cards < 1) return { ok: false, reason: '房卡不足', roomCards: cards };
  const maxPlayers = Math.min(9, Math.max(2, Number(p.p_max) || 6));
  const durationMin = Math.max(0, Number(p.p_dur) || 0);
  // 赛制（005）：好友房可以是普通玩法（cash）或 SNG 淘汰赛（sng）。
  // 客户端参数一律夹取：game_mode 只认两个值，blind_up_sec 钳 30..600 秒，
  // 非 sng 的房间恒为 0（普通玩法不涨盲）。
  const gameMode = String(p.p_mode || '') === 'sng' ? 'sng' : 'cash';
  const blindUpSec = gameMode === 'sng'
    ? Math.min(600, Math.max(30, Number(p.p_blind) || 180))
    : 0;
  let roomNo = '';
  let created = null;
  for (let i = 0; i < 5 && !created; i++) {
    roomNo = String(100000 + Math.floor(Math.random() * 900000));
    if (await findOne(C.room, { room_no: roomNo })) continue;
    const doc = {
      owner_id: uid, room_no: roomNo, mode: 'friend',
      max_players: maxPlayers, duration_min: durationMin,
      game_mode: gameMode, blind_up_sec: blindUpSec,
      status: 'active', created_at: nowIso(), expires_at: null, last_hand_at: null
    };
    const add = await db.collection(C.room).add({ data: doc });
    doc._id = add && add._id;
    created = doc;
  }
  if (!created) return { ok: false, reason: '房间号生成失败，请重试' };
  const next = cards - 1;
  await updateProfileDoc(profile._id, { room_cards: next });
  await db.collection(C.ledger).add({
    data: { owner_id: uid, delta: -1, reason: 'consume_room', token: roomNo, balance_after: next, created_at: nowIso() }
  });
  return {
    ok: true, room_no: roomNo, roomCards: next,
    max_players: maxPlayers, duration_min: durationMin,
    game_mode: gameMode, blind_up_sec: blindUpSec
  };
}

async function rpcCloseRoom(uid, p) {
  if (!uid) return { ok: false, reason: '未登录' };
  const roomNo = p && p.p_room;
  const room = await findOne(C.room, { room_no: roomNo, owner_id: uid });
  if (!room) return { ok: false, reason: '无权限' };
  let has = !!room.last_hand_at;
  if (!has) {
    has = !!(await findOne(C.replay, { room_no: roomNo }));
  }
  if (has) {
    const expiresAt = addDaysIso(7);
    await db.collection(C.room).doc(room._id).update({ data: { status: 'ended', expires_at: expiresAt } });
    return { ok: true, status: 'ended', expires_at: expiresAt };
  }
  await db.collection(C.room).doc(room._id).update({ data: { status: 'closed' } });
  return { ok: true, status: 'closed' };
}

async function rpcListMyRooms(uid) {
  if (!uid) return { ok: false, reason: '未登录' };
  const rooms = await getAll(C.room, { owner_id: uid });
  const now = nowIso();
  const rows = rooms
    .filter(r => r.status === 'active' || (r.status === 'ended' && r.expires_at && String(r.expires_at) >= now))
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  return { ok: true, rows };
}

async function rpcSaveHandReplay(uid, p) {
  if (!uid) return { ok: false, reason: '未登录' };
  const roomNo = p && p.p_room;
  const handNo = Number(p && p.p_hand) || 0;
  const payload = (p && p.p_payload) || {};
  const room = await findOne(C.room, { room_no: roomNo, owner_id: uid });
  if (!room) return { ok: false, reason: '无权限' };
  const existing = await findOne(C.replay, { room_no: roomNo, hand_no: handNo });
  if (existing) {
    await db.collection(C.replay).doc(existing._id).update({ data: { payload, created_at: nowIso() } });
  } else {
    await db.collection(C.replay).add({
      data: { owner_id: uid, room_no: roomNo, hand_no: handNo, payload, created_at: nowIso() }
    });
  }
  if (!room.last_hand_at) {
    await db.collection(C.room).doc(room._id).update({ data: { last_hand_at: nowIso() } });
  }
  return { ok: true };
}

async function rpcListRoomReplays(uid, p) {
  if (!uid) return { ok: false, reason: '未登录' };
  const roomNo = p && p.p_room;
  if (!(await findOne(C.room, { room_no: roomNo, owner_id: uid }))) {
    return { ok: false, reason: '无权限' };
  }
  const rows = await getAll(C.replay, { owner_id: uid, room_no: roomNo });
  rows.sort((a, b) => (Number(a.hand_no) || 0) - (Number(b.hand_no) || 0));
  return { ok: true, rows };
}

async function rpcPurgeRoom(uid, p) {
  if (!uid) return { ok: false, reason: '未登录' };
  const roomNo = p && p.p_room;
  const room = await findOne(C.room, { room_no: roomNo, owner_id: uid });
  if (!room) return { ok: false, reason: '无权限' };
  const replays = await getAll(C.replay, { owner_id: uid, room_no: roomNo });
  for (const r of replays) await db.collection(C.replay).doc(r._id).remove();
  await db.collection(C.room).doc(room._id).remove();
  return { ok: true };
}

const RPC = {
  'poker_consume_room_card': rpcConsumeRoomCard,
  'poker_claim_daily': (uid) => rpcClaimDaily(uid),
  'poker_claim_hands': (uid) => rpcClaimHands(uid),
  'poker_record_hand': rpcRecordHand,
  'poker_create_room': rpcCreateRoom,
  'poker_close_room': rpcCloseRoom,
  'poker_list_my_rooms': (uid) => rpcListMyRooms(uid),
  'poker_save_hand_replay': rpcSaveHandReplay,
  'poker_list_room_replays': rpcListRoomReplays,
  'poker_purge_room': rpcPurgeRoom
};

/* ---------------- db 查询分发 ---------------- */

const SEAT_WRITABLE = ['room_no', 'seat', 'name', 'is_host', 'stack', 'heartbeat_at', 'state', 'action', 'ready_hand'];

function pick(obj, keys) {
  const out = {};
  keys.forEach(k => { if (obj && obj[k] !== undefined) out[k] = obj[k]; });
  return out;
}

async function enforceSeatHost(uid, roomNo, patch) {
  const room = roomNo ? await findOne(C.room, { room_no: roomNo }) : null;
  const active = room && room.status !== 'closed';
  patch.is_host = !!(active && room.owner_id === uid);
  return patch;
}

async function handleDb(uid, req) {
  const op = req.op;
  const table = req.table;
  const payload = req.payload || {};
  const filters = req.filters || [];
  const orders = req.orders || [];
  const limit = Number(req.limit) || 0;
  const via = req.via || null;

  const shape = rows => {
    if (via === 'single') return { data: rows[0] || null };
    if (via === 'maybeSingle') return { data: rows[0] || null };
    return { data: rows };
  };

  if (table === C.profile) {
    if (op === 'select') {
      let rows = await getAll(C.profile, { owner_id: uid });
      rows = applyFilters(rows, filters);
      rows = applyOrders(rows, orders.length ? orders : [{ k: 'created_at', asc: false }]);
      if (limit) rows = rows.slice(0, limit);
      return shape(rows);
    }
    if (op === 'insert') {
      const doc = {
        owner_id: uid,
        nickname: payload.nickname || '玩家',
        avatar_url: payload.avatar_url || '',
        room_cards: 12,
        last_checkin: '',
        total_hands: 0,
        total_wins: 0,
        total_net: 0,
        bonus_base: 0,
        created_at: nowIso()
      };
      const add = await db.collection(C.profile).add({ data: doc });
      doc._id = add && add._id;
      return shape([doc]);
    }
    if (op === 'update') {
      const patch = pick(payload, ['nickname', 'avatar_url']);
      const rows = applyFilters(await getAll(C.profile, { owner_id: uid }), filters);
      if (!rows.length || !Object.keys(patch).length) return shape([]);
      for (const r of rows) await updateProfileDoc(r._id, patch);
      return shape(rows.map(r => Object.assign({}, r, patch)));
    }
    return { error: { message: '不支持的操作' } };
  }

  if (table === C.record) {
    if (op === 'select') {
      let rows = await getAll(C.record, { owner_id: uid });
      rows = applyFilters(rows, filters);
      rows = applyOrders(rows, orders.length ? orders : [{ k: 'created_at', asc: false }]);
      if (limit) rows = rows.slice(0, limit);
      return shape(rows);
    }
    return { error: { message: '不支持的操作' } };
  }

  if (table === C.room) {
    if (op === 'select') {
      const roomNoFilter = filters.filter(f => f && f.op === 'eq' && f.k === 'room_no').map(f => f.v)[0];
      let rows = roomNoFilter !== undefined
        ? await getAll(C.room, { room_no: roomNoFilter })
        : await getAll(C.room, {});
      // 读权限：房主可读自己任意状态；非房主只能读 active
      rows = rows.filter(r => r.owner_id === uid || r.status === 'active');
      rows = applyFilters(rows, filters);
      rows = applyOrders(rows, orders.length ? orders : [{ k: 'created_at', asc: false }]);
      if (limit) rows = rows.slice(0, limit);
      return shape(rows);
    }
    return { error: { message: '不支持的操作' } };
  }

  if (table === C.seat) {
    if (op === 'select') {
      const roomNoFilter = filters.filter(f => f && f.op === 'eq' && f.k === 'room_no').map(f => f.v)[0];
      if (roomNoFilter === undefined) return shape([]);
      const mine = await getAll(C.seat, { owner_id: uid, room_no: roomNoFilter });
      let rows;
      if (mine.length) {
        rows = await getAll(C.seat, { room_no: roomNoFilter });
      } else {
        rows = mine;
      }
      rows = applyFilters(rows, filters);
      rows = applyOrders(rows, orders.length ? orders : [{ k: 'seat', asc: true }]);
      if (limit) rows = rows.slice(0, limit);
      return shape(rows);
    }
    if (op === 'insert') {
      const doc = Object.assign({}, pick(payload, SEAT_WRITABLE));
      doc.owner_id = uid;
      doc.heartbeat_at = doc.heartbeat_at || nowIso();
      await enforceSeatHost(uid, doc.room_no, doc);
      doc.created_at = nowIso();
      const add = await db.collection(C.seat).add({ data: doc });
      doc._id = add && add._id;
      return shape([doc]);
    }
    if (op === 'update') {
      const patch = pick(payload, SEAT_WRITABLE);
      const roomNoFilter = filters.filter(f => f && f.op === 'eq' && f.k === 'room_no').map(f => f.v)[0];
      if (roomNoFilter === undefined) return shape([]);
      let rows = await getAll(C.seat, { owner_id: uid, room_no: roomNoFilter });
      rows = applyFilters(rows, filters);
      for (const r of rows) {
        const p2 = Object.assign({}, patch);
        await enforceSeatHost(uid, r.room_no, p2);
        await db.collection(C.seat).doc(r._id).update({ data: p2 });
        Object.assign(r, p2);
      }
      return shape(rows);
    }
    if (op === 'delete') {
      const roomNoFilter = filters.filter(f => f && f.op === 'eq' && f.k === 'room_no').map(f => f.v)[0];
      let rows = await getAll(C.seat, { owner_id: uid, room_no: roomNoFilter });
      rows = applyFilters(rows, filters);
      for (const r of rows) await db.collection(C.seat).doc(r._id).remove();
      return { data: { deleted: rows.length } };
    }
    return { error: { message: '不支持的操作' } };
  }

  return { error: { message: '不支持的数据表：' + table } };
}

/* ---------------- 入口 ---------------- */

exports.main = async (event) => {
  const wxContext = cloud.getWXContext() || {};
  // 跨账号环境共享调用：调用方身份在 FROM_OPENID / FROM_APPID；本环境直接调用时为 OPENID / APPID
  const uid = wxContext.FROM_OPENID || wxContext.OPENID || '';
  const callerAppid = wxContext.FROM_APPID || wxContext.APPID || '';
  const fromShared = !!wxContext.FROM_APPID;

  if (fromShared && ALLOWED_APPIDS.indexOf(callerAppid) < 0) {
    return { error: { message: '未授权的调用方：' + (callerAppid || 'unknown') } };
  }

  const ev = event || {};
  const action = ev.action || '';

  try {
    if (action === 'login') {
      if (!uid) return { error: { message: '未获取到用户身份' } };
      return { data: { user: { id: uid, uid } } };
    }
    if (action === 'whoami') {
      if (!uid) return { error: { message: '未登录' } };
      return { data: { uid } };
    }
    if (action === 'db') {
      if (!uid) return { error: { message: '未登录' } };
      return await handleDb(uid, ev);
    }
    if (action === 'rpc') {
      const fn = RPC[ev.name];
      if (!fn) return { error: { message: '未知 rpc：' + ev.name } };
      if (!uid) {
        const r = { ok: false, reason: '未登录' };
        return { data: r, error: null };
      }
      const data = await fn(uid, ev.params || {});
      return { data, error: null };
    }
    return { error: { message: '未知 action：' + action } };
  } catch (e) {
    console.error('[pokerApi] error', action, e && e.message);
    return { error: { message: (e && e.message) || '服务异常' } };
  }
};
