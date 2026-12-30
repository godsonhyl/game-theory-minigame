/**
 * 云函数 cloudbase_auth —— 环境共享鉴权（资源方 condemned-mite 环境必须存在此函数）
 *
 * 调用方（小游戏 wxab8e179de884e6b6）执行 wx.cloud.Cloud({resourceAppid, resourceEnv}).init() 时，
 * 微信会先调用本函数校验来源方 AppID 与用户身份。errCode=0 放行；非 0 拒绝。
 */
const cloud = require('wx-server-sdk');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

const ALLOWED_APPIDS = ['wxab8e179de884e6b6'];

exports.main = async () => {
  const wxContext = cloud.getWXContext() || {};
  const fromAppid = wxContext.FROM_APPID || '';
  const fromOpenid = wxContext.FROM_OPENID || '';
  if (ALLOWED_APPIDS.indexOf(fromAppid) < 0) {
    return {
      errCode: 403,
      errMsg: 'appid not allowed for env sharing: ' + (fromAppid || 'unknown'),
      auth: JSON.stringify({})
    };
  }
  return {
    errCode: 0,
    errMsg: '',
    auth: JSON.stringify({ appid: fromAppid, openid: fromOpenid })
  };
};
