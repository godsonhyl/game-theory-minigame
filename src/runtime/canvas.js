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
    // 安全区 / 胶囊内边距（设计坐标 px）。默认全 0：
    // 926×428 默认窗口 safeArea 为空对象、无 menu，insets 全 0 ——
    // 现有运行时测试的 1:1 坐标与按钮命中区不因此变化。
    this.insets = { left: 0, top: 0, right: 0 };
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

    // 安全区与胶囊避让：把窗口逻辑 px 换算成设计坐标 px 的左/右内边距，
    // 供 widgets.topBar 等做内缩。设计坐标换算口径与 toDesign() 一致：
    //   designX = (logicalX - offsetX) / scale
    // 不可用字段一律回 0，保证默认 926×428 窗口下 insets 全 0、布局不动
    // （safeArea 为空对象 {} 时 Number(undefined)=NaN，isFinite 拦下即回 0）。
    const safeArea = m.safeArea;
    const menu = m.menu;
    const norm = v => (isFinite(v) ? v : 0);
    const clampLeft = v => Math.max(0, Math.min(80, norm(v)));
    const clampTop = v => Math.max(0, Math.min(30, norm(v)));
    const clampRight = v => Math.max(0, Math.min(160, norm(v)));
    let left = 0, top = 0, right = 0;
    const saLeft = Number(safeArea && safeArea.left);
    const saTop = Number(safeArea && safeArea.top);
    const saRight = Number(safeArea && safeArea.right);
    // 刘海/圆角只对「探进可视区」的值计算内缩：
    if (isFinite(saLeft) && saLeft > 0) left = (saLeft - this.offsetX) / this.scale;
    if (isFinite(saTop) && saTop > 0) top = (saTop - this.offsetY) / this.scale;
    // 可视区右沿逻辑 px：letterbox 后设计区右沿
    const viewportRight = this.offsetX + this.designW * this.scale;
    if (isFinite(saRight) && saRight > 0) right = (viewportRight - saRight) / this.scale;
    // 胶囊：menu.left 在窗口内时，右侧让出整个胶囊宽度 + 6px 缝，
    // 与安全区右取 max（胶囊通常更靠右更宽，max 能兼顾两种避让）。
    // menu.left 用 Number() 再判定：isFinite(null) 因隐式转 0 会误判可用。
    if (menu) {
      const mLeft = Number(menu.left);
      if (isFinite(mLeft) && mLeft >= 0 && mLeft < this.width) {
        const menuRight = (viewportRight - mLeft) / this.scale + 6;
        right = Math.max(right, menuRight);
      }
    }
    this.insets = { left: clampLeft(left), top: clampTop(top), right: clampRight(right) };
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
