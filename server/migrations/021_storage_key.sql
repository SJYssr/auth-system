-- Pin a random encrypted challenge, never the key. Losing all cards must not reset the pin.
CREATE TABLE IF NOT EXISTS storage_key_checks (
  purpose VARCHAR(32) PRIMARY KEY,
  challenge VARCHAR(64) NOT NULL,
  ciphertext TEXT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
