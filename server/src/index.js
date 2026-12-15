/**
 * 卡密授权管理系统 - Node.js 后端入口
 */
require('dotenv').config();
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const rateLimit = require('express-rate-limit');
// IPv6 下必须用官方归一化函数，否则同一 /64 前缀可绕过按 IP 限流（express-rate-limit v8 会告警）
const { ipKeyGenerator } = rateLimit;
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const observability = require('./utils/observability');

const app = express();
const PORT = process.env.PORT || 3000;
app.use(observability.metricsMiddleware);

// 信任代理以获取真实客户端IP。
// 默认 false（失败关闭）：未显式声明代理拓扑时一律使用 socket 地址，
// 任何人都无法通过 X-Forwarded-For 伪造“新 IP”来绕过按 IP 的限流（登录防爆破）。
// 部署在单层 OpenResty/Nginx 反代之后时，请显式设置 TRUST_PROXY=1。
// 取值：数字=信任的代理层数；'true'/'false'；逗号分隔的 IP/网段（如 'loopback,10.0.0.0/8'）
const trustProxyEnv = process.env.TRUST_PROXY;
if (trustProxyEnv === undefined) {
  app.set('trust proxy', false);
  console.warn('[security] TRUST_PROXY 未设置，默认不信任 X-Forwarded-For；若部署在反向代理之后请设置 TRUST_PROXY=1');
} else if (trustProxyEnv === 'true' || trustProxyEnv === 'false') {
  if (trustProxyEnv === 'true' && process.env.NODE_ENV === 'production') {
    throw new Error('生产环境 TRUST_PROXY 需设为可信反代网段、跳数或 false');
  }
  app.set('trust proxy', trustProxyEnv === 'true');
} else if (!isNaN(Number(trustProxyEnv)) && trustProxyEnv.trim() !== '') {
  app.set('trust proxy', Number(trustProxyEnv));
} else {
  app.set('trust proxy', trustProxyEnv);
}

// 安全响应头
// 注意：关闭 CORP/COOP/COEP 以避免在反向代理（OpenResty）环境下影响
// 同源 JS 模块脚本和 CSS 的加载。Vite 构建产物带有 crossorigin 属性，
// 浏览器会按 CORS 请求加载，CORP: same-origin 在代理场景下可能误判。
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      // Vite 构建产物为外链 module script，无需 unsafe-eval；脚本全部同源外链，
      // 不放行 unsafe-inline（保留会显著削弱 XSS 防线）。样式因 Element Plus
      // 运行时内联 style 仍需 unsafe-inline
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", "data:", "blob:", "https:"],
      connectSrc: ["'self'"],
      fontSrc: ["'self'", "data:"],
      objectSrc: ["'none'"],
      frameAncestors: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
      upgradeInsecureRequests: null
    }
  },
  crossOriginResourcePolicy: false,
  crossOriginOpenerPolicy: false,
  crossOriginEmbedderPolicy: false
}));

/** 自动获取公网 IP（多服务容错）。仅用于补充 CORS 允许源，失败无碍 */
async function detectPublicIp() {
  const services = [
    { host: 'checkip.amazonaws.com', path: '/', family: 4 },
    { host: 'ifconfig.me', path: '/ip', family: 4 },
    { host: 'api.ipify.org', path: '/', family: 4 },
  ];
  for (const svc of services) {
    try {
      const ip = await new Promise((resolve, reject) => {
        const req = http.get({ host: svc.host, path: svc.path, family: svc.family, timeout: 4000 }, (res) => {
          let data = '';
          res.on('data', (chunk) => data += chunk);
          res.on('end', () => {
            const trimmed = data.trim();
            // 校验是否为合法 IPv4
            if (/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(trimmed)) {
              resolve(trimmed);
            } else {
              reject(new Error(`无效IP: ${trimmed}`));
            }
          });
        });
        req.on('timeout', () => { req.destroy(); reject(new Error('超时')); });
        req.on('error', reject);
      });
      return ip;
    } catch { /* 尝试下一个服务 */ }
  }
  return null;
}

/** 构建 CORS 允许的源列表 */
function buildAllowedOrigins(publicIp) {
  const origins = process.env.NODE_ENV === 'production' ? [] : [
    `http://localhost:${PORT}`,
    'http://localhost:5173',
    'http://127.0.0.1:5173',
    'http://127.0.0.1:3000',
  ];
  // 自动检测到的公网 IP
  if (publicIp) {
    origins.push(`http://${publicIp}`);
    origins.push(`http://${publicIp}:${PORT}`);
  }
  // 环境变量额外配置（优先级最高，可覆盖或补充）
  const envOrigins = (process.env.CORS_ORIGINS || '')
    .split(',').map(s => s.trim()).filter(Boolean);
  for (const o of envOrigins) {
    if (!origins.includes(o)) origins.push(o);
  }
  return origins;
}

(async () => {
  const pool = require('./config/db');

  // 卡密加密 Pepper 检查
  const { ensurePepper } = require('./utils/cardCrypto');
  ensurePepper();

  // 离线授权签名密钥初始化（Ed25519）
  const offlineAuthService = require('./services/offlineAuthService');
  offlineAuthService.initSigningKey();

  // 数据库迁移
  const { runMigrations } = require('./utils/migrationRunner');
  await runMigrations({ mode: process.env.DB_MIGRATION_MODE });

  // 首次启动引导：从环境变量创建初始超管（admins 为空时）
  const { bootstrapFromEnv } = require('./utils/bootstrap');
  await bootstrapFromEnv();

  // 生产只允许明确配置的来源。开发环境可在启动后补充探测到的公网 IP。
  const allowedOrigins = buildAllowedOrigins(null);
  console.log(`CORS 允许的源: ${allowedOrigins.join(', ')}`);
  if (process.env.NODE_ENV !== 'production' && process.env.DETECT_PUBLIC_IP === 'true') detectPublicIp()
    .then((publicIp) => {
      if (!publicIp) return console.log('未能自动检测公网IP，使用环境变量配置');
      console.log(`检测到公网IP: ${publicIp}`);
      for (const o of [`http://${publicIp}`, `http://${publicIp}:${PORT}`]) {
        if (!allowedOrigins.includes(o)) allowedOrigins.push(o);
      }
      console.log(`CORS 允许的源: ${allowedOrigins.join(', ')}`);
    })
    .catch(() => { /* 探测失败无碍启动 */ });

  // CORS - 精确匹配
  app.use(cors({
    origin: (origin, cb) => {
      if (!origin) {
        cb(null, true);
      } else if (allowedOrigins.includes(origin)) {
        cb(null, true);
      } else {
        // 未知来源不设置 CORS 响应头，浏览器自行拦截跨域读取，避免阻断静态资源
        cb(null, false);
      }
    },
    credentials: true
  }));

  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: true, limit: '1mb' }));
  // 自定义 morgan token 过滤敏感查询参数
  morgan.token('safe-url', observability.safeRequestPath);
  app.use(morgan('[:date[iso]] :method :safe-url :status :response-time ms'));

  // 为后续业务请求分配 request_id
  app.use(observability.requestIdMiddleware);

  // 限流统一走 MySQL 共享存储（rate_limits 表）：多实例部署共享计数，
  // 存储无法计数时返回可重试的 503
  const MySQLStore = require('./utils/rateLimitStore');

  // 全局限流（仅 API 路径：静态资源不占配额）
  app.use('/api', rateLimit({
    windowMs: 60 * 1000,
    max: 200,
    store: new MySQLStore('api'),
    message: { success: false, message: '请求过于频繁，请稍后再试' }
  }));

  // 登录接口严格限流
  app.use('/api/public/login', rateLimit({
    windowMs: 60 * 1000,
    max: 5,
    store: new MySQLStore('pub-login'),
    message: { success: false, message: '登录尝试过于频繁，请1分钟后再试' },
    keyGenerator: (req) => ipKeyGenerator(req.ip)
  }));

  app.use(['/api/public/mfa', '/api/admin/step-up'], rateLimit({
    windowMs: 60 * 1000, max: 8, store: new MySQLStore('factor'),
    message: { success:false, message:'验证过于频繁，请稍后再试' }
  }));

  app.post(['/api/public/store/orders','/api/public/store/support'], rateLimit({
    windowMs:60000,max:8,store:new MySQLStore('store-write'),
    message:{success:false,message:'操作过于频繁，请稍后重试'}
  }));
  app.post(['/api/public/store/lookup','/api/public/store/cancel'], rateLimit({
    windowMs:60000,max:30,store:new MySQLStore('store-read'),
    message:{success:false,message:'查询过于频繁，请稍后重试'}
  }));

  // 验证码接口限流
  app.use('/api/public/captcha', rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    store: new MySQLStore('captcha'),
    message: { success: false, message: '请求过于频繁，请稍后再试' },
    keyGenerator: (req) => ipKeyGenerator(req.ip)
  }));

  // 客户端 API 限流
  app.use('/api/public', rateLimit({
    windowMs: 60 * 1000,
    max: 60,
    store: new MySQLStore('pub'),
    message: { success: false, message: '请求过于频繁，请稍后再试' },
    keyGenerator: (req) => ipKeyGenerator(req.ip)
  }));

  // OpenAPI 3.0 规范（客户端卡密 API 的集成契约，供 SDK 与文档工具消费）
  app.get('/openapi.json', (req, res) => {
    res.sendFile(path.join(__dirname, '../../docs/openapi.json'));
  });

  // 健康检查（必须注册在 SPA fallback 的 app.get('*') 之前，否则会被其拦截导致请求挂起）。
  // 附带数据库连通性探测：Docker healthcheck 依赖本接口，DB 挂掉时返回 503 而非假健康
  app.get('/live', (_req, res) => res.json({ status: 'ok' }));
  app.get('/health', async (req, res) => {
    const pad = n => String(n).padStart(2, '0');
    const now = new Date();
    const localTime = `${now.getFullYear()}-${pad(now.getMonth()+1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    let timer;
    try {
      await Promise.race([
        require('./utils/storageKey').checkKey(pool),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('业务探测超时')), 3000); })
      ]);
      res.json({ status: 'ok', db: 'ok', time: localTime, revision: process.env.APP_REVISION || 'unknown' });
    } catch (err) {
      console.error('健康检查失败:', err.message);
      res.status(503).json({ status: 'degraded', db: 'unavailable', time: localTime });
    } finally {
      clearTimeout(timer);
    }
  });

  // Prometheus metrics 端点（HTTP QPS / P95 延迟 / 登录失败 / 卡密激活 / webhook 状态）
  // 鉴权：配置 METRICS_TOKEN 时要求 Bearer；未配置时仅允许回环地址访问（反代场景请配置 token）。
  app.get('/metrics', (req, res) => {
    const expected = process.env.METRICS_TOKEN;
    if (expected) {
      const got = String(req.get('authorization') || '').replace(/^Bearer\s+/i, '') || String(req.get('x-metrics-token') || '');
      const a = Buffer.from(got, 'utf8');
      const b = Buffer.from(String(expected), 'utf8');
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        return res.status(401).type('text/plain').send('unauthorized');
      }
    } else {
      const remote = req.socket.remoteAddress || '';
      const loopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
      const forwarded = ['forwarded','x-forwarded-for','x-forwarded-host','x-forwarded-proto','x-real-ip']
        .some(name => req.get(name) !== undefined);
      if (!loopback || forwarded) return res.status(404).type('text/plain').send('Not Found');
    }
    res.type('text/plain').send(observability.prometheusMetrics());
  });

  require('./middleware/clientRateLimits')(app);

  // 超管初始化接口：仅接受带外 SETUP_TOKEN（服务端环境变量），
  // 不再提供任何“查询/下发 setup token”的 GET 接口——token 绝不进 HTTP 响应。
  // 未配置 SETUP_TOKEN 时该接口整体关闭。
  app.post('/api/setup', require('./middleware/adminSecurity').guard, rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    store: new MySQLStore('setup'),
    keyGenerator: (req) => ipKeyGenerator(req.ip),
    handler: (req, res) => res.status(429).json({ success: false, message: '请求过于频繁' })
  }), async (req, res) => {
    try {
      const { createFirstAdmin } = require('./utils/bootstrap');
      const { setup_token, username, email, password } = req.body || {};
      await createFirstAdmin(setup_token, username, email, password);
      res.json({ success: true, message: '超级管理员创建成功，请使用新账号登录' });
    } catch (err) {
      console.error('引导创建管理员:', err.message);
      const known = ['初始化接口未开启', '参数不完整', '引导 token 无效', '密码长度至少 8 位', '邮箱格式不正确', '系统已存在管理员，引导页不可用'];
      res.json({ success: false, message: known.includes(err.message) ? err.message : '创建失败' });
    }
  });

  // 路由
  app.use('/', require('./routes/root'));
  app.use('/api/public', require('./routes/public'));
  app.use('/api/admin', require('./routes/admin'));

  // 移除 Vite 构建产物的 crossorigin 属性，避免同源部署下的 CORS 问题
  // 静态 HTML 文件已预先处理（dist/index.html），此处拦截 SPA fallback 的 send 调用
  app.use((req, res, next) => {
    const origSend = res.send.bind(res);
    res.send = function (body) {
      if (typeof body === 'string' && String(res.get('Content-Type') || '').includes('text/html')) {
        body = body.replace(/ crossorigin(?:="[^"]*")?/g, '');
      }
      return origSend(body);
    };
    next();
  });

  // 静态文件 - 前端构建产物
  app.use(express.static(path.join(__dirname, '../../client/dist')));

  // SPA fallback
  app.get('*', (req, res) => {
    // 未知 API 路径必须显式响应 404，旧写法 return 会导致请求永久挂起
    if (req.path.startsWith('/api/')) {
      return res.status(404).json({ success: false, message: '接口不存在', errcode: '-1001' });
    }
    res.sendFile(path.join(__dirname, '../../client/dist/index.html'));
  });

  // 全局错误处理（body-parser 的 400 等带 status 的错误透传状态码）
  app.use((err, req, res, _next) => {
    const status = err.status || err.statusCode || 500;
    if (status === 503) res.set('Retry-After', '5');
    if (status >= 500 && err.code !== 'RATE_STORE_UNAVAILABLE') console.error('请求处理失败', err.code || 'internal_error');
    res.status(status).json({
      success: false,
      message: status >= 500 ? '服务器内部错误' : '请求格式错误',
      errcode: '-1009'
    });
  });

  // 启动
  const server = app.listen(PORT, process.env.BIND_HOST || '0.0.0.0', () => {
    console.log(`卡密授权系统后端已启动，端口: ${PORT}`);
    console.log(`客户端API: http://localhost:${PORT}/`);
    console.log(`前台API:   http://localhost:${PORT}/api/public/`);
    console.log(`后台API:   http://localhost:${PORT}/api/admin/`);
  });

  // ===== 后台定时任务 =====
  const webhookService = require('./services/webhookService');
  const captchaService = require('./services/captchaService');
  const expiryReminderService = require('./services/expiryReminderService');
  const adminSessionService = require('./services/adminSessionService');
  const cacheStore = require('./utils/cacheStore');
  const backupService = require('./services/backupService');

  // Redis 缓存层初始化（失败不阻断启动，自动回退 MySQL）
  await cacheStore.initRedis();

  // 每分钟：清理过期限流计数 / 过期验证码 / 过期 webhook 投递记录 / 过期管理员会话 / 过期缓存
  const maintenanceTimer = setInterval(() => {
    MySQLStore.cleanup().catch(err => console.error('限流计数清理失败:', err.message));
    captchaService.cleanup().catch(err => console.error('验证码清理失败:', err.message));
    webhookService.cleanupDeliveries().catch(err => console.error('投递记录清理失败:', err.message));
    adminSessionService.cleanupSessions().catch(err => console.error('会话清理失败:', err.message));
    cacheStore.cleanup().catch(err => console.error('缓存清理失败:', err.message));
  }, 60 * 1000);
  maintenanceTimer.unref();

  // webhook 投递失败重试扫描（SKIP LOCKED 认领，多实例安全）
  webhookService.startRetryWorker();
  // 管理员账号到期邮件提醒（未配置 SMTP 时任务自动空转）
  expiryReminderService.startReminderJob();
  // 自动数据库备份（未配置 BACKUP_ENABLED 时自动空转）
  backupService.startBackupJob();

  // 优雅停机：先停止接新连接，等待存量请求收尾，再关闭数据库连接池
  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`收到 ${signal}，正在优雅停机...`);
    const forceTimer = setTimeout(() => process.exit(1), 10000);
    server.close(async () => {
      clearTimeout(forceTimer);
      try { await cacheStore.closeRedis(); } catch { /* Redis 已关闭 */ }
      await require('./services/securityJournal').drain();
      try { await pool.end(); } catch { /* 连接池已关闭 */ }
      process.exit(signal === 'uncaughtException' ? 1 : 0);
    });
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', (reason) => {
    console.error('未处理的 Promise 拒绝:', reason?.code || 'unhandled_rejection');
  });
  process.on('uncaughtException', (err) => {
    console.error('未捕获异常:', err?.code || 'uncaught_exception');
    shutdown('uncaughtException');
  });
})().catch(err => {
  console.error('服务启动失败:', err.sql || err.sqlMessage ? err.code : err.message);
  process.exit(1);
});
