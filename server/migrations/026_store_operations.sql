-- Existing products stay private until a seller supplies service terms and opts in.
ALTER TABLE products ADD COLUMN published TINYINT NOT NULL DEFAULT 0;
ALTER TABLE products ADD COLUMN contact VARCHAR(160) NOT NULL DEFAULT '';
ALTER TABLE products ADD COLUMN refund_policy VARCHAR(1000) NOT NULL DEFAULT '';
ALTER TABLE orders ADD COLUMN cancelled_at DATETIME NULL;
ALTER TABLE orders ADD COLUMN refunded_at DATETIME NULL;
ALTER TABLE orders ADD COLUMN cancelled_by INT NULL;
ALTER TABLE orders ADD COLUMN cancellation_reason VARCHAR(255) NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS order_replacements (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  order_id BIGINT NOT NULL,
  previous_id INT NOT NULL UNIQUE,
  replacement_id INT NOT NULL UNIQUE,
  operator_id INT NOT NULL,
  reason VARCHAR(255) NOT NULL,
  request_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uk_replacement_request (order_id,request_id),
  FOREIGN KEY (order_id) REFERENCES orders(id),
  FOREIGN KEY (previous_id) REFERENCES cards(id),
  FOREIGN KEY (replacement_id) REFERENCES cards(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS order_support (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  order_id BIGINT NOT NULL,
  kind VARCHAR(16) NOT NULL,
  message VARCHAR(500) NOT NULL,
  request_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'open',
  response VARCHAR(500) NULL,
  -- Under the order lock, pin the last replacement seen at case creation.
  -- A prior replacement in the same second cannot resolve a new case.
  replacement_cursor BIGINT NOT NULL DEFAULT 0,
  created_by INT NULL,
  handled_by INT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uk_case_request(order_id,request_id),
  INDEX idx_support_queue(status,updated_at),
  FOREIGN KEY (order_id) REFERENCES orders(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Only append checks. An updated observation cannot erase earlier discrepancies.
CREATE TABLE IF NOT EXISTS ledger_checks (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  ledger_id BIGINT NOT NULL,
  request_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  observed_amount DECIMAL(10,2) NULL,
  observed_reference VARCHAR(100) NULL,
  matched TINYINT NOT NULL,
  note VARCHAR(255) NOT NULL DEFAULT '',
  operator_id INT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uk_check_request(ledger_id,request_id),
  INDEX idx_check_ledger(ledger_id,id),
  FOREIGN KEY (ledger_id) REFERENCES sales_ledger(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT IGNORE INTO permissions(code,name,module) VALUES
('product:manage','商品发布与库存管理','orders'),
('order:create','创建与取消人工订单','orders'),
('order:refund','登记外部退款与收回授权','orders'),
('order:replace','补发已售授权','orders'),
('order:reconcile','核对收支流水','orders'),
('order:support','处理售后申请','orders');

INSERT IGNORE INTO role_permissions (role_id,permission_id)
SELECT r.id,p.id FROM roles r JOIN permissions p
WHERE r.name IN ('publisher','superadmin') AND p.code IN (
  'product:manage','order:create','order:refund','order:replace','order:reconcile','order:support'
);
