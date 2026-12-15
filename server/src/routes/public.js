/**
 * 前台公开 API 路由
 * 对应 Java 的 PublicController
 */
const express = require('express');
const router = express.Router();
router.use('/store', require('./commerce').storefront);
const authService = require('../services/authService');
const initService = require('../services/initService');
const captchaService = require('../services/captchaService');
const appService = require('../services/appService');
const categoryService = require('../services/categoryService');
const apiManageService = require('../services/apiManageService');
const errorCodeService = require('../services/errorCodeService');
const logService = require('../services/logService');
const { success, error } = require('../utils/response');
const { recordLogin } = require('../utils/observability');

const security = require('../middleware/adminSecurity');
const mfa = require('../services/mfaService');
const journal = require('../services/securityJournal');
router.use(['/login','/mfa'], security.guard);

/** 获取初始化数据 */
router.get('/init', async (req, res) => {
  try {
    res.set('Cache-Control','no-store');
    const token = security.tokenFrom(req);
    const data = await initService.getInitData(token);
    res.json(success(data));
  } catch (err) {
    console.error('初始化:', err.message);
    res.json(error('获取初始化数据失败'));
  }
});

/** 获取验证码（MySQL 共享存储，多实例部署可用） */
router.get('/captcha', async (req, res) => {
  try {
    const captcha = await captchaService.generate();
    res.json(success(captcha));
  } catch (err) {
    console.error('生成验证码:', err.message);
    res.json(error('获取验证码失败'));
  }
});

/** 管理员登录 */
router.post('/login', async (req, res) => {
  let authenticated = false;
  let challenged = false;
  try {
    const { username, password, captcha_key, captcha_code } = req.body;
    if (typeof username !== 'string' || !username || username.length>100 || typeof password!=='string' || !password || password.length>256) return res.json(error('请输入用户名和密码'));

    // 验证码校验（一次性，校验后即销毁）
    if (!await captchaService.verify(captcha_key, captcha_code)) {
      await logService.log({
        username: username || '未知',
        action: 'login', module: 'auth', target_type: 'admin',
        description: '验证码错误', ip_address: req.ip,
        response_status: 'fail', error_message: '验证码错误'
      });
      return res.json(error('验证码错误'));
    }

    const result = await authService.login(username, password, req.ip, req.get('user-agent')?.slice(0,500) || '', req.body.enroll === true);
    if (result.mfa_required) {
      challenged = true;
      return await security.sendLogin(req,res,result);
    }
    authenticated = true;

    // 记录登录日志
    await logService.log({
      user_id: result.admin.id, username: result.admin.username,
      action: 'login', module: 'auth', target_type: 'admin',
      description: '管理员登录', ip_address: req.ip, user_agent: req.headers['user-agent'],
      response_status: 'success'
    });

    await security.sendLogin(req,res,result);
  } catch (err) {
    // 记录登录失败
    await logService.log({
      action: 'login', module: 'auth', target_type: 'admin',
      description: '登录失败', ip_address: req.ip,
      response_status: 'fail', error_message: '登录失败'
    });
    // authService 抛出的错误是用户可读的（用户名或密码错误 / 权限不足）
    const userMessages = ['用户名或密码错误', '权限不足'];
    const message = userMessages.includes(err.message) ? err.message : '登录失败';
    if (!userMessages.includes(err.message)) {
      console.error('登录异常:', err.code || 'login_failed');
    }
    res.json(error(message));
  } finally {
    if (!challenged) recordLogin(authenticated);
  }
});

router.post('/mfa', async (req,res) => {
  let authenticated = false;
  let nextChallenge = false;
  try {
    const ua = req.get('user-agent')?.slice(0,500) || '';
    const result = await mfa.complete(req.body.challenge,req.body.code,req.ip,ua);
    if (!result) {
      journal.alert('factor_failed',null,req.ip);
      await journal.append({ip:req.ip, action:'mfa', phase:'denied'});
      return res.json(error('验证码无效或已过期，请重试或重新登录'));
    }
    if (result.mfa_required) {
      nextChallenge = true;
      journal.alert('factor_recovery',null,req.ip);
    } else {
      authenticated = true;
      await logService.log({ user_id:result.admin.id, username:result.admin.username,
        action:'login',module:'auth',target_type:'admin',description:'多因素登录',
        ip_address:req.ip,user_agent:ua,response_status:'success' });
    }
    await security.sendLogin(req,res,result);
  } catch (err) {
    console.error('多因素登录异常',err.code || 'mfa_failed');
    res.status(503).json(error('登录暂不可用，请重新登录'));
  } finally {
    if (!nextChallenge) recordLogin(authenticated);
  }
});

/** API 文档（所有用户可见，编辑仅超管在后台操作） */
router.get('/apis', async (req, res) => {
  try {
    const rows = await apiManageService.getPublicList();
    res.json(success(rows));
  } catch (err) {
    console.error('公开API文档:', err.message);
    res.json(error('获取API文档失败'));
  }
});

/** 错误码对照表（所有用户可见，编辑仅超管在后台操作） */
router.get('/error-codes', async (req, res) => {
  try {
    const rows = await errorCodeService.getPublicList();
    res.json(success(rows));
  } catch (err) {
    console.error('公开错误码表:', err.message);
    res.json(error('获取错误码表失败'));
  }
});

/** 应用列表（前台）：仅启用应用 + 字段白名单，不回 SELECT * */
router.get('/apps', async (req, res) => {
  try {
    const rows = await appService.getPublicList(100);
    res.json(success(rows));
  } catch (err) {
    console.error('前台应用列表:', err.message);
    res.json(error('获取应用列表失败'));
  }
});

/** 产品分类列表（前台产品中心过滤用，仅启用分类） */
router.get('/categories', async (req, res) => {
  try {
    const rows = await categoryService.getPublicList();
    res.json(success(rows));
  } catch (err) {
    console.error('公开分类列表:', err.message);
    res.json(error('获取分类列表失败'));
  }
});

/** 应用详情（前台）：仅启用应用可见，附带 intro/deploy 文档 */
router.get('/apps/:id', async (req, res) => {
  try {
    const app = await appService.getPublicDetail(req.params.id);
    if (!app) return res.json(error('应用不存在或已下架'));
    res.json(success(app));
  } catch (err) {
    console.error('前台应用详情:', err.message);
    res.json(error('获取应用详情失败'));
  }
});

module.exports = router;
