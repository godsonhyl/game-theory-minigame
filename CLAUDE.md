# CLAUDE.md — 微信小游戏版工程指引

> 2026-12-30 从「微信小程序」重构为「微信小游戏」。旧小程序页面时代的工程说明归档在 `docs/legacy/CLAUDE-miniprogram.md`；合规分析、引擎设计与服务端化蓝图见 `README.md` / `docs/`（仍然有效）。

## 架构总览

工程根即小游戏工程根（`project.config.json` 的 `compileType: "game"`，`miniprogramRoot: "./"`），AppID `wxab8e179de884e6b6`，横屏 `game.json`。无 WXML/WXSS/Page/App，全部 UI 在 Canvas 2D 上绘制。

```
/
├── game.js                     小游戏入口：require('./src/main').start()
├── game.json                   横屏 deviceOrientation=landscape
├── project.config.json         compileType=game，AppID，packOptions.ignore
├── core/poker-core.js          纯逻辑德州扑克引擎（权威源）
├── logic/                      共享纯逻辑层（原 miniprogram/utils，零转译复用）
│   ├── core/poker-core.js      引擎副本（与根 core/ 逐字节一致，测试守卫）
│   └── utils/                  auth / cloud / room-sync / sfx / advisor / hand-chart / review-check / 题库 / 存档 / 内联云 SDK
├── src/                        小游戏运行时与场景（Canvas UI）
│   ├── main.js                 启动器：登录、启动 query、主循环
│   ├── runtime/                env（getApp shim + wx 适配）/ canvas / input / scene / theme
│   ├── ui/                     widgets / table-render（主渲染+聚合导出）+ table-layout / table-settlement / table-log / table-overlays
│   └── scenes/                 home / profile / replay / puzzle / hand-chart / table（主类）+ table-constants / table-friend-sync / table-sng / table-ui-actions
├── tests/                      全部测试（tests/legacy 为旧页面时代归档，不纳入 npm test）
├── scripts/                    校验与工具（scripts/legacy 为 WXML 视觉回归归档）
├── prototype/                  浏览器可玩原型（对照参考）
├── docs/ migrations/           文档与云端 SQL 迁移（000~005）
├── pack.js / upload.js         打包 / miniprogram-ci 上传（type=miniGame）
└── private.<AppID>.key         上传密钥（.gitignore，禁止入库）
```

### 关键架构约定

1. **共享逻辑零改动复用**：`logic/utils/*` 与 `core/poker-core.js` 保持 CommonJS UMD，小游戏 `require` 直接加载。`env.js` 安装全局 `getApp()` shim 提供 `globalData`，`auth.js` 因此无需改动。
2. **场景栈替代页面路由**：`src/runtime/scene.js` 的 `SceneManager` 管理 `push/replace/back/reLaunch` 与 rAF 主循环；每个场景继承 `Scene`，实现 `onEnter/onExit/update/draw`，通过 `this.router` 访问路由与 wx 封装。
3. **设计坐标 926×428 横屏**：`GameCanvas` 等比缩放居中，所有场景用固定设计坐标绘制；`InputManager` 每帧收集命中区，触摸抬手（位移 < 16px）逆序命中触发。
4. **小游戏无 DOM input**：昵称 / 房号 / 自定义加注额通过 `wx.showModal({ editable: true })` 输入（`env.prompt`）。隐私声明据此收紧为仅 `Clipboard`（见 `tests/fixtures/privacy.json`）。
5. **好友房同步**：`TableScene` 复用 `logic/utils/room-sync.js` 的轮询模型，间隔按状态自适应（`_syncDelay()`：轮到我 / 动作待消化 600ms、别人在行动 900ms、本手结束 1500ms、等待室 2500ms，连续失败 200ms/次退避）。房主即房间 owner（`myRoomSeat=0`），按 `rowSeat` 直接映射引擎座位，并把云端在线真人行同步到 `isHuman`（决定 snapshot 底牌下发与 AI 调度跳过）；好友自选空位、镜像 `loadSnapshot`、动作经 `pushAction` 上行。
6. **合规红线不变**：`advise()` 仅练习模式；产品内无充值、无房卡买卖；棋牌版号 / ICP 为上架前置条件（见 README §0）。
7. **好友端也是可操作端**：`remoteMode` 只表示"非权威端"，不等于"只读"。镜像端轮到自己时照常渲染行动栏，动作经 `roomSync.pushAction` 上行、由房主 `_act` 应用；上行期间 `pendingAct` 锁按钮（房主消化或 6s 超时解锁），避免重复提交。房主广播的 state 里带 `legal`（当前行动者合法性），镜像端经 `loadSnapshot` 存到 `game.remoteLegal`，`TableScene._legal()` 优先用它——镜像自己算不出"短全下封锁加注权"这类细节。
8. **设置五项必须走 `settings.js`**：`fourColor / sound / vibrate / animation / aiUnlimited`，UI 入口是 `src/ui/settings-sheet.js`（牌桌顶栏「设置」与首页「牌桌设置」共用）。音效开关由 `sfx.play()` 统一读取，不要在调用点各自判断；历史遗留的 `soundOn` 键已废弃。
9. **教学层只服务练习模式**：教练建议（`P.advise(..., { practiceMode: true })` + `advisor`）在 `mode !== 'ai'` 或 `remoteMode` 时一律返回 null，与引擎侧 `practiceMode` 闸门构成双保险；对手读数卡吃 `logic/utils/opponent-stats.js`（本桌滚动统计，VPIP 一手只计一次、盲注与过牌不计），好友房同样可用（只是给的是真人数据）。长按判定在 `InputManager.onTouchEnd` 里按按住时长完成，没有定时器。
10. **牌桌布局只有一个来源**：座位环 `CX/CY/RX/RY`、面板尺寸 `SEAT`、公共牌 `BOARD` 都在 `src/ui/table-layout.js` 顶部，改尺寸后跑 `npm run test:runtime`——座位不重叠用的是 `seatBoxes()` 的真实矩形相交断言，不是拍脑袋阈值。
11. **配色与牌面样式只在 `src/runtime/theme.js` + `widgets.card()`**：新增颜色先看 `theme.color` 有没有现成键，不要在渲染代码里写死十六进制；牌面的花色一律用 `widgets.suitShape()` 矢量画（**不要**改回 ♠♣♦♥ 字体字形——各字体字号占比/基线不同，四花会大小不一）；`card()` 的 `opt.tuck` 传**数字**（被面板压住的像素高），字与花都收进可见区，`npm run test:card-ui` 守这条。
12. **改 UI 先看预览图，别直接上传真机**：`npm run preview:table`（`scripts/preview-table.js`）用纯 Node 的 Canvas2D→SVG 录制器跑真实的 `widgets.js` + `table-render.js`，再用本机 Chrome headless 截成 926×428@2x PNG，产出 15 个场景（6 人翻牌/摊牌、9 人翻前、教练卡、加注面板、结算卡、对手读数卡、8 人好友房空位、等待室空房、好友房 SNG、SNG 等待室、8 人好友房坐满、单手结算单 6 人 / 9 人、日志展开）到 `docs/ui-preview/`；手动跑脚本时它还会顺带写同名 `.svg`/`.html`，提交前删掉。
13. **赛制只用派生位 `sngMode` 判断**：`mode` 恒为 `ai`/`sng`/`friend`（好友房进房、云同步、空位、房主权威全挂 `'friend'`），好友房也想打淘汰赛时靠 `sngMode = mode==='sng' || (mode==='friend' && !!params.sng)` + `blindSec`（秒）表达；新增赛制逻辑一律判 `this.sngMode`，不要再写 `mode === 'sng'`。涨盲只在权威端跑（`!remoteMode`），镜像端只显示「每 N′ 涨盲」等房主广播盲注级。涨盲按 `table-constants.js` 的 `SNG_BLIND_LEVELS` 每级 ×2 翻倍推进（大盲 20/40/80/160/320，起始 10/20 = 100BB，2000 买入），`sngBlindCap()` 取末级 320，到达后 `sngBlindCapped=true` 只 toast 一次并停止涨盲；涨盲间隔文案统一走 `table-format.fmtMinutes()`（秒→「N 秒 / N 分钟 / N.N 分钟」）。赛制的权威来源是房间行 `poker_rooms.game_mode / blind_up_sec`，建房与入房都按它对齐。
14. **等待室预建的 `game` 不能直接开打**：`_pollFriend` 在 waiting 阶段会 `_buildGame()` 预建一份「只有房主在座」的局并用它渲染座位，房主点开局时必须 `startGame({ humanSeats, names })` 按云端在线行（`roomSync.poll` 的 `isOnline`）**重建**，否则新入座的好友仍是 `sittingOut` → `startHand` 报人数不足（SNG 下还会误走终局名次）。`startHand` 失败时 SNG 走 `_abortToWaiting()` 退回等待室，**不要**调 `_sngDetectEliminations/_sngFillMissingPlaces`。
15. **`wx.showActionSheet` 最多 6 项**：超过真机直接 `fail`（表现为点了没反应）。菜单超过 5 个可选项时按「5 个 + 1 个翻页/返回」分页（见 `HomeScene._myRooms(page)`），索引严格按当前页 `list` 取。AI 对战入口是两步选择（先难度 3 档、再人数 5 档 `[2,4,6,8,9]`），均 ≤6 项。
16. **等待室「我」的分行按奇偶自适应**（`waitSplitMyRow(total)`）：总数奇数才让「你（我）」独占一行 + 其余两列，偶数总数并回两列网格（我在左上第一格仍用金框/金色/「你（我）」区分）。不要改回无条件分行，也不要让「我」和好友用同一套样式。
17. **加注面板默认最小加注，自定义入口在金额热区**：`openRaise()` 初始值取 `legal.minRaiseTo`（不要回到区间中点）；金额旁「点数字自定义」+ 热区 `raise:custom` → `openCustomRaise()`，输入越界要夹取并 toast 说明区间，不能静默生效。
18. **退出回首页走 `_exitToHome()`**：好友房分享链接冷启动时栈深可能只剩 1（首页被 `_enterFriend` 覆盖），`router.back()` 返回 false——`_exitToHome()` 在 back 失败且 `reLaunch` 存在时 `reLaunch(HomeScene)` 兜底（mock 路由只有 back 时靠 typeof 守卫不报错）。
19. **安全区/胶囊避让**：`GameCanvas.resize()` 把 `safeArea` 与 `wx.getMenuButtonBoundingClientRect()` 换算成设计坐标 `view.insets = {left, top, right}`（默认 926×428 窗口全 0），`widgets.topBar` 按 insets 内缩返回键与右侧按钮，避免被刘海/胶囊遮挡命中区。
20. **好友端镜像日志回填**：`loadSnapshot` 把 `snap.log` 按座位重映射（房座位号→本地座位号）复制成全新对象回填进 `game.log`，并清空 `game.events`（镜像端无事件流）。好友端 `_markNewRemoteLog` 用本机时钟给新增条目打 `t` 驱动动作标签/脉冲高亮；好友端动作标签与长按读数卡在 `remoteMode` 下关闭（`showOpponentCard` 直接返回 null）。
21. **好友端权威字段由房主广播**：`turnDeadline`（远端行动截止时间戳→好友端 `remoteDeadline` 倒计时 `tickLeft`）、`roomEndAt`（限时到点，房主 waiting/playing 均广播，好友端同步）、`nextHandAt`（单手结算单停留截止，房主 playing 广播且入指纹；好友端按本机时钟换算并夹在 `0..HAND_END_DELAY_MS`，防时钟偏差，渲染「房主约 N 秒后开下一手…」）、`summaryBySeat`（结算时按座位下发，好友端 `_summaryForGuest` 取自己那份，不再显示房主摘要）。`roomEndAt` 由 `_computeRoomEndAt(room.duration_min, room.created_at)` 统一口径（以 created_at 为基，两端一致）。
22. **云函数写 rpc 事务化**：`cloudfunctions/pokerApi/index.js` 的 5 个写 rpc（consume/claimDaily/claimHands/recordHand/createRoom）走 `db.runTransaction`；事务内不支持 `.where()`，幂等流水改用确定性 `_id`（`ledgerDocId(uid, token)`）+ 事务外旧流水预查；建房房间文档 `_id='room_'+房号`；`getAll` 用 `.skip()` 分页（单页 1000，上限 20000 行）；`rpcPurgeRoom` 连带删 `poker_room_seats` 座位行；`p_dur` 夹取 0..600 分钟。改云函数后手动跑 `node --check cloudfunctions/pokerApi/index.js`（`check-js-syntax` 不覆盖 cloudfunctions/）。
23. **单手结算单（每手结束弹层）**：`phase === 'playing' && game.result` 时 `renderHandSettlement` 在日志层后绘制结算单（与 `phase === 'result'` 的局级结算 `renderSettlement` 互斥），数据由 `logic/utils/table-view.js` 的纯函数 `handSettlement(game, { revealMucked })` 推导：`net = awards 合计 − committed`，零和；不参位座位（`sittingOut`/淘汰/中途站起无投入）过滤，中途站起但已投入的仍计入保守恒；改参局判定要同步本地与镜像两端。结算单同时摆出公共牌（5 个牌位，未发画空槽）与每行两张小底牌：默认只亮我 + 摊牌已亮牌者（muck 口径，好友房不泄露），`revealMucked` 仅单机 `ai`/`sng` 传 true 展示弃牌者底牌；`loadSnapshot` 同一手内保留本机已知的自己的底牌（快照按 muck 对弃牌者含本人不下发，直接重建会让好友端弃牌后自己的牌消失）。`HAND_END_DELAY_MS = 8000` 后自动 `nextHand()`，`nextHandAt`（截止时间戳，供倒计时）必须在 `onEnter` / `_startHand` / `nextHand` / `_onMatchEnd` / `restart` / `_abortToWaiting` 全部清零；本地权威端显示倒计时 +「下一手」按钮，`remoteMode` 只显示「等待房主开下一手…」（不显示按钮与倒计时）。旧的「手结束横幅 + 下一手按钮」已删，不要恢复。**跳过结算**：本地权威端在结算单开头先注册 `settle:skip` 命中区（顶栏以下全屏，`onLongPress` 空实现吞掉长按，避免长按看结算松手变跳过），点在它之后注册的「下一手」按钮仍优先命中；`remoteMode` 不注册（好友端不能本地推进会打乱镜像）；倒计时文案带「· 点击跳过」。**赢家标识不靠颜色**：有牌型名时写「牌型 · 胜」，只有绿条/绿色不足以区分。**结算停留期间不弹读数卡**：`showOpponentCard` 在 `game.result` 存在时返回 null，`renderTable` 在 `handSettling` 帧也不画残留的 `oppCard`（否则盖在结算单上）。好友端倒计时按第 21 条 `nextHandAt` 广播驱动。**布局（`HAND_SETTLE`，单测 `handSettlementLayout` 守值）**：w=520、headerH=84、rowH=28、footerH=42；公共牌 26×36、每行底牌 20×26（0.6.3 由 18×23 放大，9 人桌花色才分得清）；9 行 h=378、y=48、底边 426（上下各留 2px）；cols = cards 92 / hand 140 / commit 300 / won 396 / net 504。**最佳五张高亮**：`handSettlement` 每行带 `best`（5 张 code，取自 `showdownReveal[seat].hand`，回退 `evals[seat].hand` 展示串转码；弃牌局 null），渲染层只取赢家的 `best` 并对公共牌带 + 赢家底牌套 `W.card(..., { highlight: true })` 金框（输家不套，避免满屏金边）。昵称列超宽用 `fitText` 省略号截断（带记忆化），不用 `fillText` 的 `maxWidth` 压扁字形。
24. **节奏常量**：AI 思考延迟在 `table.js._scheduleAI()`（普通 1050~1800ms、诈唬 550~950ms、价值 1350~2150ms；旧 620~1140ms 太快，AI 连动像瞬发），结算停留 `HAND_END_DELAY_MS = 8000`；调慢后别把门槛再压回 1s 内，`test-minigame-runtime` 24.10 守区间。
25. **音效走 `logic/utils/sfx.js` 的「PCM→WAV 落盘 + InnerAudioContext」链路**：运行时离线合成 23 个音色（16-bit / 22050Hz 单声道 WAV）写到 `wx.env.USER_DATA_PATH/sfx_poker_v1/`，首次触控 `unlock()` 预热，6 个 InnerAudioContext 槽位轮转播放；`setInnerAudioOption({ obeyMuteSwitch: false, mixWithOther: true })` 保证 iOS 静音键不静音。**不要改回 `wx.createWebAudioContext`**——部分真机 state=running 仍无声、iOS 静音键整路静音（0.5.8/0.5.9 踩过）。新增音色只需在 `VOICES` 加一条 `{ dur, vol, make(o) }`（用 `o.osc(start, freq, dur, type, amp, glideTo)`），包体零音频资源。音效开关仍由 `play()` 统一读 `settings.sound`（settings 模块引用缓存为 `settingsRef`，别每次 play 都 require）。**分帧预热**：`unlock()` 只同步合成前 `WARM_SYNC=2` 个（deal/click，按 `WARM_ORDER` 优先），其余每 `WARM_DELAY=16ms` 合成 `WARM_CHUNK=3` 个，避免首触控回调里一次性做 23 次合成+写盘卡顿；未预热的音色 `play()` 时仍按需同步合成，功能不受影响。
26. **渲染热路径不重复造对象**：牌桌底径向渐变用 `table-layout.js` 的 `feltGradient(g)`（WeakMap 按 ctx 缓存，`createRadialGradient` 只在首帧调一次；拿不到渐变时退纯色 `C.felt` 兜底）；结算单昵称截断用 `fitText`（按 文案/字号/字重/宽度 记忆化 `measureText`）。新增每帧绘制逻辑时别在 render 里直接 `measureText` 或重建渐变。
27. **table 与 table-render 的模块化分工（0.7 拆分）**：`src/scenes/table.js` 只留 `TableScene` 主类（开局/发牌/行动/加注/AI 调度/主循环，约 1280 行），末尾按 `install(TableScene)` 挂载三个 prototype 注入模块：`table-friend-sync.js`（好友房云同步/等待室/房间生命周期）、`table-sng.js`（淘汰名次/涨盲封顶/局级收尾）、`table-ui-actions.js`（读数卡/教练/菜单/聊天/分享）；共享常量 `BOT_NAMES/TICK_MAX/SNG_BLIND_SEC/HAND_END_DELAY_MS` 集中在 `table-constants.js`，子模块**禁止** require `table.js`（避免循环依赖），统一通过 `this.xxx` 调其它方法。`src/ui/table-render.js` 只留 `renderTable/renderGame/renderActionBar/renderRaisePanel/renderWaiting` 与聚合导出，几何常量和缓存工具在 `table-layout.js`，结算单在 `table-settlement.js`，动作标签/底池/日志在 `table-log.js`，教练卡/读数卡/详情弹层在 `table-overlays.js`；对外仍以 `table-render.js` 的原导出清单为准（聚合重导出同一函数引用，不改调用方）。新增任何子模块都要同步 `pack.js` 的 `required` 清单（否则打包缺文件），并留意 `tests/test-room-sync.js` 的 M3 静态接线守卫与 `tests/test-minigame-runtime.js` 的 `sfx.play` 字面量扫描已覆盖全部 `table*.js`。

28. **P0 运行时加固（0.7.1）**：`SceneManager.step()` 在帧内 try/catch 隔离 `update/draw` 异常（`start()` 的 loop 再兜一层），`_onFrameError()` 调 `env.logRuntimeError()`（console + `wx.getRealtimeLogManager().error`）并在连续 `MAX_FRAME_ERRORS=3` 帧异常时 `reLaunch(HomeScene)` + toast，避免一帧抛错永久卡死；`main.start()` 注册 `wx.onError` / `onUnhandledRejection` 走同一入口。输入 `InputManager` 绑 `wx.onTouchCancel`、按 `identifier` 记录 `activeId`，多指时忽略第二指按下与非首指抬手，手势取消清 `start/activeId`。切后台回前台由 `main` 的 `wx.onShow` → `SceneManager.onShow()`（复位时钟 + 调当前场景 `onShow`，异常隔离）：`HomeScene.onShow` 刷新本地数据与房间列表；`TableScene.onShow`（`table-friend-sync.js`）只补拉一次 `_pollFriend()`，**不要调 `_syncStep()`**（会与被系统挂起的旧 timer 形成双轮询循环）。`table-log.js` 的 `wrapRows` 按 文本/字号/宽度 记忆化（上限 600 清空）；新增每帧 `measureText` 时照此缓存。

29. **起手牌热力表（0.8.0，纯静态教学）**：`logic/utils/hand-chart.js` 把 `advisor.classifyHole` 的 169 种翻前起手牌包装成 13×13 矩阵数据（`chartMatrix()` / `allCells()` / `handCell(hi,lo,suited)`），`TIERS` 五档与 `TIER_BY_TAG` 是分档与文案的唯一来源，**不要另起评分口径**（表内与教练卡说法必须一致）。`src/scenes/hand-chart.js` 的 `HandChartScene` 从首页左栏第 7 项「起手牌表」（tag `home:hand-chart`）进入；上三角每格上半=同花(s)、下半=非同花(o)、对角=口袋对子，共登记 169 个命中区；格内色块按 `TIER_STYLE`，选中格用金框 + 白色角标（金色顶档格上金框对比不足），右侧详情给示例牌面、档位、牌理与同点数 s/o 对照。只做翻前静态分档科普，**不在对局中调用、不产实时行动建议**（合规硬约束同每日一题）。新增教学场景须同步 `pack.js` 的 `required` 清单与 `scripts/preview-hand-chart.js` 视觉预览。

30. **日志展开 / 结算教学角标 / 复盘决策体检（0.8.1，P1 收尾）**：① `table-log.js renderLog(g, scene, hit)` 第三参为命中管理器（不传时只画不注册，离线录制器兼容）；`scene.logExpanded` 切 3 行窄条 ↔ 12 行半透明历史，顶部 16px 标题带放「牌局动态 / 展开·收起」按钮（tag `log:toggle`），正文从标题带下开始避免长行折行顶到按钮；命中区早于 `settle:skip`，结算单弹出时点按钮按「跳过下一手」处理。② `logic/utils/review-check.js` 的 `settlementTip(data)` 给结算单公共牌带右侧一句静态牌理（摊牌局解释金框=最佳五张，弃牌局说明靠下注压力取胜），只手牌结束后展示。③ 同模块 `decisionCheck(rec)` 从复盘事件流找我在四条街的第一个实质动作，用 `P.quickEquity` + **固定 seed**（`handNo:street:date`，同局可复现）、按街已发出的公共牌回算胜率；`toCall` 只取 call 的 amount，主动下注显示赔率「—」（不写 0.0% 免误读免费跟注），`facingBet` 用本街起始底池判断过牌局面；tone/牌理复用 `advisor.explainAdvice`，推荐方向与 `P.advise` 同阈值，再给「与推荐方向一致/更激进/更保守」。`ReplayScene.showCheck` 开关（tag `replay:check`）与逐街事件流**共用右侧下半区、互斥**；`_reviewCheck()` 按 `selected:handNo:date` 缓存，蒙特卡洛绝不能每帧重算。合规：只在对局结束后静态复盘，不产实时行动建议。新增纯逻辑模块须同步 `pack.js` 的 `required` 清单。

31. **SNG 100BB 起始 + 倍数涨盲、盲位标记不遮牌（0.8.2）**：① 2000 买入起始 **10/20 = 100BB**（`onEnter` 不再区分 sng/ai）；玩家口径「涨盲按倍数涨没问题，2000 一个买入，初始大小盲应该是 10/20」——保留每级 ×2 翻倍，只把起点从 15/30（67BB）改回 10/20。`table-constants.js` 的 `SNG_BLIND_BASE_BB=20 / SNG_BLIND_FACTOR=2 / SNG_BLIND_MAX_LEVEL=4` 生成 `SNG_BLIND_LEVELS = [20,40,80,160,320]`，是盲注级唯一来源；`sngBlindBb(level)` 夹取、`SNG_BLIND_CAP_BB=320` 为封顶，`sngBlindCap()` 直接返回末级，`sb = round(bb/2)`。三处盲注赋值（`onEnter` / `startGame` 复位 / `_restoreBaseFields`）都从 `sngBlindBb()` 推导，禁止再写死 15/30；`startGame` 在恢复流程里先跑，故 `_applyRestoreSng` 必须按 `sngBlindLevel` 重新装回 `this.bb/this.sb` **和** `game.sb/game.bb`，否则「继续」会退回 10/20 而下次涨盲按 level+1 跳级。`_applyRestoreSng` 另外仍管名次/计时。② `table-layout.js` 的 `blindTagRect(pos, isMe)` 统一给出 D/SB/BB 圆钮锚点（面板左下角、半径 9），我用圆钮替换旧 `W.pill`（旧 pill 接在名字后直接压住第一张底牌），对手圆钮从右下角挪到左下角；几何断言覆盖 2~9 人桌全座位的底牌/头像/文字区不交叠。新增座位装饰一律先过 `blindTagRect` 口径，别再往名字后面塞胶囊。

32. **好友房房主权威端消失的即时收尾（0.8.3，M4）**：用户反馈「房主被淘汰或离开，牌局就卡住」。病根不是引擎——实测房主被淘汰后引擎会跳过 0 筹码座位、房主端广播与好友端镜像能连续推进 3 手；真凶是**房主进程消失但座位行还在**时，那行 `state` 是最后一张 playing 快照、`seq` 永不再变，好友端按 seq 收敛直接 return，要等 `OFFLINE_MS`(15s) 心跳过期后 `lastSeqAt` 才停刷、再等 `HOST_STALE_EXIT_MS`(30s) 才退房，约 45s 画面完全静止。修法：① `room-sync.js` 新增 `hostStatus(rows, hostUid, now)` 三态（online / offline / missing）——`hostRow` 只按 `owner_id` 定位且不过滤在线，必须补这一层；② `_pollFriend` 好友端按三态判定，非 online 走 `_endOnHostLost()` 一次性提示 + 退房（`hostStaleLeft` 幂等闸门），`_checkHostStale` 只兜「行在、心跳在线、seq 长期不动」；③ 房主 `leaveRoom()` 在对局中先广播 `kind:'ended', reason:'host_left'` 再删行，好友端收到该 reason 立即退房（**不能切结算面板**，权威端已不在），覆盖删行失败/好友端抢先 poll 的时序窗口；④ `table-sng.js` 房主本人被淘汰时 toast「请留桌主持，离场将结束整桌」，防呆避免房主一被淘汰就退出。**不做房主迁移**：`poker_rooms.owner_id` 是服务端权威，客户端改不了，`hostRow/hostStateOf` 只认它，好友端无法安全接管权威快照（且 SNG 名次表只在房主端），因此房主离场＝本桌结束是既定产品语义，目标是「立即且明确」而非「继续打」。回归在 `tests/test-room-sync.js` 的 D 段（95 项断言，含端到端离线即时收尾与 5 条静态接线守卫）。⚠️ **0.8.4 已推翻本段「不做房主迁移」的产品结论**（用户口径：纯 AI 对战房房主离桌可结束整桌，好友房必须打到整桌倒计时），见规则 33；三态判定与即时响应仍沿用，`host_left` 广播与「立即退房」语义已废止。

33. **好友房权威端迁移与整桌倒计时（0.8.4）**：把「房间归属」与「当前发牌/广播权威」拆开——`poker_rooms.owner_id` 永不变（房卡/关房/复盘归属），新增 `host_uid`（初始 = owner）由云函数 rpc `poker_handover_host` 事务化 CAS 迁移给「在线真人中座位号最小」的好友；`migrations/006-host-handover.sql` 是 PG 侧等价契约，触发器与 `enforceSeatHost` 都改按 `COALESCE(host_uid, owner_id)` 改写 `is_host`。rpc 仅在当前权威心跳过期/行消失、房间未过倒计时（限时房 `created_at + duration_min`，不限时房 24h TTL）、且**除权威外仍有在线真人好友**时放行；`no_friend`（纯 AI 桌）→ 好友端 `_endOnHostLost` 立即收尾，`not_elected`/`already_handed`/`host_alive` → 继续镜像（后者顺带切到新权威 uid）。客户端 `_resolveHostLoss` 是唯一决策入口，`_checkHostStale` 与 `host_left` 旧广播都汇入它；`leaveRoom` 不再广播 `ended(host_left)`。接管端**不重建引擎**：本地 game 保持「我=本地 0」的镜像重映射，只挂 `_hostSeatMap`（与 `loadSnapshot` 的 remap 同构，镜像期缓存在 `_mirrorSeatMap`，避免房主删行后快照丢失）做广播侧反映射，纯函数集中在 `logic/utils/host-mirror.js`；`_roomSeatToLocal`、真人行同步、`summaryBySeat`、等待室机器人座位也走同一映射。SNG 名次/涨盲随 `state.sngState` 迁移（镜像端缓存 `_mirrorSngState`）。到 `roomEndAt` 由接管者 `update()` 收局（`rpcCloseRoom`/`rpcSaveHandReplay` 也已放行 `host_uid`）。回归在 `tests/test-room-sync.js` D/E 段（135 项断言，含三端接管→继续推进→到点收局、纯 AI 桌收尾、host-mirror 全字段纯函数）。**改云函数必须先用资源方 AppID 部署 `pokerApi` 再传体验版**，否则线上无该 rpc。

34. **好友房换座 + 牌局中途入座与盲位规则（0.8.5）**：用户口径「好友输入房号进入后可点空位坐下，也可站起换到任意空位；新入房者可观望、也可选空位坐下并选择带入筹码，坐下后等下一局加入，若是庄位直接跳庄，若会影响大小盲位（如下家重复烧盲）则再等下一局」。
① 服务端 `poker_take_seat`（`cloudfunctions/pokerApi` + `migrations/007-seat-takeover.sql` 等价契约）：`p_seat=-1` 站起、`>=0` 入座，确定性座位锁 `seatLockId(roomNo, seat)` 事务 CAS；`p_buyin` 为带入筹码（SNG 固定 2000；现金房 500..50000 整数，落库 seat 行 `stack`，缺省回落行内 stack/1000）；阶段闸门：waiting 自由换座，playing **仅未入座的观战者**可坐下（已参战 = 快照该座未 `sittingOut`，换座/站起返回 `room_playing`；新入座返回 `pending:true`），ended 返回 `room_ended`；机器人位 waiting 看广播 `seats.kind='bot'`、playing 看快照「非真人且未 sittingOut」；权威端 `host_fixed`。
② 客户端（`host_fixed` 已被 0.8.6 规则 35 推翻，权威端同样可站起/换座）：`roomSync.takeSeat(roomNo, seat, buyin)`；`_enterFriend` 不再自动选座（好友默认 `seat=-1` 观战）；`pickSeat(seat)` 现金房弹带入选择层（1000/2000/5000，命中 tag `seat:buy:*` / `seat:cancel`，`cancelPickSeat`），SNG 直接按固定 2000 入座不弹层；`takeSeat` 在 waiting 或 `_spectating` 允许入座，已参战且非 pending 的拒绝换座/站起，`pendingJoin` 阶段（坐下了但等下一手/避开小盲）仍可换座/站起；观战态在 playing 分支用快照机器人位合成 hostState 刷新 `waitSeats`，座位网格空位可点，准备按钮禁用。
③ 权威端 `_pollFriend`：看到「在座但 sittingOut 的在线真人」**不能立即清 sittingOut 插入进行中的一手**（引擎会把他当成仍在手的玩家，牌局会卡住），要置 `pendingJoin=true`、保持 `sittingOut=true`，并按行 `stack` 写 `p.stack/p.buyIn`；`_buildGame` / `startFriendGame` / `restart` 按人带入（`stacks` 数组，各人 buyIn 可不同），`buyIn` 随快照/镜像往返；`_buildSummaryBySeat` 的 spent 用各人 `p.buyIn`；广播指纹纳入 `pendingJoin/isHuman/name/buyIn`。
④ 引擎 `startHand` 入座裁决（`core/` 与 `logic/core/` 双副本）：候选 = 在座者 + `pendingJoin` 且 sittingOut 有筹码者；① 轮流到庄位 → **跳庄**（按钮越过他，本手照常发牌、不交盲、原盲位/庄位完全不变）；② 落**小盲位** → 会顶掉上手 BB（下家）导致连坐两次大盲（重复烧盲）→ 本手不入座，保留 sittingOut/pendingJoin 等下一手；③ 落**大盲位** → 标准补大盲入座（自己交 BB），可在下一手直接入座；其余位置直接入座。冲突剔除后凑不够两人则放行（防「只剩 1 人 + 新人」永远不足 2 人死锁）。`snapshot` / `loadSnapshot` / `createGame` 携带 `pendingJoin/buyIn`。渲染：待入座者显示「待入座」标签，本人观战入座后居中提示「已入座 · 等待下一手入座」；观战副标题显示「观战中」。
⑤ 回归：`tests/test-core.js` 入座裁决 5 组场景（引擎 445 项）；`tests/test-room-sync.js` F/G 段（225 项：换座 CAS、带入弹层三档/取消/SNG 固定、对局中观战入座、权威端 pendingJoin、小盲位等一手 → 下一手跳庄转正、镜像端转正拿牌、静态接线守卫）。

35. **房主也可站起、回桌选任意空位（0.8.6）**：用户口径「玩家站起后，再次回到牌桌，可以选择任意空位坐下，包括房主」——0.8.5 的 `host_fixed` 把所有玩家之外的最关键角色排除在外（房主想换座或让好友坐自己的位置时都被拒）。① 权威身份绑定 `host_uid` 而非座位号：`rpcTakeSeat`（云函数 + `migrations/007` PG 契约）与客户端 `takeSeat/pickSeat/seatClickable`、渲染 `canStand` 全部移除 `host_fixed` / `!scene.host`；房主与好友同样受「waiting 自由换座、playing 已参战禁止换座/站起、观战者可入座并 pendingJoin」约束。② 权威端本地引擎仍「我=本地 0」，故 `_enterFriend` 按云端已有行恢复房主座位（不再强写 0 抢座），`_hostSeatMap` 在原生房主与接管端统一生效；`host-mirror.js` 新增 `buildFullSeatMap / rebindHostSeat / rebindEmptyAnchor`——换座只交换「本地 0 的房间锚位」与「目标空房间座位」所属的本地座位，**在局真人与机器人的本地↔房间映射完全不变**，不会挤动底牌/筹码/名次；房主观战中锚位被别人占走时自动换绑到最小空房间座位（`_syncHostSeat`）。③ `_waitState`/`_buildWaitSeats` 直接输出房间座位号（不再二次 `_hostWaitState`），`startFriendGame`/`_activeSeats`/真人行同步/结算反映射统一按本地↔房间映射；房主对局中从观战回桌保持 `sittingOut + pendingJoin`，下一轮 poll 不得误清 `sittingOut` 插进当前手牌；`_spectating` 用于房主观战态提示。④ 回归：`tests/test-room-sync.js` H 段（272 项：映射纯函数双射、好友坐房主原位、房主换座/换回原位、开局广播与镜像、对局中观战回桌 pendingJoin、渲染命中区与静态守卫）。⚠️ 改了 `pokerApi`，发布前先部署云函数再 `npm run upload`。

## 常用命令

```bash
npm test                 # 14 个套件全跑（引擎/小游戏运行时/房卡/卡面UI/云规范/好友房同步/对手统计/高光/SDK/存储/语法/架构/打包/迁移）
npm run test:engine      # 445 项引擎断言
npm run test:runtime     # 小游戏运行时与牌桌行为（mock wx + mock Canvas）
npm run test:opponents   # 对手读数统计（opponent-stats 23 项）
npm run test:highlights  # 高光判定（highlights 20 项）
npm run preview:table    # 渲染 17 张牌桌预览图到 docs/ui-preview/（真机前先肉眼验布局）
node scripts/preview-hand-chart.js   # 起手牌热力表预览（SELECT=72o 可指定选中牌）
node scripts/preview-review-check.js  # 复盘决策体检预览
npm run pack             # 生成 dist/game-theory-minigame-0.8.6.zip（主包上限 4MB）
npm run upload           # miniprogram-ci 上传体验版（需先 npm install 安装依赖）
npm run preview          # 仅生成预览包
```

打包排除清单唯一来源是 `scripts/pack-rules.js`，`pack.js` / `upload.js` / `project.config.json` 三处共用，`scripts/check-pack-rules.js` 校验无漂移。修改引擎必须同步 `core/poker-core.js` 与 `logic/core/poker-core.js`（`test-core.js` 有逐字节一致性守卫）。

## 微信开发者工具导入

打开微信开发者工具 →「导入项目」→ 项目类型选「小游戏」→ 目录选本仓库根 → AppID 自动读取 `wxab8e179de884e6b6`（或手工填入）。命令行上传前执行 `npm install` 安装 `miniprogram-ci`，私钥 `private.wxab8e179de884e6b6.key` 已在项目根且不进版本库。
