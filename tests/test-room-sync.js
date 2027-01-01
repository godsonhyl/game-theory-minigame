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
  poker_rooms: { mode: 'friend', max_players: 6, duration_min: 0, status: 'active' }
};
let rowSeq = 100;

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
    ok(/this\.roomOwnerUid\s*=\s*room\.owner_id/.test(tableSrcM3),
      'M3 接线：_enterFriend 把查到的 room.owner_id 存入 this.roomOwnerUid');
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
    ok(guest.host === false && guest.myRoomSeat >= 0, '小游戏好友端入座并拿到房间座位号');

    await host._pollFriend();
    await guest._pollFriend();
    await flush();
    await host._pollFriend();
    ok(guest.phase === 'waiting' && guest.waitSeats.length === 4, '好友端镜像等待室座位布局');
    ok(guest.myRoomSeat > 0, '好友端自选空座位（seat=' + guest.myRoomSeat + '）');

    // 房主开局 → 广播 playing 快照 → 好友端 loadSnapshot 镜像
    currentUid = 'uid_host';
    host.startGame();
    await host._pollFriend();
    currentUid = 'uid_guest';
    await guest._pollFriend();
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
