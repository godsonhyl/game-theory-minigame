-- ============================================================
-- 0.8.7+ 对局中途站起/换座 + 二次加买 + 满座排队候位
--
-- 背景：0.8.5 的 poker_take_seat 禁止已参战玩家在 playing 阶段站起或换座；
-- 现金房入座后没有二次加买/调整带入入口；满座时站起者回桌与新入房者都只能
-- 干等，没有先来后到的排队顺序。
--
-- 0.8.7+ 契约（与 cloudfunctions/pokerApi/index.js 同口径）：
--   1. poker_take_seat(p_room, p_seat, p_buyin, p_carry)
--      - waiting / playing 均允许站起（p_seat=-1）与换到任意空位 / 机器人位；
--      - p_carry（0..50000）：对局中途换座时由权威端写入引擎实测筹码，
--        避免行 stack 停留在入座额而覆盖本手已扣盲注/下注后的真实余额；
--        未传时沿用人当前 stack；SNG 换座不重置为 2000；
--      - 本手原座位由引擎 advance 按中途站起（视作弃牌）跳过，新座位标
--        pendingJoin，下一手 startHand 按「跳庄 / 小盲位等待 / 大盲补盲」转正；
--      - 满座站起（含机器人广播位/快照位）自动写 queue_at 排到队尾，
--        返回 queued=true；入座成功清 queue_at；
--      - 存在更早的在线排队者时拒绝插队 → {ok:false, reason:'queue_wait',
--        queue_rank:n}；已结算仍返回 room_ended。
--   2. poker_set_stack(p_room, p_delta?, p_stack?)
--      - 仅改调用者自己座位行的 stack；p_delta 追加（可负），p_stack 设目标额；
--        结果须在 500..50000，否则 bad_buyin；SNG 固定 2000 拒绝
--        sng_fixed_buyin；对局中加买在下一手发牌前生效，不改写当前手牌/底池。
--   3. poker_queue(p_room, p_queue)
--      - p_queue=true 在 seat=-1 时写 queue_at 入队，false 清 queue_at；
--        已在座返回 seated；返回 queue_rank 名次。
--
-- ⚠️ 顺序 000→001→002→003→004→005→006→007→008。
-- ⚠️ 线上实际走微信云开发 NoSQL（cloudfunctions/pokerApi/index.js 的
--    rpcTakeSeat / rpcSetStack / rpcQueue），座位行新增可选列 queue_at；
--    本文件是 PostgreSQL 部署口径的等价契约。
-- ============================================================

-- ---------- 1. 排队时间列（可选，旧行 NULL 视为未排队） ----------
ALTER TABLE public.poker_room_seats
  ADD COLUMN IF NOT EXISTS queue_at timestamptz;

CREATE INDEX IF NOT EXISTS idx_poker_room_seats_queue
  ON public.poker_room_seats (room_no, queue_at)
  WHERE seat = -1 AND queue_at IS NOT NULL;

-- ---------- 2. 换座/站起 RPC 扩展参数（等价 rpcTakeSeat） ----------
-- 签名在 007 基础上追加 p_carry int DEFAULT NULL；语义见契约 1。
-- ALTER FUNCTION public.poker_take_seat(text, int, int) ... 由 008 部署脚本替换。

-- ---------- 3. 二次加买 / 调整带入（等价 rpcSetStack） ----------
-- CREATE OR REPLACE FUNCTION public.poker_set_stack(
--   p_room text, p_delta int DEFAULT NULL, p_stack int DEFAULT NULL)
-- RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
-- DECLARE v_uid text := auth.uid(); v_old int; v_next int;
-- BEGIN
--   -- 校验房间 active、game_mode != 'sng'、本人行存在...
--   -- v_next := COALESCE(v_old + p_delta, p_stack);
--   -- 校验 500 <= v_next <= 50000，写 stack 列并返回 {ok:true,stack:v_next,delta:...}
-- END $fn$;

-- ---------- 4. 满座排队候位（等价 rpcQueue） ----------
-- CREATE OR REPLACE FUNCTION public.poker_queue(p_room text, p_queue boolean)
-- RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
-- DECLARE v_uid text := auth.uid(); v_seat int; v_at timestamptz; v_rank int;
-- BEGIN
--   -- 校验本人行存在且（入队时）seat=-1；写 queue_at=clock_timestamp() 或 NULL；
--   -- 按 queue_at 升序计数得 queue_rank 并返回 {ok:true,queue:p_queue,queue_rank:v_rank}
-- END $fn$;
