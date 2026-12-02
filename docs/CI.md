# GitHub Actions 回歸測試

`StreamTogether regression` 在 push、pull request 執行。Ubuntu 24.04 上分別驗證 Python 3.11、3.12 與 Node.js 24。Python 安裝 `requirements.txt`，檢查套件相依並執行全套 unittest。Node 直接執行現有 `tests/*.mjs`。

每個 job 使用新的 Git checkout 與 runner 暫存目錄。Python 使用 SQLite，停用 MySQL 整合、STUN／TURN 和 dotenv 自動載入，執行前也確認 checkout 內沒有 `.env` 或 `.flaskenv`。各 job 有逾時限制，無需配置 GitHub Secrets。

## 既有環境條件

- 三個真實 MySQL 測試原本就需 `STREAMTOGETHER_TEST_MYSQL=1` 與獨立測試庫。一般 CI 保持跳過。
- Ubuntu 提供 Bash，原有 Bash 規劃測試會執行。Caddy 原生驗證依 runner 是否有 `caddy` 決定。
- 查看 Actions 的 Python／JavaScript job 日誌，以實際 skip 清單及 assertion 結果為準。這份 workflow 未觸發遠端執行前，只有本機驗證紀錄。
