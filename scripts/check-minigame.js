/**
 * 微信小游戏架构静态校验（替代原 check-wxml.js）
 *
 * 小游戏没有 WXML/WXSS/Page/App：全部 UI 由 Canvas 绘制、路由由场景栈管理。
 * 本校验盯住架构红线：
 *   1. game.json / project.config.json 是小游戏配置且无小程序页面残留
 *   2. src/ logic/ 下不出现 WXML/WXSS/app.json，也不调用 Page()/App()/navigateTo
 *   3. 五个场景齐全，全部继承 runtime/scene 的 Scene 基类
 *   4. src/ game.js 中的所有相对 require 路径都能解析到真实文件
 *   5. 引擎双副本一致（core/ 与 logic/core/）
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
let pass = 0;
const fails = [];
function ok(c, l) { if (c) pass++; else fails.push(l); }

const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const exists = rel => fs.existsSync(path.join(ROOT, rel));

const gameJson = JSON.parse(read('game.json'));
const projCfg = JSON.parse(read('project.config.json'));
ok(projCfg.compileType === 'game', 'project.config.json compileType = game');
ok(projCfg.miniprogramRoot === './', 'project.config.json miniprogramRoot = ./');
ok(gameJson.deviceOrientation === 'landscape', 'game.json 横屏');
ok(exists('game.js') && read('game.js').indexOf("require('./src/main').start()") >= 0,
  'game.js 入口启动 src/main');

const SCENES = ['home', 'table', 'profile', 'replay', 'puzzle'];
SCENES.forEach(name => {
  const rel = 'src/scenes/' + name + '.js';
  if (!exists(rel)) { ok(false, '缺少场景 ' + rel); return; }
  const src = read(rel);
  ok(src.indexOf("require('../runtime/scene')") >= 0 && src.indexOf('extends Scene') >= 0,
    rel + ' 继承 Scene 基类');
  ok(/module\.exports\s*=\s*\{\s*\w+Scene\s*\}/.test(src),
    rel + ' 导出场景类');
});

function walk(dir, ext, out) {
  fs.readdirSync(dir).forEach(n => {
    if (n === 'node_modules' || n === 'vendor' || n === 'legacy') return;
    const full = path.join(dir, n);
    const st = fs.statSync(full);
    if (st.isDirectory()) walk(full, ext, out);
    else if (ext.test(n)) out.push(path.relative(ROOT, full).replace(/\\/g, '/'));
  });
  return out;
}

const runtimeFiles = ['game.js']
  .concat(walk(path.join(ROOT, 'src'), /\.js$/, []))
  .concat(walk(path.join(ROOT, 'logic'), /\.js$/, []));

// 小程序页面遗留守卫
const legacyAssets = []
  .concat(walk(path.join(ROOT, 'src'), /\.(wxml|wxss|wxs)$/, []))
  .concat(walk(path.join(ROOT, 'logic'), /\.(wxml|wxss|wxs)$/, []));
ok(legacyAssets.length === 0 && !exists('app.json') && !exists('miniprogram/app.json'),
  '运行时目录无 WXML/WXSS/app.json 小程序页面残留');

const stripComments = src => src
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:])\/\/.*$/gm, '$1');
const forbidden = /\b(App|Page|Component)\s*\(|wx\.(navigateTo|redirectTo|reLaunch|createSelectorQuery|setPageOrientation)\s*\(/;
const offenders = runtimeFiles.filter(f => forbidden.test(stripComments(read(f))));
ok(offenders.length === 0,
  '运行时代码不调用小程序页级 API（App/Page/navigateTo/createSelectorQuery 等）' +
  (offenders.length ? '（命中：' + offenders.join(', ') + '）' : ''));

// 相对 require 路径解析
let broken = [];
runtimeFiles.forEach(rel => {
  const src = read(rel);
  const re = /require\(\s*['"](\.[^'"]+)['"]\s*\)/g;
  let m;
  while ((m = re.exec(src))) {
    const target = path.resolve(path.dirname(path.join(ROOT, rel)), m[1]);
    if (!fs.existsSync(target) && !fs.existsSync(target + '.js') &&
        !fs.existsSync(path.join(target, 'index.js'))) {
      broken.push(rel + ' → ' + m[1]);
    }
  }
});
ok(broken.length === 0, '运行时所有相对 require 路径可解析' +
  (broken.length ? '（失效：' + broken.join('; ') + '）' : ''));

// 引擎双副本一致
ok(read('core/poker-core.js') === read('logic/core/poker-core.js'),
  '引擎双副本一致（core/poker-core.js 与 logic/core/poker-core.js）');

console.log('\n' + '='.repeat(52));
console.log('微信小游戏架构校验');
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
