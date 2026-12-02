/**
 * 卡密客户端认证服务（核心）
 * 对应 Java 的 ClientAuthService
 */
const pool = require('../config/db');
const crypto = require('crypto');
const { effectiveLimit } = require('../utils/quota');
const semver = require('../utils/semver');
const webhookService = require('./webhookService');
const cardCrypto = require('../utils/cardCrypto');
const offlineAuthService = require('./offlineAuthService');
const licenseService = require('./licenseService');
const { recordCardActivation } = require('../utils/observability');

/** 生成16位加密安全随机Token */
function generateToken() {
  return crypto.randomBytes(16).toString('base64url').slice(0, 16);
}

/** 卡密会话 token 入库前统一做 SHA-256：与 admins.token 同策略，库泄露不再等于会话泄露 */
function hashCardToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

/** 计算到期时间 */
function expireTime(cardType, points, startTime) {
  const start = startTime || new Date();
  switch (cardType) {
    case '小时卡': return new Date(start.getTime() + points * 60 * 60 * 1000);
    case '天卡':   return new Date(start.getTime() + points * 24 * 60 * 60 * 1000);
    case '周卡':   return new Date(start.getTime() + points * 7 * 24 * 60 * 60 * 1000);
    case '月卡':   return new Date(start.getTime() + points * 30 * 24 * 60 * 60 * 1000);
    case '年卡':   return new Date(start.getTime() + points * 365 * 24 * 60 * 60 * 1000);
    default:       return new Date(start.getTime() + points * 24 * 60 * 60 * 1000);
  }
}

/**
 * 卡密登录
 * @param {string} softid - 软件标识
 * @param {string} card - 卡密
 * @param {string} mac - 机器码
 * @param {string} version - 客户端版本号
 * @param {string} ip - 客户端IP
 * @returns {Promise<string>} token
 * @throws {Error} 错误码作为错误消息
 */
async function cardLogin(softid, card, mac, version, ip) {
  // 1. 查应用
  const [apps] = await pool.execute(
    'SELECT id, app_name, force_update, min_supported_version, version, status FROM apps WHERE softid = ?',
    [softid]
  );
  if (apps.length === 0) throw new Error('-1007'); // 应用不存在
  const app = apps[0];
  if (app.status !== 'enabled') throw new Error('-1007');

  // 2. 强制更新检查（SemVer 数值比较，替代字符串 !== 判断）
  //    min_supported_version 优先；未设置时回退到 apps.version 作为最低版本。
  //    客户端版本 >= 最低版本即放行，低于则 -1008 强制更新。
  if (app.force_update === 1 && version) {
    const minVersion = app.min_supported_version || app.version;
    if (semver.lt(version, minVersion)) {
      throw new Error('-1008'); // 客户端版本低于最低支持版本，需强制更新
    }
  }

  // 3. 用事务+行锁处理卡密验证
  // 注意：错误路径只 throw，由统一的 catch 回滚、finally 释放连接，
  // 避免旧实现中「提前 release 后外层 catch 再次 rollback/release 已归还连接」的连接池污染问题
  const conn = await pool.getConnection();
  let activatedPayload = null; // 首激成功后异步推送 webhook（不阻塞登录响应）
  try {
    await conn.beginTransaction();

    // 行锁查卡密（通过 HMAC 哈希查询，不明文查找）
    const [cards] = await conn.execute(
      'SELECT id, app_id, card_ciphertext, status, is_activated, points, card_type, mac, expires_at, token_expires_at, login_count, token, version, owner_id ' +
      'FROM cards WHERE card_hash = ? AND app_id = ? FOR UPDATE',
      [cardCrypto.hashCard(card), app.id]
    );
    if (cards.length === 0) throw new Error('-1004'); // 卡密不存在
    const cardData = cards[0];

    // 检查卡密状态
    if (cardData.status !== 'enabled') throw new Error('-1006'); // 卡密已禁用

    const now = new Date();
    let token;
    let effectiveExpiresAt = cardData.expires_at;

    if (cardData.is_activated === 0) {
      // 首次激活：校验生成者管理员的激活配额（含临时套餐，超管/历史数据不受限）
      if (cardData.owner_id) {
        // FOR UPDATE 锁住 owner 行：并发首激同 owner 的多张卡时在此串行化，
        // 避免「快照读 COUNT 后双双通过配额检查」的竞态
        const [owner] = await conn.execute(
          `SELECT a.is_superuser, a.max_card_activations,
           COALESCE((SELECT SUM(delta) FROM admin_plans p WHERE p.admin_id = a.id AND p.type = 'max_card_activations'
             AND p.effective_at <= NOW() AND (p.expires_at IS NULL OR p.expires_at > NOW())), 0) AS plan_delta
           FROM admins a WHERE a.id = ? FOR UPDATE`,
          [cardData.owner_id]
        );
          if (owner.length > 0 && owner[0].is_superuser !== 1 && owner[0].max_card_activations !== -1) {
            const limit = effectiveLimit(owner[0].max_card_activations, owner[0].plan_delta);
            const [cnt] = await conn.execute(
              'SELECT COUNT(*) as total FROM cards WHERE owner_id = ? AND is_activated = 1',
              [cardData.owner_id]
            );
            if (cnt[0].total >= limit) {
              throw new Error('-1012'); // 管理员激活配额已满
            }
          }
      }
      // 首次激活
      token = generateToken();
      const expiresAt = expireTime(cardData.card_type, cardData.points, now);
      effectiveExpiresAt = expiresAt;
      await conn.execute(
        'UPDATE cards SET is_activated = 1, mac = ?, activation_ip = ?, token = ?, token_expires_at = NOW() + INTERVAL 24 HOUR, ' +
        'activated_at = ?, expires_at = ?, login_count = login_count + 1, ' +
        'last_login_time = ?, last_login_ip = ?, version = version + 1 ' +
        'WHERE id = ?',
        [mac, ip, hashCardToken(token), now, expiresAt, now, ip, cardData.id]
      );
      activatedPayload = { app_id: app.id, card_id: cardData.id, mac, ip, expires_at: expiresAt };
    } else {
      // 再次登录
      // token 或过期时间任一缺失都视为「当前无有效会话」（登出后二者被置 NULL，
      // 旧逻辑会把空值当成未过期，导致同设备拿到 null token、异设备永远 -1011）
      const tokenExpired = !cardData.token || !cardData.token_expires_at
        || new Date(cardData.token_expires_at) < now;

      if (!tokenExpired) {
        // Token 未过期：并发登录限制
        if (cardData.mac && cardData.mac.toLowerCase() === mac.toLowerCase()) {
          // 同设备复登：token 只存哈希无法回传原文，轮换发放新会话（旧 token 立即失效）。
          // 卡已到期同样拒绝（-1005），避免有效会话跨过 expires_at 续命
          if (cardData.expires_at && new Date(cardData.expires_at) < now) {
            throw new Error('-1005'); // 卡密已过期
          }
          token = generateToken();
          await conn.execute(
            'UPDATE cards SET token = ?, token_expires_at = NOW() + INTERVAL 24 HOUR, login_count = login_count + 1, ' +
            'last_login_time = ?, last_login_ip = ?, version = version + 1 ' +
            'WHERE id = ?',
            [hashCardToken(token), now, ip, cardData.id]
          );
          // 各登录分支统一签发有期限的离线凭证。
        } else {
          throw new Error('-1011'); // 卡密已在其他设备登录
        }
      } else {
        // Token 已过期：正常流程
        // 校验机器码
        if (cardData.mac && cardData.mac.toLowerCase() !== mac.toLowerCase()) {
          throw new Error('-1010'); // 机器码不匹配
        }
        // 校验卡密是否过期
        if (cardData.expires_at && new Date(cardData.expires_at) < now) {
          throw new Error('-1005'); // 卡密已过期
        }
        // 生成新 token（24小时有效期）
        token = generateToken();
        await conn.execute(
          'UPDATE cards SET token = ?, token_expires_at = NOW() + INTERVAL 24 HOUR, login_count = login_count + 1, ' +
          'last_login_time = ?, last_login_ip = ?, version = version + 1 ' +
          'WHERE id = ?',
          [hashCardToken(token), now, ip, cardData.id]
        );
      }
    }

    const license = await licenseService.authorizeLogin(conn, {
      ...cardData, is_activated: 1, mac: cardData.is_activated ? cardData.mac : mac,
      expires_at: effectiveExpiresAt
    }, mac);

    // 旧版卡密未配置离线策略时只提供在线授权。离线窗口与卡密到期取较早值。
    const licenseCredential = offlineAuthService.issueCardLicense({
      license_id: String(license.id), app_id: app.id, device_id: mac,
      expires_at: license.expires_at && effectiveExpiresAt
        ? new Date(Math.min(new Date(license.expires_at).getTime(), new Date(effectiveExpiresAt).getTime()))
        : license.expires_at || effectiveExpiresAt
    });

    await conn.commit();
    if (activatedPayload) {
      recordCardActivation();
      webhookService.emit('card.activated', activatedPayload);
    }

    return { token, license: licenseCredential };

  } catch (err) {
    await conn.rollback().catch(() => { /* 回滚失败不掩盖原始错误 */ });
    throw err;
  } finally {
    conn.release();
  }
}

/**
 * 心跳保活：校验有效会话后把 token 有效期延长 24 小时。
 * 会话已过期时返回 -1002，客户端应重新走 /login；卡密已到期返回 -1005。
 * 快路径用单条 UPDATE 完成（校验+续期），未命中再走慢路径区分具体错误码。
 */
async function heartbeat(softid, card, token) {
  if (!token) throw new Error('-1002');
  const cardHash = cardCrypto.hashCard(card);
  const [upd] = await pool.execute(
    'UPDATE cards c JOIN apps a ON c.app_id = a.id ' +
    'JOIN licenses l ON l.card_id = c.id AND l.app_id = c.app_id ' +
    'JOIN license_device_bindings b ON b.license_id = l.id AND b.device_id = c.mac AND b.unbound_at IS NULL ' +
    'LEFT JOIN devices d ON d.device_id = c.mac ' +
    'SET l.last_heartbeat_at = NOW(), c.token_expires_at = NOW() + INTERVAL 24 HOUR ' +
    'WHERE a.softid = ? AND c.card_hash = ? AND c.token = ? AND c.token_expires_at IS NOT NULL ' +
    "AND c.token_expires_at > NOW() AND c.status = 'enabled' AND a.status = 'enabled' " +
    'AND (c.expires_at IS NULL OR c.expires_at > NOW()) ' +
    "AND l.status = 'active' AND (l.expires_at IS NULL OR l.expires_at > NOW()) " +
    'AND l.device_id = c.mac AND COALESCE(d.is_blacklisted, 0) = 0',
    [softid, cardHash, hashCardToken(token)]
  );
  if (upd.affectedRows > 0) return;

  // 慢路径：定位失败原因
  const [rows] = await pool.execute(
    'SELECT c.id, c.token, c.token_expires_at, c.expires_at, c.status, a.status AS app_status, ' +
    '(c.token_expires_at > NOW()) AS session_valid, (c.expires_at > NOW()) AS card_valid, ' +
    "l.id AS license_id, l.status AS license_status, l.expires_at AS license_expires_at, (l.expires_at IS NULL OR l.expires_at > NOW()) AS license_valid, " +
    '(b.id IS NOT NULL AND l.device_id = c.mac) AS binding_valid, COALESCE(d.is_blacklisted, 0) AS device_blacklisted ' +
    'FROM cards c JOIN apps a ON c.app_id = a.id ' +
    'LEFT JOIN licenses l ON l.card_id = c.id AND l.app_id = c.app_id ' +
    'LEFT JOIN license_device_bindings b ON b.license_id = l.id AND b.device_id = c.mac AND b.unbound_at IS NULL ' +
    'LEFT JOIN devices d ON d.device_id = c.mac ' +
    'WHERE a.softid = ? AND c.card_hash = ?',
    [softid, cardHash]
  );
  if (rows.length === 0) throw new Error('-1004');
  const row = rows[0];
  if (row.app_status !== 'enabled') throw new Error('-1007');
  if (row.status !== 'enabled') throw new Error('-1006');
  if (!row.token || row.token !== hashCardToken(token)) throw new Error('-1002');
  if (!row.session_valid) throw new Error('-1002');
  if (row.expires_at && !row.card_valid) throw new Error('-1005');
  assertLicenseSession(row);
  // 同一秒内重复心跳可能没有实际变更。只诊断，不再按 id 无条件续期：
  // 读取后可能发生登出、踢下线或 token 轮换，所有写入必须保留原子校验。
}

/**
 * 卡密登出
 */
async function cardLogout(softid, card, token) {
  const cardHash = cardCrypto.hashCard(card);
  const [rows] = await pool.execute(
    'SELECT c.id, c.token FROM cards c JOIN apps a ON c.app_id = a.id ' +
    'WHERE a.softid = ? AND c.card_hash = ?',
    [softid, cardHash]
  );
  if (rows.length === 0) throw new Error('-1004');
  if (!rows[0].token || rows[0].token !== hashCardToken(token)) throw new Error('-1002');
  // 与登录轮换串行竞争行锁；旧请求不得清除读取之后签发的新会话。
  const [result] = await pool.execute(
    'UPDATE cards SET token = NULL, token_expires_at = NULL WHERE id = ? AND token = ?',
    [rows[0].id, hashCardToken(token)]
  );
  if (result.affectedRows !== 1) throw new Error('-1002');
}

/**
 * 获取卡密到期时间（需登录时返回的 Token，防止无凭据枚举卡密状态）
 */
async function getExpiry(softid, card, token) {
  const cardHash = cardCrypto.hashCard(card);
  const [rows] = await pool.execute(
    'SELECT c.expires_at, c.token, c.status, a.status AS app_status, ' +
    '(c.token_expires_at > NOW()) AS session_valid, (c.expires_at > NOW()) AS card_valid, ' +
    "l.id AS license_id, l.status AS license_status, l.expires_at AS license_expires_at, (l.expires_at IS NULL OR l.expires_at > NOW()) AS license_valid, " +
    '(b.id IS NOT NULL AND l.device_id = c.mac) AS binding_valid, COALESCE(d.is_blacklisted, 0) AS device_blacklisted ' +
    'FROM cards c JOIN apps a ON c.app_id = a.id ' +
    'LEFT JOIN licenses l ON l.card_id = c.id AND l.app_id = c.app_id ' +
    'LEFT JOIN license_device_bindings b ON b.license_id = l.id AND b.device_id = c.mac AND b.unbound_at IS NULL ' +
    'LEFT JOIN devices d ON d.device_id = c.mac ' +
    'WHERE a.softid = ? AND c.card_hash = ? AND c.is_activated = 1',
    [softid, cardHash]
  );
  if (rows.length === 0) throw new Error('-1004');
  if (rows[0].app_status !== 'enabled') throw new Error('-1007');
  if (rows[0].status !== 'enabled') throw new Error('-1006');
  if (!rows[0].token || rows[0].token !== hashCardToken(token) || !rows[0].session_valid) {
    throw new Error('-1002'); // 未登录/Token 无效或过期
  }
  if (rows[0].expires_at && !rows[0].card_valid) throw new Error('-1005');
  assertLicenseSession(rows[0]);
  const expiresAt = rows[0].expires_at && rows[0].license_expires_at
    ? new Date(Math.min(new Date(rows[0].expires_at).getTime(), new Date(rows[0].license_expires_at).getTime()))
    : rows[0].expires_at || rows[0].license_expires_at;
  if (!expiresAt) throw new Error('-1004');
  return expiresAt;
}

function assertLicenseSession(row) {
  if (!row.license_id) throw new Error('-1002');
  if (row.license_status === 'expired' || !row.license_valid) throw new Error('-1005');
  if (row.license_status !== 'active') throw new Error('-1006');
  if (row.device_blacklisted) throw new Error('-1003');
  if (!row.binding_valid) throw new Error('-1002');
}

module.exports = { cardLogin, cardLogout, heartbeat, getExpiry, generateToken, expireTime, hashCardToken };
