const { hashCard } = require('../src/utils/cardCrypto');

module.exports = async function redactCardRecords(conn) {
  // 旧版踢线日志会记录整卡，旧编辑表单会把整卡提交到审计的 request_data。
  await conn.execute(`
    UPDATE logs
    SET target_name = CASE
          WHEN target_name IS NULL THEN NULL
          WHEN CHAR_LENGTH(target_name) <= 4 THEN '****'
          ELSE CONCAT('****', RIGHT(target_name, 4))
        END,
        description = CASE WHEN action = 'kick_session' THEN '踢下线卡密的在线会话' ELSE description END,
        request_data = CASE
          WHEN request_data IS NULL THEN NULL
          WHEN JSON_VALID(request_data) THEN JSON_REMOVE(request_data, '$.card', '$.Card')
          ELSE NULL
        END
    WHERE module = 'cards' AND target_type = 'card' AND action IN ('kick_session', 'update', 'delete')
  `);

  // 兼顾成功记录与待重试事件。即使原卡已被删除，事件也保留其时间、应用和其他数据。
  let cursor = '0';
  for (;;) {
    const [rows] = await conn.execute(`
      SELECT CAST(d.id AS CHAR) AS id, d.payload, d.status, w.app_id
      FROM webhook_deliveries d JOIN webhooks w ON w.id = d.webhook_id
      WHERE d.id > ? AND d.event IN ('card.activated', 'card.disabled', 'card.enabled', 'card.deleted')
      ORDER BY d.id LIMIT 250 FOR UPDATE OF d`, [cursor]);
    if (!rows.length) return;
    for (const row of rows) {
      let body;
      try { body = JSON.parse(row.payload); } catch {
        throw new Error(`Webhook 投递 ID=${row.id} 的历史正文不是有效 JSON，请核对该记录后重试迁移`);
      }
      if (!body?.data || !Object.hasOwn(body.data, 'card')) continue;
      const code = body.data.card;
      delete body.data.card;
      if (typeof code === 'string' && code.length) {
        const [cards] = await conn.execute('SELECT id FROM cards WHERE app_id = ? AND card_hash = ? LIMIT 2', [row.app_id, hashCard(code)]);
        if (cards.length === 1) body.data.card_id = cards[0].id;
      }
      const payload = JSON.stringify(body);
      if (row.status !== 'success' && !body.data.card_id) {
        await conn.execute(
          "UPDATE webhook_deliveries SET payload = ?, status = 'archived', next_retry_at = NULL, last_error = ? WHERE id = ?",
          [payload, '无法关联历史卡密，已停止投递', row.id]
        );
      } else {
        await conn.execute('UPDATE webhook_deliveries SET payload = ? WHERE id = ?', [payload, row.id]);
      }
    }
    cursor = rows[rows.length - 1].id;
  }
};
