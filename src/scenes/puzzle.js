/**
 * 每日一题场景（替代 pages/puzzle）
 *
 * 纯教学：事后静态局面 + 胜率/赔率计算，不走 advise()（合规硬约束）。
 * 题库与 P.quickEquity 全部复用 logic/ 下的已验证模块。
 */
const { Scene } = require('../runtime/scene');
const theme = require('../runtime/theme');
const W = require('../ui/widgets');
const P = require('../../logic/core/poker-core.js');
const { PUZZLES, puzzleForDate, optionsOf, actionLabel } = require('../../logic/utils/puzzles');
const { settings } = require('../../logic/utils/settings');

const C = theme.color;

class PuzzleScene extends Scene {
  onEnter(params) {
    super.onEnter(params);
    // 题面同样遵循四色牌设置，否则同花/同点数在黑白牌里难分辨
    W.setFourColor(settings.get().fourColor !== false);
    this.puzzle = params.puzzle || puzzleForDate() || PUZZLES[0];
    this.index = Math.max(0, PUZZLES.findIndex(p => p.id === this.puzzle.id));
    this.choice = null;
    this.equity = this._computeEquity();
  }

  _computeEquity() {
    try {
      const s = this.puzzle.setup;
      // quickEquity 返回 { equity, winRate, iters, ms } 而不是裸数字——
      // 早期版本直接把对象当小数参与 `* 100`，导致题面胜率显示成 NaN%。
      const r = P.quickEquity(s.myHole, s.board, s.opponents || 1, 400);
      return (r && typeof r.equity === 'number') ? r.equity : 0;
    } catch (e) {
      return 0;
    }
  }

  _next() {
    this.index = (this.index + 1) % PUZZLES.length;
    this.puzzle = PUZZLES[this.index];
    this.choice = null;
    this.equity = this._computeEquity();
  }

  draw(g) {
    const hit = this.router._manager.input;
    W.beginFrame(hit);
    W.topBar(g, hit, '每日一题 · 概率练习', { right: '换一题', onRight: () => this._next() });

    const p = this.puzzle;
    const s = p.setup;
    const potOdds = s.toCall / Math.max(1, s.pot + s.toCall);
    const equityPct = Math.round(this.equity * 100);
    const correct = p.answer.action === this.choice;

    W.panel(g, 24, 60, 878, 348);
    W.text(g, p.title, 48, 88, { size: theme.font.xl, weight: '700', color: C.gold });
    W.wrapText(g, p.desc, 48, 116, 830, 20, { size: theme.font.md, color: C.text, maxLines: 3 });

    // 牌面展示
    const hole = (s.myHole || []).map(id => P.cardToCode(id));
    const board = (s.board || []).map(id => P.cardToCode(id));
    W.text(g, '我的底牌', 48, 194, { size: theme.font.sm, color: C.muted });
    hole.forEach((code, i) => W.card(g, 48 + i * 50, 208, 42, 58, code));
    W.text(g, '公共牌', 168, 194, { size: theme.font.sm, color: C.muted });
    board.forEach((code, i) => W.card(g, 168 + i * 50, 208, 42, 58, code));

    W.panel(g, 456, 200, 422, 66, { fill: C.panelLight });
    W.text(g, s.toCall > 0 ? `底池 ${s.pot}  ·  需跟注 ${s.toCall}` : `底池 ${s.pot}  ·  无需跟注`,
      474, 222, { size: theme.font.md, weight: '600' });
    W.text(g, s.toCall > 0
      ? `蒙特卡洛胜率 ≈ ${equityPct}%   /   底池赔率 ≈ ${Math.round(potOdds * 100)}%`
      : `蒙特卡洛胜率 ≈ ${equityPct}%   /   免费看牌，无赔率压力`,
      474, 248, { size: theme.font.sm, color: equityPct >= Math.round(potOdds * 100) ? C.green : C.red });

    // 选择
    // 题型不只「跟/弃」：过牌 vs 下注、跟注 vs 加注 都靠 puzzle.options 声明，
    // 老题没有 options 时由 optionsOf 回落成「跟注 / 弃牌」。
    // ⚠️ 只按 options 画一次——早先这里先画了写死的跟注/弃牌、又画 options，
    // 两个按钮区坐标重合，「过牌/下注」题会叠出「跟注/过牌」「弃牌/下注」双层文字。
    // options 按钮统一带 puzzle:answer tag（W.button 同时保留 btn:<label>，测试两头都能锚定）。
    W.text(g, '你的判断是？', 48, 294, { size: theme.font.md, weight: '600', color: C.gold });
    const opts = optionsOf(p);
    const bw = opts.length > 2 ? 120 : 140;
    const gap = opts.length > 2 ? 10 : 16;
    opts.forEach((o, i) => {
      W.button(g, hit, {
        x: 160 + i * (bw + gap), y: 282, w: bw, h: 38, label: o.label,
        // 选中后高亮为 primary，未选中时保持首项绿、其余金以区分语义；
        // onClick 仍受 `!this.choice` 门控——选中后再点不改变 choice。
        variant: this.choice === o.action ? 'primary'
          : (i === 0 ? 'green' : 'gold'),
        tag: 'puzzle:answer',
        onClick: () => { if (!this.choice) this.choice = o.action; }
      });
    });

    if (this.choice) {
      W.panel(g, 480, 282, 398, 104, {
        fill: 'rgba(8,20,16,0.95)', stroke: correct ? C.green : C.red
      });
      W.text(g, (correct ? '判断正确！' : '再看一眼：') + '推荐' + actionLabel(p.answer.action),
        496, 302, { size: theme.font.md, weight: '700', color: correct ? C.green : C.red });
      W.wrapText(g, p.answer.reason, 496, 326, 366, 18,
        { size: theme.font.xs, color: C.text, maxLines: 3 });
    } else {
      W.text(g, '提示：胜率高于底池赔率时，长期期望为正', 480, 302, { size: theme.font.sm, color: C.dim });
    }

    // 底部合规文案：原先 y=388 与结果面板（480,282,398,104，底边 386）几乎贴边，
    // 长文案在结果面板出现时被压住。下移到 y=398，落在外层大面板（24,60,878,348，
    // 底边 408）内、结果面板之下，确保文字底边不超出 408 且不与结果面板重叠。
    W.text(g, '本题为事后静态局面教学，非对局中的实时行动建议',
      48, 398, { size: theme.font.xs, color: C.dim });
  }
}

module.exports = { PuzzleScene };
