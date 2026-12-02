-- 014_null_card_plaintext.sql
-- v1.2.0 的旧列为 NOT NULL。此处仅允许空值，保留每条旧号码。
-- 016 在同一事务内校验及补全加密数据后清理明文，也会检查旧版 014 已执行的数据库。

ALTER TABLE cards
  MODIFY COLUMN card VARCHAR(128) NULL
  COMMENT '旧版卡号；迁移 016 完成后清空';
