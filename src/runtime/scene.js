/**
 * 场景栈与主循环（替代小程序的 Page 路由体系）
 *
 * 页面概念在小游戏中不存在：首页、牌桌、战绩、复盘、每日一题都是 Scene。
 * 路由统一由 SceneManager 管理，共享 `router` 上下文注入每个场景，
 * 使其不直接依赖全局 wx 或场景栈实现（便于单测）。
 */
const env = require('./env');
const theme = require('./theme');

/** 连续帧异常阈值：超过即退回首页重置现场，避免每帧刷屏或永久黑屏 */
const MAX_FRAME_ERRORS = 3;

class Scene {
  constructor(router) {
    this.router = router;
    this.params = {};
    this.createdAt = Date.now();
  }

  onEnter(params) { this.params = params || {}; }
  onExit() {}
  update(dt) {}
  draw(g) {}
  onBack() { this.router.back(); }
}

class SceneManager {
  constructor(view, input, options) {
    this.view = view;
    this.input = input;
    this.app = env.installAppShim();
    this.input._sceneBack = () => this.back();
    this.stack = [];
    this.running = false;
    this.lastTs = 0;
    // 主循环时钟复位标记：onShow/onHide 切后台回来后置 true，
    // 下一帧 loop 检测到后把 lastTs 重置为当前 now，使 dt 从 0 开始，
    // 避免切后台期间累积的大 ts 差被 dt clamp 0.05 截断后仍然跳帧。
    this._resetClock = false;
    this.errorStreak = 0;
    this.toastText = '';
    this.toastUntil = 0;
    this.shared = (options && options.shared) || {};

    this.router = {
      _manager: this,
      app: this.app,
      env,
      shared: this.shared,
      push: (SceneClass, params) => this.push(SceneClass, params),
      replace: (SceneClass, params) => this.replace(SceneClass, params),
      back: result => this.back(result),
      reLaunch: (SceneClass, params) => this.reLaunch(SceneClass, params),
      current: () => this.current(),
      toast: (msg, icon) => this.toast(msg, icon),
      confirm: (title, content, ok, cancel) => env.confirm(title, content, ok, cancel),
      prompt: (title, value, placeholder, max) => env.prompt(title, value, placeholder, max),
      actionSheet: list => env.actionSheet(list),
      showLoading: title => env.showLoading(title),
      hideLoading: () => env.hideLoading(),
      vibrate: heavy => env.vibrate(heavy),
      setClipboard: text => env.setClipboard(text)
    };

    const wx = env.getWx();
    if (wx && wx.onWindowResize) {
      wx.onWindowResize(() => this.view.resize());
    }
  }

  current() {
    const top = this.stack[this.stack.length - 1];
    return top ? top.scene : null;
  }

  // 只保留 canvas toast：系统 toast 会截断到 30 字且与 canvas toast 双层显示，
  // 长文案（如「至少 2 人才能开始」）在系统 toast 里被裁掉关键信息。
  // env.showToast 函数仍导出（其它路径可能引用做兼容），但 router 不再调用它。
  // icon 形参保留，避免调用方签名变化。
  toast(msg, icon) {
    this.toastText = String(msg || '');
    this.toastUntil = Date.now() + 1800;
  }

  _enter(SceneClass, params) {
    const scene = new SceneClass(this.router);
    scene.onEnter(params || {});
    this.stack.push({ scene, params: params || {} });
    return scene;
  }

  push(SceneClass, params) {
    return this._enter(SceneClass, params);
  }

  replace(SceneClass, params) {
    if (this.stack.length) {
      const top = this.stack.pop();
      top.scene.onExit();
    }
    return this._enter(SceneClass, params);
  }

  back(result) {
    const currentTop = this.stack[this.stack.length - 1];
    if (currentTop && currentTop.scene && typeof currentTop.scene.beforeBack === 'function'
      && currentTop.scene.beforeBack() === false) return false;
    if (this.stack.length <= 1) return false;
    const top = this.stack.pop();
    top.scene.onExit();
    const prev = this.current();
    if (prev && typeof prev.onResume === 'function') prev.onResume(result);
    return true;
  }

  reLaunch(SceneClass, params) {
    while (this.stack.length) this.stack.pop().scene.onExit();
    return this._enter(SceneClass, params);
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.lastTs = Date.now();
    const loop = ts => {
      if (!this.running) return;
      const now = typeof ts === 'number' ? ts : Date.now();
      // 切后台归来：先重置时钟基准，dt 才从 0 起算（不跳帧）。
      // onShow/onHide 不再直接写 lastTs=Date.now()（那是绝对时间戳，
      // 与 rAF 回调的相对 ts 混用，切回时 dt 仍可能巨大）。
      if (this._resetClock) {
        this._resetClock = false;
        this.lastTs = now;
      }
      const dt = Math.min(0.05, Math.max(0, (now - this.lastTs) / 1000));
      this.lastTs = now;
      try {
        this.step(dt);
      } catch (e) {
        this._onFrameError(e);
      }
      schedule(loop);
    };
    schedule(loop);
  }

  /** 单帧异常隔离：记录日志并保持主循环存活；连续异常超限退回首页 */
  _onFrameError(e) {
    this.errorStreak = (this.errorStreak || 0) + 1;
    env.logRuntimeError('frame #' + this.errorStreak, e);
    if (this.errorStreak < MAX_FRAME_ERRORS) return;
    this.errorStreak = 0;
    try {
      const { HomeScene } = require('../scenes/home');
      this.reLaunch(HomeScene);
      this.toast('牌局异常，已返回首页');
    } catch (resetErr) {
      env.logRuntimeError('recover-home', resetErr);
    }
  }

  /** 切后台回前台：复位时钟并唤醒当前场景做一次主动刷新（如好友房立即同步） */
  onShow() {
    this._resetClock = true;
    const scene = this.current();
    if (scene && typeof scene.onShow === 'function') {
      try { scene.onShow(); } catch (e) { env.logRuntimeError('onShow', e); }
    }
  }

  stop() {
    this.running = false;
  }

  /** 单帧推进（异常在帧内隔离，主循环不会因一次抛错中断；单测可直接调用） */
  step(dt) {
    this.input.resetHits();
    const scene = this.current();
    if (!scene) return;
    let began = false;
    try {
      if (typeof scene.update === 'function') scene.update(dt || 0);
      const g = this.view.beginFrame();
      began = !!g;
      if (g) {
        if (typeof scene.draw === 'function') scene.draw(g);
        this._drawToast(g);
      }
      this.errorStreak = 0;
    } catch (e) {
      this._onFrameError(e);
    } finally {
      if (began) this.view.endFrame();
    }
  }

  _drawToast(g) {
    if (!this.toastText || Date.now() > this.toastUntil) return;
    const c = theme.color;
    const text = this.toastText;
    g.save();
    g.font = `600 13px ${theme.font.family}`;
    const w = Math.min(500, Math.max(120, g.measureText(text).width + 36));
    const x = (this.view.designW - w) / 2;
    const y = this.view.designH - 74;
    g.fillStyle = 'rgba(6, 16, 13, 0.92)';
    g.strokeStyle = c.panelBorder;
    g.lineWidth = 1;
    roundRectPath(g, x, y, w, 36, 18);
    g.fill();
    g.stroke();
    g.fillStyle = c.text;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(text, this.view.designW / 2, y + 18);
    g.restore();
  }
}

function schedule(fn) {
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(fn);
  else setTimeout(() => fn(Date.now()), 16);
}

function roundRectPath(g, x, y, w, h, r) {
  const rr = Math.min(r, w / 2, h / 2);
  g.beginPath();
  g.moveTo(x + rr, y);
  g.lineTo(x + w - rr, y);
  g.arcTo(x + w, y, x + w, y + rr, rr);
  g.lineTo(x + w, y + h - rr);
  g.arcTo(x + w, y + h, x + w - rr, y + h, rr);
  g.lineTo(x + rr, y + h);
  g.arcTo(x, y + h, x, y + h - rr, rr);
  g.lineTo(x, y + rr);
  g.arcTo(x, y, x + rr, y, rr);
  g.closePath();
}

module.exports = { Scene, SceneManager, roundRectPath };
