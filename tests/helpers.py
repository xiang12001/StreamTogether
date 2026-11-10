"""測試透過真實 HTTP 表單登入；所有帳號只建立在各測試的暫存資料庫。"""

from contextlib import closing
import sqlite3


# 禮物功能之前（Step 04／05）的 SQLite 結構：users 沒有 points，也沒有 gift_transactions。
STEP04_SCHEMA = """
CREATE TABLE users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL CHECK (length(username) BETWEEN 1 AND 30),
    username_key TEXT NOT NULL UNIQUE CHECK (length(username_key) BETWEEN 1 AND 120),
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE TABLE auth_sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    expires_at INTEGER NOT NULL,
    revoked_at INTEGER,
    created_at TEXT NOT NULL
);
CREATE INDEX idx_auth_sessions_user_id ON auth_sessions(user_id);
CREATE TABLE messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER REFERENCES users(id),
    nickname TEXT NOT NULL CHECK (length(nickname) BETWEEN 1 AND 30),
    content TEXT NOT NULL CHECK (length(content) BETWEEN 1 AND 200),
    created_at TEXT NOT NULL
);
"""

STEP04_ROWS = {
    "users": [(3, "既有帳號", "既有帳號", "scrypt:dummy-test-hash-1", "2026-11-09T00:00:00.000+00:00"),
              (8, "Second", "second", "scrypt:dummy-test-hash-2", "2026-11-09T01:00:00.000+00:00")],
    "auth_sessions": [("d" * 64, 3, 9999999999, None, "2026-11-09T00:00:00.000+00:00")],
    "messages": [(1, None, "歷史匿名", "原始留言😀", "2026-11-08T10:00:00+00:00"),
                 (5, 3, "既有帳號", "<b>純文字</b>", "2026-11-09T00:10:00.000+00:00")],
}

STEP04_SELECTS = {
    "users": "SELECT id, username, username_key, password_hash, created_at FROM users ORDER BY id",
    "auth_sessions": "SELECT token_hash, user_id, expires_at, revoked_at, created_at FROM auth_sessions",
    "messages": "SELECT id, user_id, nickname, content, created_at FROM messages ORDER BY id",
}


def create_step04_database(path):
    """建立含既有帳號、登入與訊息的舊版資料庫，只用於暫存測試目錄。"""
    with closing(sqlite3.connect(path)) as connection:
        connection.executescript(STEP04_SCHEMA)
        for table, rows in STEP04_ROWS.items():
            placeholders = ", ".join(["?"] * len(rows[0]))
            connection.executemany(f"INSERT INTO {table} VALUES ({placeholders})", rows)
        connection.commit()


def step04_rows(path):
    """讀回舊有三張表的原始欄位，用來證明遷移／回復沒有改動既有資料。"""
    with closing(sqlite3.connect(path)) as connection:
        return {table: connection.execute(sql).fetchall() for table, sql in STEP04_SELECTS.items()}


def csrf_from(client, path="/login"):
    response = client.get(path)
    assert response.status_code == 200, (path, response.status_code)
    with client.session_transaction() as state:
        return state["csrf_token"]


def login_user(app, username="測試帳號", client=None):
    client = client or app.test_client()
    password = "test-only-password-123"
    response = client.post("/register", data={
        "username": username, "password": password, "password_confirm": password,
        "csrf_token": csrf_from(client, "/register"),
    })
    if response.status_code == 409:
        response = client.post("/login", data={
            "username": username, "password": password,
            "csrf_token": csrf_from(client, "/login"),
        })
    assert response.status_code == 302, (username, response.status_code, response.get_data(as_text=True))
    return client
