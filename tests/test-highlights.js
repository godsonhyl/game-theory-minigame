/**
 * 高光判定测试（logic/utils/highlights.js）
 *
 * 用真实引擎造结算态，避免手搓对象掩盖字段语义（evals 的 key 是座位号、
 * result.type 的取值只有 fold/showdown 两种）。
 */
const P = require('../logic/core/poker-core.js');
const HL = require('../logic/utils/highlights');

let pass = 0;
const fails = [];
function ok(c, l) { if (c) pass++; else fails.push(l); }

/** 造一个「已结算」的伪 game：只填判定用到的字段 */
function fake(o) {
  const opt = o || {};
  return {
    handNo: 1,
    result: {
      type: opt.type || 'showdown',
      winners: opt.winners || [],
      awards: [],
      board: [],
      evals: opt.evals || {}
    },
    events: opt.events || []
  };
}

const act = (seat, action) => ({ type: 'action', seat, action, amount: 40 });

/* 皇家同花顺 */
ok(HL.detect(fake({ winners: [0], evals: { 0: { name: '皇家同花顺' } } }), 0) === 'royal_flush',
  '皇家同花顺且赢池 → royal_flush');
ok(HL.detect(fake({ winners: [1], evals: { 0: { name: '皇家同花顺' } } }), 0) === null,
  '皇家同花顺但没赢（分池/被判负）不算高光');

/* 四条 */
ok(HL.detect(fake({ winners: [0], evals: { 0: { name: '四条' } } }), 0) === 'quads', '四条赢池 → quads');
ok(HL.detect(fake({ winners: [0], evals: { 0: { name: '葫芦' } } }), 0) === null, '葫芦不算高光（门槛要够高）');

/* 连胜 */
ok(HL.detect(fake({ winners: [0], evals: { 0: { name: '一对' } } }), 0, { streak: 5 }) === 'streak5',
  '连胜满 5 手 → streak5');
ok(HL.detect(fake({ winners: [0], evals: { 0: { name: '一对' } } }), 0, { streak: 4 }) === null,
  '连胜 4 手不触发（阈值 5）');
ok(HL.label('streak5', 6) === '连胜 6 手', '连胜文案带实际手数');

/* 诈唬成功：我加注 → 全场弃牌 */
const bluffEvents = [
  { type: 'hand_start', seat: -1 },
  act(1, 'call'),
  act(0, 'raise'),
  { type: 'hand_end', winners: [0] }
];
ok(HL.detect(fake({ type: 'fold', winners: [0], events: bluffEvents }), 0) === 'bluff_success',
  '加注后全场弃牌 → bluff_success');

/* 我没主动下注、靠对手弃牌拿下 → 不算诈唬 */
const passiveEvents = [
  { type: 'hand_start', seat: -1 },
  act(1, 'check'),
  act(0, 'check'),
  act(1, 'fold')
];
ok(HL.detect(fake({ type: 'fold', winners: [0], events: passiveEvents }), 0) === null,
  '没主动下注的弃牌获胜不算诈唬');

/* 摊牌赢（非弃牌）即使我有下注也不算诈唬 */
ok(HL.detect(fake({ type: 'showdown', winners: [0], evals: { 0: { name: '两对' } }, events: bluffEvents }), 0) === null,
  '摊牌赢不算诈唬');

/* 只看本手事件：上一手的加注不能冒充本手诈唬 */
const staleEvents = [
  act(0, 'raise'),                       // 上一手（hand_start 之前）
  { type: 'hand_start', seat: -1 },
  act(1, 'fold')
];
ok(HL.detect(fake({ type: 'fold', winners: [0], events: staleEvents }), 0) === null,
  '上一手的加注不算本手诈唬（按 hand_start 截断）');

/* SNG 夺冠 */
ok(HL.detect(fake({ winners: [0], evals: { 0: { name: '一对' } } }), 0, { sngWin: true }) === 'sng_win',
  'SNG 夺冠 → sng_win');
ok(HL.detect(fake({ winners: [0], evals: { 0: { name: '四条' } } }), 0, { sngWin: true }) === 'quads',
  '同手既是四条又夺冠 → 牌力优先');

/* 一手只出一条：四条 + 连胜 5 */
ok(HL.detect(fake({ winners: [0], evals: { 0: { name: '四条' } } }), 0, { streak: 9 }) === 'quads',
  '同手多条命中时只出一条（牌力优先于连胜）');

/* 空输入 */
ok(HL.detect(null, 0) === null, '空 game → null');
ok(HL.detect({ players: [] }, 0) === null, '没有 result → null');
ok(HL.label('royal_flush') === '皇家同花顺', '文案表覆盖已知类型');
ok(HL.label('unknown') === '高光时刻', '未知类型回落通用文案');

/* 真实引擎兜底：一手正常牌局不应误判成高光 */
const g = P.createGame({
  players: [
    { id: 'me', name: '我', seat: 0, stack: 1000, isHuman: true },
    { id: 'b1', name: 'AI', seat: 1, stack: 1000, isHuman: false }
  ],
  sb: 10, bb: 20, dealerSeat: 0, seed: 'hl-test'
});
g.startHand();
const legal = g.legalActions(g.actionSeat);
ok(!!legal, '真实引擎能开手并给出合法动作');
ok(HL.detect(g, 0) === null, '进行中的牌局（无 result）不判定高光');

console.log('='.repeat(52));
if (fails.length === 0) {
  console.log('高光判定测试全部通过：' + pass + ' 项断言 ✓');
  console.log('='.repeat(52) + '\n');
  process.exit(0);
} else {
  console.log('通过 ' + pass + ' 项，失败 ' + fails.length + ' 项：\n');
  fails.forEach((f, i) => console.log('  ' + (i + 1) + '. ' + f));
  process.exit(1);
}
