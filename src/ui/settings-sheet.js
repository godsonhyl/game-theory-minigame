/**
 * 牌桌设置面板（小游戏版）
 *
 * Canvas 上没有原生「多选列表」控件，这里用 wx.showActionSheet 做二级菜单：
 * 先列五项当前状态（开/关），点一项即切换并重新弹出，方便连续改多项。
 * 与旧小程序 pages/table 的「牌桌设置」面板同一组设置项（settings.js 的 DEFAULTS），
 * 只是把开关搬到 sheets 上，省掉一整屏 Canvas 绘制。
 */
const { settings } = require('../../logic/utils/settings');
const sfx = require('../../logic/utils/sfx');

const ITEMS = [
  { key: 'fourColor', label: '四色牌', desc: '黑桃黑 / 红桃红 / 梅花绿 / 方块蓝' },
  { key: 'sound', label: '音效', desc: '发牌、下注、结算音效' },
  { key: 'vibrate', label: '震动', desc: '赢下底池时轻震一下' },
  { key: 'animation', label: '动画', desc: '发牌与牌桌动效（关闭更省电）' },
  { key: 'aiUnlimited', label: '无限练习', desc: 'AI 桌输光自动补筹（关 = 输光即本桌结束）' }
];

function labels(cfg, d) {
  const info = d || sfx.diag();
  return ITEMS.map(it => {
    const off = cfg[it.key] === false;
    // 音效开着但基础库没有 WebAudio 能力：如实写「设备不支持」，不假装开
    if (it.key === 'sound' && !off && !info.api) return it.label + '：设备不支持';
    return it.label + '：' + (off ? '关' : '开');
  });
}

/**
 * 打开设置面板。选一项即切换并重新弹出；取消返回。
 * @param {object} router 场景 router（提供 actionSheet / toast）
 * @param {function} [onSaved] 每次切换后的回调（用于同步场景内缓存）
 */
function openTableSettings(router, onSaved) {
  const open = () => {
    const cfg = settings.get();
    router.actionSheet(labels(cfg)).then(idx => {
      if (idx < 0 || idx >= ITEMS.length) return;
      const item = ITEMS[idx];
      const next = settings.set({ [item.key]: cfg[item.key] === false });
      if (typeof onSaved === 'function') onSaved(next);
      else router.toast(item.label + '：' + (next[item.key] === false ? '关' : '开'));
      // 打开音效时立刻试听并在需要时提示状态：真机上若一直没听到音效，
      // 这条提示能区分「开关没开/设备不支持」与「上下文未启动」。
      if (item.key === 'sound' && next.sound !== false) {
        sfx.unlock();
        sfx.play('win');
        const d = sfx.diag();
        if (d.api) router.toast(d.state === 'running' ? '音效已开启' : '音效已开启（音频未就绪）');
      }
      open();
    });
  };
  open();
}

module.exports = { openTableSettings, openActionList, ITEMS };

/**
 * 通用二级动作菜单（站起观战 / 补码 / 离桌 这类一次性动作，不是开关）。
 * @param {object} router
 * @param {string[]} labels 选项文案
 * @param {function} onPick 回调 (index)
 */
function openActionList(router, labels, onPick) {
  router.actionSheet(labels).then(idx => {
    if (idx < 0) return;
    if (typeof onPick === 'function') onPick(idx);
  });
}
