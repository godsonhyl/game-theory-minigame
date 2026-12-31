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
│   └── utils/                  auth / cloud / room-sync / sfx / 题库 / 存档 / 内联云 SDK
├── src/                        小游戏运行时与场景（Canvas UI）
│   ├── main.js                 启动器：登录、启动 query、主循环
│   ├── runtime/                env（getApp shim + wx 适配）/ canvas / input / scene / theme
│   ├── ui/                     widgets（按钮/牌/头像/弹层）/ table-render（牌桌与座位环）
│   └── scenes/                 home / table / profile / replay / puzzle
├── tests/                      全部测试（tests/legacy 为旧页面时代归档，不纳入 npm test）
├── scripts/                    校验与工具（scripts/legacy 为 WXML 视觉回归归档）
├── prototype/                  浏览器可玩原型（对照参考）
├── docs/ migrations/           文档与云端 SQL 迁移（000~004）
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
10. **牌桌布局只有一个来源**：座位环 `CX/CY/RX/RY`、面板尺寸 `SEAT`、公共牌 `BOARD` 都在 `src/ui/table-render.js` 顶部，改尺寸后跑 `npm run test:runtime`——座位不重叠用的是 `seatBoxes()` 的真实矩形相交断言，不是拍脑袋阈值。
11. **配色与牌面样式只在 `src/runtime/theme.js` + `widgets.card()`**：新增颜色先看 `theme.color` 有没有现成键，不要在渲染代码里写死十六进制；牌面的花色一律用 `widgets.suitShape()` 矢量画（**不要**改回 ♠♣♦♥ 字体字形——各字体字号占比/基线不同，四花会大小不一）；`card()` 的 `opt.tuck` 传**数字**（被面板压住的像素高），字与花都收进可见区，`npm run test:card-ui` 守这条。
12. **改 UI 先看预览图，别直接上传真机**：`npm run preview:table`（`scripts/preview-table.js`）用纯 Node 的 Canvas2D→SVG 录制器跑真实的 `widgets.js` + `table-render.js`，再用本机 Chrome headless 截成 926×428@2x PNG，产出 12 个场景（6 人翻牌/摊牌、9 人翻前、教练卡、加注面板、结算卡、对手读数卡、8 人好友房空位、等待室空房、好友房 SNG、SNG 等待室、8 人好友房坐满）到 `docs/ui-preview/`；手动跑脚本时它还会顺带写同名 `.svg`/`.html`，提交前删掉。
13. **赛制只用派生位 `sngMode` 判断**：`mode` 恒为 `ai`/`sng`/`friend`（好友房进房、云同步、空位、房主权威全挂 `'friend'`），好友房也想打淘汰赛时靠 `sngMode = mode==='sng' || (mode==='friend' && params.sng)` + `blindSec`（秒）表达；新增赛制逻辑一律判 `this.sngMode`，不要再写 `mode === 'sng'`。涨盲只在权威端跑（`!remoteMode`），镜像端只显示「每 N′ 涨盲」等房主广播盲注级。赛制的权威来源是房间行 `poker_rooms.game_mode / blind_up_sec`，建房与入房都按它对齐。
14. **等待室预建的 `game` 不能直接开打**：`_pollFriend` 在 waiting 阶段会 `_buildGame()` 预建一份「只有房主在座」的局并用它渲染座位，房主点开局时必须 `startGame({ humanSeats, names })` 按云端在线行（`roomSync.poll` 的 `isOnline`）**重建**，否则新入座的好友仍是 `sittingOut` → `startHand` 报人数不足（SNG 下还会误走终局名次）。`startHand` 失败时 SNG 走 `_abortToWaiting()` 退回等待室，**不要**调 `_sngDetectEliminations/_sngFillMissingPlaces`。
15. **`wx.showActionSheet` 最多 6 项**：超过真机直接 `fail`（表现为点了没反应）。菜单超过 5 个可选项时按「5 个 + 1 个翻页/返回」分页（见 `HomeScene._myRooms(page)`），索引严格按当前页 `list` 取。
16. **等待室「我」的分行按奇偶自适应**（`waitSplitMyRow(total)`）：总数奇数才让「你（我）」独占一行 + 其余两列，偶数总数并回两列网格（我在左上第一格仍用金框/金色/「你（我）」区分）。不要改回无条件分行，也不要让「我」和好友用同一套样式。
17. **加注面板默认最小加注，自定义入口在金额热区**：`openRaise()` 初始值取 `legal.minRaiseTo`（不要回到区间中点）；金额旁「点数字自定义」+ 热区 `raise:custom` → `openCustomRaise()`，输入越界要夹取并 toast 说明区间，不能静默生效。

## 常用命令

```bash
npm test                 # 13 个套件全跑（引擎/小游戏运行时/房卡/云规范/好友房同步/对手统计/高光/SDK/存储/语法/架构/打包/迁移）
npm run test:engine      # 372 项引擎断言
npm run test:runtime     # 小游戏运行时与牌桌行为（mock wx + mock Canvas）
npm run test:opponents   # 对手读数统计（opponent-stats 23 项）
npm run test:highlights  # 高光判定（highlights 20 项）
npm run preview:table    # 渲染 12 张牌桌预览图到 docs/ui-preview/（真机前先肉眼验布局）
npm run pack             # 生成 dist/game-theory-minigame-0.1.0.zip（主包上限 4MB）
npm run upload           # miniprogram-ci 上传体验版（需先 npm install 安装依赖）
npm run preview          # 仅生成预览包
```

打包排除清单唯一来源是 `scripts/pack-rules.js`，`pack.js` / `upload.js` / `project.config.json` 三处共用，`scripts/check-pack-rules.js` 校验无漂移。修改引擎必须同步 `core/poker-core.js` 与 `logic/core/poker-core.js`（`test-core.js` 有逐字节一致性守卫）。

## 微信开发者工具导入

打开微信开发者工具 →「导入项目」→ 项目类型选「小游戏」→ 目录选本仓库根 → AppID 自动读取 `wxab8e179de884e6b6`（或手工填入）。命令行上传前执行 `npm install` 安装 `miniprogram-ci`，私钥 `private.wxab8e179de884e6b6.key` 已在项目根且不进版本库。
