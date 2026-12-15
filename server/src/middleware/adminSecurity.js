const proxyaddr = require('proxy-addr');
const { randomUUID } = require('node:crypto');
const journal = require('../services/securityJournal');
const mfa = require('../services/mfaService');
const { success, error } = require('../utils/response');

const networks = (process.env.ADMIN_NETWORKS || '').split(',').map(s => s.trim()).filter(Boolean);
const inNetwork = networks.length ? proxyaddr.compile(networks) : () => true;
const production = process.env.NODE_ENV === 'production';
const cookie = { httpOnly:true, sameSite:'strict', secure:production, path:'/api' };
if (production && process.env.AUDIT_KEY && process.env.AUDIT_KEY.trim().length < 32) {
  throw new Error('AUDIT_KEY 需至少 32 字符');
}
const configuredOrigin = process.env.ADMIN_WEB_ORIGIN && new URL(process.env.ADMIN_WEB_ORIGIN).origin;
const cookieMode = req => req.get('X-Session-Mode') === 'cookie';

function sameOrigin(req) {
  const origin = req.get('Origin');
  if (req.get('Sec-Fetch-Site') === 'cross-site') return false;
  if (!origin) return true;
  return origin === (configuredOrigin || (production ? 'https' : req.protocol) + '://' + req.get('Host'));
}

function guard(req,res,next) {
  res.set('Cache-Control','no-store');
  if (!inNetwork(req.ip) || (cookieMode(req) && !sameOrigin(req))) {
    return res.status(403).json(error('当前访问来源不允许使用后台'));
  }
  next();
}

function tokenFrom(req) {
  if (!inNetwork(req.ip)) return null;
  const auth = req.get('Authorization');
  if (auth?.startsWith('Bearer ')) return auth.slice(7);
  // The custom header is required for cookie reads and writes, including /init.
  if (!cookieMode(req) || !sameOrigin(req)) return null;
  return /(?:^|;\s*)auth_admin=([0-9a-f]{64})(?:;|$)/.exec(req.get('Cookie') || '')?.[1] || null;
}

function clear(res) {
  res.clearCookie('auth_admin', cookie);
}

async function sendLogin(req,res,result) {
  if (result.mfa_required) return res.json(success(result));
  journal.login(result,req.ip).catch(() => journal.alert('login_notification_failed',result.admin.id,req.ip));
  if (!cookieMode(req)) return res.json(success(result));
  const {token,...payload} = result;
  res.cookie('auth_admin',token,{ ...cookie, maxAge:7*86400000 });
  return res.json(success(payload));
}

async function elevate(req,res) {
  const actor = req.currentUser.id;
  try {
    const ok = await mfa.elevate(req.currentUser,req.body?.password);
    if (!ok) journal.alert('step_up_failed', actor, req.ip);
    await journal.append({ actor, ip:req.ip, action:'step-up', phase:ok?'success':'denied' });
    return res.json(ok ? success(null) : error('密码验证失败'));
  } catch {
    journal.alert('step_up_error', actor, req.ip);
    return res.status(503).json(error('暂时无法复核身份'));
  }
}

function actionName(req) {
  const parts = req.path.toLowerCase().split('/').filter(Boolean);
  const target = parts.filter(p => /^\d{1,16}$/.test(p)).join('/');
  const operation = parts.map(p => /^[a-z-]{1,36}$/.test(p) ? p : ':id').join('/');
  return { action:req.method + ' ' + operation, target:target || undefined };
}

async function protect(req,res,next) {
  const path = req.path.toLowerCase().replace(/\/+$/, '');
  const write = !['GET','HEAD','OPTIONS'].includes(req.method);
  const disclose = /^\/orders\/[^/]+\/delivery$/.test(path) || req.query.reveal === '1';
  if ((!write && !disclose) || path === '/logout') return next();
  const event = { actor:req.currentUser.id, ip:req.ip, ...actionName(req), eventId:randomUUID() };
  const needs = req.currentUser.needs_step_up && path !== '/password';
  try {
    await journal.append({ ...event, phase:needs?'step_up_required':'intent' });
  } catch {
    journal.alert('audit_unavailable',event.actor,event.ip);
    return res.status(503).json(error('暂时无法记录审计，请稍后再试'));
  }
  if (needs) return res.status(428).json({success:false,errcode:'STEP_UP',message:'请再次输入登录密码确认敏感操作'});
  let succeeded = false;
  const json = res.json;
  res.json = function(payload) {
    succeeded = payload?.success === true;
    return json.call(this,payload);
  };
  res.once('close', () => {
    const phase = !res.writableFinished ? 'interrupted' : succeeded && res.statusCode < 400 ? 'success' : 'failed';
    journal.recordResult({ ...event, phase, status:res.statusCode });
  });
  next();
}
module.exports = {guard,tokenFrom,clear,sendLogin,elevate,protect};
