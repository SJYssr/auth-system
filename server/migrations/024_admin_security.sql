ALTER TABLE admin_sessions ADD COLUMN mfa_at DATETIME NULL;
ALTER TABLE admin_sessions ADD COLUMN step_up_until DATETIME NULL;

CREATE TABLE IF NOT EXISTS admin_factors (
  admin_id INT PRIMARY KEY,
  secret_box TEXT NOT NULL,
  last_counter BIGINT NOT NULL,
  generation CHAR(36) NOT NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (admin_id) REFERENCES admins(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS mfa_recovery_codes (
  admin_id INT NOT NULL,
  digest CHAR(64) NOT NULL,
  PRIMARY KEY (admin_id,digest),
  FOREIGN KEY (admin_id) REFERENCES admins(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS mfa_challenges (
  digest CHAR(64) PRIMARY KEY,
  admin_id INT NOT NULL,
  generation CHAR(36) NULL,
  context_hash CHAR(64) NOT NULL,
  secret_box TEXT NULL,
  attempts TINYINT NOT NULL DEFAULT 0,
  expires_at DATETIME NOT NULL,
  INDEX idx_challenge_expiry(expires_at),
  FOREIGN KEY (admin_id) REFERENCES admins(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS security_journal (
  seq BIGINT PRIMARY KEY,
  previous_mac CHAR(64) NOT NULL,
  mac CHAR(64) NOT NULL,
  event_json TEXT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS journal_head (
  singleton TINYINT PRIMARY KEY,
  last_seq BIGINT NOT NULL,
  last_mac CHAR(64) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
INSERT IGNORE INTO journal_head (singleton,last_seq,last_mac) VALUES (1,0,REPEAT('0',64));
