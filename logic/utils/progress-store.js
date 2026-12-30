/**
 * 牌桌进度存档（本地，不进云）
 *
 * 用途：把「一手结束时」的桌面状态留在本地，重进小程序可以接着打，
 * 不用从买入 1000 重新开始。对应旧小程序版的 saveSnapshot / restoreRoom。
 *
 * 边界（有意不做的部分）：
 *   - **只存手牌之间的状态**，不存进行中的那一手。引擎的「谁已行动过、加注权
 *     是否重开」这部分状态只活在 game 内部（`actedBet` / `canRaise`），
 *     loadSnapshot 会把它们重置成初始值——存档若是残局，恢复出来会绕过下注轮
 *     规则（同一个人能再加注一次）。这是真实的规则漏洞，不是保守：
 *     宁可丢一手，不可造出非法牌局。
 *   - 只存 AI / SNG。好友房的进度在云端纸牌桌（room state），本地存档会和
 *     房主端权威状态打架。
 *   - 12 小时过期：跨天回来接着打一手昨天的牌没有意义，也会让「今日战绩」混乱。
 *
 * 纯本地：wx.getStorageSync / setStorageSync，无网络、无新隐私权限。
 */
const KEY = 'poker_table_progress';
/** 过期时长：12 小时 */
const MAX_AGE_MS = 12 * 3600 * 1000;

/** 存一份进度。失败静默（存储满/隐私限制时不影响牌局）。 */
function save(data) {
  try {
    if (!data || !data.players || !data.players.length) return false;
    wx.setStorageSync(KEY, Object.assign({ at: Date.now() }, data));
    return true;
  } catch (e) {
    return false;
  }
}

/** 读进度。无存档 / 过期 / 结构损坏一律返回 null（过期顺手清掉）。 */
function load() {
  try {
    const rec = wx.getStorageSync(KEY);
    if (!rec || !Array.isArray(rec.players) || !rec.players.length) return null;
    if (!rec.at || Date.now() - rec.at > MAX_AGE_MS) { clear(); return null; }
    return rec;
  } catch (e) {
    return null;
  }
}

function clear() {
  try { wx.removeStorageSync(KEY); } catch (e) { /* 忽略 */ }
}

/** 首页按钮文案用：`第 7 手 · 筹码 1240` */
function summary(rec) {
  if (!rec) return '';
  const me = (rec.players || []).filter(p => p.seat === 0)[0];
  const stack = me ? me.stack : 0;
  return `第 ${rec.handNo || 1} 手 · 筹码 ${stack}`;
}

module.exports = { KEY, MAX_AGE_MS, save, load, clear, summary };
