const {assert,crypto,pool,one,services,fixtureAdmin,run} = require('./isolated-api');
const {createServer} = require('node:http');
const {once} = require('node:events');
const hooks = services('webhook');
const clients = services('clientAuth');

run(async()=>{
  const actor=await fixtureAdmin();
  const app=await services('app').create({app_name:crypto.randomUUID()}, actor.id);
  const [card]=await services('card').createCards(app.id,1,'天卡',0,1,'','',actor.id);
  const received=[];
  const receiver=createServer(async (req,res)=>{
    let body='';
    for await (const piece of req) body+=piece;
    received.push({body,id:req.headers['x-webhook-id'],signature:req.headers['x-webhook-signature']});
    res.writeHead(received.length===1 ? 503 : 204).end();
  });
  receiver.listen(0,'127.0.0.1');
  await once(receiver,'listening');
  try {
    process.env.WEBHOOK_ALLOW_HTTP='true';
    const hook=await hooks.create({app_id:app.id,url:'http://127.0.0.1:'+receiver.address().port,
      events:['card.activated']},actor.id);
    const activate=()=>clients.cardLogin(app.softid,card,'test-device','1.0.0','127.0.0.1');
    await pool.query("CREATE TRIGGER fail_outbox BEFORE INSERT ON webhook_deliveries FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='outbox unavailable'");
    try {
      await assert.rejects(activate(),/outbox unavailable/);
      assert.equal((await one('SELECT is_activated FROM cards WHERE app_id=?',[app.id])).is_activated,0);
      assert.equal((await one('SELECT COUNT(*) AS n FROM licenses WHERE app_id=?',[app.id])).n,0);
      assert.equal(received.length,0);
    } finally { await pool.query('DROP TRIGGER fail_outbox'); }
    console.log('PASS | outbox failure rolls back activation and license');
    const send=hooks.dispatch;
    hooks.dispatch=()=>{}; // simulate interruption after committing but before the first HTTP attempt
    try { await activate(); } finally { hooks.dispatch=send; }
    const delivery=()=>one('SELECT * FROM webhook_deliveries WHERE webhook_id=?',[hook.id]);
    const job=await delivery();
    assert.equal(job.status,'pending');
    await hooks.processRetries();
    assert.equal(received.length,0);
    await assert.rejects(hooks.retryDelivery(hook.id,job.id,actor),/不可重试/);
    for (const status of ['pending','success']) {
      await pool.execute('UPDATE webhook_deliveries SET next_retry_at=NOW()-INTERVAL 1 SECOND WHERE id=?',[job.id]);
      await Promise.all([hooks.processRetries(),hooks.processRetries()]);
      assert.equal((await delivery()).status,status);
    }
    assert.equal(received.length,2);
    assert.equal((await delivery()).attempts,2);
    for (const message of received) {
      assert.equal(message.id,job.event_id);
      assert.equal(message.id,JSON.parse(message.body).event_id);
      assert.equal(message.body,job.payload);
      assert.equal(message.signature,hooks.sign(hook.secret,job.payload));
      assert.ok(!message.body.includes(card));
    }
    await activate();
    assert.equal((await one('SELECT COUNT(*) AS n FROM webhook_deliveries WHERE webhook_id=?',[hook.id])).n,1);
    console.log('PASS | durable lease, concurrent workers, 503 replay, stable event ID and signature, no duplicate activation');
  } finally {
    await new Promise(resolve=>receiver.close(resolve));
  }
}).catch(err=>{console.error(err);process.exitCode=1;});
