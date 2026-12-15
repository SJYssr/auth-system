const crypto = require('node:crypto');
const { hashCard, decryptCard, encryptCard } = require('./cardCrypto');

function mismatch() {
  return new Error('CARD_PEPPER 与当前数据库不匹配或密钥校验记录损坏，请从独立保管处恢复原密钥和对应备份');
}

async function checkExistingCard(conn) {
  const [[row]] = await conn.execute('SELECT card_ciphertext, card_hash FROM cards WHERE card_ciphertext IS NOT NULL LIMIT 1');
  if (!row) {
    const [[invalid]] = await conn.execute('SELECT id FROM cards WHERE card_hash IS NOT NULL AND card IS NULL LIMIT 1');
    if (invalid) throw mismatch();
    return;
  }
  try {
    const code = decryptCard(row.card_ciphertext);
    if (!code || hashCard(code) !== row.card_hash) throw mismatch();
  } catch { throw mismatch(); }
}

async function initializeKey(conn) {
  await checkExistingCard(conn);
  const challenge = crypto.randomBytes(32).toString('hex');
  await conn.execute(
    "INSERT INTO storage_key_checks (purpose,challenge,ciphertext) VALUES ('cards',?,?) ON DUPLICATE KEY UPDATE purpose=purpose",
    [challenge, encryptCard(challenge)]
  );
  await checkKey(conn);
}

async function checkKey(conn) {
  const [[row]] = await conn.execute("SELECT challenge,ciphertext FROM storage_key_checks WHERE purpose='cards'");
  try {
    if (!row || !row.challenge || decryptCard(row.ciphertext) !== row.challenge) throw mismatch();
  } catch { throw mismatch(); }
}

module.exports = { checkKey, initializeKey, checkExistingCard };
