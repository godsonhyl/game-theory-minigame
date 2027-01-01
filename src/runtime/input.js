/**
 * 触摸输入与命中分发
 *
 * Canvas 没有元素级事件：每帧由 widgets 注册按钮矩形（后注册的在上层），
 * 抬手时按「起点→终点位移 < 16px」判定为点击，逆序命中第一个区域。
 * 同时暴露 tap(x, y) / press(x, y) 供无 wx 环境的单元测试直接驱动交互。
 *
 * 长按（2026-12-30）：按住 ≥ LONG_PRESS_MS 且位移 < 16px 触发 onLongPress，
 * 用于「长按对手头像看读数」。判定放在抬手时完成（不在按住期间起定时器），
 * 因为小游戏里 touchstart 后手指不动也可能收到 touchcancel，定时器更难收尾；
 * 代价是没有按住过程的视觉反馈，读数卡本身即反馈。
 */
const env = require('./env');

/** 长按阈值（ms） */
const LONG_PRESS_MS = 450;

/** 触摸点标识：老基础库 / 单测可能不带 identifier，统一回退 null */
function touchId(t) {
  return t && t.identifier !== undefined && t.identifier !== null ? t.identifier : null;
}

class InputManager {
  constructor(view) {
    this.view = view;
    this.hits = [];
    this.start = null;
    this.startAt = 0;
    this.activeId = null;
    this.handlers = [];
    this.bind();
  }

  /** 每帧由 widgets.beginFrame() 清空并重新收集 */
  resetHits() {
    this.hits.length = 0;
  }

  addHit(x, y, w, h, onClick, opts) {
    this.hits.push({
      x, y, w, h, onClick,
      onLongPress: (opts && opts.onLongPress) || null,
      enabled: !(opts && opts.enabled === false),
      tag: (opts && opts.tag) || ''
    });
  }

  bind() {
    const wx = env.getWx();
    if (wx && wx.onTouchStart && wx.onTouchEnd) {
      wx.onTouchStart(evt => this.onTouchStart(evt));
      wx.onTouchEnd(evt => this.onTouchEnd(evt));
    }
    // 系统手势/来电打断时会发 touchcancel；不清 start 会让下一次抬手误判为点击或长按
    if (wx && wx.onTouchCancel) wx.onTouchCancel(() => this.onTouchCancel());
    // 开发者工具桌面模拟：部分版本通过 canvas 的鼠标事件回传
    if (this.view.canvas && this.view.canvas.addEventListener) {
      this.view.canvas.addEventListener('mousedown', e => {
        if (e && typeof e.clientX === 'number') this.tap(e.clientX, e.clientY);
      });
    }
  }

  /** 取发起触摸的那根手指；多指场景下非首指抬起直接忽略 */
  _touchOf(evt) {
    if (!evt) return null;
    const list = evt.changedTouches && evt.changedTouches.length
      ? evt.changedTouches : (evt.touches || []);
    if (!list.length) return null;
    if (this.activeId !== null) {
      for (let i = 0; i < list.length; i++) {
        if (touchId(list[i]) === this.activeId) return list[i];
      }
      return null;
    }
    return list[0];
  }

  onTouchStart(evt) {
    const t = evt && (evt.changedTouches && evt.changedTouches[0] || evt.touches && evt.touches[0]);
    if (!t || this.start) return;   // 已有在途触摸：忽略第二根手指，不覆盖起点
    this.activeId = touchId(t);
    this.start = { x: t.clientX, y: t.clientY };
    this.startAt = Date.now();
    env.unlockAudio();
  }

  onTouchEnd(evt) {
    const t = this._touchOf(evt);
    if (!t || !this.start) return;
    const dx = t.clientX - this.start.x;
    const dy = t.clientY - this.start.y;
    const held = Date.now() - this.startAt;
    this.start = null;
    this.activeId = null;
    if (dx * dx + dy * dy > 16 * 16) return;   // 滑动不触发点击
    if (held >= LONG_PRESS_MS) {
      if (this.press(t.clientX, t.clientY)) return;   // 长按优先命中带 onLongPress 的区域
    }
    this.tap(t.clientX, t.clientY);
  }

  /** 触摸被系统取消：复位在途状态，避免遗留起点污染后续手势 */
  onTouchCancel() {
    this.start = null;
    this.activeId = null;
  }

  /** 窗口坐标点击 */
  tap(clientX, clientY) {
    const p = this.view.toDesign(clientX, clientY);
    return this.tapDesign(p.x, p.y);
  }

  /** 窗口坐标长按 */
  press(clientX, clientY) {
    const p = this.view.toDesign(clientX, clientY);
    return this.pressDesign(p.x, p.y);
  }

  /** 设计坐标点击（单测入口） */
  tapDesign(x, y) {
    env.unlockAudio();
    for (let i = this.hits.length - 1; i >= 0; i--) {
      const h = this.hits[i];
      if (!h.enabled || typeof h.onClick !== 'function') continue;
      if (x >= h.x && x <= h.x + h.w && y >= h.y && y <= h.y + h.h) {
        h.onClick({ x, y, tag: h.tag });
        return h;
      }
    }
    return null;
  }

  /** 设计坐标长按（只命中注册了 onLongPress 的区域；单测入口） */
  pressDesign(x, y) {
    for (let i = this.hits.length - 1; i >= 0; i--) {
      const h = this.hits[i];
      if (!h.enabled || typeof h.onLongPress !== 'function') continue;
      if (x >= h.x && x <= h.x + h.w && y >= h.y && y <= h.y + h.h) {
        h.onLongPress({ x, y, tag: h.tag });
        return h;
      }
    }
    return null;
  }
}

module.exports = { InputManager };
