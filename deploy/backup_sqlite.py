"""以 SQLite Online Backup API 產生一致快照，不覆寫既有檔案。"""

import argparse
from contextlib import closing
import json
import os
from pathlib import Path
import sqlite3
import sys


class BackupError(RuntimeError):
    """只對外提供不含資料內容的備份錯誤。"""


def backup_sqlite(source, destination):
    destination = Path(destination)
    if destination.is_symlink():
        raise BackupError("備份目的檔不可為符號連結。")
    source, destination = Path(source).resolve(), destination.resolve()
    if not source.is_file():
        raise BackupError("來源 SQLite 檔案不存在。")
    if source == destination:
        raise BackupError("備份目的檔不可等於來源檔。")
    if not destination.parent.is_dir():
        raise BackupError("請先建立備份目錄。")
    reserved = False
    try:
        # O_EXCL 避免意外覆寫舊備份；0600 保護備份中的帳號雜湊。
        descriptor = os.open(destination, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        reserved = True
        os.close(descriptor)
        with closing(sqlite3.connect(source.as_uri() + "?mode=ro", uri=True)) as original:
            with closing(sqlite3.connect(destination)) as backup:
                original.backup(backup)
                if backup.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
                    raise BackupError("備份完整性檢查失敗。")
        return {"status": "ok", "source_preserved": True, "backup": str(destination)}
    except FileExistsError:
        raise BackupError("備份目的檔已存在，未覆寫。") from None
    except (OSError, sqlite3.Error):
        if reserved:
            destination.unlink(missing_ok=True)
        raise BackupError("SQLite 備份失敗，請檢查檔案權限與資料庫完整性。") from None
    except BackupError:
        if reserved:
            destination.unlink(missing_ok=True)
        raise


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", required=True)
    parser.add_argument("--destination", required=True)
    args = parser.parse_args(argv)
    try:
        print(json.dumps(backup_sqlite(args.source, args.destination), ensure_ascii=False))
    except BackupError as error:
        print(str(error), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
