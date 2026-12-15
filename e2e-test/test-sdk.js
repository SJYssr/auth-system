const {assert,crypto,services,fixtureAdmin,run} = require('./isolated-api');
const path = require('node:path');
const fs = require('node:fs/promises');
const child = require('node:child_process');
const exec = require('node:util').promisify(child.execFile);
const root = path.join(__dirname,'../sdk');
const fixture = name=>path.join(__dirname,'sdk',name);
const {AuthSystemClient:Client} = require('../sdk/node/authsystem_client');

run(async ({base})=>{
  const actor = await fixtureAdmin();
  const notice = '系统维护通知\n5 月 1 日 • "test"';
  const app = await services('app').create({app_name:crypto.randomUUID(),announcement:notice},actor.id);
  const cards = await services('card').createCards(app.id,6,'天卡',0,2,'','',actor.id);
  const client = new Client(base);
  assert.equal(await client.Announcement(app.softid),notice);
  const {token} = await client.Login(app.softid,cards[0],'sdk-node','');
  assert.ok(token);
  assert.equal((await client.Heartbeat(app.softid,cards[0],token)).result,'1');
  assert.ok((await client.Expiry(app.softid,cards[0],token)).expires_at);
  assert.equal((await client.Logout(app.softid,cards[0],token)).result,'1');
  console.log('PASS | Node text, login, heartbeat, expiry, logout');
  if (process.env.E2E_SDK!=='1') return;
  const cwd = await fs.mkdtemp(path.join(require('node:os').tmpdir(),'auth-sdk-'));
  const env = { ...process.env, BASE:base, APP:app.softid, NOTICE:notice, OTHER_CARD:cards[5],
    DOTNET_CLI_TELEMETRY_OPTOUT:'1', DOTNET_NOLOGO:'1', PYTHONDONTWRITEBYTECODE:'1', PYTHONPATH:path.join(root,'python') };
  const cmd = (name,args,index=1) => exec(name,args,{cwd,env:{...env,CARD:cards[index]},timeout:120000});
  try {
    await cmd('python3',[fixture('heartbeat_test.py')]);
    await cmd('python3',[fixture('probe.py')]);
    console.log('PASS | Python generated + stdlib clients and transient failure, grace, retry and late callback tests');
    await fs.copyFile(path.join(root,'go/authsystem_client.go'),path.join(cwd,'client.go'));
    await fs.copyFile(fixture('probe_test.go'),path.join(cwd,'probe_test.go'));
    await cmd('go',['test','-count=1','client.go','probe_test.go'],2);
    console.log('PASS | Go SDK');
    await cmd('javac',['--release','11','-d',cwd,path.join(root,'java/AuthClient.java'),fixture('Probe.java')]);
    await cmd('java',['-cp',cwd,'Probe'],3);
    console.log('PASS | JDK 11 target');
    const major = parseInt((await cmd('dotnet',['--version'])).stdout,10);
    await fs.writeFile(path.join(cwd,'probe.csproj'),'<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType><TargetFramework>net'+major+'.0</TargetFramework><NuGetAudit>false</NuGetAudit></PropertyGroup></Project>');
    await fs.copyFile(path.join(root,'csharp/AuthClient.cs'),path.join(cwd,'AuthClient.cs'));
    await fs.copyFile(fixture('Program.cs'),path.join(cwd,'Program.cs'));
    await cmd('dotnet',['run','--project','probe.csproj'],4);
    console.log('PASS | C# .NET '+major);
  } finally { await fs.rm(cwd,{recursive:true,force:true}); }
}).catch(err=>{console.error(err.stdout || '',err.stderr || err.message);process.exitCode=1;});
