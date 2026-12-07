"""資料層的錯誤類型與 MySQL 鎖衝突的重試；獨立成模組，讓 database.py 與各資料層 mixin 都能匯入而不循環。"""

from functools import wraps
import random
import time


# 鎖衝突（MySQL 死鎖、等鎖逾時）最多嘗試的次數，以及每次重試前的基本等待秒數。
CONFLICT_ATTEMPTS = 3
CONFLICT_BACKOFF_SECONDS = 0.05


class StorageError(RuntimeError):
    """對外只回傳不含連線憑證的儲存錯誤。"""


class StorageConflict(StorageError):
    """MySQL 回報死鎖（1213）或等鎖逾時（1205）：整筆交易已回滾，可以整筆重試。

    多房間時，兩個頻道幾乎同時寫入（例如同時開投票）可能遇到 InnoDB 的鎖衝突；
    SQLite 以 BEGIN IMMEDIATE 讓整個資料庫排隊，不會出現這種錯誤。
    """


def retry_conflicts(method):
    """寫入方法遇到 StorageConflict 時整筆重試，最多 CONFLICT_ATTEMPTS 次。

    只用在「交易外沒有副作用」的資料層方法：失敗的那一次已整筆回滾（沒有扣點、沒有寫入），
    重試等於重新做一次完整交易。超過次數仍衝突時，照原本的 StorageError 處理。
    """
    @wraps(method)
    def wrapper(*args, **kwargs):
        for attempt in range(1, CONFLICT_ATTEMPTS + 1):
            try:
                return method(*args, **kwargs)
            except StorageConflict:
                if attempt == CONFLICT_ATTEMPTS:
                    raise
                # 加一點隨機等待，避免兩邊在同一時間再次互相等待。
                time.sleep(CONFLICT_BACKOFF_SECONDS * attempt + random.uniform(0, CONFLICT_BACKOFF_SECONDS))
    return wrapper
