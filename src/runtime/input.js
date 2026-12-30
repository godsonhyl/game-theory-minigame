/**
 * 触摸输入与命中分发
 *
 * Canvas 没有元素级事件：每帧由 widgets 注册按钮矩形（后注册的在上层），
 * 抬手时按「起点→终点位移 < 16px」判定为点击，逆序命中第一个区域。
 * 同时暴露 tap(x, y) 供无 wx 环境的单元测试直接驱动交互。
 */
const env = require('./env');

class InputManager {
  constructor(view) {
    this.view = view;
    this.hits = [];
    this.start = null;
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
    // 开发者工具桌面模拟：部分版本通过 canvas 的鼠标事件回传
    if (this.view.canvas && this.view.canvas.addEventListener) {
      this.view.canvas.addEventListener('mousedown', e => {
        if (e && typeof e.clientX === 'number') this.tap(e.clientX, e.clientY);
      });
    }
  }

  onTouchStart(evt) {
    const t = evt && (evt.changedTouches && evt.changedTouches[0] || evt.touches && evt.touches[0]);
    if (!t) return;
    this.start = { x: t.clientX, y: t.clientY };
    env.unlockAudio();
  }

  onTouchEnd(evt) {
    const t = evt && evt.changedTouches && evt.changedTouches[0];
    if (!t || !this.start) return;
    const dx = t.clientX - this.start.x;
    const dy = t.clientY - this.start.y;
    this.start = null;
    if (dx * dx + dy * dy > 16 * 16) return;   // 滑动不触发点击
    this.tap(t.clientX, t.clientY);
  }

  /** 窗口坐标点击 */
  tap(clientX, clientY) {
    const p = this.view.toDesign(clientX, clientY);
    return this.tapDesign(p.x, p.y);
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
}

module.exports = { InputManager };
