-- MySQL 8：使用已存在的 MYSQL_DATABASE，不建立／刪除資料庫。
-- 舊 messages 只補 nullable user_id；DDL 隱式 commit，因此正式切換前仍須備份。
CREATE TABLE IF NOT EXISTS users (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    username VARCHAR(30) NOT NULL,
    username_key VARCHAR(120) COLLATE utf8mb4_bin NOT NULL UNIQUE,
    password_hash VARCHAR(512) NOT NULL,
    created_at VARCHAR(40) NOT NULL,
    CONSTRAINT chk_users_username CHECK (CHAR_LENGTH(username) BETWEEN 1 AND 30),
    CONSTRAINT chk_users_username_key CHECK (CHAR_LENGTH(username_key) BETWEEN 1 AND 120)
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
