'use strict';

/** 牌桌共享常量（主类与各功能子模块共用，避免循环 require） */
const BOT_NAMES = ['林小满', '陈默', '苏晴', '赵岩', '周叙', '顾清', '沈舟', '陆离', '许安'];
const TICK_MAX = 20;
const SNG_BLIND_SEC = 180;
const HAND_END_DELAY_MS = 8000;

module.exports = { BOT_NAMES, TICK_MAX, SNG_BLIND_SEC, HAND_END_DELAY_MS };
