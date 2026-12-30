/**
 * 微信小游戏入口
 *
 * 架构：Canvas 2D + 场景栈（src/runtime/scene.js）+ 共享纯逻辑层（logic/）
 *  - 核心牌局引擎 logic/core/poker-core.js（与根 core/poker-core.js 双副本一致）
 *  - 云端登录/房卡/房间同步/音效/题库等纯逻辑直接复用 logic/utils/
 *  - 小游戏没有 DOM/WXML/WXSS：所有 UI 由 src/ui/widgets.js 在 Canvas 上绘制
 */
require('./src/main').start();
