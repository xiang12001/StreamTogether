"""用只有公開設定的環境執行 caddy validate；不啟動網站或申請憑證。"""

import argparse
import os
from pathlib import Path
import shutil
import subprocess

from dotenv import dotenv_values

from deploy.check_config import valid_domain, valid_email


def public_environment(path, environ=None):
    values = dotenv_values(path, interpolate=False)
    if set(values) - {"APP_DOMAIN", "ACME_EMAIL"}:
        raise ValueError("Caddy 環境檔只能包含 APP_DOMAIN 與 ACME_EMAIL，不可放置資料庫或 TURN 密鑰。")
    if not valid_domain(values.get("APP_DOMAIN")):
        raise ValueError("Caddy 公開環境檔尚未填入有效網域。")
    email = values.get("ACME_EMAIL", "")
    if not valid_email(email):
        raise ValueError("Caddy 憑證聯絡信箱格式錯誤。")
    inherited = os.environ if environ is None else environ
    # 不把應用程式憑證帶給 Caddy，也不啟用 --environ 的環境輸出。
    result = {key: value for key, value in inherited.items() if key in (
        "PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "SYSTEMROOT",
        "TEMP", "TMP", "XDG_DATA_HOME", "XDG_CONFIG_HOME",
    )}
    result.update(values)
    return result


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--env-file", required=True)
    parser.add_argument("--config", required=True)
    parser.add_argument("--binary", default="caddy")
    args = parser.parse_args(argv)
    try:
        if not Path(args.env_file).is_file() or not Path(args.config).is_file():
            raise ValueError("找不到 Caddy 設定檔或公開環境檔。")
        environment = public_environment(args.env_file)
        binary = shutil.which(args.binary)
        if binary is None:
            raise ValueError("找不到 Caddy；本機靜態測試不代表已執行 Caddy 原生驗證。")
        return subprocess.run([binary, "validate", "--config", str(Path(args.config).resolve()),
                               "--adapter", "caddyfile"], env=environment, check=False).returncode
    except (OSError, ValueError) as error:
        print("[FAIL] " + (str(error) if isinstance(error, ValueError) else "無法執行 Caddy 驗證。"))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
