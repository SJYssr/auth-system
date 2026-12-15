const pool = require('../config/db');

// Use a current count after obtaining the inventory / owner lock. The callback must
// have no network side effects. Retry deadlock victims, never an ambiguous commit.
async function transaction(work) {
  for (let attempt = 1; ; attempt++) {
    const conn = await pool.getConnection();
    let committing = false;
    try {
      await conn.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      await conn.beginTransaction();
      const result = await work(conn);
      committing = true;
      await conn.commit();
      return result;
    } catch (err) {
      await conn.rollback().catch(() => {});
      if (committing || err.code !== 'ER_LOCK_DEADLOCK' || attempt >= 3) throw err;
    } finally { conn.release(); }
  }
}

module.exports = transaction;
