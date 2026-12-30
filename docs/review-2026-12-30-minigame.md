# 小游戏版 Review（2026-12-30）

> 范围：`master` 工作树全量（`src/` 小游戏运行时 + `logic/` 共享层 + `core/` 引擎 + `migrations/`）。
> 方式：静态通读 + 实跑 `npm test`（全部 11 套件通过）+ 3 段只读探针实测渲染与镜像行为。
> 环境说明：本机 PATH 缺 `git`，未做 diff/blame 视角，结论基于当前工作树。

## 0. 结论

架构没有结构性问题：共享纯逻辑零改动复用、引擎双副本逐字节守卫、打包排除清单单一来源、合规自查（隐私清单 / `advise()` 仅练习）都做到了，测试总量也不低（引擎 372 + 好友房同步 81 + 运行时 32 + 其余约 200 项断言）。

但**「小游戏化」新增的两条链路质量明显低于引擎层**：好友房（cross-device）链路有 3 个阻断级缺陷，SNG 涨盲有 1 个明显算错的公式，且这三类问题恰好落在测试覆盖空白区（`test-minigame-runtime.js` 只覆盖 AI/SNG 入口与座位几何，好友房场景零覆盖）。单机 AI 对战、复盘、战绩、每日一题链路是健康的。

| 级别 | 数量 | 主题 |
| --- | --- | --- |
| P0 阻断 | 3 | 好友端无法操作、好友端「下一手」本地跑引擎、镜像端「我」不在 0 号位 |
| P1 高优 | 4 | 缺好友行动超时兜底、ready 流程未接线、选座竞态、全量快照每秒广播 |
| P1 高优 | 1 | SNG 涨盲公式错误（15/30 → 30/480） |
| P2 清理 | 6 | 死代码、`remoteLegal` 未用、好友端无复盘/战绩、空目录等 |

---

## 1. P0 阻断级（好友房当前不可用）

### 1.1 好友端轮到自己时，没有任何行动按钮

`src/ui/table-render.js:195`

```js
if (!game.result && game.actionSeat === 0 && !scene.remoteMode) {
  renderActionBar(g, hit, scene);
}
```

`remoteMode` 恰恰就是好友端标识（`table.js:224` 在收到 `playing` 快照时置 true），这里却把行动栏排除了。而 `table.js:361` 的 `act()` 明明写了好友端的 `pushAction` 上行分支——说明设计意图是好友能操作，渲染层把门关死了。

实测（mock wx + 真实 `TableScene`，强制 `actionSeat=0`）：

| 场景 | 注册的可点区域 |
| --- | --- |
| 单机轮到我 | `btn:‹ 返回`、`btn:音效开`、**`btn:弃牌`、`btn:过牌…`、`btn:加注`、`btn:全下`** |
| 好友端轮到我 | `btn:‹ 返回`、`btn:音效开` ← 只有这两个 |

带来的连锁后果：好友端没法行动 → 房主端 `update()` 的超时代打（`table.js:535`）只处理 `actionSeat === 0`（房主自己）→ **只要行动权轮到好友，这一手必定永久卡死**，只能重进房间。

修复：

```js
// table-render.js
if (!game.result && game.actionSeat === 0) renderActionBar(g, hit, scene);
```

同时在 `table.js` 的 `update()` 里保留「只有本地权威端跑倒计时」的语义（`!this.remoteMode` 保持），好友端的超时交给房主端兜底（见 2.1）。

### 1.2 好友端点「下一手」会在本地引擎真的开一手

`src/ui/table-render.js:188` 渲染的「下一手」直接调 `scene.nextHand()`（`table.js:329`）：

```js
nextHand() {
  if (this.phase === 'result') { this.restart(); return; }
  this._startHand();
}
```

好友端 `phase` 在每次轮询里被重置成 `'playing'`（`table.js:223`），于是走 `_startHand()` → `game.startHand()` 在**镜像对象上**用本地牌堆重新发牌。实测 `handNo: 1 → 2`，`remoteMode` 仍为 true，镜面被本地乱发的牌污染到下次轮询（1.5s）覆盖为止。

更糟的分支：一旦好友端 `phase === 'result'`，`restart()` 会 `_buildGame()` + `startGame()`，而 `startGame()` 会把 `remoteMode` 置 false（`table.js:295`）——好友直接脱离镜像，变成本地独立牌桌。

修复：`remoteMode` 下不渲染「下一手」，改为上行一次准备动作（正好复用 2.2 的 ready 通道）：

```js
// table-render.js
if (!scene.remoteMode) {
  W.button(g, hit, { /* 下一手 */ onClick: () => scene.nextHand() });
}
```

### 1.3 镜像端「我」不在 0 号位：自己的牌看不见，房主的牌被当自己的明牌渲染

`loadSnapshot`（`core/poker-core.js:1636-1656`）把座位号重映射成「我=0」，但 `players` 数组顺序仍保持房主端的顺序；`table-render.js:98` 却用**数组下标**判定「我」：

```js
game.players.forEach((p, i) => {
  const isMe = i === 0;
```

实测（房主 6 人快照，`myRoomSeat = 3`）：

```
[0] seat=1 name=玩家0 isHuman=true   ← 底座位，被当成「我」
[3] seat=0 name=玩家3 isHuman=true   ← 真正的我，走 isMe=false 牌背分支
```

视觉结果：底部座位显示房主名字、并把房主底牌当自己的明牌画出来；我自己那张座位只剩牌背——即好友看不到自己的牌。`seatPositions()` 同样按下标取位，因此其他座位也整体错位一格。

修复二选一（建议两者都做）：

```js
// table-render.js：按座位号判定，不按下标
const isMe = p.seat === 0;
```

```js
// poker-core.js loadSnapshot 末尾：把本地 0 号位排到数组首位，保持「我在底部」
game.players.sort((a, b) => a.seat - b.seat);
```

## 2. P1 高优

### 2.1 房主端没有「好友行动超时」兜底

`logic/utils/room-sync.js:41` 声明 `ACTION_TIMEOUT_SEC: 30`，注释写着「远端好友行动超时：房主代弃牌，防卡死」，但 `table.js` 全文没有引用它——这条能力在小程序时代有（`tests/legacy` 里还能搜到 `watchFriendAction` 的断言），小游戏重构时丢了。

现状：好友掉线后，房主端下一轮轮询会把该座位 `p.isHuman` 改回 false（`table.js:248-256`，AI 会接手），但**只在有动作发生时才重新调度 AI**。若掉线瞬间正好轮到该好友，就再也没有 `_scheduleIfNeeded()` 调用 → 牌局静止，直到有人重进。

修复：房主端在 `update()` 里对 `actionSeat !== 0 && p.isHuman` 的座位计时，超过 `roomSync.SYNC.ACTION_TIMEOUT_SEC` 就 `p.isHuman=false` 并按 AI 路径推进（`_scheduleAI`）；同时把 `HOST_STALE_EXIT_MS`（`room-sync.js:43`，同样未接线）接给好友端做房主僵死退出。

### 2.2 ready 流程只写库不生效

好友点「准备」→ `startFriendGame()` → `roomSync.markReadyRow(room, handNo+1)` + toast（`table.js:302-309`）。但：

- 房主 `startGame()` 不读 `roomSync.readySeats()`，好友准备与否对开局没有任何影响；
- 按钮文案 `scene.ready` 从来没被赋值 → 永远显示「准备」，无法取消；
- 房主开始后每手 3.6s 自动开下一手（`table.js:451`），好友没有拒绝/准备的机会。

修复：房主端 `_pollFriend` 里用 `readySeats(rows, game.handNo + 1, now)` 决定能否发下一手；好友端用自己的 ready 状态刷新按钮文案。

### 2.3 好友自选座位存在竞态

`table.js:203-214`：好友看到自己 `seat < 0` 时，本地扫最小空位再 `moveSeat`。两个好友在同一轮 1.5s 轮询里会算出**同一个**空位，各写各的行 → 云端两行同 seat。`buildWaitLayout` 的渲染去重能掩盖重复行，但房主端 `humanSeats` 合并后，同一个引擎座位被两个真人争用（名字后写覆盖），行动会串到错误的人。

修复（成本低）：`seat` 加唯一约束 + 冲突重试；或直接由房主分配座位（房主读到新行时写回该行的 seat，好友只镜像）。

### 2.4 房主端每 1.5s 全量广播一次快照

`table.js:271-275` 在每轮 `_pollFriend` 末尾无条件 `publishState()`，载荷是完整 `snapshot()`（含全部真人底牌、`log` 40 条、每人 hole），并带 `seq: Date.now()`；而好友端 `table.js:222-230` 拿到就 `loadSnapshot()` 全量重建 `players`/`result` 对象，**完全不比较 seq**。结果：

- 数据库写入放大：一个 6 人房 ≈ 每分钟 40 次全量 state 写；
- 好友端每秒重建对象 + `this.lastAction = {}`（`table.js:228`）→ 动作标签刚显示就被清掉；
- `seq` 生了不用，是死字段。

修复：房主端维护 `lastPublishedHash`（手数 + street + actionSeat + pot + 各座位 stack/bet），变化才写；好友端 `if (state.seq === this.lastSeq) return;`。`lastAction` 改由 `snapshot` 里带最近动作事件驱动，别按轮询清空。

### 2.5 SNG 涨盲公式把大盲一次性顶到 16 倍

`table.js:544-554`：

```js
const cap = Math.max(30, Math.min(this.bb * 16, 500));
this.sb = Math.min(cap / 2, this.sb * 2);
this.bb = cap;              // ← bb 直接从 30 跳到 480
```

实测三级涨盲：

| 阶段 | sb | bb | 比例 |
| --- | --- | --- | --- |
| 初始 | 15 | 30 | 1:2 |
| 涨盲 1 | 30 | **480** | **1:16** |
| 涨盲 2 | 60 | 500 | 1:8.3 |
| 涨盲 3 | 120 | 500 | 1:4.2 |

第一级就把大盲顶到 500 上限附近，SB 又按倍数慢慢追，后期 SB 会逼近 BB。修复：

```js
this.bb = Math.min(500, this.bb * 2);
this.sb = Math.round(this.bb / 2);
```

## 3. P2 清理与一致性

1. `table.js:75-79` 的 `onExit()` 两个分支函数体完全一样，`remoteMode` 判断是死条件。
2. `game.remoteLegal`（`poker-core.js:1695`，注释说"供轮到我了直接用"）在 `src/` 里零引用——1.1 修好后，好友端按钮的 `canRaise/minRaiseTo` 应优先用它，而不是本地镜像算出来的值（镜像缺 `minRaise` 的完整上下文时按钮状态会飘）。
3. 好友端打完一手不会走 `_onHandEnd()`，所以既没有本地复盘存档，也不写云端战绩（`table.js:434-448` 只在权威端触发）。好友视角的对局记录目前是空的。
4. `table.js:250-255` 好友离线降级为 AI 后只把 `style` 改成 `{aggro:0.4,tight:0.4}` 且不回滚，`id` 仍是 `humanN`；重连回来也不会恢复。
5. `myRoomSeat` 仍为 `-1` 时就可能收到 `playing` 快照，此时 `loadSnapshot` 里没有任何座位能映射到 0，整桌渲染错位。建议 `if (this.myRoomSeat < 0) return;` 早退。
6. 仓库根有个空目录 `eb34838dec9b3e70cfdb220aaa29ed00/`（`memory/`、`runtime/` 之类的工具残留），未列入 `packOptions.ignore`，建议删除或忽略。

## 4. 测试缺口（建议优先补，正是它们让上面 P0 漏过）

`tests/test-minigame-runtime.js` 覆盖了场景栈、座位几何、单机动作、其余场景渲染，但没有一条覆盖好友房场景。建议补 3 条最小回归，都不需要真实云端（mock `room-sync`）：

1. `remoteMode=true` 且 `actionSeat=0` 时，`input.hits` 里应出现 `btn:弃牌`；
2. `remoteMode=true` 时点「下一手」不得改变 `game.handNo`，且应产生一次上行；
3. `loadSnapshot(snap, myRoomSeat=3)` 后，`seat === 0` 的玩家必须处在底部渲染位（`isMe` 判定成立）。

## 5. 做得好的部分（保持）

- 共享层零改动复用 + `env.js` 的 `getApp()` shim，使得 `auth/room-sync/sfx` 原样可用，重构面收敛得很干净。
- `core/poker-core.js` 双副本逐字节守卫、`pack-rules.js` 单一来源、`check-cloud-migration.js` 静态校验 rpc 漂移——这类"防漂移"设施比多数个人项目严谨。
- 引擎侧边界处理有真实评审痕迹且写进注释：短全下不重开加注权、奇数筹码按按钮左一序、0 筹码不参与本手、`showdownReveal` 与 muck 礼仪、边池无人可赢时按出资退回。这些点都对。
- 合规面（隐私清单只声明 Clipboard、`advise()` 仅练习模式、无充值无房卡买卖）在代码与文档里是一致的。

## 6. 建议修复顺序

1. 1.1 / 1.2 / 1.3 三条 P0（同一文件 + 一个引擎函数，改动量小，建议连同 3 条回归测试一次提交）；
2. 2.5 涨盲公式（一行）；
3. 2.1 好友行动超时 + 2.4 快照广播收敛（一起改 `_pollFriend`，否则修好 1.1 后掉线卡死会更常见）；
4. 2.2 ready 流程、2.3 选座竞态；
5. P2 清理。

---

## 7. 修复记录（2026-12-30 当日已落地）

第一批改动已完成，`npm test` 全绿（运行时断言 32 → 47），`npm run pack` 通过（41 文件 / 230.8 KB）。

| 编号 | 问题 | 改法 |
| --- | --- | --- |
| 1.1 | 好友端无行动按钮 | `table-render.js` 去掉 `!scene.remoteMode`；好友端动作经 `pushAction` 上行，上行后置 `pendingAct` 锁按钮，房主消化（换手/换手数）或 6s 超时自动解锁，避免重复提交与永久锁死 |
| 1.2 | 好友端「下一手」本地跑引擎 | `remoteMode` 下不渲染按钮，改为「等待房主开下一手」提示；`nextHand()` 在镜像态改为 `markReadyRow` 上行，绝不调 `startHand` |
| 1.3 | 镜像端「我」不在 0 号位 | `poker-core.loadSnapshot` 末尾按本地座位号排序（双副本已同步）；渲染改按 `p.seat === 0` 判定，不再依赖数组下标 |
| 2.5 | SNG 涨盲跳 16 倍 | 改为 `bb = min(500, bb*2)、sb = round(bb/2)`，全程保持 1:2 |
| 2.4 | 好友端合法性靠本地猜 | 房主广播 state 增加 `legal`（当前行动者合法性），`loadSnapshot` 已支持的 `remoteLegal` 终于有数据源；好友端按钮与加注上下限改用它 |
| — | 设置项失效 | `soundOn` → `sound`；`sfx.play()` 统一读设置（真实静音）；新增 `src/ui/settings-sheet.js` 承接四色牌/音效/震动/动画/无限练习五项，牌桌顶栏「设置」与首页「牌桌设置」共用 |
| — | AI 桌无条件补筹 | 受 `aiUnlimited` 控制：关（默认）= 输光即本桌结束，开 = 每手补满 |
| — | 边池不显示 | `table-render` 按各人已投入实时分层（`livePotLayers`），主池/边池分胶囊显示 |
| — | 缺池比与动作语义 | 行动区上方补「需跟注 X · 池比 Y%」，加注按钮按街面显示「下注/加注」 |
| — | 好友未分座位时镜像错位 | `myRoomSeat < 0` 时跳过镜像，等下一轮 |
| — | 打包 EBUSY | `pack-rules.js` 排除 `.weixin-minigame-helper` / `.workbuddy`（前者 `runtime/service.owner` 被开发者工具常驻占用，导致 `npm run pack` 直接失败） |

`docs/parity-vs-miniprogram-2026-12-30.md` 的批 1 中，除「教练面板 / 对手卡」属批 2 外已全部落地；好友行动超时（`ACTION_TIMEOUT_SEC`）与快照广播收敛仍待做（批 3）。

### 第二批（教学层）

| 能力 | 实现 |
| --- | --- |
| 对手读数卡 | 新增 `logic/utils/opponent-stats.js`（VPIP 一手只计一次 / 盲注与过牌不计 / AGG 分母夹 1 / 只认真摊牌），长按对手座位弹出：VPIP、AGG、风格标签、摊牌次数、读人提示。`InputManager` 补长按能力（≥450ms 且位移 <16px，抬手判定，无定时器） |
| 教练面板 | `P.advise(game, 0, {practiceMode:true})` + `advisor.explainAdvice` + `advisor.classifyHole`；右上角常驻教练卡（一行结论）→ 点击展开（牌理 + 起手牌分类 + 胜率/赔率/补牌）。按「手数+街+底池+跟注额」缓存，避免逐帧跑 1800 次模拟 |
| 结算飘字 | 赢家座位上浮「+筹码 + 牌型名」，3.2s 后由 `update` 清掉 |
| 一次性引导 | 首次开局往牌局动态里插一条「长按对手头像看本桌读数」 |
| 回归 | 新增 `tests/test-opponent-stats.js`（23 项）；运行时断言 47 → 60（教练卡可见性、远程序列不给建议、读数卡开合、飘字内容） |

合规边界不变：教练建议在 `mode !== 'ai'` 或 `remoteMode` 时直接返回 null，引擎侧 `practiceMode` 闸门仍在（双保险）。

### 第三批（生命周期：断线恢复 / 超时兜底 / 站起补码）

| 能力 | 实现 |
| --- | --- |
| 断线恢复 | 新增 `logic/utils/progress-store.js`（`poker_table_progress`，12h 过期）。**只存手牌之间的状态**：筹码/手数/座位，不存「进行中那一手」——引擎的 `actedBet`/`canRaise` 只活在 game 内部，`loadSnapshot` 会把它们重置，残局存档恢复出来会绕过下注轮规则。首页「快速开局」这一格在有进度时自动变成「继续牌局（第 N 手 · 筹码 X）」。好友房不写本地存档（权威状态在云纸牌桌） |
| 好友行动超时 | 房主端 `update` 监控远端真人回合，超过 `ACTION_TIMEOUT_SEC`(30s) 自动过牌/弃牌（计时按座位+手数重置），掉线好友不再锁死整桌 |
| 房主僵死退出 | 好友端按 `hostState.seq` 变化计时，超过 `HOST_STALE_EXIT_MS`(30s) 判定房主已离线 → 提示「房主已离线」并退房；poll 抛错不计时，避免网络抖动误踢 |
| 站起 / 坐下 | 牌桌菜单「站起观战」→ 置 `sittingOut` 并按弃牌处理当前手（不给白看牌的口子）；观战中不发牌、不吃盲，底部提示「右上角设置可坐下」 |
| 补码 | 筹码低于买入额时菜单出现「补码到 N」，补回买入额并累进 `buyTotal` |
| 局级结算摘要 | 结算卡改版：手数 / 累计买入 / 结余筹码 / 盈亏（`含补码` 口径，补进去的筹码不算赢）+ VPIP/AGG/风格 + 高光标记 |
| 回归 | 运行时断言 60 → 84（进度存取/过期/清理、恢复续手数、好友超时代打、房主僵死退房、站起不发牌、补码与摘要口径、菜单入口） |

### 第四批（传播：高光 / 聊天 / 分享 / 复盘 / 题库）

| 能力 | 实现 |
| --- | --- |
| 高光判定 | 新增 `logic/utils/highlights.js`（纯函数 + 20 项单测）：皇家同花顺 / 四条 / 连胜 5 手 / 诈唬成功（本手下注后全场弃牌）/ SNG 夺冠；一手只出一条，牌力 > 连胜 > 诈唬 > 夺冠。结算时落 `highlight-store` 并飘一条「★ 高光」 |
| 高光入口 | 战绩页「★ 高光 N 条」→ 列表 → 直接进复盘页看单条（高光自带 events，不吃 replay 缓存 FIFO） |
| 快捷聊天 | 顶栏「聊」→ 6 条快捷语 + 表情；本地气泡（4s 消失），AI 桌有一半概率接一句。好友房暂只在本地显示（不动云纸牌桌 schema） |
| 分享 | 结算卡「分享战绩」→ `wx.shareAppMessage`（小游戏没有 `onShareTimeline` 朋友圈 API，这是平台差异） |
| 复盘街次回放 | 复盘页加「全部 / 翻前 / 翻牌 / 转牌 / 河牌」页签（公共牌按街截断、事件按街过滤）+「亮牌视角」：显示摊牌座位（`result.evals` 的 key）的牌型——**不编造别人的底牌**，replay 记录只有 `myHole`，没摊牌就没有数据源 |
| 好友房云复盘 | 把从未被调用的 `auth.saveHandReplay` 接上：房主端每手结束上传本手事件流（payload 不含他人底牌），复盘页可按房号回看 |
| 建房参数 | 两步建桌：人数 2/4/6/8/9 + 时长 不限/30/60/90 分钟（`createRoom(p_max, p_dur)`）；好友房顶栏显示「剩 XX′」，房主端到点自动结算 |
| 每日一题题型 | 题库加 `options` 字段（缺省回落「跟注/弃牌」），新增 4 题：过牌 vs 下注、河牌价值下注、翻前弃牌 vs 加注入池、超对跟注 vs 加注；题面「无需跟注」时不再显示赔率 |
| 修掉的老 bug | 题目页 `quickEquity` 返回的是对象（`{equity,...}`），旧代码直接 `*100` → 题面胜率显示 `NaN%`，现在取 `.equity` |
| 回归 | 新增 `tests/test-highlights.js`（20 项）；运行时断言 84 → 133（气泡、分享文案、高光落库与飘字、连胜重置、页签切换、亮牌开关、题型选项、建房第一步） |

### 第五批（小游戏化收口：SNG 终局 / 读数卡布局 / 好友轮询调度）

| 编号 | 问题 | 改法 |
| --- | --- | --- |
| 5.1 | SNG 终局名次倒置 + 重复高光 | `_sngRecordEliminations` 幂等记账（新淘汰者从末位倒推，下限 2），供 `_sngDetectEliminations` / `_sngCheckFinalize` 共用；`_sngCheckFinalize` 先 `_sngEnding` 早守卫、先补记终局手输光者、再按筹码降序给幸存者分名次（唯一幸存者拿 1），`sngPlacement` 取自 `sngPlaces[0]`，仅 `addHighlight` 成功才设 `highlight`；新增 `_sngFillMissingPlaces` 在 `_onMatchEnd` 生成 summary 前兜底并回填 `sngPlacement`；`_startHand` 失败 SNG 分支先 `_sngDetectEliminations` 再收尾 |
| 5.2 | 读数卡「本手统计」累计历史 | `showOpponentCard` 反向找最后一个 `hand_start`，只把该手事件切片传给 `analyzeOpponent`（此前传全量 events，`analyzeOpponent` 不按手分段，会把上几手动作累加进来）；无 `hand_start` 返回 null，渲染层跳过该行 |
| 5.3 | 读数卡元素重叠/溢出卡底 | 导出纯几何 `oppCardLayout(card)`（h=360，y=34..394 在 428 视口内；`tell` 框吃剩余高度、`maxLines` 按框高反算 1..5 行；关闭按钮 `y+h-36`）；`renderOppCard` 改按布局绘制。`widgets.wrapText` 的 `\n` 分支补 `maxLines` 检查（此前显式换行绕过上限，多行文案画到卡片外） |
| 5.4 | 房主轮询反复重置 bot 调度延迟 | `_pollFriend` host 尾部补调度加 `!this.aiTimer` 守卫（`_scheduleIfNeeded` 会先清旧 timer 重建，旧实现每 1.5s 轮询都重置，等待中的 bot 可能永远等不到出手）；`phase==='playing' && !game.result` 才补 |
| 5.5 | SNG 可补码 / 可站起 | 补码限 `mode === 'ai'`（`canRebuy`/`rebuy()` 双闸）；站起限于 `mode === 'ai'` 或好友房房主（`openSettings` + `toggleSitOut` 返回空操作），避免 SNG 站起致下一手人数不足被误判终局 |
| 5.6 | 结算卡高光行与 VPIP/按钮挤在一起 | `renderSettlement` h 168→188，y 122→120，高光行移到 `y+140`，按钮统一 `btnY = y+h-32`；删除死常量 `READY_TIMEOUT_SEC` |
| 5.7 | 回归测试 | `tests/test-minigame-runtime.js` 新增第 14 节（SNG 输光/夺冠终局名次与高光幂等、禁补码禁站起、读数卡几何与渲染、本手统计切片、`_pollFriend` 不重置 `aiTimer`、AI 桌菜单、结算按钮），运行时断言 133 → 179 |

累计测试基线：engine 372 / runtime 179 / cards 138 / cloud 47 / room-sync 81 / opponent-stats 23 / sdk 12 / store 46 / highlights 20 / 语法 73 文件 / check-minigame 18 / pack-rules 22 / cloud-migration 38；`npm run pack` → 44 文件 / 796.7 KB（压缩后 268.8 KB）。
