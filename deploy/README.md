# Step 05：Azure VM 與 HTTPS 部署材料

截至 **2026/11/10**，L12 已完成基本部署。B1～B9（含 SQLite → MySQL 遷移及資料驗證）由使用者回報完成；B10～B11 的 Caddy 備份／原生驗證、MySQL／StreamTogether／Caddy 為 active／enabled，以及管理連接埠僅監聽 loopback，已由終端機截圖確認。B12 外部檢查 34 通過、0 失敗；使用者人工確認既有帳號登入狀態、舊訊息、即時聊天與重整後保留，以及 Azure 觀眾基本影像／聲音正常。

**使用者回報 L12 現已停止並解除配置**，本次沒有連線複核，也不啟動或重新部署。此資料夾保留可本機檢查的工具及原始新機指南，**不得重跑已完成的正式資料遷移**，或直接以新機指令覆寫既有環境。後續遠端操作須確認範圍，設定變更前先備份，保留所有既有帳號及聊天資料。

靜音、鏡頭開關、停重播、重連、多觀眾、跨裝置／跨網路、登出撤銷及 VM 重開機恢復仍未完成人工驗收；有效 Azure NSG 也尚待另行複核。coturn、禮物及表情留待後續階段。

完整 Windows PowerShell／Ubuntu 步驟、資料遷移、NSG、驗收及回復流程見 [DEPLOY.md](DEPLOY.md)。日常 Windows 啟動方式仍是專案根目錄的 `python app.py`。

正式架構：Azure Ubuntu 24.04 單一 VM，Caddy 提供 HTTPS／WebSocket，Gunicorn 使用 1 個 gthread worker、100 threads，在 `127.0.0.1:5000` 執行既有 Flask-SocketIO，MySQL 8 限制於 loopback。systemd 管理應用程式；WebRTC 影音仍由瀏覽器建立連線，Caddy 代理網站與 signaling。coturn 留待後續階段。

| 檔案 | 用途／副作用 |
| --- | --- |
| `setup.sh` | 預設 `--plan`；明確 `--apply` 才準備 Ubuntu Python、帳號、目錄及虛擬環境，不安裝／啟動 MySQL、Caddy 或調整防火牆 |
| `Caddyfile`、`caddy.service.d/`、`caddy.env.example` | HTTPS、WebSocket 代理與 Caddy 公用環境檔範本 |
| `gunicorn.conf.py`、`wsgi.py`、`streamtogether.service` | 單 worker 正式入口與 systemd 範本 |
| `.env.example`、`requirements.txt`、`mysql/streamtogether.cnf` | 無密鑰環境範本、正式 Python 依賴、MySQL loopback 設定 |
| `check_config.py` | 不連資料庫、不啟動服務的環境設定檢查 |
| `validate_caddy.py` | 日後已有 Caddy 時進行原生設定驗證；只載入網域與 ACME email |
| `package_release.py` | 允許清單原始碼 ZIP，不包含 `.env`、SQLite、私鑰、虛擬環境或 PDF |
| `backup_sqlite.py` | 使用 SQLite backup API 建立新備份，不覆蓋既有檔案 |
| `init_mysql.py` | 預設唯讀檢查；明確 `--apply` 才建立／補齊資料表，不建立 DB／帳號、不刪表 |
| `migrate_sqlite_to_mysql.py` | 預設規劃；明確 `--apply` 才向空白目標遷移帳號與聊天，不更動來源 SQLite |

不要把正式 `.env`、SSH 私鑰、資料備份、資料庫密碼或 TURN 共用金鑰放進此目錄。正式設定存放在 VM 的 `/etc/streamtogether/`，與原始碼分開；Caddy 環境檔只含網域與 email。
