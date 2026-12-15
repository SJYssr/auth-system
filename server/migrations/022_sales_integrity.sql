-- Orders own their sale terms. NULL marks a legacy order without a verifiable purchase snapshot.
ALTER TABLE orders ADD COLUMN policy_snapshot JSON NULL;
ALTER TABLE orders ADD COLUMN reserved_until DATETIME NULL;
ALTER TABLE orders ADD COLUMN request_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL;
ALTER TABLE orders ADD COLUMN request_hash CHAR(64) NULL;
ALTER TABLE orders ADD COLUMN buyer_hash CHAR(64) NULL;
ALTER TABLE orders ADD COLUMN created_by INT NULL;
ALTER TABLE orders ADD UNIQUE INDEX uk_order_request (request_id);
ALTER TABLE orders ADD INDEX idx_product_reserved (product_id,status,reserved_until);
ALTER TABLE orders ADD INDEX idx_app_reserved (app_id,status,reserved_until);

CREATE TABLE IF NOT EXISTS card_batches (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  app_id INT NOT NULL,
  operator_id INT NOT NULL,
  request_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  request_hash CHAR(64) NOT NULL,
  quantity INT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uk_operator_request (operator_id,request_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

ALTER TABLE cards ADD COLUMN batch_id BIGINT NULL;
ALTER TABLE cards ADD COLUMN issued_order_id BIGINT NULL;
ALTER TABLE cards ADD COLUMN policy_snapshot JSON NULL;
ALTER TABLE cards ADD COLUMN quota_reserved TINYINT NOT NULL DEFAULT 0;
ALTER TABLE cards ADD COLUMN retired_at DATETIME NULL;
ALTER TABLE cards ADD COLUMN retire_reason VARCHAR(24) NULL;
ALTER TABLE cards ADD COLUMN replacement_for INT NULL;
ALTER TABLE cards ADD INDEX idx_card_batch (batch_id);
ALTER TABLE cards ADD INDEX idx_card_order (issued_order_id);
ALTER TABLE cards ADD UNIQUE INDEX uk_replacement_for (replacement_for);
ALTER TABLE cards ADD INDEX idx_card_quota (owner_id,retired_at,quota_reserved,is_activated);

CREATE TABLE IF NOT EXISTS subscription_renewals (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  admin_id INT NOT NULL,
  operator_id INT NOT NULL,
  request_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  duration_days INT NOT NULL,
  previous_expires_at DATETIME NULL,
  expires_at DATETIME NOT NULL,
  remark VARCHAR(255) NOT NULL DEFAULT '',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uk_subscription_renewal (admin_id,request_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Never guess the original duration or policies of pre-upgrade orders.
UPDATE cards c JOIN order_cards oc ON oc.card_id=c.id
SET c.issued_order_id=oc.order_id,c.quota_reserved=1
WHERE c.issued_order_id IS NULL;
