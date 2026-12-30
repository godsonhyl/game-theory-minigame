/**
 * 主画布与坐标适配
 *
 * 小游戏只有一个 wx.createCanvas() 主画布，没有 DOM 布局与 rpx。
 * 统一以 926×428 横屏设计坐标绘制，按窗口尺寸等比缩放居中（letterbox），
 * 两侧留白用牌桌底色填充，保证 2/5/9 人桌在任何机型上座次不重叠。
 */
const env = require('./env');
const theme = require('./theme');

class GameCanvas {
  constructor() {
    this.designW = theme.DESIGN_W;
    this.designH = theme.DESIGN_H;
    this.canvas = null;
    this.ctx = null;
    this.width = this.designW;
    this.height = this.designH;
    this.scale = 1;
    this.offsetX = 0;
    this.offsetY = 0;
    this.pixelRatio = 1;
    this.resize();
  }

  resize() {
    const m = env.getWindowMetrics();
    this.width = m.width;
    this.height = m.height;
    this.pixelRatio = Math.min(m.pixelRatio || 1, 3);

    if (!this.canvas) {
      const wx = env.getWx();
      this.canvas = wx && wx.createCanvas ? wx.createCanvas()
        : { width: this.width, height: this.height, getContext: () => null };
    }
    this.canvas.width = Math.round(this.width * this.pixelRatio);
    this.canvas.height = Math.round(this.height * this.pixelRatio);

    this.ctx = this.canvas.getContext('2d');
    if (this.ctx && this.ctx.setTransform) {
      this.ctx.setTransform(this.pixelRatio, 0, 0, this.pixelRatio, 0, 0);
    }

    this.scale = Math.min(this.width / this.designW, this.height / this.designH);
    this.offsetX = (this.width - this.designW * this.scale) / 2;
    this.offsetY = (this.height - this.designH * this.scale) / 2;
    return this;
  }

  /** 窗口逻辑坐标 → 设计坐标 */
  toDesign(x, y) {
    return {
      x: (x - this.offsetX) / this.scale,
      y: (y - this.offsetY) / this.scale
    };
  }

  /** 每帧开始：铺底色并把坐标系切到设计坐标 */
  beginFrame() {
    const g = this.ctx;
    if (!g) return null;
    g.setTransform(this.pixelRatio, 0, 0, this.pixelRatio, 0, 0);
    g.fillStyle = theme.color.bg;
    g.fillRect(0, 0, this.width, this.height);
    g.save();
    g.translate(this.offsetX, this.offsetY);
    g.scale(this.scale, this.scale);
    return g;
  }

  endFrame() {
    if (this.ctx) this.ctx.restore();
  }
}

module.exports = { GameCanvas };
