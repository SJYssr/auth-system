const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { metricsMiddleware, prometheusMetrics } = require('../src/utils/observability');

test('HTTP metrics group different IDs and unknown paths without retaining request data', async t => {
  const app = express();
  const router = express.Router();
  app.use(metricsMiddleware);
  router.get('/orders/:id', (_req, res) => res.sendStatus(200));
  app.use('/api/admin', router);
  app.get('*', (_req, res) => res.sendStatus(404));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  for (const path of ['/api/admin/orders/order-one', '/API/ADMIN/orders/order-two?q=sensitive']) {
    assert.equal((await fetch(base + path)).status, 200);
  }
  for (const path of ['/unknown-one', '/unknown-two']) {
    assert.equal((await fetch(base + path)).status, 404);
  }
  const metrics = prometheusMetrics();
  assert.match(metrics, /^http_requests_total\{route="GET \/api\/admin\/orders\/:id"\} 2$/m);
  assert.match(metrics, /^http_requests_total\{route="GET unmatched"\} 2$/m);
  assert.doesNotMatch(metrics, /order-one|order-two|sensitive|unknown-one|unknown-two/);
});
