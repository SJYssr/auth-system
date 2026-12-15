const {assert,crypto,pool,one,services,fixtureAdmin,run,captcha} = require('./isolated-api');
const {randomUUID:uid}=crypto;
const newKey=()=>crypto.randomBytes(32).toString('hex');

run(async ({http})=>{
  const owner = await fixtureAdmin(false);
  const other = await fixtureAdmin(false);
  async function operator(user) {
    const session = await services('adminSession').createSession(user.id,'127.0.0.1','commerce');
    return (path,data,method) => http('/admin'+path,data,{authorization:'Bearer '+session.token},method);
  }
  const admin=await operator(owner);
  const outsider=await operator(other);
  const app=await services('app').create({app_name:uid()},owner.id);
  const foreign=await services('app').create({app_name:uid()},other.id);
  const store=(url,data)=>http('/public/store'+url,data);
  const result=async request=>{
    const r=await request;
    assert.equal(r.success,true,r.message);
    return r.data;
  };
  const denied=async request=>assert.equal((await request).success,false);
  const plan = {app_id:app.id,name:'一年维护',duration_type:'years',duration_value:1,transfer_limit:1,renewable:1};
  const {id:planId}=await result(admin('/license-plans',plan));
  const product = {app_id:app.id,name:'标准授权',price:'38.60',stock:2,status:'active',plan_id:planId,
    contact:'support@example.test',refund_policy:'联系支持核实整单退款',description:'个人在线授权'};
  const items=()=>result(store('/apps/'+app.id+'/products'));
  await denied(outsider('/products',product));
  await denied(outsider('/products',{...product,app_id:foreign.id}));
  await denied(admin('/products',{...product,price:'9.999'}));
  const {id:productId}=await result(admin('/products',product));
  assert.deepEqual(await items(),[]);
  await denied(outsider('/products/'+productId,{published:1},'PUT'));
  await result(admin('/products/'+productId,{published:1},'PUT'));
  const [item]=await items();
  assert.ok(item.quote);
  assert.equal(item.terms.unit_price,'38.60');
  assert.equal(item.terms.contact,product.contact);
  const checkout={product_id:productId,quantity:2,buyer_key:newKey(),quote:item.quote,request_id:uid()};
  const place=async(input=checkout)=>store('/orders',{...input,...await captcha()});
  await denied(store('/orders',checkout));
  await denied(place({...checkout,quote:'stale'}));
  await denied(place({...checkout,buyer_key:'short'}));
  const bought=await result(place());
  assert.equal(bought.amount,'77.20');
  assert.equal((await result(place())).order_no,bought.order_no);
  await denied(place({...checkout,quantity:1}));
  assert.equal((await items())[0].available,0);
  await denied(place({...checkout,request_id:uid()}));
  await denied(admin('/products/'+productId,{stock:1},'PUT'));
  async function usage(activated,issued,held) {
    const [row]=await services('admin').getList(owner.id);
    assert.deepEqual([row.activated_used,row.reserved_cards,row.reserved_orders,row.activation_capacity_used],
      [activated,issued,held,activated+issued+held]);
    const stats=await result(admin('/dashboard'));
    assert.equal(stats.overview.cards.total,activated+issued);
    assert.equal(stats.overview.cards.activated,activated);
    assert.equal(Number(stats.revenue[0]['年卡']),activated*38.60);
  }
  await usage(0,0,2);
  const credentials={order_no:bought.order_no,buyer_key:checkout.buyer_key};
  const lookup=()=>result(store('/lookup',credentials));
  assert.equal((await lookup()).status,'pending');
  assert.equal((await result(store('/lookup',{buyer_key:checkout.buyer_key,checkout_id:checkout.request_id}))).order_no,bought.order_no);
  await denied(store('/lookup',{...credentials,buyer_key:newKey()}));
  await denied(store('/cancel',{...credentials,buyer_key:newKey()}));
  const order='/orders/'+bought.order_id;
  await denied(outsider(order));
  await denied(outsider(order+'/delivery'));
  await denied(outsider(order+'/cancel',{reason:'outsider'}));
  assert.equal((await result(outsider('/orders'))).length,0);
  const receipt={amount:'77.20',transaction_id:uid()};
  await denied(outsider(order+'/fulfill',receipt));
  await denied(admin(order+'/fulfill',{...receipt,amount:'12.34'}));
  const delivered=await result(admin(order+'/fulfill',receipt));
  await usage(0,2,0);
  await denied(store('/cancel',credentials));
  const buyer=await lookup();
  assert.equal(buyer.cards.length,2);
  assert.equal(buyer.cards[0].card,delivered.cards[0]);
  assert.ok(!JSON.stringify(buyer).includes(receipt.transaction_id));
  const adminOrder=await result(admin(order));
  assert.ok(!JSON.stringify(adminOrder).includes(checkout.buyer_key));
  assert.ok(!JSON.stringify(adminOrder).includes(buyer.cards[0].card));
  assert.equal((await result(admin(order+'/delivery'))).length,2);
  console.log('PASS | private by default, owner checks, captcha, quote, stock holds, retry, secret lookup and manual settlement');

  async function ticket(kind) {
    return result(store('/support',{...credentials,request_id:uid(),kind,message:'请帮助处理',...await captcha()}));
  }
  const first=await ticket('replacement');
  await denied(store('/support',{...credentials,request_id:uid(),kind:'refund',message:'duplicate',...await captcha()}));
  const resolve={status:'resolved',response:'已处理，请重新查询'};
  await denied(outsider('/support/'+first.id,resolve,'PUT'));
  await denied(admin('/support/'+first.id,resolve,'PUT'));
  assert.equal((await result(outsider('/support'))).length,0);
  const card=buyer.cards[0];
  const login=(code,mac)=>services('clientAuth').cardLogin(app.softid,code,mac,'1.0.0','127.0.0.1');
  await login(card.card,'laptop-A');
  await result(admin('/cards/'+card.id+'/rebind',{old_device_id:'laptop-A',new_device_id:'laptop-B'}));
  const previous=await login(card.card,'laptop-B');
  await result(admin('/cards/'+card.id+'/renew',{duration_days:7,request_id:uid(),remark:'延长试用补偿'}));
  assert.equal((await result(admin('/cards/'+card.id+'/renewals')))[0].duration_days,7);
  await denied(outsider('/cards/'+card.id+'/renewals'));
  const expiry=(await lookup()).cards[0].expires_at;
  const lic=(await result(admin(order))).cards.find(x=>x.id===card.id).license_id;
  const replace={reason:'旧卡损坏',card_id:card.id,request_id:uid()};
  await denied(outsider(order+'/replace',replace));
  const [firstReplace,again]=await Promise.all([result(admin(order+'/replace',replace)),result(admin(order+'/replace',replace))]);
  assert.equal(firstReplace.card_id,again.card_id);
  assert.notEqual(firstReplace.replayed,again.replayed);
  await denied(admin(order+'/replace',{...replace,request_id:uid()}));
  const next=(await lookup()).cards.find(x=>x.id===firstReplace.card_id);
  assert.notEqual(next.card,card.card);
  assert.equal(next.expires_at,expiry);
  await assert.rejects(login(card.card,'laptop-B'));
  await assert.rejects(services('clientAuth').heartbeat(app.softid,card.card,previous.token));
  await assert.rejects(login(next.card,'laptop-C'));
  const active=await login(next.card,'laptop-B');
  await denied(admin('/cards/'+next.id+'/rebind',{old_device_id:'laptop-B',new_device_id:'laptop-C'}));
  const detail=await result(admin(order));
  assert.equal(detail.cards.find(x=>x.id===next.id).license_id,lic);
  assert.equal(detail.renewals[0].duration_days,7);
  assert.equal(detail.replacements[0].previous_id,card.id);
  await result(admin('/support/'+first.id,resolve,'PUT'));
  assert.equal((await lookup()).cases[0].response,resolve.response);
  console.log('PASS | replacement preserves paid extension, license ID, current device and transfer budget, invalidates old token');

  const followup=await ticket('replacement');
  // Force the order of events into a single DATETIME second. A timestamp
  // comparison alone would let the first replacement close this later case.
  await pool.execute('UPDATE order_support SET created_at=(SELECT created_at FROM order_replacements WHERE previous_id=?) WHERE id=?',
    [card.id,followup.id]);
  await denied(admin('/support/'+followup.id,resolve,'PUT'));
  await result(admin('/support/'+followup.id,{status:'declined',response:'请核对新卡'},'PUT'));
  console.log('PASS | a previous replacement in the same second cannot resolve a subsequent case');
  await usage(1,1,0);
  const second=await ticket('refund');
  const refund={reference:uid(),amount:'77.20',confirmed:true,reason:'整单退款'};
  await denied(admin('/support/'+second.id,resolve,'PUT'));
  await denied(outsider(order+'/refund',refund));
  await denied(admin(order+'/refund',{...refund,confirmed:false}));
  await denied(admin(order+'/refund',{...refund,amount:'38.60'}));
  await pool.query("CREATE TRIGGER fail_restock BEFORE UPDATE ON products FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='test rollback'");
  try {
    await denied(admin(order+'/refund',refund));
    assert.equal((await lookup()).status,'fulfilled');
    assert.equal((await result(admin('/ledger'))).length,1);
    await services('clientAuth').heartbeat(app.softid,next.card,active.token);
  } finally {await pool.query('DROP TRIGGER fail_restock');}
  const refunds=await Promise.all([admin(order+'/refund',refund),admin(order+'/refund',refund)]);
  assert.equal(refunds.filter(r=>r.success).length,1);
  await usage(0,0,0);
  assert.equal((await lookup()).status,'refunded');
  assert.deepEqual((await lookup()).cards,[]);
  await denied(admin(order+'/delivery'));
  await denied(admin('/cards/'+next.id,{status:'enabled'},'PUT'));
  await assert.rejects(services('clientAuth').heartbeat(app.softid,next.card,active.token));
  await assert.rejects(login(buyer.cards[1].card,'never-used'));
  assert.equal((await one('SELECT status FROM licenses WHERE id=?',[lic])).status,'banned');
  assert.equal((await items())[0].available,2);
  await result(admin('/support/'+second.id,resolve,'PUT'));
  console.log('PASS | rolled-back refund keeps entitlement, concurrent refunds record once, disable both cards and return stock');

  const ledger = await admin('/ledger?app_id='+app.id);
  assert.equal(ledger.data.length,2);
  assert.equal(Number(ledger.totals.net),0);
  assert.equal(Number(ledger.totals.receipts),77.2);
  const entry=ledger.data.find(row=>row.kind==='refund');
  const url='/ledger/'+entry.id;
  const check={amount:entry.amount,reference:entry.reference,request_id:uid()};
  assert.deepEqual(await result(outsider('/ledger')),[]);
  await denied(outsider(url+'/check',check));
  await denied(outsider(url+'/checks'));
  await denied(admin(url+'/check',{...check,amount:'21.00'}));
  assert.equal((await result(admin(url+'/check',{request_id:uid(),missing:true,note:'未查到'}))).matched,false);
  assert.equal((await result(admin('/ledger?state=difference'))).length,1);
  assert.equal((await result(admin(url+'/check',check))).matched,true);
  assert.equal((await result(admin(url+'/check',check))).replayed,true);
  assert.equal((await result(admin(url+'/checks'))).length,2);
  assert.equal((await result(admin('/ledger?state=matched'))).length,1);
  const manual=await result(admin('/orders',{product_id:productId,quantity:1,request_id:uid()}));
  await result(admin('/orders/'+manual.order_id+'/cancel',{reason:'客户撤销'}));
  assert.equal((await items())[0].available,2);
  const cancelled=await result(place({...checkout,request_id:uid()}));
  await result(store('/cancel',{...credentials,order_no:cancelled.order_no}));
  assert.equal((await items())[0].available,2);
  // Only one of cancellation and fulfillment may consume the reservation.
  const race=await result(place({...checkout,request_id:uid(),quantity:1}));
  const competing=await Promise.all([
    store('/cancel',{...credentials,order_no:race.order_no}),
    admin('/orders/'+race.order_id+'/fulfill',{amount:'38.60',transaction_id:uid()})
  ]);
  assert.equal(competing.filter(r=>r.success).length,1);
  const final=await result(admin('/orders/'+race.order_id));
  const sold=Number(final.status==='fulfilled');
  assert.ok(['cancelled','fulfilled'].includes(final.status));
  assert.equal(final.cards.length,sold);
  assert.equal((await items())[0].available,2-sold);
  assert.equal((await result(admin('/ledger?order_no='+race.order_no))).length,sold);
  await result(admin('/products/'+productId,{price:'40.00'},'PUT'));
  await denied(place({...checkout,quantity:1,request_id:uid()}));
  await result(admin('/products/'+productId,{published:0},'PUT'));
  assert.deepEqual(await items(),[]);
  await denied(place({...checkout,quantity:1,request_id:uid()}));
  assert.equal((await lookup()).status,'refunded','private listing must not hide prior orders');
  console.log('PASS | competing guest cancellation and settlement, stale price, historical access after unpublishing');
  await services('rbac').setAdminRoles(owner.id,[]);
  await denied(admin('/ledger'));
  await denied(admin(order+'/delivery'));
  await denied(admin('/products/'+productId,{published:0},'PUT'));
  console.log('PASS | immutable reconciliation history, discrepancy corrections, cancellation, role revocation');
}).catch(err=>{console.error(err);process.exitCode=1;});
