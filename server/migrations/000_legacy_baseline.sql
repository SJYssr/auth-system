-- Older nine-table deployments predate the v1.2 baseline. Run before any dependent migration.
CREATE TABLE IF NOT EXISTS categories (
    id INT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(64) NOT NULL UNIQUE,
    sort_order INT NOT NULL DEFAULT 0 COMMENT '越小越靠前',
    status VARCHAR(20) NOT NULL DEFAULT 'enabled',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS app_docs (
    id INT AUTO_INCREMENT PRIMARY KEY,
    app_id INT NOT NULL,
    doc_type VARCHAR(20) NOT NULL COMMENT 'intro=产品介绍 deploy=部署文档',
    title VARCHAR(200) DEFAULT NULL,
    content LONGTEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uk_app_doc (app_id, doc_type),
    FOREIGN KEY (app_id) REFERENCES apps(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS webhooks (
    id INT AUTO_INCREMENT PRIMARY KEY,
    app_id INT NOT NULL,
    url VARCHAR(500) NOT NULL,
    secret VARCHAR(128) NOT NULL COMMENT 'HMAC-SHA256 签名密钥',
    events TEXT NOT NULL COMMENT '订阅事件 JSON 数组，如 ["card.activated","card.disabled"]',
    status VARCHAR(20) NOT NULL DEFAULT 'enabled',
    owner_id INT NULL COMMENT '创建者管理员ID，NULL表示历史数据',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    FOREIGN KEY (app_id) REFERENCES apps(id) ON DELETE CASCADE,
    INDEX idx_webhooks_app (app_id, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS webhook_deliveries (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    webhook_id INT NOT NULL,
    event VARCHAR(64) NOT NULL,
    payload TEXT NOT NULL COMMENT '完整请求体 JSON（签名基于该原文）',
    status VARCHAR(16) NOT NULL DEFAULT 'pending' COMMENT 'pending=待投递/重试中 success=成功 failed=重试耗尽',
    attempts INT NOT NULL DEFAULT 0,
    last_status_code INT NULL,
    last_error VARCHAR(512) NULL,
    next_retry_at DATETIME NULL COMMENT 'pending 时表示下次重试时间（被 worker 认领后为租约到期时间）',
    delivered_at DATETIME NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    FOREIGN KEY (webhook_id) REFERENCES webhooks(id) ON DELETE CASCADE,
    INDEX idx_wd_hook (webhook_id, id),
    INDEX idx_wd_retry (status, next_retry_at),
    INDEX idx_wd_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS rate_limits (
    rl_key VARCHAR(255) PRIMARY KEY,
    rl_count INT UNSIGNED NOT NULL DEFAULT 0,
    rl_reset_at DATETIME NOT NULL,
    INDEX idx_rl_reset (rl_reset_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS captchas (
    captcha_key CHAR(36) PRIMARY KEY,
    captcha_code VARCHAR(64) NOT NULL COMMENT '验证码 HMAC-SHA256 摘要（不再存明文）',
    expires_at DATETIME NOT NULL,
    INDEX idx_captcha_expiry (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

ALTER TABLE admins ADD COLUMN expiry_reminded_at DATETIME NULL;
ALTER TABLE apps ADD COLUMN category_id INT NULL;
ALTER TABLE apps ADD INDEX idx_apps_category (category_id);
ALTER TABLE apps ADD CONSTRAINT fk_apps_category FOREIGN KEY (category_id) REFERENCES categories(id) ON DELETE SET NULL;
