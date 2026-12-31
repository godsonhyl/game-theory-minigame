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

第五批落地时的基线：engine 372 / runtime 179 / cards 138 / cloud 47 / room-sync 81 / opponent-stats 23 / sdk 12 / store 46 / highlights 20 / 语法 73 文件 / check-minigame 18 / pack-rules 22 / cloud-migration 38；`npm run pack` → 44 文件 / 796.7 KB（压缩后 268.8 KB）。

> 与本地「§8 牌桌 UI 重设计」分支合并后的统一基线见文末「合并基线」一节。

---

## 8. 牌桌 UI 重设计（2026-12-31）

用户实测截图（SNG 淘汰赛真机）给的痛点清单：牌背斜纹糊成一片、对手面板里的牌背压住筹码数字末位（截图上「197(」「198$」）、我的底牌偏小（17×24）、顶栏文字与图标重叠、左侧不透明「牌局动态」大面板压住桌面。目标是「看得清 > 好看」：先解决可读性，再谈质感。

### 8.1 先搭可验证的预览管线（不然只能盲改）

真机每次上传要等审核/编译，改 UI 的迭代成本太高。新增 `scripts/preview-table.js`：用**纯 Node 写的 Canvas2D→SVG 录制器**跑真实的 `src/ui/widgets.js` + `src/ui/table-render.js`（不 mock 渲染逻辑，只 mock 一个 Canvas 上下文），再用本机 Chrome headless 截图成 926×428 @2x PNG。6 个场景覆盖：6 人翻牌圈、6 人摊牌、9 人翻前最挤布局、教练卡、加注面板、SNG 结算卡。命令 `npm run preview:table`，产物落 `docs/ui-preview/`。

录制器踩的三个坑（都已修）：`arcTo` 的圆心公式（写成 `t1 + bis*dist` 会外凸，正确是「拐角 P1 + normalize(u2−u1)·r/sin(θ/2)」）、`arc()` 用 `M` 起新子路径导致圆角矩形填充只填出边条（按钮变空心）、`require.main === module` 守卫缺失导致被 require 时重跑 main。

### 8.2 逐条改造

| 痛点 | 根因 | 改法 |
| --- | --- | --- |
| 牌背糊 | 旧牌背是 `for (i=-h; i<w+h; i+=8)` 的斜线 hatch，24×34 的牌上全是噪点 | 改为竖向渐变深靛底（`cardBackTop #24466b` → `cardBack #14283f`）+ 金色细内框 + 中央菱形徽记；徽记尺寸按牌宽自适应，w≥34 才加两颗小圆点 |
| 牌面看不清 | 角标字号写死、只画左上角 | 白底 + `cardFaceEdge` 细边；左上角「点数在上、花色在下」，右下角重复花色，牌够大（≥30×42）再加中央大花色；点数按牌高自适应（`h*0.36`，`10` 用 `0.29`）；四色牌映射 `♠#161b19 ♥#c62f2c ♦#1f6fb8 ♣#157a49` |
| 对手牌背压筹码数字 | 底牌画在面板内部，和名字/筹码抢同一块像素 | 对手底牌**悬浮在面板上方**、被面板压住 8px（`SEAT.cardTuck`），筹码数字独占面板；被压住的牌底用 `opt.tuck` 跳过右下角花色，不会露出半个字 |
| 我的底牌太小 | 17×24 画在面板里 | `SEAT.meCardW/H = 34×48`，放在面板内部右侧（必须画在面板之后，否则被面板盖掉） |
| 公共牌太小 | 24×34 | `BOARD = 52×74 / gap 9 / y 152`，未发的牌画淡空槽占位，发牌前后布局不跳动 |
| 顶栏文字图标重叠 | 右按钮 3 个并排挤在一起 | 右按钮固定 `x = DESIGN_W-92, w 80`，`extras` 排在它左侧留 6px 间隙；`topBar` 支持 `opt.sub` 副标题——手数/街面/盲注/剩余时长从桌面中央挪进顶栏 |
| 左侧日志面板压桌面 | `(14,300,190×112)` 不透明大块 | 改底部左侧窄条 `(12,372,200×46)`，半透明两行，去掉标题 |
| 教练卡压座位 | 右上 `(620,44)` 正好压在座位上 | 移到右下 `(700,306,214×68)`，标题带胜率，`maxLines: 2` |
| 加注面板把牌全挡住 | 面板盖住我的面板 | 加只压暗桌面的 `fillRect(0,46,W,330)`（不压行动栏，加注时弃牌/跟注仍可点）；并把我的两张底牌搬进面板头部——加注时照样看得见自己的牌 |
| 结算卡不像结论 | 无遮罩，和背后牌桌混在一起 | 加 `rgba(4,10,8,0.6)` 遮罩，成为模态结论 |

其他细节：座位环改 `CX 463 / CY 222 / RX 312 / RY 116`；下注胶囊**沿「座位→桌心」方向前推**（原来固定放面板正下方，9 人桌斜向座位环里正好压住内侧邻座的悬浮底牌）；所有座位的注码最后统一画（先画会被邻座底牌盖掉）；庄位/盲注标记对手改右下角金色圆钮（右上角让给悬浮牌）、我接在名字后面的 pill；气泡/飘字改用 `seatTop()/seatBottom()` 对齐，不再写死 -50/-58 这类魔数；结果横幅 `(CX-186, 230, 372×62)` 避开公共牌；边池只在真有人全下时显示（原来盲注不同就冒一层边池，纯噪音）。

### 8.2.1 动作标签（下注/加注/跟注/过牌/全下/弃牌 高亮）

原来只有「弃牌」有一行 9px 小字，加注/跟注/下注除了金额胶囊之外没有任何动作提示——看 9 人桌根本不知道谁在打什么。现在每个座位本手的最后一次动作都会挂一枚彩色 pill：

| 动作 | 颜色 | 说明 |
| --- | --- | --- |
| 下注 / 加注 | 金色 `gold` | 进攻动作 |
| 全下 | 橙色 `orange` | 最需要被看见的动作 |
| 跟注 | 蓝色 `blue` | 被动投入 |
| 过牌 | 灰绿 `muted` | 中性 |
| 弃牌 | 暗灰 `dim` | 与面板压暗一致 |

两个实现取舍：

1. **数据源是引擎日志反推**（`actionTags(game)`，导出并加了 3 条单测），不是各端自己维护的 UI 状态。原因是好友镜像端每次 `publishState` 轮询都会 `this.lastAction = {}` 重置，只给当前行动者写「行动中」——各端自维护的状态在镜像端一定是空的。日志是 snapshot 的一部分，两端都能拿到，所以按 `座位N 名字 动作` 的文案解析最稳。只扫 `—— 第 N 手` 之后的行，避免上一手的动作残留成幽灵标签。
2. **挂位按「远离桌心」那一侧**：左半区座位挂面板右侧、右半区挂面板左侧、我挂自己面板左侧。挂面板上方会撞悬浮底牌，挂面板下方会撞内侧邻座底牌（这也是下注胶囊改径向的原因）。`pos.y - 16` 的高度刚好贴住底牌下沿，不压牌也不压筹码。

**脉冲高亮**（`flashPhase(at, now)`，导出并单测）：动作发生后的 1.4s 内，pill 外面套一圈逐渐外扩、逐渐淡掉的同色光环；前 0.35 相位再反色填充一次（下注/加注/全下/跟注这类强动作才反色，过牌/弃牌只走光环，免得一直在闪）。时间基准取日志条目自带的 `t`，不用本地状态，所以房主端和好友端一致。

时钟漂移的坑必须挡：日志 `t` 是**动作发生那一端**的 `Date.now()`，好友镜像端可能拿到「未来时间」（对端时钟快）。所以窗口是 `[-600ms, 1400ms]`——落后太多按历史处理不闪，超前超出容差也不闪，否则会有一枚永远闪不停的 pill 焊在屏幕上（1.4s 的窗口如果只用 `age < FLASH_MS`，`age` 为负数就恒成立）。

### 8.3 测试

- `table-render.js` 新导出 `seatBoxes(total)`（面板 + 悬浮牌块的真实矩形），`tests/test-minigame-runtime.js` 第 2 节「2~9 人桌不重叠」从旧的 `|dx|<100 && |dy|<50` 阈值改成**真实矩形相交 + 可视区检查**（顶栏 46 / 行动栏 374 之间），另加两条尺寸断言（对手底牌露出高度 > 0、公共牌 ≥ 50 宽）。
- 教练卡点击的固定坐标随卡片搬家更新（`700,70` → `800,330`），这是重构里最容易漏的一类测试。

### 8.4 回归

`npm test` 全绿：engine 372 / **runtime 211** / cards 138 / cloud 47 / room-sync 81 / opponent-stats 23 / sdk 12 / store 46 / highlights 20 / 语法 74 文件 / check-minigame 18 / pack-rules 22 / cloud-migration 38。`npm run pack` → 44 文件 / 813.8 KB（压缩后 275.9 KB，上限 4MB）。

预览图见 `docs/ui-preview/`（01~07，07 是对手读数卡）。暂未处理：`renderLog` 仍只显示 2 行（旧版信息量问题，等宽高定了再谈滚动）；右中那个孤立手柄图标不是本项目绘制，判断为开发者工具的调试覆盖物。

### 8.5 好友房轮询改成自适应档位

动作高亮做完才发现镜像端有个硬伤：轮询固定 1500ms，而脉冲窗口只有 1.4s，好友端有相当概率**整段错过**，动作会直接以常态 pill 出现（不闪）。反过来全程压到 600ms 又不划算——等待室里没人动，白烧云调用和电量。

改成一次性 `setTimeout` 自调度（`_syncStep()`），每轮按当下状态换节奏：

| 状态 | 间隔 | 理由 |
| --- | --- | --- |
| 轮到我行动 / 我的动作刚上行（`pendingAct`） | 600ms | 房主消化要快，否则玩家以为卡死 |
| 本手进行中、别人在行动 | 900ms | 短于 1.4s 高亮窗口，跟上动作标签 |
| 本手已结束、等开下一手 | 1500ms | 视觉上没有时效需求 |
| 等待室 / 无对局 | 2500ms | 省云调用 |

连续失败按 `200ms/次` 退避（上限 +800ms），网络抖动时不把重试打满。顺带修掉一个隐患：原来 `setInterval` 的句柄被丢进 `this.timers` 里用 `clearTimeout` 清——**clearTimeout 清不掉 interval**，离房后轮询其实还在跑（只是靠 `this.destroyed` 短路）。自调度的 `setTimeout` 链天然被 `_clearTimers` 收干净。

测试加 5 条档位断言（轮到我 / 别人行动 / 本手结束 / 待消化 / 等待室）+ 1 条「跟拍档位必须短于 1.4s 高亮窗口」。这组断言里还顺手修了一个自己埋的坑：`flashPhase(Date.now())` 断言「相位恰好为 0」会因毫秒抖动偶发失败（`npm test` 里挂、单跑却过），改成传显式 `now`。

---

## 9. 合并远端 026c6f4（2026-12-31）

远端 `026c6f4 fix: 小游戏化收口（SNG 终局名次/读数卡布局/轮询调度）+ 第五批回归` 是本地 `1bc8d40` 的后代（不是改写历史），`git merge --no-ff` 撞出 15 处冲突，全部按「远端功能优先、本地视觉/布局改动叠加」解：

| 冲突文件 | 处理 |
| --- | --- |
| `src/ui/table-render.js`（11 处） | 座位改按远端 `p.seat` 取锚点（座位号可能不连续，`players` 数组下标 ≠ seat，本地旧写法会错位），尺寸仍用本地 `SEAT`；气泡/飘字挂位改回 `seatTop(seat)/seatBottom(seat)`（本地旧写法传了未定义的 `idx`，好友房气泡会画到 NaN 坐标）；结算卡保留本地遮罩 + 190 高，采用远端「VPIP 上、高光下 + remoteMode 双按钮贴底」；加注面板取远端 420×156 的六~七档预设语言与 `presetsForStreet/onPresetTap` API，叠加本地「只压暗桌面、把我的手牌搬进面板头部」；`oppCardLayout` 并入导出 |
| `src/scenes/table.js`（自动合并） | 远端的「轮询调度」只改了 `_pollFriend` 尾部补调度的 `!aiTimer` 守卫，与本地 `_syncStep` 自适应链不冲突；确认全文件只剩一条轮询循环（无 `setInterval` 残留、无重复方法定义） |
| `src/scenes/puzzle.js`（2 处） | 取远端「选中态 primary 高亮 + `puzzle:answer` tag」，保留本地 `gap` 变量与去重注释；`widgets.button` 补一条命中区，`o.tag` 不再吞掉 `btn:<label>`（否则 p12 那条老断言直接挂） |
| `tests/test-minigame-runtime.js` | 双方各加了一节「第 14 节」：本地保留为 14（结算卡触发/题目按钮去重/离房），远端顺延为 15（SNG 名次、读数卡几何、本手统计切片），异步的 `_pollFriend` 用例独立成 16，AI 桌菜单与结算按钮成 17 |
| `CLAUDE.md` / 本文件 | 命令清单取并集；本文件把「第五批」排在「§8 UI 重设计」之前，并按合并结果重算基线 |

合并后顺手修的两个显示问题：读数卡「打法风格」标题与首条风格条只差 8px（9px 字号下贴字），改成行距 16、标题下移 14px；`renderSettlement` 用本地 190 高 + 遮罩，行距按远端口径重排（VPIP y+122、高光 y+140、按钮 `y+h-32`）。

### 合并基线

`npm test` 13 套件全绿：engine 372 / **runtime 211** / cards 138 / cloud 47 / room-sync 81 / opponent-stats 23 / sdk 12 / store 46 / highlights 20 / 语法 74 文件 / check-minigame 18 / pack-rules 22 / cloud-migration 38；`npm run pack` → **44 文件 / 813.8 KB**（压缩后 275.9 KB，上限 4MB）。

---

## 10. 2026-12-31 晚：牌桌拥挤 / 好友房默认空房（真机报障修复）

用户拿两张真机截图（2622×1206，显示时缩放 2000×882，按 926×428 设计坐标比 2.83，无真实裁切）报了两个问题，逐个定位到根因后修掉。

### 10.1 拥挤：动作标签被注码胶囊压住

**根因**：动作 pill（跟注/加注/弃牌/过牌）与注码胶囊都往「座位→桌心」那一侧挂。pill 用 `pos.x > CX + 40 ? x - 8 - lw : x + w + 4`（两侧其实都朝桌心），注码胶囊则沿径向推 `pos + (单位向量)*(w/2+18, h/2+14)`，两者落在同一侧，截图里「跟注」「12s」都被「10/20」压掉一角。

**修法**：
- `table-render.js` 新增导出 `actionPillX(pos, isMe, lw)`：一律挂「远离桌心」那一侧（右半区挂面板右、左半区与我的座位挂面板左），并夹在 `[6, DESIGN_W-6]` 内；pill 与**倒计时**都改用它（行动中的座位没有动作标签，同一列不撞）。
- 注码胶囊继续走径向（内侧），与标签分处面板两侧。
- 我的底牌 34×48 → 32×44、右边距 8 → 10（名字区不再贴牌）；对手牌 `cardTuck` 8 → 10（牌更「插进牌座」，面板区更干净）。

### 10.2 加注面板遮公共牌/底池

面板原为 `420×156 @ y=220..376`，上沿压在底池（232）和公共牌（到 226）上。改为 `RAISE_PANEL = { w: 420, h: 126, y: 248 }`（248..374，仍不压 y=378 的行动栏），行距重排：手牌 30×40 在 `y+6`、标题 `y+22`、最小/最大 `y+40`、预设 `y+50`（h24）、±20/取消/确认 `y+80`（h26）、提示行 `y+112`。现在加注时公共牌、底池、四个动作按钮全可见。

### 10.3 好友房默认空房（不再把电脑玩家加满）

**根因**：构造函数与 `_enterFriend` 都写死 `this.bots = this.seatCount - 1`；更关键的是 `_buildGame()` 无条件给 0..seatCount-1 每个座位都建人，非 `humanSeats` 的一律变成 `isHuman=false` 的 bot，于是 2 人好友房开局会凭空多出 4 个 AI。

**修法**（引擎已支持 `sittingOut`，不改引擎）：
- `this.bots` 默认值改成 `this.mode === 'friend' ? 0 : this.seatCount - 1`；`_enterFriend` 里同样置 0。机器人由房主在等待室「添加机器人」自行补。
- `_buildGame` 新增 `_activeSeats(humanSeats)`（我 + 云端在线真人座位 + 机器人占的 1..bots），好友房里**不在座的座位照样建出来**（本地座位号必须等于房间座位号，`loadSnapshot` 靠它对齐），但 `p.sittingOut = true`；断线续局时上一局有过筹码的座位（`o.stacks` 里 stack>0）照旧在座。
- `_pollFriend` 房主分支：真人下线 / 房主撤机器人时把该座位重新置 `sittingOut`（我自己的站起/坐下不碰，`p.seat === 0` 跳过）。
- 渲染层：好友房里 `sittingOut` 的非 0 座位画淡描边「空位」槽（`drawEmptySeat`），不挂名字/筹码/倒计时/长按读数。
- 等待室：只有房主一人时提示「空房：分享房号拉好友，或点「添加机器人」补位」；座位列表行距按人数自适应（9 人桌 5 行压到 24），「开始牌局」按钮下移到 `y+236`，不再与最后一排座位重叠。
- 闸门行为：`startFriendGame()` 的 `occupied < 2` 判断在 bots=0 时正常拦住房主单人开局（toast「至少 2 人才能开始」）。

### 10.4 本轮基线

`npm test` 13 套件全绿：engine 372 / **runtime 235**（新增第 19 节「好友房默认空房」9 条 + 第 20 节「布局回归」15 条）/ cards 138 / cloud 47 / room-sync 81 / opponent-stats 23 / sdk 12 / store 46 / highlights 20 / 语法 74 文件 / check-minigame 18 / pack-rules 22 / cloud-migration 38；`npm run pack` → **44 文件 / 818.8 KB**（压缩后 277.8 KB）。

预览从 7 张扩到 9 张：新增 `08-8max-empty-seats`（8 人好友房 3 个空位 + 多位注码/标签同框，正是真机报障的场面）与 `09-waiting-empty-room`（空房等待室）。

> 已知遗留（可接受）：8/9 人桌左右两侧座位的注码胶囊会轻微压到公共牌边角 6~8px；标签/倒计时在左右极位会落在桌面椭圆外的深色底上（HUD 风格，可读）。

---

## 11. 收口上面两条遗留：标签贴桌面 + 注码让公共牌（0.3.0）

§10.4 列的两个遗留一次修掉，都靠「按桌面椭圆算这一行还剩多少地方」的思路，不再用固定偏移 + 硬夹屏幕。

### 11.1 标签/倒计时：先外侧，塞不下就转面板下沿

新增 `feltBand(y)`：按桌面椭圆 `FELT = { rx: 372, ry: 168 }` 反算 `y` 这一行左右可用的边界（内缩 4px 让开金边）。`actionPillRect(pos, isMe, lw)` 返回 `{x,y,w,h}`，三级候选：

1. **面板外侧同一行**（右半区挂右、左半区与我的座位挂左）；超出 `feltBand` 就夹进边界——这就是 8/9 人桌左右极位原来「飘到桌外深色底」的修法。
2. 夹进来之后若与面板重叠 ≤14px 就接受（看起来像挂在面板边沿，8-max 顶角座位就 3px 左右）。
3. 否则退到**面板下沿居中**（跨底边 8px，落在桌面上），再避开公共牌列；还不行就面板上沿居中。

pill 与倒计时共用这个挂位（行动中的座位没有动作标签，同一列不撞）。

### 11.2 注码：把「公共牌 + 底池」当整体保护区，两级让位

原来只按径向推，8/9 人桌左右座位的胶囊必然啃到公共牌边角 6~8px。现在先把公共牌带 `boardL/boardR/boardT/boardB`（含底池）算成一个矩形保护区，胶囊（半宽 17 / 半高 9）一旦相交：

1. 先试「压面板下沿、往桌心那侧偏 30」（`y = pos.y + h/2 + 12`）；
2. 这一步仍压牌（只有顶端正中座位会遇到，面板底到牌顶只剩 23px），退到**面板侧边**——选远离 pill 的那一侧（`pos.x ± (w/2 + 4 + 16)`）。

为此把 label / `actionPillRect` 的计算提到注码之前，pill 的绘制仍在原位（顺序不影响层级）。

### 11.3 测试：从「挑几个场面」改成「2~9 人桌全扫」

第 20 节改写成 2~9 人桌逐座位扫描（复刻注码两级让位），断言：标签不压注码、不压公共牌/底池、不出屏、不飘出桌面，注码不压公共牌；另保留我的标签在面板左、`RAISE_PANEL` 位置、底牌留边 ≥70px、加注面板按钮在框内。条数从 15 并成更硬的 2 条 + 4 条，所以 runtime 总数 235 → **234**（不是回归）。

### 11.4 基线（0.3.0）

`npm test` 13 套件全绿：engine 372 / **runtime 234** / cards 138 / cloud 47 / room-sync 81 / opponent-stats 23 / sdk 12 / store 46 / highlights 20 / 语法 74 文件 / check-minigame 18 / pack-rules 22 / cloud-migration 38；`npm run pack` → **44 文件 / 820.7 KB**（压缩后 278.7 KB）。9 张预览全部重生成，肉眼复核 01/03/08 三张代表场面：标签与注码分处面板两侧或错开上下带，无飘出桌面、无压公共牌。

---

## 12. 牌面重设计：花色改矢量（0.4.0）

用户看 `08-8max-empty-seats`（好友房 8 人桌，Q♣ / Q♥）报「♣♦ 看着很拥挤、还大小不一」。放大 2 倍裁剪核对后确认这是**结构性缺陷，不是数值问题**：

| 症状 | 根因 |
| --- | --- |
| 拥挤 | `card()` 画了三样东西——左上角点数（`h*0.36`）、紧贴其下的花色字形（`h*0.25`）、再在 `h*0.55` 叠一颗中央大花（`min(w,h)*0.5`，`w≥30 && h≥42` 时触发；我的底牌 32×44 正命中）。三者沿对角线串成一串 |
| 大小不一 | 花色用 Unicode 字形 `♠♣♦♥`，四个字形在各字体里的字号占比、基线、字宽都不同：♦ 显瘦小、♣ 显胖 |

### 12.1 花色改矢量：`widgets.suitShape()`

四花共用一套「100 高、宽按形状给」的设计框，`k = s/100`，所以同一 `s` 下**高度完全一致**，只有宽窄不同（和真印的花色一样）：

| 花色 | 构成 | 设计框宽高 |
| --- | --- | --- |
| 红桃 | 心形贝塞尔（尖端 +50、瓣顶 −50、中间凹口 −34，宽 ±48） | 96 × 100 |
| 黑桃 | 心形上下翻转，两瓣在中心收拢到 (0,26) 不留缺口，梗 `24..50` 从主体内侧起插 | 80 × 100 |
| 梅花 | 三圆 `[0,−25]/[−25,9]/[25,9]`、`r = 22k`，梗 `−14..50`（顶端埋进上圆实心区） | 94 × 97 |
| 方块 | 四边微弧的菱形，宽 ±42（从 ±34 加大，治「显小」） | 84 × 100 |

两个必须记住的坑：

1. **梗不能和主体同一次 `fill`**。两段子路径绕向相反，非零环绕规则会把重叠区挖成白洞——第一版黑桃底部出现白色 V 缺口、梅花梗两侧出现白缝。修法：主体 `beginPath+fill` 之后，`stemPath()` 内部再 `beginPath+fill` 一次。
2. **黑桃不能靠「把心压扁」腾出梗的位置**。试过 `body = 0.9` / `0.94` 两档：压得越扁参数量越离谱（0.94 时心体已经顶到设计框底部，梗只剩两条小方脚，看着像倒心）。最终改成**黑桃自己的独立路径**（体 77 高、宽 ±40），梗从 +24 起、上宽 ±8 下宽 ±6，比例才像真黑桃。

### 12.2 牌面排版：点数在上、花色在下居中

去掉「角上一颗花色 + 中央大花」，只留两组元素，从 28×38 的对手底牌到 52×74 的公共牌共用一套比例：

- 可见区 `vh = max(12, h - tuck)`，`opt.tuck` 由布尔改成**数字**（被座位面板压住的像素高，`table-render.js` 传 `SEAT.cardTuck = 10`）；
- `rankSize = round(vh * (isTen ? 0.44 : 0.52))`、`rankCy = y + round(vh*0.35)`；
- `suitSize = round(vh * 0.32)`、`suitCy = y + round(vh*0.76)`，全部居中、`weight 700`。

逐档核对（对手牌可见 28px）：点数 4.1~17.1、花色 16.9~25.3，都在可见区内。

### 12.3 顺带修左下角日志面板

`renderLog` 原来用 `text(..., { maxWidth: w-20 })` 让 canvas **水平压缩**整行，摊牌那句长文案被挤成扁字。先试「花色也走矢量 + 手动折行」，但 10px 下矢量花色退化成白色圆斑（♠/♣ 不可辨认），该方案作废（`handText/handWidth/handLayout` 已从 `widgets` 删除）。

最终：保留字体字形，新增本地 `wrapRows()` 预估行数，从最新一条往下排、总行数 ≤3，面板高度 `12 + rows*19` 且底部锚定 418，宽度 200 → 208，用现成的 `wrapText(..., { maxLines })` 绘制。摊牌长句现在是折行的完整句子，不再是压缩字。

### 12.4 测试与基线（0.4.0）

新增 `tests/test-card-ui.js`（37 项断言，自建录制式 ctx）：四花包围盒高度贴合设计档（容差 0.88~1.02×）且四花高度差 ≤10%；一牌只有 1 处文字（点数、居中、weight 700）、方块只有 1 条花色路径、花色整在点数下方；`tuck 10` 时点数与花色都在可见区内、花色宽度 ≤ 牌宽−4；点数随牌高递增、「10」字号小于单字符；牌背不画文字且 ≥2 次填充。

`npm test` 14 套件全绿：engine 372 / runtime 234 / cards 138 / cloud 47 / room-sync 81 / opponent-stats 23 / sdk 12 / store 46 / highlights 20 / **card-ui 37** / 语法 74 文件 / check-minigame 18 / pack-rules 22 / cloud-migration 38；`npm run pack` → **44 文件 / 825.0 KB**（压缩后 280.7 KB）。

`scripts/preview-table.js` 的录制器补了 `bezierCurveTo`（原来只支持 M/L/arc/arcTo/rect），9 张预览全部重生成。`CLAUDE.md` 约定 11 改写为「花色一律用 `suitShape()` 矢量画，不要改回字形；`tuck` 传数字」。

---

## 13. 昵称 / 房间管理 / 好友房 SNG（0.5.0）

### 13.1 玩家名称默认读微信名

微信 2022-10 之后 `wx.getUserInfo` / `getUserProfile` 一律返回匿名数据（灰头像 + 「微信用户」），且小游戏的 `input` 组件没有小程序那套 `<input type="nickname">`。所以做成「机会性读取」：能拿到真昵称就自动补，拿不到就引导手填——不弹强制授权，也不拖慢首屏。

- `logic/utils/auth.js`：新增 `ANON_NICKS`（`微信用户 / WeChat用户 / wechat用户 / Wechat用户`）、`readWechatNickname()`（`typeof wx.getUserInfo !== 'function'` 直接返回 null；3s 超时兜底；`success` 里 trim + 非匿名 + 截 `NICK_MAX`；`fail`/异常都 resolve null，永不 reject）、`autoNickname(profile)`（只在 `isDefaultNickname` 时读，`saveNickname` 失败返回 null 不抛）。
- `login()` 在 `ensureProfile()` 之后**不 await** 补昵称：`if (this.isDefaultNickname(profile.nickname)) this.autoNickname(profile).then(n => { if (n) profile.nickname = n; }).catch(() => {})`。授权弹窗不能卡住首屏。
- 首页 `src/scenes/home.js`：昵称还是占位值时头像右侧画 `设昵称` 按钮（`x248 y74 w74 h22`、金框），抽出 `_editNickname()`（原 `_settings()` 里 idx===0 那段逻辑挪进来，默认昵称时 prompt 预填空串），`_settings()` 对应分支改调它。

### 13.2 首页「进行中的房间」可解散 / 删除

复用已有的 `auth.closeRoom(roomNo)`（active → 有对战置 `ended` 保留 7 天复盘；没开打置 `closed` 立即消失）和 `auth.purgeRoom(roomNo)`（真删，连复盘一起）。

- 每行两颗小按钮：`进入/复盘`（`x756 y+3 w52 h20`，tag `room:enter:<roomNo>`）+ `解散/删除`（`x814 y+3 w62 h20`，`variant:'danger'`，tag `room:del:<roomNo>`）；行内状态文案起点 476，SNG 房间额外画一枚 `SNG` chip。
- 新增 `_refreshRooms()`、`_removeRoom(room)`（按 `status === 'ended'` 决定 purge 还是 close，带 `router.confirm` 二次确认 + loading/toast + 刷新列表）、`_enterRoom(room)`（ended → `ReplayScene`，否则 `TableScene`）、`_roomParams(room, host)`。
- 原来只走 actionSheet 的 `_myRooms()` 改成两级菜单：房间列表（最多 8）→ `['进入牌桌', '解散房间']` 或 `['看复盘', '删除房间（连同复盘）']`，覆盖首页只画 4 行时的管理需求。
- 超过 4 个房间时，标题行右侧（`x468 y218`，`font.xs`，`C.dim`）写「共 N 个 · 列表只显示 4 个，点『我的房间』管理」。这句原本放在第 5 行位置会撞分隔线，已挪到标题行。

### 13.3 好友房 SNG 赛制（建房可选 + 涨盲间隔）

关键点：`mode` 必须继续是 `'friend'`——进房、云同步、空位、房主权威全挂在它上面。所以不动 `mode`，另加派生位：

```js
this.sngMode = (mode === 'sng') || (mode === 'friend' && !!params.sng);
this.blindSec = this.sngMode ? Math.max(30, Number(params.blindSec) || SNG_BLIND_SEC) : 0;
```

`blindSec` 单位是秒：AI-SNG 缺省 180，好友房建房可选 60/120/180/300。

- `src/scenes/table.js` 里 17 处 `this.mode === 'sng'` / `!==` 精确换成 `this.sngMode` / `!this.sngMode`（buyIn/sb/bb、`startGame` 复位、`_startHand` 淘汰检测、`_onHandEnd` finalize、`_sngRecordEliminations`、`_sngDetectEliminations`、`_sngCheckFinalize`、`_sngFillMissingPlaces`、`_onMatchEnd` 两处、`restart` 里的 sb/bb、站起闸门、涨盲 tick）。**保持不动**：`seatCount`（`mode === 'sng' ? 9 : 选的 max`）、所有 `(mode === 'ai' || mode === 'sng')` 的 AI/读人统计口径。
- 涨盲 tick 只在房主权威端跑：`if (this.sngMode && !this.remoteMode && this.blindSec > 0 && Date.now() - this.sngBlindAt >= this.blindSec * 1000)`。好友端镜像不自行涨盲，等房主广播盲注级（`snapshot()` 本来就带 `sb/bb`），避免两边各涨一次错位。
- `_enterFriend()` 加「赛制以房间行为准」：`room.game_mode === 'sng' && !this.sngMode` 时补 `sngMode/blindSec/buyIn 2000/sb 15/bb 30/buyTotal`——好友端即使没带参数也跟随房主选的赛制。
- 站起菜单条件加 `!sngMode`（SNG 不允许中途站起，与 AI-SNG 口径一致）；补码本来就只限 `mode === 'ai'`。
- 云端：`cloudfunctions/pokerApi/index.js` 的 `rpcCreateRoom` 新增 `p_mode`/`p_blind` 夹取（只认 `sng`，`blind` 钳 30..600、缺省 180，cash 恒 0），房间 doc 落 `game_mode`/`blind_up_sec`，返回同名字段。`auth.createRoom(mode, maxPlayers, durationMin, gameMode, blindUpSec)` 传参并回填（服务端回传优先）。
- 建房交互改成三步：人数(2/4/6/8/9) → 赛制(`普通玩法（可补码 · 不涨盲）` / `SNG 淘汰赛（涨盲 · 打到冠军）`) → 普通走时长档(不限/30/60/90)、SNG 走涨盲档(`1/2/3/5 分钟`) → `[60,120,180,300]`。
- 渲染 `src/ui/table-render.js`：好友房标题 `好友房 · 房号` +（SNG 时）`· SNG`；`tableSubtitle()` 等待室为「房间 X · SNG 淘汰赛/普通玩法 · 等待入座」，进行中在盲注后追加「房主端 `涨盲 m:ss` 倒计时 / 镜像端 `每 N′ 涨盲`」；结算标题改判 `scene.sngMode`；等待室房号行加「· SNG 淘汰赛（N 分钟涨盲）」；非好友等待室文案改「固定 2000 筹码 · N 分钟涨盲 · 最后存活夺冠」。
- 新增 `migrations/005-friend-room-sng-mode.sql`：`poker_rooms` 加 `game_mode`（default `'cash'`）+ `blind_up_sec`（default 0）+ 三条 CHECK（枚举、0..600、cash 必须 0）；**先 `DROP FUNCTION IF EXISTS public.poker_create_room(integer, integer)`** 再建四参版（否则默认参数会让 rpc 变成 ambiguous function），并 `GRANT EXECUTE`。

### 13.4 测试与基线（0.5.0）

`tests/test-minigame-runtime.js` 新增第 19 节（微信昵称 5 条：非匿名才补 / 匿名不覆盖 / 手动昵称优先 / 超时兜底 / `设昵称` 入口与房间行 tag、几何）和第 20 节（建房 rpc 入参与服务端回填、`_roomParams` 映射、涨盲 60s 后 30/15 → 60/30 且引擎同源、`blindSec = 0` 不涨、`remoteMode` 不涨）。新增段里有 `await`，所以 `.then(() => {` 改成 `.then(async () => {`。断言 234 → **257**。

`npm test` 14 套件全绿：engine 372 / **runtime 257** / cards 138 / cloud 47 / room-sync 81 / opponent-stats 23 / sdk 12 / store 46 / highlights 20 / card-ui 37 / 语法 75 文件 / check-minigame 18 / pack-rules 22 / cloud-migration 38；`npm run pack` → **44 文件 / 834.6 KB**（压缩后 283.9 KB，上限 4MB）。

`scripts/preview-table.js` 新增第 10 张场景 `10-friend-sng`（6 人好友房、盲注 15/30、顶栏带 SNG、副标题带「涨盲 3:18」），10 张预览 2x 重生成。

---

## 14. 好友房 SNG 开局修复 / 自定义涨盲 / 房间分页（0.5.1 review）

### 14.1 修掉的三个真问题

**① 开局座位沿用等待室预建的 `game`（最严重）**
`_pollFriend` 在 `waiting` 阶段就会 `if (!this.game) this.game = this._buildGame()` 预建一份局——此时云端还没有任何好友行，所以建出来的只有房主在座、其余全 `sittingOut`。房主点「开始牌局」原样复用它 → 引擎 `startHand` 报「不足 2 名玩家」。普通玩法直接 `_onMatchEnd()` 判本桌结束；SNG 更糟：走进 `_sngDetectEliminations → _sngFillMissingPlaces`，所有人筹码都 >0，被按 stack 降序硬塞名次，表现为「刚开局就被判第 6 名直接结算」。

修法分两层：
- `startGame(opts)`：带 `opts` 时一律 `_buildGame(opts)` 重建；`startFriendGame()` 开局前先 `await roomSync.poll(room)` 拿在线行，按 `isOnline` 组 `humanSeats/names` 再建局（云端在线行是权威，不用本地猜测）。
- `_startHand()` 失败分支：SNG 不再调淘汰检测，改走新增的 `_abortToWaiting()`——清定时器、`phase='waiting'`、重建 `waitSeats`，并给好友端广播 waiting 态，房主补人后重新开局。

**② 云端 poll 失败时「闸门通过、建局只算我一人」**
原代码在 `occupied <= 1` 时把 `waitSeats` 的计数当兜底：人数够、`humanSeats` 却仍是 `{0:true}`，`startHand` 依旧失败。改成把 `waitSeats` 里已合并的真人行（`occupied && !empty && !isBot`）补进 `humanSeats`，再做人数闸门——与建局用的是同一份座位表。

**③ 自定义涨盲把小数读错**
`Number(String(raw).replace(/[^\d]/g,''))` 会把 `1.5` 变成 `15`（直接超上限被拒），`3.5` 变成 `35`。改成只去非数字非小数点（`/[^\d.]/g`），`3.5 → 210s`、`2分钟 → 120s` 都正确。

### 14.2 新增的加固

- **推进看门狗**（`update()` 尾部）：`!remoteMode && phase==='playing'` 时用「手数:街:行动座位:当前注:底池」做指纹，同一指纹停滞 >32s 就按合法动作强制过牌/弃牌并 toast。阈值比常规 20s 本人倒计时 / 30s 好友超时略大，只兜真正的异常路径（AI 定时器丢失、好友动作上行被吞、涨盲后两端错位）。这是「加注后整桌不动」的兜底。
- **昵称读取撤定时器**：`readWechatNickname()` 拿到结果就 `clearTimeout`，不再让小游戏后台白挂 3 秒。
- **`*.miora` 排除**：工作台会在仓库根生成 `将项目重构为微信小游戏架构.miora` 这类会话元数据，加入 `.gitignore` + `scripts/pack-rules.js` 的 `EXCLUDE_SUFFIX` + `ciIgnores()`，`check-pack-rules` 补一条断言守它不进代码包。
- **房间列表分页**：`wx.showActionSheet` 的 `itemList` 上限是 **6 项**，原来 `slice(0, 8)` 一次塞 8 项，超限真机直接 `fail`（表现为点开没反应）。改成每页 5 个房间 + 1 个「更多房间（还有 N 个）/ 返回第一页」，索引按当前页 `list` 取。
- **版本号收口**：`package.json / pack.js / upload.js` 统一到 0.5.1（此前 `pack.js` 还停在 0.3.0、`upload.js` 的 desc 是 0.2 时代的文案），`upload.js` 的 desc 换成本轮内容。

### 14.3 测试与基线（0.5.1）

runtime 新增第 21/22 节：12 个房间分 3 页且每次 `actionSheet` ≤6 项、按当前页索引取到正确房间、解散确认命中 100005；自定义涨盲 7 分钟→420s、3.5 分钟→210s、「2分钟」→120s、99 与取消都不建房；带在线座位表开局重建 game；poll 抛错时按 waitSeats 真人行建局；`startHand` 人数不足退回等待室且不写名次；看门狗 32s 强制推进。断言 257 → **273**。

`npm test` 14 套件全绿：engine 372 / **runtime 273** / cards 138 / cloud 47 / room-sync 81 / opponent-stats 23 / sdk 12 / store 46 / highlights 20 / card-ui 37 / 语法 75 文件 / check-minigame 18 / **pack-rules 23** / cloud-migration 38；`npm run pack` → **44 文件 / 839.7 KB**（压缩后 285.6 KB）。

`CLAUDE.md` 补约定 13（赛制只判 `sngMode`、涨盲只在权威端）/ 14（等待室预建的 game 必须按在线行重建、`startHand` 失败走 `_abortToWaiting`）/ 15（`showActionSheet` ≤6 项要分页）。

---

## 15. UI 复查与三处改动（0.5.2）

### 15.1 等待室：「我」单独一行，其他玩家两列对齐

原来 `renderWaiting` 把整个 `waitSeats` 直接铺成两列网格，座位 0（我）只是**左上角第一个格子**、字号/底色和好友完全一样：9 人桌时第一眼找不到自己，也看不出「我」和好友的区别（真机截图反馈的就是这一点）。

改成两段式：
- **我这一行**：`x+24 / 宽 372 / 高 26`，金框 + 金色加粗名字（`你（我）`），状态右对齐；下面一条 `C.goldDim` 分隔线。
- **其他玩家**：两列 `178×22`、列距 16，按座位顺序填，空位排在后面（好友房空房仍显示「空位」）。
- 整块（我 + 分隔线 + 网格）在「副标题下沿 ~ 按钮上沿」之间**垂直居中**（`listMinTop`→`listMaxBottom` 算偏移）。硬编码起点会出现 9 人桌内容贴顶、下方空一大块看着像没排完。
- 行距按行数压缩：`rowStep = min(24, floor((86-22)/(rows-1)))`，9 人桌 4 行也不会压到「开始牌局 / 开始游戏」按钮。

预览新增 `11-sng-waiting`（9 人 SNG 等待室，就是真机截图那个场面）。

### 15.2 加注面板：让开底池胶囊，去掉被压掉半截的提示行

真机/预览都能看到两个问题：
1. 面板 `y=248` 压住底池胶囊（`chipAt(CX, 232)` 高 26 → 232..258），「底池 120」被切掉下半行；
2. 面板底部那行「池 120 · 无需跟注」落在 `y+112=360`，被下方行动栏按钮（378 起）压掉。

改法：`RAISE_PANEL` 由 `{420×126, y:248}` → `{420×117, y:259}`——顶边让开底池（259 > 258），下沿停在 376（行动栏 378 起，留 2px 缝）；内部行距同步收 2px（预设档 `y+50→y+48`，第三行 `y+80→y+78`）。底部提示行**直接删掉**：池与需跟注在桌面（底池胶囊 + 行动栏提示）本来就有，加注时不需要重复，也没有空间。

### 15.3 对手读数卡：本手统计并入标题行，读人提示从 2 行回到 3 行

原布局里「本手：入池 是 · 翻后 2 次加注」独占一行（`oppY`），5 条风格条又各占 16px，结果读人提示框只剩 63px ≈ **2 行**，长一点的马脚文案被截断，「打法风格」标题也贴着第一条。

改法：本手统计改到**「打法风格」同一行的右侧**（左标题 / 右数据，`align:'right'`），省下的 14px 全给提示框；`styleTitleY` 与第一条的间距由 8 → 10，`tell.textY` 由 `+26` → `+28`、`maxLines` 按 `(h-32)/lineHeight` 反算。无风格条的降级卡（好友房真人）仍让本手统计独占一行，不会和提示框边框叠字。

### 15.4 复查结论（看过 03/05/06/07/09/10/11 七张 2x 预览）

- 已修：等待室「我」分区、加注面板压底池/压提示行、读数卡行距与提示框高度。
- 观察但**未改**（不影响可读性，改起来收益低/风险高）：结算卡背后的座位面板会露出半截筹码数字（模态卡本来就压暗桌面）；9 人桌行动倒计时 `9s` 胶囊会贴到邻座牌背；对手读数卡上「本手 入池 是 · 2 次加注」比较长，右侧已接近「打法风格」字样，若再加内容需要重新排版。
- 预览脚本坑：`makeScene` 不会自动从 `mode` 派生 `sngMode`，构造结算/等待场景时要显式传 `sngMode: true`，否则标题退回「本桌结算」、副标题退回难度行（第 6/11 号场景踩过）。

### 15.5 测试与基线（0.5.2）

runtime 274 项：读数卡新增「提示框可容 3 行」「本手统计与打法风格同基线」两条断言；加注面板下沿断言由 `≤374` 改 `≤376`（配合新几何）。`npm test` 14 套件全绿；11 张预览 2x 重生成。

---

## 16. 等待室自适应分行 + 加注默认最小 / 点数字自定义（0.5.3）

§15.1 把「我」**无条件**单独占一行，用户看 8 人好友房预览后指出：偶数桌时「我」独占一行反而把两列网格挤成 4 行不等长，要求**按奇偶自适应**——奇数总数（其余玩家为偶数）才单独占行，偶数总数并回两列网格保持原样。

### 16.1 `waitSplitMyRow(total)`

导出纯函数：`total > 2 && total % 2 === 1`。9 人桌 → true（我独占 + 其余 8 人两列），8 人桌 → false（并回两列网格，我在左上第一格仍用金框/金色加粗/「你（我）」后缀区分）。

`renderWaiting` 重写座位区：
- 抽出内部 `drawSeat(s, sx, sy, w, h, isMine)` 供两种布局共用：金框 + `theme.font.sm` + weight 700 + `C.gold` + `（我）` 后缀；`ready || isMe` 视作已准备（自己永远算准备）。
- merge 分支：`rows = ceil(seats.length / 2)`、`rowStep = min(24, floor((128 - 22) / (rows - 1)))`，从 `listMinTop`（好友房 `y+100` / 非好友 `y+70`）垂直居中铺满两列。
- split 分支维持 §15.1 几何（我一行 + `C.goldDim` 分隔线 + 两列 178×22）。

预览新增 `12-friend-8max-waiting`（8 人坐满、走 merge 分支）。

### 16.2 加注面板：默认最小 + 金额可点自定义

自定义加注入口本来就有（`presetsForStreet` 末档 `{k:'custom'}` → `onPresetTap('custom')` → `openCustomRaise()` → `router.prompt`），问题是：

1. `openRaise()` 初始值取区间中点（`(min+max)/2` 取整到 10 的倍数）——一开面板就是 160，抬注额要自己往回减；
2. 「自定义」只是第 6/7 个预设小按钮，9px 字、不明显，玩家不知道能自己输。

改法：
- `openRaise()` 默认值直接取 `legal.minRaiseTo`（仍夹进 `[min,max]`）。想加更多用预设档、`±20`、或点金额。
- 金额文本旁加 9px 小字「点数字自定义」，并在金额区（`x+66, y+8, 78×28`）加热区 `tag: 'raise:custom'` → `openCustomRaise()`；面板头右下的我的底牌不在此热区内。
- `openCustomRaise()` 输入后按合法区间夹取并明确告知：越界 toast `超出范围，已取 N（min~max）`，正常则 `加注至 N`。原来的静默 `setRaiseTo` 夹取会让玩家以为输入没生效。

### 16.3 测试与基线（0.5.3）

runtime 274 → **280**：`waitSplitMyRow(9)===true`、`(2/6/8)===false`；`openRaise()` 默认等于 `minRaiseTo`；面板渲染出 `raise:custom` 热区；自定义输入越界夹到最大 + toast 前缀「超出范围」、区间内按输入值生效（用同步 thenable 桩保持断言同步，避免测试文件顶层 `await` 触发 `ERR_AMBIGUOUS_MODULE_SYNTAX`）。

`npm test` 14 套件全绿：engine 372 / **runtime 280** / cards 138 / cloud 47 / room-sync 81 / opponent-stats 23 / sdk 12 / store 46 / highlights 20 / card-ui 37 / 语法 75 文件 / check-minigame 18 / pack-rules 23 / cloud-migration 38。12 张预览 2x 重生成，肉眼复核 05（「点数字自定义」与加注至同行、不与预设档/底牌相交）、11（9 人分裂分行）、12（8 人并回两列）。版本号 0.5.3 三处同步（`package.json` / `pack.js` / `upload.js`）。


## 17. 2026-12-31 全量 review 修复批（0.5.5）

> 范围：对 0.5.2（`bf0beb8`）全量 review 后的 P0/P1/P2/P3 清单逐项修复；5 个子任务并行（运行时/首页/牌桌/云函数/引擎），主会话统一验收。

### 17.1 P0 阻断

- **邀请链接冷启动退路**：分享链接 `reLaunch` 后场景栈只剩 1 层，「房间不存在 / 进入失败 / 离开房间」走 `router.back()` 返回 false 会卡死在桌页。新增 `TableScene._exitToHome()`：back 失败且 `reLaunch` 存在时 `reLaunch(HomeScene)` 兜底；`_enterFriend` 两个失败分支与 `leaveRoom` 都改走它；`openSettings` 的「离开牌桌」在好友房走 `beforeBack()` 保留确认弹窗。
- **好友端结算不再显示房主数据**：房主结算广播新增 `summaryBySeat`（按房间座位号逐座一份）；好友端 `_summaryForGuest(state)` 优先取自己那份，回退本地现算；`sngMode` 时回写 `sngPlacement`。`shareResult` 改为三档文案（赢 / `net===0` 打平 / 亏），不再出现「赢了 0」。

### 17.2 P1

- **限时房间 `roomEndAt` 口径统一**：`_computeRoomEndAt(durMin, createdAt)` 以房间行 `created_at` 为基（两端算出的到点一致）；`_enterFriend` 读 `room.duration_min/created_at`；等待室到点也结束（房主 `closeRoom` + 离房，不生成假结算）；房主广播 waiting/playing/ended 快照都带 `roomEndAt`，好友端同步。
- **好友选座避开房主机器人 + 在座人数去重**：`_usedRoomSeats(rows, hostState)` 合并真人行与房主广播 waiting 里的机器人座位；`_occupiedCount` 用 Set 按座位号去重，不再把人/机重叠座位算两遍。
- **好友端镜像日志回填（引擎）**：`loadSnapshot` 把 `snap.log` 按座位重映射（房座位号 → 本地座位号，支持 `座位0、2` 多座位列表，未知座位原样保留）复制为全新对象回填 `game.log`，并清空 `game.events`（镜像端无事件流）；不修改入参快照。`table-render.actionTagEntries` 正则补 `不足额全下` 与 `下注`，`_markNewRemoteLog` 用本机时钟给新增条目打 `t` 驱动脉冲高亮。
- **好友端倒计时与读数卡**：房主 playing 广播带 `turnDeadline`（我行动 → `TICK_MAX`，远端真人 → `ACTION_TIMEOUT_SEC`）；好友端 `remoteDeadline → tickLeft` 显示剩余秒数；`showOpponentCard` 在 `remoteMode` 直接返回 null，渲染层长按命中同步关闭。
- **云函数写 rpc 事务化**：`cloudfunctions/pokerApi/index.js` 的 5 个写 rpc（consume / claimDaily / claimHands / recordHand / createRoom）走 `db.runTransaction`；事务内不支持 `.where()`，幂等流水改用确定性 `_id`（`ledgerDocId(uid, token)`）+ 事务外旧流水预查；建房房间文档 `_id = 'room_' + 房号`，`p_dur` 夹取 0..600 分钟；`getAll` 用 `.skip()` 分页（单页 1000，上限 20000 行）；`rpcPurgeRoom` 连带清 `poker_room_seats` 座位行，replay 按 `room_no` 全删。
- **高光一手一条**：`_onHandEnd` 落过高光记录 `_highlightHandNo`，`_sngCheckFinalize` 夺冠分支在同一手跳过重复入档；`highlight-store.summarize` 的 streak5 文案「连胜 N 局」改「连胜 N 手」。

### 17.3 P2

- **SNG 涨盲封顶 + 分钟格式化**：`sngBlindCap() = max(30, min(30×16, buyIn/2))`（480），到达后 `sngBlindCapped = true` 只 toast 一次并停止翻倍（`startGame`/`restart` 复位）；涨盲间隔文案统一 `table-format.fmtMinutes()`（45→「45 秒」、180→「3 分钟」、210→「3.5 分钟」）。
- **首页/战绩**：赛制选项「普通玩法（可补码 · 不涨盲）」→「普通玩法（不涨盲）」（好友房补筹未实现）；签领房卡按 `gained` 区分 toast 并回写 `globalData.profile.room_cards`；AI 对战两步选择（难度 3 档 → 人数 5 档 `[2,4,6,8,9]`，均 ≤6 项）；`onResume` 重拉我的房间。
- **安全区/胶囊避让**：`env.getWindowMetrics` 增加 `menu`（`getMenuButtonBoundingClientRect`），`GameCanvas.resize` 换算设计坐标 `insets {left, top, right}`，`widgets.topBar` 按 insets 内缩返回键/右侧按钮与 extras；默认 926×428 窗口全 0，布局不变。
- **气泡/合规文案**：快捷聊天气泡顶边钳到 ≥48 不压顶栏；每日一题底部合规文案 y 388 → 398（让开结果面板底边 386）。
- **进度存档补全**：`_saveProgress` 增加 `level/buyTotal/blindSec/sngBlindLevel/sngPlaces/sngNextPlace/sngBlindLeftMs`；恢复时 `_restoreBaseFields` 在 `startGame` 前复原基础参数，`_applyRestoreSng` 在 `startGame` 后装回赛制状态；恢复期间 `_restoringSng` 让淘汰记账静默（不弹「被淘汰」toast/不提前终局，名次表以存档真值为准）。
- **死代码 / 时钟 / toast**：删除 `toggleSound`；`SceneManager.toast` 只留 canvas toast（`env.showToast` 不再双层显示）；主循环 `_resetClock` 在 onShow/onHide 后下一帧重置 `lastTs`，不再混用绝对时间戳与 rAF 时间戳；复盘页 `this.room` 透传给分享。

### 17.4 P3 文档

`CLAUDE.md` 对齐：14 套件、引擎 403 项、预览 11 张、迁移 000~005、打包版本 0.5.5；新增约定 16~20（`_exitToHome`、insets、镜像日志回填、好友端权威字段、云函数事务化）。

### 17.5 测试与基线（0.5.5）

- test-core 372 → 403（+31，【8d】镜像快照日志回填）
- test-minigame-runtime 274 → 329（+55，§23.1~23.12：出口/结算按座位/限时/选座/镜像日志/倒计时/读数卡/高光幂等/涨盲封顶/分享打平/进度存档/SNG 恢复静默）
- test-cards 138 → 147（+9，首页赛制文案 + 领卡回写 + AI 两步选择）
- test-cloud-integration 47 → 52（+5，云函数事务化/purge 清座位/p_dur 夹取/分页守卫）
- `npm test` 14 套件全绿（EXIT=0）；`node --check cloudfunctions/pokerApi/index.js` 通过；引擎双副本 `cmp` 一致；版本号 0.5.5（合并远端 0.5.3/0.5.4 之后）。

---

## 18. 每手结束弹出单手结算单（0.5.6）

> 需求：游戏过程中每手结束后弹出结算单，展示各玩家盈亏情况，然后开始下一手。对照旧小程序（`resultModal`）补齐小游戏版缺失的单手结算层。

### 18.1 数据推导：`handSettlement(game)`

`logic/utils/table-view.js` 新增纯函数（与 `diffActLabels` / `markBest` / `buildStyleBars` 同类，无 this、无 wx）：
- 口径与引擎写 `p.net` 一致：`net = 本手赢得（result.awards 按座位合计）− 本手投入（players[].committed）`；正常结算 `awards` 合计 === 全体 `committed` 合计，所有行 `net` 之和恒为 0。
- 每行 `{seat, name, committed, awarded, net, isMe, isWinner, folded, handName}`，`handName` 取 `result.evals[seat].name`（弃牌/未摊牌为空）。
- 参局过滤：`sittingOut` 且无投入无赢得不计；`folded && stack<=0` 且无投入无赢得（已淘汰未发牌）不计；中途站起但 `committed>0` 仍计入（否则账面不守恒）；弃牌零投入的在座玩家仍列出（盈亏 0）。判定不依赖 hole 可见性，本地权威端与好友镜像端（弃牌者 hole 为 null）同口径。
- 排序：净盈亏降序，同额按座位号升序；`pot = 各行 awarded 之和`。

### 18.2 渲染：`renderHandSettlement`

`src/ui/table-render.js` 在 `renderLog(g, scene)` 之后、教练/对手卡层之前，当 `scene.phase === 'playing' && scene.game && scene.game.result` 时绘制弹层（`handSettlementLayout(rowCount)` + `fmtHandNet`）：
- 遮罩 `(0, 46, 926, 382)` 压暗桌面，面板宽 452、行高 22、`headerH 52 + n×22 + footerH 46`，n 夹取 1..9，在顶栏下方（y≥46）垂直居中。
- 标题「第 N 手结算」+ 右侧「共 n 人 · 底池 X」；列头 玩家 / 牌型 / 结果 / 投入 / 赢得 / 盈亏；行内赢家高亮绿条、`（我）` 后缀（seat===0，镜像端已按本座重映射）、结果列 `handName || (isWinner ? '获胜' : folded ? '弃牌' : '—')`、盈亏按正绿/负红/零灰着色。
- 页脚：本地权威端显示 `nextHandAt` 倒计时提示（`N 秒后自动开始下一手` / `即将自动开始下一手`）+「下一手」按钮（`scene.nextHand()`）；`remoteMode` 居中显示「等待房主开下一手…」，不显示按钮与倒计时。
- 与局级结算 `renderSettlement`（`phase === 'result'`）互斥；`renderGame` 里旧的「手结束横幅 + 下一手按钮」及本手结束后的底池/边池绘制已删除，由结算单接手。

### 18.3 时序：`HAND_END_DELAY_MS = 5000`

`src/scenes/table.js`：`_onHandEnd` 末尾 `nextHandAt = Date.now() + HAND_END_DELAY_MS` 并挂 `nextTimer = this._later(() => this.nextHand(), HAND_END_DELAY_MS)`（原 3600ms 定时器替换）。`nextHandAt` 为 0 表示未在结算单停留，供渲染层判断倒计时；`onEnter` / `_startHand` / `nextHand`（镜像端分支前也清）/ `_onMatchEnd` / `restart` / `_abortToWaiting` 全部复位清零，防上一手残留倒计时。SNG 终局手走 `_onMatchEnd` 不进结算单。

### 18.4 测试与基线（0.5.6）

- test-minigame-runtime 339 → **390**（+51，§24.1~24.9）：
  - 24.1 摊牌 4 人 seed 42：4 行、底池 80、零和、赢家 net +60 + handName、`isMe`、排序；
  - 24.2 弃牌局 3 人 seed 7：3 行、底池 30、赢家 +10 无 handName、零投入弃牌者 net 0、SB 弃牌 −10；
  - 24.3 边池 100/300/1000：2 条 awards 行、底池 700、座位 2 赢得 700 净 +400，其余 −100/−300；
  - 24.4 合成过滤/座位映射/null 安全；
  - 24.5 `fmtHandNet` 与 `handSettlementLayout` n=1..9 的高度/纵坐标/列顺序/按钮在面板内/夹取 1..9；
  - 24.6 本地渲染：`btn:下一手` 热区命中、标题、行含（我）与 +60 与三条 −20、牌型/投入/赢得/盈亏列、倒计时文案、旧横幅文案不存在、点按钮进下一手（`nextHandAt===0 && nextTimer===null && handNo===2 && result===null`，第二手不显示结算单）；
  - 24.7 镜像端 `loadSnapshot(snap24, 2, {})`：重映射后本座 0 号 +60、等待房主文案、无倒计时、无 `btn:下一手`；
  - 24.8 `phase='result'` 无「手结算」而有「再来一局」；
  - 24.9 生命周期：初始 0、`_onHandEnd` 置 now+5000 与 nextTimer、`nextHand` / `_startHand` / `_onMatchEnd` / `restart` / `_abortToWaiting` 清零、SNG 终局保持 0。
- `npm test` 14 套件全绿（EXIT=0）：engine 403 / runtime 390 / cards 147 / card-ui 37 / cloud 53 / room-sync 81 / opponent-stats 23 / sdk 12 / store 46 / highlights 20 / 语法 75 文件 / check-minigame 18 / pack-rules 23 / cloud-migration 38。
- 预览：`02-6max-showdown` 场景已验证渲染出结算单（标题「第 1 手结算 · 共 6 人 · 底池 120」、六列齐全、苏晴（我）行、「即将自动开始下一手」与「下一手」按钮）。本机为 Linux，`scripts/preview-table.js` 的 `svgToPng` 只认 Windows Chrome/Edge 路径，未生成 PNG——`docs/ui-preview/02-6max-showdown.png` 基线仍是旧画面，需在 Windows 上跑 `npm run preview:table` 重生成（Linux 字体渲染与基线差 2~5%，不可直接覆盖）。
- `CLAUDE.md` 新增约定 23（单手结算单口径与 `nextHandAt` 清零点）、打包版本 0.5.6 三处同步（`package.json` / `pack.js` / `upload.js`；`upload.js` desc 更新）；引擎双副本未改（`cmp` 一致）。
