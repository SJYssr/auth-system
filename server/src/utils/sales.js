const crypto = require('node:crypto');
const { effectiveLimit } = require('./quota');

const types = new Map([['hours','小时卡'], ['days','天卡'], ['weeks','周卡'], ['months','月卡'], ['years','年卡']]);
const maxUnits = { hours: 876000, days: 36500, weeks: 5214, months: 1200, years: 100 };
function integer(value, min, max, label) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(label + '必须是' + min + '至' + max + '之间的整数');
  return value;
}
function text(value, length, label, required = false) {
  if (typeof value !== 'string' || value.length > length || (required && !value.trim())) throw new Error(label + '格式不正确');
  return value.trim();
}
function requestId(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{8,64}$/.test(value)) throw new Error('请求编号格式不正确');
  return value;
}
function digest(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
function cents(value) {
  if (!['number', 'string'].includes(typeof value) || !/^(0|[1-9]\d{0,7})(\.\d{1,2})?$/.test(String(value))) throw new Error('金额格式不正确');
  const [whole, part = ''] = String(value).split('.');
  return Number(whole) * 100 + Number(part.padEnd(2, '0'));
}
function money(value) {
  integer(value, 0, 9999999999, '金额（分）');
  return Math.trunc(value / 100) + '.' + String(value % 100).padStart(2, '0');
}
const json = value => typeof value === 'string' ? JSON.parse(value) : value;
function snapshot(product, plan) {
  if (!plan || plan.app_id !== product.app_id || plan.status !== 'enabled') throw new Error('授权方案不存在或已停用');
  const features = json(plan.features);
  const type = types.get(plan.duration_type);
  if (!type || plan.device_limit !== 1 || plan.concurrent_limit !== 1 || plan.offline_days !== 0 ||
      (features != null && (!Array.isArray(features) || features.length))) {
    throw new Error('仅支持单设备在线限时授权');
  }
  return {
    product_name:product.name, unit_price:money(cents(product.price)),
    description:product.description || '', contact:product.contact || '', refund_policy:product.refund_policy || '',
    plan_id: plan.id, plan_name: plan.name, card_type: type,
    duration_type: plan.duration_type, duration_value: integer(plan.duration_value, 1, maxUnits[plan.duration_type], '期限'),
    renewable: integer(plan.renewable, 0, 1, '续费开关'), transfer_limit: integer(plan.transfer_limit, 0, 10000, '换绑上限'),
    device_limit: 1, concurrent_limit: 1, offline_days: 0, features: []
  };
}

function owns(app, operator) {
  if (!app || !operator || (operator.is_superuser !== 1 && app.owner_id !== operator.id)) throw new Error('无权操作该应用');
}

async function reserveCapacity(conn, ownerId, quantity, legacyActivation = false) {
  if (!ownerId) return;
  const [[owner]] = await conn.execute(
    'SELECT is_superuser,status,max_card_activations,expires_at IS NOT NULL AND expires_at<=NOW() AS expired FROM admins WHERE id=? FOR UPDATE',
    [ownerId]
  );
  if (!owner || (!legacyActivation && (owner.status !== 'enabled' || (!owner.is_superuser && owner.expired)))) {
    throw new Error(legacyActivation ? '-1012' : '发行商账号不可用');
  }
  if (owner.is_superuser || owner.max_card_activations === -1) return;
  const [[row]] = await conn.execute(
    "SELECT (SELECT COALESCE(SUM(delta),0) FROM admin_plans WHERE admin_id=? AND type='max_card_activations' " +
    'AND effective_at<=NOW() AND (expires_at IS NULL OR expires_at>NOW())) AS extra, ' +
    '(SELECT COUNT(*) FROM cards WHERE owner_id=? AND retired_at IS NULL AND (is_activated=1 OR quota_reserved=1)) AS used, ' +
    '(SELECT COALESCE(SUM(o.quantity),0) FROM orders o JOIN apps a ON a.id=o.app_id WHERE a.owner_id=? ' +
    "AND o.status='pending' AND o.reserved_until>NOW()) AS held", [ownerId, ownerId, ownerId]
  );
  if (Number(row.used) + Number(row.held) + quantity > effectiveLimit(owner.max_card_activations, row.extra)) {
    throw new Error(legacyActivation ? '-1012' : '可用激活额度不足，已扣除待付款预留和已发卡额度');
  }
}

module.exports = { types, maxUnits, integer, text, requestId, digest, cents, money, json, snapshot, owns, reserveCapacity };
