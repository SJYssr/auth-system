const crypto = require('node:crypto');
const transaction = require('../utils/transaction');
const { getPepper } = require('../utils/cardCrypto');
const pool = require('../config/db');

function sign(seq, previous, event) {
  const key = process.env.AUDIT_KEY || getPepper();
  return crypto.createHmac('sha256', key).update('admin-journal-v1\0' + seq + '\0' + previous + '\0' + event).digest('hex');
}

// Only include allowlisted metadata. Neither a request body nor a URL belongs here.
async function append({ actor, ip, action, phase, eventId, status, target }, connection) {
  const event = JSON.stringify({
    at: new Date().toISOString(), actor: actor || null, ip, action, phase, eventId, status, target
  });
  const write = async conn => {
    const [[head]] = await conn.query('SELECT last_seq,last_mac FROM journal_head WHERE singleton=1 FOR UPDATE');
    const seq = Number(head.last_seq) + 1;
    const mac = sign(seq, head.last_mac, event);
    await conn.execute('INSERT INTO security_journal(seq,previous_mac,mac,event_json) VALUES(?,?,?,?)',
      [seq, head.last_mac, mac, event]);
    await conn.execute('UPDATE journal_head SET last_seq=?,last_mac=? WHERE singleton=1', [seq,mac]);
    return { seq, mac };
  };
  return connection ? write(connection) : transaction(write);
}

// Check the exact prefix visible in one consistent snapshot. An externally
// retained checkpoint also detects a rollback of both the journal and its head.
async function verify(checkpoint) {
  if (checkpoint && !/^[1-9]\d*:[a-f0-9]{64}$/.test(checkpoint)) throw new Error('审计锚点格式应为 序号:摘要');
  const conn = await pool.getConnection();
  try {
    await conn.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await conn.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
    const [[head]] = await conn.query('SELECT last_seq,last_mac FROM journal_head WHERE singleton=1');
    let seq = 0;
    let previous = '0'.repeat(64);
    let anchored = !checkpoint;
    for (;;) {
      const [rows] = await conn.execute('SELECT * FROM security_journal WHERE seq>? ORDER BY seq LIMIT 500', [seq]);
      if (!rows.length) break;
      for (const row of rows) {
        seq++;
        if (Number(row.seq)!==seq || row.previous_mac!==previous || sign(seq,previous,row.event_json)!==row.mac) {
          throw new Error('审计链校验失败，序号 ' + seq);
        }
        if (checkpoint === seq + ':' + row.mac) anchored = true;
        previous = row.mac;
      }
    }
    if (!head || seq!==Number(head.last_seq) || previous!==head.last_mac || !anchored) throw new Error('审计链尾或外部锚点不匹配');
    return { verified:seq, checkpoint:seq ? seq + ':' + previous : null };
  } finally {
    await conn.rollback().finally(() => conn.release());
  }
}

const nextAlert = new Map();
function alert(kind, actor, ip) {
  const text = JSON.stringify({ event:kind, actor, ip, at:new Date().toISOString() });
  console.warn('[security]', text);
  const to = process.env.SECURITY_ALERT_EMAIL;
  if (to && Date.now() > (nextAlert.get(kind) || 0)) {
    nextAlert.set(kind, Date.now()+300000);
    require('./mailerService').sendMail({ to, subject:'授权系统安全事件 ' + kind, text })
      .catch(() => console.error('[security] 告警邮件发送失败'));
  }
}

async function login(result, ip) {
  const id = result.admin.id;
  const [[known]] = await pool.execute(
    'SELECT COUNT(*) AS n FROM admin_sessions WHERE admin_id=? AND ip=?',
    [id, ip]);
  if (known.n===1) alert('new_login_ip', id, ip);
  if (result.recovery_codes) alert('factor_enrolled', id, ip);
}

const pending = new Set();
function recordResult(event) {
  const task = append(event).catch(() => alert('audit_result_failed',event.actor,event.ip))
    .finally(() => pending.delete(task));
  pending.add(task);
}
async function drain() {
  await Promise.all([...pending]);
}
module.exports = { append, verify, alert, login, recordResult, drain };
