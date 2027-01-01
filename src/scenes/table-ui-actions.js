'use strict';

/**
 * 牌桌侧栏交互：读数卡、教练、设置、聊天与分享（TableScene.prototype 注入）
 * 纯方法迁移自 table.js，行为逐字保持一致；由 table.js 末尾 install() 挂载。
 */
const P = require('../../logic/core/poker-core.js');
const sfx = require('../../logic/utils/sfx');
const botProfiles = require('../../logic/utils/bot-profiles');
const opponentStats = require('../../logic/utils/opponent-stats');
const styleAnalyzer = require('../../logic/utils/style-analyzer');
const tableView = require('../../logic/utils/table-view');
const advisor = require('../../logic/utils/advisor');

function install(TableScene) {
  Object.assign(TableScene.prototype, {
  /** 长按对手头像 → 本桌读数卡（VPIP / AGG / 风格 / 马脚 + 角色档案） */
  showOpponentCard(seat) {
    // 好友端镜像无本桌统计（stats 不在镜像端累计），长按会拿到空读数卡——直接拦。
    if (this.remoteMode) return null;
    // 单手结算单停留期间（game.result 已出）不弹读数卡：读数卡会盖在结算单上，
    // 且此刻玩家看的是本手结果而非对手马脚；点结算单/遮罩还会被当成「跳下一手」。
    if (this.game && this.game.result) return null;
    if (!this.stats || seat === 0 || !this.game) return null;
    const sum = opponentStats.summarize(this.stats, seat);
    if (!sum) return null;
    const p = this.game.seatOf(seat) || {};
    // 角色档案（仅 ai/sng 的 bot 进 profile，好友房 bot 与真人好友无固定档案）。
    const isAiBot = (this.mode === 'ai' || this.mode === 'sng') && p && !p.isHuman;
    const profile = isAiBot ? botProfiles.profileFor(seat - 1) : null;
    // tell 文案保留 opponentStats 的滚动马脚结论（不能为空，渲染层与测试都依赖）。
    const tellText = opponentStats.tell(this.stats, seat);
    const tellHints = profile ? botProfiles.tellHints(profile) : [];
    // 把角色档案的 tellHints 拼到 tell 后，统一展示在「读人提示」区，避免两处割裂。
    const tell = tellHints.length ? (tellText + '\n· ' + tellHints.join('\n· ')) : tellText;
    // 本手事件统计：只切最后一个 hand_start 之后的事件（analyzeOpponent 不按
    // hand_start 分段，传全量 events 会把上一手甚至上几手的动作累计进来）。
    // 无 hand_start（如首手前/空事件流）返回 null，渲染层跳过本行。
    let oppStats = null;
    try {
      const evs = this.game.events || [];
      let lastStart = -1;
      for (let i = evs.length - 1; i >= 0; i--) {
        if (evs[i] && evs[i].type === 'hand_start') { lastStart = i; break; }
      }
      if (lastStart >= 0) oppStats = styleAnalyzer.analyzeOpponent(evs.slice(lastStart), seat);
    } catch (e) { /* 静默降级 */ }
    this.oppCard = {
      seat,
      name: p.name || ('座位' + seat),
      stack: p.stack,
      sum,
      tell,
      // 角色档案扩展字段（渲染层 renderOppCard 用，缺失时降级展示本桌读数）。
      trait: profile ? profile.trait : '',
      desc: profile ? profile.desc : '真人好友 · 无固定角色档案',
      styleBars: tableView.buildStyleBars(p.style),
      tellHints,
      oppStats
    };
    sfx.play('click');
    return this.oppCard;
  },
  closeOppCard() {
    this.oppCard = null;
  },
  /**
   * 教练建议（仅练习模式）：引擎 advise() 有 practiceMode 硬闸门，好友房 /
   * 竞技对局即使误调也拿不到结果，这里再挡一层（mode !== 'ai' 直接不请求）。
   * quickEquity 每次要跑 1800 次模拟，按「手数+街+底池+跟注额」缓存，避免逐帧重算。
   */
  _advice() {
    if (this.mode !== 'ai' || this.remoteMode) return null;
    if (!this.game || this.game.result || this.game.actionSeat !== 0) return null;
    const legal = this._legal();
    const key = [this.game.handNo, this.game.street, this.game.potTotal(),
      legal ? legal.toCall : 0].join(':');
    if (this._adviceKey === key) return this._adviceData;
    this._adviceKey = key;
    try {
      this._adviceData = P.advise(this.game, 0, { practiceMode: true });
    } catch (e) {
      this._adviceData = null;
    }
    return this._adviceData;
  },
  /** 教练卡展开：牌理解释 + 起手牌分类 */
  coachDetail() {
    const a = this._advice();
    if (!a) return null;
    const legal = this._legal();
    const tip = advisor.explainAdvice(a, {
      street: this.game.street,
      toCallZero: !legal || !legal.toCall
    });
    const me = this.game.seatOf(0);
    const cls = (this.game.street === 'preflop' && me && me.hole && me.hole.length === 2)
      ? advisor.classifyHole(me.hole) : null;
    return { advice: a, tip, cls };
  },
  openCoach() {
    if (!this._advice()) return;
    this.coachOpen = true;
    sfx.play('click');
  },
  closeCoach() {
    this.coachOpen = false;
  },
  /**
   * 牌桌菜单（右上「设置」入口）：牌桌设置 + 站起/坐下 + 补码 + 离桌。
   * 旧版 table 页把这几项塞在底部工具条上，小游戏里空间不够，收到一个 actionSheet
   * 里更清楚，也避免误触。
   */
  openSettings() {
    const { openTableSettings, openActionList } = require('../ui/settings-sheet');
    const me = this.game ? this.game.seatOf(0) : null;
    // 补码仅 AI 桌开放：SNG 是固定 2000 筹码的淘汰赛，补码会破坏筹码守恒与
    // 淘汰名次（输光却还能补回 2000 续命）；好友房的补筹走云端动作通道（未实现）。
    const canRebuy = !!me && this.mode === 'ai' && me.stack < this.buyIn;
    const labels = ['牌桌设置'];
    const picks = [() => openTableSettings(this.router, cfg => {
      this.fourColor = cfg.fourColor !== false;
      this.animation = cfg.animation !== false;
      this.router.toast('设置已保存');
    })];
    // 站起/坐下仅 AI 桌与好友房房主开放：SNG 是固定 2000 筹码的淘汰赛，站起会让
    // 下一手 startHand 因可行动人数不足而 game.over，被误判成终局（且观战者筹码
    // 未清零却拿名次）。好友端同样不开放（权威端不知情）。
    if (!this.sngMode && (this.mode === 'ai' || (this.mode === 'friend' && this.host))) {
      labels.push(this.sittingOut ? '坐下继续打' : '站起观战');
      picks.push(() => this.toggleSitOut());
    }
    if (canRebuy) {
      labels.push('补码到 ' + Math.round(this.buyIn / 100) * 100);
      picks.push(() => this.rebuy());
    }
    labels.push('离开牌桌');
    // 好友房走 beforeBack（保留「确认是否离开」弹窗后 leaveRoom→_exitToHome）；
    // 其余模式（AI/SNG）直接 back 回上一场景（首页 / 等待室）。
    picks.push(() => {
      if (this.mode === 'friend' && !this.destroyed) this.beforeBack();
      else this.router.back();
    });
    openActionList(this.router, labels, idx => {
      const fn = picks[idx];
      if (fn) fn();
    });
  },
  /**
   * 站起 / 坐下。
   * 引擎对 sittingOut 的语义是跨手的「观战」：startHand 不会再给他发牌/轮盲，
   * 牌局进行中站起则在下一次轮到该座位时按弃牌处理（core 里 advance 已兜住，
   * 不会把行动权交给 legalActions 返回 null 的人）。
   */
  toggleSitOut() {
    if (this.sngMode) return;   // SNG 淘汰赛不可站起（口径同步 openSettings）
    if (!this.game || this.remoteMode) return;
    const me = this.game.seatOf(0);
    if (!me) return;
    this.sittingOut = !this.sittingOut;
    me.sittingOut = this.sittingOut;
    if (this.sittingOut && !this.game.result && !me.folded) {
      // 站起即弃牌：手上有注也认赔，不给「站起后白看牌」的口子
      me.folded = true;
      if (this.game.actionSeat === 0) {
        const legal = this.game.legalActions(0);
        if (legal) this._act(0, legal.canCheck ? 'check' : 'fold');
      }
    }
    sfx.play('click');
    this.router.toast(this.sittingOut ? '已站起，本桌继续但你不参与发牌' : '已坐下，下一手开始参与');
    this._saveProgress();
  },
  /** 补码：把筹码补回买入额，并累计本桌买入（结算摘要的盈亏口径）。仅 AI 桌开放 */
  rebuy() {
    if (this.mode !== 'ai') return 0;   // SNG 淘汰赛/好友房不补码（口径同 openSettings.canRebuy）
    if (!this.game || this.remoteMode) return 0;
    const me = this.game.seatOf(0);
    if (!me) return 0;
    const add = Math.max(0, this.buyIn - me.stack);
    if (add <= 0) return 0;
    me.stack += add;
    this.buyTotal = (this.buyTotal || this.buyIn) + add;
    // 补码后如果之前站起着，顺手坐下（没人补了码还站着看）
    if (this.sittingOut) {
      this.sittingOut = false;
      me.sittingOut = false;
    }
    sfx.play('chip');
    this.router.toast('已补码 +' + add);
    this._saveProgress();
    return add;
  },
  /** 快捷聊天（旧版 table 页的快捷语 + 表情）：本地气泡，AI 有一半概率接一句 */
  openChat() {
    const { openActionList } = require('../ui/settings-sheet');
    const PHRASES = ['👍 好牌', '😅 差一点', '😱 运气真好', '😎 稳了', '⏳ 想一下', '🤝 好局'];
    openActionList(this.router, PHRASES, idx => {
      const text = PHRASES[idx];
      if (!text) return;
      this.sendEmote(0, text);
      // AI 桌：随便挑一个在座的对手接一句（纯氛围，不参与决策）
      if (this.mode === 'ai' || this.mode === 'sng') {
        const others = this.game ? this.game.players.filter(p => p.seat !== 0 && !p.folded) : [];
        if (others.length && Math.random() < 0.5) {
          const pick = others[Math.floor(Math.random() * others.length)];
          const reply = ['😏 试试看', '😤 我加', '😐 …', '😂 又来', '🫡 稳'][Math.floor(Math.random() * 5)];
          this._later(() => this.sendEmote(pick.seat, reply), 700);
        }
      }
    });
  },
  /** 显示一条气泡（4 秒后由 update 清理） */
  sendEmote(seat, text) {
    if (!this.bubbles) this.bubbles = [];
    this.bubbles = this.bubbles.filter(b => b.seat !== seat);
    this.bubbles.push({ seat, text, till: Date.now() + 4000 });
    // 收到对手/AI 气泡播轻短「啵」；自己发的不响，且 400ms 限流防连发叠音
    if (seat !== 0) {
      const now = Date.now();
      if (!this._chatSfxAt || now - this._chatSfxAt > 400) {
        this._chatSfxAt = now;
        sfx.play('chat');
      }
    }
  },
  /**
   * 分享本桌战绩。小游戏只能用 wx.shareAppMessage（没有小程序的
   * onShareTimeline 朋友圈 API——这是平台能力差异，不是没做）。
   */
  shareResult() {
    const s = this.summary || this._buildSummary();
    if (!s) return;
    // 三档文案：赢用「赢了 N」、打平用「N 手打平」、亏用「盈亏 N 来一局」。
    // 旧实现 net>=0 一律用赢文案，net=0 时显示「赢了 0 筹码」很别扭。
    const title = s.net > 0
      ? `我在「概率与博弈」赢了 ${s.net} 筹码（${s.hands} 手 · ${s.style}）`
      : (s.net === 0
        ? `「概率与博弈」：${s.hands} 手打平（${s.style}），来一局？`
        : `「概率与博弈」：${s.hands} 手，盈亏 ${s.net}（${s.style}），来一局？`);
    if (typeof wx !== 'undefined' && wx.shareAppMessage) {
      // 不传 imageUrl：空串不是合法图片路径，交给平台用当前画面截图
      wx.shareAppMessage({ title });
      this.router.toast('已唤起分享');
    } else {
      this.router.toast('当前环境不支持分享');
    }
  },
  /** 好友端 mirror 气泡同样显示 */
  _tickBubbles() {
    if (!this.bubbles || !this.bubbles.length) return;
    const now = Date.now();
    this.bubbles = this.bubbles.filter(b => b.till > now);
  }
  });
}

module.exports = { install };
