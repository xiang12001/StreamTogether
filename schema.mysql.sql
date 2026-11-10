-- MySQL 8：使用已存在的 MYSQL_DATABASE，不建立／刪除資料庫。
-- 舊 messages 只補 nullable user_id；DDL 隱式 commit，因此正式切換前仍須備份。
-- 禮物：舊 users 只補 points（DEFAULT 1000），由 database.py 或 deploy.migrate_gifts 執行。
CREATE TABLE IF NOT EXISTS users (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    username VARCHAR(30) NOT NULL,
    username_key VARCHAR(120) COLLATE utf8mb4_bin NOT NULL UNIQUE,
    password_hash VARCHAR(512) NOT NULL,
    created_at VARCHAR(40) NOT NULL,
    points INT NOT NULL DEFAULT 1000,
    CONSTRAINT chk_users_username CHECK (CHAR_LENGTH(username) BETWEEN 1 AND 30),
    CONSTRAINT chk_users_username_key CHECK (CHAR_LENGTH(username_key) BETWEEN 1 AND 120),
    CONSTRAINT chk_users_points CHECK (points >= 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS auth_sessions (
    token_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
    user_id BIGINT UNSIGNED NOT NULL,
    expires_at BIGINT NOT NULL,
    revoked_at BIGINT NULL,
    created_at VARCHAR(40) NOT NULL,
    INDEX idx_auth_sessions_user_id (user_id),
    CONSTRAINT fk_auth_sessions_user FOREIGN KEY (user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS messages (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    user_id BIGINT UNSIGNED NULL,
    nickname VARCHAR(30) NOT NULL,
    content VARCHAR(200) NOT NULL,
    created_at VARCHAR(40) NOT NULL,
    INDEX idx_messages_user_id (user_id),
    CONSTRAINT fk_messages_user FOREIGN KEY (user_id) REFERENCES users(id),
    CONSTRAINT chk_messages_nickname CHECK (CHAR_LENGTH(nickname) BETWEEN 1 AND 30),
    CONSTRAINT chk_messages_content CHECK (CHAR_LENGTH(content) BETWEEN 1 AND 200)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 禮物送禮紀錄兼點數帳本；與扣點在同一個 InnoDB 交易內寫入。
CREATE TABLE IF NOT EXISTS gift_transactions (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    stream_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    sender_id BIGINT UNSIGNED NOT NULL,
    receiver_id BIGINT UNSIGNED NOT NULL,
    gift_code VARCHAR(20) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    price INT NOT NULL,
    balance_after INT NOT NULL,
    created_at VARCHAR(40) NOT NULL,
    INDEX idx_gift_transactions_stream_sender (stream_id, sender_id),
    INDEX idx_gift_transactions_sender (sender_id),
    INDEX idx_gift_transactions_receiver (receiver_id),
    CONSTRAINT fk_gift_transactions_sender FOREIGN KEY (sender_id) REFERENCES users(id),
    CONSTRAINT fk_gift_transactions_receiver FOREIGN KEY (receiver_id) REFERENCES users(id),
    CONSTRAINT chk_gift_transactions_stream CHECK (CHAR_LENGTH(stream_id) BETWEEN 1 AND 64),
    CONSTRAINT chk_gift_transactions_code CHECK (CHAR_LENGTH(gift_code) BETWEEN 1 AND 20),
    CONSTRAINT chk_gift_transactions_price CHECK (price > 0),
    CONSTRAINT chk_gift_transactions_balance CHECK (balance_after >= 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
