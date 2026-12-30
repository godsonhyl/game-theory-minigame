/**
 * 对手读数模块单测（logic/utils/opponent-stats.js）
 *
 * 覆盖口径要点：VPIP 一手只计一次、盲注/过牌不算自愿进池、
 * AGG 分母夹 1、摊牌只认真摊牌、小样本不贴标签、马脚规则命中。
 * 用法：node tests/test-opponent-stats.js
 */
const S = require('../logic/utils/opponent-stats');

let pass = 0;
const fails = [];
function ok(cond, label) {
  if (cond) { pass++; return; }
  fails.push(label);
}

/* ---------- 1) VPIP：一手内多次动作只计一次 ---------- */
const book = S.createBook([0, 1, 2]);
S.noteHandStart(book);
S.noteAction(book, 1, 'preflop', 'call');
S.noteAction(book, 1, 'preflop', 'raise');      // 同一手再行动
ok(book[1].vpipHands === 1, '同一手先跟后加只计一次 VPIP');
ok(book[1].preflopRaise === 1, 'preflopRaise 单独计数');

/* ---------- 2) 盲注/过牌不算自愿进池 ---------- */
S.noteHandStart(book);
S.noteAction(book, 1, 'preflop', 'check');      // 大盲免费看
ok(book[1].vpipHands === 1, '大盲免费过牌不计 VPIP');
ok(book[1].hands === 2, '手数按 noteHandStart 累加');

/* ---------- 3) 翻后 AGG：raise/allin 攻击、call 跟从、check/fold 不计 ---------- */
S.noteAction(book, 1, 'flop', 'raise');
S.noteAction(book, 1, 'turn', 'bet');
S.noteAction(book, 1, 'river', 'allin');
S.noteAction(book, 1, 'flop', 'call');
S.noteAction(book, 1, 'flop', 'check');
S.noteAction(book, 1, 'flop', 'fold');
ok(book[1].postAgg === 2, '翻后 raise + allin 计 2 次攻击');
ok(book[1].postCall === 1, '翻后 call 计 1 次跟注');
ok(book[1].folds === 1, 'fold 单独计数');

const sum = S.summarize(book, 1);
ok(sum.vpipPct === '50%', 'VPIP = 1/2 = 50%');
ok(sum.agg === 2, 'AGG = 2/1 = 2');
ok(sum.aggText === '2.00 : 1', 'AGG 文案保留两位小数');
ok(sum.styleLabel === '样本少', '2 手样本不贴风格标签');
ok(sum.sampleEnough === false, '样本不足标记为 false');

/* ---------- 4) AGG 分母夹 1（全加注无跟注不炸） ---------- */
const book2 = S.createBook([0, 1]);
S.noteHandStart(book2);
S.noteAction(book2, 1, 'flop', 'raise');
const s2 = S.summarize(book2, 1);
ok(s2.agg === 1, '无跟注时 AGG 分母夹 1，结果等于加注次数');

/* ---------- 5) 风格四象限 ---------- */
// 造一个 8 手、翻前只在 1 手入池（VPIP 12.5% < 24%）+ 翻后多次加注（AGG 高）的紧凶
const book3 = S.createBook([0, 1]);
for (let i = 0; i < 8; i++) S.noteHandStart(book3);
S.noteAction(book3, 1, 'preflop', 'call');
for (let i = 0; i < 3; i++) S.noteAction(book3, 1, 'flop', 'raise');
S.noteAction(book3, 1, 'flop', 'call');
const s3 = S.summarize(book3, 1);
ok(s3.vpipPct === '13%', '8 手 1 次入池 = 13%');
ok(s3.styleLabel === '紧凶', '低 VPIP + 高 AGG = 紧凶');
ok(s3.sampleEnough === true, '样本够 4 手后给风格标签');

/* ---------- 6) 摊牌统计只认真摊牌 ---------- */
const book4 = S.createBook([0, 1]);
S.noteHandStart(book4);
S.noteShowdown(book4, [1, 2], [{ seat: 1, amount: 120 }]);
ok(book4[1].showdowns === 1 && book4[1].showdownWins === 1, '赢家摊牌 +1 且计胜');
S.noteShowdown(book4, [1], [{ seat: 2, amount: 60 }]);
ok(book4[1].showdowns === 2 && book4[1].showdownWins === 1, '未获奖的摊牌只加次数不加胜');
ok(S.summarize(book4, 1).showdownText === '2 次', '摊牌次数文案正确');

/* ---------- 7) 马脚规则 ---------- */
ok(S.tell(S.createBook([0, 1]), 1) === '刚上桌，读数还不足，先按紧手对待', '新座位提示样本不足');
const book5 = S.createBook([0, 1]);
for (let i = 0; i < 6; i++) { S.noteHandStart(book5); S.noteAction(book5, 1, 'preflop', 'call'); }
S.noteAction(book5, 1, 'flop', 'call');
ok(/跟注型/.test(S.tell(book5, 1)), '高 VPIP + 低 AGG → 跟注型马脚');

const book6 = S.createBook([0, 1]);
for (let i = 0; i < 6; i++) { S.noteHandStart(book6); S.noteAction(book6, 1, 'preflop', 'fold'); }
ok(/连着弃了几手/.test(S.tell(book6, 1)), '连续弃牌 → 反扑预警');

const book7 = S.createBook([0, 1]);
for (let i = 0; i < 8; i++) S.noteHandStart(book7);
S.noteAction(book7, 1, 'preflop', 'call');
for (let i = 0; i < 3; i++) S.noteAction(book7, 1, 'flop', 'raise');
ok(/极挑|频繁加注/.test(S.tell(book7, 1)), '紧凶样本命中对应马脚');

/* ---------- 输出 ---------- */
console.log('='.repeat(52));
if (!fails.length) {
  console.log('对手读数测试全部通过：' + pass + ' 项断言 ✓');
  console.log('='.repeat(52) + '\n');
  process.exit(0);
}
console.log('通过 ' + pass + ' 项，失败 ' + fails.length + ' 项：');
fails.forEach((f, i) => console.log('  ' + (i + 1) + '. ' + f));
console.log('='.repeat(52) + '\n');
process.exit(1);
