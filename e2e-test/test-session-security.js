const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const adminService = require('../server/src/services/adminService');

// Called by the isolated commercial acceptance runner with the real HTTP routes and MySQL pool.
module.exports = async function checkAdminSessions(http, pool, check) {
  const username = 'session_' + crypto.randomBytes(5).toString('hex');
  const firstPassword = crypto.randomBytes(16).toString('hex');
  const newPassword = crypto.randomBytes(16).toString('hex');
  const admin = await adminService.create({ username, email: username + '@example.test', password: firstPassword });
  const path = '/api/admin/sessions/me';

  async function login(password, loginName = username) {
    // Seed only a single-use captcha challenge. Password verification and session creation run over HTTP.
    const key = crypto.randomUUID();
    const code = crypto.randomBytes(3).toString('hex');
    const digest = crypto.createHmac('sha256', process.env.CAPTCHA_SECRET || process.env.CARD_PEPPER).update(code).digest('hex');
    await pool.execute('INSERT INTO captchas (captcha_key, captcha_code, expires_at) VALUES (?, ?, NOW() + INTERVAL 1 MINUTE)', [key, digest]);
    return http('/api/public/login', null, 'POST', { username: loginName, password, captcha_key: key, captcha_code: code });
  }

  const first = (await login(firstPassword)).data.token;
  const second = (await login(firstPassword)).data.token;
  const [[secondRow]] = await pool.execute('SELECT id FROM admin_sessions WHERE token_hash = SHA2(?, 256)', [second]);
  const kick = await http(path + '/' + secondRow.id, first, 'DELETE');
  const kicked = await http(path, second);
  check('revoke exactly one administrator device', () => {
    assert.equal(kick.success, true);
    assert.equal(kicked.status, 401);
  });

  const third = (await login(firstPassword)).data.token;
  const others = await http(path + '/all', first, 'DELETE');
  const kept = await http(path, first);
  const thirdAfter = await http(path, third);
  check('revoke other administrator devices while retaining the current one', () => {
    assert.equal(others.data.count, 1);
    assert.equal(kept.data.length, 1);
    assert.equal(thirdAfter.status, 401);
  });

  const fourth = (await login(firstPassword)).data.token;
  const [change, racingLogin] = await Promise.all([
    http('/api/admin/password', first, 'PUT', { old_password: firstPassword, new_password: newPassword }),
    login(firstPassword)
  ]);
  assert.equal(change.success, true);
  const oldTokens = [first, fourth];
  if (racingLogin.success) oldTokens.push(racingLogin.data.token);
  const invalid = await Promise.all(oldTokens.map(token => http(path, token)));
  const oldLogin = await login(firstPassword);
  const freshLogin = await login(newPassword);
  check('password changes invalidate existing and racing old-password sessions', () => {
    assert.ok(invalid.every(response => response.status === 401));
    assert.equal(oldLogin.success, false);
    assert.ok(freshLogin.data.token);
  });

  const superusers = [];
  for (const suffix of ['a', 'b']) {
    const name = username + '_' + suffix;
    const user = await adminService.create({ username: name, email: name + '@example.test', password: newPassword, is_superuser: true });
    const { data } = await login(newPassword, name);
    superusers.push({ id: user.id, token: data.token });
  }
  const [a, b] = superusers;
  const statusPath = '/api/admin/admins/' + admin.id + '/status';
  const disabled = await http(statusPath, a.token, 'PUT', { status: 'disabled' });
  const enabled = await http(statusPath, a.token, 'PUT', { status: 'enabled' });
  const revoked = await http(path, freshLogin.data.token);
  const relogin = await login(newPassword);
  check('re-enabling an administrator requires a new login', () => {
    assert.equal(disabled.success, true);
    assert.equal(enabled.success, true);
    assert.equal(revoked.status, 401);
    assert.ok(relogin.data.token);
  });

  const decisions = await Promise.all([
    http('/api/admin/admins/' + b.id + '/status', a.token, 'PUT', { status: 'disabled' }),
    http('/api/admin/admins/' + a.id, b.token, 'DELETE')
  ]);
  const [survivors] = await pool.execute("SELECT id FROM admins WHERE id IN (?, ?) AND status = 'enabled' AND is_superuser = 1", [a.id, b.id]);
  check('concurrent disable and delete preserve an enabled superuser', () => {
    assert.equal(decisions.filter(result => result.success).length, 1);
    assert.equal(survivors.length, 1);
  });
};
