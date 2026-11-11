-- Step 04 SQLite：只新增缺少的表；舊 messages 的 user_id 由 database.py 以交易補上。
-- 不刪表、不清空聊天紀錄、不把歷史匿名暱稱自動連結到新註冊帳號。
-- 禮物：舊 users 的 points 由 database.py 以 ADD COLUMN 補上，既有帳號直接取得 DEFAULT 1000。
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL CHECK (length(username) BETWEEN 1 AND 30),
    username_key TEXT NOT NULL UNIQUE CHECK (length(username_key) BETWEEN 1 AND 120),
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL,
    points INTEGER NOT NULL DEFAULT 1000 CHECK (points >= 0)
);

CREATE TABLE IF NOT EXISTS auth_sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    expires_at INTEGER NOT NULL,
    revoked_at INTEGER,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_auth_sessions_user_id ON auth_sessions(user_id);

CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER REFERENCES users(id),
    nickname TEXT NOT NULL CHECK (length(nickname) BETWEEN 1 AND 30),
    content TEXT NOT NULL CHECK (length(content) BETWEEN 1 AND 200),
    created_at TEXT NOT NULL
);

-- 禮物送禮紀錄兼點數帳本：price 是伺服器當下價格，balance_after 供對帳；只新增、不修改舊表資料。
-- 斗內留言：message 可為 NULL（沒有留言）；舊表由 database.py 以 ADD COLUMN 補上，舊紀錄維持 NULL。
CREATE TABLE IF NOT EXISTS gift_transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    stream_id TEXT NOT NULL CHECK (length(stream_id) BETWEEN 1 AND 64),
    sender_id INTEGER NOT NULL REFERENCES users(id),
    receiver_id INTEGER NOT NULL REFERENCES users(id),
    gift_code TEXT NOT NULL CHECK (length(gift_code) BETWEEN 1 AND 20),
    price INTEGER NOT NULL CHECK (price > 0),
    balance_after INTEGER NOT NULL CHECK (balance_after >= 0),
    created_at TEXT NOT NULL,
    message TEXT CHECK (message IS NULL OR length(message) BETWEEN 1 AND 50)
);

CREATE INDEX IF NOT EXISTS idx_gift_transactions_stream_sender
    ON gift_transactions(stream_id, sender_id);
CREATE INDEX IF NOT EXISTS idx_gift_transactions_sender ON gift_transactions(sender_id);
CREATE INDEX IF NOT EXISTS idx_gift_transactions_receiver ON gift_transactions(receiver_id);

-- 每日領點紀錄兼帳本：claim_date 是台灣日期（伺服器計算）。
-- 同一帳號同一天只能有一列，由唯一限制擋下重複領取；紀錄只新增、永久保留。
CREATE TABLE IF NOT EXISTS daily_point_claims (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    claim_date TEXT NOT NULL CHECK (claim_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
    amount INTEGER NOT NULL CHECK (amount > 0),
    balance_after INTEGER NOT NULL CHECK (balance_after >= 0),
    created_at TEXT NOT NULL,
    CONSTRAINT uq_daily_point_claims_user_date UNIQUE (user_id, claim_date)
);
