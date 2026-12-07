"""MySQL 鎖衝突（死鎖 1213、等鎖逾時 1205）的整筆重試；用 MySQL 替身，不連線資料庫。"""

import unittest
from unittest.mock import MagicMock, patch

import pymysql

import database
from database import MySQLStore, SQLiteStore, StorageError
from storage_errors import CONFLICT_ATTEMPTS, StorageConflict, retry_conflicts


DUMMY = {"MYSQL_DATABASE": "test_only", "MYSQL_USER": "test_only", "MYSQL_PASSWORD": "test-only-dummy-password"}


def deadlock():
    return pymysql.err.OperationalError(1213, "Deadlock found when trying to get lock (test only)")


class ConflictRetryTests(unittest.TestCase):
    def setUp(self):
        sleeper = patch("storage_errors.time.sleep")
        self.sleep = sleeper.start()
        self.addCleanup(sleeper.stop)

    def test_only_mysql_deadlock_and_lock_wait_timeout_are_retryable(self):
        store = MySQLStore(DUMMY)
        self.assertTrue(store._is_retryable(deadlock()))
        self.assertTrue(store._is_retryable(pymysql.err.OperationalError(1205, "Lock wait timeout (test only)")))
        self.assertFalse(store._is_retryable(pymysql.err.IntegrityError(1062, "Duplicate entry (test only)")))
        self.assertFalse(store._is_retryable(pymysql.err.OperationalError(2003, "Can't connect (test only)")))
        self.assertFalse(SQLiteStore(":memory:")._is_retryable(deadlock()))
        self.assertIs(database.StorageError, StorageError, "既有的 from database import StorageError 照常可用")
        self.assertTrue(issubclass(StorageConflict, StorageError))

    def test_deadlocked_transaction_is_rolled_back_and_retried_as_a_whole(self):
        store = MySQLStore(DUMMY)
        connections = []

        def connect():
            connection = MagicMock()
            cursor = connection.cursor.return_value
            if not connections:
                cursor.execute.side_effect = deadlock()
            else:
                cursor.rowcount = 1
            connections.append(connection)
            return connection

        with patch.object(store, "connect", side_effect=connect):
            store.revoke_login_session("a" * 64)
        self.assertEqual(len(connections), 2)
        connections[0].rollback.assert_called_once()
        connections[0].commit.assert_not_called()
        connections[1].commit.assert_called_once()
        self.sleep.assert_called_once()

    def test_gives_up_after_the_last_attempt_with_a_storage_error(self):
        store = MySQLStore(DUMMY)
        connection = MagicMock()
        connection.cursor.return_value.execute.side_effect = deadlock()
        with patch.object(store, "connect", return_value=connection), self.assertRaises(StorageConflict) as caught:
            store.save_message("a" * 64, "會衝突的留言")
        self.assertNotIn("Deadlock", str(caught.exception), "不輸出驅動程式的訊息")
        self.assertEqual(connection.rollback.call_count, CONFLICT_ATTEMPTS)
        self.assertEqual(self.sleep.call_count, CONFLICT_ATTEMPTS - 1)

    def test_other_errors_are_not_retried(self):
        calls = []

        @retry_conflicts
        def fails(error):
            calls.append(error)
            raise error

        for error in (StorageError("一般錯誤"), ValueError("輸入錯誤")):
            with self.subTest(error=error), self.assertRaises(type(error)):
                fails(error)
        self.assertEqual(len(calls), 2)
        self.sleep.assert_not_called()

    def test_every_write_method_retries_conflicts(self):
        for name in ("create_user", "create_login_session", "revoke_login_session", "save_message",
                     "claim_daily_points", "spend_points", "refund_points", "send_gift", "moderate_message",
                     "create_poll", "vote_poll", "close_poll", "close_stale_polls", "update_channel_profile",
                     "update_channel_details", "set_channel_image", "set_channel_follow"):
            with self.subTest(method=name):
                self.assertTrue(hasattr(getattr(MySQLStore, name), "__wrapped__"))


if __name__ == "__main__":
    unittest.main()
