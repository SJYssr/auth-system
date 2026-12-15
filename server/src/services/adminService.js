/**
 * 管理员账户服务（改密 / 超管管理管理员 / 额度套餐体系）
 */
const pool = require('../config/db');
const bcrypt = require('bcryptjs');
const adminSessionService = require('./adminSessionService');
const { effectiveLimit } = require('../utils/quota');

/** 新建普通管理员的默认配额 */
const DEFAULT_MAX_APPS = 2;
const DEFAULT_MAX_CARD_ACTIVATIONS = 5;

/** 校验配额数值：必须为 >= -1 的整数（-1 表示不限） */
function parseQuota(value, label) {
  if (value === undefined || value === null || value === '') return null;
  const n = parseInt(value, 10);
  if (isNaN(n) || n < -1) throw new Error(`${label}必须为 >= -1 的整数`);
  return n;
}

/** 修改自己的密码：校验旧密码 + BCrypt 写入新密码 */
async function changePassword(adminId, oldPassword, newPassword) {
  const [rows] = await pool.execute('SELECT password FROM admins WHERE id = ?', [adminId]);
  if (rows.length === 0) throw new Error('账号不存在');
  const stored = rows[0].password;
  let match = false;
  if (stored.startsWith('$2a$') || stored.startsWith('$2b$')) {
    match = await bcrypt.compare(oldPassword || '', stored);
  }
  if (!match) throw new Error('旧密码不正确');
  const hash = await bcrypt.hash(newPassword, 10);
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [result] = await conn.execute(
      'UPDATE admins SET password = ?, token = NULL WHERE id = ? AND BINARY password = ?',
      [hash, adminId, stored]
    );
    if (result.affectedRows !== 1) throw new Error('旧密码不正确');
    await adminSessionService.revokeAllSessions(adminId, null, conn);
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

/**
 * 计算有效额度 = 基础上限 + 有效期内临时额度总和
 * @param {number} adminId
 * @param {string} type - 'max_apps' | 'max_card_activations'
 * @param {object} [conn] - 可传入事务连接，与后续业务写入组成同一事务
 * @returns {Promise<number>} -1 表示不限
 */
async function getEffectiveLimit(adminId, type, conn = pool) {
  const [rows] = await conn.execute(
    `SELECT a.is_superuser, a.${type} AS base,
     COALESCE((SELECT SUM(delta) FROM admin_plans p
       WHERE p.admin_id = a.id AND p.type = ?
         AND p.effective_at <= NOW()
         AND (p.expires_at IS NULL OR p.expires_at > NOW())), 0) AS extra
     FROM admins a WHERE a.id = ?`,
    [type, adminId]
  );
  if (rows.length === 0) throw new Error('管理员不存在');
  if (rows[0].is_superuser === 1) return -1;
  if (rows[0].base === -1) return -1;
  return effectiveLimit(rows[0].base, rows[0].extra);
}

/** 管理员列表（不含密码/token，附带已用配额 + 有效额度 + 套餐数） */
async function getList(adminId = null) {
  const [rows] = await pool.execute(
    `SELECT a.id, a.username, a.email, a.is_superuser, a.status, a.last_login, a.expires_at,
      a.max_apps, a.max_card_activations, a.created_at,
      COALESCE((SELECT COUNT(*) FROM apps ap WHERE ap.owner_id = a.id), 0) AS apps_used,
      COALESCE((SELECT COUNT(*) FROM cards c WHERE c.owner_id = a.id AND c.retired_at IS NULL AND c.is_activated = 1), 0) AS activated_used,
      (SELECT COUNT(*) FROM cards c WHERE c.owner_id=a.id AND c.retired_at IS NULL
        AND c.is_activated=0 AND c.quota_reserved=1) AS reserved_cards,
      (SELECT COALESCE(SUM(o.quantity),0) FROM orders o JOIN apps ap ON ap.id=o.app_id
        WHERE ap.owner_id=a.id AND o.status='pending' AND o.reserved_until>NOW()) AS reserved_orders,
      COALESCE((SELECT SUM(delta) FROM admin_plans p WHERE p.admin_id = a.id AND p.type = 'max_apps'
        AND p.effective_at <= NOW() AND (p.expires_at IS NULL OR p.expires_at > NOW())), 0) AS apps_plan_delta,
      COALESCE((SELECT SUM(delta) FROM admin_plans p WHERE p.admin_id = a.id AND p.type = 'max_card_activations'
        AND p.effective_at <= NOW() AND (p.expires_at IS NULL OR p.expires_at > NOW())), 0) AS activations_plan_delta,
      (SELECT COUNT(*) FROM admin_plans p WHERE p.admin_id = a.id
        AND p.effective_at <= NOW() AND (p.expires_at IS NULL OR p.expires_at > NOW())) AS active_plans_count
     FROM admins a ${adminId === null ? '' : 'WHERE a.id = ?'} ORDER BY a.id`,
    adminId === null ? [] : [adminId]
  );
  rows.forEach(r => {
    r.reserved_orders = Number(r.reserved_orders);
    r.activation_capacity_used = Number(r.activated_used) + Number(r.reserved_cards) + r.reserved_orders;
    r.effective_max_apps = r.max_apps === -1 ? -1 : effectiveLimit(r.max_apps, r.apps_plan_delta);
    r.effective_max_card_activations = r.max_card_activations === -1 ? -1 : effectiveLimit(r.max_card_activations, r.activations_plan_delta);
  });
  return rows;
}

/** 创建管理员（仅超管调用；普通管理员默认 2 应用 / 5 激活） */
async function create({ username, email, password, is_superuser, expires_at, max_apps, max_card_activations }) {
  if (is_superuser !== undefined && ![true, false, 1, 0, '1', '0', 'true', 'false'].includes(is_superuser)) {
    throw new Error('管理员类型无效');
  }
  const isSuperuser = [true, 1, '1', 'true'].includes(is_superuser);
  const quotaApps = parseQuota(max_apps, '软件上限');
  const quotaCards = parseQuota(max_card_activations, '激活上限');
  const hash = await bcrypt.hash(password, 10);
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [result] = await conn.execute(
      'INSERT INTO admins (username, email, password, is_superuser, status, expires_at, max_apps, max_card_activations) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [username, email, hash, isSuperuser ? 1 : 0, 'enabled',
       expires_at || null,
       isSuperuser ? -1 : (quotaApps !== null ? quotaApps : DEFAULT_MAX_APPS),
       isSuperuser ? -1 : (quotaCards !== null ? quotaCards : DEFAULT_MAX_CARD_ACTIVATIONS)]
    );
    if (!isSuperuser) {
      const [assigned] = await conn.execute(
        "INSERT INTO admin_roles (admin_id, role_id) SELECT ?, id FROM roles WHERE name = 'publisher'",
        [result.insertId]
      );
      if (assigned.affectedRows !== 1) throw new Error('缺少发行商角色');
    }
    await conn.commit();
    return { id: result.insertId };
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

// 删除和禁用采用同一锁顺序，确保相互操作的超管中至少保留一个启用账户。
async function lockAdminChange(conn, targetId, operatorId, action) {
  const [activeSuperusers] = await conn.execute(
    "SELECT id FROM admins WHERE is_superuser = 1 AND status = 'enabled' ORDER BY id FOR UPDATE"
  );
  if (!activeSuperusers.some(row => row.id === operatorId)) throw new Error('操作账号已失效');
  if (action !== '启用' && activeSuperusers.length === 1 && activeSuperusers[0].id === targetId) {
    throw new Error(`不能${action}最后一个超级管理员`);
  }
  const [rows] = await conn.execute('SELECT id FROM admins WHERE id = ? FOR UPDATE', [targetId]);
  if (!rows.length) throw new Error('管理员不存在');
}

/** 删除管理员（仅超管调用）：不可删自己；不可删最后一个启用状态的超管。
 *  名下 apps/cards 事务内转移给操作者（超管），避免 owner_id 悬空成为
 *  「所有普管都看不到、配额校验也跳过」的数据死区；其额度套餐一并删除。 */
async function remove(targetId, operatorId) {
  if (targetId === operatorId) throw new Error('不能删除自己的账号');
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await lockAdminChange(conn, targetId, operatorId, '删除');
    await conn.execute('UPDATE apps SET owner_id = ? WHERE owner_id = ?', [operatorId, targetId]);
    await conn.execute('UPDATE cards SET owner_id = ? WHERE owner_id = ?', [operatorId, targetId]);
    await conn.execute('DELETE FROM admin_plans WHERE admin_id = ?', [targetId]);
    await conn.execute('DELETE FROM admins WHERE id = ?', [targetId]);
    await conn.commit();
  } catch (err) {
    await conn.rollback().catch(() => { /* 回滚失败不掩盖原始错误 */ });
    throw err;
  } finally {
    conn.release();
  }
}

/** 启用/禁用管理员（仅超管调用） */
async function setStatus(targetId, status, operatorId) {
  if (!['enabled', 'disabled'].includes(status)) throw new Error('状态不合法');
  if (targetId === operatorId && status === 'disabled') throw new Error('不能禁用自己的账号');
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await lockAdminChange(conn, targetId, operatorId, status === 'enabled' ? '启用' : '禁用');
    await conn.execute('UPDATE admins SET status = ? WHERE id = ?', [status, targetId]);
    if (status === 'disabled') await adminSessionService.revokeAllSessions(targetId, null, conn);
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

/** 更新管理员基础配额限制（仅超管调用） */
async function updateLimits(targetId, { expires_at, max_apps, max_card_activations }) {
  const fields = [];
  const values = [];
  const quotaApps = parseQuota(max_apps, '软件上限');
  const quotaCards = parseQuota(max_card_activations, '激活上限');
  if (expires_at !== undefined) {
    fields.push('expires_at = ?');
    values.push(expires_at || null);
  }
  if (quotaApps !== null) {
    fields.push('max_apps = ?');
    values.push(quotaApps);
  }
  if (quotaCards !== null) {
    fields.push('max_card_activations = ?');
    values.push(quotaCards);
  }
  if (fields.length === 0) return;
  values.push(targetId);
  await pool.execute(`UPDATE admins SET ${fields.join(', ')} WHERE id = ?`, values);
}

/**
 * 发放临时额度套餐（仅超管调用）
 * @param {object} params
 * @param {number} params.adminId - 目标管理员ID
 * @param {string} params.type - 'max_apps' | 'max_card_activations'
 * @param {number} params.delta - 增减量（正数=增加）
 * @param {number|null} params.durationDays - 有效天数，null=永久
 * @param {string} params.source - 来源标识
 * @param {string} params.remark - 备注
 * @param {number} params.createdBy - 操作人ID
 */
async function grantPlan({ adminId, type, delta, durationDays, source, remark, createdBy }) {
  if (!['max_apps', 'max_card_activations'].includes(type)) {
    throw new Error('配额类型不合法');
  }
  delta = parseInt(delta);
  if (isNaN(delta) || delta === 0) throw new Error('增减量必须为非零整数');
  // 目标管理员必须存在，否则套餐会静默写入死数据
  const [target] = await pool.execute('SELECT id FROM admins WHERE id = ?', [adminId]);
  if (target.length === 0) throw new Error('管理员不存在');

  let expiresAt = null;
  if (durationDays && parseInt(durationDays) > 0) {
    const d = new Date();
    d.setDate(d.getDate() + parseInt(durationDays));
    expiresAt = d;
  }

  const [result] = await pool.execute(
    `INSERT INTO admin_plans (admin_id, type, delta, effective_at, expires_at, source, remark, created_by)
     VALUES (?, ?, ?, NOW(), ?, ?, ?, ?)`,
    [adminId, type, delta, expiresAt, source || 'admin_grant', remark || null, createdBy]
  );
  return { id: result.insertId, expires_at: expiresAt };
}

/**
 * 获取管理员的额度套餐列表（含已过期的，用于历史查看）
 */
async function getPlans(adminId) {
  const [rows] = await pool.execute(
    `SELECT p.*, a.username AS created_by_name
     FROM admin_plans p
     LEFT JOIN admins a ON p.created_by = a.id
     WHERE p.admin_id = ?
     ORDER BY p.created_at DESC`,
    [adminId]
  );
  return rows;
}

/**
 * 续期管理员账号（叠加延长到期时间）
 * @param {number} adminId - 目标管理员ID
 * @param {number} durationDays - 延长天数
 * @param {number} createdBy - 操作人ID
 * @param {string} remark - 备注
 */
async function renewSubscription(adminId, durationDays, createdBy, remark = '', request) {
  const sales = require('../utils/sales');
  const days = sales.integer(durationDays, 1, 3650, '续期天数');
  const id = sales.requestId(request);
  const note = sales.text(remark, 255, '备注');
  return require('../utils/transaction')(async conn => {
    const [[row]] = await conn.execute('SELECT is_superuser, expires_at FROM admins WHERE id=? FOR UPDATE', [adminId]);
    if (!row) throw new Error('管理员不存在');
    if (row.is_superuser) throw new Error('超级管理员无需续期');
    const [[prior]] = await conn.execute('SELECT * FROM subscription_renewals WHERE admin_id=? AND request_id=?', [adminId, id]);
    if (prior) {
      if (prior.duration_days !== days || prior.remark !== note || prior.operator_id !== createdBy) throw new Error('同一续期请求编号不能更改内容');
      return { expires_at: prior.expires_at, replayed: true };
    }
    await conn.execute(
      'UPDATE admins SET expires_at=DATE_ADD(GREATEST(NOW(), COALESCE(expires_at,NOW())),INTERVAL ? DAY) WHERE id=?',
      [days, adminId]);
    const [[current]] = await conn.execute('SELECT expires_at FROM admins WHERE id=?', [adminId]);
    await conn.execute('INSERT INTO subscription_renewals (admin_id,operator_id,request_id,duration_days,previous_expires_at,expires_at,remark) VALUES (?,?,?,?,?,?,?)',
      [adminId, createdBy, id, days, row.expires_at, current.expires_at, note]);
    return { expires_at: current.expires_at, replayed: false };
  });
}

async function isExpired(adminId) {
  const [rows] = await pool.execute('SELECT expires_at FROM admins WHERE id = ?', [adminId]);
  if (rows.length === 0) return true;
  if (!rows[0].expires_at) return false;
  return new Date(rows[0].expires_at) < new Date();
}

/** 检查是否超过最大软件数量（超管不受限；使用有效额度 = 基础 + 临时套餐）。
 *  conn 传入事务连接时，COUNT ... FOR UPDATE 会在 owner 索引区间加锁，
 *  与同事务内的 INSERT 组成串行化，消除「并发创建超限」竞态 */
async function checkAppLimit(adminId, conn = pool) {
  const limit = await getEffectiveLimit(adminId, 'max_apps', conn);
  if (limit === -1) return;
  const [count] = await conn.execute(
    'SELECT COUNT(*) as total FROM apps WHERE owner_id = ? FOR UPDATE',
    [adminId]
  );
  if (count[0].total >= limit) throw new Error(`已达到最大软件数量限制（${limit}个）`);
}

module.exports = {
  changePassword, getList, create, remove, setStatus, updateLimits,
  isExpired, checkAppLimit,
  getEffectiveLimit, grantPlan, getPlans, renewSubscription,
  DEFAULT_MAX_APPS, DEFAULT_MAX_CARD_ACTIVATIONS
};
