/**
 * 打包脚本：把微信小游戏代码打成可分发 zip
 *
 * 用途：
 *   1. 交付给其他开发者（对方导入即可运行）
 *   2. CI 归档
 *   3. 上传前体积复核
 *
 * 用法：node pack.js
 * 产物：dist/game-theory-minigame-0.8.6.zip
 *
 * 实现说明：自实现 zip 写入（zlib deflateRaw + CRC32），
 * 不依赖系统 tar / 第三方压缩库，避免 Windows 下的 execSync EBUSY 问题。
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const RULES = require('./scripts/pack-rules');

const SRC = __dirname;                 // 小游戏工程根 = 仓库根
const DIST = path.join(__dirname, 'dist');
const VERSION = '0.8.6';
const ZIP_NAME = `game-theory-minigame-${VERSION}.zip`;

// 排除清单单一来源：scripts/pack-rules.js（pack.js / upload.js /
// project.config.json 三处共用，check-pack-rules.js 校验无漂移）。
// 云 SDK 内联在 logic/utils/vendor/，clone 即可上传，无需「构建 npm」。
const EXCLUDE_RULES = RULES;

/* ============================================================
 * 最小可用 ZIP 实现（store 或 deflate）
 * ========================================================== */

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = 0 ^ (-1);
  for (let i = 0; i < buf.length; i++) c = (c >>> 8) ^ CRC_TABLE[(c ^ buf[i]) & 0xFF];
  return (c ^ (-1)) >>> 0;
}

/**
 * 生成 zip。
 * @param {Array<{name:string, data:Buffer}>} entries
 */
function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;

  entries.forEach(e => {
    const nameBuf = Buffer.from(e.name.replace(/\\/g, '/'), 'utf8');
    const crc = crc32(e.data);
    const raw = e.data;

    // 尝试压缩；压缩后反而更大则用 store
    let method = 0;
    let payload = raw;
    if (raw.length > 64) {
      const deflated = zlib.deflateRawSync(raw, { level: 9 });
      if (deflated.length < raw.length) {
        method = 8;
        payload = deflated;
      }
    }

    // local file header
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);   // signature
    lfh.writeUInt16LE(20, 4);           // version needed
    lfh.writeUInt16LE(0x0800, 6);       // flags: UTF-8 filename
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(0, 10);           // mod time
    lfh.writeUInt16LE(0x21, 12);        // mod date (1996-01-01, 固定值保证可复现)
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(raw.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);
    locals.push(lfh, nameBuf, payload);

    // central directory entry
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);           // version made by
    cdh.writeUInt16LE(20, 6);           // version needed
    cdh.writeUInt16LE(0x0800, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(0, 12);
    cdh.writeUInt16LE(0x21, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(payload.length, 20);
    cdh.writeUInt32LE(raw.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);           // extra
    cdh.writeUInt16LE(0, 32);           // comment
    cdh.writeUInt16LE(0, 34);           // disk number
    cdh.writeUInt16LE(0, 36);           // internal attrs
    cdh.writeUInt32LE(0, 38);           // external attrs
    cdh.writeUInt32LE(offset, 42);      // local header offset
    centrals.push(cdh, nameBuf);

    offset += lfh.length + nameBuf.length + payload.length;
  });

  const centralBuf = Buffer.concat(centrals);

  // end of central directory
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, centralBuf, eocd]);
}

function collect(dir, base = '') {
  const out = [];
  fs.readdirSync(dir).forEach(name => {
    // 排除名单同时作用于文件与目录（node_modules 等整棵子树跳过）
    if (EXCLUDE_RULES.shouldExclude(name)) return;
    const full = path.join(dir, name);
    const rel = base ? base + '/' + name : name;
    const st = fs.statSync(full);
    if (st.isDirectory()) out.push(...collect(full, rel));
    else out.push({ rel, full, size: st.size });
  });
  return out;
}

function main() {
  console.log('='.repeat(54));
  console.log('概率与博弈 · 打包');
  console.log('='.repeat(54));

  // 小游戏入口与引擎完整性校验：缺失必须阻断打包
  const required = [
    'game.js', 'game.json', 'project.config.json',
    'core/poker-core.js', 'logic/core/poker-core.js',
    'src/main.js', 'src/runtime/scene.js',
    'src/scenes/home.js', 'src/scenes/table.js', 'src/scenes/table-constants.js',
    'src/scenes/table-friend-sync.js', 'src/scenes/table-sng.js', 'src/scenes/table-ui-actions.js',
    'src/ui/table-render.js', 'src/ui/table-layout.js', 'src/ui/table-settlement.js',
    'src/ui/table-log.js', 'src/ui/table-overlays.js',
    'src/scenes/profile.js', 'src/scenes/replay.js', 'src/scenes/puzzle.js',
    'src/scenes/hand-chart.js', 'logic/utils/hand-chart.js',
    'logic/utils/review-check.js', 'logic/utils/host-mirror.js',
    'logic/utils/vendor/workbuddy-cloud-sdk.js'
  ];
  const missing = required.filter(f => !fs.existsSync(path.join(SRC, f)));
  if (missing.length) {
    console.error('\n✗ 以下小游戏必需文件缺失，拒绝打包：\n  ' + missing.join('\n  '));
    process.exit(1);
  }
  const gameJson = JSON.parse(fs.readFileSync(path.join(SRC, 'game.json'), 'utf8'));
  const projCfg = JSON.parse(fs.readFileSync(path.join(SRC, 'project.config.json'), 'utf8'));
  if (projCfg.compileType !== 'game' || gameJson.deviceOrientation !== 'landscape') {
    console.error('\n✗ game.json / project.config.json 不是横屏小游戏配置，拒绝打包');
    process.exit(1);
  }

  const files = collect(SRC);
  const total = files.reduce((s, f) => s + f.size, 0);
  const LIMIT = 4 * 1024 * 1024;

  console.log('源目录  : ./（小游戏工程根）');
  console.log('文件数  : ' + files.length);
  console.log('总体积  : ' + (total / 1024).toFixed(1) + ' KB');
  console.log('包体积  : ' + (total / 1024 / 1024).toFixed(2) + ' MB / 4.00 MB' +
    (total < LIMIT ? '  ✓ 合规' : '  ✗ 超限'));
  console.log('-'.repeat(54));

  if (total >= LIMIT) {
    console.error('\n包体积超出微信小游戏主包 4MB 限制，打包中止。');
    console.error('建议：检查是否误包含非运行资产，或将资源外置 CDN。');
    process.exit(1);
  }

  console.log('✓ 小游戏入口 / 引擎 / 场景完整性检查通过（' + required.length + ' 项必需文件）');

  // 生成 zip
  if (!fs.existsSync(DIST)) fs.mkdirSync(DIST);
  const zipPath = path.join(DIST, ZIP_NAME);
  // ⚠️ 文本文件统一规范化为 LF 后再入包。
  // 仓库有 .gitattributes（* text=auto eol=lf）保证**入库**是 LF，但 Windows 上的
  // 编辑器/工具仍可能把**工作区**写成 CRLF，而打包读的正是工作区文件。
  // 后果：包内行尾与仓库不一致，任何后续 diff 都会整片红，且难以判断是真改动还是行尾。
  // 也在此顺带去掉 BOM —— wcc 对 BOM 比对 CRLF 更敏感。
  const TEXT_EXT = new Set(['.js', '.json', '.ts']);
  let normalized = 0, strippedBom = 0;
  const entries = files.map(f => {
    let data = fs.readFileSync(f.full);
    if (TEXT_EXT.has(path.extname(f.rel).toLowerCase())) {
      if (data.length >= 3 && data[0] === 0xEF && data[1] === 0xBB && data[2] === 0xBF) {
        data = data.slice(3);            // 去 UTF-8 BOM
        strippedBom++;
      }
      if (data.includes(0x0D)) {        // 含 CR → 统一转 LF
        data = Buffer.from(
          data.toString('utf8').replace(/\r\n/g, '\n').replace(/\r/g, '\n'), 'utf8');
        normalized++;
      }
    }
    return { name: f.rel, data: data };
  });
  if (normalized || strippedBom) {
    console.log('✓ 行尾规范化：' + normalized + ' 个文件 CRLF → LF' +
      (strippedBom ? '，' + strippedBom + ' 个文件去 BOM' : ''));
  } else {
    console.log('✓ 行尾检查通过（全部 LF，无 BOM）');
  }
  const zipBuf = makeZip(entries);
  fs.writeFileSync(zipPath, zipBuf);
  // ⚠️ 体积按**规范化后**的实际入包数据统计，与上面 limit 判定用的 files[].size
  // （工作区原始字节）口径不同。CRLF → LF 会少几百字节，报数要用真实值。
  const rawTotal = entries.reduce((s, e) => s + e.data.length, 0);

  const ratio = rawTotal > 0 ? (1 - zipBuf.length / rawTotal) * 100 : 0;
  console.log('\n' + '-'.repeat(54));
  console.log('✓ 打包完成');
  console.log('  产物    : dist/' + ZIP_NAME);
  console.log('  原始体积: ' + (rawTotal / 1024).toFixed(1) + ' KB');
  console.log('  压缩后  : ' + (zipBuf.length / 1024).toFixed(1) + ' KB  (压缩率 ' + ratio.toFixed(0) + '%)');
  console.log('  文件数  : ' + entries.length);
  console.log('');
  console.log('使用方式：');
  console.log('  1. 解压 zip');
  console.log('  2. 微信开发者工具 →「导入项目」→ 项目类型选「小游戏」→ 选择解压目录');
  console.log('  3. AppID: ' + projCfg.appid + ' → 开始开发');
  console.log('='.repeat(54) + '\n');
}

main();

