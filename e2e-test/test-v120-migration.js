// Run only on the v1.2.0 release schema imported by run-commercial.js.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
if (!/^auth_system_acceptance_[a-f0-9]+_v120$/.test(process.env.DB_NAME || '')) {
  throw new Error('Requires a disposable v1.2.0 acceptance database');
}
process.env.CARD_PEPPER = crypto.randomBytes(32).toString('hex');
process.env.CARD_OFFLINE_HOURS = '0';
const pool = require('../server/src/config/db');
const cardCrypto = require('../server/src/utils/cardCrypto');
const auth = require('../server/src/services/clientAuthService');
const { runMigrations } = require('../server/src/utils/migrationRunner');

async function main() {
  await assert.rejects(runMigrations({ mode: 'verify' }), { code:'ER_NO_SUCH_TABLE' });
  const [tables] = await pool.query("SHOW TABLES LIKE 'schema_migrations'");
  assert.equal(tables.length, 0);
  const [legacyAdmin] = await pool.execute(
    "INSERT INTO admins(username,email,password,token,status) VALUES ('legacy-test','legacy@example.test','unused','old-session','disabled')"
  );
  const [columns] = await pool.execute("SHOW COLUMNS FROM cards WHERE Field IN ('card', 'card_hash', 'card_ciphertext')");
  assert.deepEqual(columns.map(c => [c.Field, c.Null]), [['card', 'NO']]);
  const appKey = crypto.randomBytes(9).toString('hex');
  const [app] = await pool.execute("INSERT INTO apps (app_name, softid) VALUES ('release migration', ?)", [appKey]);
  const device = 'release-migration-device';
  const code = 'PaidReleaseCard-0001', token = crypto.randomBytes(12).toString('hex');
  const [active] = await pool.execute(
    'INSERT INTO cards (app_id, card, points, is_activated, mac, token, token_expires_at, activated_at, expires_at) ' +
    'VALUES (?, ?, 30, 1, ?, ?, NOW() + INTERVAL 20 HOUR, NOW() - INTERVAL 1 DAY, NOW() + INTERVAL 29 DAY)',
    [app.insertId, code, device, auth.hashCardToken(token)]
  );
  const [[before]] = await pool.execute('SELECT expires_at FROM cards WHERE id = ?', [active.insertId]);
  const [hook] = await pool.execute("INSERT INTO webhooks (app_id, url, secret, events) VALUES (?, 'https://example.test/events', 'test', '[]')", [app.insertId]);
  for (const [event, storedCode] of [['card.activated', code], ['card.deleted', 'DeletedLegacyCode']]) {
    const payload = JSON.stringify({ event, data: { app_id: app.insertId, card: storedCode } });
    await pool.execute('INSERT INTO webhook_deliveries (webhook_id, event, payload) VALUES (?, ?, ?)', [hook.insertId, event, payload]);
  }
  const [oldLog] = await pool.execute(
    "INSERT INTO logs (module, action, target_type, target_id, target_name, description, request_data) VALUES ('cards', 'kick_session', 'card', ?, ?, ?, ?)",
    [active.insertId, code, '踢下线卡密「' + code + '」的在线会话', JSON.stringify({ card: code, status: 'enabled' })]
  );
  const unusedCode = 'SoldUnactivatedCard-0002';
  await pool.execute('INSERT INTO cards (app_id, card, points) VALUES (?, ?, 15)', [app.insertId, unusedCode]);
  const runs = await Promise.all([runMigrations(), runMigrations()]);
  const [[legacyState]] = await pool.execute('SELECT token,status FROM admins WHERE id=?',[legacyAdmin.insertId]);
  assert.deepEqual(legacyState, { token:null, status:'disabled' });
  assert.equal(runs.filter(r => r.includes('016_verified_card_storage')).length, 1);
  const [deliveries] = await pool.execute('SELECT event, payload, status FROM webhook_deliveries WHERE webhook_id = ? ORDER BY id', [hook.insertId]);
  assert.deepEqual(deliveries.map(d => JSON.parse(d.payload).data), [{ app_id: app.insertId, card_id: active.insertId }, { app_id: app.insertId }]);
  assert.deepEqual(deliveries.map(d => d.status), ['pending', 'archived']);
  const archived = await pool.execute("SELECT id, last_error, next_retry_at FROM webhook_deliveries WHERE webhook_id = ? AND status = 'archived'", [hook.insertId]);
  assert.ok(archived[0][0].last_error);
  assert.equal(archived[0][0].next_retry_at, null);
  const hooks = require('../server/src/services/webhookService');
  await assert.rejects(hooks.retryDelivery(hook.insertId, archived[0][0].id, { is_superuser: true }), /不可重试/);
  const [[audit]] = await pool.execute('SELECT target_name, description, request_data FROM logs WHERE id = ?', [oldLog.insertId]);
  assert.ok(!JSON.stringify(audit).includes(code));
  assert.deepEqual(JSON.parse(audit.request_data), { status: 'enabled' });
  console.log('PASS | historical card audit and pending webhook records retain references and discard card secrets');
  const [[migrated]] = await pool.execute('SELECT * FROM cards WHERE id = ?', [active.insertId]);
  assert.equal(migrated.card, null);
  assert.equal(migrated.card_hash, cardCrypto.hashCard(code));
  assert.equal(cardCrypto.decryptCard(migrated.card_ciphertext), code);
  assert.equal(migrated.card_suffix, '0001');
  assert.equal(+migrated.expires_at, +before.expires_at);
  await auth.heartbeat(appKey, code, token);
  assert.ok((await auth.cardLogin(appKey, unusedCode, device + '-new', null, '127.0.0.1')).token);
  assert.deepEqual(await runMigrations(), []);
  assert.deepEqual(await runMigrations({ mode:'verify' }), []);
  await pool.execute("INSERT INTO schema_migrations(version) VALUES ('future_schema')");
  await assert.rejects(runMigrations({ mode:'verify' }), /迁移版本与当前代码不一致/);
  await pool.execute("DELETE FROM schema_migrations WHERE version='future_schema'");
  console.log('PASS | v1.2.0 active session, paid expiry, first activation and concurrent upgrade survive migration');

  // Represent an installation where 014 already ran. Some original values can
  // still be recovered; a hash alone does not recreate an encrypted card.
  await pool.execute("DELETE FROM schema_migrations WHERE version = '016_verified_card_storage'");
  const pendingCode = 'PendingLegacyWrite-1001';
  const [pending] = await pool.execute('INSERT INTO cards (app_id, card) VALUES (?, ?)', [app.insertId, pendingCode]);
  const cipherOnly = 'CipherOnly-1002';
  const ciphertext = cardCrypto.encryptCard(cipherOnly);
  const [partial] = await pool.execute('INSERT INTO cards (app_id, card_ciphertext) VALUES (?, ?)', [app.insertId, ciphertext]);
  const lostCode = 'RestoredFromBackup-1003';
  const [lost] = await pool.execute('INSERT INTO cards (app_id, card_hash) VALUES (?, ?)', [app.insertId, cardCrypto.hashCard(lostCode)]);
  await assert.rejects(runMigrations(), new RegExp(`ID=${lost.insertId}.*从备份恢复`));
  await assert.rejects(runMigrations({ mode:'verify' }), /迁移版本与当前代码不一致/);
  const [[retained]] = await pool.execute('SELECT card, card_hash FROM cards WHERE id = ?', [pending.insertId]);
  assert.equal(retained.card, pendingCode);
  assert.equal(retained.card_hash, null);
  const [markers] = await pool.execute("SELECT version FROM schema_migrations WHERE version = '016_verified_card_storage'");
  assert.equal(markers.length, 0);
  // A conflicting restoration must also stop, preserving the available evidence.
  await pool.execute('UPDATE cards SET card = ? WHERE id = ?', ['incorrect backup value', lost.insertId]);
  await assert.rejects(runMigrations(), new RegExp(`ID=${lost.insertId}.*摘要与卡号不一致`));
  await pool.execute('UPDATE cards SET card = ? WHERE id = ?', [lostCode, lost.insertId]);
  assert.deepEqual(await runMigrations(), ['016_verified_card_storage']);
  const [[recovered]] = await pool.execute('SELECT card_hash, card_ciphertext, card_suffix FROM cards WHERE id = ?', [partial.insertId]);
  assert.equal(recovered.card_hash, cardCrypto.hashCard(cipherOnly));
  assert.equal(recovered.card_ciphertext, ciphertext);
  assert.equal(recovered.card_suffix, '1002');
  const [[remaining]] = await pool.execute('SELECT COUNT(*) AS n FROM cards WHERE card IS NOT NULL OR card_hash IS NULL OR card_ciphertext IS NULL');
  assert.equal(remaining.n, 0);
  assert.deepEqual(await runMigrations(), []);
  console.log('PASS | previously applied 014, incomplete records, conflicting restore, rollback, verified recovery and restart');
}

main().catch(err => { console.error(err.message); process.exitCode = 1; }).finally(() => pool.end());
