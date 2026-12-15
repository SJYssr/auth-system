// Disposable MySQL acceptance runner. Does not read project .env or touch existing databases.
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const name = `auth-commercial-${crypto.randomBytes(5).toString('hex')}`;
const dbName = `auth_system_acceptance_${crypto.randomBytes(5).toString('hex')}`;
const password = crypto.randomBytes(24).toString('hex');
const env = { ...process.env, MYSQL_ROOT_PASSWORD: password };
function docker(args, options = {}) {
  const r = spawnSync('docker', args, { encoding: 'utf8', env, ...options });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(r.stderr || 'Docker command failed');
  return r.stdout.trim();
}
let created = false;
(async () => {
  try {
    if (process.env.E2E_COMMERCIAL_UI === '1') {
      const build = spawnSync('npm', ['run', 'build'], { cwd: path.join(__dirname, '../client'), stdio: 'inherit' });
      if (build.status !== 0) throw new Error('Frontend build failed');
    }
    docker(['info', '--format', '{{.ServerVersion}}']);
    docker(['run', '-d', '--name', name, '-e', 'MYSQL_ROOT_PASSWORD', '-p', '127.0.0.1::3306', 'mysql:8.0']);
    created = true;
    let ready = false;
    for (let attempt = 0; attempt < 60; attempt++) {
      const r = spawnSync('docker', ['exec', name, 'sh', '-c', 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -uroot -e "SELECT 1"'], { encoding: 'utf8', timeout: 5000 });
      if (r.status === 0) { ready = true; break; }
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    if (!ready) throw new Error('Disposable MySQL failed readiness check');
    const port = Number(docker(['port', name, '3306/tcp']).split(':').pop());
    const databaseEnv = { ...process.env, DB_HOST: '127.0.0.1', DB_PORT: String(port), DB_USER: 'root', DB_PASSWORD: password, DB_NAME: dbName };
    for (const suite of ['integrity', 'mfa', 'resilience', 'outbox', 'sdk']) {
      const testDb = 'auth_system_acceptance_' + crypto.randomBytes(5).toString('hex');
      const input = fs.readFileSync(path.join(__dirname, '../server/schema.sql'), 'utf8').replaceAll('`auth-system`', '`' + testDb + '`');
      docker(['exec', '-i', name, 'sh', '-c', 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -uroot --default-character-set=utf8mb4'], { input });
      const result = spawnSync(process.execPath, [path.join(__dirname, 'test-' + suite + '.js')], {
        stdio: 'inherit', env: { ...databaseEnv, DB_NAME: testDb }
      });
      if (result.status !== 0) throw new Error(suite + ' acceptance failed');
    }
    if (process.env.E2E_LEGACY_SCHEMA === '1') {
      const historical = spawnSync('git', ['show', 'v1.2.0:server/schema.sql'], { cwd: __dirname, encoding: 'utf8' });
      if (historical.status !== 0) throw new Error('Legacy migration acceptance requires the v1.2.0 git tag');
      const nineDb = dbName + '_nine';
      const nineInput = historical.stdout.replaceAll('`auth-system`', '`' + nineDb + '`');
      docker(['exec', '-i', name, 'sh', '-c', 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -uroot --default-character-set=utf8mb4'], { input: nineInput });
      const nine = spawnSync(process.execPath, [path.join(__dirname, 'test-nine-table.js')], {
        stdio: 'inherit', env: { ...databaseEnv, DB_NAME: nineDb }
      });
      if (nine.status !== 0) throw new Error('Nine-table migration acceptance failed');
      const legacyDb = dbName + '_v120';
      const input = historical.stdout.replaceAll('`auth-system`', `\`${legacyDb}\``);
      docker(['exec', '-i', name, 'sh', '-c', 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -uroot --default-character-set=utf8mb4'], { input });
      const legacy = spawnSync(process.execPath, [path.join(__dirname, 'test-v120-migration.js')], {
        stdio: 'inherit', env: { ...databaseEnv, DB_NAME: legacyDb }
      });
      if (legacy.status !== 0) throw new Error('v1.2.0 migration acceptance failed');
    }
    let schema = fs.readFileSync(path.join(__dirname, '../server/schema.sql'), 'utf8').replaceAll('`auth-system`', `\`${dbName}\``);
    if (process.env.E2E_LEGACY_SCHEMA === '1') schema = schema.split('-- Duplicate legacy card licenses')[0];
    docker(['exec', '-i', name, 'sh', '-c', 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql -uroot --default-character-set=utf8mb4'], { input: schema });
    console.log('Disposable MySQL ready; running real HTTP + database acceptance');
    const r = spawnSync(process.execPath, [path.join(__dirname, 'test-commercial.js')], { stdio: 'inherit', env: databaseEnv });
    process.exitCode = r.status ?? 1;
    if (r.status === 0 && process.env.E2E_FULL_FLOW === '1') await require('./run-full-flow')(databaseEnv);
  } finally {
    if (created) docker(['rm', '-fv', name]);
  }
})().catch(err => { console.error(err.message); process.exitCode = 1; });
