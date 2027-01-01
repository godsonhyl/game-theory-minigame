/**
 * 小游戏宿主环境适配层
 *
 * 为什么需要它：
 *  1. logic/utils/auth.js 等共享模块原本读取 getApp().globalData（小程序全局实例）。
 *     小游戏没有 App()/getApp()，这里安装一个等价 shim，使共享逻辑零改动复用。
 *  2. 小程序页级 API（navigateTo / setPageOrientation / createSelectorQuery）在小游戏中
 *     不存在；全部由场景栈与 Canvas 布局取代，统一收口在此。
 *  3. wx.showToast / showModal / showLoading / vibrateShort 等小游戏同样支持，
 *     做一层薄封装以便无 wx 环境（Node 单测）注入桩。
 */
const DEFAULT_APPID = 'wxab8e179de884e6b6';

function getWx() {
  return typeof wx !== 'undefined' ? wx : null;
}

/** 小游戏全局状态（等价于原小程序的 App.globalData） */
const appState = {
  globalData: {
    user: null,
    profile: null,
    loginError: '',
    ready: false
  },

  /** 静默微信登录；共享 auth.js 依赖本 shim 更新 globalData */
  async login() {
    const { auth } = require('../../logic/utils/auth');
    try {
      const { user, profile } = await auth.login();
      this.globalData.user = user;
      this.globalData.profile = profile;
      this.globalData.loginError = '';
    } catch (err) {
      this.globalData.loginError = err && err.message ? err.message : '登录失败，请重试';
      console.error('[env] 登录失败', this.globalData.loginError);
    } finally {
      this.globalData.ready = true;
    }
    return this.globalData;
  },

  /** 房卡扣减（rpc 事务 + token 幂等，转发到共享 auth） */
  async consumeRoomCard(count, token) {
    const { auth } = require('../../logic/utils/auth');
    const res = await auth.consumeRoomCard(count || 1, token);
    if (res.ok) {
      this.globalData.profile = Object.assign({}, this.globalData.profile, {
        room_cards: res.roomCards
      });
    }
    return res;
  }
};

/** 安装 getApp() 兼容 shim（幂等） */
function installAppShim() {
  if (typeof globalThis !== 'undefined') {
    globalThis.getApp = () => appState;
  }
  if (typeof global !== 'undefined' && global !== globalThis) {
    global.getApp = () => appState;
  }
  return appState;
}

/** 运行时 AppID：小游戏 getAccountInfoSync 是权威来源，老基础库回退配置值 */
function getAppId() {
  const wx = getWx();
  try {
    if (wx && wx.getAccountInfoSync) {
      const info = wx.getAccountInfoSync();
      if (info && info.miniProgram && info.miniProgram.appId) {
        return info.miniProgram.appId;
      }
    }
  } catch (e) { /* 回退默认 AppID */ }
  return DEFAULT_APPID;
}

/** 获取窗口逻辑尺寸（小游戏无 px/rpx 概念，全部用逻辑像素） */
function getWindowMetrics() {
  const wx = getWx();
  let width = 926;
  let height = 428;
  let pixelRatio = 1;
  let safeArea = null;
  // 右上角胶囊（退出/菜单）：layout 避让需要它的逻辑坐标。
  // 取不到（老基础库 / Node 单测 mock 无此 API）时保持 null，调用方按 0 处理。
  let menu = null;
  try {
    const info = wx && wx.getWindowInfo ? wx.getWindowInfo() : wx && wx.getSystemInfoSync();
    if (info) {
      width = info.windowWidth || info.screenWidth || width;
      height = info.windowHeight || info.screenHeight || height;
      pixelRatio = info.pixelRatio || 1;
      safeArea = info.safeArea || null;
    }
  } catch (e) { /* 使用默认横屏尺寸 */ }
  try {
    // width/height 必须同向量纲：胶囊返回的是窗口逻辑像素，width<=0 视为无效坐标，
    // 避免开发工具异常值把按钮挤出屏。
    if (wx && wx.getMenuButtonBoundingClientRect) {
      const r = wx.getMenuButtonBoundingClientRect();
      if (r && typeof r.width === 'number' && r.width > 0
        && typeof r.height === 'number' && r.height > 0) {
        menu = { width: r.width, height: r.height, top: r.top, left: r.left, right: r.right, bottom: r.bottom };
      }
    }
  } catch (e) { /* 容错：胶囊信息不可用时不避让 */ }
  return { width, height, pixelRatio, safeArea, menu };
}

function showToast(title, icon, duration) {
  const wx = getWx();
  if (!wx || !wx.showToast) return;
  wx.showToast({ title: String(title || '').slice(0, 30), icon: icon || 'none', duration: duration || 1800 });
}

function showLoading(title) {
  const wx = getWx();
  if (wx && wx.showLoading) wx.showLoading({ title: title || '加载中', mask: true });
}

function hideLoading() {
  const wx = getWx();
  if (wx && wx.hideLoading) wx.hideLoading();
}

/** 弹窗确认；返回 Promise<boolean> */
function confirm(title, content, confirmText, cancelText) {
  const wx = getWx();
  if (!wx || !wx.showModal) return Promise.resolve(false);
  return new Promise(resolve => {
    wx.showModal({
      title: title || '提示',
      content: content || '',
      confirmText: confirmText || '确定',
      cancelText: cancelText || '取消',
      success: res => resolve(!!res.confirm),
      fail: () => resolve(false)
    });
  });
}

/** 文本输入（昵称 / 房号 / 自定义加注额）：小游戏无 DOM input，用可编辑 Modal */
function prompt(title, value, placeholder, maxLength) {
  const wx = getWx();
  if (!wx || !wx.showModal) return Promise.resolve(null);
  return new Promise(resolve => {
    wx.showModal({
      title: title || '输入',
      editable: true,
      placeholderText: placeholder || '',
      content: value == null ? '' : String(value),
      confirmText: '确定',
      cancelText: '取消',
      success: res => {
        if (!res.confirm) { resolve(null); return; }
        let text = String(res.content == null ? '' : res.content).trim();
        if (maxLength) text = text.slice(0, maxLength);
        resolve(text);
      },
      fail: () => resolve(null)
    });
  });
}

function actionSheet(itemList) {
  const wx = getWx();
  if (!wx || !wx.showActionSheet) return Promise.resolve(-1);
  return new Promise(resolve => {
    wx.showActionSheet({
      itemList: itemList.map(String),
      success: res => resolve(res.tapIndex),
      fail: () => resolve(-1)
    });
  });
}

function vibrate(heavy) {
  const wx = getWx();
  if (wx && wx.vibrateShort) {
    try { wx.vibrateShort({ type: heavy ? 'heavy' : 'light' }); } catch (e) { /* 忽略 */ }
  }
}

function setClipboard(text) {
  const wx = getWx();
  if (wx && wx.setClipboardData) wx.setClipboardData({ data: String(text) });
}

/** 在用户手势栈内初始化音效并预热（sfx.js：InnerAudio + WAV 落盘，首次触控建缓存） */
function unlockAudio() {
  try { require('../../logic/utils/sfx').unlock(); } catch (e) { /* 静默降级 */ }
}

/** 统一记录运行时异常：控制台 + 微信实时日志（不可用时静默降级，绝不再抛出） */
function logRuntimeError(tag, err) {
  const msg = err && (err.stack || err.message) ? (err.stack || err.message) : String(err);
  console.error('[runtime] ' + tag, msg);
  try {
    const wx = getWx();
    if (wx && wx.getRealtimeLogManager) {
      const logger = wx.getRealtimeLogManager();
      if (logger && typeof logger.error === 'function') logger.error('[runtime] ' + tag, msg);
    }
  } catch (e) { /* 实时日志不可用不影响主流程 */ }
}

module.exports = {
  DEFAULT_APPID,
  appState,
  installAppShim,
  getWx,
  getAppId,
  getWindowMetrics,
  showToast,
  showLoading,
  hideLoading,
  confirm,
  prompt,
  actionSheet,
  vibrate,
  setClipboard,
  unlockAudio,
  logRuntimeError
};
