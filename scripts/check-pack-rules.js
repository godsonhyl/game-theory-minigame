/**
 * 小游戏打包/上传排除清单与工程配置校验
 *
 * 排除清单唯一来源是 scripts/pack-rules.js；project.config.json 是静态 JSON，
 * 用本校验拦住漂移，并守住「小游戏入口完整 + 密钥/文档/测试不进包」的红线。
 * 用法：node scripts/check-pack-rules.js（纳进 npm test）
 */
const fs = require('fs');
const path = require('path');
const RULES = require('./pack-rules');

const ROOT = path.join(__dirname, '..');
let failures = [];
let passes = 0;
function ok(cond, label) {
  if (cond) passes++;
  else failures.push(label);
}

/* ---------- 1) 小游戏工程配置 ---------- */
const cfgPath = path.join(ROOT, 'project.config.json');
const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
const gameJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'game.json'), 'utf8'));
ok(cfg.compileType === 'game', 'project.config.json compileType = game');
ok(cfg.appid === 'wxab8e179de884e6b6', 'project.config.json appid = wxab8e179de884e6b6');
ok(gameJson.deviceOrientation === 'landscape', 'game.json deviceOrientation = landscape');
const expect = RULES.devtoolsIgnores();
const actual = (cfg.packOptions && cfg.packOptions.ignore) || [];
ok(JSON.stringify(actual) === JSON.stringify(expect),
  'project.config.json packOptions.ignore 与 pack-rules 一致' +
  (JSON.stringify(actual) === JSON.stringify(expect) ? '' :
    '\n        JSON 实际: ' + JSON.stringify(actual) + '\n        规则期望: ' + JSON.stringify(expect)));

/* ---------- 2) 运行时目录无测试文件残留 ---------- */
const walkTestFiles = dir => {
  let found = [];
  try { var names = fs.readdirSync(dir); } catch (e) { return found; }
  names.forEach(n => {
    if (n === 'node_modules' || n === 'miniprogram_npm') return;
    const full = path.join(dir, n);
    let st;
    try { st = fs.statSync(full); } catch (e) { return; }
    if (st.isDirectory()) found = found.concat(walkTestFiles(full));
    else if (n.startsWith('test-') && n.endsWith('.js')) found.push(path.relative(ROOT, full));
  });
  return found;
};
const runtimeDirs = ['src', 'logic', 'core'];
const onDisk = runtimeDirs.reduce((acc, d) => acc.concat(walkTestFiles(path.join(ROOT, d))), []).sort();
ok(onDisk.length === 0,
  'src/ logic/ core/ 下无 test-*.js（运行时目录不得混入测试）' +
  (onDisk.length ? '（残留：' + onDisk.join(', ') + '）' : ''));
const testFiles = fs.readdirSync(path.join(ROOT, 'tests'))
  .filter(n => n.startsWith('test-') && n.endsWith('.js')).sort();
ok(testFiles.length > 0, 'tests/ 目录存在且有 test-*.js 测试文件');
const pkgScripts = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).scripts || {};
const unregistered = testFiles.filter(n => JSON.stringify(pkgScripts).indexOf('tests/' + n) < 0);
ok(unregistered.length === 0,
  'tests/ 下的 test-*.js 全部已登记进 npm scripts' +
  (unregistered.length ? '（漏登记：' + unregistered.join(', ') + '）' : ''));

/* ---------- 3) 云 SDK 与密钥守卫 ---------- */
const allIgnores = [].concat(actual.map(x => x.value), RULES.ciIgnores());
ok(allIgnores.every(v => String(v).indexOf('miniprogram_npm') === -1),
  'miniprogram_npm 不在任何排除清单');
ok(allIgnores.every(v => String(v).indexOf('vendor') === -1),
  'logic/utils/vendor 不在任何排除清单（云 SDK 内联产物）');
const SDK_REL = 'logic/utils/vendor/workbuddy-cloud-sdk.js';
ok(fs.existsSync(path.join(ROOT, SDK_REL)), '云 SDK 内联产物存在：' + SDK_REL);
ok(!RULES.shouldExclude('vendor') && !RULES.shouldExclude('workbuddy-cloud-sdk.js'),
  'shouldExclude 放行 vendor 目录与其下的 SDK 文件');
ok(RULES.shouldExclude('private.wxab8e179de884e6b6.key'),
  '上传密钥文件被排除清单拦截，不会进入代码包');
ok(RULES.shouldExclude('将项目重构为微信小游戏架构.miora') && RULES.ciIgnores().indexOf('*.miora') >= 0,
  '工作台 *.miora 元数据被排除清单拦截，不会进入代码包');

/* ---------- 4) pack.js / upload.js 接上单一来源 ---------- */
const packSrc = fs.readFileSync(path.join(ROOT, 'pack.js'), 'utf8');
const uploadSrc = fs.readFileSync(path.join(ROOT, 'upload.js'), 'utf8');
ok(packSrc.indexOf('pack-rules') >= 0 && packSrc.indexOf('shouldExclude') >= 0,
  'pack.js 通过 pack-rules.shouldExclude 排除');
ok(uploadSrc.indexOf('pack-rules') >= 0 && uploadSrc.indexOf('RULES.ciIgnores()') >= 0,
  'upload.js 通过 pack-rules.ciIgnores 排除');
ok(uploadSrc.indexOf("type: 'miniGame'") >= 0 && uploadSrc.indexOf('wxab8e179de884e6b6') >= 0,
  'upload.js 以 miniGame 类型上传至 wxab8e179de884e6b6');

/* ---------- 5) 行尾规范化 ---------- */
ok(/text=auto eol=lf/.test(fs.readFileSync(path.join(ROOT, '.gitattributes'), 'utf8')),
  '.gitattributes 锁定 LF');
ok(/replace\(\/\\r\\n\/g, '\\n'\)/.test(packSrc) && /replace\(\/\\r\/g, '\\n'\)/.test(packSrc),
  'pack.js 入包前把 CRLF / 裸 CR 统一转 LF');
ok(/0xEF && .*0xBB && .*0xBF/.test(packSrc),
  'pack.js 入包前剥掉 UTF-8 BOM');
ok(/entries\.reduce\(\(s, e\) => s \+ e\.data\.length, 0\)/.test(packSrc),
  'pack.js 体积按规范化后的实际入包字节统计');

/* ---------- 6) 体积守卫（小游戏主包 4MB） ---------- */
ok(RULES.shouldExclude('node_modules') && RULES.devtoolsIgnores().some(x => x.value === 'node_modules'),
  'node_modules 在打包/上传/开发者工具三处排除清单中（避免 80051 超限）');
let bytes = 0;
(function walk(dir) {
  fs.readdirSync(dir).forEach(name => {
    if (RULES.shouldExclude(name)) return;
    const p = path.join(dir, name);
    const st = fs.statSync(p);
    if (st.isDirectory()) walk(p);
    else bytes += st.size;
  });
})(ROOT);
ok(bytes < 4 * 1024 * 1024,
  '小游戏入包源码体积 ' + (bytes / 1048576).toFixed(2) + ' MB < 4MB（主包上限）');
const vendor = path.join(ROOT, SDK_REL);
if (fs.existsSync(vendor)) {
  const vs = fs.statSync(vendor).size;
  ok(vs < 360 * 1024,
    'vendor SDK ' + (vs / 1024).toFixed(1) + 'KB < 360KB（babel 后 <512KB 单文件上限）');
}

console.log('\n' + '='.repeat(52));
console.log('小游戏打包排除清单校验（单一来源：scripts/pack-rules.js）');
if (failures.length === 0) {
  console.log('全部通过：' + passes + ' 项断言 ✓');
  console.log('='.repeat(52) + '\n');
  process.exit(0);
} else {
  console.log('通过 ' + passes + ' 项，失败 ' + failures.length + ' 项：\n');
  failures.forEach((f, i) => console.log('  ' + (i + 1) + '. ' + f));
  console.log('='.repeat(52) + '\n');
  process.exit(1);
}
