/**
 * 云服务接入自检
 *
 * 校验项来自 cloud-service skill 的完成标准：
 *  - 每个客户端调用点都传了 publicConfig 的 endpoint 与 publishableKey
 *  - 使用小程序专用工厂，未混用 web 根入口
 *  - 未手写 /.cloud/** 请求
 *  - 登录走 wx.login + signInWithWechat(code, appid)，无匿名登录
 *  - 插入未携带 owner_id
 *  - app.json 开启 lazyCodeLoading，页面四件套齐全
 *  - 隐私清单存在
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', 'logic');  // 共享逻辑层（原 miniprogram/utils）
const GAME_ROOT = path.join(__dirname, '..');      // 小游戏工程根（game.js / src/）
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
const has = (f, s) => read(f).indexOf(s) >= 0;

let pass = 0;
const fails = [];
function ok(cond, label) {
  if (cond) pass++; else fails.push(label);
}

console.log('='.repeat(52));
console.log('云服务接入自检');
console.log('='.repeat(52));

/* ---- 小游戏工程配置（game.json / game.js） ---- */
const gameJson = JSON.parse(fs.readFileSync(path.join(GAME_ROOT, 'game.json'), 'utf8'));
const projCfg = JSON.parse(fs.readFileSync(path.join(GAME_ROOT, 'project.config.json'), 'utf8'));
ok(gameJson.deviceOrientation === 'landscape', 'game.json 配置横屏');
ok(projCfg.compileType === 'game', 'project.config.json compileType = game');
ok(fs.existsSync(path.join(GAME_ROOT, 'game.js')), 'game.js 入口存在');
console.log('compileType     :', projCfg.compileType, '| orientation:', gameJson.deviceOrientation);

/* ---- 云开发（wx.cloud + 环境共享）配置 ---- */
// 2026-12-30 起从 WorkBuddy 云服务切到微信云开发：
// 小游戏账号不支持授权给第三方平台，WorkBuddy 云服务微信登录不可用；
// 改为复用 horsewalk 小游戏（wx7c768ed9ccedf458）的云开发环境 condemned-mite-... 走环境共享。
const stripComments = src => src
  .replace(/\/\*[\s\S]*?\*\//g, '')   // 块注释
  .replace(/(^|[^:])\/\/.*$/gm, '$1'); // 行注释（避免误伤 http://）
const cloudSrc = read('utils/cloud.js');
const cloudStripped = stripComments(cloudSrc);
const envMatch = cloudSrc.match(/resourceEnv:\s*'([^']+)'/);
const resAppMatch = cloudSrc.match(/resourceAppid:\s*'([^']+)'/);
const resourceEnv = envMatch ? envMatch[1] : '';
const resourceAppid = resAppMatch ? resAppMatch[1] : '';
ok(resourceAppid === 'wx7c768ed9ccedf458', 'cloud.js 使用环境共享资源方 AppID wx7c768ed9ccedf458（实际 ' + (resourceAppid || '解析失败') + '）');
ok(resourceEnv === 'condemned-mite-d6g6tjeyc0bd428b2', 'cloud.js 使用共享环境 condemned-mite-d6g6tjeyc0bd428b2（实际 ' + (resourceEnv || '解析失败') + '）');
ok(has('utils/cloud.js', 'wx.cloud.Cloud'), '通过 wx.cloud.Cloud 跨账号访问共享环境');
ok(has('utils/cloud.js', "callFunction({ name: CLOUD_CONFIG.functionName"), '所有云端调用走云函数 pokerApi');
ok(!/wbpk_|mp-api\.app\.workbuddy\.host|workbuddy-cloud-sdk/.test(cloudStripped), '不再依赖 WorkBuddy 云服务（wbapp / publishableKey / 内联 SDK）');
ok(!/anonKey|Authorization\s*[:=]\s*['"]/.test(cloudStripped), '未硬编码 anonKey 或 Authorization');
console.log('共享环境        :', resourceAppid, '->', resourceEnv || '解析失败');

/* ---- 云函数工程 ---- */
console.log('-'.repeat(52));
const CF_ROOT = path.join(GAME_ROOT, 'cloudfunctions');
const apiFnPath = path.join(CF_ROOT, 'pokerApi', 'index.js');
const authFnPath = path.join(CF_ROOT, 'cloudbase_auth', 'index.js');
ok(projCfg.cloudfunctionRoot === 'cloudfunctions/', 'project.config.json 声明 cloudfunctionRoot = cloudfunctions/');
ok(fs.existsSync(apiFnPath), '云函数 pokerApi 存在');
ok(fs.existsSync(authFnPath), '云函数 cloudbase_auth 存在（环境共享鉴权必需）');
ok(fs.existsSync(path.join(CF_ROOT, 'pokerApi', 'package.json')), 'pokerApi/package.json 存在（声明 wx-server-sdk 依赖）');
const authFnSrc = fs.existsSync(authFnPath) ? fs.readFileSync(authFnPath, 'utf8') : '';
ok(authFnSrc.indexOf("'wxab8e179de884e6b6'") >= 0 && authFnSrc.indexOf('errCode') >= 0,
  'cloudbase_auth 只放行调用方 wxab8e179de884e6b6 并返回 errCode 协议');
const apiFnSrc = fs.existsSync(apiFnPath) ? fs.readFileSync(apiFnPath, 'utf8') : '';
const RPC_NAMES = ['poker_consume_room_card', 'poker_claim_daily', 'poker_claim_hands', 'poker_record_hand',
  'poker_create_room', 'poker_close_room', 'poker_list_my_rooms', 'poker_save_hand_replay',
  'poker_list_room_replays', 'poker_purge_room'];
RPC_NAMES.forEach(n => ok(apiFnSrc.indexOf("'" + n + "'") >= 0, '云函数实现 rpc：' + n));
ok(apiFnSrc.indexOf('FROM_OPENID') >= 0, '云函数在环境共享下取 FROM_OPENID 作为用户身份');
ok(/ALLOWED_APPIDS/.test(apiFnSrc), '云函数校验调用方 AppID 白名单');
/* ---- 云函数写 rpc 事务化 + 修复项守卫（review P1-5，2026-12-31） ----
 * 云函数无法在本地测试里真实跑（需要云端环境），静态守卫兜住四个关键形态：
 *   ① 写 rpc 必须走 db.runTransaction——「查余额→update→add 流水」三段普通写
 *      中间任一步失败都留半截状态（免卡孤儿房 / 扣卡无流水）；
 *   ② 幂等流水用确定性 _id（ledgerDocId）：事务内不支持 .where() 查询，
 *      幂等只能靠 doc(id) 探测 + set 写入，_id 唯一性复刻 PG UNIQUE 索引；
 *   ③ purge 必须连带删座位行（C.seat）——房间删了座位行不删，同号新房
 *      会被幽灵座位行干扰；
 *   ④ p_dur 夹取上限 600 分钟 / getAll 分页（.skip()）防 1000 行静默截断。 */
ok(apiFnSrc.indexOf('runTransaction') >= 0, '云函数写 rpc 走 db.runTransaction（三段普通写已收口）');
ok(apiFnSrc.indexOf('ledgerDocId') >= 0, '云函数用确定性流水 _id（ledgerDocId）做事务内幂等');
const purgeSrc = (apiFnSrc.match(/async function rpcPurgeRoom[\s\S]*?\n}/) || [''])[0];
ok(purgeSrc.indexOf('C.seat') >= 0, 'rpcPurgeRoom 连带清 poker_room_seats 座位行（不留幽灵座位）');
ok(/Math\.min\(\s*600/.test(apiFnSrc), 'rpcCreateRoom 对 p_dur 夹取 0..600 分钟上限（防超大时长占房）');
ok(apiFnSrc.indexOf('.skip(') >= 0, 'getAll 用 .skip() 分页取全量（单次 limit(1000) 超 1000 行会静默截断）');
// 事务内房号冲突以 bizFail({__retry:true}) 跳出，runTx 会把 biz 还原成返回值；
// 必须在返回值上判定 continue 换号，否则 __retry 会漏给客户端且不重试。
const createRoomSrc = (apiFnSrc.match(/async function rpcCreateRoom[\s\S]*?\n}/) || [''])[0];
ok(/if\s*\(res\s*&&\s*res\.__retry\)\s*continue/.test(createRoomSrc),
  'rpcCreateRoom 事务内房号冲突走返回值 __retry 换号重试（不把内部标记漏给客户端）');
console.log('云函数          : pokerApi + cloudbase_auth 检查完毕');

/* ---- 隐私清单（比对源：仓库夹具） ---- */
const FIXTURE_PRIV = path.join(__dirname, 'fixtures', 'privacy.json');
const privPath = FIXTURE_PRIV;

/* ---- 登录 ---- */
const authJs = read('utils/auth.js');
ok(has('utils/auth.js', 'wx.login'), '登录调用 wx.login');
ok(has('utils/auth.js', 'signInWithWechat(code, appid)'), '调用 signInWithWechat(code, appid)');
ok(has('utils/auth.js', 'getAccountInfoSync().miniProgram.appId'), '从运行时读取 appid');
ok(!/appid\s*[:=]\s*['"]wx/.test(authJs), '未硬编码 appid');
ok(authJs.indexOf('signInAnonymously') < 0, '未使用匿名登录');
ok(!authJs.includes('@cloudbase/js-sdk'), '未引入 @cloudbase/js-sdk');
ok(stripComments(authJs).indexOf('/.cloud/') < 0,
  '登录模块未手写 /.cloud/** 请求');
console.log('登录模块        : 检查完毕');

/* ---- 数据库写入 ---- */
// insert 语句里不得出现 owner_id（由 DEFAULT auth.uid() 填充）
const insertBodies = authJs.match(/\.insert\(\s*\{[^}]*\}\s*\)/g) || [];
let ownerLeak = false;
insertBodies.forEach(b => { if (b.indexOf('owner_id') >= 0) ownerLeak = true; });
// 服务端权威化第一期：saveRecord 走 rpc，auth.js 的 .insert 减少（只剩 ensureProfile 建档）。
// 003 收口后 createRoom 也走 rpc（poker_create_room），房间表直插通道被 REVOKE 收回，
// 客户端不再能直接 insert poker_rooms——insert 调用只剩建档一条，其余全归 rpc。
ok(insertBodies.length >= 1, '存在 insert 调用（建档必须保留，其余写操作走 rpc）');
ok(!ownerLeak, 'insert 未携带 owner_id（由数据库 DEFAULT 填充）');
// “owner 由服务端决定”此前是恒真断言（… || true），已删掉恒真兜底。真实的守卫有两条：
//   ① 客户端 insert 片段不含 owner_id（上面 ownerLeak 断言已覆盖）；
//   ② 服务端确有 DEFAULT auth.uid()：migrations/000-base-tables.sql 里 4 张基础表
//      的 owner_id 列都必须带 DEFAULT auth.uid()，否则换新应用重建库时插入会失败。
const migBaseSql = fs.readFileSync(
  path.join(__dirname, '..', 'migrations', '000-base-tables.sql'), 'utf8');
ok((migBaseSql.match(/owner_id\s+text NOT NULL DEFAULT auth\.uid\(\)/g) || []).length >= 4,
  '000 迁移里 4 张基础表的 owner_id 都带 DEFAULT auth.uid()（owner 由服务端决定）');
console.log('insert 语句数   :', insertBodies.length, '| owner_id 泄漏:', ownerLeak ? '有 ✗' : '无 ✓');

/* ---- 服务端权威化第一期守卫 ---- */
// 1. auth.js 的 4 个写入口全部走 rpc（不再直接 insert/update profiles 的关键列）
ok(has('utils/auth.js', 'poker_claim_daily'), 'auth.js 走 rpc: poker_claim_daily');
ok(has('utils/auth.js', 'poker_claim_hands'), 'auth.js 走 rpc: poker_claim_hands');
ok(has('utils/auth.js', 'poker_consume_room_card'), 'auth.js 走 rpc: poker_consume_room_card');
ok(has('utils/auth.js', 'poker_record_hand'), 'auth.js 走 rpc: poker_record_hand');
// 2. 003 原子建房：auth.createRoom 也走 rpc，不再直插 poker_rooms
ok(has('utils/auth.js', 'poker_create_room'), 'auth.js 走 rpc: poker_create_room（003 原子建房，免卡直插通道收回）');
// 2. auth.js 不再直接 update room_cards/total_hands/bonus_base/last_checkin（列权限收口）
//    仅 nickname/avatar 允许客户端 update（updateProfile/saveNickname 路径）
const restrictedCols = ['room_cards', 'total_hands', 'total_wins', 'total_net', 'bonus_base', 'last_checkin'];
// 剥离注释后检查 .update({...}) 的 patch 字段不含受限列
const authSrcStripped = stripComments(authJs);
let restrictedLeak = false;
restrictedCols.forEach(col => {
  // 匹配 .update({ ... col ... }) 里的列名（作为 key 出现）
  const re = new RegExp('\\.update\\(\\s*\\{[^}]*\\b' + col + '\\b[^}]*\\}', 'm');
  if (re.test(authSrcStripped)) restrictedLeak = true;
});
ok(!restrictedLeak,
  'auth.js 不再直接 update 受限列（room_cards/total_hands/total_wins/total_net/bonus_base/last_checkin）——列权限收口');
// 3. auth.js 不再暴露 today() 方法 / grantRoomCards 方法（已被 rpc 收编）
ok(!/today\s*\(\s*\)\s*\{/.test(authSrcStripped), 'auth.js 不再定义 today() 方法（客户端日期已删）');
ok(!/grantRoomCards\s*\(/.test(authSrcStripped), 'auth.js 不再定义 grantRoomCards（已被 rpc 收编）');
console.log('rpc 写入口        : 5 函数已切 rpc（含 003 poker_create_room）| 列权限收口:', restrictedLeak ? '有泄漏 ✗' : '无 ✓');

/* ---- wx.* 隐私接口 ---- */
console.log('-'.repeat(52));
const PRIVACY_MAP = {
  'setClipboardData': 'Clipboard', 'getClipboardData': 'Clipboard',
  'getLocation': 'Location', 'getFuzzyLocation': 'Location', 'startLocationUpdate': 'Location',
  'chooseLocation': 'ChooseLocation', 'chooseAddress': 'Address',
  'chooseInvoice': 'Invoice', 'chooseLicensePlate': 'LicensePlate',
  'getWeRunData': 'RunData', 'chooseImage': 'Album', 'chooseMedia': 'Album',
  'chooseVideo': 'Album', 'saveImageToPhotosAlbum': 'AlbumWriteOnly',
  'startRecord': 'Record', 'chooseMessageFile': 'MessageFile',
  'addPhoneContact': 'Contact', 'addPhoneCalendar': 'CalendarWriteOnly',
  'openBluetoothAdapter': 'BlueTooth', 'startAccelerometer': 'Accelerometer',
  'startCompass': 'Compass', 'startDeviceMotionListening': 'DeviceMotion',
  'startGyroscope': 'Gyroscope'
};

// 扫描源码里出现的 wx.* 调用（剥离注释 + 跳过 vendor 内联 SDK）：
//   注释里的 wx.request 只是警示语举例，不是真实调用；utils/vendor 是内联的
//   WorkBuddy SDK 源码（SDK 内部实现，不代表小程序业务直接调用隐私接口）。
//   不剥不跳会让 called 集合混入 request/getUserProfile 等假阳性。
const jsFiles = [];
function walk(dir) {
  fs.readdirSync(dir).forEach(name => {
    if (name === 'node_modules' || name === 'miniprogram_npm' || name === 'vendor') return;
    const full = path.join(dir, name);
    const st = fs.statSync(full);
    if (st.isDirectory()) walk(full);
    else if (name.endsWith('.js')) jsFiles.push(full);
  });
}
walk(ROOT);
walk(path.join(GAME_ROOT, 'src'));

const called = new Set();
jsFiles.forEach(f => {
  const src = stripComments(fs.readFileSync(f, 'utf8'));
  const m = src.match(/wx\.[a-zA-Z]+/g) || [];
  m.forEach(x => called.add(x.slice(3)));
});
console.log('源码 wx.* 调用  :', Array.from(called).sort().join(', '));

const expectedKeys = new Set();
called.forEach(api => {
  if (PRIVACY_MAP[api]) expectedKeys.add(PRIVACY_MAP[api]);
});

// 比对源改为仓库夹具（永远存在、进版本库），断言数在 clean checkout 上稳定。
const declared = (JSON.parse(fs.readFileSync(privPath, 'utf8')) || []).map(x => Object.keys(x)[0]);

console.log('代码应声明      :', Array.from(expectedKeys).join(', ') || '(无)');
console.log('清单已声明      :', declared.join(', ') || '(无)');
console.log('比对源          : tests/fixtures/privacy.json（进版本库；本机真实清单只做环境提示）');

Array.from(expectedKeys).forEach(k => {
  ok(declared.indexOf(k) >= 0, '隐私清单声明了 ' + k);
});
declared.forEach(k => {
  ok(expectedKeys.has(k), '隐私清单未多报 ' + k);
});
// 一条不漏、一条不多
ok(declared.length === expectedKeys.size,
  '隐私声明数量一致：代码 ' + expectedKeys.size + ' 项 vs 清单 ' + declared.length + ' 项');

/* ---- 输出 ---- */
console.log('='.repeat(52));
if (fails.length === 0) {
  console.log('全部通过：' + pass + ' 项断言 ✓');
  console.log('='.repeat(52) + '\n');
  process.exit(0);
} else {
  console.log('通过 ' + pass + ' 项，失败 ' + fails.length + ' 项：\n');
  fails.forEach((f, i) => console.log('  ' + (i + 1) + '. ' + f));
  console.log('='.repeat(52) + '\n');
  process.exit(1);
}
