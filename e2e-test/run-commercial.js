// Both runners use a fresh random database per suite. No project .env is read.
const {spawnSync} = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const mysql = require('mysql2/promise');
const {setTimeout:delay} = require('node:timers/promises');
const local = process.argv.includes('--local');
const name='auth-commercial-'+crypto.randomBytes(6).toString('hex');
const password=local ? process.env.E2E_MYSQL_PASSWORD : crypto.randomBytes(24).toString('hex');
const user=local ? process.env.E2E_MYSQL_USER : 'root';
const env={...process.env,MYSQL_ROOT_PASSWORD:password};
const schema=fs.readFileSync(path.join(__dirname,'../server/schema.sql'),'utf8');
let created=false;
function docker(args) {
  if (local) throw new Error('Container commands are disabled in local mode');
  const result=spawnSync('docker',args,{encoding:'utf8',env});
  if (result.error) throw result.error;
  if (result.status!==0) throw new Error(result.stderr || 'Container command failed');
  return result.stdout.trim();
}
async function portForTests() {
  if (local) {
    const port=Number(process.env.E2E_MYSQL_PORT);
    if (!user || !password || !Number.isInteger(port) || port<1 || port>65535) {
      throw new Error('Specify E2E_MYSQL_PORT, E2E_MYSQL_USER and E2E_MYSQL_PASSWORD for an isolated MySQL server on 127.0.0.1');
    }
    return port;
  }
  docker(['info','--format','{{.ServerVersion}}']);
  docker(['run','-d','--name',name,'-e','MYSQL_ROOT_PASSWORD','-p','127.0.0.1::3306','mysql:8.0']);
  created=true;
  for (let i=0;i<60;i++) {
    try {
      docker(['exec',name,'sh','-c','MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql --protocol=TCP -h127.0.0.1 -uroot -e "SELECT 1"']);
      return Number(docker(['port',name,'3306/tcp']).split(':').pop());
    } catch { await delay(1000); }
  }
  throw new Error('Disposable MySQL failed readiness check');
}

async function runSuite(port,suite,sql=schema,suffix='') {
  const database='auth_system_acceptance_'+crypto.randomBytes(8).toString('hex')+suffix;
  const config={host:'127.0.0.1',port,user,password,charset:'utf8mb4'};
  const init=sql.replace(/CREATE DATABASE IF NOT EXISTS \x60auth-system\x60[\s\S]*?USE \x60auth-system\x60;/i,'');
  if (init===sql || /\x60auth-system\x60|^\s*(?:USE|CREATE DATABASE|DROP DATABASE)\s/im.test(init)) throw new Error('Unexpected database selection in schema');
  const control=await mysql.createConnection(config);
  let owned=false;
  let runtime;
  try {
    // Fail on an existing name. Never drop a database the runner did not create.
    await control.query('CREATE DATABASE ?? DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci',[database]);
    owned=true;
    const conn=await mysql.createConnection({...config,database,multipleStatements:true});
    try { await conn.query(init); } finally { await conn.end(); }
    const testEnv={...process.env, DB_HOST:config.host,DB_PORT:String(port),DB_USER:user,DB_PASSWORD:password,
      DB_NAME:database,DB_MIGRATION_MODE:'apply',NODE_ENV:'test',BIND_HOST:'127.0.0.1',DETECT_PUBLIC_IP:'false',
      SECURITY_ALERT_EMAIL:'',ADMIN_NETWORKS:'',ADMIN_MFA_REQUIRED:'false',ADMIN_WEB_ORIGIN:'',
      SMTP_HOST:'',SMTP_USER:'',SMTP_PASS:'',TRUST_PROXY:'false',CARD_PEPPER:crypto.randomBytes(32).toString('hex'),
      INITIAL_ADMIN_USERNAME:'local_acceptance',INITIAL_ADMIN_PASSWORD:crypto.randomBytes(24).toString('hex')};
    console.log('Running',suite);
    if (suite==='store-ui' && process.env.E2E_RUNTIME_GRANTS==='1') {
      const migrate=spawnSync(process.execPath,[path.join(__dirname,'../server/scripts/migrate.js'),database],{
        stdio:'inherit',env:{...testEnv,NODE_ENV:'production'}
      });
      if (migrate.status!==0) throw new Error('Isolated database migration failed');
      await control.query('USE ??',[database]);
      const [[{peer}]]=await control.query("SELECT SUBSTRING_INDEX(USER(),'@',-1) AS peer");
      const appUser='test_auth_'+crypto.randomBytes(7).toString('hex');
      const appPass=crypto.randomBytes(24).toString('hex');
      await control.query('SET @app_user=?, @app_host=?',[appUser,peer]);
      const [grants]=await control.query(fs.readFileSync(path.join(__dirname,'../deploy/runtime-grants.sql'),'utf8'));
      if (!grants.length) throw new Error('No runtime table grants');
      await control.query('CREATE USER ?@? IDENTIFIED BY ?',[appUser,peer,appPass]);
      runtime=[appUser,peer];
      for (const row of grants) await control.query(Object.values(row)[0]);
      Object.assign(testEnv,{DB_USER:appUser,DB_PASSWORD:appPass,DB_MIGRATION_MODE:'verify',DB_POOL_LIMIT:'5'});
      delete testEnv.E2E_MYSQL_PASSWORD;
      delete testEnv.E2E_MYSQL_USER;
    }
    if (suite==='full-flow') return await require('./run-full-flow')(testEnv);
    const result=spawnSync(process.execPath,[path.join(__dirname,'test-'+suite+'.js')],{stdio:'inherit',env:testEnv});
    if (result.status!==0) throw new Error(suite+' acceptance failed');
  } finally {
    try {
      try {
        if (runtime) await control.query('DROP USER ?@?',runtime);
      } finally {
        if (owned) await control.query('DROP DATABASE ??',[database]);
      }
    } finally { await control.end(); }
  }
}

(async()=>{
  try {
    const ui=process.env.E2E_COMMERCIAL_UI==='1';
    const legacy=process.env.E2E_LEGACY_SCHEMA==='1';
    if (ui) {
      const build=spawnSync('npm',['run','build'],{cwd:path.join(__dirname,'../client'),stdio:'inherit'});
      if (build.status!==0) throw new Error('Frontend build failed');
    }
    const port=await portForTests();
    for (const suite of ['integrity','mfa','resilience','outbox','sdk','commerce']) await runSuite(port,suite);
    if (ui) await runSuite(port,'store-ui');
    if (legacy) {
      const historical=spawnSync('git',['show','v1.2.0:server/schema.sql'],{cwd:__dirname,encoding:'utf8'});
      if (historical.status!==0) throw new Error('Legacy migration acceptance requires the v1.2.0 git tag');
      await runSuite(port,'nine-table',historical.stdout,'_nine');
      await runSuite(port,'v120-migration',historical.stdout,'_v120');
    }
    await runSuite(port,'commercial',legacy ? schema.split('-- Duplicate legacy card licenses')[0] : schema);
    // Each database is pinned to its original encryption key.
    if (process.env.E2E_FULL_FLOW==='1') await runSuite(port,'full-flow');
  } finally {
    if (created) docker(['rm','-fv',name]);
  }
})().catch(err=>{console.error(err.message);process.exitCode=1;});
