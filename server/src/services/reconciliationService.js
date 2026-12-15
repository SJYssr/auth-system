const pool = require('../config/db');
const transaction = require('../utils/transaction');
const {owns,text,cents,money,requestId} = require('../utils/sales');

function date(value) {
  if (typeof value!=='string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
      !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0,10)!==value) {
    throw new Error('日期格式不正确');
  }
  return value;
}

async function list(filters,page,pageSize,operator) {
  const conditions=['1=1'];
  const values=[];
  if (!operator.is_superuser) {conditions.push('a.owner_id=?');values.push(operator.id);}
  for (const [key,col] of [['app_id','o.app_id'],['order_no','o.order_no'],['kind','s.kind'],['reference','s.reference']]) {
    if (filters[key]) {conditions.push(col+'=?');values.push(filters[key]);}
  }
  if (filters.start_date) {conditions.push('s.created_at>=?');values.push(date(filters.start_date));}
  if (filters.end_date) {conditions.push('s.created_at<DATE_ADD(?,INTERVAL 1 DAY)');values.push(date(filters.end_date));}
  if (filters.start_date && filters.end_date && filters.start_date>filters.end_date) throw new Error('开始日期不能晚于结束日期');
  switch (filters.state) {
    case 'pending': conditions.push('c.id IS NULL'); break;
    case 'matched': conditions.push('c.matched=1'); break;
    case 'difference': conditions.push('c.matched=0'); break;
  }
  const from=' FROM sales_ledger s JOIN orders o ON o.id=s.order_id JOIN apps a ON o.app_id=a.id '+
    'LEFT JOIN ledger_checks c ON c.id=(SELECT MAX(h.id) FROM ledger_checks h WHERE h.ledger_id=s.id) WHERE '+conditions.join(' AND ');
  const [rows]=await pool.execute(
    'SELECT s.id,s.order_id,o.order_no,o.app_id,a.app_name,s.kind,s.reference,s.amount,s.note,s.operator_id,s.created_at,'+
    'c.observed_amount,c.observed_reference,c.matched,c.note AS check_note,c.operator_id AS checked_by,c.created_at AS checked_at' +
    from+' ORDER BY s.id DESC LIMIT ? OFFSET ?',[...values,String(pageSize),String((page-1)*pageSize)]);
  const [[totals]]=await pool.execute(
    "SELECT COUNT(*) AS total,COALESCE(SUM(IF(s.kind='receipt',s.amount,0)),0) AS receipts,"+
    "COALESCE(SUM(IF(s.kind='refund',s.amount,0)),0) AS refunds,COALESCE(SUM(IF(s.kind='refund',-s.amount,s.amount)),0) AS net,"+
    'COALESCE(SUM(c.matched IS NULL),0) AS pending,COALESCE(SUM(c.matched=0),0) AS differences'+from,values);
  return {rows,pagination:{page,pageSize,total:totals.total},totals};
}

async function check(id,input,operator) {
  const key=requestId(input.request_id);
  const ref = input.missing===true ? null : text(input.reference,100,'外部凭证号',true);
  const amount = input.missing===true ? null : money(cents(input.amount));
  return transaction(async conn=>{
    const [[record]]=await conn.execute(
      'SELECT s.id,s.amount,s.reference,a.owner_id FROM sales_ledger s JOIN orders o ON o.id=s.order_id '+
      'JOIN apps a ON a.id=o.app_id WHERE s.id=? FOR UPDATE OF o,a FOR SHARE OF s',[id]);
    owns(record,operator);
    const matched=ref===record.reference && amount!==null && cents(record.amount)===cents(amount);
    const note=text(input.note ?? '',255,'核对说明',!matched);
    const [[prior]]=await conn.execute('SELECT * FROM ledger_checks WHERE ledger_id=? AND request_id=?',[id,key]);
    if (prior) {
      if (prior.observed_reference!==ref || prior.observed_amount!==amount || prior.note!==note || prior.operator_id!==operator.id) {
        throw new Error('核对请求编号已使用');
      }
      return {id:prior.id,matched,replayed:true};
    }
    const [result]=await conn.execute(
      'INSERT INTO ledger_checks(ledger_id,request_id,observed_amount,observed_reference,matched,note,operator_id) VALUES (?,?,?,?,?,?,?)',
      [id,key,amount,ref,Number(matched),note,operator.id]);
    return {id:result.insertId,matched,replayed:false};
  });
}

async function history(id,operator) {
  const [[entry]]=await pool.execute(
    'SELECT a.owner_id FROM sales_ledger s JOIN orders o ON o.id=s.order_id JOIN apps a ON o.app_id=a.id WHERE s.id=?',[id]);
  owns(entry,operator);
  const [rows]=await pool.execute(
    'SELECT id,observed_amount,observed_reference,matched,note,operator_id,created_at FROM ledger_checks WHERE ledger_id=? ORDER BY id DESC',[id]);
  return rows;
}

module.exports={list,check,history};
