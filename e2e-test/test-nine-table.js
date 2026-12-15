// Start with a v1.2 schema stripped to the pre-release baseline, or a nine-table empty fixture.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
if (!/^auth_system_acceptance_[a-f0-9]+_nine$/.test(process.env.DB_NAME || '')) throw new Error('Requires a disposable nine-table test database');
const key = crypto.randomBytes(32).toString('hex');
process.env.CARD_PEPPER = key;
process.env.CARD_OFFLINE_HOURS = '0';
const pool = require('../server/src/config/db');
const { runMigrations } = require('../server/src/utils/migrationRunner');
const { checkKey } = require('../server/src/utils/storageKey');
const auth = require('../server/src/services/clientAuthService');
const cards = require('../server/src/utils/cardCrypto');

async function exercise() {
  const [tables] = await pool.execute('SHOW TABLES');
  if (tables.length === 15) {
    await pool.query('ALTER TABLE apps DROP FOREIGN KEY fk_apps_category, DROP COLUMN category_id');
    await pool.query('ALTER TABLE admins DROP COLUMN expiry_reminded_at');
    await pool.query('DROP TABLE webhook_deliveries, webhooks, rate_limits, captchas, app_docs, categories');
    await pool.query('ALTER TABLE cards MODIFY mac VARCHAR(255) COLLATE utf8mb4_unicode_ci NULL');
  }
  assert.equal((await pool.execute('SHOW TABLES'))[0].length, 9);
  const softid = crypto.randomBytes(9).toString('hex');
  const [app] = await pool.execute("INSERT INTO apps (app_name,softid) VALUES ('legacy',?)", [softid]);
  const codes = Array.from({ length: 13 }, () => crypto.randomBytes(10).toString('hex'));
  const token = crypto.randomBytes(24).toString('hex');
  for (const code of codes) await pool.execute('INSERT INTO cards(app_id,card,points) VALUES (?,?,30)', [app.insertId,code]);
  await pool.execute("UPDATE cards SET mac='DeviceABC',activated_at=NOW(),is_activated=1,expires_at=NOW()+INTERVAL 7 DAY,token=?,token_expires_at=NOW()+INTERVAL 1 HOUR WHERE card=?", [auth.hashCardToken(token),codes[0]]);
  const [[before]] = await pool.execute('SELECT expires_at FROM cards WHERE is_activated=1');
  const results = await Promise.all([runMigrations(),runMigrations()]);
  assert.equal(results.filter(r => r.length).length, 1);
  const [data] = await pool.execute('SELECT * FROM cards ORDER BY id');
  assert.equal(data.length, codes.length);
  for (const [i, row] of data.entries()) {
    assert.equal(row.card, null);
    assert.equal(row.card_hash, cards.hashCard(codes[i]));
    assert.equal(cards.decryptCard(row.card_ciphertext), codes[i]);
  }
  assert.equal(+before.expires_at, +data[0].expires_at);
  await auth.heartbeat(softid, codes[0], token);
  assert.ok((await auth.cardLogin(softid,codes[0],'DeviceABC','1.0.0','127.0.0.1')).token);
  assert.ok((await auth.cardLogin(softid,codes[1],'fresh','1.0.0','127.0.0.1')).token);
  await pool.execute('SELECT a.category_id, c.name FROM apps a LEFT JOIN categories c ON a.category_id=c.id');
  await pool.execute('SELECT expiry_reminded_at FROM admins');
  process.env.CARD_PEPPER = crypto.randomBytes(32).toString('hex');
  await assert.rejects(runMigrations(), /CARD_PEPPER/);
  await assert.rejects(checkKey(pool), /CARD_PEPPER/);
  process.env.CARD_PEPPER = key;
  assert.deepEqual(await runMigrations(), []);
  await checkKey(pool);
  console.log('PASS | nine-table recovery, device collation, 13 encrypted cards, key mismatch, restart');
}

exercise().catch(err => { console.error(err); process.exitCode = 1; }).finally(() => pool.end());
