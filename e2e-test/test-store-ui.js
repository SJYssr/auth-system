// Two independent browser contexts, one actual API and disposable database.
process.env.ADMIN_MFA_REQUIRED='true';
const {assert,crypto,pool,one,services,fixtureAdmin,run,captchaDigest}=require('./isolated-api');
const path=require('node:path');
const {chromium}=require('playwright');
const text=(page,word)=>page.getByText(word,{exact:true}).first();
const button=(page,name)=>page.getByRole('button',{name,exact:true}).first();
const dialog=page=>page.locator('.el-dialog:visible').last();
const tab=(page,name)=>page.getByRole('tab',{name,exact:true}).click();
const waitFor=async (page,url,method,click)=>{
  const [response]=await Promise.all([
    page.waitForResponse(r=>r.url().split('?')[0].endsWith(url) && r.request().method()===method && r.status()!==428),
    click()
  ]);
  const value=await response.json();
  assert.equal(value.success,true,value.message);
  return value.data;
};
async function capture(page,name) {
  if (process.env.STORE_UI_PREVIEW) await page.screenshot({animations:'disabled',path:path.join(process.env.STORE_UI_PREVIEW,name+'.png')});
}
async function solve(page,request) {
  const key=(await (await request).json()).data.key;
  await pool.execute('UPDATE captchas SET captcha_code=? WHERE captcha_key=?',[captchaDigest('test5'),key]);
  await page.getByPlaceholder('图形验证码').fill('test5');
}

run(async ({base})=>{
  if (process.env.E2E_COMMERCIAL_UI!=='1') return;
  const owner=await fixtureAdmin(false);
  const app=await services('app').create({app_name:'文档协作工具',description:'按授权期限使用',is_free:0},owner.id);
  const session=await services('adminSession').createSession(owner.id,'127.0.0.1','admin-ui');
  await pool.execute('UPDATE admin_sessions SET mfa_at=NOW() WHERE id=?',[session.session_id]);
  const browser=await chromium.launch({headless:true});
  const admin=await browser.newPage({viewport:{width:1460,height:1024}});
  const buyer=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
  const errors=[];
  for (const p of [admin,buyer]) {
    p.setDefaultTimeout(9000);
    p.on('pageerror',err=>errors.push(err.message));
  }
  try {
    await admin.context().addCookies([{name:'auth_admin',value:session.token,domain:'127.0.0.1',path:'/api',httpOnly:true,sameSite:'Strict'}]);
    await admin.goto(base+'/#/admin/sales?app_id='+app.id);
    await tab(admin,'方案与商品');
    await button(admin,'新建方案').click();
    await admin.getByPlaceholder('例如个人月度授权').fill('个人月度授权');
    await button(admin,'保存方案').click();
    const prompt=admin.locator('.el-message-box input');
    await prompt.fill(owner.password);
    await prompt.press('Enter');
    await text(admin,'个人月度授权').waitFor();
    await button(admin,'新建商品').click();
    await admin.getByPlaceholder('展示给买家的商品名称').fill('个人标准版');
    await admin.getByPlaceholder('0.00',{exact:true}).fill('18.90');
    await text(dialog(admin),'前台公开销售').click();
    await admin.getByPlaceholder('公开给买家的邮箱或电话').fill('sales@example.test');
    await admin.getByPlaceholder('说明退款条件、处理时间及联系方法').fill('申请后由客服核实并回复。');
    await waitFor(admin,'/admin/products','POST',()=>button(admin,'保存商品').click());
    await text(admin,'公开销售').waitFor();
    await capture(admin,'catalogue');
    console.log('PASS | seller creates plan and publishes product after actual step-up');
    await buyer.goto(base+'/#/products');
    await button(buyer,'选择授权').click();
    await text(buyer,'个人标准版').waitFor();
    await buyer.locator('#store-offers').scrollIntoViewIfNeeded();
    await capture(buyer,'offers');
    const other=await services('app').create({app_name:'另一个未发布商品的应用'},owner.id);
    await buyer.goto(base+'/#/app/'+other.id);
    await buyer.locator('.breadcrumb-current').filter({hasText:'另一个未发布商品的应用'}).waitFor();
    assert.equal(await buyer.locator('#store-offers').count(),0);
    await buyer.goto(base+'/#/app/'+app.id);
    await text(buyer,'个人标准版').waitFor();
    const challenge=()=>buyer.waitForResponse(r=>r.url().endsWith('/public/captcha'));
    let code=challenge();
    await button(buyer,'提交订单').click();
    await solve(buyer,code);
    const locator=await buyer.locator('.locator').textContent();
    const key=await buyer.locator('.buyer-key').textContent();
    assert.equal(key.length,64);
    const saved=buyer.waitForEvent('download');
    await button(buyer,'保存查询凭据').click();
    const downloadKey=await saved;
    assert.ok(!downloadKey.suggestedFilename().includes(key));
    const receipt=await require('node:fs/promises').readFile(await downloadKey.path(),'utf8');
    assert.ok(receipt.includes('预存编号 '+locator) && receipt.includes('查询密钥 '+key));
    await downloadKey.delete();
    await text(buyer,'已保存凭据并同意售后条款').click();
    const bought=await waitFor(buyer,'/store/orders','POST',()=>button(buyer,'确认下单').click());
    await text(buyer,'待确认').waitFor();
    assert.equal(bought.amount,'18.90');
    assert.ok(!buyer.url().includes(key));
    assert.equal(await buyer.evaluate(()=>Object.keys(localStorage).length),0);
    await buyer.goto(base+'/#/orders');
    await buyer.getByPlaceholder('输入订单号或预存编号').fill(locator);
    await buyer.getByPlaceholder('64 位查询密钥').fill(key);
    await button(buyer,'查询订单').click();
    await text(buyer,bought.order_no).waitFor();
    await capture(buyer,'lookup');
    console.log('PASS | mobile guest uses public catalogue, saves private key and recovers pending order without administrator session');

    await tab(admin,'订单交付');
    await button(admin,'核销与交付').click();
    await button(admin,'确认收款并发卡').click();
    const fillReceipt=async()=>{
      await dialog(admin).getByPlaceholder('请根据外部记录填写金额').fill('18.90');
      await dialog(admin).getByPlaceholder('输入唯一外部凭证号').fill(crypto.randomUUID());
    };
    await fillReceipt();
    await text(dialog(admin),'已确认外部款项全额到账').click();
    await waitFor(admin,'/orders/'+bought.order_id+'/fulfill','POST',()=>button(dialog(admin),'确认收款并发卡').click());
    await button(admin,'查看交付卡密').click();
    const original=await admin.locator('.delivery code').first().textContent();
    await button(buyer,'刷新进度').click();
    await text(buyer,original).waitFor();
    code=challenge();
    await button(buyer,'申请售后').click();
    await solve(buyer,code);
    await buyer.getByPlaceholder(/请描述问题/).fill('请协助确认授权设备');
    await waitFor(buyer,'/store/support','POST',()=>button(buyer,'提交申请').click());
    await text(buyer,'请协助确认授权设备').waitFor();
    await button(admin,'补发新卡').click();
    await dialog(admin).getByPlaceholder(/填写情况说明/).fill('买家反馈遗失，已核验身份');
    await waitFor(admin,'/orders/'+bought.order_id+'/replace','POST',()=>button(admin,'确认补发').click());
    await text(admin,'已补发作废').waitFor();
    await button(buyer,'刷新进度').click();
    await text(buyer,original).waitFor({state:'hidden'});
    assert.equal(await buyer.locator('.credential code').count(),1);
    await admin.locator('.el-drawer__close-btn:visible').first().click();
    await tab(admin,'售后申请');
    await button(admin,'回复').click();
    await text(dialog(admin),'已解决').click();
    await admin.getByPlaceholder(/说明处理情况/).fill('已核实，请查收新卡。');
    await button(admin,'保存回复').click();
    await text(admin,'已核实，请查收新卡。').waitFor();
    await button(buyer,'刷新进度').click();
    await buyer.getByText(/商家回复.*已核实/).first().waitFor();
    console.log('PASS | real receipt, private delivery, replacement, buyer support and seller reply');

    await tab(admin,'订单交付');
    await button(admin,'查看详情').click();
    await button(admin,'登记整单退款').click();
    await fillReceipt();
    await dialog(admin).getByPlaceholder(/填写情况说明/).fill('已核实退款');
    await text(dialog(admin),'已在外部全额退款，并核实凭证').click();
    await waitFor(admin,'/orders/'+bought.order_id+'/refund','POST',()=>button(dialog(admin),'登记整单退款').click());
    await text(admin,'已退款收回').waitFor();
    await button(buyer,'刷新进度').click();
    await text(buyer,'已退款').waitFor();
    assert.equal(await buyer.locator('.credential code').count(),0);
    await admin.locator('.el-drawer__close-btn:visible').first().click();
    await tab(admin,'收支对账');
    await button(admin,'核对').click();
    const ref=await one("SELECT reference FROM sales_ledger WHERE kind='refund' AND order_id=?",[bought.order_id]);
    await admin.getByPlaceholder('依据外部记录填写').fill(ref.reference);
    await admin.getByPlaceholder('按实际金额填写').fill('18.90');
    await button(admin,'保存核对结果').click();
    await text(admin,'已一致').waitFor();
    const download=admin.waitForEvent('download');
    await button(admin,'导出本页 CSV').click();
    const csv=await require('node:fs/promises').readFile(await (await download).path(),'utf8');
    assert.ok(csv.includes(ref.reference) && csv.includes('收款') && csv.includes('退款') && !csv.includes(key) && !csv.includes(original));
    await capture(admin,'ledger');
    await tab(admin,'订单交付');
    await button(admin,'新建人工订单').click();
    await button(admin,'创建订单').click();
    await button(admin,'取消订单').click();
    await dialog(admin).getByPlaceholder(/填写情况说明/).fill('申请取消');
    await button(admin,'确认取消订单').click();
    await text(admin,'已取消').waitFor();
    assert.deepEqual(errors,[]);
    console.log('PASS | full refund hides codes, verified reference, CSV excludes secrets, manual order creation and cancellation');
  } catch (err) {
    console.error('browser errors',errors);
    for (const [page,label] of [[admin,'admin'],[buyer,'buyer']]) {
      await capture(page,'failed-'+label);
      console.error(label, (await page.locator('body').innerText()).replace(/[A-Za-z0-9]{12,}/g,'[redacted]').slice(-350));
    }
    throw err;
  } finally { await browser.close(); }
}).catch(err=>{console.error(err.message);process.exitCode=1;});
