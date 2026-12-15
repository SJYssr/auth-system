const pool = require('../config/db');
const transaction = require('../utils/transaction');
const {text,integer,requestId,digest,json,cents} = require('../utils/sales');
const orders = require('./orderService');
const cardService = require('./cardService');
const {hashCard} = require('../utils/cardCrypto');
const webhooks = require('./webhookService');

const types = ['delivery','replacement','refund','other'];
const guestError = () => new Error('订单或查询密钥不正确');
const publicStatus = "IF(status='pending' AND reserved_until<=NOW(),'expired',status) AS effective_status";

// The fallback request ID is only a locator, never a substitute for the query key.
async function guestOrder(conn, credentials, write=false) {
  const {order_no, buyer_key, checkout_id} = credentials;
  if (typeof buyer_key!=='string' || !/^[a-f0-9]{64}$/.test(buyer_key)) throw guestError();
  const byOrder = typeof order_no==='string' && /^ORD[A-Z0-9]{10,29}$/.test(order_no);
  if (!byOrder && (typeof checkout_id!=='string' || !/^[A-Za-z0-9_-]{8,64}$/.test(checkout_id))) throw guestError();
  const [[order]]=await conn.execute(
    'SELECT id,order_no,quantity,amount,policy_snapshot,created_at,paid_at,reserved_until,fulfilled_at,refunded_at,cancelled_at,status,' +
    publicStatus + ' FROM orders WHERE ' + (byOrder ? 'order_no' : 'request_id') + '=? AND buyer_hash=? ' + (write ? 'FOR UPDATE' : 'FOR SHARE'),
    [byOrder ? order_no : checkout_id,digest(buyer_key)]);
  if (!order) throw guestError();
  return order;
}

async function lookup(credentials) {
  return transaction(async conn=>{
    const order=await guestOrder(conn,credentials);
    const [cases]=await conn.execute('SELECT kind,status,message,response,created_at,updated_at FROM order_support WHERE order_id=? AND created_by IS NULL ORDER BY id DESC LIMIT 20',[order.id]);
    const cards = order.status==='fulfilled' ? await orders.delivery(conn,order) : [];
    return {order_no:order.order_no,quantity:order.quantity,amount:order.amount,status:order.effective_status,
      created_at:order.created_at,reserved_until:order.reserved_until,fulfilled_at:order.fulfilled_at,
      refunded_at:order.refunded_at,cancelled_at:order.cancelled_at,terms:json(order.policy_snapshot),cards,cases};
  });
}

async function cancel(id,input,operator) {
  return transaction(async conn=>{
    const order=operator ? (await orders.lockOrder(conn,id,operator)).order : await guestOrder(conn,input,true);
    if (order.status==='cancelled') return {order_no:order.order_no,replayed:true};
    if (order.status!=='pending') throw new Error('仅待确认订单可以取消');
    const reason=operator ? text(input.reason,255,'取消原因',true) : '买家取消';
    await conn.execute("UPDATE orders SET status='cancelled',cancelled_at=NOW(),cancelled_by=?,cancellation_reason=? WHERE id=?",
      [operator?.id || null,reason,order.id]);
    return {order_no:order.order_no,replayed:false};
  });
}

async function retire(conn,card,reason) {
  const [changed] = await conn.execute(
    "UPDATE cards SET status='disabled',retired_at=NOW(),retire_reason=?,quota_reserved=0,token=NULL,token_expires_at=NULL,version=version+1 " +
    'WHERE id=? AND retired_at IS NULL',[reason,card.id]);
  if (changed.affectedRows!==1) throw new Error('该卡已作废');
  return webhooks.enqueue(conn,'card.disabled',{app_id:card.app_id,card_id:card.id,status:'disabled',reason});
}

async function refund(id,input,operator) {
  if (input.confirmed !== true) throw new Error('请先在外部完成退款并核对凭证');
  const reason=text(input.reason,255,'退款原因',true);
  const {result,jobs}=await transaction(async conn=>{
    const {order,product}=await orders.lockOrder(conn,id,operator);
    if (order.status!=='fulfilled') throw new Error('仅已交付订单可办理整单退款');
    // lockOrder 已独占订单，收款流水只读。共享锁允许仅有 SELECT/INSERT 的流水账号核验凭证。
    const [[paid]]=await conn.execute("SELECT amount FROM sales_ledger WHERE order_id=? AND kind='receipt' FOR SHARE",[id]);
    if (!paid || cents(paid.amount)!==cents(order.amount)) throw new Error('原收款流水缺失或金额不符，请先核账');
    await orders.recordEntry(conn,order,'refund',input.amount,input.reference,operator,reason);
    const [cards]=await conn.execute(
      'SELECT c.id,c.app_id FROM order_cards oc JOIN cards c ON c.id=oc.card_id AND c.issued_order_id=oc.order_id ' +
      'WHERE oc.order_id=? AND c.retired_at IS NULL AND c.app_id=? ORDER BY c.id FOR UPDATE',[id,order.app_id]);
    if (cards.length!==order.quantity || product.sold_count<order.quantity) throw new Error('交付或库存记录异常，请核对');
    const jobs=[];
    for (const card of cards) {
      jobs.push(...await retire(conn,card,'refund'));
      await conn.execute(
        "UPDATE license_device_bindings b JOIN licenses l ON l.id=b.license_id SET b.unbound_at=NOW(),b.unbind_reason='refund' " +
        'WHERE l.card_id=? AND b.unbound_at IS NULL',[card.id]);
      await conn.execute("UPDATE licenses SET status='banned',device_id=NULL WHERE card_id=?",[card.id]);
    }
    await conn.execute("UPDATE orders SET status='refunded',refunded_at=NOW() WHERE id=?",[id]);
    await conn.execute('UPDATE products SET sold_count=sold_count-? WHERE id=?',[order.quantity,product.id]);
    return {result:{order_no:order.order_no,revoked:cards.length},jobs};
  });
  webhooks.dispatch(jobs);
  return result;
}

async function replace(id,input,operator) {
  const previous=integer(input.card_id,1,2147483647,'原卡 ID');
  const reason=text(input.reason,255,'补发原因',true);
  const key=requestId(input.request_id);
  const {result,jobs}=await transaction(async conn=>{
    const {order,app}=await orders.lockOrder(conn,id,operator);
    const policy=json(order.policy_snapshot);
    if (order.status!=='fulfilled' || !policy || app.status!=='enabled') throw new Error('订单当前不可补发');
    const [[replay]]=await conn.execute('SELECT * FROM order_replacements WHERE order_id=? AND request_id=?',[id,key]);
    if (replay) {
      if (replay.previous_id!==previous || replay.reason!==reason || replay.operator_id!==operator.id) throw new Error('请求编号已用于其他补发');
      return {result:{card_id:replay.replacement_id,replayed:true},jobs:[]};
    }
    const [[card]]=await conn.execute(
      'SELECT c.*,NOW() AS database_now FROM order_cards oc JOIN cards c ON c.id=oc.card_id AND c.issued_order_id=oc.order_id '+
      'WHERE oc.order_id=? AND c.id=? AND c.app_id=? FOR UPDATE',[id,previous,order.app_id]);
    if (!card || card.retired_at || card.status!=='enabled') throw new Error('仅本订单未作废的启用卡可补发');
    const [[license]]=await conn.execute('SELECT * FROM licenses WHERE card_id=? FOR UPDATE',[card.id]);
    if (card.is_activated) {
      if (!license || license.app_id!==order.app_id || license.status!=='active' ||
          !card.expires_at || card.expires_at<=card.database_now ||
          (license.expires_at && license.expires_at<=card.database_now)) throw new Error('已过期或已停用的授权不能补发');
    } else if (license) throw new Error('原卡激活记录不一致');
    const jobs = await retire(conn,card,'replacement');
    const [code]=await cardService.createCards(order.app_id,1,policy.card_type,policy.unit_price,policy.duration_value,
      '补发 ' + order.order_no,'',app.owner_id,conn,{orderId:id,policy});
    const [[replacement]]=await conn.execute('SELECT id FROM cards WHERE card_hash=? AND issued_order_id=?',[hashCard(code),id]);
    // Preserve the existing license ID, device and transfer history. No new term
    // is granted and the buyer must authenticate with the new code.
    await conn.execute('UPDATE cards SET replacement_for=?,is_activated=?,activated_at=?,expires_at=?,mac=?,activation_ip=? WHERE id=?',
      [card.id,card.is_activated,card.activated_at,card.expires_at,card.mac,card.activation_ip,replacement.id]);
    if (license) await conn.execute('UPDATE licenses SET card_id=? WHERE id=?',[replacement.id,license.id]);
    await conn.execute('INSERT INTO order_cards(order_id,card_id) VALUES(?,?)',[id,replacement.id]);
    await conn.execute(
      'INSERT INTO order_replacements(order_id,previous_id,replacement_id,operator_id,reason,request_id) VALUES (?,?,?,?,?,?)',
      [id,previous,replacement.id,operator.id,reason,key]);
    return {result:{card_id:replacement.id,replayed:false},jobs};
  });
  webhooks.dispatch(jobs);
  return result;
}

async function openCase(id,input,operator) {
  const message=text(input.message,500,'售后说明',true);
  const key=requestId(input.request_id);
  if (!types.includes(input.kind)) throw new Error('售后类型无效');
  return transaction(async conn=>{
    const order=operator ? (await orders.lockOrder(conn,id,operator)).order : await guestOrder(conn,input,true);
    const [[prior]]=await conn.execute('SELECT * FROM order_support WHERE order_id=? AND request_id=?',[order.id,key]);
    if (prior) {
      if (prior.message!==message || prior.kind!==input.kind || prior.created_by!==(operator?.id ?? null)) throw new Error('售后请求编号已使用');
      return {id:prior.id,replayed:true};
    }
    if (['replacement','refund'].includes(input.kind) && order.status!=='fulfilled') throw new Error('补发或退款请在交付后申请');
    const [[active]]=await conn.execute("SELECT id FROM order_support WHERE order_id=? AND status IN ('open','processing') LIMIT 1",[order.id]);
    if (active) throw new Error('已有售后申请正在处理');
    let cursor = 0;
    if (input.kind==='replacement') {
      const [[last]]=await conn.execute(
        'SELECT COALESCE(MAX(id),0) AS latest FROM order_replacements WHERE order_id=?',[order.id]);
      cursor = last.latest;
    }
    const [result]=await conn.execute('INSERT INTO order_support(order_id,kind,message,request_id,created_by,replacement_cursor) VALUES(?,?,?,?,?,?)',
      [order.id,input.kind,message,key,operator?.id ?? null,cursor]);
    return {id:result.insertId,replayed:false};
  });
}

async function reply(id,input,operator) {
  const response=text(input.response,500,'回复',true);
  if (!['processing','resolved','declined'].includes(input.status)) throw new Error('售后状态无效');
  return transaction(async conn=>{
    const [[link]]=await conn.execute('SELECT order_id FROM order_support WHERE id=?',[id]);
    if (!link) throw new Error('售后记录不存在');
    const {order}=await orders.lockOrder(conn,link.order_id,operator);
    const [[ticket]]=await conn.execute('SELECT * FROM order_support WHERE id=? FOR UPDATE',[id]);
    if (!['open','processing'].includes(ticket.status)) throw new Error('售后单已结束');
    if (input.status==='resolved' && ticket.kind==='refund' && order.status!=='refunded') throw new Error('请先登记整单退款');
    if (input.status==='resolved' && ticket.kind==='replacement') {
      const [[issued]] = await conn.execute('SELECT id FROM order_replacements WHERE order_id=? AND id>? LIMIT 1',[order.id,ticket.replacement_cursor]);
      if (!issued) throw new Error('请先完成补发');
    }
    await conn.execute('UPDATE order_support SET status=?,response=?,handled_by=? WHERE id=?',[input.status,response,operator.id,id]);
    return {id,status:input.status};
  });
}

async function cases(filters, page, pageSize, operator) {
  const conditions=['1=1'];
  const values=[];
  if (!operator.is_superuser) {conditions.push('a.owner_id=?');values.push(operator.id);}
  for (const [key,col] of [['app_id','o.app_id'],['order_no','o.order_no'],['status','s.status']]) {
    if (filters[key]) {conditions.push(col+'=?');values.push(filters[key]);}
  }
  const from=' FROM order_support s JOIN orders o ON o.id=s.order_id JOIN apps a ON a.id=o.app_id WHERE '+conditions.join(' AND ');
  const [rows]=await pool.execute('SELECT s.id,s.order_id,o.order_no,o.status AS order_status,a.app_name,s.kind,s.message,s.status,s.response,s.created_by,s.handled_by,s.created_at,s.updated_at'+
    from+' ORDER BY s.id DESC LIMIT ? OFFSET ?',[...values,String(pageSize),String((page-1)*pageSize)]);
  const [[{total}]]=await pool.execute('SELECT COUNT(*) AS total'+from,values);
  return {rows,pagination:{page,pageSize,total}};
}

module.exports={lookup,cancel,refund,replace,openCase,reply,cases};
