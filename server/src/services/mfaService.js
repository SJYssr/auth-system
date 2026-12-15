const crypto = require('node:crypto');
const { TOTP, Secret } = require('otpauth');
const bcrypt = require('bcryptjs');
const pool = require('../config/db');
const { getPepper } = require('../utils/cardCrypto');
const transaction = require('../utils/transaction');
const sessions = require('./adminSessionService');

const required = () => process.env.NODE_ENV === 'production' || process.env.ADMIN_MFA_REQUIRED === 'true';
const hmac = (purpose, value) => crypto.createHmac('sha256', getPepper()).update('admin:' + purpose + '\0' + value).digest('hex');
const context = (admin,ip,ua) => hmac('challenge', JSON.stringify([admin.id,admin.password,ip,ua || '']));
const key = () => Buffer.from(hmac('encryption','TOTP v1'), 'hex');
function seal(id, secret) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  cipher.setAAD(Buffer.from('totp:' + id));
  return Buffer.concat([iv,cipher.update(secret,'ascii'),cipher.final(),cipher.getAuthTag()]).toString('base64');
}
function unseal(id, box) {
  const data = Buffer.from(box,'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm',key(),data.subarray(0,12));
  decipher.setAAD(Buffer.from('totp:' + id));
  decipher.setAuthTag(data.subarray(-16));
  return Buffer.concat([decipher.update(data.subarray(12,-16)),decipher.final()]).toString('ascii');
}
function totp(name,secret) {
  return new TOTP({issuer:'Auth System', label:name, algorithm:'SHA1', digits:6, period:30, secret:Secret.fromBase32(secret)});
}

async function issue(conn, admin, ip, ua, generation, enroll) {
  const token = crypto.randomBytes(32).toString('hex');
  const secret = enroll ? new Secret({size:20}).base32 : null;
  await conn.execute(
    'INSERT INTO mfa_challenges (digest,admin_id,generation,context_hash,secret_box,expires_at) VALUES(?,?,?,?,?,NOW()+INTERVAL 5 MINUTE)',
    [hmac('challenge-token', token),admin.id,generation,context(admin,ip,ua),secret && seal(admin.id,secret)]);
  return {
    mfa_required:true, challenge:token, enroll,
    ...(enroll ? {secret,uri:totp(admin.username,secret).toString()} : {})
  };
}

// Caller holds the admin row lock after password and captcha verification.
async function begin(conn, admin, ip, ua, enroll) {
  const [[factor]] = await conn.execute('SELECT generation FROM admin_factors WHERE admin_id=?',[admin.id]);
  if (!factor && !required() && !enroll) return null;
  return issue(conn,admin,ip,ua,factor?.generation ?? null,!factor);
}

async function complete(token,code,ip,ua) {
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token) || typeof code !== 'string' || code.length>40) return null;
  const hash=hmac('challenge-token',token);
  return transaction(async conn => {
    const [[match]] = await conn.execute('SELECT admin_id FROM mfa_challenges WHERE digest=?',[hash]);
    if (!match) return null;
    const [[admin]] = await conn.execute(
      "SELECT * FROM admins WHERE id=? AND status='enabled' AND (is_superuser=1 OR expires_at IS NULL OR expires_at>NOW()) FOR UPDATE",
      [match.admin_id]);
    if (!admin) return null;
    const [[challenge]]=await conn.execute('SELECT * FROM mfa_challenges WHERE digest=? AND expires_at>NOW() AND attempts<5 FOR UPDATE',[hash]);
    if (!challenge || challenge.context_hash!==context(admin,ip,ua)) return null;
    const [[factor]]=await conn.execute('SELECT * FROM admin_factors WHERE admin_id=? FOR UPDATE',[admin.id]);
    if ((factor?.generation ?? null)!==challenge.generation) return null;
    // Failure returns normally so that the attempt counter commits.
    await conn.execute('UPDATE mfa_challenges SET attempts=attempts+1 WHERE digest=?',[hash]);
    if (factor && !challenge.secret_box && /^[a-f0-9]{20}$/i.test(code)) {
      const [used]=await conn.execute('DELETE FROM mfa_recovery_codes WHERE admin_id=? AND digest=?',
        [admin.id,hmac('recovery',admin.id+':'+code.toLowerCase())]);
      if (!used.affectedRows) return null;
      await conn.execute('DELETE FROM mfa_challenges WHERE admin_id=?',[admin.id]);
      await revokeAll(conn,admin.id);
      await require('./securityJournal').append({actor:admin.id,ip,action:'mfa',phase:'recovery'},conn);
      return issue(conn,admin,ip,ua,factor.generation,true);
    }
    if (!/^\d{6}$/.test(code)) return null;
    const secret = unseal(admin.id,challenge.secret_box || factor.secret_box);
    const timestamp = Date.now();
    const offset = totp(admin.username,secret).validate({token:code, timestamp, window:1});
    if (offset === null) return null;
    const counter = Math.floor(timestamp / 30000) + offset;
    let codes;
    if (challenge.secret_box) {
      const generation = crypto.randomUUID();
      await conn.execute(
        'INSERT INTO admin_factors (admin_id,secret_box,last_counter,generation) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE secret_box=?,last_counter=?,generation=?',
        [admin.id,challenge.secret_box,counter,generation,challenge.secret_box,counter,generation]);
      await revokeAll(conn,admin.id);
      await conn.execute('DELETE FROM mfa_recovery_codes WHERE admin_id=?',[admin.id]);
      codes = Array.from({length:8},()=>crypto.randomBytes(10).toString('hex'));
      for (const c of codes) await conn.execute('INSERT INTO mfa_recovery_codes(admin_id,digest) VALUES(?,?)',[admin.id,hmac('recovery',admin.id+':'+c)]);
    } else {
      if (counter <= factor.last_counter) return null;
      await conn.execute('UPDATE admin_factors SET last_counter=? WHERE admin_id=?',[counter,admin.id]);
    }
    await conn.execute('DELETE FROM mfa_challenges WHERE admin_id=?',[admin.id]);
    const session=await sessions.createSession(admin.id,ip,ua,conn);
    await conn.execute('UPDATE admin_sessions SET mfa_at=NOW() WHERE id=?',[session.session_id]);
    await require('./securityJournal').append({
      actor:admin.id,ip,action:codes ? 'enrollment' : 'login',phase:'success'
    },conn);
    return {token:session.token,admin:{id:admin.id,username:admin.username,is_superuser:admin.is_superuser},recovery_codes:codes};
  });
}

async function revokeAll(conn,id) {
  await conn.execute("UPDATE admin_sessions SET revoked_at=NOW(),revoke_reason='mfa_changed' WHERE admin_id=? AND revoked_at IS NULL",[id]);
}

async function elevate(admin,password,ip) {
  const audit = require('./securityJournal');
  const valid = typeof password === 'string' && password.length>0 && password.length<=256;
  const row = valid && (await pool.execute(
    "SELECT password FROM admins WHERE id=? AND status='enabled'",[admin.id]))[0][0];
  if (!row || !await bcrypt.compare(password,row.password)) {
    await audit.append({actor:admin.id,ip,action:'step-up',phase:'denied'});
    return false;
  }
  return transaction(async conn=>{
    const [updated]=await conn.execute(
      'UPDATE admin_sessions s JOIN admins a ON a.id=s.admin_id SET s.step_up_until=NOW()+INTERVAL 3 MINUTE '+
      "WHERE s.id=? AND s.admin_id=? AND s.revoked_at IS NULL AND a.status='enabled' AND BINARY a.password=? " +
      'AND (a.is_superuser=1 OR a.expires_at IS NULL OR a.expires_at>NOW()) AND s.idle_expires_at>NOW() AND s.absolute_expires_at>NOW()',
      [admin.session_id,admin.id,row.password]);
    const ok = updated.affectedRows===1;
    // Do not grant an elevated session if its proof cannot be persisted.
    await audit.append({actor:admin.id,ip,action:'step-up',phase:ok?'success':'denied'},conn);
    return ok;
  });
}
module.exports = {begin, complete, elevate, required};
