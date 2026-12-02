const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { prometheusMetrics } = require('../server/src/utils/observability');
const { createCards } = require('../server/src/services/cardService');
const { setDeviceBlacklist } = require('../server/src/services/licenseService');
const hooks = require('../server/src/services/webhookService');

function counter(name) {
  const line = prometheusMetrics().split('\n').find(line => line.startsWith(name + ' '));
  return Number(line.split(' ')[1]);
}

module.exports = async function checkMetrics(http, pool, check, { appId, adminId, softid }) {
  const successes = counter('login_successes_total');
  const failures = counter('login_failures_total');
  const activations = counter('card_activations_total');
  const [code] = await createCards(appId, 1, '天卡', 0, 1, '', '', adminId);
  const body = { Softid: softid, Card: code, Mac: 'metrics-device', Version: '1.0.0' };
  await setDeviceBlacklist(body.Mac, true, 'metrics fixture');
  assert.equal((await http('/login', null, 'POST', body)).errcode, '-1003');
  assert.equal(counter('card_activations_total'), activations, 'rolled-back activation was not committed');
  await setDeviceBlacklist(body.Mac, false);
  assert.ok((await http('/login', null, 'POST', body)).token);
  assert.ok((await http('/login', null, 'POST', body)).token);
  assert.equal((await http('/login', null, 'POST', { ...body, Card: null })).errcode, '-1001');
  assert.equal((await http('/api/public/login', null, 'POST', {})).success, false);
  check('login outcomes and committed first activation match real requests', () => {
    assert.equal(counter('login_successes_total') - successes, 2);
    assert.equal(counter('login_failures_total') - failures, 3);
    assert.equal(counter('card_activations_total') - activations, 1);
  });

  const enqueued = counter('webhook_pending_total');
  const delivered = counter('webhook_delivered_total');
  const failed = counter('webhook_failed_total');
  let responseStatus = 204;
  const receiver = createServer((_req, res) => { res.writeHead(responseStatus); res.end(); });
  receiver.listen(0, '127.0.0.1');
  await new Promise(resolve => receiver.once('listening', resolve));
  const previousMode = process.env.WEBHOOK_ALLOW_HTTP;
  try {
    process.env.WEBHOOK_ALLOW_HTTP = 'true';
    const hook = await hooks.create({ app_id: appId, url: 'http://127.0.0.1:' + receiver.address().port, events: [] }, adminId);
    const owner = { id: adminId, is_superuser: 0 };
    await hooks.sendTest(hook.id, owner);
    responseStatus = 503;
    await assert.rejects(hooks.sendTest(hook.id, owner), /投递失败/);
    assert.equal(counter('webhook_failed_total'), failed, 'a pending retry is not a terminal failure');
    await pool.execute("UPDATE webhook_deliveries SET attempts = ?, next_retry_at = NOW() WHERE webhook_id = ? AND status = 'pending'", [hooks.MAX_ATTEMPTS - 1, hook.id]);
    await hooks.processRetries();
    await hooks.processRetries();
    check('webhook counters match committed enqueue, success and exhausted delivery transitions', () => {
      assert.equal(counter('webhook_pending_total') - enqueued, 2);
      assert.equal(counter('webhook_delivered_total') - delivered, 1);
      assert.equal(counter('webhook_failed_total') - failed, 1);
    });
  } finally {
    if (previousMode === undefined) delete process.env.WEBHOOK_ALLOW_HTTP;
    else process.env.WEBHOOK_ALLOW_HTTP = previousMode;
    await new Promise(resolve => receiver.close(resolve));
  }
};
