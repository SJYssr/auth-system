// Exercises the actual production entry point against one disposable local DB.
// The proxy below can interrupt only the child process' loopback DB connection.
const {spawn} = require('node:child_process');
const path = require('node:path');
const net = require('node:net');
const {once} = require('node:events');
const {setTimeout: delay} = require('node:timers/promises');
const {createHistogram, performance} = require('node:perf_hooks');
const {assert,crypto,pool,one,services,captcha,fixtureAdmin} = require('./isolated-api');
const {runMigrations} = require('../server/src/utils/migrationRunner');

async function listen(server) {
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  return server.address().port;
}
async function service(suite) {
  let paused = false;
  const connections = new Set();
  const closeLinks = () => { for (const socket of connections) socket.destroy(); };
  const proxy = net.createServer(client => {
    if (paused) return client.destroy();
    const db = net.createConnection(Number(process.env.DB_PORT),'127.0.0.1');
    for (const [a,b] of [[client,db],[db,client]]) {
      connections.add(a);
      a.on('error',()=>a.destroy());
      a.on('close',()=>{connections.delete(a);b.destroy();});
      a.pipe(b);
    }
  });
  const dbPort = await listen(proxy);
  const socket = net.createServer();
  const port = await listen(socket);
  await new Promise(resolve=>socket.close(resolve));
  const base='http://127.0.0.1:'+port;
  const env = { ...process.env, DB_PORT:String(dbPort), NODE_ENV:'production', PORT:String(port),
    ADMIN_NETWORKS:'loopback', ADMIN_MFA_REQUIRED:'false', ADMIN_WEB_ORIGIN:'https://admin.example.test',
    CORS_ORIGINS:'https://admin.example.test', BIND_HOST:'127.0.0.1', TRUST_PROXY:'false', DETECT_PUBLIC_IP:'false', INITIAL_ADMIN_PASSWORD:'',
    INITIAL_ADMIN_USERNAME:'',SMTP_HOST:'',SMTP_USER:'',SMTP_PASS:'', BACKUP_ENABLED:'false',METRICS_TOKEN:'',
    LICENSE_SIGNING_KEY:crypto.generateKeyPairSync('ed25519').privateKey.export({type:'pkcs8',format:'der'}).toString('hex') };
  const child = spawn(process.execPath,[path.join(__dirname,'../server/src/index.js')],{env,stdio:['ignore','pipe','pipe']});
  const exited = once(child,'exit');
  let diagnostics='';
  child.stdout.resume();
  child.stderr.on('data',data=>{diagnostics=(diagnostics+data).slice(-1400);});
  const get = (url,headers) => fetch(base+url,{headers,signal:AbortSignal.timeout(3000)});
  try {
    for (let i=0;i<100;i++) {
      if (child.exitCode!==null) throw new Error('Service stopped unexpectedly');
      if (await get('/health').then(r=>r.ok).catch(()=>false)) break;
      await delay(100);
    }
    assert.equal((await get('/health')).status,200);
    await suite({
      get, interrupt:()=>{paused=true;closeLinks();}, restore:()=>{paused=false;},
      async post(url,data,headers={}) {
        const start = performance.now();
        const r=await fetch(base+url,{method:'POST',headers:{'Content-Type':'application/json',...headers},
          body:JSON.stringify(data),signal:AbortSignal.timeout(8000)});
        const json=await r.json();
        return {status:r.status,json,cookie:r.headers.get('set-cookie'),cache:r.headers.get('cache-control'),retry:r.headers.get('retry-after'),ms:performance.now()-start};
      }
    });
  } catch (err) {
    console.error(diagnostics);
    throw err;
  } finally {
    if (child.exitCode===null) child.kill('SIGTERM');
    const timer=setTimeout(()=>child.kill('SIGKILL'),10000);
    await exited;
    clearTimeout(timer);
    closeLinks();
    await new Promise(resolve=>proxy.close(resolve));
  }
}

async function group(n,limit,run) {
  let index=0;
  await Promise.all(Array.from({length:Math.min(limit,n)},async()=>{
    while (index<n) await run(index++);
  }));
}
function stats(name,h) {
  return {operation:name,count:h.count,p95_ms:h.percentile(95)/1000,p99_ms:h.percentile(99)/1000,max_ms:h.max/1000};
}

async function productionLogin(post,{username,password}) {
  // This exercises production cookie attributes and origin selection over a
  // loopback upstream. The browser-facing TLS endpoint is a deployment check.
  const mode={'X-Session-Mode':'cookie',Origin:'https://admin.example.test'};
  const first=await post('/api/public/login',{username,password,...await captcha()},mode);
  assert.equal(first.status,200);
  assert.equal(first.json.data?.mfa_required,true);
  assert.equal(first.cookie,null);
  assert.match(first.cache,/no-store/);
  const factor=require('../server/node_modules/otpauth').URI.parse(first.json.data.uri);
  const verified=await post('/api/public/mfa',{challenge:first.json.data.challenge,code:factor.generate()},mode);
  assert.equal(verified.json.success,true);
  assert.equal(verified.json.data.token,undefined);
  assert.match(verified.cache,/no-store/);
  for (const attr of ['HttpOnly','Secure','SameSite=Strict','Path=/api']) {
    assert.ok(verified.cookie.split('; ').includes(attr),'Missing '+attr);
  }
  const session={...mode,Cookie:verified.cookie.split(';')[0]};
  const step='/api/admin/step-up';
  assert.equal((await post(step,{password},{...session,Origin:'https://other.example.test'})).status,403);
  assert.equal((await post('/api/admin/apps',{},session)).status,428);
  assert.equal((await post(step,{password},session)).json.success,true);
  assert.equal((await post('/api/admin/apps',{app_name:crypto.randomUUID()},session)).json.success,true);
  assert.equal((await post('/api/admin/logout',{},session)).json.success,true);
  assert.equal((await post(step,{password},session)).status,401);
  console.log('PASS | production forces MFA, secure cookie flags, origin guard, step-up and logout revocation');
}

async function main() {
  const seconds = Number(process.env.E2E_LOAD_SECONDS || '0');
  assert.ok(Number.isInteger(seconds) && seconds>=0 && seconds<=86400);
  await runMigrations();
  const actor=await fixtureAdmin();
  const app=await services('app').create({app_name:crypto.randomUUID(),version:'2.1.0',
    force_update:1,min_supported_version:'2.0.0'},actor.id);
  const count=seconds ? 160 : 24;
  const cards=await services('card').createCards(app.id,count,'天卡',0,2,'','',actor.id);
  const logins=createHistogram(),beats=createHistogram();
  const sessions=[];
  const login = i=>({Card:cards[i],Mac:'synthetic-'+i,Softid:app.softid,Version:'2.0.0'});
  await service(async ({post,get,interrupt,restore})=>{
    await productionLogin(post,actor);
    for (const Version of [undefined,'1.99.9','2.0.0-beta','2.0.0extra','bad']) {
      const r=await post('/login',{...login(0),Version});
      assert.equal(r.json.errcode,'-1008');
    }
    await group(count,8,async i=>{
      const r=await post('/login',login(i));
      assert.equal(r.status,200);
      assert.ok(r.json.token,'expected a token');
      logins.record(Math.max(1,Math.round(r.ms*1000)));
      sessions[i]={Card:cards[i],Softid:app.softid,Token:r.json.token};
    });
    console.log('PASS | strict update policy and shared egress',JSON.stringify(stats('login',logins)));
    async function beat(i) {
      const r=await post('/heartbeat',sessions[i%count]);
      assert.equal(r.status,200);
      assert.equal(r.json.result,'1');
      beats.record(Math.max(1,Math.round(r.ms*1000)));
    }
    await group(count,12,beat);
    if (seconds) {
      // Bursts of 12 twice a second. The client set is rotated so the run
      // exercises the actual limits; the service has no bypass for this test.
      const start=performance.now();
      for (let i=0;i<seconds*2;i++) {
        await delay(Math.max(0,start+(i+1)*500-performance.now()));
        await group(12,12,n=>beat(12*i+n));
        if ((i+1)%120===0) console.log('progress',Math.round((performance.now()-start)/1000),JSON.stringify(stats('heartbeat',beats)));
      }
    }
    console.log('PASS | valid heartbeats',JSON.stringify(stats('heartbeat',beats)));
    interrupt();
    assert.equal((await get('/health')).status,503);
    assert.equal((await get('/live')).status,200);
    const down=await post('/heartbeat',sessions[0]);
    assert.equal(down.status,503);
    assert.ok(Number(down.retry)>0);
    restore();
    assert.equal((await get('/health')).status,200);
    await beat(0);
    console.log('PASS | database disconnection fails closed, live remains available, original session resumes');
    let hit;
    for (let n=0;n<22;n++) {
      hit=await post('/heartbeat',sessions[1]);
      if (hit.status===429) break;
      assert.equal(hit.status,200);
    }
    assert.equal(hit.status,429);
    assert.ok(Number(hit.retry)>0);
    await beat(2);
    assert.equal((await get('/metrics',{'X-Forwarded-For':'192.0.2.15'})).status,404);
    const metrics=await (await get('/metrics')).text();
    assert.match(metrics,/client_requests_total\{operation="heartbeat",outcome="throttled"\} 1/);
    assert.match(metrics,/http_request_duration_p99_ms\{route="POST \/heartbeat"\}/);
    assert.match(metrics,/rate_store_errors_total [1-9]/);
    assert.ok(!metrics.includes(cards[0]));
    const leaked = await one('SELECT COUNT(*) AS n FROM rate_limits WHERE INSTR(rl_key,?)>0 OR INSTR(rl_key,?)>0',[cards[0],sessions[0].Token]);
    assert.equal(leaked.n,0);
    console.log('PASS | throttled session does not affect others, Retry-After and metrics verified');
  });
}
main().catch(err=>{console.error(err);process.exitCode=1;}).finally(()=>pool.end());
