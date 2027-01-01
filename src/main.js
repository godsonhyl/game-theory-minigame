/**
 * 小游戏启动器
 *
 * 等价原小程序 app.js + app.json 的职责：
 *  - 初始化全局状态（getApp shim）
 *  - 建立主画布、输入、场景栈与 60fps 主循环
 *  - 静默微信登录（不阻塞首屏）
 *  - 解析启动 query 直达牌桌（好友房分享链接 room=xxxx）
 */
const env = require('./runtime/env');
const { GameCanvas } = require('./runtime/canvas');
const { InputManager } = require('./runtime/input');
const { SceneManager } = require('./runtime/scene');
let sfx = null;
try { sfx = require('../logic/utils/sfx'); } catch (e) { /* 音效模块缺失不阻断启动 */ }

let manager = null;

function createRuntime() {
  env.installAppShim();
  const view = new GameCanvas();
  const input = new InputManager(view);
  const mgr = new SceneManager(view, input);
  manager = mgr;
  return mgr;
}

function launchOptions() {
  const wx = env.getWx();
  try {
    if (wx && wx.getLaunchOptionsSync) {
      const opt = wx.getLaunchOptionsSync();
      return (opt && opt.query) || {};
    }
  } catch (e) { /* 忽略 */ }
  return {};
}

function start() {
  const mgr = createRuntime();
  const { HomeScene } = require('./scenes/home');
  const { TableScene } = require('./scenes/table');

  // 分享入口：好友房链接 ?room=xxxx 直达牌桌
  const query = launchOptions();
  if (query && query.room) {
    mgr.reLaunch(TableScene, { mode: 'friend', room: query.room, quick: query.quick === '1' });
  } else {
    mgr.reLaunch(HomeScene);
  }

  // 静默登录：登录后更新 appState.globalData，首页/牌桌在下一次 draw 自动反映
  mgr.app.login().then(() => {
    if (sfx && typeof sfx.play === 'function') sfx.play('click');
  }).catch(() => { /* 登录失败信息已写入 globalData.loginError */ });

  const wx = env.getWx();
  if (wx) {
    // 全局异常兜底：未捕获同步错误与 Promise rejection 统一走 env 记录（实时日志）
    if (wx.onError) wx.onError(msg => env.logRuntimeError('onError', msg));
    if (wx.onUnhandledRejection) {
      wx.onUnhandledRejection(res =>
        env.logRuntimeError('onUnhandledRejection', res && res.reason ? res.reason : res));
    }
    // 切后台/回前台：置复位标记，下一帧 loop 重置 lastTs（见 scene.js start）；
    // 回前台额外唤醒当前场景主动刷新，不等下一次轮询/存储刷新。
    if (wx.onShow) wx.onShow(() => mgr.onShow());
    if (wx.onHide) wx.onHide(() => { mgr._resetClock = true; });
    if (wx.showShareMenu) {
      try { wx.showShareMenu({ menus: ['shareAppMessage'] }); } catch (e) { /* 老基础库忽略 */ }
    }
    // 好友房转发带 room 参数，好友点开直达对应牌桌
    if (wx.onShareAppMessage) {
      wx.onShareAppMessage(() => {
        const cur = mgr.current();
        // 兼容复盘页（cur.room 由 onEnter 设置）与牌桌页（cur.params.room）：
        // 复盘页 params.room 也可能是从好友房分享链接带过来的，转发要继续透传。
        const room = cur && (cur.room || (cur.params && cur.params.room)) || '';
        return {
          title: room ? `来「概率与博弈」好友房一起打牌，房号 ${room}` : '概率与博弈 · 微信小游戏',
          query: room ? 'room=' + room : ''
        };
      });
    }
  }

  mgr.start();
  return mgr;
}

module.exports = { start, createRuntime, getManager: () => manager };
