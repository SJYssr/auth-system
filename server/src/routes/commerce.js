const express = require('express');
const {success,error,paginated,parsePagination} = require('../utils/response');
const {requirePermission} = require('../middleware/rbac');
const {integer} = require('../utils/sales');
const products = require('../services/productService');
const orders = require('../services/orderService');
const service = require('../services/afterSalesService');
const ledger = require('../services/reconciliationService');
const captcha = require('../services/captchaService');
const pool = require('../config/db');
const transaction = require('../utils/transaction');

const admin = express.Router();
const storefront = express.Router();
const orderPermission = permission => requirePermission(() => ['order:view',permission]);
function id(value) {
  if (typeof value!=='string' || !/^[1-9]\d{0,14}$/.test(value)) throw new Error('编号无效');
  return integer(Number(value),1,Number.MAX_SAFE_INTEGER,'编号');
}
function respond(handler) {
  return async (req,res)=>{
    try {
      res.set('Cache-Control','no-store');
      const value = await handler(req);
      if (value?.pagination) {
        const result = paginated(value.rows,value.pagination);
        if (value.totals) result.totals=value.totals;
        return res.json(result);
      }
      return res.json(success(value));
    } catch (err) {
      if (err.constructor!==Error || err.code) {
        console.error('[commerce] 操作失败',req.method,req.route.path,err.code || err.name);
        return res.status(500).json(error('暂时无法处理，请稍后查看订单状态'));
      }
      const denied=err.message.startsWith('无权');
      return res.status(denied ? 403 : 400).json(error(err.message));
    }
  };
}
async function requireCaptcha(input) {
  if (!await captcha.verify(input.captcha_key,input.captcha_code)) throw new Error('图形验证码不正确或已过期');
}

storefront.get('/apps/:id/products',respond(req=>products.storefront(id(req.params.id))));
storefront.post('/orders',respond(async req=>{
  await requireCaptcha(req.body);
  return orders.createOrder(req.body);
}));
storefront.post('/lookup',respond(req=>service.lookup(req.body)));
storefront.post('/cancel',respond(req=>service.cancel(null,req.body)));
storefront.post('/support',respond(async req=>{
  await requireCaptcha(req.body);
  return service.openCase(null,req.body);
}));

admin.post('/products',requirePermission('product:manage'),respond(req=>products.save(null,req.body,req.currentUser)));
admin.put('/products/:id',requirePermission('product:manage'),respond(req=>products.save(id(req.params.id),req.body,req.currentUser)));
admin.post('/orders',orderPermission('order:create'),respond(req=>orders.createOrder(req.body,req.currentUser)));
admin.post('/orders/:id/cancel',orderPermission('order:create'),respond(req=>service.cancel(id(req.params.id),req.body,req.currentUser)));
admin.get('/orders/:id/delivery',orderPermission('card:export'),respond(req=>transaction(async conn=>{
  const {order}=await orders.lockOrder(conn,id(req.params.id),req.currentUser);
  return orders.delivery(conn,order);
})));
admin.post('/orders/:id/refund',orderPermission('order:refund'),respond(req=>service.refund(id(req.params.id),req.body,req.currentUser)));
admin.post('/orders/:id/replace',orderPermission('order:replace'),respond(req=>service.replace(id(req.params.id),req.body,req.currentUser)));
admin.post('/orders/:id/support',orderPermission('order:support'),respond(req=>service.openCase(id(req.params.id),req.body,req.currentUser)));
admin.get('/support',orderPermission('order:support'),respond(req=>{
  const {page,pageSize}=parsePagination(req.query);
  return service.cases(req.query,page,pageSize,req.currentUser);
}));
admin.put('/support/:id',orderPermission('order:support'),respond(req=>service.reply(id(req.params.id),req.body,req.currentUser)));
admin.get('/ledger',orderPermission('order:reconcile'),respond(req=>{
  const {page,pageSize}=parsePagination(req.query);
  return ledger.list(req.query,page,pageSize,req.currentUser);
}));
admin.post('/ledger/:id/check',orderPermission('order:reconcile'),respond(req=>ledger.check(id(req.params.id),req.body,req.currentUser)));
admin.get('/ledger/:id/checks',orderPermission('order:reconcile'),respond(req=>ledger.history(id(req.params.id),req.currentUser)));
admin.get('/cards/:id/renewals',requirePermission('card:view'),respond(async req=>{
  const cardId=id(req.params.id);
  const [[card]]=await pool.execute('SELECT owner_id FROM cards WHERE id=?',[cardId]);
  if (!card || (!req.isSuperuser && card.owner_id!==req.currentUser.id)) throw new Error('无权查看该卡续费记录');
  const [rows]=await pool.execute(
    'SELECT duration_days,previous_expires_at,expires_at,operator_id,remark,created_at FROM card_renewals WHERE card_id=? ORDER BY id DESC',[cardId]);
  return rows;
}));

module.exports={admin,storefront};
