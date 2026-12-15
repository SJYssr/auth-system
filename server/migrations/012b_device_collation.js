// Old cards.mac can inherit utf8mb4_unicode_ci, while 007 uses the server's
// utf8mb4 default. Match the actual target column before 013 joins the two.
module.exports = async function alignDevices(conn) {
  const [[card], [license]] = await Promise.all(['cards', 'licenses'].map(async table => {
    const [rows] = await conn.execute(
      'SELECT COLLATION_NAME AS collationName FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME=?',
      [table, table === 'cards' ? 'mac' : 'device_id']
    );
    return rows;
  }));
  if (!card || !license || !/^utf8mb4_[a-z0-9_]+$/.test(license.collationName)) throw new Error('请核对设备字段和字符集');
  const [[invalid]] = await conn.execute('SELECT id FROM cards WHERE is_activated=1 AND CHAR_LENGTH(mac)>128 LIMIT 1');
  if (invalid) throw new Error('设备标识超过授权字段长度，请先核对卡密记录 ID=' + invalid.id);
  if (card.collationName !== license.collationName) {
    await conn.query('ALTER TABLE cards MODIFY mac VARCHAR(255) CHARACTER SET utf8mb4 COLLATE ' + license.collationName + ' NULL');
  }
};
