/**
 * 云函数 pokerApi —— 「概率与博弈」小游戏后端（微信云开发，复用 condemned-mite 环境）
 *
 * 结构：单个云函数按 action 分发
 *   - action = 'login' / 'whoami'：返回调用方 openid（跨账号环境共享下取 FROM_OPENID）
 *   - action = 'db'：给客户端 cloud.js 的轻量查询构造器用（select/insert/update/delete），
 *                    服务端强制 owner_id = 调用方 openid，并复刻 004 触发器（is_host 由房间 owner 决定）
 *   - action = 'rpc'：复刻原 PostgreSQL 的 12 个 poker_* rpc（房卡/战绩/建房/复盘/房间保留/权威迁移/换座）
 *
 * 集合：poker_profiles / poker_records / poker_rooms / poker_room_seats /
 *       poker_card_ledger / poker_hand_replays
 *（集合名与 migrations SQL 里的 PostgreSQL 表一一对应，客户端 cloud.js 原样传入）
 *
 * 写 rpc 事务化（review P1-5）：扣卡 / 每日领卡 / 对局奖励 / 战绩 / 建房 5 个写 rpc
 * 全部走 db.runTransaction。此前「查余额 → update 档案 → add 流水」是三段分离的
 * 普通写，中间任一步失败都留下半截状态（扣了卡没流水 / 建了房没扣卡的免卡孤儿房）。
 * 微信云开发事务**内不支持 .where() 查询**，幂等键因此改用确定性文档 _id
 * （ledgerDocId / roomNo 文档）：写前 doc(id).get() 探测 + doc(id).set() 写入，
 * 用 _id 唯一性复刻 PostgreSQL 的 UNIQUE (owner_id, token) 索引。历史自动 _id 的
 * 旧流水行事务内探不到，幂等预查先在事务外按数据字段 findOne 一次（见各 rpc 注释）。
 * 业务失败用 bizFail 错误对象在事务回调里 throw（触发回滚），runTx 收网时还原成
 * 返回值，对调用方如同没进过事务；RPC 名 / 参数 / 返回结构 / reason 文案与 001~005
 * 迁移契约保持一致。
 *
 * 同批修复：getAll 分页取全量（原单次 .limit(1000) 超 1000 行会**静默截断**）、
 * rpcPurgeRoom 连带清该房全部座位行（孤儿座位会混进同号新房的状态判定）、
 * rpcCreateRoom 的 p_dur 夹取 0..600 分钟（防客户端传超大时长长期占房）。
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

// 分页读全量的单页大小（微信云开发单次 .get() 上限 1000，恰好对齐）
const PAGE_SIZE = 1000;
// 分页总上限：防 where 条件异常 / 服务端数据事故导致的死循环分页。
// 20 页 × 1000 = 20000 行已远超本项目任何集合的合理量级。
const MAX_SCAN_ROWS = 20000;

/**
 * 分页取全量：单次 .limit(1000) 超过 1000 行会**静默截断**（首查时点后写入的
 * 行会整段漏掉，rpc 的幂等预查/房间预查也随之失真），因此循环 skip 分页，
 * 取到不足一页（= 自然末尾）即停。skip 翻页在流式插入场景有极小概率漏行或
 * 重复，但这里全部是低频管理查询（按索引字段 where），量级远不到临界。
 */
async function getAll(coll, where) {
  const out = [];
  let skip = 0;
  while (skip < MAX_SCAN_ROWS) {
    const r = await db.collection(coll).where(where || {}).skip(skip).limit(PAGE_SIZE).get();
    const rows = (r && r.data) || [];
    for (let i = 0; i < rows.length; i++) out.push(rows[i]);
    if (rows.length < PAGE_SIZE) break;   // 不是整页 → 已经到末尾
    skip += PAGE_SIZE;
  }
  return out;
}

/** 只取首行：独立 limit(1) 查询，避免为拿一行拉全量分页 */
async function findOne(coll, where) {
  const r = await db.collection(coll).where(where || {}).limit(1).get();
  return (r && r.data && r.data[0]) || null;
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

/* ---------------- 事务辅助（写 rpc 事务化，review P1-5） ---------------- */

/**
 * 确定性流水文档 id：'L_' + uid + '_' + 清洗后的 token。
 * 微信云开发事务内不支持 .where() 查询，幂等只能靠「确定性 _id 探测 + set 写入」，
 * 用 _id 唯一性复刻 PostgreSQL 的 UNIQUE (owner_id, token) 索引。
 * 现有 token 形态：房间号（6 位纯数字）、'daily:YYYY-MM-DD'、'hands:N'、
 * 客户端兜底 'rc_时间戳_随机串'——清洗把非 [A-Za-z0-9_-] 全折叠为 '_'，清洗后
 * 仍冲突的原始 token 组合在清洗前也冲突（映射保持同碰撞关系，不会产生新的
 * 幂等误命中）；不同 uid 天然分流。旧流水是自动 _id（见各 rpc 的事务外预查）。
 */
function ledgerDocId(uid, token) {
  return 'L_' + uid + '_' + String(token).replace(/[^A-Za-z0-9_-]/g, '_');
}

/**
 * 0.8.5 座位锁的确定性 _id：房间号 + 座位号，跨 uid 唯一。
 * 云开发事务内不支持 .where()，两个好友同时点同一空位时无法在事务里全局
 * 查「有没有人刚坐下」，所以用确定性文档做 CAS（与房号/幂等键同一套办法）。
 * 借 C.ledger 集合存放（reason='take_seat'），不新增集合与权限策略。
 */
function seatLockId(roomNo, seat) {
  return 'S_' + String(roomNo).replace(/[^A-Za-z0-9_-]/g, '_') + '_' + Number(seat);
}

/**
 * 事务内按文档 id 读：文档不存在时 doc().get() 在部分 SDK 版本会抛错，
 * 统一转 null，让调用方以「读不到 == 不存在」的口径处理。
 */
async function txnGet(t, coll, id) {
  try {
    const r = await t.collection(coll).doc(id).get();
    return (r && r.data) || null;
  } catch (e) {
    return null;
  }
}

/**
 * 业务失败信号：事务回调里 throw 它 → 数据库回滚（已写的半截状态全部撤销），
 * runTx 收网时还原成该对象作为 rpc 返回值。不 throw 的话事务会正常提交，
 * 「余额不足 / 房间号冲突」这类校验失败就变成带副作用的成功了。
 */
function bizFail(obj) {
  const e = new Error('biz');
  e.biz = obj;
  return e;
}

/**
 * 事务入口：业务失败（biz 标记）原样还原返回，其余错误（网络 / 事务冲突 /
 * SDK 异常）继续上抛由 exports.main 统一 catch 成 error 响应——这类失败
 * 调用方重试是安全的（事务保证无半截状态）。
 * wx-server-sdk 的事务在部分封装下会把回调 throw 的错误包进 e.cause，两处都认。
 */
async function runTx(fn) {
  try {
    return await db.runTransaction(async t => fn(t));
  } catch (e) {
    if (e && e.biz) return e.biz;
    if (e && e.cause && e.cause.biz) return e.cause.biz;
    throw e;
  }
}

/** 事务内读档案并算余额（余额只信事务内快照，事务外读到的可能已被并发写改变） */
function profileBal(p) {
  return p ? (Number(p.room_cards) || 0) : 0;
}

/* ---------------- 10 个 rpc（复刻 migrations 001~005 语义；写 rpc 走事务） ---------------- */

/**
 * 扣卡 rpc（001 契约）。幂等分两段：事务外先查旧流水（历史数据是自动 _id，
 * 事务内探不到）；事务内再探确定性 _id，拦住「预查后、事务前」另一并发请求
 * 刚写入的行（doc id 相同的两个并发 set 会被数据库串行化，后到者看得到）。
 */
async function rpcConsumeRoomCard(uid, p) {
  const count = Number(p.p_count);
  const token = p.p_token == null ? null : String(p.p_token);
  if (!uid) return { ok: false, reason: '未登录' };
  if (!count || count <= 0) return { ok: false, reason: '扣减数量非法' };
  const profile = await getProfile(uid);
  if (!profile) return { ok: false, reason: '档案不存在' };
  if (token) {
    // 事务外幂等预查：兼容旧实现的自动 _id 流水（事务内探不到这些历史行）。
    // 旧幂等命中也要回当前真实余额——预查与返回之间余额可能被别处改过。
    const legacy = await findOne(C.ledger, { owner_id: uid, token });
    if (legacy) {
      const latest = await getProfile(uid);
      return { ok: true, roomCards: profileBal(latest || profile), reason: '幂等命中' };
    }
  }
  return runTx(async t => {
    // 事务内重读：余额只信事务快照，事务外 profile.room_cards 不可信
    const prof = await txnGet(t, C.profile, profile._id);
    if (!prof) throw bizFail({ ok: false, reason: '档案不存在' });
    const cur = profileBal(prof);
    if (token) {
      const dup = await txnGet(t, C.ledger, ledgerDocId(uid, token));
      if (dup) return { ok: true, roomCards: cur, reason: '幂等命中' };
    }
    if (cur < count) throw bizFail({ ok: false, reason: '房卡不足' });
    const next = cur - count;
    await t.collection(C.profile).doc(profile._id).update({ data: { room_cards: next } });
    const entry = {
      owner_id: uid, delta: -count, reason: 'consume_room', token,
      balance_after: next, created_at: nowIso()
    };
    // 有 token 用确定性 _id set（幂等由 _id 唯一性兜底）；无 token 无幂等键，
    // 只能 add（客户端兜底 token 总是生成，走不到这，保留 add 以兼容契约）
    if (token) await t.collection(C.ledger).doc(ledgerDocId(uid, token)).set({ data: entry });
    else await t.collection(C.ledger).add({ data: entry });
    return { ok: true, roomCards: next };
  });
}

/** 每日领卡（001 契约）：幂等键 daily:<北京时间日期>，日期由服务端定（防改设备时间绕过） */
async function rpcClaimDaily(uid) {
  if (!uid) return { ok: false, reason: '未登录' };
  const profile = await getProfile(uid);
  if (!profile) return { ok: false, reason: '档案不存在' };
  const day = beijingDate();
  const token = 'daily:' + day;
  // 事务外预查旧流水（自动 _id 的历史行，事务内探不到），命中直接短路
  if (await findOne(C.ledger, { owner_id: uid, token })) {
    const latest = await getProfile(uid);
    return { ok: true, gained: 0, roomCards: profileBal(latest || profile), reason: '今日已领取' };
  }
  return runTx(async t => {
    const prof = await txnGet(t, C.profile, profile._id);
    if (!prof) throw bizFail({ ok: false, reason: '档案不存在' });
    const cur = profileBal(prof);
    // 事务内再探确定性流水行：拦住预查后并发方刚写入的领卡
    if (await txnGet(t, C.ledger, ledgerDocId(uid, token))) {
      return { ok: true, gained: 0, roomCards: cur, reason: '今日已领取' };
    }
    const next = cur + 2;
    await t.collection(C.profile).doc(profile._id).update({
      data: { room_cards: next, last_checkin: day }
    });
    await t.collection(C.ledger).doc(ledgerDocId(uid, token)).set({
      data: { owner_id: uid, delta: 2, reason: 'daily', token, balance_after: next, created_at: nowIso() }
    });
    return { ok: true, gained: 2, roomCards: next };
  });
}

/** 对局奖励（001 契约）：满 10 手领 1 张、单次最多 5 张，基准 bonus_base 防重领 */
async function rpcClaimHands(uid) {
  if (!uid) return { ok: false, reason: '未登录' };
  const profile = await getProfile(uid);
  if (!profile) return { ok: false, reason: '档案不存在' };
  return runTx(async t => {
    // 事务内重读并重算：hands/base 只以事务内快照为准（并发 saveRecord 会推进它们）
    const prof = await txnGet(t, C.profile, profile._id);
    if (!prof) throw bizFail({ ok: false, reason: '档案不存在' });
    const cards = profileBal(prof);
    const hands = Number(prof.total_hands) || 0;
    const base = Number(prof.bonus_base) || 0;
    const diff = Math.max(0, hands - base);
    const n = Math.min(5, Math.floor(diff / 10));
    if (n <= 0) {
      return { ok: true, gained: 0, roomCards: cards, reason: '还差 ' + (10 - (diff % 10)) + ' 手' };
    }
    const nextBase = base + n * 10;
    const next = cards + n;
    // 幂等：相同 token 的确定性流水已存在 → 不再发（bonus_base 已推进过，口径自洽）
    if (await txnGet(t, C.ledger, ledgerDocId(uid, 'hands:' + nextBase))) {
      return { ok: true, gained: 0, roomCards: cards, reason: '已发放' };
    }
    await t.collection(C.profile).doc(profile._id).update({
      data: { room_cards: next, bonus_base: nextBase }
    });
    await t.collection(C.ledger).doc(ledgerDocId(uid, 'hands:' + nextBase)).set({
      data: { owner_id: uid, delta: n, reason: 'hand_bonus', token: 'hands:' + nextBase, balance_after: next, created_at: nowIso() }
    });
    return { ok: true, gained: n, roomCards: next };
  });
}

/**
 * 战绩上报（001 契约）：插入战绩行 + 档案累计（total_hands/wins/net）同事务推进。
 * 战绩行是纯追加写（无幂等键），事务内 add 后把生成的 _id 回填进返回 doc。
 */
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
  // 事务外拿档案 _id 只用于事务内 doc 定位；累计值不信事务外快照，事务内重读
  const profile = await getProfile(uid);
  const res = await runTx(async t => {
    const add = await t.collection(C.record).add({ data: doc });
    if (profile) {
      const prof = await txnGet(t, C.profile, profile._id);
      if (prof) {
        await t.collection(C.profile).doc(profile._id).update({
          data: {
            total_hands: (Number(prof.total_hands) || 0) + 1,
            total_wins: (Number(prof.total_wins) || 0) + (won ? 1 : 0),
            total_net: (Number(prof.total_net) || 0) + net
          }
        });
      }
    }
    return add;
  });
  doc._id = res && res._id;
  return doc;
}

/**
 * 原子建房（003/005 契约）：余额校验 + 房号占用探测 + 扣卡 + 流水 + 建房
 * **同一事务**完成。此前「先 add 房间、再扣卡」两段分离，扣卡失败会留下
 * 免卡孤儿房；事务化后任一步 bizFail 全部回滚，不留任何中间态。
 * 房间文档改用确定性 _id = 'room_' + 房号：事务内不支持 .where()，房号占用
 * 检查改为 doc(roomId) 探测，_id 唯一性天然防两个并发请求建出同号房。
 */
async function rpcCreateRoom(uid, p) {
  if (!uid) return { ok: false, reason: '未登录' };
  const profile = await getProfile(uid);
  if (!profile) return { ok: false, reason: '档案不存在' };
  const maxPlayers = Math.min(9, Math.max(2, Number(p.p_max) || 6));
  // p_dur 夹取 0..600 分钟：客户端时长选项只有 不限/30/60/90，超出上限的值
  // 一定是异常/恶意输入——不夹取等于「传个大数就能长期占房」。
  const durationMin = Math.min(600, Math.max(0, Number(p.p_dur) || 0));
  // 赛制（005）：好友房可以是普通玩法（cash）或 SNG 淘汰赛（sng）。
  // 客户端参数一律夹取：game_mode 只认两个值，blind_up_sec 钳 30..600 秒，
  // 非 sng 的房间恒为 0（普通玩法不涨盲）。
  const gameMode = String(p.p_mode || '') === 'sng' ? 'sng' : 'cash';
  const blindUpSec = gameMode === 'sng'
    ? Math.min(600, Math.max(30, Number(p.p_blind) || 180))
    : 0;
  const cardsOut = profileBal(profile);
  if (cardsOut < 1) return { ok: false, reason: '房卡不足', roomCards: cardsOut };
  for (let i = 0; i < 5; i++) {
    const roomNo = String(100000 + Math.floor(Math.random() * 900000));
    const roomId = 'room_' + roomNo;
    // 事务外按数据字段预查房号占用：命中直接换号，别为一个坏号白开一次事务。
    // 历史房间行是自动 _id（事务内探不到），这道预查同时兜住历史行。
    if (await findOne(C.room, { room_no: roomNo })) continue;
    try {
      // runTx 会把 bizFail 还原为返回值（不抛异常），所以 __retry 必须从返回值上
      // 判定并 continue 换号；否则内部标记会原样返回给客户端、重试分支永不触发。
      const res = await runTx(async t => {
        // 事务内重读余额：只信事务快照（事务外读值可能已被并发扣空）
        const prof = await txnGet(t, C.profile, profile._id);
        if (!prof) throw bizFail({ ok: false, reason: '档案不存在' });
        const cur = profileBal(prof);
        if (cur < 1) throw bizFail({ ok: false, reason: '房卡不足', roomCards: cur });
        // 事务内再探同号房：预查与本事务之间可能有人抢先建了这个号 → 换号重试
        if (await txnGet(t, C.room, roomId)) throw bizFail({ ok: false, __retry: true });
        // 同 uid 同 token 已有扣卡流水（与幂等口径一致）→ 这个号已被账务占过，换号
        if (await txnGet(t, C.ledger, ledgerDocId(uid, roomNo))) {
          throw bizFail({ ok: false, __retry: true });
        }
        const next = cur - 1;
        const roomDoc = {
          owner_id: uid, room_no: roomNo, mode: 'friend',
          max_players: maxPlayers, duration_min: durationMin,
          game_mode: gameMode, blind_up_sec: blindUpSec,
          // 0.8.4 权威端可迁移：host_uid 是「当前发牌/广播权威」，初始 = owner；
          // 房主离场后由 poker_handover_host 事务化改写给在线真人好友。
          // owner_id 仍是房卡/关房/复盘的归属，两者分离。
          host_uid: uid, host_handover_at: null,
          status: 'active', created_at: nowIso(), expires_at: null, last_hand_at: null
        };
        await t.collection(C.profile).doc(profile._id).update({ data: { room_cards: next } });
        await t.collection(C.ledger).doc(ledgerDocId(uid, roomNo)).set({
          data: { owner_id: uid, delta: -1, reason: 'consume_room', token: roomNo, balance_after: next, created_at: nowIso() }
        });
        await t.collection(C.room).doc(roomId).set({ data: roomDoc });
        return {
          ok: true, room_no: roomNo, roomCards: next,
          max_players: maxPlayers, duration_min: durationMin,
          game_mode: gameMode, blind_up_sec: blindUpSec
        };
      });
      if (res && res.__retry) continue;
      return res;
    } catch (e) {
      // 兼容 SDK 未走 runTx 收网、直接透传 biz 异常的情况；其它异常原样上抛
      if (e && ((e.biz && e.biz.__retry) || (e.cause && e.cause.biz && e.cause.biz.__retry))) continue;
      throw e;
    }
  }
  return { ok: false, reason: '房间号生成失败，请重试' };
}

/**
 * 0.8.4 权威端迁移（用户反馈「好友房房主离桌就卡住，要打到整桌倒计时」）。
 *
 * 语义：poker_rooms.owner_id 是房间归属（房卡/关房/复盘），host_uid 才是
 * 「当前发牌 + 广播快照的权威端」。房主掉线/离场后，只要
 *   ① 房间仍在整桌倒计时内（限时房 created_at+duration_min；不限时房 24h TTL）
 *   ② 除当前权威外还有在线真人好友（纯 AI 桌/单人房不满足 → 客户端按旧口径收尾）
 * 就把 host_uid 事务化 CAS 给「在线真人中座位号最小」的那位，由他接管牌局。
 * 选举规则放在服务端且确定性：多个好友同时发起时只有当选者能改成功，
 * 其它端拿到 already_handed / not_elected 后按返回的 host_uid 继续镜像。
 *
 * 并发正确性：事务内重读房间行比对 host_uid 仍等于预读值，避免预读与事务之间
 * 已被别人接管造成二次改写；事务内不支持 .where()，全部按确定性 _id 读写。
 */
async function rpcHandoverHost(uid, p) {
  if (!uid) return { ok: false, reason: '未登录' };
  const roomNo = p && p.p_room;
  const room = await findOne(C.room, { room_no: roomNo, status: 'active' });
  if (!room) return { ok: false, reason: 'room_gone' };
  const hostUid = room.host_uid || room.owner_id;

  // 整桌倒计时：限时房按建房时刻 + duration_min；不限时房按 24h TTL（与
  // auth.roomExpired 同口径），避免权威反复迁移把房间挂成永生房。
  const created = Date.parse(room.created_at || '') || 0;
  const dur = (Number(room.duration_min) || 0) * 60000;
  const endAt = created ? created + (dur || 24 * 3600 * 1000) : 0;
  if (endAt && Date.now() >= endAt) {
    return { ok: false, reason: 'room_expired', host_uid: hostUid, room_end_at: endAt };
  }

  const seats = await getAll(C.seat, { room_no: roomNo });
  const now = Date.now();
  // 与客户端 roomSync.isOnline 同口径（OFFLINE_MS=15s）
  const fresh = r => {
    const t = r && r.heartbeat_at && Date.parse(r.heartbeat_at);
    return !!t && (now - t) <= 15000;
  };
  const hostRow = seats.filter(r => r.owner_id === hostUid)[0];
  if (hostRow && fresh(hostRow)) {
    return { ok: false, reason: 'host_alive', host_uid: hostUid, room_end_at: endAt };
  }

  // 在线真人好友（不含当前权威），按座位升序 + uid 兜底，确定性选出唯一接管者
  const others = seats
    .filter(r => r.owner_id !== hostUid && fresh(r) && Number(r.seat) >= 0)
    .sort((a, b) => (Number(a.seat) - Number(b.seat)) ||
      String(a.owner_id).localeCompare(String(b.owner_id)));
  if (!others.length) {
    // 纯 AI 对战房（房主 + 机器人，无真人好友）：房主离桌即结束整桌，客户端收尾
    return { ok: false, reason: 'no_friend', host_uid: hostUid, room_end_at: endAt };
  }
  const elected = others[0];
  if (elected.owner_id !== uid) {
    return { ok: false, reason: 'not_elected', host_uid: hostUid,
      next_host_uid: elected.owner_id, room_end_at: endAt };
  }

  return runTx(async t => {
    const cur = await txnGet(t, C.room, room._id);
    if (!cur || cur.status !== 'active') throw bizFail({ ok: false, reason: 'room_gone' });
    const curHost = cur.host_uid || cur.owner_id;
    if (curHost !== hostUid) {
      return { ok: false, reason: 'already_handed', host_uid: curHost, room_end_at: endAt };
    }
    await t.collection(C.room).doc(room._id)
      .update({ data: { host_uid: uid, host_handover_at: nowIso() } });
    return { ok: true, host_uid: uid, room_end_at: endAt };
  });
}

/**
 * 0.8.5 好友房换座（用户反馈「输入房号进入后可以点空位坐下，也能站起换到任意空位」）。
 *
 * 语义：p_seat = 目标房间座位号，-1 表示站起（回到观战，不删行、不算离房）。
 * 0.8.6：权威端（房主/迁移后的接管者）同样可以站起并重新坐到任意空位——
 * 权威身份绑定 host_uid 而非座位号，其本地引擎仍以「我=本地 0 号位」建局，
 * 换座只把本地 0 锚定的空房间座位换到新空位，不影响其他在局玩家的座位映射。
 * 0.8.7：观战者可顶替机器人位入座；0.8.7+ 已参战玩家也可对局中站起/换座：
 *   本手原座位按中途站起（引擎 advance 视作弃牌），新座位带当前筹码 pendingJoin，
 *   下一手 startHand 按「跳庄 / 小盲位等待 / 大盲补盲」转正，不破坏本手牌局。
 *   满座站起者自动进入 queue_at 排队，空位按排队先后优先分配（queue_wait）。
 *
 * 并发正确性（两人同时点同一空位）：事务内不支持 .where()，故用确定性座位锁文档
 * seatLockId(roomNo, seat) 做 CAS；事务外先按在线真人行/机器人广播位预查一遍，
 * 兼容旧客户端直接写 seat 列留下的行。锁主已离线或不再坐该位时按过期锁自愈清理。
 */
async function rpcTakeSeat(uid, p) {
  if (!uid) return { ok: false, reason: '未登录' };
  const roomNo = p && p.p_room;
  const want = Number(p && p.p_seat);
  if (!roomNo) return { ok: false, reason: 'room_gone' };
  if (!Number.isInteger(want) || want < -1) return { ok: false, reason: 'bad_seat' };
  const room = await findOne(C.room, { room_no: roomNo, status: 'active' });
  if (!room) return { ok: false, reason: 'room_gone' };
  const maxPlayers = Number(room.max_players) || 6;
  if (want >= maxPlayers) return { ok: false, reason: 'bad_seat' };

  const seats = await getAll(C.seat, { room_no: roomNo });
  const now = Date.now();
  const fresh = r => {
    const t = r && r.heartbeat_at && Date.parse(r.heartbeat_at);
    return !!t && (now - t) <= 15000;   // 与 roomSync.isOnline / OFFLINE_MS 同口径
  };
  const hostUid = room.host_uid || room.owner_id;
  const state = (seats.filter(r => r.owner_id === hostUid)[0] || {}).state;
  const kind = state && state.kind;
  // 已结算（ended）的房间不再接受入座/换座；waiting 与 playing 均可自由换座/站起。
  if (kind === 'ended') return { ok: false, reason: 'room_ended' };
  const mine = seats.filter(r => r.owner_id === uid)[0];
  if (!mine) return { ok: false, reason: 'no_row' };
  const oldSeat = Number(mine.seat);
  const snapPlayers = (kind === 'playing' && state && state.snapshot && Array.isArray(state.snapshot.players))
    ? state.snapshot.players : null;

  // 带入筹码（0.8.5 / 0.8.7+）：
  //   - 新入座（oldSeat < 0）：SNG 固定 2000，现金房 500..50000；
  //   - 中途换座（oldSeat >= 0 且 want !== oldSeat）：默认沿用人当前筹码（行 stack），
  //     客户端可传 p_carry（0..50000）把引擎实测余额带回，避免盲注/下注后行 stack 过期；
  //     SNG 换座同样沿用当前筹码，不重置为 2000。
  const carry = Number(p && p.p_carry);
  const midSwitch = kind === 'playing' && oldSeat >= 0;
  let buyin = 0;
  if (Number.isFinite(carry) && carry >= 0 && carry <= 50000) {
    buyin = Math.round(carry);
  } else if (midSwitch) {
    buyin = Number(mine.stack) > 0 ? Number(mine.stack) : 1000;
  } else if (room.game_mode === 'sng') {
    buyin = 2000;
  } else {
    const rawBuy = Number(p && p.p_buyin);
    if (Number.isFinite(rawBuy) && rawBuy > 0) {
      if (!Number.isInteger(rawBuy) || rawBuy < 500 || rawBuy > 50000) return { ok: false, reason: 'bad_buyin' };
      buyin = rawBuy;
    } else {
      buyin = Number(mine.stack) > 0 ? Number(mine.stack) : 1000;
    }
  }

  // 满座判定（含我当前座位 / 机器人广播位）：用于站起时自动排到队尾
  const botRoomSeats = {};
  if (kind === 'waiting' && state && Array.isArray(state.seats)) {
    state.seats.forEach(s => { if (s && s.kind === 'bot') botRoomSeats[Number(s.seat)] = true; });
  } else if (snapPlayers) {
    snapPlayers.forEach(s => { if (s && !s.isHuman && !s.sittingOut) botRoomSeats[Number(s.seat)] = true; });
  }
  const occupiedCount = (() => {
    const used = Object.assign({}, botRoomSeats);
    seats.forEach(r => { if (fresh(r) && Number(r.seat) >= 0) used[Number(r.seat)] = true; });
    return Object.keys(used).filter(k => Number(k) >= 0 && Number(k) < maxPlayers).length;
  })();
  const oldLockId = oldSeat >= 0 ? seatLockId(roomNo, oldSeat) : '';

  if (want === -1) {
    // 站起保留行 stack；满座时自动排到 queue_at 队尾，等有空位优先回桌
    const queued = occupiedCount >= maxPlayers;
    return runTx(async t => {
      const cur = await txnGet(t, C.seat, mine._id);
      if (!cur) throw bizFail({ ok: false, reason: 'no_row' });
      await t.collection(C.seat).doc(mine._id)
        .update({ data: { seat: -1, ready_hand: 0, queue_at: queued ? nowIso() : null, heartbeat_at: nowIso() } });
      if (oldLockId) await t.collection(C.ledger).doc(oldLockId).remove();
      return { ok: true, seat: -1, queued, queue: queued };
    });
  }
  // 排队候位：有更早的在线排队者时不允许插队（队首可优先选任意空位）
  const qAhead = seats.filter(r => r.owner_id !== uid && Number(r.seat) === -1 &&
      r.queue_at && fresh(r) &&
      (mine.queue_at ? Date.parse(r.queue_at) < Date.parse(mine.queue_at) : true))
    .sort((a, b) => Date.parse(a.queue_at) - Date.parse(b.queue_at));
  if (qAhead.length) return { ok: false, reason: 'queue_wait', queue_rank: qAhead.length + 1 };
  // 0.8.7 机器人占位可直接顶替：等待室看广播 waiting.seats，对局中看快照里
  // 「非真人且未 sittingOut」的座位。服务端只负责把真人行写上目标座位与买入筹码，
  // 并标 replacedBot/pending 供权威端裁决生效时点：
  //   - 等待室：权威端下一轮 poll 立即把该座由机器人切为真人；
  //   - 对局中：本手仍由机器人打完并结算，下一手 startHand 才由真人接管
  //     （不破坏本手底牌/盲位/下注归属；真人带入以行内 stack 为准）。
  const replacedBot = !!(kind === 'waiting' && state && Array.isArray(state.seats) &&
      state.seats.some(s => Number(s && s.seat) === want && s.kind === 'bot')) ||
    !!(snapPlayers && snapPlayers.some(x => Number(x && x.seat) === want && !x.isHuman && !x.sittingOut));
  // 在线真人占位（含权威端）：预查兼容旧客户端/残留行，锁文档兜住预查后的并发窗口
  const clash = seats.filter(r => r.owner_id !== uid && Number(r.seat) === want && fresh(r));
  if (clash.length) return { ok: false, reason: 'taken', seat: want };

  const lockId = seatLockId(roomNo, want);
  const preLock = await txnGetNoTx(C.ledger, lockId);
  const lockOwnerRow = preLock && seats.filter(r => r.owner_id === preLock.owner_id)[0];
  const staleLock = !!(preLock && preLock.owner_id !== uid &&
    (!lockOwnerRow || !fresh(lockOwnerRow) || Number(lockOwnerRow.seat) !== want));

  return runTx(async t => {
    const cur = await txnGet(t, C.seat, mine._id);
    if (!cur) throw bizFail({ ok: false, reason: 'no_row' });
    const lock = await txnGet(t, C.ledger, lockId);
    if (lock && lock.owner_id !== uid) {
      if (!staleLock) throw bizFail({ ok: false, reason: 'taken', seat: want });
      await t.collection(C.ledger).doc(lockId).remove();   // 过期锁自愈
    }
    await t.collection(C.seat).doc(mine._id)
      .update({ data: { seat: want, ready_hand: 0, queue_at: null, stack: buyin, heartbeat_at: nowIso() } });
    if (oldLockId && oldLockId !== lockId) await t.collection(C.ledger).doc(oldLockId).remove();
    await t.collection(C.ledger).doc(lockId).set({
      data: { owner_id: uid, room_no: roomNo, seat: want, reason: 'take_seat', created_at: nowIso() }
    });
    return { ok: true, seat: want, buyin, pending: kind === 'playing', replacedBot, moved: oldSeat >= 0 && oldSeat !== want };
  });
}

/**
 * 二次加买 / 调整带入（0.8.7+，现金房）：只改自己行的 stack。
 *   - p_delta > 0 追加买入，p_delta < 0 撤回（结果需仍在 500..50000）；
 *   - p_stack 直接设目标带入额；两者取 p_delta 优先。
 * SNG 固定 2000 等额买入，一律拒绝（sng_fixed_buyin）。
 * 对局中的加买由权威端在下一手发牌前生效，避免改写当前手牌的筹码/底池口径。
 */
async function rpcSetStack(uid, p) {
  if (!uid) return { ok: false, reason: '未登录' };
  const roomNo = p && p.p_room;
  const room = await findOne(C.room, { room_no: roomNo, status: 'active' });
  if (!room) return { ok: false, reason: 'room_gone' };
  if (room.game_mode === 'sng') return { ok: false, reason: 'sng_fixed_buyin' };
  const mine = await findOne(C.seat, { room_no: roomNo, owner_id: uid });
  if (!mine) return { ok: false, reason: 'no_row' };
  const delta = Number(p && p.p_delta);
  const target = Number(p && p.p_stack);
  const old = Number(mine.stack) || 0;
  let next = 0;
  if (Number.isFinite(delta) && delta !== 0) {
    if (!Number.isInteger(delta) || delta < -50000 || delta > 50000) return { ok: false, reason: 'bad_buyin' };
    next = old + delta;
  } else if (Number.isFinite(target) && target > 0) {
    if (!Number.isInteger(target)) return { ok: false, reason: 'bad_buyin' };
    next = target;
  } else {
    return { ok: false, reason: 'bad_buyin' };
  }
  if (next < 500 || next > 50000) return { ok: false, reason: 'bad_buyin' };
  return runTx(async t => {
    const cur = await txnGet(t, C.seat, mine._id);
    if (!cur) throw bizFail({ ok: false, reason: 'no_row' });
    await t.collection(C.seat).doc(mine._id)
      .update({ data: { stack: next, heartbeat_at: nowIso() } });
    return { ok: true, stack: next, delta: next - (Number(cur.stack) || 0) };
  });
}

/**
 * 满座排队候位（0.8.7+）：p_queue=1 加入排队（写 queue_at），0 取消。
 * 仅在未入座（seat=-1）时可排队；空位按 queue_at 升序优先分配。
 */
async function rpcQueue(uid, p) {
  if (!uid) return { ok: false, reason: '未登录' };
  const roomNo = p && p.p_room;
  const on = !!(p && p.p_queue);
  const room = await findOne(C.room, { room_no: roomNo, status: 'active' });
  if (!room) return { ok: false, reason: 'room_gone' };
  const mine = await findOne(C.seat, { room_no: roomNo, owner_id: uid });
  if (!mine) return { ok: false, reason: 'no_row' };
  if (on && Number(mine.seat) >= 0) return { ok: false, reason: 'seated' };
  const queueAt = on ? nowIso() : null;
  await db.collection(C.seat).doc(mine._id)
    .update({ data: { queue_at: queueAt, heartbeat_at: nowIso() } });
  const seats = await getAll(C.seat, { room_no: roomNo });
  const rank = on ? 1 + seats.filter(r => r.owner_id !== uid && Number(r.seat) === -1 &&
    r.queue_at && Date.parse(r.queue_at) < Date.parse(queueAt)).length : 0;
  return { ok: true, queue: on, queue_at: queueAt, queue_rank: rank };
}

/** 事务外读单个确定性文档（云开发事务内才禁用 .where()，普通查没问题） */
async function txnGetNoTx(coll, id) {
  try {
    const r = await db.collection(coll).doc(id).get();
    return (r && r.data) || null;
  } catch (e) { return null; }
}

/** 房间关闭/清房时一并清座位锁，避免房号复用后旧锁挡住入座 */
async function clearSeatLocks(roomNo) {
  const rows = await getAll(C.ledger, { reason: 'take_seat', room_no: roomNo });
  for (const r of rows) {
    try { await db.collection(C.ledger).doc(r._id).remove(); } catch (e) { /* 幂等 */ }
  }
}

async function rpcCloseRoom(uid, p) {
  if (!uid) return { ok: false, reason: '未登录' };
  const roomNo = p && p.p_room;
  // 0.8.4：接管后的权威端（host_uid）也要能在整桌倒计时到点时关房；
  // owner_id 仍保留房卡/复盘归属，故这里按「owner 或当前权威」放行。
  const room = await findOne(C.room, { room_no: roomNo });
  if (!room || (room.owner_id !== uid && (room.host_uid || room.owner_id) !== uid)) {
    return { ok: false, reason: '无权限' };
  }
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
  await clearSeatLocks(roomNo);   // 0.8.5：房号可被复用，旧座位锁必须一并清掉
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
  // 0.8.4：接管后的权威端也要能存云端复盘；但复盘归属仍记房间 owner，
  // 房主在「我的房间」里能看到接管期间打完的手数。
  const room = await findOne(C.room, { room_no: roomNo });
  if (!room || (room.owner_id !== uid && (room.host_uid || room.owner_id) !== uid)) {
    return { ok: false, reason: '无权限' };
  }
  const existing = await findOne(C.replay, { room_no: roomNo, hand_no: handNo });
  if (existing) {
    await db.collection(C.replay).doc(existing._id).update({ data: { payload, created_at: nowIso() } });
  } else {
    await db.collection(C.replay).add({
      data: { owner_id: room.owner_id, room_no: roomNo, hand_no: handNo, payload, created_at: nowIso() }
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

/**
 * 解散房间（002 契约）：真删（区别于 closeRoom 的软结束）。
 * review P1-5 修复两处残留：
 *   1. 座位行必须连带清掉——房间删了但 poker_room_seats 里该房号的行还活着，
 *      下一个拿到同号的新房间会被旧座位行干扰（seat 表按 room_no 查询，
 *      幽灵座位会混进新房的状态判定）。座位行全属该房，逐行 remove。
 *   2. replay 改按 { room_no } 全删（不限定 owner）：服务端有全库删除权限，
 *      与 closeRoom 判 has（按 room_no 查 replay）同一个房间口径，防遗漏
 *      「历史写入方 != 当前房主」的复盘行。
 */
async function rpcPurgeRoom(uid, p) {
  if (!uid) return { ok: false, reason: '未登录' };
  const roomNo = p && p.p_room;
  const room = await findOne(C.room, { room_no: roomNo, owner_id: uid });
  if (!room) return { ok: false, reason: '无权限' };
  const seats = await getAll(C.seat, { room_no: roomNo });
  for (const s of seats) await db.collection(C.seat).doc(s._id).remove();
  const replays = await getAll(C.replay, { room_no: roomNo });
  for (const r of replays) await db.collection(C.replay).doc(r._id).remove();
  await clearSeatLocks(roomNo);   // 0.8.5：清房连带清座位锁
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
  'poker_purge_room': rpcPurgeRoom,
  'poker_handover_host': rpcHandoverHost,
  'poker_take_seat': rpcTakeSeat,
  'poker_set_stack': rpcSetStack,
  'poker_queue': rpcQueue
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
  // 0.8.4：is_host 跟随当前权威端 host_uid（房主离场后迁移给好友），
  // 与 migrations/006 的触发器口径一致；旧房无 host_uid 时回落 owner_id。
  patch.is_host = !!(active && (room.host_uid || room.owner_id) === uid);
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
