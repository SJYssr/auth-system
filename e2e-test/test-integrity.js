// Real MySQL tests for reservations, transaction failure, duplicate requests and sold entitlements.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
if (!/^auth_system_acceptance_[a-f0-9]+$/.test(process.env.DB_NAME || '')) throw new Error('Disposable database required');
process.env.CARD_PEPPER = crypto.randomBytes(32).toString('hex');
process.env.CARD_OFFLINE_HOURS = '0';
const pool = require('../server/src/config/db');
const { runMigrations } = require('../server/src/utils/migrationRunner');
const services = name => require('../server/src/services/' + name + 'Service');
const cards = services('card'), admins = services('admin'), orders = services('order');
const { randomUUID: uid } = crypto;
const one = async (sql, args = []) => (await pool.execute(sql, args))[0][0];

async function run() {
  await runMigrations();
  const fixture = await admins.create({username:'owner'+uid().slice(0,8),email:uid()+'@example.test',password:uid(),is_superuser:false,max_apps:2,max_card_activations:1});
  const operator = {id:fixture.id, is_superuser:0};
  const app = await services('app').create({app_name:uid()},operator.id);
  const plans = services('licensePlan');
  const {id:planId} = await plans.create({app_id:app.id, name:'30 days', duration_type:'days',duration_value:30,renewable:0,transfer_limit:0});
  const [product] = await pool.execute("INSERT INTO products (app_id,plan_id,name,price,stock) VALUES (?,?,'original',9.99,2)",[app.id,planId]);
  const sale = {product_id:product.insertId,request_id:uid(),quantity:1};
  const buy = (params) => orders.createOrder(params, operator);
  await assert.rejects(buy({...sale,quantity:2}),/额度/);
  const race = await Promise.allSettled([buy(sale),buy({...sale,request_id:uid()})]);
  assert.equal(race.filter(r=>r.status==='fulfilled').length,1);
  assert.match(race.find(r=>r.status==='rejected').reason.message,/额度/);
  const reserved = race.find(r=>r.status==='fulfilled').value;
  await assert.rejects(cards.issueBatch({app_id:app.id,count:1,request_id:uid()},operator),/额度/);
  await pool.execute('UPDATE orders SET reserved_until=NOW()-INTERVAL 1 SECOND WHERE id=?',[reserved.order_id]);
  const current = {...sale,request_id:uid()};
  const order = await buy(current);
  assert.equal((await buy(current)).order_id,order.order_id);
  const fulfill = (o,ref,amount='9.99') => orders.fulfillOrder(o.order_id,'manual',ref,operator,amount);
  await assert.rejects(fulfill(reserved,uid()),/过期/);
  const reference=uid();
  await assert.rejects(fulfill(order,reference,'9.98'),/金额/);
  await plans.update(planId,{duration_value:7,renewable:1,transfer_limit:9,status:'disabled'});
  await pool.execute("UPDATE products SET price=3.50,status='inactive' WHERE id=?",[product.insertId]);
  const deliveries = await Promise.allSettled([fulfill(order,reference),fulfill(order,reference)]);
  assert.equal(deliveries.filter(r=>r.status==='fulfilled').length,1);
  const code = deliveries.find(r=>r.status==='fulfilled').value.cards[0];
  assert.equal((await one("SELECT COUNT(*) AS n FROM sales_ledger WHERE order_id=?",[order.order_id])).n,1);
  await admins.updateLimits(operator.id,{max_card_activations:0});
  const login = await services('clientAuth').cardLogin(app.softid,code,'devA','1.0.0','127.0.0.1');
  assert.ok(login.token);
  const c = await one('SELECT c.id, c.price, TIMESTAMPDIFF(DAY,c.activated_at,c.expires_at) AS days,l.plan_id FROM cards c JOIN licenses l ON c.id=l.card_id WHERE c.issued_order_id=?',[order.order_id]);
  assert.equal(c.days,30); assert.equal(c.price,'9.99'); assert.equal(c.plan_id,planId);
  await assert.rejects(services('cardRenewal').renew(c.id,{request_id:uid(),duration_days:7},operator),/不允许续费/);
  assert.equal((await services('license').changeCardDevice(c.id,'devA','devB',operator)).reason,'transfer_not_allowed');
  await assert.rejects(cards.update(c.id,{expires_at:new Date()},operator),/已售/);
  await assert.rejects(cards.remove(c.id,operator),/已售/);
  console.log('PASS | last quota contention, release on expiry, unique fulfillment, amount, purchased price, duration and policy');

  await admins.updateLimits(operator.id,{max_card_activations:-1});
  await plans.update(planId,{status:'enabled'});
  await pool.execute("UPDATE products SET status='active' WHERE id=?",[product.insertId]);
  const next = await buy({...sale,request_id:uid()});
  await assert.rejects(fulfill(next,reference,'3.50'),/凭证/);
  assert.equal((await orders.getById(next.order_id)).status,'pending');
  assert.equal((await one('SELECT sold_count FROM products WHERE id=?',[product.insertId])).sold_count,1);
  console.log('PASS | same receipt cannot pay two orders');

  const data = {app_id:app.id,count:100,card_type:'天卡',price:'1.25',points:7,card_remark:'batch-test',request_id:uid()};
  await pool.query('CREATE TABLE batch_probe (n INT NOT NULL) ENGINE=InnoDB');
  await pool.query('INSERT INTO batch_probe VALUES(0)');
  await pool.query("CREATE TRIGGER fail_second_chunk BEFORE INSERT ON cards FOR EACH ROW BEGIN UPDATE batch_probe SET n=n+1; IF (SELECT n FROM batch_probe)=51 THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='failed on 51'; END IF; END");
  try {
    await assert.rejects(cards.issueBatch(data,operator), /failed on 51/);
    assert.equal((await one('SELECT COUNT(*) AS n FROM cards WHERE card_remark=?',[data.card_remark])).n,0);
    assert.equal((await one('SELECT COUNT(*) AS n FROM card_batches WHERE request_id=?',[data.request_id])).n,0);
  } finally { await pool.query('DROP TRIGGER fail_second_chunk'); await pool.query('DROP TABLE batch_probe'); }
  const [a,b] = await Promise.all([cards.issueBatch(data,operator), cards.issueBatch(data,operator)]);
  assert.equal(a.cards.length,100); assert.deepEqual(a.cards,b.cards); assert.notEqual(a.replayed,b.replayed);
  assert.equal((await one('SELECT COUNT(*) AS n FROM cards WHERE batch_id=?',[a.batch_id])).n,100);
  await assert.rejects(cards.issueBatch({...data,count:2},operator),/不能更改/);
  console.log('PASS | row 51 failure rolls back entire batch, concurrent replay returns the original 100 cards');

  await pool.execute('UPDATE admins SET expires_at=CURRENT_DATE()+INTERVAL 3 DAY WHERE id=?',[operator.id]);
  const once=uid();
  const renew = (days,id) => admins.renewSubscription(operator.id,days,1,'same',id);
  const out=await Promise.all([renew(7,once),renew(14,uid()),renew(7,once)]);
  assert.equal(out.filter(x=>x.replayed).length,1);
  await assert.rejects(renew(8,once),/不能更改/);
  assert.equal((await one('SELECT DATEDIFF(expires_at,CURRENT_DATE()) AS days FROM admins WHERE id=?',[operator.id])).days,24);
  console.log('PASS | independent 7 and 14 day subscriptions add exactly 21 days even with a repeated first operation');
}

run().catch(e => {console.error(e);process.exitCode=1;}).finally(()=>pool.end());
