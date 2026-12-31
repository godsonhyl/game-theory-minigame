-- ============================================================
-- 005（2026-12-31）：好友房支持 SNG 赛制 + 涨盲间隔
--
-- 背景：
--   此前好友房只有「普通玩法」一种口径（固定 10/20 盲注、可补码、打到散场）。
--   现在建房时可选赛制：
--     cash（普通玩法）：可补码、可站起、盲注固定，时长可 ∞/30/60/90 分钟；
--     sng （SNG 淘汰赛）：每人固定 2000 筹码、15/30 起手，按 blind_up_sec 涨盲，
--                        筹码归零即淘汰，最后存活者夺冠，中途不可补码/站起。
--   房主在客户端建房时选，赛制落库后随房间行同步给所有入房好友
--   （不再由各端自己猜），所以必须是房间字段而不是本地偏好。
--
-- 兼容：两列都有默认值，旧房间读出来是 cash/0（= 与改造前行为一致）。
--
-- ⚠️ 执行方式：按块单条/分组执行，重复执行幂等（ADD COLUMN IF NOT EXISTS）。
-- ⚠️ 换应用 = 换空库：本文件必须在 000 之后执行，顺序 000→001→002→003→004→005。
-- ============================================================


-- ---------- 1. 房间赛制字段 ----------
-- game_mode：'cash'（普通玩法）/ 'sng'（SNG 淘汰赛）。约束只放行这两个值，
--            避免历史脏数据或客户端直写塞进第三种口径。
-- blind_up_sec：涨盲间隔（秒）。普通玩法恒为 0（不涨盲）；SNG 取 30..600，
--            客户端默认 180（3 分钟，与 AI 桌 SNG 同口径）。
ALTER TABLE public.poker_rooms
  ADD COLUMN IF NOT EXISTS game_mode text NOT NULL DEFAULT 'cash',
  ADD COLUMN IF NOT EXISTS blind_up_sec integer NOT NULL DEFAULT 0;

ALTER TABLE public.poker_rooms
  DROP CONSTRAINT IF EXISTS poker_rooms_game_mode_chk;
ALTER TABLE public.poker_rooms
  ADD CONSTRAINT poker_rooms_game_mode_chk CHECK (game_mode IN ('cash', 'sng'));

ALTER TABLE public.poker_rooms
  DROP CONSTRAINT IF EXISTS poker_rooms_blind_up_chk;
ALTER TABLE public.poker_rooms
  ADD CONSTRAINT poker_rooms_blind_up_chk CHECK (blind_up_sec >= 0 AND blind_up_sec <= 600);

-- 普通玩法不允许带涨盲间隔（口径自洽：cash + 0）
ALTER TABLE public.poker_rooms
  DROP CONSTRAINT IF EXISTS poker_rooms_cash_no_blind_chk;
ALTER TABLE public.poker_rooms
  ADD CONSTRAINT poker_rooms_cash_no_blind_chk
  CHECK (game_mode = 'sng' OR blind_up_sec = 0);


-- ---------- 2. 建房 rpc 增加赛制参数 ----------
-- 先删 003 的两参版本：参数都带 DEFAULT 时，同时存在 (int,int) 与
-- (int,int,text,int) 会让 poker_create_room(6,0) 变成「ambiguous function」。
DROP FUNCTION IF EXISTS public.poker_create_room(integer, integer);

-- 服务端夹取（与客户端 auth.createRoom 的入参同名，云函数 index.js 同口径）：
--   p_mode 只认 'sng'，其余一律 cash；
--   p_blind 在 sng 下钳 30..600（缺省 180），cash 下强制 0。
CREATE OR REPLACE FUNCTION public.poker_create_room(
  p_max integer DEFAULT 6,
  p_dur integer DEFAULT 0,
  p_mode text DEFAULT 'cash',
  p_blind integer DEFAULT 0
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
DECLARE
  v_uid   text := auth.uid();
  v_cards integer;
  v_max   integer := LEAST(9, GREATEST(2, COALESCE(p_max, 6)));
  v_dur   integer := GREATEST(0, COALESCE(p_dur, 0));
  v_mode  text    := CASE WHEN p_mode = 'sng' THEN 'sng' ELSE 'cash' END;
  v_blind integer := CASE WHEN p_mode = 'sng'
                           THEN LEAST(600, GREATEST(30, COALESCE(p_blind, 180)))
                           ELSE 0 END;
  v_no    text;
  v_try   integer := 0;
  v_row   public.poker_rooms;
BEGIN
  IF v_uid IS NULL THEN RETURN jsonb_build_object('ok', false, 'reason', '未登录'); END IF;

  SELECT room_cards INTO v_cards FROM public.poker_profiles WHERE owner_id = v_uid ORDER BY created_at DESC LIMIT 1;
  IF v_cards IS NULL THEN RETURN jsonb_build_object('ok', false, 'reason', '档案不存在'); END IF;
  IF v_cards < 1 THEN
    RETURN jsonb_build_object('ok', false, 'reason', '房卡不足', 'roomCards', v_cards);
  END IF;

  LOOP
    v_try := v_try + 1;
    v_no := (100000 + floor(random() * 900000))::text;
    BEGIN
      INSERT INTO public.poker_rooms (owner_id, room_no, mode, max_players, duration_min,
                                      game_mode, blind_up_sec)
      VALUES (v_uid, v_no, 'friend', v_max, v_dur, v_mode, v_blind)
      RETURNING * INTO v_row;
      EXIT;
    EXCEPTION WHEN unique_violation THEN
      IF v_try >= 5 THEN
        RETURN jsonb_build_object('ok', false, 'reason', '房间号生成失败，请重试');
      END IF;
    END;
  END LOOP;

  UPDATE public.poker_profiles SET room_cards = v_cards - 1
   WHERE owner_id = v_uid AND room_cards = v_cards;
  INSERT INTO public.poker_card_ledger (owner_id, delta, reason, token, balance_after)
  VALUES (v_uid, -1, 'consume_room', v_no, v_cards - 1);

  RETURN jsonb_build_object(
    'ok', true, 'room_no', v_no, 'roomCards', v_cards - 1,
    'max_players', v_max, 'duration_min', v_dur,
    'game_mode', v_mode, 'blind_up_sec', v_blind
  );
END;
$fn$;

GRANT EXECUTE ON FUNCTION public.poker_create_room(integer, integer, text, integer) TO authenticated;
