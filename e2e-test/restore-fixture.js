// Invoked through stdin in the application container of the isolated recovery drill.
const assert = require('node:assert/strict');
const pool = require('./src/config/db');
const orders = require('./src/services/orderService');
const { decryptCard } = require('./src/utils/cardCrypto');
async function login(softid, card, device) {
  const response = await fetch('http://127.0.0.1:3000/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ Softid: softid, Card: card, Mac: device, Version: '1.0.0' })
  });
  const result = await response.json();
  assert.ok(result.token, `Card login returned ${result.errcode || response.status}`);
  const heartbeat = await fetch('http://127.0.0.1:3000/heartbeat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ Softid: softid, Card: card, Token: result.token })
  });
  assert.equal((await heartbeat.json()).result, '1');
}

async function exercise(mode) {
  assert.equal(process.versions.node.split('.')[0], '24');
  const contract = await fetch('http://127.0.0.1:3000/openapi.json');
  assert.match((await contract.json()).openapi, /^3\./);
  const [[admin]] = await pool.query("SELECT id FROM admins WHERE username = 'drill_admin'");
  const softid = 'RESTOREDRILL000001';
  const device = 'drill-device';
  if (mode === 'seed') {
    const [app] = await pool.execute('INSERT INTO apps (softid, app_name, owner_id) VALUES (?, ?, ?)', [softid, 'Restore acceptance', admin.id]);
    const [plan] = await pool.execute('INSERT INTO license_plans (app_id, name, duration_type, duration_value) VALUES (?, ?, ?, ?)', [app.insertId, 'Monthly', 'days', 30]);
    const [product] = await pool.execute('INSERT INTO products (app_id, plan_id, name, price, stock) VALUES (?, ?, ?, ?, ?)', [app.insertId, plan.insertId, 'License', 29, 2]);
    const order = await orders.createOrder({ product_id: product.insertId, quantity: 1, request_id: 'restore-drill-id' }, { id: admin.id, is_superuser: 1 });
    const delivery = await orders.fulfillOrder(order.order_id, 'manual', 'restore-payment', { id: admin.id, is_superuser: 1 }, '29.00');
    await login(softid, delivery.cards[0], device);
    return;
  }
  assert.equal(mode, 'verify');
  const [rows] = await pool.execute(
    'SELECT o.order_no, o.status AS order_status, o.amount, p.stock, p.sold_count, c.card_ciphertext, ' +
    'c.expires_at AS card_expiry, l.status AS license_status, l.expires_at AS license_expiry, b.device_id FROM orders o ' +
    'JOIN products p ON p.id = o.product_id JOIN apps a ON a.id = o.app_id ' +
    'JOIN order_cards oc ON oc.order_id = o.id JOIN cards c ON c.id = oc.card_id ' +
    'JOIN licenses l ON l.card_id = c.id JOIN license_device_bindings b ON b.license_id = l.id ' +
    'WHERE a.softid = ? AND b.unbound_at IS NULL', [softid]
  );
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.order_status, 'fulfilled');
  assert.equal(Number(row.amount), 29);
  assert.equal(row.stock - row.sold_count, 1);
  assert.equal(row.sold_count, 1);
  assert.equal(row.license_status, 'active');
  assert.equal(row.device_id, device);
  assert.equal(+row.card_expiry, +row.license_expiry);
  assert.ok(+row.license_expiry > Date.now());
  await login(softid, decryptCard(row.card_ciphertext), device);
  console.log('Fresh restored database passed order, stock, card decryption, device, expiry, HTTP login and heartbeat checks.');
}

exercise(process.argv[2]).catch(err => { console.error(err.message); process.exitCode = 1; }).finally(() => pool.end());
