/**
 * 视觉主题（延续原小程序「概率与博弈」深绿牌桌风格）
 *
 * 设计坐标固定为 926×428 横屏（与原视觉回归基准视口一致），
 * 运行时按实际画布等比适配，所有场景共用同一套尺寸语义。
 */
module.exports = {
  DESIGN_W: 926,
  DESIGN_H: 428,

  color: {
    bg: '#0b1613',
    felt: '#124634',
    feltInner: '#16533d',
    feltEdge: '#0c3326',
    panel: '#10221d',
    panelLight: '#19352c',
    panelBorder: '#2a5646',
    gold: '#e8bc6a',
    goldDim: '#9b7c45',
    white: '#f4f3ec',
    text: '#e6ece7',
    muted: '#8ea89b',
    dim: '#5a766a',
    red: '#e35d5b',       // 红桃/方块（中国惯例：输/警示，与涨色区分）
    green: '#41c889',     // 赢/正面
    blue: '#5aa9e6',
    orange: '#f0a04b',
    cardFace: '#fbfaf5',
    cardFaceEdge: '#cfc8b4',
    // 牌背：深靛底 + 金色内框 + 中央菱形徽记。
    // 旧版用斜线 hatch，在 26~44px 的小尺寸下会糊成一片噪点，已废弃。
    cardBack: '#14283f',
    cardBackTop: '#24466b',
    cardBackEdge: '#d9b267',
    mask: 'rgba(4, 10, 8, 0.72)'
  },

  font: {
    family: '"PingFang SC", "Microsoft YaHei", "Helvetica Neue", sans-serif',
    xs: 10,
    sm: 12,
    md: 14,
    lg: 18,
    xl: 24,
    xxl: 32
  },

  radius: {
    sm: 6,
    md: 10,
    lg: 16,
    pill: 999
  },

  /** 主色按钮通用尺寸 */
  btn: { h: 40, minW: 96 }
};
