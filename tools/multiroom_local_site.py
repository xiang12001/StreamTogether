"""本機的多房間網站，給 tools/multiroom_e2e.mjs 用：只聽 127.0.0.1，資料庫是隔離的暫存 SQLite。

在指定的新資料夾建立 SQLite，以單房間建立基礎結構，再依序套用 channels_v1、rooms_v1、pages_v1
（channel_migration、room_migration、channel_page_migration），最後以多房間模式啟動。
SECRET_KEY 每次隨機產生；不讀、不寫既有的 instance/ 資料庫，也不連線 MySQL 或 Azure。

    python tools/multiroom_local_site.py <新的資料夾> [port，預設 5098]
"""

from pathlib import Path
import secrets
import sys


ROOT = Path(__file__).resolve().parents[1]


def main(argv):
    if not 1 <= len(argv) <= 2:
        raise SystemExit(__doc__)
    folder = Path(argv[0]).resolve()
    port = int(argv[1]) if len(argv) == 2 else 5098
    folder.mkdir(parents=True, exist_ok=True)
    database = folder / "multiroom-local.sqlite3"
    if database.exists():
        raise SystemExit("資料夾裡已經有資料庫；請換一個新的資料夾，不覆蓋舊的紀錄。")
    sys.path.insert(0, str(ROOT))
    from app import create_app, socketio
    import channel_migration
    import channel_page_migration
    import room_migration

    config = {
        "SECRET_KEY": secrets.token_hex(32), "DATABASE_BACKEND": "sqlite", "SQLITE_PATH": str(database),
        "WEBRTC_STUN_URLS": "", "TURN_ENABLED": "0", "COHOST_ENABLED": "1", "VIEWER_LIMIT": "0",
        "CROWD_STRESS_ENABLED": "0", "DEFAULT_CHANNEL_SLUG": None, "SESSION_COOKIE_SECURE": False, "PORT": port,
    }
    create_app({**config, "MULTIROOM_ENABLED": False})
    for index, migration in enumerate((channel_migration, room_migration, channel_page_migration)):
        migration.apply(database, plan=migration.check(database)["plan"], backup=folder / f"before-{index}.sqlite3")
    app = create_app({**config, "MULTIROOM_ENABLED": True})
    print(f"多房間網站：http://127.0.0.1:{port}（頻道頁 {app.config['CHANNEL_PAGES_ENABLED']}）", flush=True)
    socketio.run(app, host="127.0.0.1", port=port, debug=False, use_reloader=False, allow_unsafe_werkzeug=True)


if __name__ == "__main__":
    main(sys.argv[1:])
