// 创建/删除 e2e 测试管理员（密码 E2eTest@2026，超管/普管各一）
// 同时写入确定性 token（存 SHA-256 哈希），供 Playwright 测试注入 HttpOnly Cookie 免验证码登录。
// 仅使用显式指定的本机临时库。
const crypto = require('crypto');
const fixtureConnection = require('./require-local-database');
const bcrypt = require('bcryptjs');

const NAME = 'e2e_test_admin';
const NAME_NORMAL = 'e2e_normal_admin';

// 与 UI 测试套件共享的确定性 token（原文），库中只存哈希
const UI_TOKEN_SUPER = '9cadd322d68adeada99bfa4abcc7ddff94dbf3a643bc01513b0e6246952c8642';
const UI_TOKEN_NORMAL = '63ba48ca8fe6806b2aaf2fcb386769e8d40918733d74c5971c48f54a7982e656';
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

(async () => {
  const mode = process.argv[2];
  const conn = await fixtureConnection();
  console.log(`[admin-seed] 目标数据库 ${process.env.DB_HOST}:${process.env.DB_PORT}/${process.env.DB_NAME}`);
  // a854792 起 auth 中间件只认 admin_sessions 表（admins.token 已废弃），
  // 确定性 token 需同步写入一条未过期的会话行，供 Playwright 注入 HttpOnly Cookie 使用
  const seedSession = (adminId, token) => conn.execute(
    'INSERT INTO admin_sessions (admin_id, token_hash, device_name, ip, user_agent, idle_expires_at, absolute_expires_at) ' +
    "VALUES (?, ?, 'seed', '127.0.0.1', 'admin-seed', NOW() + INTERVAL 24 HOUR, NOW() + INTERVAL 7 DAY)",
    [adminId, sha256(token)]
  );
  if (mode === 'create') {
    await conn.execute('DELETE FROM admins WHERE username = ?', [NAME]);
    const [r] = await conn.execute(
      'INSERT INTO admins (username, email, password, is_superuser, status, token) VALUES (?, ?, ?, 1, ?, ?)',
      [NAME, 'e2e-test@example.com', bcrypt.hashSync('E2eTest@2026', 10), 'enabled', sha256(UI_TOKEN_SUPER)]
    );
    await seedSession(r.insertId, UI_TOKEN_SUPER);
    console.log('seeded', NAME);
  } else if (mode === 'create-normal') {
    await conn.execute('DELETE FROM admins WHERE username = ?', [NAME_NORMAL]);
    const [r] = await conn.execute(
      'INSERT INTO admins (username, email, password, is_superuser, status, token) VALUES (?, ?, ?, 0, ?, ?)',
      [NAME_NORMAL, 'e2e-normal@example.com', bcrypt.hashSync('E2eTest@2026', 10), 'enabled', sha256(UI_TOKEN_NORMAL)]
    );
    await conn.execute("INSERT INTO admin_roles (admin_id, role_id) SELECT ?, id FROM roles WHERE name = 'publisher'", [r.insertId]);
    await seedSession(r.insertId, UI_TOKEN_NORMAL);
    console.log('seeded normal admin', NAME_NORMAL);
  } else if (mode === 'delete') {
    const [r] = await conn.execute('DELETE FROM admins WHERE username IN (?, ?)', [NAME, NAME_NORMAL]);
    console.log('deleted rows:', r.affectedRows);
  } else {
    console.log('usage: create | create-normal | delete');
  }
  await conn.end();
})().catch(e => { console.error(e.message); process.exit(1); });
