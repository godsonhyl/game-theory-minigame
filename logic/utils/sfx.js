/**
 * 牌局音效：纯代码合成 PCM → 写成 WAV 保存到用户目录 → InnerAudioContext 多槽位播放。
 *
 * 为什么不再用 wx.createWebAudioContext（0.5.x 的做法）：
 *   小游戏真机上 WebAudio 合成很不稳定——部分 Android / 旧基础库会出现
 *   state=running 却完全没声音；iOS 静音键还会把 WebAudio 整路静音。
 *   0.5.8 / 0.5.9「牌局音效没生效」的根因就在这里。
 *
 * 现行链路（horsewalk 已验证的成熟方案）：
 *   1) 运行时把 23 个音色合成 16-bit / 22050Hz 单声道 PCM，包成 WAV 写到
 *      wx.env.USER_DATA_PATH/sfx_poker_v1/*.wav（合计约 250KB，仓库与代码包零音频资源）；
 *   2) 首次触控 unlock() 时一次性预热（已落盘的文件直接复用，不重复合成）；
 *   3) InnerAudioContext 6 个槽位轮转播放，每个音效独立音量；
 *   4) 初始化时 wx.setInnerAudioOption({ mixWithOther: true, obeyMuteSwitch: false })，
 *      iOS 静音键开着也能出声；
 *   5) 音效总开关仍读 settings.sound（设置面板「音效」项），关闭时直接静默。
 *
 * 环境不具备能力（Node 自测 / 极低基础库 / 无文件系统）时全部静默降级，绝不抛错。
 *
 * 音色一览（全部 < 0.65s，短促不吵；dur 为合成时长，vol 为播放音量）：
 *   deal   发牌                 高频短「唰」
 *   flop   翻牌三张             三连升调「唰唰唰」
 *   turnCard 转牌               单声略低「唰」
 *   riverCard 河牌              单声略高「唰」
 *   check  过牌                 桌面轻敲两下（低频咚咚）
 *   bet    翻后下注             筹码入池（两声高频嗒）
 *   call   跟注                 柔和筹码两响
 *   open   开池加注             筹码 + C5→G5 上行双音
 *   raise  加注/再加注          筹码 + E5→A5 上行双音
 *   allin  全下                 重筹码砸桌 + 三连上行
 *   fold   弃牌                 低频下滑「噗」
 *   chip   补码/筹码堆叠        三连清脆筹码声
 *   turn   轮到我行动           柔和双频叮咚
 *   win    赢下本手             上行琶音 C5-E5-G5-C6
 *   end    本手结束（未赢）     下行双音（中性收尾）
 *   click  按钮/界面点击        30ms 高频嗒
 *   warn   倒计时 5s / 3s       轻短「嗒嗒」滴答
 *   clock  限时局最后 60s       柔和钟音（C5→G4）
 *   timeout 被动代弃/自动站起   下行双音 A4→D4
 *   chat   收到对手/AI 消息     轻短「啵」
 *   blind  涨盲                 上行三连 D5-G5-B5
 *   eliminate SNG 淘汰          下行低频沉音 A3→F3→D3
 *   champion SNG 夺冠           上行琶音 C5-E5-G5-C6-E6
 */

const SR = 22050;            // 合成采样率：短促音效够用，单个文件仅几 KB
const SLOTS = 6;             // InnerAudioContext 槽位数（轮转复用，避免无限创建）
const DIR_NAME = 'sfx_poker_v1';
const PEAK = 0.9;            // 波形归一化峰值：够响且不削波

let ready = false;           // InnerAudio + 文件系统初始化完成
let failed = false;          // 初始化失败（不再重试，避免每次 play 都抛错）
let unlocked = false;        // 是否经过用户手势（仅用于诊断）
let prewarmed = false;       // 全部音色已合成/落盘
let warmStarted = false;     // 分帧预热已启动（避免重复排队）
let warmTimer = null;        // 分帧预热定时器（诊断/测试用）
let optionDone = false;      // setInnerAudioOption 是否已调用
let dir = '';                // 音效缓存目录
let slotI = 0;               // 槽位轮转游标
let played = 0;              // 已播放次数（诊断）
let lastError = '';
let initError = '';
const slots = [];            // { a: InnerAudioContext, src: string }
const clips = {};            // name -> { path, volume }
let settingsRef = null;      // settings 模块缓存（避免每次 play 都 require）

// 分帧预热参数：首帧同步只合成最常用的 2 个，其余每 ~1 帧 3 个摊开，
// 避免首次触控回调里一次性合成 + 写盘 23 个 wav 造成可感知卡顿。
const WARM_SYNC = 2;
const WARM_CHUNK = 3;
const WARM_DELAY = 16;
// 预热优先顺序：开局/操作最常先响的排前面（清单外的新音色自动追加在末尾）
const WARM_ORDER = [
  'deal', 'click', 'check', 'call', 'bet', 'open', 'raise', 'fold',
  'flop', 'turnCard', 'riverCard', 'turn', 'allin', 'win', 'end', 'warn',
  'timeout', 'blind', 'chat', 'clock', 'eliminate', 'champion', 'chip'
];

function log() {
  try {
    if (typeof console !== 'undefined' && console.log) console.log.apply(console, arguments);
  } catch (e) { /* 忽略 */ }
}

function getWx() {
  try { return typeof wx !== 'undefined' ? wx : null; } catch (e) { return null; }
}

function getFs() {
  try {
    const w = getWx();
    return w && typeof w.getFileSystemManager === 'function' ? w.getFileSystemManager() : null;
  } catch (e) { return null; }
}

/** 当前环境是否具备「InnerAudioContext + 用户目录文件系统」 */
function supported() {
  try {
    const w = getWx();
    return !!w
      && typeof w.createInnerAudioContext === 'function'
      && typeof w.getFileSystemManager === 'function'
      && !!(w.env && w.env.USER_DATA_PATH);
  } catch (e) { return false; }
}

/**
 * 初始化：设置全局音频选项（不跟随 iOS 静音键）、准备缓存目录。
 * 幂等；失败只记错误并返回 false，不抛错。
 */
function ensure() {
  if (ready) return true;
  if (failed) return false;
  try {
    if (!supported()) {
      initError = 'no InnerAudioContext/fs';
      return false;          // 不置 failed：基础库/宿主可能在后续可用（如单测注入 mock）
    }
    const w = getWx();
    if (!optionDone) {
      optionDone = true;
      if (typeof w.setInnerAudioOption === 'function') {
        try {
          w.setInnerAudioOption({
            mixWithOther: true,
            obeyMuteSwitch: false,   // iOS 静音键开着也能出声（真机没声音的高频元凶）
            fail(err) {
              lastError = 'setInnerAudioOption: ' + ((err && (err.errMsg || err.errCode)) || 'fail');
              log('[sfx] ' + lastError);
            }
          });
        } catch (e1) { /* 老基础库忽略 */ }
      }
    }
    if (!dir) {
      const d = w.env.USER_DATA_PATH + '/' + DIR_NAME;
      try { w.getFileSystemManager().mkdirSync(d); } catch (e2) { /* 已存在 */ }
      dir = d;
    }
    ready = true;
    initError = '';
    log('[sfx] ready: mode=inner dir=' + dir);
    return true;
  } catch (e) {
    initError = String((e && e.message) || e);
    lastError = initError;
    log('[sfx] init failed: ' + initError);
    return false;
  }
}

/**
 * 用户手势起点统一调用（input.js onTouchStart / tapDesign）。
 * InnerAudio 本身不需要手势解锁，这里只做初始化 + 启动分帧预热，避免第一次动作音效现场合成卡顿。
 */
function unlock() {
  if (!ensure()) return false;
  unlocked = true;
  prewarm();
  return true;
}

/** 预热排程：优先音色在前（WARM_ORDER），清单里新增/遗漏的音色补在后面 */
function warmNameList() {
  const seen = {};
  const out = [];
  WARM_ORDER.forEach(n => {
    if (VOICES[n] && !seen[n]) { seen[n] = true; out.push(n); }
  });
  Object.keys(VOICES).forEach(n => {
    if (!seen[n]) { seen[n] = true; out.push(n); }
  });
  return out;
}

/**
 * 预热全部音色：已落盘的文件直接复用，不重复合成。
 * 分帧进行：先同步合成首帧最可能用到的前 WARM_SYNC 个，其余用 setTimeout 每帧
 * WARM_CHUNK 个摊开（首触控回调不再一次性做 23 次合成 + 写盘）。
 * 未及预热的音色在 play/clipFor 时仍会按需同步合成，不影响功能。
 */
function prewarm() {
  if (warmStarted || prewarmed) return;
  warmStarted = true;
  try {
    const list = warmNameList();
    const head = Math.min(WARM_SYNC, list.length);
    for (let i = 0; i < head; i++) clipFor(list[i]);
    let i = head;
    if (i >= list.length) { prewarmed = true; return; }
    const step = () => {
      warmTimer = null;
      try {
        const end = Math.min(list.length, i + WARM_CHUNK);
        for (; i < end; i++) clipFor(list[i]);
        if (i < list.length) {
          warmTimer = setTimeout(step, WARM_DELAY);
        } else {
          prewarmed = true;
        }
      } catch (e) {
        // 预热失败不影响后续按需合成，不再重试
        prewarmed = true;
      }
    };
    warmTimer = setTimeout(step, WARM_DELAY);
  } catch (e) {
    prewarmed = true;
  }
}

/* ---------- 合成：把原 WebAudio 振荡器编排离线渲染进 Float32 缓冲 ---------- */

/**
 * 单音写入：start 起始秒、freq→glideTo 频率滑动、dur 时长、type 波形、amp 混音权重。
 * 包络与旧 WebAudio 版一致：6ms 起音，随后衰减到接近 0（干净无咔哒）。
 */
function oscInto(out, start, freq, dur, type, amp, glideTo) {
  const i0 = Math.max(0, Math.floor(start * SR));
  const n = Math.min(out.length - i0, Math.floor(dur * SR));
  if (n <= 0) return;
  let phase = 0;
  const atk = Math.min(0.006, dur * 0.4);
  for (let i = 0; i < n; i++) {
    const sec = i / SR;
    const t = i / n;
    const f = glideTo ? freq * Math.pow(Math.max(30, glideTo) / freq, t) : freq;
    phase += 2 * Math.PI * f / SR;
    let s;
    if (type === 'square') s = Math.sin(phase) >= 0 ? 1 : -1;
    else if (type === 'triangle') s = (2 / Math.PI) * Math.asin(Math.sin(phase));
    else if (type === 'sawtooth') s = ((phase / (2 * Math.PI)) % 1) * 2 - 1;
    else s = Math.sin(phase);
    let env;
    if (sec < atk) env = sec / Math.max(0.0001, atk);
    else env = Math.pow(Math.max(0, (dur - sec) / Math.max(0.001, dur - atk)), 1.6);
    out[i0 + i] += s * amp * env;
  }
}

/** 离线渲染一个音色：合成 → 归一化到 0.9 峰值 */
function renderVoice(spec) {
  const out = new Float32Array(Math.ceil((spec.dur + 0.04) * SR));
  const o = {
    osc(t, freq, dur, type, amp, glideTo) {
      oscInto(out, t, freq, dur, type, amp, glideTo);
    }
  };
  spec.make(o);
  let peak = 0;
  for (let i = 0; i < out.length; i++) {
    const a = out[i] < 0 ? -out[i] : out[i];
    if (a > peak) peak = a;
  }
  if (peak > 0.0001) {
    const k = PEAK / peak;
    for (let i = 0; i < out.length; i++) out[i] *= k;
  }
  return out;
}

/** 16-bit 单声道 PCM 包成 WAV（44 字节标准头） */
function encodeWav(samples) {
  const n = samples.length;
  const buf = new ArrayBuffer(44 + n * 2);
  const dv = new DataView(buf);
  const str = (off, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(off + i, s.charCodeAt(i)); };
  str(0, 'RIFF');
  dv.setUint32(4, 36 + n * 2, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);       // PCM
  dv.setUint16(22, 1, true);       // 单声道
  dv.setUint32(24, SR, true);
  dv.setUint32(28, SR * 2, true);  // 字节率
  dv.setUint16(32, 2, true);       // 块对齐
  dv.setUint16(34, 16, true);      // 位深
  str(36, 'data');
  dv.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) {
    let s = samples[i];
    if (s > 1) s = 1; else if (s < -1) s = -1;
    dv.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return buf;
}

/* ---------- 音色编排（参数即原 WebAudio 版的时间/频率/音量，保证听感一致） ---------- */
const VOICES = {
  // 发牌：高频三角波瞬音 + 轻微下滑，像牌擦过桌布
  deal: {
    dur: 0.08, vol: 0.7,
    make(o) { o.osc(0, 2400, 0.05, 'triangle', 0.10, 1200); }
  },
  // 翻牌：三张连续擦牌声，音高略升，提示三张一起亮
  flop: {
    dur: 0.16, vol: 0.78,
    make(o) {
      [2000, 2250, 2500].forEach((f, i) => o.osc(i * 0.045, f, 0.045, 'triangle', 0.09, f * 0.55));
    }
  },
  // 转牌：单声擦牌，比翻牌高一点但不抢
  turnCard: {
    dur: 0.08, vol: 0.72,
    make(o) { o.osc(0, 2300, 0.05, 'triangle', 0.10, 1300); }
  },
  // 河牌：单声更亮更短，收尾感
  riverCard: {
    dur: 0.09, vol: 0.74,
    make(o) { o.osc(0, 2650, 0.055, 'triangle', 0.10, 1500); }
  },
  // 过牌：指节敲桌两下（低频正弦短音）
  check: {
    dur: 0.2, vol: 0.8,
    make(o) {
      o.osc(0, 190, 0.07, 'sine', 0.22);
      o.osc(0.1, 160, 0.07, 'sine', 0.18);
    }
  },
  // 下注：筹码入池（两声高频嗒，第二声更轻）
  bet: {
    dur: 0.12, vol: 0.78,
    make(o) {
      o.osc(0, 2100, 0.035, 'square', 0.07);
      o.osc(0.06, 1700, 0.03, 'square', 0.05);
    }
  },
  // 跟注：柔和筹码两响（音更低、尾音更圆，和 check 的闷响区分开）
  call: {
    dur: 0.12, vol: 0.8,
    make(o) {
      o.osc(0, 1500, 0.035, 'triangle', 0.09);
      o.osc(0.055, 1300, 0.035, 'triangle', 0.07);
    }
  },
  // 开池加注：筹码 + C5→G5 上行双音（比 raise 柔和，听感是「我先开个价」）
  open: {
    dur: 0.34, vol: 0.9,
    make(o) {
      o.osc(0, 2100, 0.035, 'square', 0.075);
      o.osc(0.05, 1700, 0.03, 'square', 0.05);
      o.osc(0.09, 523, 0.1, 'triangle', 0.10);
      o.osc(0.17, 784, 0.14, 'triangle', 0.10);
    }
  },
  // 加注/再加注：筹码 + 上行双音（E5→A5），提醒「注码变了」
  raise: {
    dur: 0.35, vol: 0.95,
    make(o) {
      o.osc(0, 2100, 0.035, 'square', 0.08);
      o.osc(0.05, 1700, 0.03, 'square', 0.055);
      o.osc(0.1, 659, 0.1, 'triangle', 0.1);
      o.osc(0.18, 880, 0.14, 'triangle', 0.1);
    }
  },
  // 补码/筹码堆叠：三连清脆筹码声
  chip: {
    dur: 0.16, vol: 0.75,
    make(o) {
      o.osc(0, 2300, 0.03, 'square', 0.06);
      o.osc(0.05, 2000, 0.03, 'square', 0.055);
      o.osc(0.1, 1750, 0.035, 'square', 0.05);
    }
  },
  // 全下：重筹码砸桌（低频砰）+ 三连上行（高张力）
  allin: {
    dur: 0.52, vol: 1.0,
    make(o) {
      o.osc(0, 130, 0.12, 'sine', 0.3, 70);
      o.osc(0.12, 523, 0.09, 'triangle', 0.12);
      o.osc(0.21, 659, 0.09, 'triangle', 0.12);
      o.osc(0.3, 784, 0.18, 'triangle', 0.13);
    }
  },
  // 弃牌：低频下滑「噗」
  fold: {
    dur: 0.17, vol: 0.78,
    make(o) { o.osc(0, 320, 0.14, 'sine', 0.16, 140); }
  },
  // 轮到我：柔和叮咚（880 + 泛音 1760），不刺耳
  turn: {
    dur: 0.39, vol: 0.88,
    make(o) {
      o.osc(0, 880, 0.16, 'sine', 0.14);
      o.osc(0, 1760, 0.1, 'sine', 0.05);
      o.osc(0.16, 1174, 0.2, 'sine', 0.12);
    }
  },
  // 赢下本手：上行琶音 C5-E5-G5-C6
  win: {
    dur: 0.46, vol: 0.95,
    make(o) {
      [523, 659, 784, 1046].forEach((f, i) => o.osc(i * 0.09, f, 0.16, 'triangle', 0.13));
    }
  },
  // 本手结束（未赢）：下行双音，中性收尾
  end: {
    dur: 0.34, vol: 0.82,
    make(o) {
      o.osc(0, 660, 0.12, 'sine', 0.1);
      o.osc(0.13, 440, 0.18, 'sine', 0.1);
    }
  },
  // 界面点击：30ms 高频嗒
  click: {
    dur: 0.05, vol: 0.55,
    make(o) { o.osc(0, 1300, 0.03, 'square', 0.05); }
  },
  // 行动倒计时警告（5s/3s）：轻短「嗒嗒」滴答，比 click 更轻更短，紧迫但不刺耳
  warn: {
    dur: 0.18, vol: 0.82,
    make(o) {
      o.osc(0, 1600, 0.03, 'square', 0.06);
      o.osc(0.12, 1300, 0.03, 'square', 0.06);
    }
  },
  // 限时局最后 60s：柔和钟音下滑（C5→G4），与 UI 变橙同阈值
  clock: {
    dur: 0.21, vol: 0.86,
    make(o) { o.osc(0, 523, 0.18, 'sine', 0.12, 392); }
  },
  // 被动代弃/自动站起：下行双音（A4→D4），中性偏负，提示「非你主动」
  timeout: {
    dur: 0.36, vol: 0.86,
    make(o) {
      o.osc(0, 440, 0.12, 'sine', 0.12);
      o.osc(0.13, 294, 0.2, 'sine', 0.12);
    }
  },
  // 收到对手/AI 消息：轻短「啵」，三角波单声，社交反馈不抢戏
  chat: {
    dur: 0.11, vol: 0.68,
    make(o) { o.osc(0, 880, 0.08, 'triangle', 0.08); }
  },
  // 盲注涨盲：上行三连 D5-G5-B5（大调上行提示「升级了」），柔和三角波不刺耳
  blind: {
    dur: 0.33, vol: 0.9,
    make(o) {
      [587, 784, 988].forEach((f, i) => o.osc(i * 0.08, f, 0.14, 'triangle', 0.11));
    }
  },
  // SNG 淘汰——下行低频沉音（A3→F3→D3），出局感，短促不拖沓
  eliminate: {
    dur: 0.43, vol: 0.9,
    make(o) {
      [220, 175, 147].forEach((f, i) => o.osc(i * 0.12, f, 0.16, 'sine', 0.14, f * 0.7));
    }
  },
  // SNG 夺冠——上行琶音 C5-E5-G5-C6-E6（大调凯旋，比 win 多一个高点）
  champion: {
    dur: 0.61, vol: 1.0,
    make(o) {
      [523, 659, 784, 1046, 1318].forEach((f, i) => o.osc(i * 0.1, f, 0.18, 'triangle', 0.14));
    }
  }
};

/**
 * 首次用到某个音效时合成并写盘；已落盘则直接复用（跨次启动零合成开销）。
 * 返回 { path, volume } 或 null。
 */
function clipFor(name) {
  if (clips[name]) return clips[name];
  const spec = VOICES[name];
  if (!spec) return null;
  if (!dir) return null;
  const path = dir + '/' + name + '.wav';
  try {
    const fs = getFs();
    if (!fs) return null;
    let exists = false;
    try { fs.accessSync(path); exists = true; } catch (e0) { exists = false; }
    if (!exists) fs.writeFileSync(path, encodeWav(renderVoice(spec)));
    clips[name] = { path, volume: spec.vol };
    return clips[name];
  } catch (e) {
    lastError = 'build ' + name + ': ' + String((e && e.message) || e);
    log('[sfx] ' + lastError);
    return null;
  }
}

function wireError(a) {
  try {
    if (typeof a.onError === 'function') {
      a.onError(err => {
        lastError = 'inner: ' + ((err && (err.errMsg || err.errCode)) || 'error');
        log('[sfx] ' + lastError);
      });
    }
  } catch (e) {}
}

/** 轮转取一个 InnerAudioContext 槽位，换文件/音量后播放 */
function nextSlot(path, volume) {
  const w = getWx();
  while (slots.length < SLOTS) {
    if (!w || typeof w.createInnerAudioContext !== 'function') break;
    try {
      const a = w.createInnerAudioContext();
      wireError(a);
      slots.push({ a, src: '' });
    } catch (e) {
      lastError = 'createInnerAudioContext: ' + String((e && e.message) || e);
      log('[sfx] ' + lastError);
      break;
    }
  }
  if (!slots.length) return null;
  const s = slots[slotI++ % slots.length];
  try {
    if (s.src !== path) { s.a.src = path; s.src = path; }
    s.a.volume = volume;
  } catch (e2) {}
  return s;
}

/**
 * 播放一个音效。任何情况下都不抛错：
 * 音效开关关闭 / 环境不支持 / 合成或播放异常 → 静默跳过并返回 false。
 */
function play(name) {
  if (!name) return false;
  // 音效总开关（settings.sound）：所有音效统一从这里收口
  if (!soundOn()) return false;
  if (!VOICES[name]) return false;
  if (!ensure()) return false;
  if (!warmStarted) prewarm();
  const clip = clipFor(name);
  if (!clip) return false;
  try {
    const s = nextSlot(clip.path, clip.volume);
    if (!s) return false;
    try { s.a.stop(); } catch (e1) {}
    s.a.play();
    played++;
    log('[sfx] play ' + name + ' #' + played + ' vol=' + clip.volume);
    return true;
  } catch (e) {
    lastError = 'play ' + name + ': ' + String((e && e.message) || e);
    log('[sfx] ' + lastError);
    return false;
  }
}

/** 真机「试听」：发牌 → 加注 → 赢下本手 三连音，能听到就说明整条链路是通的 */
function demo() {
  try {
    if (!soundOn()) return false;
    if (!ensure()) return false;
    if (!warmStarted) prewarm();
    const ok = play('deal');
    try { setTimeout(() => play('raise'), 260); } catch (e) {}
    try { setTimeout(() => play('win'), 700); } catch (e) {}
    return ok;
  } catch (e) { return false; }
}

/** 读取音效总开关（settings 模块缓存为单例引用；读取失败时按开启处理） */
function soundOn() {
  try {
    if (!settingsRef) {
      const mod = require('./settings');
      settingsRef = mod && mod.settings;
    }
    return !settingsRef || settingsRef.get().sound !== false;
  } catch (e) { return true; }
}

/** 音色是否存在（供调用点/测试校验，避免 play 到不存在的名字静默无声） */
function has(name) {
  return !!VOICES[name];
}

/** 全部音色名（测试用：校验代码里引用的音色都在清单内） */
function names() {
  return Object.keys(VOICES);
}

/** 兼容旧接口：是否具备音频播放能力 */
function available() {
  return ensure();
}

/** 兼容旧接口：链路是否已就绪（InnerAudio 无 running 状态，就绪即可播） */
function isRunning() {
  return ready;
}

/**
 * 诊断快照（给设置面板 / vConsole 用）：
 *   api      当前环境是否具备 InnerAudio + 文件系统
 *   ready    初始化是否完成
 *   mode     固定 'inner' | 'none'
 *   state    'ready' | 'none'（沿用旧字段名，供 UI 判断）
 *   slots    已创建的音频槽位数
 *   files    已合成/落盘的音效数
 *   played   已播放次数
 *   error    最近一次错误
 */
function diag() {
  let api = false;
  try { api = supported(); } catch (e) {}
  let files = 0;
  for (const k in clips) files++;
  return {
    api,
    ready,
    created: ready,
    failed,
    unlocked,
    warming: warmStarted && !prewarmed,
    prewarmed,
    mode: ready ? 'inner' : 'none',
    state: ready ? 'ready' : 'none',
    time: played ? -1 : 0,
    slots: slots.length,
    files,
    played,
    error: lastError || initError
  };
}

/** 供单测直接检查合成产物（不写盘） */
function render(name) {
  const spec = VOICES[name];
  if (!spec) return null;
  return { samples: renderVoice(spec), volume: spec.vol, sr: SR };
}

module.exports = {
  SR,
  SLOTS,
  DIR_NAME,
  play,
  unlock,
  demo,
  available,
  isRunning,
  has,
  names,
  diag,
  render,
  encodeWav
};
