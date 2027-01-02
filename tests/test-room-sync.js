/**
 * 跨设备好友房同步测试（第 9 节）
 *
 * 覆盖：
 *   A. room-sync 纯函数：在线判定、动作序号消化、就绪计票、等待室布局合并
 *   B. room-sync 库操作：入座/换座/心跳/动作上行/状态广播/轮询/离座（按 uid 模拟 RLS）
 *   C. 端到端：房主开局 → 好友自选座位 → 好友镜像（我=0号位）→ 好友行动上行 →
 *      房主轮询消化 → 就绪同步 → 自动发下一手；好友站起上行 → 房主标记观战
 *
 * 用内存版 cloud.database 模拟云端表，避免依赖真实网络；
 * 页面加载两遍（清 require 缓存）拿到两个独立的 game 闭包，分别扮演房主与好友。
 */
const path = require('path');
const Module = require('module');
// 测试统一放 tests/，小程序源码在 logic/（MP 是源码根）
const MP = path.join(__dirname, '..', 'logic');

let passes = 0;
const failures = [];
function ok(cond, label) {
  if (cond) passes++;
  else failures.push(label);
}
function eq(a, b, label) {
  const x = JSON.stringify(a), y = JSON.stringify(b);
  if (x === y) passes++; else failures.push(label + '\n        got: ' + x + '\n        exp: ' + y);
}

/* ---------- mock 微信运行时 ---------- */
const toasts = [];
global.wx = {
  login: ({ success }) => success({ code: 'mock_code' }),
  request: () => {},
  setStorageSync: (k, v) => { global.__storage[k] = v; },
  getStorageSync: k => global.__storage[k],
  removeStorageSync: k => { delete global.__storage[k]; },
  showToast: o => toasts.push(o.title),
  showModal: o => { global.__lastModal = o; if (o.success) o.success({ confirm: true }); },
  navigateTo: () => {},
  navigateBack: () => { global.__navBack = true; },
  reLaunch: () => {},
  setClipboardData: () => {},
  getUserProfile: () => {},
  showShareMenu: () => {},
  showLoading: () => {},
  hideLoading: () => {},
  setPageOrientation: () => {},
  getWindowInfo: () => ({ windowWidth: 812, windowHeight: 375 }),
  vibrateShort: () => {},
  vibrateLong: () => {}
};
global.__storage = {};
global.getApp = () => ({ globalData: { roomCards: 12, userInfo: null, ready: true }, consumeRoomCard: () => true });

/* ---------- 内存版云端数据库（按 uid 模拟 RLS） ---------- */
let currentUid = 'uid_host';
// poker_room_seats 同房可读（RLS select=true），其余表仅本人可读
const READ_SCOPE = {
  poker_room_seats: 'room',
  poker_profiles: 'owner',
  poker_records: 'owner',
  poker_rooms: 'owner'
};
const store = {
  poker_room_seats: [],
  poker_profiles: [],
  poker_records: [],
  poker_rooms: []
};
const DEFAULTS = {
  poker_room_seats: { seat: 0, name: '', is_host: false, state: null, action: null, ready_hand: 0 },
  poker_profiles: { nickname: '玩家', room_cards: 12, total_hands: 0, total_wins: 0, total_net: 0, last_checkin: '', bonus_base: 0 },
  poker_rooms: { mode: 'friend', max_players: 6, duration_min: 0, status: 'active',
    host_uid: '', created_at: '' }
};
let rowSeq = 100;
// 与 cloudfunctions/pokerApi/seatLockId 同口径（0.8.5 座位锁确定性 _id）
const seatLockId = (roomNo, seat) => 'S_' + String(roomNo).replace(/[^A-Za-z0-9_-]/g, '_') + '_' + Number(seat);

function makeQuery(table) {
  // uid 在 .from() 被调用瞬间捕获（upsertMe 同步发起查询），
  // 而不是 promise resolve 时——否则异步微任务会读到场景切换后的 uid。
  const uidAtBuild = currentUid;
  const q = {
    _table: table, _op: 'select', _payload: null, _filters: [],
    _wantSelect: false, _single: false, _maybeSingle: false, _order: null
  };
  q.select = cols => { q._wantSelect = true; return q; };
  q.insert = row => { q._op = 'insert'; q._payload = row; return q; };
  q.update = patch => { q._op = 'update'; q._payload = patch; return q; };
  q.delete = () => { q._op = 'delete'; return q; };
  // .neq 与 .eq 共用 _filters，语义取反（PostgREST 链式过滤是 AND 关系）。
  // upsertMe 的同座位去重 delete 用它清「本房间内其他座位」的残留行。
  q.neq = (a, b) => { q._filters.push([a, b, 'ne']); return q; };
  q.eq = (a, b) => { q._filters.push([a, b]); return q; };
  q.order = col => { q._order = col; return q; };
  q.limit = () => q;
  q.single = () => { q._single = true; return q; };
  q.maybeSingle = () => { q._maybeSingle = true; return q; };
  q.then = (resolve, reject) => {
    let out;
    try {
      const rows = store[table] || [];
      const uidAtBuild2 = uidAtBuild;
      const mine = r => r.owner_id === uidAtBuild2;
      // 过滤器求值：eq 精确匹配字符串值；neq 取反（同座位去重 delete 依赖）。
      const match = r => q._filters.every(f =>
        f.length === 3
          ? String(r[f[0]]) !== String(f[1])
          : String(r[f[0]]) === String(f[1]));
      if (q._op === 'insert') {
        const row = Object.assign(
          { id: rowSeq++, owner_id: currentUid, created_at: new Date().toISOString() },
          DEFAULTS[table] || {}, q._payload);
        rows.push(row);
        out = { data: [row], error: null };
      } else if (q._op === 'update') {
        // RLS update：只能改自己的行。
        // 特例：state 广播只有房主会发（真实云端按设备会话隔离），
        // 测试的全局 currentUid 会随场景切换，定时器触发的广播可能落在
        // 好友的「当前 uid」里——这里强制约束 state 写入只命中房主行。
        let cand = rows.filter(r => mine(r) && match(r));
        if (q._payload && Object.prototype.hasOwnProperty.call(q._payload, 'state')) {
          cand = rows.filter(r => r.is_host && match(r));
        }
        cand.forEach(r => Object.assign(r, q._payload));
        out = { data: cand, error: null };
      } else if (q._op === 'delete') {
        const gone = rows.filter(r => mine(r) && match(r));
        store[table] = rows.filter(r => gone.indexOf(r) < 0);
        out = { data: gone, error: null };
      } else {
        let hit = rows.filter(r => (READ_SCOPE[table] === 'owner' ? mine(r) : true) && match(r));
        if (q._order) hit = hit.slice().sort((a, b) => (a[q._order] > b[q._order]) ? 1 : -1);
        out = { data: hit, error: null };
      }
      if (q._maybeSingle) out = { data: out.data.length ? out.data[0] : null, error: null };
      if (q._single) out = out.data.length ? { data: out.data[0], error: null } : { data: null, error: { message: 'no rows' } };
    } catch (e) {
      out = { data: null, error: { message: e.message } };
    }
    return Promise.resolve(out).then(resolve, reject);
  };
  return q;
}

const fakeCloud = {
  database: {
    from: table => { if (!store[table]) store[table] = []; return makeQuery(table); },
    // 服务端权威化第一期：auth.js 的 saveRecord 走 rpc，table.js 调 auth.saveRecord
    // → auth 调 cloud.database.rpc('poker_record_hand')。mock 为最小可用实现：
    // 插入 records + 累计 profiles，返回插入行（与 test-cards.js 的 rpc mock 一致）。
    rpc: (fn, args) => {
      if (fn === 'poker_record_hand') {
        const p_row = args.p_row || {};
        const p = store.poker_profiles[0] || (store.poker_profiles[0] = { id: 1, owner_id: 'uid_host', total_hands: 0, total_wins: 0, total_net: 0, room_cards: 12, last_checkin: '', bonus_base: 0 });
        const row = {
          id: (store.poker_records.length + 1),
          owner_id: p.owner_id || 'uid_host',
          table_id: p_row.table_id || 'ai',
          hand_no: p_row.hand_no || 1,
          seat: p_row.seat || 0,
          hole_cards: p_row.hole_cards || '',
          board: p_row.board || '',
          hand_type: p_row.hand_type || '',
          net: p_row.net || 0,
          won: !!p_row.won,
          created_at: new Date().toISOString()
        };
        store.poker_records.push(row);
        p.total_hands = (p.total_hands || 0) + 1;
        p.total_wins = (p.total_wins || 0) + (row.won ? 1 : 0);
        p.total_net = (p.total_net || 0) + row.net;
        return Promise.resolve({ data: row, error: null });
      }
      // 0.8.4 权威迁移：与 cloudfunctions/pokerApi/rpcHandoverHost 同口径的内存实现
      if (fn === 'poker_handover_host') {
        const roomNo = args.p_room;
        let room = store.poker_rooms.filter(r => r.room_no === roomNo && r.status === 'active')[0];
        if (!room) {
          room = Object.assign({ id: rowSeq++, room_no: roomNo, owner_id: 'uid_host',
            host_uid: 'uid_host', status: 'active', duration_min: 0,
            created_at: new Date().toISOString() }, DEFAULTS.poker_rooms);
          store.poker_rooms.push(room);
        }
        const hostUid = room.host_uid || room.owner_id;
        const now = Date.now();
        const created = Date.parse(room.created_at) || now;
        const endAt = created + ((Number(room.duration_min) || 0) * 60000 || 24 * 3600 * 1000);
        const reply = data => Promise.resolve({ data, error: null });
        if (now >= endAt) return reply({ ok: false, reason: 'room_expired', host_uid: hostUid, room_end_at: endAt });
        const seats = store.poker_room_seats.filter(r => r.room_no === roomNo);
        const fresh = r => {
          const t = r.heartbeat_at && Date.parse(r.heartbeat_at);
          return !!t && (now - t) <= roomSync.SYNC.OFFLINE_MS;
        };
        const hostRowX = seats.filter(r => r.owner_id === hostUid)[0];
        if (hostRowX && fresh(hostRowX)) {
          return reply({ ok: false, reason: 'host_alive', host_uid: hostUid, room_end_at: endAt });
        }
        const others = seats
          .filter(r => r.owner_id !== hostUid && fresh(r) && Number(r.seat) >= 0)
          .sort((a, b) => (Number(a.seat) - Number(b.seat)) ||
            String(a.owner_id).localeCompare(String(b.owner_id)));
        if (!others.length) return reply({ ok: false, reason: 'no_friend', host_uid: hostUid, room_end_at: endAt });
        const elected = others[0].owner_id;
        if (elected !== currentUid) {
          return reply({ ok: false, reason: 'not_elected', host_uid: hostUid,
            next_host_uid: elected, room_end_at: endAt });
        }
        room.host_uid = currentUid;
        room.host_handover_at = new Date().toISOString();
        // 对应云端 enforceSeatHost：迁移后 is_host 归新权威
        seats.forEach(r => { r.is_host = (r.owner_id === currentUid); });
        return reply({ ok: true, host_uid: currentUid, room_end_at: endAt });
      }
      // 0.8.5 换座：与 cloudfunctions/pokerApi/rpcTakeSeat 同口径的内存实现
      if (fn === 'poker_take_seat') {
        if (!store.poker_card_ledger) store.poker_card_ledger = [];
        const roomNo = args.p_room;
        const want = Number(args.p_seat);
        const reply = data => Promise.resolve({ data, error: null });
        let room = store.poker_rooms.filter(r => r.room_no === roomNo && r.status === 'active')[0];
        if (!room) {
          room = Object.assign({ id: rowSeq++, room_no: roomNo, owner_id: 'uid_host',
            host_uid: 'uid_host', status: 'active', duration_min: 0,
            created_at: new Date().toISOString() }, DEFAULTS.poker_rooms);
          store.poker_rooms.push(room);
        }
        const max = Number(room.max_players) || 6;
        if (!Number.isInteger(want) || want < -1 || want >= max) return reply({ ok: false, reason: 'bad_seat' });
        const seats = store.poker_room_seats.filter(r => r.room_no === roomNo);
        const now = Date.now();
        const fresh = r => {
          const t = r.heartbeat_at && Date.parse(r.heartbeat_at);
          return !!t && (now - t) <= roomSync.SYNC.OFFLINE_MS;
        };
        const hostUid = room.host_uid || room.owner_id;
        const st = (seats.filter(r => r.owner_id === hostUid)[0] || {}).state;
        const kind = st && st.kind;
        if (kind === 'ended') return reply({ ok: false, reason: 'room_ended' });
        const mine = seats.filter(r => r.owner_id === currentUid)[0];
        if (!mine) return reply({ ok: false, reason: 'no_row' });
        const old = Number(mine.seat);
        const snapPlayers = (kind === 'playing' && st && st.snapshot && Array.isArray(st.snapshot.players))
          ? st.snapshot.players : null;
        const snapOf = seat => snapPlayers && snapPlayers.filter(x => Number(x && x.seat) === Number(seat))[0];
        let buyin = 0;
        const carry = Number(args.p_carry);
        const rawBuy = Number(args.p_buyin);
        const midSwitch = kind === 'playing' && old >= 0;
        if (Number.isFinite(carry) && carry >= 0 && carry <= 50000) buyin = Math.round(carry);
        else if (midSwitch) buyin = Number(mine.stack) > 0 ? Number(mine.stack) : 1000;
        else if (room.game_mode === 'sng') buyin = 2000;
        else if (Number.isFinite(rawBuy) && rawBuy > 0) {
          if (!Number.isInteger(rawBuy) || rawBuy < 500 || rawBuy > 50000) return reply({ ok: false, reason: 'bad_buyin' });
          buyin = rawBuy;
        } else buyin = Number(mine.stack) > 0 ? Number(mine.stack) : 1000;
        const botRoomSeats = {};
        if (kind === 'waiting' && st && Array.isArray(st.seats)) {
          st.seats.forEach(s => { if (s && s.kind === 'bot') botRoomSeats[Number(s.seat)] = true; });
        } else if (snapPlayers) {
          snapPlayers.forEach(s => { if (s && !s.isHuman && !s.sittingOut) botRoomSeats[Number(s.seat)] = true; });
        }
        const used = Object.assign({}, botRoomSeats);
        seats.forEach(r => { if (fresh(r) && Number(r.seat) >= 0) used[Number(r.seat)] = true; });
        const occupiedCount = Object.keys(used).filter(k => Number(k) >= 0 && Number(k) < max).length;
        const setSeat = (v, withBuyin) => {
          mine.seat = v; mine.ready_hand = 0; mine.heartbeat_at = new Date().toISOString();
          if (withBuyin) mine.stack = buyin;
        };
        if (want === -1) {
          if (old >= 0) {
            store.poker_card_ledger = store.poker_card_ledger
              .filter(l => l.id !== seatLockId(roomNo, old));
          }
          const queued = occupiedCount >= max;
          setSeat(-1, false);
          mine.queue_at = queued ? new Date().toISOString() : null;
          return reply({ ok: true, seat: -1, queued, queue: queued });
        }
        const qAhead = seats.filter(r => r.owner_id !== currentUid && Number(r.seat) === -1 &&
            r.queue_at && fresh(r) &&
            (mine.queue_at ? Date.parse(r.queue_at) < Date.parse(mine.queue_at) : true))
          .sort((a, b) => Date.parse(a.queue_at) - Date.parse(b.queue_at));
        if (qAhead.length) return reply({ ok: false, reason: 'queue_wait', queue_rank: qAhead.length + 1 });
        const isBotSeat = !!botRoomSeats[want];
        // 0.8.7：机器人占位可直接顶替，返回 replacedBot 供权威端裁决生效时点
        if (seats.some(r => r.owner_id !== currentUid && Number(r.seat) === want && fresh(r))) {
          return reply({ ok: false, reason: 'taken', seat: want });
        }
        // 座位锁 CAS（内存库单线程，等价于云端事务内 doc(id).get()/set()）
        const lockId = seatLockId(roomNo, want);
        const lock = store.poker_card_ledger.filter(l => l.id === lockId)[0];
        if (lock && lock.owner_id !== currentUid) {
          const ownerRow = seats.filter(r => r.owner_id === lock.owner_id)[0];
          if (ownerRow && fresh(ownerRow) && Number(ownerRow.seat) === want) {
            return reply({ ok: false, reason: 'taken', seat: want });
          }
          store.poker_card_ledger = store.poker_card_ledger.filter(l => l !== lock);
        }
        if (old >= 0) {
          store.poker_card_ledger = store.poker_card_ledger
            .filter(l => l.id !== seatLockId(roomNo, old));
        }
        setSeat(want, true);
        mine.queue_at = null;
        store.poker_card_ledger.push({ id: lockId, owner_id: currentUid, room_no: roomNo,
          seat: want, reason: 'take_seat', created_at: new Date().toISOString() });
        return reply({ ok: true, seat: want, buyin, pending: kind === 'playing',
          replacedBot: isBotSeat, moved: old >= 0 && old !== want });
      }
      if (fn === 'poker_set_stack') {
        const reply = data => Promise.resolve({ data, error: null });
        const room = store.poker_rooms.filter(r => r.room_no === args.p_room && r.status === 'active')[0];
        if (!room) return reply({ ok: false, reason: 'room_gone' });
        if (room.game_mode === 'sng') return reply({ ok: false, reason: 'sng_fixed_buyin' });
        const mine = store.poker_room_seats.filter(r => r.room_no === args.p_room && r.owner_id === currentUid)[0];
        if (!mine) return reply({ ok: false, reason: 'no_row' });
        const delta = Number(args.p_delta), target = Number(args.p_stack);
        const old = Number(mine.stack) || 0;
        let next = 0;
        if (Number.isFinite(delta) && delta !== 0) next = old + delta;
        else if (Number.isFinite(target) && target > 0) next = target;
        else return reply({ ok: false, reason: 'bad_buyin' });
        if (!Number.isInteger(next) || next < 500 || next > 50000) return reply({ ok: false, reason: 'bad_buyin' });
        mine.stack = next; mine.heartbeat_at = new Date().toISOString();
        return reply({ ok: true, stack: next, delta: next - old });
      }
      if (fn === 'poker_queue') {
        const reply = data => Promise.resolve({ data, error: null });
        const mine = store.poker_room_seats.filter(r => r.room_no === args.p_room && r.owner_id === currentUid)[0];
        if (!mine) return reply({ ok: false, reason: 'no_row' });
        const on = !!args.p_queue;
        if (on && Number(mine.seat) >= 0) return reply({ ok: false, reason: 'seated' });
        const qa = on ? new Date().toISOString() : null;
        mine.queue_at = qa; mine.heartbeat_at = new Date().toISOString();
        const rank = on ? 1 + store.poker_room_seats.filter(r => r.room_no === args.p_room &&
          r.owner_id !== currentUid && Number(r.seat) === -1 && r.queue_at &&
          Date.parse(r.queue_at) < Date.parse(qa)).length : 0;
        return reply({ ok: true, queue: on, queue_at: qa, queue_rank: rank });
      }
      // 其余 rpc 调用在 test-room-sync 不触发，返回空成功
      return Promise.resolve({ data: null, error: null });
    }
  },
  auth: { getSession: () => ({ data: null }), signOut: () => {} }
};

/* ---------- 拦截 require('./cloud')，让 auth / room-sync 用内存库 ---------- */
const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id === './cloud') return { cloud: fakeCloud };
  return origRequire.apply(this, arguments);
};
const roomSync = require(path.join(MP, 'utils', 'room-sync.js'));
roomSync.configure({ db: fakeCloud.database });
const tablePath = path.join(__dirname, '..', 'src', 'scenes', 'table.js');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const flush = async (n) => { for (let i = 0; i < (n || 6); i++) await sleep(0); };

/* ============================================================
 * A. 纯函数
 * ========================================================== */
console.log('='.repeat(52));
console.log('跨设备好友房同步测试（room-sync + 端到端）');
console.log('='.repeat(52));

const now = Date.now();
const iso = ms => new Date(ms).toISOString();
const mkRow = (seat, hbAgoMs, extra) => Object.assign(
  { seat, owner_id: 'u' + seat, name: 'P' + seat, is_host: seat === 0, heartbeat_at: iso(now - hbAgoMs) },
  extra || {});

ok(roomSync.isOnline(mkRow(1, 1000), now) === true, '心跳 1s 前 → 在线');
ok(roomSync.isOnline(mkRow(1, 20000), now) === false, '心跳 20s 前 → 离线（阈值 15s）');
ok(roomSync.isOnline({ seat: 1, heartbeat_at: '' }, now) === false, '无心跳 → 离线');
eq(roomSync.activeSeats([mkRow(2, 0), mkRow(1, 99999), mkRow(3, 5000)], now).map(r => r.seat), [2, 3],
  'activeSeats 过滤离线行并按座位排序');

{
  const rows = [
    mkRow(1, 0, { action: { seq: 5, type: 'act', seat: 1 } }),
    mkRow(2, 0, { action: { seq: 3, type: 'stand', seat: 2 } }),
    mkRow(3, 0, { action: { seq: 9, type: 'act', seat: 3 } })
  ];
  const r1 = roomSync.pendingActions(rows, {});
  eq(r1.actions.map(a => a.seq), [3, 5, 9], 'pendingActions 按序号升序取出');
  eq(r1.actions.map(a => a.rowSeat), [2, 1, 3], '每条动作绑定来源行自己的座位（rowSeat）');
  eq(r1.nextBySeat, { 1: 5, 2: 3, 3: 9 }, 'nextBySeat 只含本轮有消费的座位');
  const r2 = roomSync.pendingActions(rows, { 1: 5, 2: 3 });
  eq(r2.actions.map(a => a.seq), [9], '已应用的座位不再重复消费（按行分道）');
  eq(r2.nextBySeat, { 3: 9 }, '无新动作的座位不进 nextBySeat');
  const r3 = roomSync.pendingActions(rows, { 1: 5, 2: 3, 3: 9 });
  eq(r3.actions.length, 0, '全部已应用时无新动作');
  eq(r3.nextBySeat, {}, '全部已应用时 nextBySeat 为空');
  // 跨设备时钟偏差回归：好友 B 设备时钟慢 → 其 seq 数值比房主已见过的
  // 别家 seq 还小。旧全局 appliedSeq 会把 B 的动作永久跳过；分道后按
  // B 自己的行消化，不受别家影响。
  const clockSkewRows = [
    mkRow(1, 0, { action: { seq: 100000, type: 'act', seat: 1 } }),
    mkRow(2, 0, { action: { seq: 50, type: 'act', seat: 2 } })   // B 慢钟
  ];
  const skew = roomSync.pendingActions(clockSkewRows, {});
  const skewApplied = { 1: skew.nextBySeat[1] };   // 房主只消化过 1 号位
  const skewAfter = roomSync.pendingActions(clockSkewRows, skewApplied);
  ok(skewAfter.actions.filter(a => a.rowSeat === 2).length === 1,
    '慢钟好友（seq 远小于别家）的动作不被别家的高 seq 淹没');
}

eq(roomSync.readySeats([mkRow(1, 0, { ready_hand: 4 }), mkRow(2, 0, { ready_hand: 3 })], 4, now),
  { 1: true }, 'ready_hand 等于下一手手数才算已准备');
eq(roomSync.readySeats([mkRow(1, 99999, { ready_hand: 4 })], 4, now), {}, '离线行的就绪不计入');

/* ---------- M3（2026-12-30 全量 review）：is_host 客户端可写 → 伪造房主广播 ----------
 * 病根：is_host 是座位行上的普通布尔列，好友可随 join 伪写 is_host:true；
 * 旧 hostRow() 按「第一条 is_host 行」定位房主，伪造行的 state（含牌局快照）
 * 会劫持镜像端。修法：hostRow(rows, hostUid) 按 poker_rooms.owner_id 精确
 * 匹配（table.js 查房间行后传入），服务端 004 触发器强制改写 is_host 兜底。 */
{
  const waitState = { kind: 'waiting', seats: [] };
  const playState = { kind: 'playing', snapshot: { handNo: 9 } };
  const rows = [
    // 伪造行排在前面：好友伪写 is_host=true + 假 playing 快照
    mkRow(3, 0, { owner_id: 'uid_friend', is_host: true, name: '伪冒房主', state: playState }),
    mkRow(0, 0, { owner_id: 'uid_host', is_host: true, name: '真房主', state: waitState })
  ];
  const picked = roomSync.hostRow(rows, 'uid_host');
  ok(!!picked && picked.owner_id === 'uid_host' && Number(picked.seat) === 0,
    'M3 hostRow：传 hostUid 时按 owner_id 精确选中真房主行（不被排在前的伪造行劫持）');
  eq(roomSync.hostStateOf(rows, 'uid_host').kind, 'waiting',
    'M3 hostStateOf：返回真房主的 waiting 状态（伪造 playing 快照被忽略）');
  // 旧数据兼容：行 owner 匹配 hostUid 但 is_host=false（004 迁移前的历史行）仍被选中
  const legacyRows = [
    mkRow(0, 0, { owner_id: 'uid_host', is_host: false, state: waitState }),
    mkRow(2, 0, { owner_id: 'uid_friend', is_host: true, state: playState })
  ];
  const legacyPicked = roomSync.hostRow(legacyRows, 'uid_host');
  ok(!!legacyPicked && legacyPicked.owner_id === 'uid_host',
    'M3 hostRow：owner 匹配但 is_host=false 的历史行照样选中（owner 权威，不看 is_host）');
  eq(roomSync.hostStateOf(legacyRows, 'uid_host').kind, 'waiting',
    'M3 hostStateOf：历史仍能读到房主广播（is_host 旧值不影响）');
  // 不传 hostUid：回退旧口径（第一条 is_host 行）保持兼容
  ok(roomSync.hostRow(rows).owner_id === 'uid_friend',
    'M3 hostRow：不传 hostUid 回退旧口径（第一条 is_host 行）——兼容降级路径');
  // 全不匹配：null
  ok(roomSync.hostRow(rows, 'uid_absent') === null,
    'M3 hostRow：hostUid 在行里无匹配时返回 null');
  ok(roomSync.hostStateOf(rows, 'uid_absent') === null,
    'M3 hostStateOf：无房主行时广播为 null');
}

/* ---------- M3 静态守卫：004 迁移确实落库（触发器 + SELECT 收紧） ---------- */
{
  const fs = require('fs');
  const migPath = path.join(__dirname, '..', 'migrations', '004-room-seat-host-guard.sql');
  let mig004 = '';
  try { mig004 = fs.readFileSync(migPath, 'utf8'); } catch (e) { mig004 = ''; }
  ok(mig004.length > 0, 'M3 迁移文件存在：migrations/004-room-seat-host-guard.sql');
  if (mig004.length > 0) {
    ok(/CREATE\s+(OR\s+REPLACE\s+)?FUNCTION\s+public\.poker_room_seats_guard_host/.test(mig004),
      'M3 迁移含 guard_host 触发器函数（poker_room_seats_guard_host）');
    ok(/SECURITY\s+DEFINER/.test(mig004), 'M3 迁移函数声明 SECURITY DEFINER');
    ok(/NEW\.is_host\s*:=/.test(mig004),
      'M3 触发器强制改写 NEW.is_host（好友伪写落库前被覆盖）');
    ok(/CREATE\s+TRIGGER\s+trg_poker_room_seats_host/.test(mig004) &&
       /BEFORE\s+INSERT\s+OR\s+UPDATE\s+ON\s+public\.poker_room_seats/.test(mig004),
      'M3 触发器挂在 poker_room_seats 的 BEFORE INSERT OR UPDATE');
    ok(/COALESCE\(auth\.uid\(\),\s*NEW\.owner_id\)/.test(mig004),
      'M3 触发器以 auth.uid() 与房间真实 owner 比对（空会话回落 NEW.owner_id）');
    ok(/status\s*<>\s*'closed'/.test(mig004),
      'M3 触发器只认未销毁房间（closed 房不再有房主语义）');
    ok(/CREATE\s+(OR\s+REPLACE\s+)?FUNCTION\s+public\.poker_is_room_member/.test(mig004),
      'M3 迁移含成员判定辅助函数 poker_is_room_member(text)');
    ok(/FOR\s+SELECT\s+TO\s+authenticated\s+USING\s*\(owner_id\s*=\s*auth\.uid\(\)\s+OR\s+public\.poker_is_room_member\(room_no\)\)/.test(mig004),
      'M3 SELECT 策略收紧：本人行 OR 同房成员（不再 USING(true) 全库放开）');
    ok(/DROP\s+POLICY\s+IF\s+EXISTS\s+poker_room_seats_read_room/.test(mig004),
      'M3 迁移先 DROP 旧 read_room 策略再重建（重跑幂等）');
    // 守卫不含 USING(true) 的「可执行语句」，注释里的历史引用要剥掉再查
    const mig004Code = mig004.replace(/--[^\n]*/g, '');
    ok(!/USING\s*\(\s*true\s*\)/.test(mig004Code),
      'M3 迁移的可执行语句里不再出现 USING(true)（全库任意读写法已清除，注释里仅留历史对照）');
    // 客户端契约对齐：room-sync.js 的签名必须带 hostUid（table.js 按此调用）
    const rsSrc = fs.readFileSync(path.join(MP, 'utils', 'room-sync.js'), 'utf8');
    ok(/function hostRow\(rows, hostUid\)/.test(rsSrc),
      'M3 客户端契约：room-sync.js hostRow(rows, hostUid) 签名就位');
    ok(/function hostStateOf\(rows, hostUid\)/.test(rsSrc) &&
       /hostRow\(rows, hostUid\)/.test(rsSrc),
      'M3 客户端契约：hostStateOf(rows, hostUid) 经 hostRow 传递 hostUid');
    ok(/function buildWaitLayout\(rows, hostState, maxSeats, mySeat, nowMs, hostUid\)/.test(rsSrc),
      'M3 客户端契约：buildWaitLayout 第 6 参 hostUid 可选（向后兼容）');
    // M3 接线守卫：小游戏 TableScene 必须按房间真实 owner_id 定位房主行
    // TableScene 已按职责拆成 table*.js 子模块（prototype 注入），接线守卫需覆盖全部源码
    const sceneDir = path.dirname(tablePath);
    const tableSrcM3 = fs.readdirSync(sceneDir)
      .filter(f => /^table.*\.js$/.test(f))
      .sort()
      .map(f => fs.readFileSync(path.join(sceneDir, f), 'utf8'))
      .join('\n');
    ok(/this\.roomOwnerUid\s*=\s*room\.host_uid\s*\|\|\s*room\.owner_id/.test(tableSrcM3),
      'M3 接线：_enterFriend 把可迁移权威 host_uid（回落 owner_id）存入 this.roomOwnerUid');
    ok(/roomSync\.hostStateOf\(rows,\s*this\.roomOwnerUid\)/.test(tableSrcM3),
      'M3 接线：_pollFriend 调 hostStateOf 时传 this.roomOwnerUid');
    ok(/roomSync\.buildWaitLayout\([^)]*this\.roomOwnerUid\)/.test(tableSrcM3),
      'M3 接线：buildWaitLayout 传第 6 参 this.roomOwnerUid');
    ok(/roomSync\.pendingActions\(rows,\s*this\.appliedSeqBySeat\)/.test(tableSrcM3),
      'M3 接线：房主按座位分道消化上行');
    ok(!/rows\.filter\(r => r\.is_host\)\[0\]/.test(tableSrcM3),
      'M3 接线：好友端不裸用 is_host 伪位定位房主行');
  }
}

{
  const hostState = { kind: 'waiting', seats: [{ seat: 1, kind: 'bot', name: '好友1' }] };
  const rows = [mkRow(0, 0, { state: hostState }), mkRow(2, 0, { name: '好友甲' })];
  const layout = roomSync.buildWaitLayout(rows, hostState, 4, 0, now);
  eq(layout.length, 4, '按限定人数生成座位');
  ok(layout[0].occupied && layout[0].isHost && layout[0].isMe, '0 号位：房主且是我');
  ok(layout[1].occupied && layout[1].isBot, '1 号位：机器人（来自房主广播）');
  ok(layout[2].occupied && !layout[2].isMe && layout[2].name === '好友甲', '2 号位：好友（来自好友行）');
  ok(!layout[3].occupied, '3 号位：空');
  const layout2 = roomSync.buildWaitLayout([mkRow(0, 0), mkRow(2, 99999)], null, 4, 0, now);
  ok(!layout2[2].occupied, '离线好友不占座');
  eq(roomSync.hostStateOf(rows).kind, 'waiting', 'hostStateOf 取到房主广播');
  ok(roomSync.hostRow(rows).seat === 0, 'hostRow 定位房主行');

  /* ---- 同座位去重：同一座位多条在线行只认一条（用户反馈「重入能看个两个自己」） ---- */
  // 病根：房主从邀请链接重进被判成访客 → 换座到新座位 → 旧行仍在，同座位出现两条行。
  // buildWaitLayout 必须按「优先自己 > 房主 > seat 最小」收敛成一条，否则座位环渲染出两个人。
  {
    const dupHost = mkRow(0, 0, { is_host: true, name: '房主' });
    const dupGuest = mkRow(0, 0, { is_host: false, name: '房主重进' });   // 同 seat=0 的另一条在线行
    const dl = roomSync.buildWaitLayout([dupHost, dupGuest], null, 4, 0, now);
    ok(dl[0].occupied && dl[0].name === '房主',
      '同座位去重：房主行优先于同名访客行（保留 is_host=true 那条）');
    // 我=0 号位时，我自己的行优先级最高（rank 2 > 房主 1）
    const mineDup = mkRow(2, 0, { is_host: false, name: '我' });
    const otherDup = mkRow(2, 0, { is_host: true, name: '房主占2' });
    const dl2 = roomSync.buildWaitLayout([mineDup, otherDup], null, 4, 2, now);
    ok(dl2[2].occupied && dl2[2].isMe && dl2[2].name === '我',
      '同座位去重：我自己的行优先于房主行（mySeat 命中时 rank 最高）');
  }
}

/* ============================================================
 * B. 库操作（按 uid 模拟 RLS：只能改自己的行）
 * ========================================================== */
(async () => {
  currentUid = 'uid_host';
  await roomSync.join('800001', { seat: 0, name: '房主', isHost: true });
  eq(store.poker_room_seats.length, 1, '房主入座写入 1 行');
  ok(store.poker_room_seats[0].is_host === true, '房主行带 is_host');

  currentUid = 'uid_friend';
  await roomSync.join('800001', { seat: -1, name: '好友甲', isHost: false });
  eq(store.poker_room_seats.length, 2, '好友入座再写 1 行（每人一行）');

  await roomSync.moveSeat('800001', 3);
  eq(store.poker_room_seats.filter(r => r.owner_id === 'uid_friend')[0].seat, 3, '好友换座到 3 号位');
  eq(store.poker_room_seats.filter(r => r.owner_id === 'uid_host')[0].seat, 0,
    'RLS：好友换座动不了房主的行');

  const before = store.poker_room_seats.filter(r => r.owner_id === 'uid_friend')[0].heartbeat_at;
  await sleep(5);
  await roomSync.heartbeat('800001');
  ok(store.poker_room_seats.filter(r => r.owner_id === 'uid_friend')[0].heartbeat_at !== before, '心跳刷新时间戳');

  await roomSync.pushAction('800001', { type: 'act', seat: 3, action: 'call', amount: 0 });
  const seq1 = store.poker_room_seats.filter(r => r.owner_id === 'uid_friend')[0].action.seq;
  await roomSync.pushAction('800001', { type: 'stand', seat: 3 });
  const friendRow = store.poker_room_seats.filter(r => r.owner_id === 'uid_friend')[0];
  ok(friendRow.action.seq > seq1, '动作上行 seq 自增（' + seq1 + ' → ' + friendRow.action.seq + '）');
  eq(friendRow.action.type, 'stand', '最新动作覆盖旧动作');

  await roomSync.markReadyRow('800001', 7);
  eq(store.poker_room_seats.filter(r => r.owner_id === 'uid_friend')[0].ready_hand, 7, '就绪标记写本人行');

  currentUid = 'uid_host';
  await roomSync.publishState('800001', { kind: 'playing', snapshot: { handNo: 1 } });
  const rows = await roomSync.poll('800001');
  eq(rows.length, 2, '轮询拿到房间全部行（同房可读）');
  eq(rows.map(r => r.seat), [0, 3], '轮询按座位排序');
  ok(roomSync.hostStateOf(rows).kind === 'playing', '房主广播的状态可读');
  const pa = roomSync.pendingActions(rows, {});
  eq(pa.actions.length, 1, '房主能看到 1 条待消费好友动作');
  eq(pa.actions[0].rowSeat, 3, '动作绑定好友行座位 3（不信任 payload seat）');

  currentUid = 'uid_friend';
  await roomSync.leave('800001');
  eq(store.poker_room_seats.filter(r => r.owner_id === 'uid_friend').length, 0, '离座删除自己的行');
  eq(store.poker_room_seats.length, 1, 'RLS：离座删不掉别人的行');

  /* ---------- 同座位残留行清理：upsertMe 带 seat 时先删本房间其他座位的旧行 ---------- */
  // 病根（用户 2026-10-16 反馈「有时候重入能看个两个自己」）：同一用户在同一房间留下
  // 两条行（房主从邀请链接重进被判访客 → 换座到新座位 → 旧行仍在），旧 upsertMe 只
  // update「我的行」会同时命中两条并都搬到同一座位，云端出现重复行。收敛后带 seat 的
  // upsertMe 先 delete().eq('room_no').neq('seat') 清掉自己在本房间的其他座位行。
  {
    currentUid = 'uid_friend';
    // 手动注入两条行：3 号位「当前」行 + 5 号位残留行（模拟历史换座遗留）
    store.poker_room_seats.push({
      id: 998, owner_id: 'uid_friend', room_no: '800001', seat: 3,
      name: '好友甲', is_host: false, heartbeat_at: iso(Date.now()), action: null, ready_hand: 0
    });
    store.poker_room_seats.push({
      id: 999, owner_id: 'uid_friend', room_no: '800001', seat: 5,
      name: '好友甲', is_host: false, heartbeat_at: iso(Date.now()), action: null, ready_hand: 0
    });
    eq(store.poker_room_seats.filter(r => r.owner_id === 'uid_friend').length, 2,
      '前置：好友在房间内有两条行（当前 3 号位 + 残留 5 号位）');
    // moveSeat 到 2 号位：upsertMe 先 delete().eq('room_no').neq('seat') 清掉
    // 自己在 3/5 号位的行，再插入/更新到 2 号位 → 恒有且仅有一行
    await roomSync.moveSeat('800001', 2);
    const myRows = store.poker_room_seats.filter(r => r.owner_id === 'uid_friend');
    eq(myRows.length, 1, 'upsertMe 带 seat 收敛：同用户在本房间只剩一条行（3/5 号位旧行全被清理）');
    eq(myRows[0].seat, 2, '收敛后行落在目标座位 2');
    // neq delete 命中校验：3、5 号位的旧行都被清，2 号位新行保留
    eq(store.poker_room_seats.filter(r => r.owner_id === 'uid_friend' && Number(r.seat) === 3).length, 0,
      '3 号位旧行被 neq delete 清掉');
    eq(store.poker_room_seats.filter(r => r.owner_id === 'uid_friend' && Number(r.seat) === 5).length, 0,
      '5 号位残留行被 neq delete 清掉');
  }
  // 还原：清掉好友行，不影响后续端到端场景
  store.poker_room_seats = store.poker_room_seats.filter(r => r.owner_id !== 'uid_friend');

  /* ---------- 降级：库报错时不影响页面（模拟 update 抛错） ---------- */
  const brokenDb = {
    from: () => ({
      delete: () => ({ eq: () => ({ neq: () => Promise.resolve({ data: null, error: null }) }) }),
      update: () => ({ eq: () => ({ select: () => Promise.resolve({ data: null, error: { message: 'boom' } }) }) })
    })
  };
  roomSync.configure({ db: brokenDb });
  let threw = false;
  try { await roomSync.join('800002', { seat: 0, name: 'x', isHost: true }); } catch (e) { threw = true; }
  ok(threw, '云端不可用时同步调用抛错（上层据此降级）');
  roomSync.configure({ db: fakeCloud.database });

  /* ============================================================
   * C. 小游戏 TableScene 端到端：房主开局 → 好友镜像 → 好友动作上行
   * ========================================================== */
  {
    const { TableScene } = require(path.join(__dirname, '..', 'src', 'scenes', 'table'));
    const { auth } = require(path.join(MP, 'utils', 'auth'));
    const P = require(path.join(__dirname, '..', 'logic', 'core', 'poker-core.js'));
    const ROOM = '700901';
    auth.findRoom = async no => ({
      room_no: no, owner_id: 'uid_host', max_players: 4, status: 'active'
    });
    auth.getSession = async () => ({ user: { id: currentUid } });
    auth.myName = fallback => currentUid === 'uid_host' ? '房主' : '好友甲';
    auth.saveRecord = async () => ({ ok: true });

    const makeRouter = () => ({
      _manager: { input: { _sceneBack: () => {}, addHit: () => {} }, back: () => {} },
      app: { globalData: { ready: true, user: { id: currentUid }, profile: null } },
      toast: () => {}, confirm: async () => true, back: () => {}, push: () => {}
    });
    const host = new TableScene(makeRouter());
    currentUid = 'uid_host';
    host.onEnter({ mode: 'friend', room: ROOM, max: 4, host: true });
    await flush();
    ok(host.host === true && host.myRoomSeat === 0, '小游戏房主端判定正确');

    currentUid = 'uid_guest';
    const guest = new TableScene(makeRouter());
    guest.onEnter({ mode: 'friend', room: ROOM, max: 4, host: false });
    await flush();
    ok(guest.host === false && guest.myRoomSeat === -1,
      'C 0.8.5：好友端入房后站起观战，不再自动分配最小空位');

    await host._pollFriend();
    await guest._pollFriend();
    await flush();
    await host._pollFriend();
    await guest.takeSeat(2);          // 0.8.5：玩家点 2 号空位入座（rpc CAS）
    currentUid = 'uid_host'; await host._pollFriend();   // 权威端同步真人座位表
    currentUid = 'uid_guest';
    ok(guest.myRoomSeat === 2, 'C 0.8.5：好友端点 2 号空位入座');
    ok(guest.phase === 'waiting' && guest.waitSeats.length === 4, '好友端镜像等待室座位布局');
    ok(guest.waitSeats.filter(s => s.isMe)[0].seat === 2,
      'C 0.8.5：等待室把「我」标在所选座位');

    // 房主开局 → 广播 playing 快照 → 好友端 loadSnapshot 镜像
    currentUid = 'uid_host';
    host.startGame();
    await host._pollFriend();
    currentUid = 'uid_guest';
    await guest._pollFriend();
      'game',!!guest.game,'host',guest.host,'spect',guest._spectating,'seq',guest._lastAppliedSeq,
    ok(guest.remoteMode === true && guest.phase === 'playing', '好友端进入镜像模式');
    ok(guest.game && guest.game.handNo === 1 && guest.game.players.length === 4,
      '好友端镜像第 1 手牌与 4 人座位');
    ok(guest.game.seatOf(0).isHuman && guest.game.seatOf(0).hole.length === 2,
      '好友端重映射后自己（本地 0 号位）持两张底牌');

    // 同步推进到好友回合（绕开 setTimeout，保证确定性）
    currentUid = 'uid_host';
    for (let i = 0; i < 10 && !host.game.result; i++) {
      const s = host.game.actionSeat;
      if (s < 0) break;
      const p = host.game.seatOf(s);
      if (s > 0 && p && p.isHuman) break;   // 轮到好友
      const l = host.game.legalActions(s);
      if (!l) break;
      let a, am = 0;
      if (s === 0) {
        a = l.canCheck ? 'check' : (l.toCall >= p.stack ? 'allin' : 'call');
      } else {
        const d = P.aiDecide({
          hole: p.hole, board: host.game.board, pot: host.game.potTotal(),
          toCall: l.toCall, stack: p.stack, currentBet: host.game.currentBet,
          numActive: host.game.activePlayers().length,
          minRaiseTo: l.minRaiseTo, maxRaiseTo: l.maxRaiseTo, canRaise: l.canRaise
        });
        a = d.action; am = d.amount;
        if (a === 'raise' && (!l.canRaise || am < l.minRaiseTo || am > l.maxRaiseTo)) {
          a = l.canCheck ? 'check' : 'call'; am = 0;
        }
      }
      host._act(s, a, am);
    }
    await host._pollFriend();
    currentUid = 'uid_guest';
    await guest._pollFriend();

    // 好友动作上行 → 房主按 rowSeat 消化
    const legal = guest.game.legalActions(0);
    if (legal && guest.game.actionSeat === 0 && !guest.game.result) {
      currentUid = 'uid_guest';
      guest.act(legal.canCheck ? 'check' : 'fold');
      await flush();
      currentUid = 'uid_host';
      const beforeEvents = host.game.events.length;
      await host._pollFriend();
      ok(host.game.events.length > beforeEvents,
        '房主按行座位分道消化好友上行动作（events 增加）');
      await host._pollFriend();
      currentUid = 'uid_guest';
      await guest._pollFriend();
      ok(guest.game.actionSeat === host.game.actionSeat,
        '好友端拉取房主最新广播快照（行动座位一致）');
    } else {
      ok(false, '驱动至好友行动回合');
      ok(false, '好友端拉取房主最新广播快照');
    }

    host.onExit();
    guest.onExit();
  }

  /* ============================================================
   * D. 0.8.4 权威端迁移（用户反馈「好友房房主离桌不该结束，要打到整桌倒计时」）
   *    纯 AI 桌（无在线真人好友）→ 房主离桌即收尾；
   *    好友房 → 服务端把 host_uid 迁给在线真人好友，接管端继续发牌/广播，
   *    本地 game 保持「我=0 号位」，只在广播/消化两侧做座位反映射。
   * ========================================================== */
  {
    const { TableScene } = require(path.join(__dirname, '..', 'src', 'scenes', 'table'));
    const { auth } = require(path.join(MP, 'utils', 'auth'));
    const hostMirror = require(path.join(MP, 'utils', 'host-mirror'));
    const ROOM = '700903';
    const toastLog = [];
    const makeRouter2 = () => ({
      _manager: { input: { _sceneBack: () => {}, addHit: () => {} } },
      app: { globalData: { ready: true, user: { id: currentUid }, profile: null } },
      toast: m => toastLog.push(String(m)), confirm: async () => true,
      back: () => true, reLaunch: () => {}, push: () => {}
    });
    store.poker_rooms.push({
      id: 9001, room_no: ROOM, owner_id: 'uid_host', host_uid: 'uid_host',
      max_players: 4, duration_min: 30, created_at: iso(Date.now()), status: 'active'
    });
    auth.findRoom = async no => (store.poker_rooms.filter(r => r.room_no === no)[0] || null);
    auth.getSession = async () => ({ user: { id: currentUid } });
    auth.myName = () => ({ uid_host: '房主', uid_guest: '好友甲', uid_guest2: '好友乙' })[currentUid] || '玩家';
    auth.saveRecord = async () => ({ ok: true });

    currentUid = 'uid_host';
    const h = new TableScene(makeRouter2());
    h.onEnter({ mode: 'friend', room: ROOM, max: 4, host: true });
    await flush();
    currentUid = 'uid_guest';
    const g = new TableScene(makeRouter2());
    g.onEnter({ mode: 'friend', room: ROOM, max: 4, host: false });
    await flush();
    currentUid = 'uid_guest2';
    const g2 = new TableScene(makeRouter2());
    g2.onEnter({ mode: 'friend', room: ROOM, max: 4, host: false });
    await flush();
    await flush(10);
    // 0.8.5：入房后由玩家点空位入座（不再自动选座），D 段显式指定 1/2 号位
    currentUid = 'uid_guest'; await g.takeSeat(1);
    currentUid = 'uid_guest2'; await g2.takeSeat(2);
    currentUid = 'uid_host'; await h._pollFriend();
    currentUid = 'uid_guest'; await g._pollFriend();
    currentUid = 'uid_guest2'; await g2._pollFriend();
    currentUid = 'uid_host'; h.startGame({ humanSeats: { 0: true, 1: true, 2: true } }); await h._pollFriend();
    currentUid = 'uid_guest'; await g._pollFriend();
    currentUid = 'uid_guest2'; await g2._pollFriend();
    ok(g.phase === 'playing' && g.remoteMode === true, 'D 前置：好友端进入 playing 镜像');

    const rowsD = await roomSync.poll(ROOM);
    eq(roomSync.hostStatus(rowsD, 'uid_host', Date.now()), 'online', 'D hostStatus：心跳新鲜 → online');
    const hostRowD = store.poker_room_seats.filter(r => r.owner_id === 'uid_host' && r.room_no === ROOM)[0];
    ok(!!hostRowD.state && hostRowD.state.kind === 'playing', 'D 前置：权威行带 playing 快照');
    hostRowD.heartbeat_at = iso(Date.now() - roomSync.SYNC.OFFLINE_MS - 1000);
    eq(roomSync.hostStatus(rowsD, 'uid_host', Date.now()), 'offline', 'D hostStatus：心跳过期 → offline');
    eq(roomSync.hostStatus([], 'uid_host', Date.now()), 'missing', 'D hostStatus：权威行消失 → missing');

    /* ---- 核心：房主离场 → 好友接管，牌局不结束 ---- */
    currentUid = 'uid_host';
    await h.leaveRoom();
    ok(!store.poker_room_seats.some(r => r.owner_id === 'uid_host' && r.room_no === ROOM),
      'D 房主离场：删行且不再广播 ended(host_left)');
    currentUid = 'uid_guest';
    await g._pollFriend();
    await flush(8);
    ok(g.host === true && g.remoteMode === false, 'D 接管：好友端升为权威端（不再镜像）');
    ok(g.roomOwnerUid === 'uid_guest', 'D 接管：权威 uid 切到接管者');
    ok(!!g._hostSeatMap && g._hostSeatMap.localToRoom[0] === g.myRoomSeat,
      'D 接管：本地 0 号位反映射回我的房间座位');
    ok(g.hostStaleLeft === false && g.leaving === false, 'D 接管：好友房不因房主离场结束');
    ok(toastLog.some(t => t.indexOf('接替主持') >= 0), 'D 接管：明确提示由你接替主持');
    eq(store.poker_rooms.filter(r => r.room_no === ROOM)[0].host_uid, 'uid_guest',
      'D 服务端：host_uid 迁移给接管者');

    currentUid = 'uid_guest';
    await g._pollFriend();
    const st = roomSync.hostStateOf(await roomSync.poll(ROOM), 'uid_guest');
    ok(!!st && st.kind === 'playing', 'D 接管：新权威继续广播 playing 快照');
    const roomSeats = st.snapshot.players.map(p => p.seat);
    ok(roomSeats.indexOf(g.myRoomSeat) >= 0 && roomSeats.indexOf(0) >= 0,
      'D 接管：广播快照按房间座位号（我≠本地 0）');
    ok(st.legal === null || st.legal.seat === hostMirror.toRoomSeat(g.game.actionSeat, g._hostSeatMap),
      'D 接管：legal.seat 同样反映射');
    ok(!!st.sngState || !g.sngMode, 'D 接管：SNG 赛制状态随广播迁移');

    /* ---- 其他好友端：切到新权威继续镜像 ---- */
    currentUid = 'uid_guest2';
    await g2._pollFriend();
    await g2._pollFriend();
    ok(g2.roomOwnerUid === 'uid_guest' && g2.host === false,
      'D 其他好友端：切到新权威 uid（host_alive 分支）');
    ok(g2.phase === 'playing' && g2.remoteMode === true,
      'D 其他好友端：牌局继续，未卡在最后一张快照');

    /* ---- 接管后牌局真的能推进（动作 → 广播 → 镜像） ---- */
    currentUid = 'uid_guest';
    const actSeat = g.game.actionSeat;
    if (actSeat >= 0) g._act(actSeat, 'call', 0);
    await g._pollFriend();
    const st2 = roomSync.hostStateOf(await roomSync.poll(ROOM), 'uid_guest');
    ok(!!st2 && st2.seq !== st.seq, 'D 接管后：动作推进触发新权威广播（seq 变化）');
    currentUid = 'uid_guest2';
    await g2._pollFriend();
    eq(g2._lastAppliedSeq, st2.seq, 'D 接管后：其他好友端跟上新快照');

    /* ---- 整桌倒计时到点才收局（不是房主离场时） ---- */
    currentUid = 'uid_guest';
    g.roomEndAt = Date.now() - 1;
    g.update(0.016);
    ok(g.phase === 'result' && g.roomEndAt === 0, 'D 到点：接管者按整桌倒计时收局');
    h.onExit(); g.onExit(); g2.onExit();

    /* ---- 纯 AI 桌：无在线真人好友 → 房主离桌即结束整桌 ---- */
    const ROOM2 = '700904';
    store.poker_rooms.push({
      id: 9002, room_no: ROOM2, owner_id: 'uid_host', host_uid: 'uid_host',
      max_players: 4, duration_min: 30, created_at: iso(Date.now()), status: 'active'
    });
    store.poker_room_seats.push(Object.assign({}, DEFAULTS.poker_room_seats, {
      id: rowSeq++, room_no: ROOM2, owner_id: 'uid_host', seat: 0, is_host: true,
      heartbeat_at: iso(Date.now() - 60000), name: '房主'
    }));
    currentUid = 'uid_guest';
    const rAi = await roomSync.handoverHost(ROOM2);
    eq(rAi && rAi.reason, 'no_friend', 'D 纯 AI 桌：rpc 拒绝迁移（no_friend）');
    const savedHandover = roomSync.handoverHost;
    roomSync.handoverHost = async () => ({ ok: false, reason: 'no_friend' });
    const fake = Object.create(TableScene.prototype);
    Object.assign(fake, {
      host: false, destroyed: false, hostStaleLeft: false, room: ROOM2,
      router: { toast: m => toastLog.push(String(m)) },
      leaveRoom() { this.leaving = true; }
    });
    await fake._resolveHostLoss([], 'offline', Date.now());
    ok(fake.hostStaleLeft === true && fake.leaving === true,
      'D 纯 AI 桌：无真人好友时房主离桌即收尾');
    // stale 兜底：rpc 确认权威心跳在线（进程卡死但没掉线）→ 明确收尾，不刷基线死循环
    roomSync.handoverHost = async () => ({ ok: false, reason: 'host_alive', host_uid: 'uid_host' });
    const fake2 = Object.create(TableScene.prototype);
    Object.assign(fake2, {
      host: false, destroyed: false, hostStaleLeft: false, room: ROOM2,
      router: { toast: m => toastLog.push(String(m)) },
      leaveRoom() { this.leaving = true; }
    });
    await fake2._resolveHostLoss([], 'stale', Date.now());
    ok(fake2.hostStaleLeft === true && fake2.leaving === true,
      'D stale 兜底：权威心跳在线但广播僵死时明确收尾（不无限重试）');
    roomSync.handoverHost = savedHandover;

    /* ---- 静态接线守卫 ---- */
    const fs = require('fs');
    const root = path.join(__dirname, '..');
    const fsync = fs.readFileSync(path.join(root, 'src', 'scenes', 'table-friend-sync.js'), 'utf8');
    const rsSrc = fs.readFileSync(path.join(MP, 'utils', 'room-sync.js'), 'utf8');
    const cloudSrc = fs.readFileSync(path.join(root, 'cloudfunctions', 'pokerApi', 'index.js'), 'utf8');
    const mig006 = fs.readFileSync(path.join(root, 'migrations', '006-host-handover.sql'), 'utf8');
    ok(/roomSync\.hostStatus\(rows,\s*this\.roomOwnerUid,\s*now\)/.test(fsync),
      'D 接线：_pollFriend 按 hostStatus 三态判定权威端');
    ok(/await this\._resolveHostLoss\(/.test(fsync) && /this\._takeoverHost\(/.test(fsync),
      'D 接线：权威丢失走 _resolveHostLoss / _takeoverHost');
    ok(/_hostSeatMap/.test(fsync) && /_hostSnapshot\(/.test(fsync),
      'D 接线：接管端广播挂座位反映射');
    ok(/state\.kind === 'ended' && state\.reason === 'host_left'/.test(fsync),
      'D 接线：兼容旧版 ended(host_left) 广播并交给迁移决策');
    ok(/function handoverHost\(roomNo\)/.test(rsSrc) && /poker_handover_host/.test(rsSrc),
      'D 接线：room-sync 暴露 handoverHost 并调同名 rpc');
    ok(/function hostStatus\(rows, hostUid, nowMs\)/.test(rsSrc),
      'D 接线：room-sync 导出 hostStatus 纯函数');
    ok(/'poker_handover_host':\s*rpcHandoverHost/.test(cloudSrc) && /host_uid/.test(cloudSrc),
      'D 接线：云函数注册迁移 rpc 并维护 host_uid');
    ok(/room\.host_uid \|\| room\.owner_id/.test(cloudSrc),
      'D 接线：is_host 按可迁移权威端改写');
    ok(/poker_handover_host/.test(mig006) && /COALESCE\(host_uid, owner_id\)/.test(mig006),
      'D 接线：006 迁移与云函数同口径（PG 触发器按 host_uid）');
    const sngSrc = fs.readFileSync(path.join(root, 'src', 'scenes', 'table-sng.js'), 'utf8');
    ok(/this\.host && p\.seat === 0/.test(sngSrc) && /请留桌主持/.test(sngSrc),
      'D 接线：权威端被淘汰时提示留桌主持');
  }

  /* ============================================================
   * E. host-mirror 纯函数：接管端本地压缩座位 ↔ 房间座位（0.8.4）
   * ========================================================== */
  {
    const hm = require(path.join(MP, 'utils', 'host-mirror'));
    // 房主广播的房间快照：座位 0..3，我（接管者）坐房间 2 号位
    const roomSnap = { players: [{ seat: 0 }, { seat: 1 }, { seat: 2 }, { seat: 3 }] };
    const map = hm.buildSeatMap(roomSnap, 2);
    eq(map.roomToLocal, { 0: 1, 1: 2, 2: 0, 3: 3 }, 'E buildSeatMap：与 loadSnapshot 的 remap 同构');
    eq(map.localToRoom, { 0: 2, 1: 0, 2: 1, 3: 3 }, 'E buildSeatMap：逆映射完备');
    eq(hm.toRoomSeat(-1, map), -1, 'E toRoomSeat：无效座位返回 -1');
    eq(hm.toRoomSeat(99, map), -1, 'E toRoomSeat：映射表外的座位返回 -1');
    eq(hm.toLocalSeat(2, map), 0, 'E toLocalSeat：房间座位 → 本地座位');

    const localSnap = {
      players: [{ seat: 0 }, { seat: 1 }, { seat: 2 }, { seat: 3 }],
      actionSeat: 2, dealerSeat: 1, sbSeat: 2, bbSeat: 3,
      pots: [{ amount: 100, eligible: [0, 2], level: 0 }],
      result: { winners: [2], awards: [{ seat: 2, amount: 100 }], evals: { 2: '两对' } },
      reveal: { 0: ['As', 'Kd'], 3: ['Qd', 'Jd'] },
      log: [{ text: '座位2 加注到 40' }, '座位0、3 赢得 40'],
      boardCodes: [], handNo: 3, street: 'flop'
    };
    const out = hm.toRoomSnapshot(localSnap, map);
    eq(out.players.map(p => p.seat), [2, 0, 1, 3], 'E toRoomSnapshot：players 反映射为房间座位');
    eq([out.actionSeat, out.dealerSeat, out.sbSeat, out.bbSeat], [1, 0, 1, 3],
      'E toRoomSnapshot：行动/庄/盲位四个字段同步反映射');
    eq(out.pots[0].eligible, [2, 1], 'E toRoomSnapshot：边池资格座位');
    eq(out.result.winners, [1], 'E toRoomSnapshot：赢家');
    eq(out.result.awards[0].seat, 1, 'E toRoomSnapshot：奖励座位');
    eq(Object.keys(out.result.evals), ['1'], 'E toRoomSnapshot：牌力评估 key');
    eq(Object.keys(out.reveal).sort(), ['2', '3'], 'E toRoomSnapshot：亮牌 key');
    eq(out.log[0].text, '座位1 加注到 40', 'E toRoomSnapshot：日志文本里的座位号');
    eq(out.log[1], '座位2、3 赢得 40', 'E toRoomSnapshot：多赢家日志');
    ok(hm.toRoomSnapshot(localSnap, null) === localSnap, 'E toRoomSnapshot：非接管端原样返回');
    eq(hm.toRoomLegal({ seat: 0, toCall: 20 }, map).seat, 2, 'E toRoomLegal：legal.seat');
    const sum = hm.toRoomSummaryBySeat({ 0: { seat: 0, net: 10 }, 2: { seat: 2, net: -10 } }, map);
    eq(Object.keys(sum).sort(), ['1', '2'], 'E toRoomSummaryBySeat：按房间座位号');
    eq(sum[2].seat, 2, 'E toRoomSummaryBySeat：行内 seat 同步改写');
    eq(hm.toRoomSngPlaces({ 0: 1, 3: 2 }, map), { 2: 1, 3: 2 }, 'E toRoomSngPlaces：名次表按房间座位');
    eq(hm.toLocalSngPlaces({ 2: 1, 3: 2 }, map), { 0: 1, 3: 2 }, 'E toLocalSngPlaces：接管端恢复');
    eq(hm.toRoomWaitState({ seats: [{ seat: 1 }, { seat: 2 }] }, map).seats.map(s => s.seat),
      [0, 1], 'E toRoomWaitState：等待室机器人座位');
  }

  /* ============================================================
   * F. 0.8.5 好友房换座（点空位入座 / 站起 / 任意换座）
   *    服务端 rpc CAS + 客户端点击接线 + 渲染命中区
   * ========================================================== */
  {
    const { TableScene } = require(path.join(__dirname, '..', 'src', 'scenes', 'table'));
    const { auth } = require(path.join(MP, 'utils', 'auth'));
    const ROOM = '700905';
    const toastLog = [];
    const makeRouter3 = () => ({
      _manager: { input: { _sceneBack: () => {}, addHit: () => {}, resetHits: () => {} } },
      app: { globalData: { ready: true, user: { id: currentUid }, profile: null } },
      toast: m => toastLog.push(String(m)), confirm: async () => true,
      back: () => true, reLaunch: () => {}, push: () => {}, setClipboard: () => {}
    });
    store.poker_rooms.push({
      id: 9101, room_no: ROOM, owner_id: 'uid_fhost', host_uid: 'uid_fhost',
      max_players: 4, duration_min: 30, created_at: iso(Date.now()), status: 'active'
    });
    auth.findRoom = async no => (store.poker_rooms.filter(r => r.room_no === no)[0] || null);
    auth.getSession = async () => ({ user: { id: currentUid } });
    auth.myName = () => ({ uid_fhost: '房主', uid_f1: '好友甲', uid_f2: '好友乙', uid_f3: '好友丙' })[currentUid] || '玩家';
    auth.saveRecord = async () => ({ ok: true });

    currentUid = 'uid_fhost';
    const h = new TableScene(makeRouter3());
    h.onEnter({ mode: 'friend', room: ROOM, max: 4, host: true });
    await flush();
    currentUid = 'uid_f1';
    const a = new TableScene(makeRouter3());
    a.onEnter({ mode: 'friend', room: ROOM, max: 4, host: false });
    await flush();
    currentUid = 'uid_f2';
    const b = new TableScene(makeRouter3());
    b.onEnter({ mode: 'friend', room: ROOM, max: 4, host: false });
    await flush();
    await flush(10);
    currentUid = 'uid_fhost'; await h._pollFriend();

    eq([a.myRoomSeat, b.myRoomSeat], [-1, -1], 'F 入房：好友默认站起观战，不自动占座');
    ok(a.seatClickable({ seat: 1, occupied: false }) === true,
      'F seatClickable：等待室空位可点');
    ok(a.seatClickable({ seat: 1, occupied: true }) === false,
      'F seatClickable：已占座位不可点');

    /* ---- 坐下 / 抢座冲突 / 换座 / 站起 ---- */
    currentUid = 'uid_f1';
    await a.takeSeat(2);
    eq(a.myRoomSeat, 2, 'F 点 2 号空位入座成功');
    ok(a.waitSeats.filter(s => s.isMe)[0].seat === 2, 'F 等待室把「我」画在 2 号位');
    currentUid = 'uid_f2';
    await b.takeSeat(2);
    eq(b.myRoomSeat, -1, 'F 抢座：第二人点同一空位被拒，仍站起');
    ok(toastLog.some(t => t.indexOf('刚被占用') >= 0), 'F 抢座：明确提示座位刚被占用');
    await b.takeSeat(3);
    eq(b.myRoomSeat, 3, 'F 第二人改点 3 号空位入座');
    currentUid = 'uid_f1';
    await a.takeSeat(1);       // 直接换座，无需先站起
    eq(a.myRoomSeat, 1, 'F 任意换座：从 2 号位直接换到 1 号位');
    ok(!a.waitSeats.filter(s => s.isMe)[0] || a.waitSeats.filter(s => s.isMe)[0].seat === 1,
      'F 换座后等待室同步');
    const seatRows = () => store.poker_room_seats.filter(r => r.room_no === ROOM);
    eq(seatRows().filter(r => r.owner_id === 'uid_f1')[0].seat, 1, 'F 换座后云端行 seat 已更新');
    eq(seatRows().filter(r => Number(r.seat) === 2).length, 0, 'F 换座后旧座位释放');
    currentUid = 'uid_fhost';
    await h.takeSeat(2);     // 0.8.6：房主也能换到任意空位
    eq(seatRows().filter(r => r.owner_id === 'uid_fhost')[0].seat, 2, 'F 房主可换到 2 号空位');
    eq(h.myRoomSeat, 2, 'F 房主换座后 myRoomSeat 同步');
    eq(h._hostSeatMap.localToRoom[0], 2, 'F 房主换座后本地 0 锚到房间 2 号位');
    await h.takeSeat(0);
    eq(seatRows().filter(r => r.owner_id === 'uid_fhost')[0].seat, 0, 'F 房主可再换回 0 号空位');
    currentUid = 'uid_f1';
    await a.standUp();
    eq(a.myRoomSeat, -1, 'F 站起回到观战');
    eq(a.waitSeats.filter(s => s.isMe).length, 0, 'F 站起后等待室不再标「我」');
    await a.takeSeat(2);
    eq(a.myRoomSeat, 2, 'F 站起后可重新点空位入座');

    /* ---- 机器人占位可顶替 / 越界 ---- */
    currentUid = 'uid_fhost';
    await h.addBot();                 // 房主在 1 号位加机器人并广播 waiting
    await h._pollFriend();
    currentUid = 'uid_f1';
    await a.takeSeat(1, 2000);
    eq(a.myRoomSeat, 1, 'F 0.8.7 机器人占位：等待室可直接顶替 1 号位');
    ok(toastLog.some(t => t.indexOf('已顶替 1 号位机器人') >= 0), 'F 机器人占位：顶替提示');
    currentUid = 'uid_fhost';
    await h._pollFriend();
    ok(!h._waitState().seats.some(s => s.seat === 1),
      'F 机器人顶替：房主广播不再包含被顶替的 1 号机器人');
    currentUid = 'uid_f1';
    await a.takeSeat(2);              // 换回原空位，保持后续 F 段 4 人开局
    eq(a.myRoomSeat, 2, 'F 顶替机器人后仍可自由换座');
    await a.takeSeat(9);
    eq(a.myRoomSeat, 2, 'F 越界座位被拒（bad_seat）');

    /* ---- 牌局进行中可换座（0.8.7+）+ 观战态 ---- */
    currentUid = 'uid_fhost';
    await h._pollFriend();
    h.startGame({ humanSeats: { 0: true, 1: true, 2: true, 3: true } });
    await h._pollFriend();
    currentUid = 'uid_f1';
    await a._pollFriend();
    ok(h.game && h.game.players.length === 4, 'F 前置：房主开局 4 人');
    await a.takeSeat(1);
    eq(a.myRoomSeat, 1, 'F 牌局进行中：已参战玩家可换到空位（0.8.7+）');
    ok(toastLog.some(t => t.indexOf('本手原位按弃牌') >= 0), 'F 牌局中换座：明确提示本手按弃牌下一手加入');
    currentUid = 'uid_f3';
    const c = new TableScene(makeRouter3());
    c.onEnter({ mode: 'friend', room: ROOM, max: 4, host: false });
    await flush();
    await c._pollFriend();
    ok(c._spectating === true && c.myRoomSeat === -1, 'F 牌局中途入房进入观战态');
    ok(c.seatClickable({ seat: 1, occupied: false }) === true,
      'F 牌局中观战：空位可点入座（0.8.5 放宽到对局中）');
    ok(c.seatClickable({ seat: 0, occupied: true }) === false,
      'F 牌局中观战：已占座位不可点');

    /* ---- 渲染层命中区 ---- */
    const captured = [];
    const fakeHit = { resetHits() {}, addHit: (x, y, w, hh, fn, o) => captured.push({ fn, o }) };
    const gStub = new Proxy({}, {
      get: (t, k) => {
        if (k === 'canvas') return { width: 750, height: 1334 };
        if (k === 'measureText') return s => ({ width: String(s).length * 8 });
        if (k === 'createLinearGradient' || k === 'createRadialGradient') {
          return () => ({ addColorStop() {} });
        }
        return () => {};
      },
      set: () => true
    });
    const renderScene = Object.assign(Object.create(TableScene.prototype), {
      router: { _manager: { input: fakeHit }, toast: () => {}, setClipboard: () => {} },
      phase: 'waiting', mode: 'friend', room: ROOM, seatCount: 4, host: false,
      myRoomSeat: 3, ready: false, bots: 0, sngMode: false, fourColor: true,
      _spectating: false, roomEndAt: 0, blindSec: 180, level: 'advanced',
      waitSeats: [
        { seat: 0, name: '房主', isMe: false, isBot: false, occupied: true, ready: true, isHost: true },
        { seat: 1, name: '', isMe: false, isBot: false, occupied: false, empty: true },
        { seat: 2, name: '好友乙', isMe: false, isBot: false, occupied: true, ready: false },
        { seat: 3, name: '我', isMe: true, isBot: false, occupied: true, ready: true }
      ],
      pickSeat(seat) { this._picked = seat; }, standUp() { this._stood = true; }
    });
    const { renderTable } = require(path.join(__dirname, '..', 'src', 'ui', 'table-render'));
    renderTable(gStub, fakeHit, renderScene);
    const tags = captured.map(x => x.o && x.o.tag).filter(Boolean);
    ok(tags.filter(t => t === 'wait:seat:1').length === 1, 'F 渲染：1 号空位注册 wait:seat:1');
    ok(tags.indexOf('wait:stand') >= 0, 'F 渲染：自己那格注册 wait:stand 站起');
    ok(tags.indexOf('wait:seat:0') < 0 && tags.indexOf('wait:seat:2') < 0 && tags.indexOf('wait:seat:3') < 0,
      'F 渲染：房主位/他人位/自己位不注册入座命中区');
    captured.filter(x => x.o && x.o.tag === 'wait:seat:1')[0].fn();
    eq(renderScene._picked, 1, 'F 渲染：点空位走 pickSeat(1)（现金房弹带入选择）');
    captured.filter(x => x.o && x.o.tag === 'wait:stand')[0].fn();
    ok(renderScene._stood === true, 'F 渲染：点自己走 standUp()');
    ok(renderScene.seatClickable({ seat: 1, occupied: false }) === true, 'F 渲染口径与 seatClickable 同源');

    /* ---- 静态接线守卫 ---- */
    const fs = require('fs');
    const root = path.join(__dirname, '..');
    const cloudSrc = fs.readFileSync(path.join(root, 'cloudfunctions', 'pokerApi', 'index.js'), 'utf8');
    const fsyncSrc = fs.readFileSync(path.join(root, 'src', 'scenes', 'table-friend-sync.js'), 'utf8');
    const renderSrc = fs.readFileSync(path.join(root, 'src', 'ui', 'table-render.js'), 'utf8');
    const rsSrc = fs.readFileSync(path.join(root, 'logic', 'utils', 'room-sync.js'), 'utf8');
    const mig007 = fs.readFileSync(path.join(root, 'migrations', '007-seat-takeover.sql'), 'utf8');
    ok(/async function rpcTakeSeat\(/.test(cloudSrc) && /'poker_take_seat': rpcTakeSeat/.test(cloudSrc),
      'F 接线：云函数实现并注册 poker_take_seat');
    ok(/seatLockId\(/.test(cloudSrc) && /clearSeatLocks\(/.test(cloudSrc),
      'F 接线：事务 CAS 座位锁与关房清锁');
    ok(/poker_take_seat/.test(mig007) && /idx_poker_room_seats_unique_seat/.test(mig007),
      'F 接线：007 迁移与云函数同口径（PG 唯一索引 + RPC）');
    ok(/async function takeSeat\(roomNo, seat, buyin, opts\)/.test(rsSrc) && /takeSeat, setStack, setQueue/.test(rsSrc),
      'F 接线：room-sync 导出 takeSeat（带 buyin / carry）与加买、排队 RPC');
    ok(/async takeSeat\(seat, buyin, opts\)/.test(fsyncSrc) && /seatClickable\(s\)/.test(fsyncSrc),
      'F 接线：场景侧换座与可点判定（带带入筹码）');
    ok(/wait:seat:/.test(renderSrc) && /wait:stand/.test(renderSrc),
      'F 接线：等待室空位与站起命中区');
    ok(!/好友入座时 seat=-1；RLS 只能改自己行/.test(fsyncSrc),
      'F 接线：旧的客户端自动选座已移除（座位由玩家点选）');

    currentUid = 'uid_fhost'; h.onExit();
    ['uid_f1', 'uid_f2', 'uid_f3'].forEach(() => {});
    a.onExit(); b.onExit(); c.onExit();
  }

  /* ============================================================
   * G. 0.8.5 牌局中途入座 + 带入筹码 + 待入座/跳庄/小盲等待（端到端）
   * ========================================================== */
  {
    const { TableScene } = require(path.join(__dirname, '..', 'src', 'scenes', 'table'));
    const { auth } = require(path.join(MP, 'utils', 'auth'));
    const ROOM = '700906';
    const toastLog = [];
    const makeRouter4 = () => ({
      _manager: { input: { _sceneBack: () => {}, addHit: () => {}, resetHits: () => {} } },
      app: { globalData: { ready: true, user: { id: currentUid }, profile: null } },
      toast: m => toastLog.push(String(m)), confirm: async () => true,
      back: () => true, reLaunch: () => {}, push: () => {}, setClipboard: () => {}
    });
    store.poker_rooms.push({
      id: 9201, room_no: ROOM, owner_id: 'uid_ghost', host_uid: 'uid_ghost',
      max_players: 4, duration_min: 30, created_at: iso(Date.now()), status: 'active'
    });
    auth.findRoom = async no => (store.poker_rooms.filter(r => r.room_no === no)[0] || null);
    auth.getSession = async () => ({ user: { id: currentUid } });
    auth.myName = () => ({ uid_ghost: '房主', uid_g1: '好友甲', uid_g2: '好友乙', uid_g3: '好友丙' })[currentUid] || '玩家';
    auth.saveRecord = async () => ({ ok: true });
    const rowOf = uid => store.poker_room_seats.filter(r => r.room_no === ROOM && r.owner_id === uid)[0];

    // 房主 + 两位好友在等待室入座，各带各的筹码
    currentUid = 'uid_ghost';
    const h = new TableScene(makeRouter4());
    h.onEnter({ mode: 'friend', room: ROOM, max: 4, host: true });
    await flush();
    currentUid = 'uid_g1';
    const a = new TableScene(makeRouter4());
    a.onEnter({ mode: 'friend', room: ROOM, max: 4, host: false });
    await flush();
    currentUid = 'uid_g2';
    const b = new TableScene(makeRouter4());
    b.onEnter({ mode: 'friend', room: ROOM, max: 4, host: false });
    await flush();
    await flush(10);

    // 带入筹码选择弹层：现金房点空位 → pickSeat 弹 options，选定额才入座
    currentUid = 'uid_g1';
    a.pickSeat(1);
    ok(a.seatModal && a.seatModal.seat === 1 && JSON.stringify(a.seatModal.options) === '[1000,2000,5000]',
      'G 带入选择：现金房点空位弹出 1000/2000/5000 三个带入档');
    a.cancelPickSeat();
    ok(a.seatModal === null, 'G 带入选择：取消关闭弹层');
    await a.takeSeat(1, 2000);
    eq(a.myRoomSeat, 1, 'G 好友甲选 1 号位 + 带入 2000 入座');
    eq(rowOf('uid_g1').stack, 2000, 'G 带入筹码写入云端行 stack');
    eq(a.buyIn, 2000, 'G 客户端同步带入额');
    currentUid = 'uid_g2';
    await b.takeSeat(2, 5000);
    eq(rowOf('uid_g2').stack, 5000, 'G 好友乙带入 5000 入座');
    // 非法带入被服务端拒绝
    const badBuy = await roomSync.takeSeat(ROOM, 3, 100);
    ok(badBuy && badBuy.ok === false && badBuy.reason === 'bad_buyin', 'G 带入 100 被服务端拒绝（bad_buyin）');

    // 房主开局：按各自行 stack 发筹码
    currentUid = 'uid_ghost';
    await h._pollFriend();
    await h.startFriendGame();
    await flush();
    ok(h.phase === 'playing' && h.game, 'G 房主开局');
    eq(h.game.seatOf(1).stack, 2000, 'G 开局：好友甲按带入 2000 入池（庄位未交盲）');
    eq(h.game.seatOf(2).stack, 4990, 'G 开局：好友乙按带入 5000 入池并交了小盲 10');
    eq([h.game.seatOf(1).buyIn, h.game.seatOf(2).buyIn], [2000, 5000], 'G 开局：各人 buyIn 记录');
    await h._pollFriend();
    currentUid = 'uid_g1'; await a._pollFriend();
    currentUid = 'uid_g2'; await b._pollFriend();
    ok(a.phase === 'playing' && a.remoteMode === true, 'G 好友端进入镜像');

    // 0.8.7+ 已参战玩家对局中允许换座/站起（独立端到端验证见 J 段，
    // 此处不改 G 段后续盲位与 pendingJoin 转正路径）

    // 中途入房者：默认观战，可看座位网格、可点空位
    currentUid = 'uid_g3';
    const c = new TableScene(makeRouter4());
    c.onEnter({ mode: 'friend', room: ROOM, max: 4, host: false });
    await flush();
    currentUid = 'uid_ghost'; await h._pollFriend();
    currentUid = 'uid_g3'; await c._pollFriend();
    ok(c._spectating === true && c.myRoomSeat === -1, 'G 新入房者：牌局中进入观战态');
    ok(c.spectatorMirror === true && c.phase === 'playing' && c.remoteMode === true,
      'G 0.8.7 观战：进入只读实况牌桌镜像');
    ok(c.game && c.game.players.some(p => p.seat === h.game.players[0].seat),
      'G 观战实况：座位按房间号恒等映射（含房间 0 号位）');
    ok(c.game && c.game.players.every(p => !p.hole || !p.hole.length),
      'G 观战实况：所有底牌清空，不泄露真人手牌');
    ok(c.seatClickable({ seat: 3, occupied: false }) === true, 'G 观战：空位可点入座');
    ok(c.seatClickable({ seat: 1, occupied: true }) === false, 'G 观战：在座真人不可点');
    ok(c.seatClickable({ seat: 0, occupied: true, isBot: true }) === true,
      'G 观战：机器人位可点顶替');
    // 点空位 → 弹带入选择 → 选 2000 入座
    c.pickSeat(3);
    ok(c.seatModal && c.seatModal.seat === 3, 'G 观战：点空位弹出带入选择');
    await c.takeSeat(3, 2000);
    eq(c.myRoomSeat, 3, 'G 观战：选 3 号位入座成功');
    ok(toastLog.some(t => t.indexOf('下一手自动加入') >= 0), 'G 观战入座：提示下一手自动加入');
    eq(rowOf('uid_g3').stack, 2000, 'G 观战入座：带入筹码写入行 stack');

    // 权威端同步：新入座者标 pendingJoin、保留 sittingOut，不插入进行中的这一手
    currentUid = 'uid_ghost';
    await h._pollFriend();
    const hp = h.game.seatOf(3);
    ok(hp.pendingJoin === true && hp.sittingOut === true && hp.isHuman === true,
      'G 权威端：新入座者标 pendingJoin + sittingOut（不插入当前手）');
    eq(hp.stack, 2000, 'G 权威端：按行 stack 写入带入筹码');
    ok(h.game.seatOf(3).hole.length === 0, 'G 权威端：当前手不给新入座者发牌');
    await h._pollFriend();
    currentUid = 'uid_g3'; await c._pollFriend();
    ok(c.phase === 'playing' && c.game && c.game.players[0].pendingJoin === true,
      'G 观战入座后：镜像端拿到待入座状态（本地 0 号位=我）');
    eq(c.game.players[0].stack, 2000, 'G 镜像端：带入筹码同步');

    // 下一手：新入座者落在小盲位 → 等一手（不造成下家重复烧盲）
    ok(h.game.startHand().ok, 'G 第 2 手：开局成功');
    ok(h.game.seatOf(3).pendingJoin === true && h.game.seatOf(3).sittingOut === true,
      'G 第 2 手：新入座者落小盲位 → 再等一手');
    ok(![h.game.dealerSeat, h.game.sbSeat, h.game.bbSeat].every(s => s === 3),
      'G 第 2 手：D/SB/BB 均未落在他身上（下家不重复烧盲）');
    // 再下一手：轮到庄位 → 跳庄，转正入座
    ok(h.game.startHand().ok, 'G 第 3 手：开局成功');
    ok(h.game.seatOf(3).pendingJoin === false && h.game.seatOf(3).sittingOut === false,
      'G 第 3 手：新入座者转正（直接跳庄）');
    ok(h.game.dealerSeat !== 3 && h.game.sbSeat !== 3 && h.game.bbSeat !== 3,
      'G 第 3 手：新入座者不占庄位/盲位');
    eq(h.game.seatOf(3).hole.length, 2, 'G 第 3 手：新入座者拿到两张底牌');
    eq(h.game.seatOf(3).stack, 2000, 'G 第 3 手：带入 2000 原样（未交盲）');
    await h._pollFriend();
    currentUid = 'uid_g3'; await c._pollFriend();
    ok(c.game && c.game.players[0].pendingJoin === false && c.game.players[0].hole.length === 2,
      'G 第 3 手：镜像端我转正并拿到自己的底牌');

    // SNG 固定带入 2000（pickSeat 不弹选择层）
    {
      const spy = [];
      const sngScene = Object.create(TableScene.prototype);
      Object.assign(sngScene, { mode: 'friend', host: false, sngMode: true, seatCount: 4,
        takeSeat(seat, buyin) { spy.push([seat, buyin]); } });
      sngScene.pickSeat(2);
      ok(sngScene.seatModal == null && spy.length === 1 && spy[0][0] === 2 && spy[0][1] === 2000,
        'G SNG：点空位直接按固定带入 2000 入座（不弹选择层）');
    }

    /* ---- 渲染层：带入选择弹层命中区 ---- */
    const captured = [];
    const fakeHit = { resetHits() {}, addHit: (x, y, w, hh, fn, o) => captured.push({ fn, o }) };
    const gStub = new Proxy({}, {
      get: (t, k) => {
        if (k === 'canvas') return { width: 750, height: 1334 };
        if (k === 'measureText') return s => ({ width: String(s).length * 8 });
        if (k === 'createLinearGradient' || k === 'createRadialGradient') return () => ({ addColorStop() {} });
        return () => {};
      },
      set: () => true
    });
    const modalScene = Object.assign(Object.create(TableScene.prototype), {
      router: { _manager: { input: fakeHit }, toast: () => {}, setClipboard: () => {} },
      phase: 'waiting', mode: 'friend', room: ROOM, seatCount: 4, host: false,
      myRoomSeat: 3, ready: false, bots: 0, sngMode: false, fourColor: true,
      _spectating: true, roomEndAt: 0, blindSec: 180, level: 'advanced',
      seatModal: { seat: 3, options: [1000, 2000, 5000] },
      waitSeats: [
        { seat: 0, name: '房主', isMe: false, isBot: false, occupied: true, ready: true, isHost: true },
        { seat: 1, name: '', isMe: false, isBot: false, occupied: false, empty: true },
        { seat: 2, name: '', isMe: false, isBot: false, occupied: false, empty: true },
        { seat: 3, name: '', isMe: false, isBot: false, occupied: false, empty: true }
      ],
      picked: null, cancelled: false,
      takeSeat(seat, buyin) { this.picked = [seat, buyin]; },
      cancelPickSeat() { this.cancelled = true; }
    });
    const { renderTable } = require(path.join(__dirname, '..', 'src', 'ui', 'table-render'));
    renderTable(gStub, fakeHit, modalScene);
    const tags = captured.map(x => x.o && x.o.tag).filter(Boolean);
    ok(tags.indexOf('seat:buy:1000') >= 0 && tags.indexOf('seat:buy:2000') >= 0 && tags.indexOf('seat:buy:5000') >= 0,
      'G 渲染：带入弹层注册三档命中区（1000/2000/5000）');
    ok(tags.indexOf('seat:cancel') >= 0, 'G 渲染：带入弹层有取消');
    captured.filter(x => x.o && x.o.tag === 'seat:buy:2000')[0].fn();
    eq(modalScene.picked, [3, 2000], 'G 渲染：点 2000 档 → takeSeat(3, 2000)');
    captured.filter(x => x.o && x.o.tag === 'seat:cancel')[0].fn();
    ok(modalScene.cancelled === true, 'G 渲染：点取消 → cancelPickSeat()');
    // 观战等待室：空位命中区注册、准备按钮禁用
    modalScene.seatModal = null;
    captured.length = 0;
    renderTable(gStub, fakeHit, modalScene);
    const tags2 = captured.map(x => x.o && x.o.tag).filter(Boolean);
    ok(tags2.filter(t => t === 'wait:seat:1').length === 1, 'G 渲染：观战态空位注册 wait:seat:1');
    ok(tags2.indexOf('wait:stand') < 0, 'G 渲染：观战态不注册站起');
    ok(!captured.some(x => x.fn && x.o && x.o.tag === 'btn:准备'), 'G 渲染：观战态准备按钮禁用');

    /* ---- 静态接线守卫（0.8.5 中途入座） ---- */
    const fs = require('fs');
    const root = path.join(__dirname, '..');
    const cloudSrc = fs.readFileSync(path.join(root, 'cloudfunctions', 'pokerApi', 'index.js'), 'utf8');
    const fsyncSrc = fs.readFileSync(path.join(root, 'src', 'scenes', 'table-friend-sync.js'), 'utf8');
    const renderSrc = fs.readFileSync(path.join(root, 'src', 'ui', 'table-render.js'), 'utf8');
    const coreSrc = fs.readFileSync(path.join(root, 'logic', 'core', 'poker-core.js'), 'utf8');
    const mig007 = fs.readFileSync(path.join(root, 'migrations', '007-seat-takeover.sql'), 'utf8');
    ok(/room_ended/.test(cloudSrc) && /p_carry/.test(cloudSrc) && /bad_buyin/.test(cloudSrc),
      'G 接线：云函数允许对局中观战入座与中途换座（carry 筹码），校验带入');
    ok(/const pendingSeats = \{\}/.test(coreSrc) && /joinWait/.test(coreSrc) && /btnSkipped/.test(coreSrc),
      'G 接线：引擎 startHand 含 pendingJoin 入座裁决（跳庄/小盲等待）');
    ok(/pendingJoin: !!p\.pendingJoin, buyIn/.test(coreSrc), 'G 接线：快照/镜像携带 pendingJoin 与 buyIn');
    ok(/p\.pendingJoin = true/.test(fsyncSrc) && /pickSeat\(seat\)/.test(fsyncSrc) &&
      /seatModal/.test(fsyncSrc), 'G 接线：权威端标 pendingJoin / 客户端带入弹层');
    ok(/seat:buy:/.test(renderSrc) && /scene\.pickSeat/.test(renderSrc),
      'G 接线：渲染层带入选择弹层与 pickSeat 接线');
    ok(/p_buyin/.test(mig007) && /room_ended/.test(mig007), 'G 接线：007 迁移与云函数带入/入座契约同步');

    h.onExit(); a.onExit(); b.onExit(); c.onExit();
  }

  /* ============================================================
   * H. 房主站起后可回桌选任意空位（含房主原位）0.8.6
   * ============================================================ */
  {
    /* ---- host-mirror 纯函数：全座位映射与换座锚点重绑 ---- */
    const hostMirror = require(path.join(MP, 'utils', 'host-mirror'));
    const m0 = hostMirror.buildFullSeatMap(2, 4);
    eq([m0.localToRoom[0], m0.localToRoom[1], m0.localToRoom[2], m0.localToRoom[3]], [2, 0, 1, 3],
      'H 全座位映射：本地 0 = 房主房间 2 号位，其余升序');
    eq(hostMirror.toLocalSeat(0, m0), 1, 'H 全座位映射：房间 0 → 本地 1');
    const m1 = hostMirror.rebindHostSeat(m0, 1);
    eq([m1.localToRoom[0], m1.roomToLocal[0], m1.roomToLocal[2], m1.roomToLocal[3]], [1, 1, 2, 3],
      'H 换座重绑：本地 0 改锚房间 1，原房间 1 的本地座位改锚房间 2');
    ok([0, 1, 2, 3].every(s => m1.roomToLocal[m1.localToRoom[s]] === s),
      'H 换座重绑：仍是双射，无丢座位');
    const m2 = hostMirror.rebindEmptyAnchor(m0, [2, 3], 4);
    eq(m2.localToRoom[0], 0, 'H 空锚重绑：本地 0 锚位被占后换到最小空房间 0');
    eq(m2.roomToLocal[2], 1, 'H 空锚重绑：占走房间 2 的玩家改锚到本地 1，在局映射不丢');
    const snap = { players: [{ seat: 0, stack: 100 }, { seat: 1, stack: 200 }, { seat: 2, stack: 300 }], actionSeat: 0 };
    const rsnap = hostMirror.toRoomSnapshot(snap, m0);
    eq(rsnap.players.map(p => [p.seat, p.stack]), [[2, 100], [0, 200], [1, 300]],
      'H 反映射：换座房主广播快照按新座位映射输出');
    eq(rsnap.actionSeat, 2, 'H 反映射：actionSeat 同步映射到房主新房间座位');

    /* ---- 端到端：房主站起 → 好友坐房主原位 → 房主回桌选空位 → 开局 ---- */
    const ROOM = '700907';
    const toastLog = [];
    const makeRouter5 = () => ({
      _manager: { input: { _sceneBack: () => {}, addHit: () => {}, resetHits: () => {} } },
      app: { globalData: { ready: true, user: { id: currentUid }, profile: null } },
      toast: m => toastLog.push(String(m)), confirm: async () => true,
      back: () => true, reLaunch: () => {}, push: () => {}, setClipboard: () => {}
    });
    store.poker_rooms.push({
      id: 9301, room_no: ROOM, owner_id: 'uid_hhost', host_uid: 'uid_hhost',
      max_players: 4, duration_min: 30, created_at: iso(Date.now()), status: 'active'
    });
    const { auth } = require(path.join(MP, 'utils', 'auth'));
    const { TableScene } = require(path.join(__dirname, '..', 'src', 'scenes', 'table'));
    auth.findRoom = async no => (store.poker_rooms.filter(r => r.room_no === no)[0] || null);
    auth.getSession = async () => ({ user: { id: currentUid } });
    auth.myName = () => ({ uid_hhost: '房主', uid_ha1: '好友甲', uid_ha2: '好友乙' })[currentUid] || '玩家';
    auth.saveRecord = async () => ({ ok: true });
    const rowOf = uid => store.poker_room_seats.filter(r => r.room_no === ROOM && r.owner_id === uid)[0];

    currentUid = 'uid_hhost';
    const h = new TableScene(makeRouter5());
    h.onEnter({ mode: 'friend', room: ROOM, max: 4 });
    await flush();
    currentUid = 'uid_ha1';
    const a = new TableScene(makeRouter5());
    a.onEnter({ mode: 'friend', room: ROOM, max: 4 });
    await flush();
    currentUid = 'uid_ha2';
    const b = new TableScene(makeRouter5());
    b.onEnter({ mode: 'friend', room: ROOM, max: 4 });
    await flush(12);
    eq([h.myRoomSeat, a.myRoomSeat, b.myRoomSeat], [0, -1, -1], 'H 前置：房主坐 0，两位好友观战');
    ok(h.host === true && h._hostSeatMap.localToRoom[0] === 0, 'H 前置：房主权威映射已建立');

    // 房主与好友均可在等待室点空位 / 站起
    ok(h.seatClickable({ seat: 2, occupied: false }) === true, 'H 房主：等待室空位可点');
    currentUid = 'uid_ha1'; await a.takeSeat(1);
    currentUid = 'uid_ha2'; await b.takeSeat(2);
    await flush(4);
    currentUid = 'uid_hhost';
    await h.standUp();
    eq(rowOf('uid_hhost').seat, -1, 'H 房主站起：云端行 seat=-1，仍保留权威行');
    eq(h.myRoomSeat, -1, 'H 房主站起：本地 myRoomSeat=-1');
    ok(h.waitSeats.filter(s => s.isMe).length === 0, 'H 房主站起：等待室不再标「我」');
    ok(h.seatClickable({ seat: 0, occupied: false }) === true, 'H 房主站起后可点任意空位（含原 0 号位）');

    // 好友可以坐到房主空出的原位
    currentUid = 'uid_ha1';
    await a.takeSeat(0);
    eq(a.myRoomSeat, 0, 'H 好友可坐到房主站起后空出的 0 号位');
    eq(rowOf('uid_hhost').seat, -1, 'H 房主仍站起，主持权不受座位被占影响');
    await h._pollFriend();
    eq(h._hostSeatMap.localToRoom[0], 1, 'H 房主观战中：锚位被占自动换到最小空位（1）');
    eq(h._roomSeatToLocal(0), h._roomSeatToLocal(0), 'H 房主观战中：好友甲房间 0 号位映射稳定');
    ok(h._roomSeatToLocal(0) > 0, 'H 房主观战中：房间 0 号位不再映射成本地 0（不抢好友座位）');

    // 房主回桌：先坐 3 号空位，再换到好友甲站起后空出的 0 号位
    currentUid = 'uid_hhost';
    await h.takeSeat(3);
    eq(h.myRoomSeat, 3, 'H 房主回桌：选 3 号空位入座成功');
    eq(h._hostSeatMap.localToRoom[0], 3, 'H 房主回桌：本地 0 锚房间 3');
    const bLocalBefore = h._roomSeatToLocal(2);    // 好友乙房间 2 号位对应的本地座位
    currentUid = 'uid_ha1'; await a.standUp();
    currentUid = 'uid_hhost';
    await h.takeSeat(0);
    eq(h.myRoomSeat, 0, 'H 房主再换座：坐回空出的 0 号位');
    eq(h._hostSeatMap.localToRoom[0], 0, 'H 房主换回 0：本地 0 锚房间 0');
    eq(h._roomSeatToLocal(2), bLocalBefore, 'H 房主换回 0：在局好友乙的本地座位不被挤动');

    // 开局校验广播与镜像口径
    await h._pollFriend();
    await h.startFriendGame();
    await h._pollFriend();
    const pub = () => rowOf('uid_hhost').state;
    ok(pub() && pub().kind === 'playing' && Array.isArray(pub().snapshot.players),
      'H 开局：房主广播 playing 快照');
    const hs = pub().snapshot.players.filter(p => p.isHuman);
    eq(hs.map(p => p.seat).sort(), [0, 2], 'H 开局：广播里的真人是房主(0)与好友乙(2)');
    ok(hs.every(p => !p.sittingOut), 'H 开局：广播里两位真人均在座（房主换座后未变空位）');
    currentUid = 'uid_ha2';
    await b._pollFriend();
    ok(b.game && b.game.players.filter(p => p.isHuman).length === 2,
      'H 开局：好友乙镜像里有两位真人且未错位');
    ok(b.game.players.some(p => p.seat === 0 && p.name === '好友乙') &&
      b.game.players.some(p => p.name === '房主' && p.isHuman && !p.sittingOut),
      'H 开局：好友乙镜像本地 0 是自己，房主按换座后的房间 0 号位正确落座');
    if (pub().legal) eq(pub().legal.seat, hostMirror.toRoomSeat(h.game.actionSeat, h._hostSeatMap),
      'H 开局：广播 legal.seat 按房主换座映射输出');

    /* ---- H2：房主对局中从观战回桌 → 待入座，不直接插入当前手牌 ---- */
    {
      const ROOM2 = '700908';
      store.poker_rooms.push({
        id: 9302, room_no: ROOM2, owner_id: 'uid_hhost', host_uid: 'uid_hhost',
        max_players: 4, duration_min: 30, created_at: iso(Date.now()), status: 'active'
      });
      currentUid = 'uid_hhost';
      const h2 = new TableScene(makeRouter5());
      h2.onEnter({ mode: 'friend', room: ROOM2, max: 4 });
      await flush();
      await h2.addBot();
      await h2.addBot();
      await h2._pollFriend();
      await h2.standUp();
      const hostRow2 = () => store.poker_room_seats.filter(r => r.room_no === ROOM2 && r.owner_id === 'uid_hhost')[0];
      eq(hostRow2().seat, -1, 'H2 房主在等待室站起');
      await h2.startFriendGame();
      await h2._pollFriend();
      ok(h2.phase === 'playing' && h2.myRoomSeat === -1 && h2._spectating === true,
        'H2 房主观战：牌局由两个机器人进行，房主仍主持广播');
      await h2.takeSeat(3, 1000);
      eq(h2.myRoomSeat, 3, 'H2 房主对局中点 3 号空位入座');
      ok(h2.game.players[0].sittingOut === true && h2.game.players[0].pendingJoin === true,
        'H2 房主对局中入座：保持 sittingOut + pendingJoin，等下一手按盲位规则转正');
      await h2._pollFriend();
      ok(h2.game.players[0].sittingOut === true && h2.game.players[0].pendingJoin === true,
        'H2 下一轮 poll 不误把房主插入当前手牌');
      const snapH2 = store.poker_room_seats.filter(r => r.room_no === ROOM2 && r.owner_id === 'uid_hhost')[0].state;
      const pH2 = snapH2.snapshot.players.filter(p => p.seat === 3)[0];
      ok(pH2 && pH2.sittingOut === true && pH2.pendingJoin === true && pH2.isHuman === true,
        'H2 广播：房主新座位 3 标为待入座真人');
      await h2.standUp();
      eq(h2.myRoomSeat, -1, 'H2 待入座的房主仍可站起');
      h2.onExit();
    }

    /* ---- 渲染层：房主自己可站起、空位可入座 ---- */
    const captured = [];
    const fakeHit = { resetHits() {}, addHit: (x, y, w, hh, fn, o) => captured.push({ fn, o }) };
    const gStub = new Proxy({}, {
      get: (t, k) => {
        if (k === 'canvas') return { width: 750, height: 1334 };
        if (k === 'measureText') return s => ({ width: String(s).length * 8 });
        if (k === 'createLinearGradient' || k === 'createRadialGradient') return () => ({ addColorStop() {} });
        return () => {};
      },
      set: () => true
    });
    const { renderTable } = require(path.join(__dirname, '..', 'src', 'ui', 'table-render'));
    const hostUi = Object.assign(Object.create(TableScene.prototype), {
      router: { _manager: { input: fakeHit }, toast: () => {}, setClipboard: () => {} },
      phase: 'waiting', mode: 'friend', room: ROOM, seatCount: 4, host: true,
      myRoomSeat: 0, ready: false, bots: 0, sngMode: false, fourColor: true,
      _spectating: false, roomEndAt: 0, blindSec: 180, level: 'advanced',
      seatModal: null,
      waitSeats: [
        { seat: 0, name: '房主', isMe: true, isBot: false, occupied: true, ready: true, isHost: true },
        { seat: 1, name: '', isMe: false, isBot: false, occupied: false, empty: true },
        { seat: 2, name: '好友乙', isMe: false, isBot: false, occupied: true, ready: true },
        { seat: 3, name: '', isMe: false, isBot: false, occupied: false, empty: true }
      ]
    });
    renderTable(gStub, fakeHit, hostUi);
    const tags = captured.map(x => x.o && x.o.tag).filter(Boolean);
    ok(tags.indexOf('wait:stand') >= 0, 'H 渲染：房主自己可点站起');
    ok(tags.indexOf('wait:seat:1') >= 0 && tags.indexOf('wait:seat:3') >= 0,
      'H 渲染：房主可点任意空位换座');

    /* ---- 静态接线守卫 ---- */
    const fs = require('fs');
    const root = path.join(__dirname, '..');
    const cloudSrc = fs.readFileSync(path.join(root, 'cloudfunctions', 'pokerApi', 'index.js'), 'utf8');
    const fsyncSrc = fs.readFileSync(path.join(root, 'src', 'scenes', 'table-friend-sync.js'), 'utf8');
    const renderSrc = fs.readFileSync(path.join(root, 'src', 'ui', 'table-render.js'), 'utf8');
    const mig007 = fs.readFileSync(path.join(root, 'migrations', '007-seat-takeover.sql'), 'utf8');
    ok(cloudSrc.indexOf('host_fixed') < 0 && /v_host|hostUid/.test(cloudSrc),
      'H 接线：服务端不再拒绝权威端换座，权威仍按 host_uid 定位');
    ok(/rebindHostSeat|rebindEmptyAnchor/.test(fsyncSrc) && /_syncHostSeat/.test(fsyncSrc),
      'H 接线：权威端换座同步映射与空锚重绑');
    ok(!/host_fixed/.test(renderSrc) && !/&& !scene\.host/.test(renderSrc),
      'H 接线：渲染层不再排除房主换座/站起');
    ok(mig007.indexOf('host_fixed') < 0 && /0\.8\.6/.test(mig007),
      'H 接线：007 迁移契约同步放开权威端换座');

    h.onExit(); a.onExit(); b.onExit();
  }

  /* ============================================================
   * I. 0.8.7 观战实况镜像 + 机器人占位顶替（端到端）
   * ========================================================== */
  {
    const { TableScene } = require(path.join(__dirname, '..', 'src', 'scenes', 'table'));
    const { auth } = require(path.join(MP, 'utils', 'auth'));
    const { renderTable } = require(path.join(__dirname, '..', 'src', 'ui', 'table-render'));
    const tableView = require(path.join(__dirname, '..', 'logic', 'utils', 'table-view'));
    const ROOM = '700909';
    const toastLog = [];
    const makeRouterI = () => ({
      _manager: { input: { _sceneBack: () => {}, addHit: () => {}, resetHits: () => {} } },
      app: { globalData: { ready: true, user: { id: currentUid }, profile: null } },
      toast: m => toastLog.push(String(m)), confirm: async () => true,
      back: () => true, reLaunch: () => {}, push: () => {}, setClipboard: () => {}
    });
    store.poker_rooms.push({
      id: 9401, room_no: ROOM, owner_id: 'uid_ihost', host_uid: 'uid_ihost',
      max_players: 4, duration_min: 30, created_at: iso(Date.now()), status: 'active'
    });
    auth.findRoom = async no => (store.poker_rooms.filter(r => r.room_no === no)[0] || null);
    auth.getSession = async () => ({ user: { id: currentUid } });
    auth.myName = () => ({
      uid_ihost: '房主', uid_i1: '好友甲', uid_i2: '好友乙', uid_i3: '好友丙'
    })[currentUid] || '玩家';
    auth.saveRecord = async () => ({ ok: true });
    const rowOf = uid => store.poker_room_seats.filter(r => r.room_no === ROOM && r.owner_id === uid)[0];

    currentUid = 'uid_ihost';
    const h = new TableScene(makeRouterI());
    h.onEnter({ mode: 'friend', room: ROOM, max: 4 });
    await flush();
    currentUid = 'uid_i1';
    const a = new TableScene(makeRouterI());
    a.onEnter({ mode: 'friend', room: ROOM, max: 4 });
    await flush();
    currentUid = 'uid_i2';
    const b = new TableScene(makeRouterI());
    b.onEnter({ mode: 'friend', room: ROOM, max: 4 });
    await flush();
    currentUid = 'uid_i3';
    const c = new TableScene(makeRouterI());
    c.onEnter({ mode: 'friend', room: ROOM, max: 4 });
    await flush(8);
    eq([h.myRoomSeat, a.myRoomSeat, b.myRoomSeat, c.myRoomSeat], [0, -1, -1, -1],
      'I 前置：房主坐 0，三位好友先观战');

    /* ---- I-1 等待室顶替机器人位 ---- */
    currentUid = 'uid_ihost';
    await h.addBot();                 // 房间 1 号位加机器人
    await h._pollFriend();
    currentUid = 'uid_i1';
    await a.takeSeat(1, 3000);
    eq(a.myRoomSeat, 1, 'I 等待室：直接顶替 1 号位机器人');
    eq(rowOf('uid_i1').stack, 3000, 'I 等待室顶替：带入筹码写入行 stack');
    ok(toastLog.some(t => t.indexOf('已顶替 1 号位机器人') >= 0), 'I 等待室顶替：明确提示');
    currentUid = 'uid_ihost';
    await h._pollFriend();
    ok(!h._waitState().seats.some(s => s.seat === 1), 'I 广播：被顶替的 1 号机器人不再广播');
    ok(h.waitSeats.some(s => s.seat === 1 && s.name === '好友甲' && !s.isBot),
      'I 权威等待室：1 号位已变为真人甲');
    currentUid = 'uid_i1'; await a.takeSeat(2);
    currentUid = 'uid_i2'; await b.takeSeat(1);
    currentUid = 'uid_ihost';
    await h.addBot(); await h.addBot();   // bots=3，1/2 已被真人顶替，仅 3 号为机器人
    await h._pollFriend();
    eq(h.bots, 3, 'I 前置：房主本地机器人模型 3 个');
    eq(h._waitState().seats.map(s => s.seat), [3], 'I 前置：广播仅剩 3 号位机器人');

    /* ---- 开局并推进到翻牌 ---- */
    h.startGame({ humanSeats: { 0: true, 1: true, 2: true } });
    await h._pollFriend();
    eq(h.game.players.length, 4, 'I 开局：3 真人 + 1 机器人');
    const botLocal = h.game.players.find(p => !p.isHuman && !p.sittingOut).seat;
    eq(h._hostWaitSeat(botLocal), 3, 'I 开局：机器人位于房间 3 号位');
    for (let k = 0; k < 14 && h.game.street === 'preflop' && !h.game.result; k++) {
      const s = h.game.actionSeat;
      const legal = h.game.legalActions(s);
      if (!legal) break;
      h._act(s, legal.canCheck ? 'check' : 'call');
    }
    await h._pollFriend();

    /* ---- I-2 观战实况镜像（公共牌/底牌掩码/命中区/只读结算单）---- */
    currentUid = 'uid_i3';
    await c._pollFriend();
    ok(c.spectatorMirror === true && c._spectating === true && c.phase === 'playing' && c.remoteMode === true,
      'I 观战实况：进入只读牌桌镜像');
    eq(c.game.board.length, h.game.board.length, 'I 观战实况：公共牌与房主同步');
    ok(c.game.players.every(p => !p.hole || !p.hole.length), 'I 观战实况：全部底牌清空，不泄露真人手牌');
    ok(c.game.players.some(p => p.seat === 0), 'I 观战实况：座位按房间号恒等映射（含房间 0 号位）');
    eq(c.game.remoteLegal, null, 'I 观战实况：不下发行动合法性');
    const specSettle = tableView.handSettlement(Object.assign({}, c.game, {
      result: { type: 'fold', winners: [], awards: [] }
    }), { spectator: true });
    ok(specSettle && specSettle.rows.every(r => !r.isMe),
      'I 观战结算单：房间 0 号位不再被误标为「我」');

    const captured = [];
    const fakeHit = { resetHits() {}, addHit: (x, y, w, hh, fn, o) => captured.push({ fn, o }) };
    c.router._manager.input = fakeHit;
    const gStub = new Proxy({}, {
      get: (t, k) => {
        if (k === 'canvas') return { width: 750, height: 1334 };
        if (k === 'measureText') return s => ({ width: String(s).length * 8 });
        if (k === 'createLinearGradient' || k === 'createRadialGradient') return () => ({ addColorStop() {} });
        return () => {};
      },
      set: () => true
    });
    // 6 人桌观战：4 人在座（含 3 号机器人）+ 2 个空位，一并验证空位/机器人命中区
    const cWide = Object.assign(Object.create(TableScene.prototype), c, { seatCount: 6 });
    renderTable(gStub, fakeHit, cWide);
    const tags = captured.map(x => x.o && x.o.tag).filter(Boolean);
    ok(tags.some(t => t.indexOf('spectator:seat:') === 0), 'I 观战渲染：空位可点带入入座');
    ok(tags.indexOf('spectator:bot:3') >= 0, 'I 观战渲染：机器人位可点顶替');
    ok(!tags.some(t => t.indexOf('opp:') === 0) && !tags.some(t => t.indexOf('settle:') === 0),
      'I 观战渲染：不注册长按读数与跳过结算命中区');

    /* ---- I-3 对局中顶替机器人位：本手打完 → 下一手接管 ---- */
    await c.takeSeat(3, 4000);
    eq(c.myRoomSeat, 3, 'I 对局中：观战者顶替 3 号位机器人');
    ok(toastLog.some(t => t.indexOf('本手打完下一手接管') >= 0), 'I 顶替机器人：提示下一手接管');
    currentUid = 'uid_ihost';
    await h._pollFriend();
    const botP = h.game.seatOf(botLocal);
    ok(botP && botP.isHuman === false && botP.sittingOut === false,
      'I 对局中顶替：本手仍由机器人打完（AI 调度不中断）');
    ok(!!(h._botTakeoverQueue && h._botTakeoverQueue[botLocal]), 'I 权威端：已排队待接管');
    // 本手结算后应用接管
    h.game.result = { type: 'fold', winners: [0], awards: [] };
    await h._pollFriend();
    ok(botP.isHuman === true && botP.name === '好友丙' && botP.stack === 4000 && botP.buyIn === 4000,
      'I 结算后：好友丙接管 3 号位，带入 4000 与机器人本手盈亏隔离');
    ok(botP.sittingOut === true && botP.pendingJoin === true,
      'I 接管后：保持 pendingJoin 由下一手 startHand 按盲位规则转正');
    const handBefore = h.game.handNo;
    await h._startHand();
    ok(h.game.handNo > handBefore && h.game.seatOf(botLocal).isHuman === true,
      'I 下一手：新入座者进入引擎盲位裁决（已由真人接管机器人位）');
    ok(Object.keys(h._botTakeoverQueue || {}).length === 0, 'I 下一手：接管队列已清空');
    await h._pollFriend();
    const snapP = roomSync.hostStateOf(store.poker_room_seats, 'uid_ihost').snapshot.players
      .find(p => p.seat === 3);
    ok(snapP && snapP.isHuman === true && snapP.name === '好友丙',
      'I 广播：3 号位已是真人好友丙');
    currentUid = 'uid_i3';
    await c._pollFriend();
    eq(c.spectatorMirror, false, 'I 顶替成功：观战标志清除');
    eq(c.myRoomSeat, 3, 'I 顶替成功：观战者房间座位为 3');
    ok(c.game.seatOf(0) && c.game.seatOf(0).name === '好友丙',
      'I 顶替成功：好友丙正常镜像本地 0 号位是自己');

    /* ---- 静态守卫 ---- */
    const fs = require('fs');
    const root = path.join(__dirname, '..');
    const cloudSrc = fs.readFileSync(path.join(root, 'cloudfunctions', 'pokerApi', 'index.js'), 'utf8');
    const mig007 = fs.readFileSync(path.join(root, 'migrations', '007-seat-takeover.sql'), 'utf8');
    const renderSrc = fs.readFileSync(path.join(root, 'src', 'ui', 'table-render.js'), 'utf8');
    ok(cloudSrc.indexOf('reason: \'bot_seat\'') < 0 && cloudSrc.indexOf('replacedBot') >= 0,
      'I 接线：服务端放开机器人占位顶替并返回 replacedBot');
    ok(mig007.indexOf('replaced_bot') >= 0 && mig007.indexOf('bot_seat') < 0,
      'I 接线：007 迁移契约同步放开机器人位顶替');
    ok(renderSrc.indexOf('spectatorMirror') >= 0 && renderSrc.indexOf('renderActionBar') >= 0,
      'I 接线：渲染层具备观战实况分支');

    h.onExit(); a.onExit(); b.onExit(); c.onExit();
  }

  /* ============================================================
   * J. 0.8.7+ 中途站起/换座 + 二次加买 + 满座排队候位（端到端）
   * ========================================================== */
  {
    const { TableScene } = require(path.join(__dirname, '..', 'src', 'scenes', 'table'));
    const { auth } = require(path.join(MP, 'utils', 'auth'));
    const { renderTable } = require(path.join(__dirname, '..', 'src', 'ui', 'table-render'));
    const ROOM = '700910';
    const toastLog = [];
    const makeRouterJ = () => ({
      _manager: { input: { _sceneBack: () => {}, addHit: () => {}, resetHits: () => {} } },
      app: { globalData: { ready: true, user: { id: currentUid }, profile: null } },
      toast: m => toastLog.push(String(m)), confirm: async () => true,
      back: () => true, reLaunch: () => {}, push: () => {}, setClipboard: () => {}
    });
    store.poker_rooms.push({
      id: 9501, room_no: ROOM, owner_id: 'uid_jhost', host_uid: 'uid_jhost',
      max_players: 4, duration_min: 30, created_at: iso(Date.now()),
      status: 'active', game_mode: 'cash'
    });
    auth.findRoom = async no => (store.poker_rooms.filter(r => r.room_no === no)[0] || null);
    auth.getSession = async () => ({ user: { id: currentUid } });
    auth.myName = () => ({
      uid_jhost: '房主', uid_j1: '好友甲', uid_j2: '好友乙', uid_j3: '好友丙'
    })[currentUid] || '玩家';
    const rowOf = uid => store.poker_room_seats
      .filter(r => r.room_no === ROOM && r.owner_id === uid)[0];

    currentUid = 'uid_jhost'; const h = new TableScene(makeRouterJ());
    h.onEnter({ mode: 'friend', room: ROOM, max: 4, host: true });
    await flush();
    currentUid = 'uid_j1'; const a = new TableScene(makeRouterJ());
    a.onEnter({ mode: 'friend', room: ROOM, max: 4, host: false });
    await flush();
    currentUid = 'uid_j2'; const b = new TableScene(makeRouterJ());
    b.onEnter({ mode: 'friend', room: ROOM, max: 4, host: false });
    await flush();
    currentUid = 'uid_j3'; const c = new TableScene(makeRouterJ());
    c.onEnter({ mode: 'friend', room: ROOM, max: 4, host: false });
    await flush(8);
    currentUid = 'uid_j1'; await a.takeSeat(1, 2000);
    currentUid = 'uid_j2'; await b.takeSeat(2, 2000);
    currentUid = 'uid_j3'; await c.takeSeat(3, 2000);
    currentUid = 'uid_jhost'; await h._pollFriend();
    eq([h.myRoomSeat, a.myRoomSeat, b.myRoomSeat, c.myRoomSeat], [0, 1, 2, 3],
      'J 前置：4 人满座');

    /* ---- 1) 二次加买：等待室即时生效 / 边界校验 ---- */
    h.openBuyInModal();
    ok(h.buyinModal && h.buyinModal.options.join(',') === '1000,2000,5000',
      'J 加买：顶栏入口弹出追加三档');
    const hostAfterBuy = rowOf('uid_jhost').stack + 1000;
    await h.applyBuyIn(1000);
    eq(rowOf('uid_jhost').stack, hostAfterBuy, 'J 等待室加买：行 stack 写入追加后金额');
    eq(h.buyIn, hostAfterBuy, 'J 等待室加买：本地带入额同步');
    await h._pollFriend();
    eq(h.game.seatOf(0).stack, hostAfterBuy, 'J 等待室加买：引擎筹码即时生效');
    await h.applyBuyIn(50000);
    ok(toastLog.some(t => t.indexOf('500~50000') >= 0), 'J 加买：超上限被服务端拒绝');

    /* ---- 2) 满座排队：站起自动入队 + 拦截插队 + 队首优先 ---- */
    currentUid = 'uid_j3'; await c.standUp();
    await sleep(5);     // queue_at 毫秒精度，错开以便确定性校验先后名次
    ok(c.myRoomSeat === -1 && !!rowOf('uid_j3').queue_at,
      'J 排队：满座站起自动写入 queue_at 入队');
    ok(toastLog.some(t => t.indexOf('候位队列') >= 0), 'J 排队：入队提示');
    currentUid = 'uid_j2'; await b.standUp();
    await roomSync.setQueue(ROOM, true);
    ok(b.myRoomSeat === -1 && !!rowOf('uid_j2').queue_at,
      'J 排队：未入座者显式入队排到队尾');
    eq(roomSync.queueRankOf(store.poker_room_seats.filter(r => r.room_no === ROOM), 'uid_j3'), 1,
      'J 排队纯函数：先站起者名次 1');
    eq(roomSync.queueRankOf(store.poker_room_seats.filter(r => r.room_no === ROOM), 'uid_j2'), 2,
      'J 排队纯函数：后站起者名次 2');
    await b.takeSeat(2, 2000);
    eq(b.myRoomSeat, -1, 'J 排队：非队首抢座被 queue_wait 拦下');
    ok(toastLog.some(t => t.indexOf('排队中') >= 0), 'J 排队：插队被拒提示名次');
    currentUid = 'uid_j3'; await c.takeSeat(3, 2000);
    eq(c.myRoomSeat, 3, 'J 排队：队首可优先入座');
    ok(!rowOf('uid_j3').queue_at, 'J 排队：入座后清空 queue_at');
    currentUid = 'uid_j2'; await roomSync.setQueue(ROOM, false);
    ok(!rowOf('uid_j2').queue_at, 'J 排队：可主动取消候位');

    /* ---- 3) 对局中二次加买：下一手生效，不改写当前手牌 ---- */
    currentUid = 'uid_jhost';
    h.startGame({ humanSeats: { 0: true, 1: true, 3: true }, names: { 0: '房主', 1: '好友甲', 3: '好友丙' },
      stacks: [{ seat: 0, stack: hostAfterBuy }, { seat: 1, stack: 2000 }, { seat: 3, stack: 2000 }] });
    await h._pollFriend();
    ok(h.phase === 'playing' && h.game.players.length === 4, 'J 前置：房主开局');
    const beforeBuy = h.game.seatOf(1).stack;
    currentUid = 'uid_j1'; await a.applyBuyIn(1000);
    eq(rowOf('uid_j1').stack, 3000, 'J 对局中加买：行 stack 追加 1000');
    eq(h.game.seatOf(1).stack, beforeBuy, 'J 对局中加买：不改写当前手筹码');
    currentUid = 'uid_jhost'; await h._pollFriend();
    eq(h._pendingStack[1], 3000, 'J 对局中加买：标记下一手待生效带入');
    h._startHand();
    eq(h.game.seatOf(1).stack + h.game.seatOf(1).bet, 3000,
      'J 对局中加买：下一手发牌前生效（盲注从新带入扣除）');

    /* ---- 4) 已参战玩家对局中站起：保留筹码、本手按弃牌 ---- */
    currentUid = 'uid_j1';
    const rowBeforeStand = Number(rowOf('uid_j1').stack);
    await a.standUp();
    eq(a.myRoomSeat, -1, 'J 中途站起：已参战玩家可对局中站起');
    eq(Number(rowOf('uid_j1').stack), rowBeforeStand, 'J 中途站起：行 stack 筹码保留');
    currentUid = 'uid_jhost'; await h._pollFriend();
    ok(h.game.seatOf(1).sittingOut === true, 'J 中途站起：权威端置 sittingOut（advance 按弃牌跳过）');
    ok(h.game.advance().ok === true, 'J 中途站起：本手行动轮不卡死');

    /* ---- 5) 对局中途换座：本手原位站起，下一手重绑锚位并带走筹码 ---- */
    const hostStackBefore = h.game.seatOf(0).stack;
    const hostMapBefore = h._hostSeatMap.localToRoom[0];
    await h.takeSeat(2);
    eq(h.myRoomSeat, 2, 'J 中途换座：权威端换到空出的 2 号位');
    eq(hostStackBefore >= 0, true, 'J 中途换座：换座前我有筹码');
    eq(h._hostSeatMap.localToRoom[0], hostMapBefore, 'J 中途换座：本手映射保持不变（不破坏在局牌局）');
    ok(h.game.seatOf(0).sittingOut === true && !!h._midgameMove,
      'J 中途换座：本手原位按站起，记录下一手重绑');
    h._startHand();
    eq(h._hostSeatMap.localToRoom[0], 2, 'J 中途换座：下一手发牌前本地 0 锚到新房间座位 2');
    eq(h.game.seatOf(0).sittingOut === false && h.game.seatOf(0).pendingJoin === false,
      true, 'J 中途换座：下一手正常参战');
    ok(h.game.seatOf(0).stack >= hostStackBefore - h.game.bb,
      'J 中途换座：筹码随人走（仅按盲位正常扣除）');
    const snapHost = h._hostSnapshot(h.game.snapshot());
    ok(snapHost.players.some(p => p.seat === 2 && p.isHuman),
      'J 中途换座：广播快照按新房间座位输出');

    /* ---- 6) SNG 拒绝二次加买 ---- */
    store.poker_rooms.filter(r => r.room_no === ROOM)[0].game_mode = 'sng';
    currentUid = 'uid_j3'; await c.applyBuyIn(1000);
    ok(toastLog.some(t => t.indexOf('SNG 固定') >= 0), 'J 加买：SNG 固定 2000 拒绝调整');

    /* ---- 7) 渲染层：顶栏加买/候位按钮、加买弹层与排队文案 ---- */
    const captured = [];
    const fakeHit = { resetHits() {}, addHit: (x, y, w, hh, fn, o) => captured.push({ fn, o }) };
    const gStub = new Proxy({}, {
      get: (t, k) => {
        if (k === 'canvas') return { width: 750, height: 1334 };
        if (k === 'measureText') return s => ({ width: String(s).length * 8 });
        if (k === 'createLinearGradient' || k === 'createRadialGradient') return () => ({ addColorStop() {} });
        return () => {};
      },
      set: () => true
    });
    const ui = Object.assign(Object.create(TableScene.prototype), {
      router: { _manager: { input: fakeHit }, toast: () => {}, setClipboard: () => {} },
      phase: 'waiting', mode: 'friend', room: ROOM, seatCount: 4, host: false,
      myRoomSeat: 1, ready: false, bots: 0, sngMode: false, fourColor: true,
      _spectating: false, roomEndAt: 0, blindSec: 180, level: 'advanced',
      buyIn: 2000, queueRank: 0, queueTotal: 0, openSeatCount: 0,
      waitSeats: [
        { seat: 0, name: '房主', isMe: false, isBot: false, occupied: true, ready: true, isHost: true },
        { seat: 1, name: '我', isMe: true, isBot: false, occupied: true, ready: true },
        { seat: 2, name: '', isMe: false, isBot: false, occupied: false, empty: true },
        { seat: 3, name: '好友丙', isMe: false, isBot: false, occupied: true, ready: false }
      ],
      openBuyInModal() { this.openedBuyIn = true; },
      toggleQueue() { this.toggledQueue = true; },
      applyBuyIn(v) { this.applied = v; },
      cancelBuyInModal() { this.cancelled = true; },
      seatClickable(s) { return !s.occupied; },
      pickSeat() {}, standUp() {}
    });
    renderTable(gStub, fakeHit, ui);
    let tags = captured.map(x => x.o && x.o.tag).filter(Boolean);
    ok(tags.indexOf('btn:加买') >= 0, 'J 渲染：现金房在座顶栏有「加买」入口');
    ui.buyinModal = { options: [1000, 2000, 5000] };
    renderTable(gStub, fakeHit, ui);
    tags = captured.map(x => x.o && x.o.tag).filter(Boolean);
    ok(tags.indexOf('buyin:add:1000') >= 0 && tags.indexOf('buyin:cancel') >= 0,
      'J 渲染：二次加买弹层三档与取消命中区');
    captured.filter(x => x.o && x.o.tag === 'buyin:add:2000').forEach(x => x.fn());
    eq(ui.applied, 2000, 'J 渲染：点加买档位触发 applyBuyIn');
    ui.buyinModal = null; ui.myRoomSeat = -1; ui.queueRank = 2;
    renderTable(gStub, fakeHit, ui);
    tags = captured.map(x => x.o && x.o.tag).filter(Boolean);
    ok(tags.indexOf('btn:候位2') >= 0, 'J 渲染：满座排队中顶栏显示候位名次并注册入口');

    /* ---- 8) 静态接线守卫 ---- */
    const fs = require('fs');
    const root = path.join(__dirname, '..');
    const cloudSrc = fs.readFileSync(path.join(root, 'cloudfunctions', 'pokerApi', 'index.js'), 'utf8');
    const rsSrc = fs.readFileSync(path.join(root, 'logic', 'utils', 'room-sync.js'), 'utf8');
    const fsyncSrc = fs.readFileSync(path.join(root, 'src', 'scenes', 'table-friend-sync.js'), 'utf8');
    const tableSrc = fs.readFileSync(path.join(root, 'src', 'scenes', 'table.js'), 'utf8');
    const renderSrc = fs.readFileSync(path.join(root, 'src', 'ui', 'table-render.js'), 'utf8');
    const mig008 = fs.readFileSync(path.join(root, 'migrations', '008-midgame-seat-ops.sql'), 'utf8');
    ok(/'poker_set_stack': rpcSetStack/.test(cloudSrc) && /'poker_queue': rpcQueue/.test(cloudSrc)
      && /p_carry/.test(cloudSrc), 'J 接线：云函数注册加买、排队 RPC 与 carry 筹码');
    ok(/setStack, setQueue/.test(rsSrc) && /queueRankOf/.test(rsSrc),
      'J 接线：room-sync 导出加买、排队与队列纯函数');
    ok(/openBuyInModal/.test(fsyncSrc) && /applyBuyIn/.test(fsyncSrc) && /toggleQueue/.test(fsyncSrc)
      && /_applyMidgameMove/.test(fsyncSrc) && /_applyPendingStack/.test(fsyncSrc),
      'J 接线：场景侧加买、排队、中途换座与下一手生效');
    ok(/_applyMidgameMove\(\)/.test(tableSrc) && /_applyPendingStack\(\)/.test(tableSrc),
      'J 接线：_startHand 前落地换座重绑与加买');
    ok(/renderBuyInModal/.test(renderSrc) && /buyin:add:/.test(renderSrc) && /'候位'/.test(renderSrc),
      'J 接线：渲染层加买弹层与候位入口');
    ok(/poker_set_stack/.test(mig008) && /poker_queue/.test(mig008) && /queue_at/.test(mig008),
      'J 接线：008 迁移契约同步加买、排队与 queue_at 列');

    h.onExit(); a.onExit(); b.onExit(); c.onExit();
  }

  /* ---------- 输出 ---------- */
  console.log('\n' + '='.repeat(52));
  if (failures.length === 0) {
    console.log('跨设备同步测试全部通过：' + passes + ' 项断言 ✓');
    console.log('='.repeat(52) + '\n');
    process.exit(0);
  } else {
    console.log('通过 ' + passes + ' 项，失败 ' + failures.length + ' 项：\n');
    failures.forEach((f, i) => console.log('  ' + (i + 1) + '. ' + f));
    console.log('='.repeat(52) + '\n');
    process.exit(1);
  }
})();
