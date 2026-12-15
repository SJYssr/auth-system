const pool = require('../config/db');
const transaction = require('../utils/transaction');
const {integer, text, cents, money, snapshot, digest, owns} = require('../utils/sales');
const {held} = require('./orderService');

// Always derive immutable app ownership from the current product on edits.
async function save(id, input, operator) {
  return transaction(async conn => {
    const current = id && (await conn.execute(
      'SELECT * FROM products WHERE id=? FOR UPDATE',[id]))[0][0];
    if (id && !current) throw new Error('商品不存在');
    const data = {...current,...input};
    const appId = integer(data.app_id,1,2147483647,'应用 ID');
    if (id && appId !== current.app_id) throw new Error('商品不能转移到其他应用');
    const [[app]] = await conn.execute('SELECT owner_id,status FROM apps WHERE id=? FOR UPDATE',[appId]);
    owns(app,operator);
    const planId = integer(data.plan_id,1,2147483647,'方案 ID');
    const [[plan]] = await conn.execute('SELECT * FROM license_plans WHERE id=? FOR SHARE',[planId]);
    if (!plan || plan.app_id!==appId) throw new Error('请选择当前应用的授权方案');
    const name = text(data.name,100,'商品名',true);
    const price = money(cents(data.price));
    if (!cents(price)) throw new Error('销售单价必须大于 0');
    const stock = integer(data.stock ?? -1,-1,2147483647,'库存');
    const status = data.status ?? 'inactive';
    if (!['active','inactive'].includes(status)) throw new Error('商品状态无效');
    const published = integer(data.published ?? 0,0,1,'公开状态');
    const contact = text(data.contact ?? '',160,'服务联系方式',!!published);
    const policy = text(data.refund_policy ?? '',1000,'售后条款',!!published);
    if (status==='active') {
      snapshot({app_id:appId,name,price},plan);
      if (app.status!=='enabled') throw new Error('请先启用应用');
    }
    const values = [appId,planId,name,text(data.description ?? '',1000,'说明'),price,stock,status,
      integer(data.sort_order ?? 0,0,100000,'排序'),published,contact,policy];
    if (current) {
      const [[counts]] = await conn.execute('SELECT ' + held + ' AS reserved FROM products p WHERE p.id=?',[id]);
      if (stock!==-1 && stock < current.sold_count + Number(counts.reserved)) throw new Error('库存不能小于已售与预留数量之和');
      await conn.execute('UPDATE products SET app_id=?,plan_id=?,name=?,description=?,price=?,stock=?,status=?,sort_order=?,published=?,contact=?,refund_policy=? WHERE id=?',
        [...values,id]);
      return {id};
    }
    const [result] = await conn.execute(
      'INSERT INTO products(app_id,plan_id,name,description,price,stock,status,sort_order,published,contact,refund_policy) VALUES (?,?,?,?,?,?,?,?,?,?,?)',values);
    return {id:result.insertId};
  });
}

async function storefront(appId) {
  const [rows] = await pool.execute(
    'SELECT p.id AS product_id,p.name AS product_name,p.description,p.contact,p.refund_policy,p.price,p.stock,p.sold_count,' +
    held + ' AS reserved,l.* FROM products p JOIN license_plans l ON l.id=p.plan_id AND l.app_id=p.app_id ' +
    'JOIN apps a ON a.id=p.app_id LEFT JOIN admins u ON u.id=a.owner_id ' +
    "WHERE p.app_id=? AND p.status='active' AND p.published=1 AND p.price>0 AND l.status='enabled' AND a.status='enabled' " +
    "AND (a.owner_id IS NULL OR (u.status='enabled' AND (u.is_superuser=1 OR u.expires_at IS NULL OR u.expires_at>NOW()))) " +
    'ORDER BY p.sort_order,p.id DESC LIMIT 100',[appId]);
  const items=[];
  for (const row of rows) {
    const product = {...row,id:row.product_id,name:row.product_name};
    try {
      const terms=snapshot(product,row);
      const remaining=row.stock===-1 ? null : Math.max(0,row.stock-row.sold_count-Number(row.reserved));
      items.push({id:row.product_id,terms,available:remaining===null ? 10 : Math.min(10,remaining),quote:digest(terms)});
    } catch {
      // A legacy unsupported plan cannot be sold.
      console.warn('跳过无效上架商品',row.product_id);
    }
  }
  return items;
}

module.exports = {save,storefront};
