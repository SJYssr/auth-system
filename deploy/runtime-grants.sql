-- 在迁移完毕的指定库中以批处理模式执行，调用方先设置 @app_user 和 @app_host。
-- 输出为逐表授权语句。需用全新、无继承角色的运行账号，单独复核并执行输出。
SELECT CONCAT(
  'GRANT ',
  CASE
    WHEN table_name IN ('schema_migrations', 'storage_key_checks') THEN 'SELECT'
    WHEN table_name IN ('security_journal', 'sales_ledger', 'ledger_checks') THEN 'SELECT, INSERT'
    WHEN table_name = 'journal_head' THEN 'SELECT, UPDATE'
    ELSE 'SELECT, INSERT, UPDATE, DELETE'
  END,
  ' ON `', REPLACE(table_schema, '`', '``'), '`.`', REPLACE(table_name, '`', '``'), '` TO ',
  QUOTE(@app_user), '@', QUOTE(@app_host), ';'
)
FROM information_schema.tables
WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE'
  AND @app_user REGEXP '^[A-Za-z0-9_]{1,32}$'
  AND @app_host REGEXP '^[-A-Za-z0-9.:]{1,255}$'
ORDER BY table_name;
