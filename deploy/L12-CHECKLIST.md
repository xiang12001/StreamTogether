# L12：部署前檢查與逐步指令清單

## 最新進度（2026/11/10）

| 範圍 | 已知結果與證據 |
| --- | --- |
| B1～B9 | 使用者回報已完成，包含 SQLite → MySQL 正式遷移及資料驗證；不重新執行遷移。 |
| B10 | 截圖確認 Caddyfile 原檔／備份大小與 SHA256 相同，設定範本安裝、Caddy 原生驗證及環境檔 root:caddy 0640 通過。 |
| B11 | 截圖確認 MySQL／StreamTogether／Caddy 均 active／enabled，本機 health 與 MySQL 結構檢查通過；5000、3306、33060、2019 僅監聽 loopback。 |
| B12 自動檢查 | 34 通過、0 失敗；包含 HTTPS、HTTP 轉址、訪客權限、Cookie、靜態與私密路徑、WebSocket 101 及 Socket.IO 事件。私有紀錄在本機 `instance/deployment-checks/l12-b12-20261110-4497880897c2.json`，不提交 Git。 |
| B12 人工驗收 | 使用者確認既有帳號登入狀態、舊三則訊息、雙向聊天即時同步、重整後保留，以及 Azure 觀眾基本影像／聲音正常。 |
| 仍待驗收 | 靜音、鏡頭開關、停重播、重連、多觀眾、跨裝置／跨網路、登出撤銷、VM 重開機恢復及有效 NSG 複核；TURN 尚未部署。 |
| VM 最近狀態 | 使用者回報 L12 已停止並解除配置。本次未連線複核，不代表網站目前在線。 |

目前工作為 GitHub 私有儲存庫與三人協作準備，不連線、啟動或重新部署 Azure，不修改正式 MySQL。**既有遷移不可重跑，任何設定覆寫前必須先備份。** 下文是原始部署前盤點／新機操作指南與當時檢查結果，不是現階段待執行工作；請勿從 A 或 B 區重新開始部署。後續啟動、更新、回滾或補驗收須另確認範圍與前置條件。

## 原始清單的編寫範圍（歷史內容）

本文件原始版本依使用者提供的資料整理：VM `L12`、SSH 使用者 `B11330025`、Ubuntu `24.04.5 LTS`、DNS `streamtogether-l12-2026.japaneast.cloudapp.azure.com`。編寫時尚未由 Codex 連線查證；當時沒有 SSH、執行部署、安裝服務、變更 Azure／NSG 或 push GitHub，只新增清單，沒有修改既有程式、部署腳本、`.env` 或 SQLite。後續實際進度以本文頂端為準。

原始準備階段採一次一個步驟，核對預期結果才繼續；當時只執行 A 區唯讀檢查，B 區須另確認部署範圍後才執行。命令失敗、發現既有部署或資料時停止，不用刪除／重建解決。**目前 B1～B11 已完成，現階段不重新執行 A／B 區；最新進度與界線見本文頂端。**

## 檢查結論

| 檢查 | 結論與限制 |
| --- | --- |
| Ubuntu 相容性 | `setup.sh` 比對 `ID=ubuntu`、`VERSION_ID=24.04`，不比對 `PRETTY_NAME` 的小版本。24.04.5 若仍回報此 VERSION_ID，即符合腳本條件；實際輸出待查。 |
| 執行順序 | 盤點 → 備份／封裝 → Python／venv／Flask-SocketIO／Gunicorn → MySQL、Caddy 套件但延後啟動 → 私有設定 → loopback MySQL／帳號／資料遷移 → systemd app → Caddy HTTPS → 驗收。 |
| 機密 | 私有 app 設定在 `/etc/streamtogether/streamtogether.env`，root:streamtogether 0640；Caddy 只讀網域及 email。Git 已排除 `.env`、`*.env`、私鑰、虛擬環境與資料庫；已追蹤忽略檔查詢無輸出。Git 忽略規則不能阻止使用者刻意 `git add -f`，也不保護任意命名的秘密檔。 |
| 資料 | SQLite 備份使用 backup API、唯讀來源及 exclusive create；MySQL 匯入拒絕非空目標，保留帳號／訊息欄位與 ID，驗證摘要才提交。不遷移登入工作階段，之後需重新登入。 |
| HTTPS／WebSocket | 公開入口是 Caddy 80／443，全部 URI 代理至 127.0.0.1:5000，保留 `/socket.io/`；Gunicorn 固定 1 個 gthread worker、100 threads。網域格式通過，但 DNS、憑證、101 與負載仍未實測。 |
| 刪除／公開資料庫 | 沒有 mkfs、wipefs、刪 datadir、DROP、TRUNCATE 或公開 MySQL 的執行指令。備份程式只清理由自身建立的失敗目的檔；安裝指南只刪除自己暫建的 policy-rc.d。這些不是清除既有資料。 |
| 覆寫風險 | setup 不重建既有 venv，但 pip install 會調整其中依賴；指南的 install 可以覆寫既有設定，unzip -n 也可能混合新舊檔案。本清單的新機流程遇既有目錄／自訂設定即停止，不宣稱任何情況都不覆寫。 |

本次重跑部署相關測試共 **40 項：38 通過、0 失敗、2 跳過**（Bash、Caddy 原生檢查），`pip check` 通過。測試使用暫存資料與 MySQL 替身，沒有連線真實 MySQL。原 `step05-release.zip` 的 manifest 與檢查時的來源一致；本清單不在封裝工具固定清單內，可留在 Windows 作操作手冊。

## A. 現在可執行：Ubuntu 唯讀盤點

以下在你已成功登入的 Ubuntu 終端機執行，不是在 Windows PowerShell 執行。

### A1. 第一個安全指令

```bash
cat /etc/os-release
```

預期：`ID=ubuntu`、`VERSION_ID="24.04"`。`PRETTY_NAME` 顯示實際小版本，以 VM 輸出為準。若 VERSION_ID 不符，先停止，不修改系統辨識檔或跳過腳本檢查。

### A2. 身分、架構與 Python

```bash
whoami
hostnamectl --static
uname -m
python3 --version
systemctl --version
```

預期：登入身分為 `B11330025`；hostname 不一定與 Azure 資源名稱大小寫完全相同。架構通常為 x86_64 或 aarch64，需記錄；Python 須至少 3.11，Ubuntu 24.04 一般使用系統 Python 3.12。不替換 `/usr/bin/python3`，不使用全機 sudo pip。

### A3. 服務、帳號與監聽埠

```bash
command -v mysql caddy || true
systemctl is-active mysql caddy streamtogether || true
getent passwd streamtogether || true
getent group streamtogether || true
sudo ss -ltnp
sudo ls -ld /opt/streamtogether /etc/streamtogether /var/lib/streamtogether /etc/caddy /var/lib/mysql /usr/sbin/policy-rc.d
```

預期：未安裝的命令／帳號沒有輸出，服務可能顯示 inactive／unknown，目錄不存在會顯示找不到，這些是盤點結果。SSH 通常已監聽 22。若已有 MySQL／Caddy、80／443／5000 使用者、專題帳號／群組或資料目錄，先記錄並停止新機安裝，不停止未知服務、不覆蓋設定。尤其確認既有 streamtogether 群組不是其他用途。

### A4. DNS、時間與主機防火牆

```bash
getent ahostsv4 streamtogether-l12-2026.japaneast.cloudapp.azure.com
timedatectl status
if command -v ufw >/dev/null 2>&1; then sudo ufw status verbose; fi
```

預期：DNS 回傳與 Azure Portal 中 L12 公用 IP 一致的位址；時間同步正常。這些命令不會開埠。UFW 狀態不代表 Azure NSG 狀態；本次不執行 ufw allow／enable 或 Azure 變更。

**在這裡先停下。** 可以提供 A1～A4 的非機密輸出進一步核對；不要貼 `.env`、私鑰、Cookie、密碼或 token。ACME 聯絡 email、可信管理 IP、有效 NSG 與既有服務狀態尚待確認。

## B. 日後確認後才執行：新機部署

本區目前不執行。前提是 A 區完成盤點且確認新機流程適用，已同意安裝／啟動服務、安排資料切換時段、確認 DNS 與 NSG。Ubuntu 與 PowerShell 命令不可混貼。

### B1. Windows：建立正式封裝與 SQLite 一致快照

SQLite 線上備份 API 支援 WAL，可在 Flask 持續執行時建立一致快照，不需要為了 B1 停站。這份快照只代表備份時點；正式切換當下需另安排停止舊網站寫入，再做最後快照。未經使用者同意，不停止目前網站。若之後又產生新帳號／訊息，不能用舊備份冒充最新資料。

```powershell
Set-Location -LiteralPath 'C:\Users\user\OneDrive\桌面\streamtogether'
$ReleaseStamp = Get-Date -Format 'yyyyMMdd-HHmmss-ffff'
$ReleasePath = "instance/backups/l12-$ReleaseStamp.zip"
$BackupPath = "instance/backups/l12-$ReleaseStamp.sqlite3"
New-Item -ItemType Directory -Path instance/backups -Force | Out-Null
.\.venv\Scripts\python.exe -m deploy.package_release --production --output $ReleasePath
if ($LASTEXITCODE -ne 0) { throw '封裝失敗，停止。' }
.\.venv\Scripts\python.exe -m deploy.backup_sqlite --source instance/streamtogether.sqlite3 --destination $BackupPath
if ($LASTEXITCODE -ne 0) { throw '備份失敗，停止。' }
.\.venv\Scripts\python.exe -m deploy.migrate_sqlite_to_mysql --source $BackupPath
if ($LASTEXITCODE -ne 0) { throw '來源檢查失敗，停止。' }
Get-FileHash -LiteralPath $ReleasePath,$BackupPath -Algorithm SHA256
$ReleaseStamp
```

預期：三個 Python 命令各自成功才繼續；正式封裝只含網站、必要部署工具、靜態資源／授權及空白範本，排除測試與開發文件。SQLite 備份含帳號雜湊與聊天等私人資料，必須與 ZIP 分開私有保存。備份為新檔，預覽顯示 `plan_only`、`mysql_contacted:false`，並有 users／messages 筆數與摘要。保留時間戳及 hash。若本機 SQLITE_PATH 不是預設值，先改 `--source`，不要建立另一個空資料庫。

### B2. Windows：上傳至新的私有批次目錄

使用你已驗證成功的 SSH 身分／私鑰選項；以下採已設定好的 OpenSSH 身分。若原命令需要 `-i`，SSH／SCP 都保留該選項，不把私鑰複製進專案。這些是將來由你執行的命令，本次 Codex 沒有執行。

```powershell
$VmTarget = 'B11330025@streamtogether-l12-2026.japaneast.cloudapp.azure.com'
$RemoteBatch = "streamtogether-upload/$ReleaseStamp"
ssh $VmTarget "umask 077; mkdir -p streamtogether-upload && chmod 0700 streamtogether-upload && mkdir '$RemoteBatch'"
if ($LASTEXITCODE -ne 0) { throw '建立新的上傳目錄失敗，停止。' }
scp $ReleasePath "${VmTarget}:$RemoteBatch/release.zip"
if ($LASTEXITCODE -ne 0) { throw '來源封裝上傳失敗，停止。' }
scp $BackupPath "${VmTarget}:$RemoteBatch/cutover.sqlite3"
if ($LASTEXITCODE -ne 0) { throw '資料備份上傳失敗，停止。' }
```

預期：每條命令成功；批次目錄必須是新的。mkdir 失敗不得繼續 scp，否則仍有覆寫舊上傳檔的可能。保留主機金鑰驗證，不用 StrictHostKeyChecking=no。不要上傳 `.env`、`.venv` 或原始 SQLite 主檔。

### B3. Ubuntu：核對上傳與新目錄條件

將下面時間戳換成 B1 實際值：

```bash
BATCH='填入 B1 的 ReleaseStamp'
UPLOAD="$HOME/streamtogether-upload/$BATCH"
sha256sum "$UPLOAD/release.zip" "$UPLOAD/cutover.sqlite3"
sudo test ! -e /opt/streamtogether && sudo test ! -L /opt/streamtogether
```

預期：兩個 hash 與 Windows 一致；最後一條 exit status 為 0。已存在 `/opt/streamtogether` 時停止，不能用 unzip -n 混合新舊版本。既有部署須另外備份、比較及規劃更新。

### B4. Ubuntu：建立來源並先檢查 Bash 計畫

只有 B3 新目錄條件通過才執行：

```bash
sudo apt-get update
sudo apt-get install -y unzip
sudo install -d -m 0755 /opt/streamtogether
sudo unzip -n "$UPLOAD/release.zip" -d /opt/streamtogether
cd /opt/streamtogether
bash -n deploy/setup.sh
bash deploy/setup.sh --plan
```

預期：解壓成功，檔案可供服務帳號讀取；bash -n 無輸出且成功，--plan 只列計畫、不安裝。所有來源須由可信管理者維護，服務帳號不應有修改權限。

### B5. Ubuntu：Python、venv 與 Flask-SocketIO／Gunicorn

```bash
cd /opt/streamtogether
sudo bash deploy/setup.sh --apply
.venv/bin/python --version
.venv/bin/python -m pip check
.venv/bin/python -m pip show Flask Flask-SocketIO simple-websocket PyMySQL gunicorn
```

預期：腳本建立專用無登入帳號、私有目錄與空白環境檔，安裝部署依賴；pip check 正常，Gunicorn 使用 deploy/requirements.txt 固定版本。此時尚未啟動網站、MySQL 或 Caddy。若腳本拒絕既有帳號／目錄／venv，不刪除它們來繞過檢查。

### B6. Ubuntu：安裝 MySQL／Caddy，延後自動啟動

先配置 Caddy 官方 stable 套件來源，再用暫時 policy-rc.d 安裝 mysql-server／caddy。不要直接略過 policy 改成裸 apt install，Caddy 套件可能自行啟動。下面對既有來源設定會先停止，交由管理員確認，不覆寫。

執行入口及安裝後檢查：

```bash
(
set -euo pipefail
cd /opt/streamtogether
sudo test ! -e /usr/share/keyrings/caddy-stable-archive-keyring.gpg
sudo test ! -L /usr/share/keyrings/caddy-stable-archive-keyring.gpg
sudo test ! -e /etc/apt/sources.list.d/caddy-stable.list
sudo test ! -L /etc/apt/sources.list.d/caddy-stable.list
)
```

前兩個存在性檢查均成功才執行：

```bash
(
set -euo pipefail
sudo apt-get install -y debian-keyring debian-archive-keyring apt-transport-https curl gnupg
PACKAGE_TMP=$(mktemp -d)
curl --fail --silent --show-error --location https://dl.cloudsmith.io/public/caddy/stable/gpg.key -o "$PACKAGE_TMP/caddy.key"
curl --fail --silent --show-error --location https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt -o "$PACKAGE_TMP/caddy.list"
sudo gpg --dearmor --output /usr/share/keyrings/caddy-stable-archive-keyring.gpg "$PACKAGE_TMP/caddy.key"
sudo install -m 0644 "$PACKAGE_TMP/caddy.list" /etc/apt/sources.list.d/caddy-stable.list
sudo chmod 0644 /usr/share/keyrings/caddy-stable-archive-keyring.gpg
sudo apt-get update
)
```

預期：官方 stable 來源加入且更新成功。暫存目錄由 mktemp 新建，不覆蓋其他檔案；不將網路內容直接交給 shell 執行。再安裝服務套件：

```bash
sudo bash <<'SH'
set -euo pipefail
policy=/usr/sbin/policy-rc.d
if [ -e "$policy" ] || [ -L "$policy" ]; then
    printf '%s\n' '已有 policy-rc.d；保留原檔，請先檢查。' >&2
    exit 1
fi
(set -o noclobber; printf '#!/bin/sh\nexit 101\n' > "$policy")
trap 'rm -f -- /usr/sbin/policy-rc.d' EXIT
chmod 0755 "$policy"
apt-get install -y mysql-server caddy
SH
```

套件安裝成功後檢查：

```bash
mysql --version
caddy version
sudo ss -ltnp
```

預期：MySQL 8、Caddy 已安裝，尚未提供正式網站。若 `/usr/sbin/policy-rc.d` 已存在，原程序會停止並保留，先請管理員檢查。指南中的 rm -f 僅清理它新建的暫時 policy，不移除既有 policy 或資料庫。

### B7. Ubuntu：填正式環境，產生缺少的密鑰

```bash
cd /opt/streamtogether
sudoedit /etc/streamtogether/streamtogether.env
```

填入以下公開設定，其他欄位保留範本；ACME_EMAIL 必須換成能收信的實際聯絡信箱，不可直接使用下列提示文字：

```dotenv
APP_DOMAIN=streamtogether-l12-2026.japaneast.cloudapp.azure.com
ACME_EMAIL=填入實際聯絡信箱
FLASK_DEBUG=0
SESSION_COOKIE_SECURE=1
DATABASE_BACKEND=mysql
MYSQL_HOST=127.0.0.1
MYSQL_PORT=3306
MYSQL_DATABASE=streamtogether
MYSQL_USER=streamtogether
TURN_ENABLED=0
TURN_URLS=
TURN_SHARED_SECRET=
```

只產生缺少的 SECRET_KEY／MYSQL_PASSWORD；已有值不重產，不在終端機印出秘密：

```bash
cd /opt/streamtogether
sudo .venv/bin/python - <<'PY'
import secrets
from dotenv import dotenv_values, set_key
path = '/etc/streamtogether/streamtogether.env'
settings = dotenv_values(path, interpolate=False)
for key in ('SECRET_KEY', 'MYSQL_PASSWORD'):
    if not settings.get(key):
        set_key(path, key, secrets.token_hex(32), quote_mode='never')
print('已填補缺少的密鑰；沒有顯示數值。')
PY
```

再檢查設定：

```bash
cd /opt/streamtogether
sudo chown root:streamtogether /etc/streamtogether/streamtogether.env
sudo chmod 0640 /etc/streamtogether/streamtogether.env
sudo -u streamtogether .venv/bin/python -m deploy.check_config --env-file /etc/streamtogether/streamtogether.env
```

預期：PASS。此工具不連資料庫、不啟動 Flask，尚不能證明密碼可登入 MySQL。範本空值、email 提示字或錯誤網域應被拒絕。不能 source 此環境檔或把內容貼進 Git／聊天。

### B8. Ubuntu：先限制 MySQL，再初始化專用帳號

先確認專用設定尚不存在：

```bash
sudo test ! -e /etc/mysql/mysql.conf.d/streamtogether.cnf && sudo test ! -L /etc/mysql/mysql.conf.d/streamtogether.cnf
```

預期：exit status 0。若存在先停止、比較及備份，不覆寫。確認無其他既有 MySQL 用途後：

```bash
cd /opt/streamtogether
sudo install -m 0644 deploy/mysql/streamtogether.cnf /etc/mysql/mysql.conf.d/streamtogether.cnf
sudo systemctl enable --now mysql
sudo ss -ltnp
```

預期：3306 及啟用時的 33060 只監聽 127.0.0.1，不是 0.0.0.0 或 [::]。此 install 是首次安裝；已有設定不能用它當更新工具。

經 Unix socket 使用 root 建立指定 DB 與 app 帳號，密碼讀自私有環境檔：

```bash
cd /opt/streamtogether
sudo .venv/bin/python - <<'PY'
import re
import pymysql
from dotenv import dotenv_values
cfg = dotenv_values('/etc/streamtogether/streamtogether.env', interpolate=False)
db, user, password = (cfg.get(key) or '' for key in ('MYSQL_DATABASE', 'MYSQL_USER', 'MYSQL_PASSWORD'))
if not re.fullmatch(r'[A-Za-z][A-Za-z0-9_]{0,63}', db):
    raise SystemExit('資料庫名稱不合法。')
if not re.fullmatch(r'[A-Za-z][A-Za-z0-9_]{0,31}', user) or user.lower() in ('root', 'mysql', 'admin'):
    raise SystemExit('必須使用合法的專用帳號。')
if cfg.get('MYSQL_HOST') != '127.0.0.1' or not password:
    raise SystemExit('僅允許 loopback，且必須設定密碼。')
conn = pymysql.connect(user='root', unix_socket='/var/run/mysqld/mysqld.sock', autocommit=True)
try:
    with conn.cursor() as cur:
        cur.execute('SELECT 1 FROM mysql.user WHERE User=%s AND Host=%s', (user, '127.0.0.1'))
        if cur.fetchone():
            raise SystemExit('帳號已存在，停止並保留原設定。')
        cur.execute('SELECT 1 FROM INFORMATION_SCHEMA.SCHEMATA WHERE SCHEMA_NAME=%s', (db,))
        if cur.fetchone():
            raise SystemExit('資料庫已存在，先盤點與備份，不繼續新機建立。')
        cur.execute(f'CREATE DATABASE `{db}` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin')
        cur.execute('CREATE USER %s@%s IDENTIFIED BY %s', (user, '127.0.0.1', password))
        grant_db = db.replace('_', '\\_')
        cur.execute(f'GRANT SELECT, INSERT, UPDATE, CREATE, ALTER, INDEX, REFERENCES ON `{grant_db}`.* TO %s@%s', (user, '127.0.0.1'))
except pymysql.MySQLError:
    raise SystemExit('建立未完成，請管理員檢查；不顯示原始錯誤或密碼。') from None
finally:
    conn.close()
print('專用資料庫與帳號已建立；沒有顯示密碼。')
PY
```

預期不顯示密碼；帳號／資料庫已存在就停止。DDL 隱式提交，部分失敗時保留狀態，不刪除重試。僅授權專題 schema 的 SELECT／INSERT／UPDATE／CREATE／ALTER／INDEX／REFERENCES，不授權 DROP、DELETE、GRANT OPTION 或 *.*。目前 app 啟動也會檢查／補齊結構，因此不能只給 SELECT／INSERT。

### B9. Ubuntu：保留 SQLite，匯入全新 MySQL

```bash
(
set -euo pipefail
cd /opt/streamtogether
sudo .venv/bin/python -m deploy.backup_sqlite --source "$UPLOAD/cutover.sqlite3" --destination /var/lib/streamtogether/backups/cutover.sqlite3
sudo chown root:streamtogether /var/lib/streamtogether/backups/cutover.sqlite3
sudo chmod 0640 /var/lib/streamtogether/backups/cutover.sqlite3
sudo -u streamtogether .venv/bin/python -m deploy.init_mysql --env-file /etc/streamtogether/streamtogether.env --check
)
```

預期：備份新建且完整性正常；若目的已存在，停止並改新檔名，不能繼續後續命令。init_mysql --check **會連 MySQL**，只檢查結構；新庫缺表可能失敗，只有已確認為全新空白目標時才繼續下一段。

```bash
cd /opt/streamtogether
sudo -u streamtogether .venv/bin/python -m deploy.init_mysql --env-file /etc/streamtogether/streamtogether.env --apply
sudo -u streamtogether .venv/bin/python -m deploy.migrate_sqlite_to_mysql --source /var/lib/streamtogether/backups/cutover.sqlite3
```

預期：schema_ok；來源預覽的 users／messages count、摘要與 Windows 相同。此時還沒有匯入，預覽不連 MySQL。人工核對正確後才執行：

```bash
cd /opt/streamtogether
sudo -u streamtogether .venv/bin/python -m deploy.migrate_sqlite_to_mysql --source /var/lib/streamtogether/backups/cutover.sqlite3 --env-file /etc/streamtogether/streamtogether.env --apply
```

預期：committed、摘要一致、source_preserved:true、login_again_required:true。保留 Windows 原 SQLite 與備份。任一目標表非空會拒絕，不能清空重跑；COMMIT 連線中斷時先核對目標狀態，不假定成功或失敗。DDL 隱式提交與資料 INSERT 交易分開處理。

### B10. Ubuntu：Caddy 公開設定與既有檔案保護

```bash
cd /opt/streamtogether
sudo test ! -e /etc/systemd/system/streamtogether.service && sudo test ! -L /etc/systemd/system/streamtogether.service
sudo test ! -e /etc/systemd/system/caddy.service.d/streamtogether.conf && sudo test ! -L /etc/systemd/system/caddy.service.d/streamtogether.conf
sudo test ! -e /etc/caddy/streamtogether.env && sudo test ! -L /etc/caddy/streamtogether.env
sudo ls -l /etc/caddy/Caddyfile
```

預期：前 3 條成功。Caddy 套件通常已放置預設 Caddyfile，必須先確認只是套件預設檔、沒有其他網站，並備份後才取代；不能聲稱 install 會自動避免覆寫。若任何專題設定已存在，停止新機流程。

先備份 Caddyfile，以下目的檔已存在時 cp -n 可能不報錯，因此務必核對且只執行一次：

```bash
BACKUP_STAMP=$(date -u +%Y%m%dT%H%M%S%N)
sudo cp --no-clobber --preserve=mode,ownership,timestamps /etc/caddy/Caddyfile "/etc/caddy/Caddyfile.before-l12-$BACKUP_STAMP"
sudo ls -l "/etc/caddy/Caddyfile.before-l12-$BACKUP_STAMP"
```

預期：新備份存在，原檔仍在。確認上述條件後安裝範本：

```bash
(
set -euo pipefail
cd /opt/streamtogether
sudo test ! -e /etc/systemd/system/streamtogether.service
sudo test ! -e /etc/systemd/system/caddy.service.d/streamtogether.conf
sudo install -m 0644 deploy/streamtogether.service /etc/systemd/system/streamtogether.service
sudo install -m 0644 deploy/Caddyfile /etc/caddy/Caddyfile
sudo install -d -m 0755 /etc/systemd/system/caddy.service.d
sudo install -m 0644 deploy/caddy.service.d/streamtogether.conf /etc/systemd/system/caddy.service.d/streamtogether.conf
)
```

再以 exclusive create 產生 Caddy 的公開環境檔，只複製 APP_DOMAIN、ACME_EMAIL：

```bash
(
set -euo pipefail
cd /opt/streamtogether
sudo .venv/bin/python - <<'PY'
import os
from dotenv import dotenv_values
from deploy.check_config import valid_domain, valid_email
cfg = dotenv_values('/etc/streamtogether/streamtogether.env', interpolate=False)
if not valid_domain(cfg.get('APP_DOMAIN')) or not valid_email(cfg.get('ACME_EMAIL')):
    raise SystemExit('網域或 email 格式錯誤，停止。')
os.umask(0o077)
with open('/etc/caddy/streamtogether.env', 'x', encoding='utf-8') as output:
    for key in ('APP_DOMAIN', 'ACME_EMAIL'):
        output.write(f'{key}={cfg[key]}\n')
print('Caddy 公開設定已建立；沒有複製 app 密鑰。')
PY
sudo chown root:caddy /etc/caddy/streamtogether.env
sudo chmod 0640 /etc/caddy/streamtogether.env
)
```

預期：新檔 root:caddy 0640；已有檔案會拒絕建立，立即停止，不能接著變更原檔權限。

### B11. Ubuntu：先驗證，啟動 app，再啟動 Caddy

```bash
cd /opt/streamtogether
sudo -u streamtogether .venv/bin/python -m deploy.check_config --env-file /etc/streamtogether/streamtogether.env
sudo -u caddy -H .venv/bin/python -m deploy.validate_caddy --env-file /etc/caddy/streamtogether.env --config /etc/caddy/Caddyfile
sudo systemd-analyze verify /etc/systemd/system/streamtogether.service
```

預期：全部成功才繼續；systemd-analyze verify 正常通常沒有輸出。此時檢查不是公開網站驗收。Gunicorn／systemd／Caddy 原生結果必須以 VM 實際輸出為準。

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now streamtogether
curl --fail http://127.0.0.1:5000/health
```

預期：app active；health 回傳 service=streamtogether、status=ok；5000 僅 loopback。失敗先查 app 日誌，不啟動 Caddy 或對外公開 5000。成功後才執行：

```bash
sudo systemctl enable --now caddy
sudo systemctl status mysql streamtogether caddy --no-pager
```

預期：三個服務 active。Caddy 使用獨立公開環境檔，drop-in 移除套件的 --environ，不把 app 密鑰寫進日誌。

### B12. Ubuntu／Chrome：HTTPS、WebSocket 與資料驗收

```bash
curl --head http://streamtogether-l12-2026.japaneast.cloudapp.azure.com/
curl --fail https://streamtogether-l12-2026.japaneast.cloudapp.azure.com/health
sudo ss -ltnp
sudo journalctl -u streamtogether -n 50 --no-pager
sudo journalctl -u caddy -n 50 --no-pager
```

預期：HTTP 轉 HTTPS，公開憑證有效，不使用 curl -k；health 正常；MySQL、Gunicorn、Caddy 管理 API 不對外監聽。再由 Windows／外部瀏覽器開啟同一 HTTPS 網域，排除 VM 內可通但外部 NSG 阻擋的情況。

Chrome 人工驗收：原帳號登入與聊天歷史保留、兩帳號即時聊天、訪客觀看／登入聊天權限、Camera／Voice、不同觀眾配對；DevTools Network → WS 確認 `/socket.io/` 有 101 與持續 frames，僅 polling 不當作 WebSocket 通過。HTTPS 不保證所有 NAT 下影音可直連，TURN 尚未整合。靜音、關鏡頭、斷線重連與跨網路都逐項記錄，不能以模擬測試代替。

## 網路規劃與停下條件

NSG／主機防火牆待人工確認：TCP 80／443 公開；TCP 22 僅可信管理 IP／核准管理路徑；3306／33060／5000／2019 不公開。Caddy 範本只啟用 HTTP/1.1、HTTP/2，無需 UDP 443；TURN 的 3478、5349、relay 範圍本次不開。本清單不提供自動修改 NSG／UFW 的命令。

發現既有資料、設定或服務，或任一步與預期不同，就停在該步。不要刪 VM／磁碟／資料庫、格式化、用 DROP／TRUNCATE 或 git reset／clean 解決。本次沒有改動部署腳本或建立新發佈 ZIP；日後部署用 B1 的新封裝，避免把手上舊檔當最新版本。

官方參考：[Flask-SocketIO 部署](https://flask-socketio.readthedocs.io/en/latest/deployment.html)、[Caddy WebSocket 反向代理](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)、[Caddy 自動 HTTPS](https://caddyserver.com/docs/automatic-https)、[Ubuntu os-release](https://manpages.ubuntu.com/manpages/noble/man5/os-release.5.html)。
