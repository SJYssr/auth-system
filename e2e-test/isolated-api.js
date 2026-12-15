// Real services and MySQL, bound only to loopback. No production configuration or test routes.
const assert = require('node:assert/strict');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('../server/node_modules/express');
if (!/^auth_system_acceptance_[a-f0-9]+$/.test(process.env.DB_NAME || '') || process.env.DB_HOST !== '127.0.0.1') {
  throw new Error('Requires a disposable local acceptance database');
}
for (const name of ['CARD_PEPPER', 'AUDIT_KEY', 'CAPTCHA_SECRET']) {
  process.env[name] = crypto.randomBytes(32).toString('hex');
}
process.env.SECURITY_ALERT_EMAIL = '';
process.env.CARD_OFFLINE_HOURS = '0';
const pool = require('../server/src/config/db');
const { runMigrations } = require('../server/src/utils/migrationRunner');
const services = name => require('../server/src/services/' + name + 'Service');
const one = async (sql,args=[]) => (await pool.execute(sql,args))[0][0];

function captchaDigest(value) {
  return crypto.createHmac('sha256',process.env.CAPTCHA_SECRET).update(value.toLowerCase()).digest('hex');
}

async function captcha() {
  const captcha_key = crypto.randomUUID();
  const captcha_code = 't3stx';
  await pool.execute('INSERT INTO captchas(captcha_key,captcha_code,expires_at) VALUES(?,?,NOW()+INTERVAL 5 MINUTE)',
    [captcha_key,captchaDigest(captcha_code)]);
  return {captcha_key,captcha_code};
}

async function fixtureAdmin(superuser=true) {
  const username = 'operator_' + crypto.randomBytes(4).toString('hex');
  const password = crypto.randomUUID();
  const {id} = await services('admin').create({username,email:username+'@example.test',password,
    is_superuser: superuser, max_apps:-1, max_card_activations:-1});
  return {id,username,password,is_superuser:Number(superuser)};
}

async function run(suite) {
  let server;
  try {
    await runMigrations();
    const app = express();
    app.use(express.json());
    app.use('/',require('../server/src/routes/root'));
    app.use('/api/admin',require('../server/src/routes/admin'));
    app.use('/api/public',require('../server/src/routes/public'));
    app.use(express.static(path.join(__dirname,'../client/dist')));
    await new Promise(resolve => { server = app.listen(0,'127.0.0.1',resolve); });
    const base = 'http://127.0.0.1:'+server.address().port;
    async function http(url, data, headers={}, method=data ? 'POST' : 'GET') {
      const r = await fetch(base+'/api'+url, { method, headers:{'Content-Type':'application/json', ...headers}, body:JSON.stringify(data) });
      return { ...(await r.json()), status:r.status, cookie:r.headers.get('set-cookie') };
    }
    await suite({http,base});
    // Drain finish handlers before ending the pool.
    await new Promise(resolve=>setImmediate(resolve));
    await require('../server/src/services/securityJournal').drain();
  } finally {
    if (server) await new Promise(resolve=>server.close(resolve));
    await pool.end();
  }
}
module.exports = {assert,crypto,pool,one,services,captcha,captchaDigest,fixtureAdmin,run};
