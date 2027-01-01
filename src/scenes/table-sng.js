'use strict';

/**
 * SNG 淘汰、名次、涨盲与局级收尾（TableScene.prototype 注入）
 * 纯方法迁移自 table.js，行为逐字保持一致；由 table.js 末尾 install() 挂载。
 */
const sfx = require('../../logic/utils/sfx');
const progressStore = require('../../logic/utils/progress-store');
const highlights = require('../../logic/utils/highlights');
const highlightStore = require('../../logic/utils/highlight-store');
const sngStore = require('../../logic/utils/sng-store');
const { SNG_BLIND_CAP_BB, sngBlindBb } = require('./table-constants');

function install(TableScene) {
  Object.assign(TableScene.prototype, {
  /**
   * SNG 赛制状态恢复（startGame 之后调用）。
   * startGame 开头会把 sngPlaces/sngNextPlace/sngPlacement 重置回初始值，
   * 所以这些字段必须在 startGame 之后覆盖回来。sngBlindAt 按存档的剩余
   * 涨盲毫秒数反推：存档时刻 = sngBlindAt + blindSec*1000 - sngBlindLeftMs。
   *
   * 已淘汰座位的 sngPlaces 必须恢复，否则 _startHand → _sngDetectEliminations
   * 会在 startHand 里把 stack<=0 的座位按「sngNextPlace = players.length」重新
   * 记一遍名次（名次倒着发），覆盖掉存档里的真实淘汰顺序。恢复后 sngNextPlace
   * 已落在已淘汰名次的下界，_sngDetectEliminations 对已记名次的座位跳过，
   * 不会重复记。
   */
  _applyRestoreSng(restore) {
    if (!this.sngMode || !restore) return;
    if (restore.sngPlaces && typeof restore.sngPlaces === 'object') {
      this.sngPlaces = Object.assign({}, restore.sngPlaces);
    }
    if (Number(restore.sngNextPlace) > 0) this.sngNextPlace = Number(restore.sngNextPlace);
    const lv = Number(restore.sngBlindLevel);
    if (lv > 0) this.sngBlindLevel = lv;
    // startGame 在 _applyRestoreSng 之前跑，会把盲注复位到 level 0（10/20）。
    // 这里按恢复出的 blindLevel 重新装回盲注额（含引擎 sb/bb），否则「继续」进桌后
    // 盲注退回起始级、下一次涨盲却按 level+1 跳级，与存档分叉。
    if (this.sngMode) {
      this.bb = sngBlindBb(this.sngBlindLevel);
      this.sb = Math.round(this.bb / 2);
      if (this.game) { this.game.sb = this.sb; this.game.bb = this.bb; }
    }
    if (this.sngPlaces[0] != null) this.sngPlacement = this.sngPlaces[0];
    const leftMs = Math.max(0, Number(restore.sngBlindLeftMs) || 0);
    if (this.blindSec > 0) {
      // 反推 sngBlindAt 使得下一次到点 ≈ 现在加上剩余时长
      this.sngBlindAt = Date.now() - (this.blindSec * 1000 - leftMs);
    }
  },
  /**
   * SNG 淘汰记账：遍历座位，对筹码归零且尚未记名次者按 sngNextPlace 从末位倒推
   * 记名次（每淘汰一人播 eliminate 音色 + toast）。纯记账、幂等，不触发终局收尾；
   * 供 _sngDetectEliminations 与 _sngCheckFinalize 共用。
   *
   * 为什么终局收尾前也要先调它：终局手的手结束路径（_onHandEnd → _sngCheckFinalize）
   * 不经过 startHand 的淘汰检测，若只遍历存活者补名次，刚输光的座位 sngPlaces 为空
   * → 结算单兜底成第 1 名、唯一幸存者反被按 sngNextPlace 分到倒数名次（名次倒置）。
   */
  _sngRecordEliminations() {
    if (!this.sngMode || !this.game) return 0;
    let recorded = 0;
    this.game.players.forEach(p => {
      if (p.seat === undefined) return;
      if (p.stack <= 0 && this.sngPlaces[p.seat] === undefined) {
        // 新淘汰者：记当前名次（从末位倒推，下限 2——第 1 名只属于唯一幸存者）。
        const place = Math.max(2, this.sngNextPlace > 0 ? this.sngNextPlace-- : 2);
        this.sngPlaces[p.seat] = place;
        recorded++;
        if (this._restoringSng) return;   // 恢复期间静默记账：不播音效/不弹 toast（forEach 回调返回）
        sfx.play('eliminate');
        // 0.8.4：权威端被淘汰后仍建议留桌主持，但离场不再等于结束整桌——
        // 有在线真人好友时由服务端迁移权威继续打到倒计时（纯 AI 桌才收尾）。
        if (this.host && p.seat === 0) {
          this.router.toast('你已被淘汰（第' + place + '名）· 请留桌主持，离场交由好友接替');
        } else {
          this.router.toast((p.name || ('座位' + p.seat)) + ' 被淘汰（第' + place + '名）');
        }
      }
    });
    return recorded;
  },
  /**
   * SNG 淘汰检测：startHand 成功后由 _startHand 调用（引擎已把 stack<=0 座位标
   * folded），先记账再判终局（存活 <=1 由 _sngCheckFinalize 收尾夺冠）。
   * 仅在 mode==='sng' 且本机权威端（非 remoteMode）调用；startGame 前不调。
   */
  _sngDetectEliminations() {
    if (!this.sngMode || !this.game || this.remoteMode) return;
    this._sngRecordEliminations();
    this._sngCheckFinalize();
  },
  /**
   * SNG 终局检测：存活者（stack>0）<=1 时收尾夺冠。
   * 顺序：① 先补记筹码归零但未记名次的座位（终局手的输光者）；② 再给存活者按
   * 筹码降序分配剩余名次（唯一幸存者拿 1）；③ 我的名次写进 sngPlacement；
   * ④ 我夺冠时播 champion + 落 sng_win 高光；⑤ 置 _sngEnding 并收尾结算。
   *
   * 幂等守卫 _sngEnding 放在最前（而非旧实现那样在 champion/高光之后）：终局后
   * 任何重复调用都不再重播 champion、不重复入档 sng_win 高光。
   */
  _sngCheckFinalize() {
    if (!this.sngMode || !this.game || this.remoteMode) return;
    if (this._sngEnding) return;   // 已进入终局收尾，幂等
    // 恢复过程中（名次表尚未由 _applyRestoreSng 装回）不判终局：startGame 的
    // sngNextPlace 已被重置为初始值，此刻终局分配名次会用错号。恢复结束后 onEnter 再补判。
    if (this._restoringSng) return;
    // 先补记终局手输光者：不先记的话唯一幸存者会被分到倒数名次（见 _sngRecordEliminations）。
    this._sngRecordEliminations();
    const alive = this.game.players.filter(p => p.stack > 0);
    if (alive.length > 1) return;   // 尚未终局，不写 sngPlacement
    // 收尾：补齐未被淘汰检测记到的存活者名次（冠军=1，依此类推），按筹码降序分配。
    const survivors = alive.slice().sort((a, b) => b.stack - a.stack);
    let nextPlace = this.sngNextPlace > 0 ? this.sngNextPlace : 1;
    survivors.forEach(p => {
      if (this.sngPlaces[p.seat] === undefined) {
        const place = Math.max(1, nextPlace);
        this.sngPlaces[p.seat] = place;
        if (place > 1 && nextPlace > 1) nextPlace--;
      }
    });
    this.sngNextPlace = Math.max(1, nextPlace);
    // 我的名次：sngPlaces[0]（我=seat 0）——补记后必已写入（输光=淘汰名次，存活=分配名次）
    this.sngPlacement = this.sngPlaces[0] != null ? this.sngPlaces[0] : 1;
    // 我夺冠：播 champion + 落 sng_win 高光（幂等，失败 try/catch 忽略）。
    // 一手只存一条高光：若 _onHandEnd 已因本手牌力（四条/连胜/或 sngWin=true
    // 落过 sng_win）入档，_highlightHandNo === game.handNo，这里跳过重复入档，
    // 并保留 _onHandEnd 设的 this.highlight（四条等牌力高光不被 sng_win 覆盖）。
    if (this.sngPlacement === 1) {
      sfx.play('champion');
      try {
        if (this._highlightHandNo !== this.game.handNo) {
          highlightStore.addHighlight(this.game, 0, this.mode, 'sng_win', this.winStreak);
          this._highlightHandNo = this.game.handNo;
          this.highlight = { type: 'sng_win', text: highlights.label('sng_win', this.winStreak) };
        }
        // 本手已存过（四条/连胜/sng_win）：保留 _onHandEnd 设的 highlight，不覆盖
      } catch (e) { /* 高光是锦上添花，不影响结算 */ }
    }
    this._sngEnding = true;
    this._onMatchEnd();
  },
  /**
   * SNG 涨盲封顶：直接取级别表末级大盲（320）。
   * 旧口径 = max(初始bb, min(初始bb×16, buyIn/2))，起点 15/30 时封顶 480；
   * 0.8.2 起始改 10/20（100BB）、保持每级 ×2 翻倍，5 级到 160/320，
   * 封顶由 SNG_BLIND_CAP_BB 单一来源给出，避免「级别表」与「封顶公式」两套口径打架。
   */
  sngBlindCap() {
    return SNG_BLIND_CAP_BB;
  },
  /**
   * SNG 名次兜底补齐：极端收尾路径（startHand 失败 / 站起致开局人数不足等）下
   * 仍有未记名次的座位时，按当前筹码降序从 sngNextPlace 分配剩余名次。正常终局
   * 所有座位已在 _sngCheckFinalize 记完，本函数为空操作。保证结算单名次不重复。
   */
  _sngFillMissingPlaces() {
    if (!this.sngMode || !this.game) return;
    const unplaced = this.game.players
      .filter(p => p.seat !== undefined && this.sngPlaces[p.seat] === undefined)
      .sort((a, b) => b.stack - a.stack);
    if (!unplaced.length) return;
    let nextPlace = this.sngNextPlace > 0 ? this.sngNextPlace : unplaced.length;
    unplaced.forEach(p => {
      this.sngPlaces[p.seat] = Math.max(1, nextPlace);
      if (nextPlace > 1) nextPlace--;
    });
    this.sngNextPlace = Math.max(1, nextPlace);
  },
  _onMatchEnd() {
    // 幂等：已生成 summary 则不重复（restart 后 summary=null 才可再次触发）。
    if (this.phase === 'result' && this.summary) return;
    // 清掉本局残留的 AI 调度与「下一手」定时器：结算面板要静态展示到玩家操作。
    // timers 数组保留对应 id 不影响（_clearTimers 会一并清，这里只单独清槽位指针）。
    if (this.aiTimer) { clearTimeout(this.aiTimer); this.aiTimer = null; }
    if (this.nextTimer) { clearTimeout(this.nextTimer); this.nextTimer = null; }
    this.nextHandAt = 0;
    this.phase = 'result';
    // SNG：先兜底补齐未记名次座位（极端路径：startHand 失败 / 站起致开局人数不足），
    // 并把我的名次从 sngPlaces 回填 sngPlacement，再生成 summary——否则摘要里的
    // placement 会取到兜底 1，与结算单/存档口径不一致。
    if (this.sngMode && this.game) {
      this._sngFillMissingPlaces();
      if (this.sngPlaces[0] != null) this.sngPlacement = this.sngPlaces[0];
    }
    this.sngPlacement = this.sngPlacement || 1;
    this.summary = this._buildSummary();
    // SNG 结算单落本地存档（幂等：_sngSaved 标记，restart 复位）。
    // 记录结构与 profile.js（战绩页「最近 SNG」）兼容，含 legacy 字段供复盘页回看。
    if (this.sngMode && !this._sngSaved && this.game) {
      const g = this.game;
      const myPlace = this.sngPlacement;
      const meP = g.seatOf(0);
      const myStack = meP ? meP.stack : 0;
      const myNet = myStack - this.buyIn;
      const rows = g.players.map(p => ({
        seat: p.seat,
        name: p.name,
        place: this.sngPlaces[p.seat] != null ? this.sngPlaces[p.seat] : 1,
        placeText: '第 ' + (this.sngPlaces[p.seat] != null ? this.sngPlaces[p.seat] : 1) + ' 名',
        buyIn: this.buyIn,
        stack: p.stack,
        net: p.stack - this.buyIn,
        isMe: p.seat === 0,
        left: false
      })).sort((a, b) => a.place - b.place);   // 名次升序：冠军在前
      if (rows.length) {
        try {
          sngStore.save({
            id: 'sng-' + Date.now(),
            ts: Date.now(),
            mode: 'sng',
            handNo: g.handNo,
            title: myPlace === 1 ? 'SNG 结束 · 恭喜夺冠！' : 'SNG 结束 · 淘汰赛结算',
            sub: '共 ' + g.handNo + ' 手 · 按淘汰顺序排名',
            rows,
            myPlace,
            myPlaceText: '第 ' + myPlace + ' 名',
            myNet,
            myNetText: (myNet >= 0 ? '+' : '') + myNet,
            myBuyIn: this.buyIn,
            myStack,
            me: { placement: myPlace, startStack: this.buyIn, endStack: myStack }
          });
          this._sngSaved = true;
        } catch (e) { /* 本地存档失败静默降级，不影响结算 */ }
      }
    }
    progressStore.clear();   // 一局打完，没有「继续」可言
  }
  });
}

module.exports = { install };
