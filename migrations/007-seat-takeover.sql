-- ============================================================
-- 0.8.5 好友房换座 + 中途入座（用户口径：新入房者可观望，也可选空位坐下并带入筹码；
--        坐下后等下一手加入，庄位跳庄，落小盲位则再等一手避免下家重复烧盲）
--
-- 背景：旧口径里好友端入房写 seat=-1，客户端 _pollFriend 自动选「最小空位」，
-- 玩家没有选择权；对局中入房只能干等回到等待室；且 poker_room_seats 的 seat 列
-- 是客户端可写的普通列，两个好友同时选同一空位时没有任何服务端约束。
--
-- 0.8.5 契约：
--   p_seat = -1  → 站起（回到观战，保留行，不算离房）；0.8.7+ 对局中已参战者亦可站起
--   p_seat >= 0  → 坐到该房间座位；服务端事务内 CAS，冲突返回 taken
--   p_buyin      → 带入筹码：SNG 固定 2000；现金房 500..50000 的整数；缺省回落
--                  行内已有 stack（或 1000）。落库到 seat 行的 stack 列，权威端
--                  据此给新入座者发筹码。返回体带 buyin 与 pending(=对局中)。
--   允许阶段：waiting 自由换座；0.8.7+ playing 亦允许已参战者站起/换座
--             （本手原位按弃牌、p_carry 带当前筹码、新位下一手按盲位规则转正）；
--             0.8.5~0.8.6 旧口径的 room_playing 已在 008 契约放开
--             ended → room_ended
--   0.8.6：权威端（COALESCE(host_uid, owner_id)）同样可站起 / 换任意空位，权威绑定 uid
--          而非座位号；本地引擎「我=本地 0」与房间座位的映射由权威端 rebindHostSeat 维护
--   0.8.7 机器人占位可直接顶替：waiting 看广播 seats.kind='bot'；playing 看快照里
--               「非真人且未 sittingOut」的座位 → 允许入座，返回 replaced_bot=true。
--               等待室立即生效；对局中本手由机器人打完、下一手真人接管（pending=true）
--
-- ⚠️ 执行方式：按块单条/分组执行，重复执行幂等（IF NOT EXISTS / OR REPLACE）。
-- ⚠️ 顺序 000→001→002→003→004→005→006→007。
-- ⚠️ 本仓库线上实际走微信云开发 NoSQL（cloudfunctions/pokerApi/index.js 的
--    rpcTakeSeat），事务内不支持 .where()，故用确定性座位锁文档
--    seatLockId(roomNo, seat) 做 CAS；本文件是 PostgreSQL 部署口径的等价契约，
--    RPC 名 / 参数 / 返回 reason 与云函数一致。
-- ============================================================

-- ---------- 1. 同房间座位唯一（在线行由 RLS/心跳清理，部分索引只管在座行） ----------
-- PG 侧可比云开发更强：数据库层直接禁止两个真人坐同一座位，无需锁文档。
CREATE UNIQUE INDEX IF NOT EXISTS idx_poker_room_seats_unique_seat
  ON public.poker_room_seats (room_no, seat)
  WHERE seat >= 0;

-- ---------- 2. 换座 / 入座 RPC（等价云函数 rpcTakeSeat） ----------
CREATE OR REPLACE FUNCTION public.poker_take_seat(p_room text, p_seat int, p_buyin int DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE
  v_uid    text := auth.uid();
  v_room   public.poker_rooms%ROWTYPE;
  v_host   text;
  v_state  jsonb;
  v_kind   text;
  v_max    int;
  v_mine   public.poker_room_seats%ROWTYPE;
  v_old    int;
  v_snap   jsonb;
  v_seated boolean := false;
  v_buyin  int;
  v_bot    boolean := false;
BEGIN
  IF v_uid IS NULL THEN RETURN jsonb_build_object('ok', false, 'reason', '未登录'); END IF;
  IF p_seat IS NULL OR p_seat < -1 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'bad_seat');
  END IF;

  SELECT * INTO v_room FROM public.poker_rooms
   WHERE room_no = p_room AND status = 'active';
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'reason', 'room_gone'); END IF;
  v_max := COALESCE(v_room.max_players, 6);
  IF p_seat >= v_max THEN RETURN jsonb_build_object('ok', false, 'reason', 'bad_seat'); END IF;

  v_host := COALESCE(v_room.host_uid, v_room.owner_id);
  SELECT state INTO v_state FROM public.poker_room_seats
   WHERE room_no = p_room AND owner_id = v_host;
  v_kind := COALESCE(v_state->>'kind', 'waiting');
  IF v_kind = 'ended' THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'room_ended');
  END IF;
  SELECT * INTO v_mine FROM public.poker_room_seats
   WHERE room_no = p_room AND owner_id = v_uid;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'reason', 'no_row'); END IF;
  v_old := v_mine.seat;

  -- 对局中：快照中该座未 sittingOut 视为已参战 → 禁止换座/站起
  IF v_kind = 'playing' AND v_old >= 0 THEN
    v_snap := v_state->'snapshot';
    IF v_snap IS NULL THEN
      v_seated := true;
    ELSE
      SELECT EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(v_snap->'players', '[]'::jsonb)) p
                      WHERE (p->>'seat')::int = v_old AND COALESCE((p->>'sittingOut')::boolean, false) = false)
        INTO v_seated;
    END IF;
  END IF;
  IF v_seated AND p_seat <> v_old THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'room_playing');
  END IF;

  -- 带入筹码：SNG 固定 2000；现金房 500..50000；缺省回落行内 stack/1000
  IF v_room.game_mode = 'sng' THEN
    v_buyin := 2000;
  ELSIF p_buyin IS NOT NULL AND p_buyin > 0 THEN
    IF p_buyin < 500 OR p_buyin > 50000 THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'bad_buyin');
    END IF;
    v_buyin := p_buyin;
  ELSE
    v_buyin := COALESCE(NULLIF(v_mine.stack, 0), 1000);
  END IF;

  IF p_seat = -1 THEN
    UPDATE public.poker_room_seats
       SET seat = -1, ready_hand = 0, heartbeat_at = now()
     WHERE id = v_mine.id;
    RETURN jsonb_build_object('ok', true, 'seat', -1);
  END IF;

  -- 0.8.7 机器人占位可被真人顶替：标记 replaced_bot，生效时点由权威端裁决
  IF v_kind = 'waiting' AND v_state IS NOT NULL AND
     EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(v_state->'seats', '[]'::jsonb)) s
              WHERE (s->>'kind') = 'bot' AND (s->>'seat')::int = p_seat) THEN
    v_bot := true;
  END IF;
  IF v_kind = 'playing' AND v_state IS NOT NULL AND
     EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(v_state->'snapshot'->'players', '[]'::jsonb)) p
              WHERE (p->>'seat')::int = p_seat
                AND COALESCE((p->>'isHuman')::boolean, false) = false
                AND COALESCE((p->>'sittingOut')::boolean, false) = false) THEN
    v_bot := true;
  END IF;

  -- 在线真人占位（15s 心跳，与 roomSync.isOnline / OFFLINE_MS 同口径）
  IF EXISTS (SELECT 1 FROM public.poker_room_seats s
              WHERE s.room_no = p_room AND s.owner_id <> v_uid AND s.seat = p_seat
                AND s.heartbeat_at > now() - interval '15 seconds') THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'taken', 'seat', p_seat);
  END IF;

  -- CAS：先把旧座位让出，再落新座位并写入带入筹码；唯一索引在并发抢座时让后到者报错，
  -- 云函数侧对应「座位锁文档」的 taken 返回。
  UPDATE public.poker_room_seats SET seat = -1, ready_hand = 0 WHERE id = v_mine.id;
  BEGIN
    UPDATE public.poker_room_seats
       SET seat = p_seat, ready_hand = 0, stack = v_buyin, heartbeat_at = now()
     WHERE id = v_mine.id;
  EXCEPTION WHEN unique_violation THEN
    UPDATE public.poker_room_seats SET seat = v_old WHERE id = v_mine.id;
    RETURN jsonb_build_object('ok', false, 'reason', 'taken', 'seat', p_seat);
  END;
  RETURN jsonb_build_object('ok', true, 'seat', p_seat, 'buyin', v_buyin,
                            'pending', v_kind = 'playing', 'replaced_bot', v_bot);
END;
$fn$;

-- ---------- 3. 关房 / 清房时清座位状态（云函数 clearSeatLocks 的等价） ----------
-- NoSQL 侧清确定性座位锁文档；PG 侧无需锁文档，但关房后残留座位行仍会挡新房号，
-- 由 rpcPurgeRoom / 心跳清理统一处理（见 001 与 006 的房间回收口径）。

-- ---------- 验证 ----------
--  SELECT public.poker_take_seat('100001', 3, 2000);   → {"ok":true,"seat":3,"buyin":2000,"pending":false}
--  SELECT public.poker_take_seat('100001', -1);         → {"ok":true,"seat":-1}
--  SELECT public.poker_take_seat('100001', 2, 100);     → {"ok":false,"reason":"bad_buyin"}
--  另一个会话同时抢 3 号位 → {"ok":false,"reason":"taken","seat":3}
--  权威端站起再坐任意空位   → {"ok":true,"seat":n,"buyin":...,"pending":...}
--  对局中已参战者换座       → {"ok":false,"reason":"room_playing"}
--  对局中观战者入座         → {"ok":true,"seat":n,"buyin":...,"pending":true}
--  点机器人占位顶替          → {"ok":true,"seat":n,"buyin":...,"pending":...,"replaced_bot":true}
