/**
 * 可观测性中间件
 *
 * 1. request_id：每个请求分配唯一 ID，贯穿日志/响应头
 * 2. 结构化日志：Pino 风格 JSON 日志（request_id, user_id, app_id, latency, error_code）
 * 3. Prometheus metrics：HTTP QPS, P95 latency, login_failure_total, license_activation_total
 */

const crypto = require('crypto');

/** 生成短 request_id（12 字符 hex） */
function generateRequestId() {
  return crypto.randomBytes(6).toString('hex');
}

/**
 * request_id 中间件：分配唯一 ID 并挂到 req 对象
 */
function requestIdMiddleware(req, res, next) {
  const supplied = req.headers['x-request-id'];
  req.requestId = typeof supplied === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(supplied) ? supplied : generateRequestId();
  res.setHeader('X-Request-Id', req.requestId);
  next();
}

/**
 * 访问日志使用路由模板，避免输出用户提交的路径参数和任意查询内容。
 */
function safeRequestPath(req) {
  // morgan 在响应结束时执行。只记录路由模板与数字分页参数，未知字段也不会进入访问日志。
  const route = metricRoute(req, req.res?.statusCode || 200);
  const raw = req.originalUrl || req.url || '';
  const start = raw.indexOf('?');
  if (start < 0) return route;
  const query = new URLSearchParams(raw.slice(start + 1));
  const page = new URLSearchParams();
  for (const key of ['page', 'pageSize', 'per_page']) {
    const value = query.get(key);
    if (value && /^[0-9]{1,6}$/.test(value)) page.set(key, value);
  }
  return page.size ? route + '?' + page : route;
}

function requestLogger(req, res, next) {
  const start = Date.now();
  const { method } = req;
  const path = safeRequestPath(req);

  res.on('finish', () => {
    const latency = Date.now() - start;
    const log = {
      ts: new Date().toISOString(),
      level: res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info',
      request_id: req.requestId,
      method,
      path,
      status: res.statusCode,
      latency_ms: latency,
      ip: (req.ip || '').replace(/^::ffff:/, ''),
      user_id: req.currentUser?.id || null,
      user_agent: req.headers['user-agent'] || null
    };
    // JSON 结构化输出到 stdout（可被 Loki/Promtail 采集）
    console.log(JSON.stringify(log));
  });

  next();
}

/**
 * Prometheus 指标收集器（进程内计数，通过 /metrics 端点暴露）
 */
const metrics = {
  httpRequestsTotal: new Map(),       // route → count
  httpLatencyBuckets: new Map(),      // route → [latency_ms...]
  clientResults: new Map(),
  throttled: 0,
  serverFailures: 0,
  storeFailures: 0,
  poolEnqueued: 0,
  loginFailures: 0,
  loginSuccesses: 0,
  cardActivations: 0,
  webhookPending: 0,
  webhookDelivered: 0,
  webhookFailed: 0,
  startTime: Date.now()
};

/** 记录 HTTP 请求 */
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const ROUTER_MOUNTS = new Set(['/api/admin', '/api/public']);

function metricRoute(req, status) {
  const route = req.route?.path;
  if (typeof route === 'string' && route !== '*') {
    const mount = (req.baseUrl || '').toLowerCase();
    return (ROUTER_MOUNTS.has(mount) ? mount : '') + route;
  }
  if (status === 404) return 'unmatched';
  if (status < 400) return 'static_or_fallback';
  return 'middleware';
}

function recordHttpRequest(method, route, latencyMs) {
  // Only registered templates and fixed fallbacks reach this map.
  const key = `${METHODS.has(method) ? method : 'OTHER'} ${route}`;
  metrics.httpRequestsTotal.set(key, (metrics.httpRequestsTotal.get(key) || 0) + 1);
  if (!metrics.httpLatencyBuckets.has(key)) metrics.httpLatencyBuckets.set(key, []);
  const buckets = metrics.httpLatencyBuckets.get(key);
  buckets.push(latencyMs);
  // 只保留最近 1000 条用于 P95 计算
  if (buckets.length > 1000) buckets.shift();
}

/** 记录登录结果 */
function recordLogin(success) {
  if (success) metrics.loginSuccesses++;
  else metrics.loginFailures++;
}

/** 记录卡密激活 */
function recordCardActivation() {
  metrics.cardActivations++;
}

/** 记录 webhook 状态 */
function recordWebhookStatus(status) {
  if (status === 'pending') metrics.webhookPending++;
  else if (status === 'success') metrics.webhookDelivered++;
  else if (status === 'failed') metrics.webhookFailed++;
}

function recordStorageFailure() { metrics.storeFailures++; }
function recordPoolEnqueue() { metrics.poolEnqueued++; }

function percentile(latencies, percentile) {
  if (latencies.length === 0) return 0;
  const sorted = [...latencies].sort((a, b) => a - b);
  const idx = Math.ceil(sorted.length * percentile) - 1;
  return sorted[Math.max(idx, 0)];
}

/**
 * 生成 Prometheus 格式的 metrics 文本
 */
function prometheusMetrics() {
  const lines = [];
  const uptime = (Date.now() - metrics.startTime) / 1000;

  lines.push(`# HELP process_uptime_seconds Process uptime`);
  lines.push(`# TYPE process_uptime_seconds gauge`);
  lines.push(`process_uptime_seconds ${uptime}`);

  lines.push(`# HELP http_requests_total Total HTTP requests`);
  lines.push(`# TYPE http_requests_total counter`);
  for (const [key, count] of metrics.httpRequestsTotal) {
    lines.push(`http_requests_total{route=${JSON.stringify(key)}} ${count}`);
  }

  lines.push(`# HELP http_request_duration_p95_ms P95 latency in milliseconds`);
  lines.push(`# TYPE http_request_duration_p95_ms gauge`);
  for (const [key, buckets] of metrics.httpLatencyBuckets) {
    lines.push(`http_request_duration_p95_ms{route=${JSON.stringify(key)}} ${percentile(buckets, 0.95)}`);
  }

  lines.push('# TYPE http_request_duration_p99_ms gauge');
  for (const [key, buckets] of metrics.httpLatencyBuckets) {
    lines.push('http_request_duration_p99_ms{route=' + JSON.stringify(key) + '} ' + percentile(buckets, 0.99));
  }
  for (const [key,value] of Object.entries({
    http_throttled_total:metrics.throttled, http_server_errors_total:metrics.serverFailures,
    rate_store_errors_total:metrics.storeFailures, db_pool_enqueued_total:metrics.poolEnqueued
  })) {
    lines.push('# TYPE ' + key + ' counter', key + ' ' + value);
  }
  lines.push('# TYPE client_requests_total counter');
  for (const [labels, count] of metrics.clientResults) lines.push('client_requests_total{' + labels + '} ' + count);

  lines.push(`# HELP login_failures_total Rejected administrator and card login handler calls`);
  lines.push(`# TYPE login_failures_total counter`);
  lines.push(`login_failures_total ${metrics.loginFailures}`);

  lines.push(`# HELP login_successes_total Successful administrator and card login handler calls`);
  lines.push(`# TYPE login_successes_total counter`);
  lines.push(`login_successes_total ${metrics.loginSuccesses}`);

  lines.push(`# HELP card_activations_total Total card activations`);
  lines.push(`# TYPE card_activations_total counter`);
  lines.push(`card_activations_total ${metrics.cardActivations}`);

  lines.push(`# HELP webhook_pending_total New webhook delivery records enqueued by this process`);
  lines.push(`# TYPE webhook_pending_total counter`);
  lines.push(`webhook_pending_total ${metrics.webhookPending}`);

  lines.push(`# HELP webhook_delivered_total Webhook deliveries this process marked successful`);
  lines.push(`# TYPE webhook_delivered_total counter`);
  lines.push(`webhook_delivered_total ${metrics.webhookDelivered}`);

  lines.push(`# HELP webhook_failed_total Webhook deliveries this process marked failed after exhausting retries`);
  lines.push(`# TYPE webhook_failed_total counter`);
  lines.push(`webhook_failed_total ${metrics.webhookFailed}`);

  return lines.join('\n') + '\n';
}

/**
 * metrics 收集中间件：记录每个请求的 QPS 和延迟
 */
function metricsMiddleware(req, res, next) {
  const start = Date.now();
  res.on('finish', () => {
    const latency = Date.now() - start;
    const path = req.path.toLowerCase().replace(/\/+$/, '');
    const client = req.method === 'POST' && ['/login','/heartbeat'].includes(path);
    if (res.statusCode === 429) metrics.throttled++;
    if (res.statusCode >= 500) metrics.serverFailures++;
    if (client) {
      const outcome = res.statusCode === 429 ? 'throttled' : res.statusCode >= 500 ? 'error'
        : res.locals.authorized ? 'success' : res.locals.upgrade ? 'upgrade' : 'rejected';
      const key = 'operation="' + path.slice(1) + '",outcome="' + outcome + '"';
      metrics.clientResults.set(key,(metrics.clientResults.get(key) || 0)+1);
    }
    recordHttpRequest(req.method, client ? path : metricRoute(req, res.statusCode), latency);
  });
  next();
}

module.exports = {
  safeRequestPath,
  requestIdMiddleware,
  requestLogger,
  metricsMiddleware,
  prometheusMetrics,
  recordLogin,
  recordCardActivation,
  recordWebhookStatus,
  recordStorageFailure,
  recordPoolEnqueue,
  generateRequestId
};
