/**
 * 每日一题 / 局面挑战题库（纯客户端，教学非对局）
 *
 * 定位：给玩家一个「指定街的局面 + 跟/弃二选一」的练习题，揭示胜率与赔率。
 * 纯教学——不是实时对局辅助（advise 那种合规硬约束的「行动建议」），而是
 * 事后静态局面教学，胜率/赔率输出无合规风险（不是对局中给建议）。
 *
 * 数据源与边界（设计批③硬约束）：
 * - 纯本地：题库硬编码在本文件，无云端表、无新 wx API、无新隐私权限、无新合规面、不接 LLM。
 * - 不碰引擎双副本：只用引擎的 quickEquity 算胜率（只读函数），不改引擎。
 * - 按日期 key 取当天题、循环（题库 < 一年天数则按 modulo 循环），同一天同题。
 * - 题结构：{ id, dateKey, title, desc, setup:{myHole,board,pot,toCall,stack,
 *   currentBet,numActive,street}, answer:{action,reason}, minEquity }。
 *
 * 局面用「半成品 game」呈现：puzzle 页用 P.createGame 建空壳后手动设 board/
 * players[].hole/currentBet/pot，跳过 startHand 直入指定街（game 对象字段都是
 * 普通属性可外部赋值）。胜率用 quickEquity(hole,board,opponents,iters) 算
 * （不走 advise——advise 需完整 game 对象且含合规门槛），赔率 potOdds =
 * toCall/(pot+toCall)（同 advise 口径）。
 */

/** 题库（硬编码）。每题给一个 dateKey 占位串，实际按「一年中的第几天」取。 */
const PUZZLES = [
  {
    id: 'p1',
    title: '顶对 vs 湿牌面',
    desc: '你拿着 A♠K♥，翻牌 Q♠J♠2♣，你顶对带顶踢，但牌面有顺子+同花听牌的可能。对手全下，你要跟吗？',
    setup: {
      myHole: [48, 47],      // A♠ K♥
      board: [40, 36, 1],    // Q♠ J♠ 2♣
      pot: 200, toCall: 200, stack: 800,
      currentBet: 400, numActive: 2, street: 'flop',
      opponents: 1
    },
    answer: { action: 'fold', reason: '顶对顶踢很强，但 Q♠J♠2♣ 给对手顺子+同花双听牌。对手全下示强，你只有一对、且可能在听牌被反超。赔率约 33%，顶对胜率难支撑，建议弃牌。' },
    minEquity: 0.50
  },
  {
    id: 'p2',
    title: '同花听牌值不值',
    desc: '你拿着 9♠8♠，翻牌 A♠6♠2♥。你有坚果同花听牌（再来一张♠就成花）。底池 300，对手下注 150，要跟吗？',
    setup: {
      myHole: [28, 24],      // 9♠ 8♠
      board: [48, 16, 3],    // A♠ 6♠ 2♥
      pot: 300, toCall: 150, stack: 600,
      currentBet: 150, numActive: 2, street: 'flop',
      opponents: 1
    },
    answer: { action: 'call', reason: '坚果同花听牌：9 张♠成花（约 35% 翻到河）。赔率 150/(300+150)=33%，胜率约 56%（含后手同花的隐含价值）高于赔率，值得跟注。' },
    minEquity: 0.33
  },
  {
    id: 'p3',
    title: '两对小牌面',
    desc: '你拿着 A♦A♣，翻牌 K♦7♦2♠。你有超对（口袋 AA），但翻牌有 K——对手可能顶对。底池 100，对手下注 80，要跟吗？',
    setup: {
      myHole: [50, 49],      // A♦ A♣
      board: [46, 22, 0],    // K♦ 7♦ 2♠
      pot: 100, toCall: 80, stack: 500,
      currentBet: 80, numActive: 2, street: 'flop',
      opponents: 1
    },
    answer: { action: 'call', reason: '口袋 AA 是翻前最强牌，翻牌出 K 后仍是超对（KK 才顶你）。赔率 80/180=44%，AA 对随机范围胜率约 88%，胜率远超赔率。可以跟，甚至可考虑加注试探对手强度。' },
    minEquity: 0.60
  },
  {
    id: 'p4',
    title: '顺子听牌的犹豫',
    desc: '你拿着 J♣T♣，翻牌 9♦8♠2♥。你有开路顺子听牌（Q 或 7 成顺）。底池 240，对手下注 120，要跟吗？',
    setup: {
      myHole: [37, 33],      // J♣ T♣
      board: [30, 24, 3],    // 9♦ 8♠ 2♥
      pot: 240, toCall: 120, stack: 400,
      currentBet: 120, numActive: 2, street: 'flop',
      opponents: 1
    },
    answer: { action: 'call', reason: '开路顺子听牌：8 张牌成顺（4 张 Q + 4 张 7，约 32% 翻到河）。赔率 120/360=33%，胜率约 55%（含两对/三条后手）高于赔率，边缘但值得跟注。' },
    minEquity: 0.30
  },
  {
    id: 'p5',
    title: '河牌面对三连牌面',
    desc: '你拿着 K♠Q♠，翻牌转牌 A♥K♦4♠9♣。你有顶对 K 但牌面 A 出现了，对手全程领打。河牌前对手全下，要跟吗？',
    setup: {
      myHole: [44, 40],      // K♠ Q♠
      board: [51, 46, 8, 29], // A♥ K♦ 4♠ 9♣
      pot: 500, toCall: 300, stack: 300,
      currentBet: 300, numActive: 2, street: 'turn',
      opponents: 1
    },
    answer: { action: 'call', reason: '你顶对 K 踢 Q 在转牌胜率约 80%（对手若只有顶对 A 踢小牌或听牌未中）。赔率 300/800=37%，胜率远超。注意——若对手范围里含两对/三条则需重新评估，但纯按赔率+胜率，顶对 K 值得跟。' },
    minEquity: 0.45
  },
  {
    id: 'p6',
    title: '同花成牌的加注',
    desc: '你拿着 5♥6♥，翻牌 2♥7♥9♥。你成花了！对手下注 100，底池 200。你该怎么打？',
    setup: {
      myHole: [15, 19],     // 5♥ 6♥
      board: [3, 23, 31],   // 2♥ 7♥ 9♥
      pot: 200, toCall: 100, stack: 700,
      currentBet: 100, numActive: 2, street: 'flop',
      opponents: 1
    },
    answer: { action: 'raise', reason: '你已成坚果同花（5♥6♥ 连花，9♥ 是当前最高花）。胜率约 88%，对手主动下注示有牌，加注可扩大底池从强牌上多赢。注意对手若有更高同花听牌（A♥x）需提防，但成花后主动加注扩大价值是对的。' },
    minEquity: 0.75
  },
  {
    id: 'p7',
    title: '口袋对的小心',
    desc: '你拿着 8♠8♣，翻牌 A♠K♥7♦。翻前你加注被跟，翻牌出两张大牌。对手过牌给你，你该下注还是过牌？',
    setup: {
      myHole: [24, 25],     // 8♠ 8♣
      board: [48, 47, 22],  // A♠ K♥ 7♦
      pot: 180, toCall: 0, stack: 500,
      currentBet: 0, numActive: 2, street: 'flop',
      opponents: 1
    },
    answer: { action: 'check', reason: '口袋 88 在 A K 7 牌面上是中 pocket，两张大牌出现后你的对子很脆弱——对手跟了翻前加注，范围里 A/K 不少。胜率约 65%但被加注后难应对。过牌控池（control pot），看一张免费转牌，避免陷入两难。控池是小对子的标准打法。' },
    minEquity: 0.40
  },
  {
    id: 'p8',
    title: '高牌赔率的诱惑',
    desc: '你拿着 A♠Q♠，翻牌 9♦7♣4♥。你完全没中，只有 A 高。对手下注 50，底池 100。要跟吗？',
    setup: {
      myHole: [48, 40],     // A♠ Q♠
      board: [30, 21, 11], // 9♦ 7♣ 4♥
      pot: 100, toCall: 50, stack: 400,
      currentBet: 50, numActive: 2, street: 'flop',
      opponents: 1
    },
    answer: { action: 'fold', reason: 'A 高在 9 7 4 牌面上没有成手，胜率约 52%但改善到顶对后还可能被反超（对手范围里两对/三条）。赔率 50/150=33%，A 高面对对手下注范围胜率不够稳。弃牌，别拿高牌硬接。' },
    minEquity: 0.33
  },

  /**
   * ↓ 以下是「非跟注/弃牌」题型（批 4-2 补齐）：过牌 vs 下注、加注 vs 跟注。
   * 题面用 options 显式声明可选项，答案必须是其中之一；没有 options 的题
   * 默认按老口径给「跟注 / 弃牌」两个按钮（向后兼容 p1~p8）。
   * 胜率数字均来自 P.quickEquity 实测（4000 次模拟）。
   */
  {
    id: 'p9',
    title: '免费看牌还是开火？',
    desc: '你拿着 A♠K♠，翻牌 T♠9♦4♠。你手里是同花听牌 + 卡顺，两张高牌也可能是补牌。对手过牌到你这，底池 120，无需跟注。过牌还是下注？',
    setup: {
      myHole: [48, 44],     // A♠ K♠
      board: [32, 30, 8],   // T♠ 9♦ 4♠
      pot: 120, toCall: 0, stack: 900,
      currentBet: 0, numActive: 2, street: 'flop',
      opponents: 1
    },
    options: [
      { action: 'check', label: '过牌' },
      { action: 'bet', label: '下注 60' }
    ],
    // 实测胜率 71%，远超「免费看牌」的保底收益：这手有 15 张补牌，
    // 属于「听牌 + 摊牌价值」双重强牌，过牌等于放弃主动权与弃牌率收益。
    answer: { action: 'bet', reason: '实测胜率约 71%（同花听牌 9 张 + 卡顺 3 张 + A/K 高牌），对手过牌通常意味着偏弱。下注 60 有两条赢法：直接拿下 120 底池，或被跟注后用 15 张补牌继续提升。过牌把主动权白白送回去。' },
    minEquity: 0.71
  },
  {
    id: 'p10',
    title: '河牌坚果要不要价值下注',
    desc: '你拿着 K♠J♠，牌面 Q♠T♠2♠8♦3♣。你手里是同花（K 高），而且已经到河牌、没有后续补牌风险。底池 240，对手过牌。过牌还是下注？',
    setup: {
      myHole: [44, 36],      // K♠ J♠
      board: [40, 32, 0, 26, 5], // Q♠ T♠ 2♠ 8♦ 3♣
      pot: 240, toCall: 0, stack: 900,
      currentBet: 0, numActive: 2, street: 'river',
      opponents: 1
    },
    options: [
      { action: 'check', label: '过牌' },
      { action: 'bet', label: '下注 160' }
    ],
    // 坚果同花（K 高，A♠ 在对手手里才输），河牌无后续风险：过牌是纯亏 EV。
    answer: { action: 'bet', reason: '同类牌面实测胜率 99%：你手里是同花坚果级别（只有 A♠ 能压你），河牌已无补牌风险。对手过牌多半是中等成手，下注 160（约 2/3 池）能被 Q 对/两对/小同花跟注，直接亮牌只赢下已有底池。价值下注是这里唯一正确的选择。' },
    minEquity: 0.95
  },
  {
    id: 'p11',
    title: '翻前垃圾牌要不要入池',
    desc: '你在中位拿到 7♣2♦——德扑里公认最差的起手牌之一。前面都弃牌，底池只有盲注 30，轮到你行动。加注入池还是直接弃牌？',
    setup: {
      myHole: [21, 2],      // 7♣ 2♦
      board: [],
      pot: 30, toCall: 20, stack: 1000,
      currentBet: 20, numActive: 2, street: 'preflop',
      opponents: 1
    },
    options: [
      { action: 'fold', label: '弃牌' },
      { action: 'raise', label: '加注 60' }
    ],
    // 72o 对随机手实测仅 35%，且两张牌完全不连着、不成花、不为同色
    answer: { action: 'fold', reason: '72o 对一手随机牌的实测胜率只有 35%，且它几乎不可能改善成强牌（不连张、不同花、没有高牌价值）。中位加注等于用最差的牌偷盲，被跟注后翻后基本只能弃牌。这种牌唯一正确的动作是弃牌——省下的每个大盲都是赢来的。' },
    minEquity: 0.35
  },
  {
    id: 'p12',
    title: '超对面对下注：跟还是加',
    desc: '你拿着 Q♠Q♥，翻牌 2♣7♦9♥——干燥的低牌面，你手里是超对。底池 200，对手下注 100。跟注还是加注？',
    setup: {
      myHole: [40, 43],     // Q♠ Q♥
      board: [1, 22, 31],   // 2♣ 7♦ 9♥
      pot: 200, toCall: 100, stack: 900,
      currentBet: 100, numActive: 2, street: 'flop',
      opponents: 1
    },
    options: [
      { action: 'call', label: '跟注' },
      { action: 'raise', label: '加注 300' }
    ],
    // 超对在干燥面实测 81%，远高于 33% 的底池赔率；且牌面几乎无听牌，
    // 对手的下注范围里大量是 9 对/7 对/听牌，正是加注拿价值的最佳时机。
    answer: { action: 'raise', reason: '超对在 2♣7♦9♥ 这种干燥面的实测胜率约 81%，而底池赔率只有 33%。牌面几乎没有成顺成花的听牌，对手下注范围多是 9 对、7 对、A 高连续下注——这些牌都会跟你的加注。加注 300 既能立刻拿价值，也能把听牌的价格抬高。' },
    minEquity: 0.81
  }
];

/** 动作中文名（题面选项与答案解析共用） */
const ACTION_LABEL = {
  call: '跟注', fold: '弃牌', check: '过牌', bet: '下注', raise: '加注', allin: '全下'
};

/** 取一道题的可选项：显式 options 优先，缺省回落「跟注 / 弃牌」（兼容老题） */
function optionsOf(puzzle) {
  const p = puzzle || {};
  if (Array.isArray(p.options) && p.options.length) return p.options;
  return [
    { action: 'call', label: ACTION_LABEL.call },
    { action: 'fold', label: ACTION_LABEL.fold }
  ];
}

/** 动作 → 中文（答案解析展示用） */
function actionLabel(action) {
  return ACTION_LABEL[action] || action || '';
}

/** 按日期取当天题：一年中第几天 % 题库长度 → 循环。同一天返回同一题。 */
function puzzleForDate(d) {
  const date = d instanceof Date ? d : new Date();
  // 一年中的第几天（0-based）作为 key
  const start = new Date(date.getFullYear(), 0, 0);
  const diff = date - start;
  const dayOfYear = Math.floor(diff / 86400000);
  return PUZZLES[dayOfYear % PUZZLES.length];
}

/** 按 id 取题（puzzle 页 onLoad 定位 / 跳特定题用）。 */
function findById(id) {
  return PUZZLES.filter(p => p.id === id)[0] || null;
}

/**
 * 从高光存档构造「真人局」题目（批⑧）
 *
 * 把玩家自己打出的高光回放成一道「你当时在这里，怎么打？」的题——遍历高光记录的
 * events 流，定位「我方第一个非 blind 的 action 前」的决策点快照（手牌/公共牌/底池/
 * 要跟额度），用 quickEquity 算参考胜率，按胜率 vs 赔率给推荐动作。
 *
 * 设计要点（与 replay.js buildStreets / style-analyzer 同源约束）：
 * - 引擎 action 事件 emit 时**不带 street 字段**，必须靠 type:'street' 事件跟踪
 *   curStreet（与 replay.js buildStreets / style-analyzer.analyze 完全同法）。
 * - 高光可能翻前只有 blind（我方是大盲免费看过），此时翻前无我方决策点——遍历不限街，
 *   找「第一个非 blind 的我方 action 前」的快照；若该 action 在翻后，board 已有牌，
 *   quickEquity 仍能正常算。
 * - toCall 反算：currentBet（到该街为止的最高单注）- 我方已投（myBet，按 action amount
 *   累加，blind 计入）。与 replay-store buildStreets 累加口径一致（已有先例）。
 * - 零引擎依赖：quickEquityFn / rng 由调用方（puzzle.js）注入，本文件不 require
 *   poker-core，保持 puzzles.js 零引擎依赖（教学数据模块的纯粹性）。
 * - 无法构造（我方从未非 blind 行动 / events 缺失）返回 null。
 *
 * @param rec 高光存档记录（highlightStore.findByDate 返回值）
 * @param quickEquityFn 引擎 quickEquity（只读），签名 (hole,board,opponents,iters,rng)
 * @param rng 引擎 RNG（P.createRng()）
 * @returns 题对象（含 fromHighlight:true,date 标记）或 null
 */
function fromHighlight(rec, quickEquityFn, rng) {
  if (!rec || !rec.events || !rec.events.length) return null;
  const mySeat = rec.mySeat;
  let curStreet = 'preflop';
  let board = [];
  let pot = 0;
  let currentBet = 0;          // 到该街为止的最高单注（用于反算 toCall）
  let myBet = 0;               // 我方已投（盲注 + 主动投）

  for (let i = 0; i < rec.events.length; i++) {
    const e = rec.events[i];
    if (!e) continue;
    // 跟踪当前街（action 事件无 street，靠 street 事件推进）
    if (e.type === 'street') {
      curStreet = e.street;
      // 新街开始时重置 currentBet/myBet（与引擎每街重置 currentBet 同口径）
      currentBet = 0;
      myBet = 0;
      continue;
    }
    if (e.type === 'deal') {
      (e.cards || []).forEach(c => { if (board.indexOf(c) < 0) board.push(c); });
      continue;
    }
    if (e.type !== 'action') continue;
    const amt = Number(e.amount) || 0;

    // 找到「我方第一个非 blind 的 action」前的快照作为决策点
    if (e.seat === mySeat && e.action !== 'blind') {
      const toCall = Math.max(0, currentBet - myBet);
      // 估算我方剩余筹码：高光存档有 players[].endStack，但那是结算后；近似用 setup 口径
      // 高光 rec 无 startStack 字段，用 rec.players[mySeat].endStack + 本手已投作近似兜底
      const myPlayer = (rec.players || []).filter(p => p.seat === mySeat)[0] || {};
      const stack = (myPlayer.endStack || 0) + myBet + amt;
      // 活跃人数：到该决策点为止仍在本手的人数（粗算——有非 fold action 的不同 seat 数 + 我方）
      const seen = {};
      let activeSeats = 0;
      for (let j = 0; j <= i; j++) {
        const a = rec.events[j];
        if (a && a.type === 'action' && a.action !== 'fold' && a.action !== 'blind' && a.seat !== undefined) {
          if (!seen[a.seat]) { seen[a.seat] = 1; activeSeats++; }
        }
      }
      // 至少含我方
      if (!seen[mySeat]) activeSeats++;
      const numActive = Math.max(2, activeSeats);
      const opponents = Math.max(1, numActive - 1);

      const eq = quickEquityFn(rec.myHole, board, opponents, 1200, rng);
      const potOdds = toCall > 0 ? toCall / (pot + toCall) : 0;

      // 推荐动作：胜率 > 赔率+0.06 → call（胜率高于赔率值得跟）；toCall=0 → check；否则 fold
      let action = 'fold', reason;
      const eqPct = Math.round(eq.equity * 100);
      const oddsPct = Math.round(potOdds * 100);
      if (toCall === 0) {
        action = 'check';
        reason = '无需跟注，可免费看牌（过牌控制节奏）';
      } else if (eq.equity > potOdds + 0.06) {
        action = 'call';
        reason = '胜率 ' + eqPct + '% 高于赔率 ' + oddsPct + '%，值得跟注';
      } else {
        action = 'fold';
        reason = '胜率 ' + eqPct + '% 低于赔率 ' + oddsPct + '%，建议弃牌';
      }

      return {
        id: 'hl-' + rec.date,
        title: '真人局回放 · 第' + rec.handNo + '手',
        desc: '这是你自己打出的一手高光。当时手持 ' + _holeStr(rec.myHole) +
              '，公共牌 ' + _boardStr(board) + '，底池 ' + pot + '，要跟 ' + toCall + '。你怎么打？',
        setup: {
          myHole: rec.myHole,
          board: board,
          pot: pot,
          toCall: toCall,
          stack: stack,
          currentBet: currentBet,
          numActive: numActive,
          street: curStreet,
          opponents: opponents
        },
        answer: { action: action, reason: reason },
        // 无跟注额的决策点（toCall=0）答案是 check：给「过牌 / 下注」两个按钮，
        // 否则默认的「跟注 / 弃牌」里根本没有正确答案
        options: action === 'check'
          ? [{ action: 'check', label: '过牌' }, { action: 'bet', label: '下注' }]
          : null,
        minEquity: eq.equity,
        fromHighlight: true,
        date: rec.date
      };
    }

    // 累积 pot / currentBet / myBet（在该 action 之后，供下一个决策点用）
    pot += amt;
    if (e.action !== 'fold') {
      // raise/call/allin 按「本轮总投」口径累加到 currentBet（与引擎 currentBet 近似）
      if (amt > currentBet) currentBet = amt;
    }
    if (e.seat === mySeat) myBet += amt;
  }
  return null;
}

/** 底牌转可读串（如「A♠ K♥」）——解码依赖 RANK_DISPLAY/SUIT_CHARS。 */
function _holeStr(hole) {
  if (!hole || !hole.length) return '—';
  return hole.map(_cardStr).join(' ');
}

/** 公共牌转可读串。 */
function _boardStr(board) {
  if (!board || !board.length) return '无';
  return board.map(_cardStr).join(' ');
}

/** 单张牌转可读串（RANK_DISPLAY 机读 + 花色字符）。纯算术，无引擎依赖。 */
function _cardStr(id) {
  if (id == null) return '?';
  const r = id >> 2, s = id & 3;     // 位运算口径，括号由优先级保证（>> & 低于赋值但此处独立）
  const RANK_DISPLAY = ['2','3','4','5','6','7','8','9','T','J','Q','K','A'];
  const SUIT_CHARS = ['♠','♣','♦','♥'];
  return (RANK_DISPLAY[r] || '?') + (SUIT_CHARS[s] || '?');
}

module.exports = { PUZZLES, puzzleForDate, findById, fromHighlight, optionsOf, actionLabel, ACTION_LABEL };
