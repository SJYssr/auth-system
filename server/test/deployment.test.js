const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const cwd = path.resolve(__dirname,'..');

Object.assign(process.env, {
  DB_HOST:'127.0.0.1', DB_PORT:'1', DB_NAME:'auth_system_unit_test', DB_USER:'unit',
  DB_PASSWORD:'unused', CARD_PEPPER:'deployment-verify-test-pepper-do-not-use',
  DOTENV_CONFIG_QUIET:'true'
});
delete process.env.DB_POOL_LIMIT;
const pool = require('../src/config/db');
const { encryptCard } = require('../src/utils/cardCrypto');
const { runMigrations } = require('../src/utils/migrationRunner');
const { safeRequestPath } = require('../src/utils/observability');

function execute(args, env = {}) {
  return spawnSync(process.execPath, args, {
    cwd, env:{ ...process.env, ...env }, encoding:'utf8', timeout:5000
  });
}

test('迁移命令在连接前拒绝目标不匹配、缺少环境变量及未知参数', () => {
  for (const [args,env] of [
    [['wrong_database']], [[],{}], [[process.env.DB_NAME],{DB_HOST:''}],
    [[process.env.DB_NAME,'--unknown']]
  ]) {
    const run = execute(['scripts/migrate.js',...args],env);
    assert.equal(run.status,2);
    assert.match(run.stderr, /DB_NAME/);
  }
});

test('连接池配置支持共享小型实例，拒绝无上限和无效值', () => {
  const script = "const p = require('./src/config/db'); console.log(p.pool.config.connectionLimit); p.end()";
  assert.equal(execute(['-e',script]).stdout.trim(),'20');
  assert.equal(execute(['-e',script],{DB_POOL_LIMIT:'5'}).stdout.trim(),'5');
  for (const limit of ['0','1','30x','101','']) {
    const run = execute(['-e',script],{DB_POOL_LIMIT:limit});
    assert.notEqual(run.status,0);
    assert.match(run.stderr,/DB_POOL_LIMIT/);
  }
});

test('校验模式持有迁移锁，只读检查版本与密钥，失败也释放连接', async t => {
  const versions = fs.readdirSync(path.join(cwd,'migrations')).filter(f => /\.(js|sql)$/.test(f))
    .map(f => ({ version:path.parse(f).name }));
  const challenge = 'unit-test';
  let cipher = encryptCard(challenge);
  const calls = [];
  const conn = {
    execute:async sql => {
      calls.push(sql);
      assert.match(sql,/^SELECT /);
      if (sql.includes('GET_LOCK')) return [[{acquired:1}]];
      if (sql.includes('RELEASE_LOCK')) return [[{released:1}]];
      if (sql.includes('FROM schema_migrations')) return [versions];
      if (sql.includes('FROM storage_key_checks')) return [[{challenge,ciphertext:cipher}]];
      assert.fail('不应执行其他查询');
    },
    release:() => calls.push('release')
  };
  t.mock.method(pool,'getConnection',async () => conn);
  const verify = () => runMigrations({mode:'verify'});
  await assert.rejects(runMigrations({mode:'typo'}), /DB_MIGRATION_MODE/);
  assert.equal(calls.length,0);
  assert.deepEqual(await verify(),[]);
  const last = versions.pop();
  await assert.rejects(verify(), /迁移版本/);
  versions.push({version:'unexpected'});
  await assert.rejects(verify(), /迁移版本/);
  versions.push(last);
  await assert.rejects(verify(), /迁移版本/);
  versions.splice(-2,1);
  cipher = encryptCard('wrong');
  await assert.rejects(verify(), /CARD_PEPPER/);
  assert.equal(calls.filter(q => q === 'release').length,5);
  assert.equal(calls.filter(q => q.includes('RELEASE_LOCK')).length,5);
});

test('访问日志仅保留路由模板和数字分页，异常 URL 也不会中断日志处理', () => {
  const req = { baseUrl:'/api/admin',route:{path:'/orders/:id'}, originalUrl:
    '/api/admin/orders/secret?new_field=secret&pageSize=15&page=2&per_page=secret' };
  assert.equal(safeRequestPath(req),'/api/admin/orders/:id?page=2&pageSize=15');
  assert.equal(safeRequestPath({ originalUrl:'//[?token=secret',res:{statusCode:404} }),'unmatched');
});
