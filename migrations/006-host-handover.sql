-- ============================================================
-- 0.8.4 好友房权威端迁移（用户反馈「好友房房主离桌不该结束，要打到整桌倒计时」）
--
-- 背景：004 把「房主权威」钉死在 poker_rooms.owner_id 上，房主掉线即没有
-- 任何端能发牌/广播，好友端只能退房。0.8.4 把「房间归属」与「当前权威端」
-- 拆开：
--   owner_id      建房者，房卡/关房/复盘归属，永不迁移
--   host_uid      当前发牌 + 广播快照的权威端，初始 = owner_id，可由
--                 poker_handover_host（云函数 RPC）事务化 CAS 迁移给在线真人
--   host_handover_at  最近一次迁移时刻（审计/排查用）
--
-- 迁移条件（服务端判定，客户端不可绕过）：
--   ① 房间仍在整桌倒计时内（限时房 created_at + duration_min；不限时房 24h TTL）
--   ② 当前权威的座位行心跳已过 15s 或行已删除
--   ③ 除当前权威外还有在线真人好友（纯 AI 桌/单人房不满足 → 房主离桌即结束整桌）
--   ④ 调用者是「在线真人中座位号最小」的当选者（确定性，多人并发只有一个成功）
--
-- ⚠️ 执行方式：按块单条/分组执行，重复执行幂等（OR REPLACE / IF EXISTS）。
-- ⚠️ 顺序 000→001→002→003→004→005→006。
-- ⚠️ 本仓库线上实际走微信云开发 NoSQL（cloudfunctions/pokerApi/index.js），
--    本文件是 PostgreSQL 部署口径的等价契约：RPC 名/参数/返回结构一致，
--    enforceSeatHost 与下面触发器同口径按 COALESCE(host_uid, owner_id) 判 is_host。
-- ============================================================

-- ---------- 1. 房间行新增权威端字段 ----------
ALTER TABLE public.poker_rooms
  ADD COLUMN IF NOT EXISTS host_uid text,
  ADD COLUMN IF NOT EXISTS host_handover_at timestamptz;

-- 存量房：没有权威字段时回落到建房者，避免迁移后旧房出现「无权威」。
UPDATE public.poker_rooms SET host_uid = owner_id WHERE host_uid IS NULL;
CREATE INDEX IF NOT EXISTS idx_poker_rooms_host_uid ON public.poker_rooms (host_uid);

-- ---------- 2. 触发器改按当前权威端改写 is_host ----------
-- 004 的版本按 owner_id 判定；权威迁移后新房主写自己的行时会被强制改回
-- is_host=false，与客户端 hostRow(rows, hostUid) 的新口径冲突。
CREATE OR REPLACE FUNCTION public.poker_room_seats_guard_host()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE
  v_host text;
BEGIN
  SELECT COALESCE(host_uid, owner_id) INTO v_host
    FROM public.poker_rooms
   WHERE room_no = NEW.room_no AND status <> 'closed'
   ORDER BY id DESC LIMIT 1;
  NEW.is_host := (v_host IS NOT NULL AND v_host = COALESCE(auth.uid(), NEW.owner_id));
  RETURN NEW;
END;
$fn$;

-- ---------- 3. 权威迁移 RPC（PostgreSQL 口径，与云函数同名同参） ----------
-- 事务内 SELECT ... FOR UPDATE 锁房间行做 CAS，避免多好友并发迁移出两个权威。
CREATE OR REPLACE FUNCTION public.poker_handover_host(p_room text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE
  v_uid     text := auth.uid();
  v_room    public.poker_rooms%ROWTYPE;
  v_host    text;
  v_end     bigint;
  v_elected text;
  v_created bigint;
BEGIN
  IF v_uid IS NULL THEN RETURN jsonb_build_object('ok', false, 'reason', '未登录'); END IF;

  SELECT * INTO v_room FROM public.poker_rooms
   WHERE room_no = p_room AND status = 'active' FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'reason', 'room_gone'); END IF;

  v_host := COALESCE(v_room.host_uid, v_room.owner_id);
  v_created := (EXTRACT(EPOCH FROM v_room.created_at) * 1000)::bigint;
  v_end := v_created + COALESCE(NULLIF(v_room.duration_min, 0) * 60000, 86400000);
  IF (EXTRACT(EPOCH FROM now()) * 1000)::bigint >= v_end THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'room_expired',
                              'host_uid', v_host, 'room_end_at', v_end);
  END IF;

  IF EXISTS (SELECT 1 FROM public.poker_room_seats s
              WHERE s.room_no = p_room AND s.owner_id = v_host
                AND s.heartbeat_at > now() - interval '15 seconds') THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'host_alive',
                              'host_uid', v_host, 'room_end_at', v_end);
  END IF;

  SELECT s.owner_id INTO v_elected
    FROM public.poker_room_seats s
   WHERE s.room_no = p_room AND s.owner_id <> v_host AND s.seat >= 0
     AND s.heartbeat_at > now() - interval '15 seconds'
   ORDER BY s.seat ASC, s.owner_id ASC LIMIT 1;
  IF v_elected IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'no_friend',
                              'host_uid', v_host, 'room_end_at', v_end);
  END IF;
  IF v_elected <> v_uid THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_elected',
                              'host_uid', v_host, 'next_host_uid', v_elected,
                              'room_end_at', v_end);
  END IF;

  -- 上面 SELECT ... FOR UPDATE 已锁行，v_host 即事务快照内的当前权威，无需再比对
  UPDATE public.poker_rooms
     SET host_uid = v_uid, host_handover_at = now()
   WHERE room_no = p_room;
  RETURN jsonb_build_object('ok', true, 'host_uid', v_uid, 'room_end_at', v_end);
END;
$fn$;

GRANT EXECUTE ON FUNCTION public.poker_handover_host(text) TO authenticated;
