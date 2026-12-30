/**
 * 云端客户端 —— 微信云开发（wx.cloud）适配层
 *
 * 背景（2026-12-30）：原实现走 WorkBuddy 云服务 SDK（wbapp 应用 + publishableKey），
 * 其微信登录要求「小程序管理员把 AppID 授权给 WorkBuddy 第三方平台」；微信规则明确
 * **小游戏账号不支持授权给第三方平台**，小游戏 AppID 永远选不到 → 登录必报
 * 「小程序未授权给 WorkBuddy」。故整体切到微信云开发。
 *
 * 本环境复用 horsewalk 小游戏（wx7c768ed9ccedf458）已开通的云开发环境，走「环境共享」
 * 跨账号访问：resourceAppid = 资源方 AppID，resourceEnv = 资源方环境 ID，
 * init() 时微信会调用资源方环境下的 cloudbase_auth 云函数鉴权（只放行 wxab8e179de884e6b6）。
 *
 * 保持对外形状与原 SDK 完全一致（auth.js / room-sync.js 零改动）：
 *   cloud.auth.signInWithWechat / getSession / getAccessToken / signOut
 *   cloud.database.from(table).select().eq().order().limit().maybeSingle() / .single()
 *                              .insert() / .update() / .delete()
 *   cloud.database.rpc(name, params)
 * 每个调用都转成 wx.cloud.callFunction({ name: 'pokerApi' })，由云函数做 owner 隔离与
 * 房卡/房间/复盘等 10 个 rpc 的服务端逻辑（见 cloudfunctions/pokerApi/index.js）。
 */

/** 资源方（环境共享）配置：horsewalk-game 的云开发环境 condemned-mite-d6g6tjeyc0bd428b2 */
const CLOUD_CONFIG = {
  resourceAppid: 'wx7c768ed9ccedf458',
  resourceEnv: 'condemned-mite-d6g6tjeyc0bd428b2',
  functionName: 'pokerApi'
};

let cloudInstance = null;
let initPromise = null;
let cachedUid = '';

function getCloud() {
  if (initPromise) return initPromise;
  initPromise = (async () => {
    if (typeof wx === 'undefined' || !wx.cloud) {
      throw new Error('当前运行环境不支持微信云开发');
    }
    if (typeof wx.cloud.Cloud === 'function') {
      // 跨账号环境共享：必须用 wx.cloud.Cloud 并 await init()
      const c = new wx.cloud.Cloud({
        resourceAppid: CLOUD_CONFIG.resourceAppid,
        resourceEnv: CLOUD_CONFIG.resourceEnv
      });
      await c.init();
      cloudInstance = c;
    } else {
      // 兜底：若后续改为本账号自有环境，可直接 wx.cloud.init({ env })
      wx.cloud.init({ env: CLOUD_CONFIG.resourceEnv, traceUser: false });
      cloudInstance = wx.cloud;
    }
    return cloudInstance;
  })();
  return initPromise;
}

async function callApi(data) {
  try {
    const c = await getCloud();
    const res = await c.callFunction({ name: CLOUD_CONFIG.functionName, data });
    const result = res && res.result;
    if (!result || typeof result !== 'object') {
      return { data: null, error: { message: '云端返回为空' } };
    }
    if (result.error) {
      return { data: null, error: { message: result.error.message || '云函数调用失败' } };
    }
    return { data: result.data, error: null };
  } catch (e) {
    const msg = (e && (e.errMsg || e.message)) || '云函数调用失败';
    console.error('[cloud] callApi 失败', JSON.stringify({ action: data && data.action, message: msg }));
    return { data: null, error: { message: msg } };
  }
}

/* ---------------- database 查询构造器（形状对齐原 SDK） ---------------- */

class Query {
  constructor(table) {
    this._table = table;
    this._op = 'select';
    this._payload = null;
    this._filters = [];
    this._orders = [];
    this._limit = 0;
    this._via = null;
  }
  select() { return this; }
  insert(obj) { this._op = 'insert'; this._payload = obj || {}; return this; }
  update(obj) { this._op = 'update'; this._payload = obj || {}; return this; }
  delete() { this._op = 'delete'; return this; }
  eq(k, v) { this._filters.push({ op: 'eq', k, v }); return this; }
  neq(k, v) { this._filters.push({ op: 'neq', k, v }); return this; }
  lt(k, v) { this._filters.push({ op: 'lt', k, v }); return this; }
  order(k, opt) { this._orders.push({ k, asc: !opt || opt.ascending !== false }); return this; }
  limit(n) { this._limit = Number(n) || 0; return this; }
  maybeSingle() { this._via = 'maybeSingle'; return this; }
  single() { this._via = 'single'; return this; }
  then(resolve) {
    const req = {
      action: 'db', op: this._op, table: this._table, payload: this._payload,
      filters: this._filters, orders: this._orders, limit: this._limit, via: this._via
    };
    return callApi(req).then(
      r => resolve(r),
      e => resolve({ data: null, error: { message: String((e && e.message) || e) } })
    );
  }
}

const database = {
  from(table) { return new Query(table); },
  rpc(name, params) {
    return callApi({ action: 'rpc', name, params: params || {} });
  }
};

/* ---------------- auth ---------------- */

const auth = {
  /** 静默登录：云函数直接取调用方 openid（FROM_OPENID），不再需要 code2session */
  async signInWithWechat(code, appid) {
    const r = await callApi({ action: 'login', code: code || '', appid: appid || '' });
    if (r.error) return { data: null, error: r.error };
    cachedUid = (r.data && r.data.user && r.data.user.id) || '';
    return { data: r.data, error: null };
  },
  async getSession() {
    if (cachedUid) return { user: { id: cachedUid } };
    const r = await callApi({ action: 'whoami' });
    if (r.error || !r.data || !r.data.uid) return null;
    cachedUid = r.data.uid;
    return { user: { id: cachedUid } };
  },
  async getAccessToken() { return null; },
  async signOut() {
    cachedUid = '';
    return { error: null };
  }
};

const cloud = { database, auth };

module.exports = { cloud, CLOUD_CONFIG };
