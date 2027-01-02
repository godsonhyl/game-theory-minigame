/**
 * 跨设备好友房同步（poker_room_seats 表）
 *
 * 模型：
 *   - 每个真人（房主 + 好友）在房间里占一行，RLS 只允许改自己的行；
 *   - 房主那一行的 state 字段承载房间公开状态：
 *       waiting  → { kind:'waiting', seats:[机器人座位] }
 *       playing  → { kind:'playing', snapshot, legal, seqBySeat, readyList, readyLeft, handNo }
 *   - 好友的动作写在自己行的 action 字段上行（{seq, type, ...}），
 *     房主每 1.5s 轮询消费，按「行座位分道」的 seq 消化，避免重复应用；
 *   - 好友的「准备就绪」写自己行的 ready_hand（存的是下一手手数，跨手天然自清理）；
 *   - 心跳 5s；超过 15s 无心跳视为离线，释放座位（房主端不会卡死）。
 *
 * 降级：云端表不可用（旧应用未建表 / 网络异常）时全部调用静默失败，
 * 上层回退到「本地引擎模拟」，不影响界面。
 *
 * 房主权威（M3，2026-12-30 全量 review；0.8.4 权威可迁移）：is_host 是座位行
 * 上的客户端可写列，好友可随 join 伪写 is_host:true 冒充房主广播。权威口径双保险：
 *   ① 服务端（migrations/004 + 006）BEFORE 触发器按
 *      COALESCE(poker_rooms.host_uid, owner_id) 强制改写 NEW.is_host；
 *      0.8.4 起 host_uid 是当前发牌/广播权威，房主离场后由
 *      poker_handover_host 事务化迁移给在线真人好友，owner_id 仍是房间归属；
 *   ② 客户端 hostRow(rows, hostUid) 接受房间当前权威 uid（table.js 经
 *      auth.findRoom 取 room.host_uid || room.owner_id），按行 owner_id 精确匹配
 *      定位权威行，不信任行内 is_host。详见 hostRow 注释。
 *
 * ⚠️ 已知边界（hideHoles，评审 2026-10-15 议定封存）：state 里的 snapshot 含
 * 真人底牌（同房好友可读库看到）。评估过「广播前掩码底牌」的方案，不可行——
 * 房主端架构要求好友端看到自己的牌做本地渲染与合法性判断，掩码后无法恢复；
 * 按玩家或按 RLS 过滤字段需要服务端引擎逐玩家下发，属于服务端化改造的一部分。
 * 结论：此处加任何客户端开关都只是伪安全，故此封存，待服务端引擎一并解决；
 * 本实现解决的是「跨设备能一起打」，不是「不可见」。
 */
const { cloud } = require('./cloud');

const T_SEATS = 'poker_room_seats';

const SYNC = {
  POLL_MS: 1500,           // 兼容旧值：默认（未分档时）轮询间隔
  // 自适应轮询档位：镜像端要看见动作高亮（1.4s 窗口），固定 1500ms 会整段错过，
  // 所以按「是否有人在行动」分档，闲时降频省电量与云调用
  POLL_FAST_MS: 600,       // 轮到我行动 / 我的动作刚上行（等房主消化）
  POLL_ACTIVE_MS: 900,     // 本手进行中、别人在行动（要跟上动作标签）
  POLL_SLOW_MS: 1500,      // 本手已结束、等开下一手
  POLL_IDLE_MS: 2500,      // 等待室 / 没有对局
  HEARTBEAT_MS: 5000,      // 心跳间隔
  OFFLINE_MS: 15000,       // 超过该时长无心跳视为离线，释放座位
  ACTION_TIMEOUT_SEC: 30,  // 远端好友行动超时：房主代弃牌，防卡死
  // 房主行存在但心跳僵死时，好友端再等的宽限时长；超时仍未恢复 → 房间判僵死退出
  HOST_STALE_EXIT_MS: 30000
};

/* ---------- 依赖注入（测试用内存库；默认走真实云端） ---------- */
let dbOverride = null;
function configure(opts) {
  dbOverride = (opts && opts.db) || null;
}
function db() {
  return dbOverride || cloud.database;
}

let seqSeed = Date.now();
function nextSeq() {
  seqSeed = Math.max(Date.now(), seqSeed + 1);
  return seqSeed;
}
function nowIso() { return new Date().toISOString(); }

/* ---------- 行级操作（RLS：只能改自己的行） ---------- */

/**
 * 更新自己的行；没有命中则插入（join / moveSeat / 心跳 / 动作上行共用）。
 * 云端不可用时抛错，由上层决定是否降级。
 *
 * 【同座位唯一性收敛】patch 带 seat 时，先把本用户在同房间、**其他座位**的行删掉。
 * 病根（用户 2026-10-16 反馈「有时候重入能看个两个自己」）：
 *   upsertMe 原本只 update「我的行」。一旦同一用户在这个房间留下了两条行
 *   （典型场景：房主从邀请链接重进被判成访客 → 换座到新座位 → 旧行仍在），
 *   update 会同时命中两条，两条都被搬到同一座位 → 云端出现重复行；
 *   buildWaitLayout 按 seat 取 live[0]，就只显示一个，但渲染层的
 *   renderAmbience / 座位环按 rows 逐条遍历时会渲染出两个「自己」。
 * 收敛后同一用户在同房间恒有且仅有一行。
 */
async function upsertMe(roomNo, patch) {
  if (!roomNo) throw new Error('房间号为空');
  // 座位唯一性：RLS 保证只能删自己的行，因此这条 delete 天然只清自己的残留。
  if (patch && patch.seat !== undefined && patch.seat !== null) {
    try {
      await db().from(T_SEATS)
        .delete()
        .eq('room_no', roomNo)
        .neq('seat', Number(patch.seat));
    } catch (e) {
      // 清理失败不阻断主流程：重复行的实际危害由下面的 buildWaitLayout 去重兜底。
      console.error('[room-sync] 清理同座位残留行失败', JSON.stringify({
        stage: 'upsert-dedupe', room: roomNo, seat: patch.seat,
        message: e && e.message
      }));
    }
  }
  const upd = await db().from(T_SEATS)
    .update(Object.assign({ heartbeat_at: nowIso() }, patch))
    .eq('room_no', roomNo)
    .select();
  if (upd.error) throw new Error(upd.error.message || '同步座位失败');
  if (Array.isArray(upd.data) && upd.data.length) return upd.data[0];

  const ins = await db().from(T_SEATS)
    .insert(Object.assign({ room_no: roomNo, heartbeat_at: nowIso() }, patch))
    .select()
    .single();
  if (ins.error) throw new Error(ins.error.message || '加入座位失败');
  return ins.data;
}

/**
 * 入座（房主/好友首次进入房间时调用）。stack = 买入额，房主组局时按此发筹码。
 * isHost 只是「显示/兼容提示」位：真正的房主权威是 poker_rooms.owner_id
 * （migrations/004 触发器在服务端按它强制改写本列，好友伪写 is_host:true
 * 落库前会被覆盖为 false；客户端 hostRow 亦按 owner_id 精确匹配，见其注释）。
 */
function join(roomNo, opts) {
  const o = opts || {};
  return upsertMe(roomNo, {
    seat: Number(o.seat) || 0,
    name: o.name || '',
    is_host: !!o.isHost,
    stack: Number(o.stack) || 0
  });
}

/** 换座 / 改买入额（开局前可随时改；RLS 保证只能改自己的行） */
function moveSeat(roomNo, seat, stack) {
  const patch = { seat: Number(seat) || 0 };
  if (stack !== undefined && stack !== null) patch.stack = Number(stack) || 0;
  return upsertMe(roomNo, patch);
}

/** 心跳（纯更新，没有自己的行时不做插入） */
async function heartbeat(roomNo) {
  const r = await db().from(T_SEATS)
    .update({ heartbeat_at: nowIso() })
    .eq('room_no', roomNo)
    .select();
  if (r.error) throw new Error(r.error.message || '心跳失败');
  return r.data || [];
}

/** 离开房间：删除自己的行，释放座位 */
async function leave(roomNo) {
  const r = await db().from(T_SEATS)
    .delete()
    .eq('room_no', roomNo);
  if (r.error) throw new Error(r.error.message || '离座失败');
  return true;
}

/** 动作上行（好友 → 房主）：action 带自增 seq，房主按座位分道消化 */
function pushAction(roomNo, action) {
  return upsertMe(roomNo, {
    action: Object.assign({ seq: nextSeq(), ts: Date.now() }, action || {})
  });
}

/** 房主（当前权威端）广播房间公开状态（写在自己行的 state 字段） */
function publishState(roomNo, state) {
  return upsertMe(roomNo, { state: state || null });
}

/**
 * 权威端迁移（0.8.4）：当前权威掉线/离场且好友房仍在整桌倒计时内、还有在线
 * 真人好友时，服务端把 poker_rooms.host_uid 事务化 CAS 给当选好友。
 * 返回 { ok, host_uid, reason?, room_end_at? }；网络错误抛给上层重试。
 * 只在「权威异常」时调用，稳态零额外云调用。
 */
async function handoverHost(roomNo) {
  const r = await cloud.database.rpc('poker_handover_host', { p_room: roomNo });
  if (r && r.error) throw new Error(r.error.message || '权威迁移失败');
  return (r && r.data) || null;
}

/**
 * 好友房换座 / 中途入座（0.8.5）。
 * seat=-1 站起观战；seat>=0 坐到该空位；buyin 为带入筹码（SNG 服务端固定 2000，
 * 现金房 500..50000，缺省回落行内 stack）。
 * 服务端事务化 CAS 校验占位/对局阶段，并写回 stack 列；0.8.6 起权威端
 * （房主/接管者）同样可站起并选任意空位，权威身份按 host_uid 而非座位号判定；
 * 0.8.7 起机器人占位也可直接顶替，返回 replacedBot:true（等待室立即生效、
 * 对局中本手由机器人打完下一手接管）；
 * 0.8.7+ 已参战玩家也可对局中站起/换座（本手原位按弃牌，新位下一手按盲位规则转正；
 * opts.carry 传引擎当前筹码避免行 stack 过期）；满座站起自动排入 queue_at，空位按排队
 * 先后优先分配（queue_wait）。
 * 返回 { ok, seat, buyin?, pending?, replacedBot?, moved?, queued?, queue?, reason? }；
 * 客户端不得直接写 seat 列绕过校验。
 */
async function takeSeat(roomNo, seat, buyin, opts) {
  const params = { p_room: roomNo, p_seat: Number(seat) };
  if (opts && opts.carry !== undefined && opts.carry !== null && Number.isFinite(Number(opts.carry))) {
    params.p_carry = Number(opts.carry);
  } else if (buyin !== undefined && buyin !== null && Number(buyin) > 0) params.p_buyin = Number(buyin);
  const r = await cloud.database.rpc('poker_take_seat', params);
  if (r && r.error) throw new Error(r.error.message || '换座失败');
  return (r && r.data) || null;
}

/** 二次加买 / 调整带入（现金房）：delta 追加（可负），stack 直接设目标额 */
async function setStack(roomNo, opts) {
  const o = opts || {};
  const params = { p_room: roomNo };
  if (o.delta !== undefined && o.delta !== null) params.p_delta = Number(o.delta);
  if (o.stack !== undefined && o.stack !== null) params.p_stack = Number(o.stack);
  const r = await cloud.database.rpc('poker_set_stack', params);
  if (r && r.error) throw new Error(r.error.message || '调整带入失败');
  return (r && r.data) || null;
}

/** 满座排队候位：on=true 入队，false 取消 */
async function setQueue(roomNo, on) {
  const r = await cloud.database.rpc('poker_queue', { p_room: roomNo, p_queue: !!on });
  if (r && r.error) throw new Error(r.error.message || '排队失败');
  return (r && r.data) || null;
}

/** 排队顺序（seat=-1 且带 queue_at 的在线行，按时间升序，同毫秒按 uid 确定性排序） */
function queueOrder(rows, nowMs) {
  const now = nowMs || Date.now();
  return (rows || [])
    .filter(r => r && Number(r.seat) === -1 && r.queue_at && isOnline(r, now))
    .map(r => ({
      owner_id: r.owner_id, name: r.name || '', queue_at: r.queue_at,
      ts: Date.parse(r.queue_at) || 0
    }))
    .sort((a, b) => a.ts - b.ts || String(a.owner_id).localeCompare(String(b.owner_id)))
    .map((r, i) => Object.assign(r, { rank: i + 1 }));
}

/** 我在队列中的名次（0 = 未排队） */
function queueRankOf(rows, uid, nowMs) {
  const mine = queueOrder(rows, nowMs).find(r => r.owner_id === uid);
  return mine ? mine.rank : 0;
}

/** 好友标记「准备就绪」：存下一手手数，跨手天然自清理 */
function markReadyRow(roomNo, readyHand) {
  return upsertMe(roomNo, { ready_hand: Number(readyHand) || 0 });
}

/**
 * 读取房间全部行。
 * RLS（migrations/004 起）：仅「本人行」或「同房成员可见的行」可读——
 * poker_room_seats_read_room 策略 = owner_id = auth.uid() OR
 * public.poker_is_room_member(room_no)（SECURITY DEFINER 辅助函数，按
 * 「我在该房间有自己的行」判定成员资格）。旧 000 的 USING(true) 会让任意
 * 登录用户读全库所有房间的 state/snapshot（含真人底牌），已收紧。
 * 好友冷启动 bootstrapSync 先 poll（尚无 seat 行 → 同房行读不到，返回空），
 * 随后 join 建立自己的行，之后的 poll 即可读同房全部行——时序上自洽。
 */
async function poll(roomNo) {
  const r = await db().from(T_SEATS)
    .select('*')
    .eq('room_no', roomNo)
    .order('seat', { ascending: true });
  if (r.error) throw new Error(r.error.message || '读取房间座位失败');
  return r.data || [];
}

/* ---------- 纯函数（不碰库，供单测与上层共用） ---------- */

/** 行的心跳时间 → ms；缺失/非法返回 0（视为离线） */
function heartbeatMs(row) {
  const hb = row && row.heartbeat_at;
  if (!hb) return 0;
  const t = new Date(hb).getTime();
  return isNaN(t) ? 0 : t;
}

/** 是否在线（心跳在 OFFLINE_MS 内） */
function isOnline(row, nowMs) {
  const hb = heartbeatMs(row);
  return hb > 0 && (nowMs - hb) <= SYNC.OFFLINE_MS;
}

/** 过滤离线行，按座位排序 */
function activeSeats(rows, nowMs) {
  const now = nowMs || Date.now();
  return (rows || []).filter(r => isOnline(r, now)).sort((a, b) => (a.seat || 0) - (b.seat || 0));
}

/**
 * 找房主行（M3，2026-12-30 全量 review：is_host 客户端可写 → 伪造房主广播）。
 *
 * 权威口径：房主身份的唯一权威是 **服务端写入的 poker_rooms 权威字段**
 * （0.8.4 起 = host_uid || owner_id，见 poker_handover_host；客户端伪造不了）。
 * 好友行的 is_host 列只是显示/兼容提示—— gin 表
 * status='active' 的行允许任何登录用户插入/更新自己的座位行，is_host 是行上
 * 的普通布尔列，好友完全可以随 join 写 is_host:true 伪冒房主，从而把自己的
 * state 广播给你（旧实现按「第一条 is_host 行」取房主，谁的行排前面谁的
 * 快照被当真，牌局可被劫持）。
 *
 * 调用约定：table.js 侧 _enterFriend 查到房间当前权威 uid（auth.findRoom
 * .host_uid || .owner_id）后存为页面的 roomOwnerUid，poll 一律以它调本函数；
 * 传了 hostUid 就只认 owner_id 与之**精确匹配**的那一行，忽略任何伪造
 * is_host 的行（匹配行即使 is_host=false 的旧数据也按 owner 选中）。
 * 不传 hostUid（未取到房间行 / 单测 / 降级路径）时回退旧口径「第一条
 * is_host 行」——此时配套 migrations/004 的触发器已在服务端兜底，好友
 * 伪造的 is_host=true 落库前会被改写为 false，扫描行时天然只剩真房主。
 *
 * @param {Array} rows poll 拿到的房间全部行
 * @param {string} [hostUid] 房间真实拥有者 uid（poker_rooms.owner_id）
 */
function hostRow(rows, hostUid) {
  if (hostUid) {
    return (rows || []).filter(r => r.owner_id === hostUid)[0] || null;
  }
  return (rows || []).filter(r => r.is_host)[0] || null;
}

/**
 * 取房主广播的房间公开状态（M3）：经 hostRow 定位房主行后取其 state。
 * hostUid 语义同 hostRow——传入时按 owner_id 精确匹配，伪造 is_host 行
 * 的 state（含牌局快照）不会被镜像端采纳。
 */
function hostStateOf(rows, hostUid) {
  const h = hostRow(rows, hostUid);
  return (h && h.state) || null;
}

/**
 * 房主权威端存活状态（M4，2027-01-01 用户反馈「房主被淘汰或离开，牌局就卡住」）。
 *   'online'  行在且心跳新鲜 → 正常镜像
 *   'offline' 行在但心跳超过 OFFLINE_MS → 房主进程已不在（被系统回收/断网），
 *             它那行 state 是最后一张 playing 快照，seq 永远不会再变；
 *             好友端若还按 seq 收敛就一直停在旧画面，必须立即结束房间
 *   'missing' 房主行已删除（主动离房/解散）
 * hostRow 只按 owner_id 定位、不过滤在线，故必须用本函数补上在线判定。
 */
function hostStatus(rows, hostUid, nowMs) {
  const h = hostRow(rows, hostUid);
  if (!h) return 'missing';
  return isOnline(h, nowMs || Date.now()) ? 'online' : 'offline';
}

/**
 * 取出待消费的好友动作：按行携带的 seat 分道、各道按 seq 升序全局排列。
 *
 * seq 只用于「同一行内」区分新旧动作（每行只有一列 action 槽，新动作覆盖旧的），
 * 不再作为房主端的单一全局水位——设备间时钟偏差会让慢钟好友的动作被
 * 全局 appliedSeq 永久跳过。跨行排序仅决定消费展示顺序，消化与否只看
 * 行内 seq 是否大于该行已应用的 seq。
 * 每条动作都绑定来源行自己的座位（rowSeat），不信任 payload 里的 seat。
 *
 * @param {Array} rows 房间全部行
 * @param {Object<string,number>} appliedSeqBySeat 每个座位已应用的最高 seq
 * @returns {{actions: Array<{...action, rowSeat: number}>, nextBySeat: Object}} nextBySeat 只含本轮有消费的座位
 */
function pendingActions(rows, appliedSeqBySeat) {
  const applied = appliedSeqBySeat || {};
  const actions = [];
  const nextBySeat = {};
  (rows || []).forEach(r => {
    const a = r.action;
    if (!a || typeof a !== 'object') return;
    const rowSeat = Number(r.seat);
    const seq = Number(a.seq) || 0;
    if (!(seq > (Number(applied[rowSeat]) || 0))) return;   // 该行无新动作
    actions.push(Object.assign({}, a, { rowSeat }));
    nextBySeat[rowSeat] = seq;
  });
  actions.sort((a, b) => a.seq - b.seq);
  return { actions, nextBySeat };
}

/** 已准备到下一手的座位集合（ready_hand === nextHandNo 且在线） */
function readySeats(rows, nextHandNo, nowMs) {
  const now = nowMs || Date.now();
  const set = {};
  activeSeats(rows, now).forEach(r => {
    if (Number(r.ready_hand) === Number(nextHandNo)) set[r.seat] = true;
  });
  return set;
}

/**
 * 合并等待室座位布局（房主与好友共用）：
 *   真人身位来自各自的行（在线才算占座），机器人与房主身位来自房主广播的 state.seats。
 *
 * @param {Array} rows 房间全部行
 * @param {Object} hostState 房主广播的房间公开状态（hostStateOf 产出）
 * @param {number} maxSeats 房间座位数
 * @param {number} mySeat 我的座位
 * @param {number} nowMs 当前时间
 * @param {string} [hostUid] 房间真实 owner uid（可选，M3）。传入时同座位去重的
 *   rank 与返回的 isHost/isOwner 标改按 owner_id 精确匹配（与 hostRow 同口径，
 *   伪造 is_host 的行拿不到房主优先级、也不显示房主标）；不传时保持旧行为按
 *   行内 is_host 判定（004 触发器落库后该列已由服务端保证只属于真人房主行）。
 *   向后兼容：第 6 参可选，既有 5 参调用（含 table.js 现有调用点）行为不变。
 * @returns {Array<{seat, occupied, name, isHost, isOwner, isBot, isMe}>}
 */
function buildWaitLayout(rows, hostState, maxSeats, mySeat, nowMs, hostUid) {
  const now = nowMs || Date.now();
  const live = activeSeats(rows, now);
  /**
   * 同座位去重：同一座位若有**多条**在线行（历史残留 / 并发写竞争），
   * 只认一条，否则牌桌会渲染出两个相同的人（用户反馈「重入能看个两个自己」）。
   * 保留规则：优先自己的行，其次房主行，最后 seat 最小的一条（保证确定性）。
   * 「房主行」判定：传 hostUid（M3）按 owner_id 精确匹配（权威口径）；否则按
   * 行内 is_host（004 触发器落库后由服务端保证该列只属于真人房主行）。
   */
  const isHostRow = (x) => (hostUid ? x.owner_id === hostUid : !!x.is_host);
  const liveBySeat = {};
  live.forEach(r => {
    const s = Number(r.seat);
    const cur = liveBySeat[s];
    if (!cur) { liveBySeat[s] = r; return; }
    const rank = (x) => (Number(x.seat) === Number(mySeat) ? 2 : (isHostRow(x) ? 1 : 0));
    if (rank(r) > rank(cur)) liveBySeat[s] = r;
  });
  const broadcast = (hostState && hostState.kind === 'waiting' && Array.isArray(hostState.seats)) ? hostState.seats : [];
  const qRank = {};
  queueOrder(rows, now).forEach(q => { qRank[q.owner_id] = q.rank; });
  const out = [];
  for (let i = 0; i < maxSeats; i++) {
    const row = liveBySeat[i];
    const bc = broadcast.filter(s => Number(s.seat) === i)[0];
    const occupied = !!row || !!bc;
    const rowIsHost = !!row && isHostRow(row);
    out.push({
      seat: i,
      occupied,
      name: row ? (row.name || '玩家') : (bc ? (bc.name || '') : ''),
      isHost: rowIsHost,
      isOwner: rowIsHost,   // 与本地布局字段对齐（WXML 用 isOwner 显示「房主」标）
      isBot: !row && !!bc && bc.kind === 'bot',
      isMe: !!row && Number(row.seat) === Number(mySeat),
      // 买入额：0 表示未指定（上层回落到默认买入）。机器人为 0。
      stack: (row && Number(row.stack)) || 0,
      queued: !!(row && row.queue_at && Number(row.seat) === -1),
      queueRank: (row && qRank[row.owner_id]) || 0
    });
  }
  return out;
}

module.exports = {
  T_SEATS, SYNC, configure,
  join, moveSeat, heartbeat, leave, pushAction, publishState, handoverHost,
  takeSeat, setStack, setQueue, markReadyRow, poll,
  isOnline, activeSeats, hostRow, hostStateOf, hostStatus, pendingActions,
  readySeats, queueOrder, queueRankOf, buildWaitLayout
};
