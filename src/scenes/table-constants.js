'use strict';

/** 牌桌共享常量（主类与各功能子模块共用，避免循环 require） */
const BOT_NAMES = ['林小满', '陈默', '苏晴', '赵岩', '周叙', '顾清', '沈舟', '陆离', '许安'];
const TICK_MAX = 20;
const SNG_BLIND_SEC = 180;
const HAND_END_DELAY_MS = 8000;

/**
 * SNG 盲注级别（大盲）。2000 买入 / 起始 10/20 = 100BB，之后每级按倍数 ×2 上涨：
 *   10/20 → 20/40 → 40/80 → 80/160 → 160/320
 * 末级 320 为封顶（= 初始大盲 ×16，也 = 旧封顶公式 min(初始bb×16, buyIn/2) 的结果）。
 * 玩家口径：「涨盲按倍数涨没问题，2000 一个买入，初始大小盲应该是 10/20」——
 * 保留翻倍节奏，只把起点从 15/30（67BB）改回 10/20（100BB）。
 * 涨盲只按此表推进，sb 一律取 bb/2；改倍率/上限要同步 tests 的涨盲断言与 CLAUDE.md。
 */
const SNG_BLIND_BASE_BB = 20;
const SNG_BLIND_FACTOR = 2;
const SNG_BLIND_MAX_LEVEL = 4;
const SNG_BLIND_LEVELS = [];
for (let i = 0; i <= SNG_BLIND_MAX_LEVEL; i++) {
  SNG_BLIND_LEVELS.push(SNG_BLIND_BASE_BB * Math.pow(SNG_BLIND_FACTOR, i));
}
function sngBlindBb(level) {
  const i = Math.max(0, Math.min(SNG_BLIND_MAX_LEVEL, level | 0));
  return SNG_BLIND_LEVELS[i];
}
const SNG_BLIND_CAP_BB = SNG_BLIND_LEVELS[SNG_BLIND_MAX_LEVEL];

module.exports = {
  BOT_NAMES, TICK_MAX, SNG_BLIND_SEC, HAND_END_DELAY_MS,
  SNG_BLIND_BASE_BB, SNG_BLIND_FACTOR, SNG_BLIND_MAX_LEVEL,
  SNG_BLIND_LEVELS, SNG_BLIND_CAP_BB, sngBlindBb
};
