/**
 * 打包/上传排除清单 —— 单一来源（微信小游戏版）
 *
 * 小游戏工程根就是仓库根（game.js / game.json / project.config.json），
 * 运行时代码分布在 src/、logic/、core/，其余开发资产（文档/测试/原型/迁移）
 * 必须全部排除，否则会撑爆微信代码包或泄露密钥。
 *
 * 消费方：
 *   pack.js collect()           → shouldExclude(name)
 *   upload.js ci.Project        → ciIgnores()
 *   project.config.json         → devtoolsIgnores()（check-pack-rules.js 校验无漂移）
 */
module.exports = {
  TEST_FILES: [],
  EXCLUDE_FILES: [
    'package.json',
    'package-lock.json',
    'pack.js',
    'upload.js',
    'README.md',
    'CLAUDE.md',
    '.gitignore',
    '.gitattributes'
  ],
  EXCLUDE_FOLDERS: [
    '.git',
    'node_modules',
    'dist',
    'preview',
    'docs',
    'tests',
    'scripts',
    'prototype',
    'migrations',
    'cloudfunctions',
    // 工具的工作目录：微信开发者工具（minigame helper）与本地 agent 的会话缓存。
    // 这些目录含运行时被锁定的文件（helper 的 service.owner 常驻打开），既不该进包，
    // 也会让 pack.js 读文件直接 EBUSY 失败。
    '.weixin-minigame-helper',
    '.workbuddy'
  ],
  EXCLUDE_PREFIX: ['test-'],
  // 工作台生成的会话元数据（*.miora），与游戏运行无关，不进代码包
  EXCLUDE_SUFFIX: ['.miora'],
  SECRET_PATTERNS: [/\.key$/i, /\.pem$/i, /^private\./, /^\.wbapp_.*\.privacy\.json$/],

  shouldExclude(name) {
    const files = this.TEST_FILES.concat(this.EXCLUDE_FILES);
    const folders = this.EXCLUDE_FOLDERS;
    return files.indexOf(name) >= 0
      || folders.indexOf(name) >= 0
      || this.EXCLUDE_PREFIX.some(p => name.startsWith(p))
      || this.EXCLUDE_SUFFIX.some(s => String(name).toLowerCase().endsWith(s))
      || this.SECRET_PATTERNS.some(re => re.test(name));
  },

  ciIgnores() {
    return this.EXCLUDE_FILES
      .concat(this.EXCLUDE_FOLDERS.map(f => f + '/**'))
      .concat(['*.key', '*.pem', 'private.*', '.wbapp_*.privacy.json', '*.miora']);
  },

  devtoolsIgnores() {
    const folders = this.EXCLUDE_FOLDERS.map(v => ({ type: 'folder', value: v }));
    const files = this.EXCLUDE_FILES.concat(this.TEST_FILES)
      .map(v => ({ type: 'file', value: v }));
    return folders.concat(files);
  }
};
