"""多房間測試用的資料庫：預設是暫存 SQLite；STREAMTOGETHER_TEST_ROOM_BACKEND=mysql 時改用真的 MySQL（CI）。

MySQL 時，每個測試由管理帳號建立全新的 streamtogether_test_ 資料庫，測試結束刪除整個庫；網站與遷移工具則用
權限和正式環境相同的 app 帳號（DEPLOY.md §7：SELECT、INSERT、UPDATE、CREATE、ALTER、INDEX、REFERENCES，
DELETE 只開 channel_active_polls、channel_follows）。帳號密碼都是這次執行才產生的測試值，不讀任何正式設定。

    TEST_MYSQL_HOST、TEST_MYSQL_PORT：測試用 MySQL（預設 127.0.0.1:3306）
    TEST_MYSQL_ADMIN_USER、TEST_MYSQL_ADMIN_PASSWORD：只用來建立／刪除測試庫與 app 帳號
"""

from contextlib import closing
import os
from pathlib import Path
import secrets
import sqlite3
import unittest
import uuid

import pymysql


ROOT = Path(__file__).resolve().parents[1]
BACKEND = os.environ.get("STREAMTOGETHER_TEST_ROOM_BACKEND", "sqlite").strip().lower()
# 正式環境 app 帳號的權限（DEPLOY.md §7）與多房間另外授權的兩張表。
APP_PRIVILEGES = "SELECT, INSERT, UPDATE, CREATE, ALTER, INDEX, REFERENCES"
DELETE_TABLES = {"channel_active_polls": False, "channel_follows": True}  # 表名 → 是否屬於 pages_v1
_ACCOUNT = {}


def mysql_enabled():
    return BACKEND == "mysql" and bool(os.environ.get("TEST_MYSQL_ADMIN_USER"))


def requires_mysql(test):
    """只在 CI 的 MySQL 跑的測試；本機與一般 CI 會跳過。"""
    return unittest.skipUnless(mysql_enabled(), "未設定 STREAMTOGETHER_TEST_ROOM_BACKEND=mysql 與測試用 MySQL")(test)


def _server():
    return {"host": os.environ.get("TEST_MYSQL_HOST", "127.0.0.1"), "port": int(os.environ.get("TEST_MYSQL_PORT", "3306"))}


def admin_connection():
    return pymysql.connect(**_server(), user=os.environ["TEST_MYSQL_ADMIN_USER"],
                           password=os.environ.get("TEST_MYSQL_ADMIN_PASSWORD", ""), charset="utf8mb4",
                           autocommit=True, cursorclass=pymysql.cursors.DictCursor)


def _app_account():
    """這次測試執行共用的 app 帳號；密碼隨機產生，只存在記憶體。"""
    if not _ACCOUNT:
        name = "st_app_" + secrets.token_hex(6)
        password = secrets.token_urlsafe(24)
        with closing(admin_connection()) as connection, connection.cursor() as cursor:
            cursor.execute("CREATE USER %s@'%%' IDENTIFIED BY %s", (name, password))
        _ACCOUNT.update(name=name, password=password)
    return _ACCOUNT["name"], _ACCOUNT["password"]


def _drop(database):
    with closing(admin_connection()) as connection, connection.cursor() as cursor:
        cursor.execute(f"DROP DATABASE IF EXISTS `{database}`")


class RoomDatabase:
    """一個測試用的資料庫。config(base) 產生 create_app 的設定；migrate() 完成多房間遷移。"""

    def __init__(self, test, folder, name="rooms"):
        self.folder = Path(folder)
        self.name = name
        if mysql_enabled():
            self.backend = "mysql"
            self.database = "streamtogether_test_" + uuid.uuid4().hex[:16]
            user, password = _app_account()
            with closing(admin_connection()) as connection, connection.cursor() as cursor:
                # 與 DEPLOY.md §7 相同：資料庫預設 utf8mb4_bin，資料表各自指定定序；授權時跳脫底線。
                cursor.execute(f"CREATE DATABASE `{self.database}` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin")
                grant_db = self.database.replace("_", "\\_")
                cursor.execute(f"GRANT {APP_PRIVILEGES} ON `{grant_db}`.* TO %s@'%%'", (user,))
            test.addCleanup(_drop, self.database)
            server = _server()
            self.settings = {"DATABASE_BACKEND": "mysql", "MYSQL_HOST": server["host"], "MYSQL_PORT": str(server["port"]),
                             "MYSQL_DATABASE": self.database, "MYSQL_USER": user, "MYSQL_PASSWORD": password}
        else:
            self.backend = "sqlite"
            self.path = self.folder / f"{name}.sqlite3"
            self.settings = {"DATABASE_BACKEND": "sqlite", "SQLITE_PATH": str(self.path)}

    def config(self, base):
        return {**base, **self.settings}

    def store(self):
        """與網站啟動相同的資料層（會補齊基礎結構，並讀取遷移狀態）。"""
        from database import create_store
        return create_store(self.settings, ROOT)

    def migrate(self, *, pages=False, grant=True, slugs=()):
        """完成 channels_v1、rooms_v1（pages=True 時加上 pages_v1）。MySQL 由 deploy.migrate_multiroom 套用。"""
        if self.backend == "sqlite":
            import channel_migration
            import channel_page_migration
            import room_migration
            migrations = [channel_migration, room_migration] + ([channel_page_migration] if pages else [])
            for index, migration in enumerate(migrations):
                migration.apply(self.path, plan=migration.check(self.path)["plan"],
                                backup=self.folder / f"{self.name}-before-{index}.sqlite3")
            return None
        from deploy import migrate_multiroom
        through = "pages_v1" if pages else "rooms_v1"
        report = migrate_multiroom.check(self.settings)
        pending = [step.name for step in migrate_multiroom.steps_through(through) if report["steps"][step.name] != "done"]
        result = migrate_multiroom.apply(self.settings, plan=report["plan"], confirm_steps=pending,
                                         confirm_database=self.database, through=through, slugs=slugs)
        if grant:
            self.grant_deletes(pages=pages)
        return result

    def grant_deletes(self, *, pages=True):
        """root 對兩張表授權 DELETE（正式切換時由 root 事先處理，DEPLOY.md）。"""
        if self.backend != "mysql":
            return
        user, _ = _app_account()
        with closing(admin_connection()) as connection, connection.cursor() as cursor:
            for table, page_table in DELETE_TABLES.items():
                if pages or not page_table:
                    cursor.execute(f"GRANT DELETE ON `{self.database}`.`{table}` TO %s@'%%'", (user,))

    def migrated_config(self, base, *, pages=False):
        """常用流程：以單房間建立基礎結構 → 遷移 → 回傳設定（呼叫端再加上 MULTIROOM_ENABLED）。"""
        from app import create_app
        config = self.config(base)
        create_app({**config, "MULTIROOM_ENABLED": False})
        self.migrate(pages=pages)
        return config

    def rows(self, sql, parameters=()):
        """唯讀查詢，回傳 tuple 列表；SQL 用 ? 佔位符，MySQL 時自動轉換。"""
        if self.backend == "sqlite":
            with closing(sqlite3.connect(self.path)) as connection:
                return [tuple(row) for row in connection.execute(sql, parameters).fetchall()]
        with closing(self._app_connection()) as connection, connection.cursor() as cursor:
            cursor.execute(sql.replace("?", "%s"), parameters)
            return [tuple(row) for row in cursor.fetchall()]

    def execute_as_app(self, sql, parameters=()):
        """以 app 帳號寫入（模擬舊版程式的寫法等）；SQL 用 ? 佔位符。"""
        if self.backend == "sqlite":
            with closing(sqlite3.connect(self.path)) as connection:
                connection.execute("PRAGMA foreign_keys = ON")
                connection.execute(sql, parameters)
                connection.commit()
            return
        with closing(self._app_connection()) as connection, connection.cursor() as cursor:
            cursor.execute(sql.replace("?", "%s"), parameters)
            connection.commit()

    def table_counts(self):
        if self.backend == "sqlite":
            names = [row[0] for row in self.rows("SELECT name FROM sqlite_master WHERE type = 'table'")]
        else:
            names = [row[0] for row in self.rows(
                "SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE()")]
        return {name: self.rows(f"SELECT COUNT(*) FROM {name}")[0][0] for name in names}

    def schema(self):
        """結構快照：用來確認某個功能沒有改動資料表。"""
        if self.backend == "sqlite":
            return self.rows("SELECT type, name, sql FROM sqlite_master ORDER BY name")
        return self.rows("SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE FROM INFORMATION_SCHEMA.COLUMNS "
                         "WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME, ORDINAL_POSITION")

    def foreign_key_problems(self):
        """SQLite 的 PRAGMA foreign_key_check；InnoDB 一律檢查外鍵，不會留下違反外鍵的資料。"""
        if self.backend == "sqlite":
            return self.rows("PRAGMA foreign_key_check")
        return []

    def _app_connection(self):
        server = _server()
        return pymysql.connect(**server, user=self.settings["MYSQL_USER"], password=self.settings["MYSQL_PASSWORD"],
                               database=self.database, charset="utf8mb4", autocommit=False)
