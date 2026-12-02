/**
 * Verify every card with the configured pepper before retiring its legacy plaintext.
 * The runner commits this DML and its migration marker in one transaction.
 */
const { hashCard, encryptCard, decryptCard, cardSuffix } = require('../src/utils/cardCrypto');

function recoveryError(id, reason) {
  return new Error(`卡密记录 ID=${id}：${reason}。请核对原 CARD_PEPPER 并从备份恢复该记录后重试迁移。`);
}

module.exports = async function verifyCardStorage(conn) {
  let lastId = 0;
  for (;;) {
    const [rows] = await conn.execute(
      'SELECT id, card, card_hash, card_ciphertext, card_suffix FROM cards WHERE id > ? ORDER BY id LIMIT 250 FOR UPDATE',
      [lastId]
    );
    if (!rows.length) return;
    for (const row of rows) {
      let decoded;
      try {
        decoded = decryptCard(row.card_ciphertext);
      } catch {
        throw recoveryError(row.id, '已有密文无法解密');
      }
      const code = row.card ?? decoded;
      if (!code) throw recoveryError(row.id, '缺少可恢复卡号的明文和密文');
      if (decoded !== null && decoded !== code) throw recoveryError(row.id, '已有密文与明文不一致');
      const hash = hashCard(code);
      const suffix = cardSuffix(code);
      if (row.card_hash !== null && row.card_hash !== hash) throw recoveryError(row.id, '已有摘要与卡号不一致');
      if (row.card_suffix !== null && row.card_suffix !== suffix) throw recoveryError(row.id, '已有尾号与卡号不一致');
      if (row.card === null && row.card_hash === hash && row.card_suffix === suffix && decoded === code) continue;
      const ciphertext = row.card_ciphertext || encryptCard(code);
      if (decryptCard(ciphertext) !== code) throw recoveryError(row.id, '密文校验失败');
      await conn.execute(
        'UPDATE cards SET card_hash = ?, card_ciphertext = ?, card_suffix = ?, card = NULL WHERE id = ?',
        [hash, ciphertext, suffix, row.id]
      );
    }
    lastId = rows[rows.length - 1].id;
  }
};
