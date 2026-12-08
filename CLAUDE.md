# StreamTogether：Claude 協作入口

開始工作前先閱讀 [AGENTS.md](AGENTS.md)、[README.md](README.md) 與 [CONTRIBUTING.md](CONTRIBUTING.md)。AGENTS.md 是本專案共用的開發規則；任務範圍依使用者當次明確指示決定。

- 保持 HTML／CSS／Vanilla JavaScript、Flask／Flask-SocketIO、WebRTC、SQLite／MySQL、Caddy／systemd 的既有架構。
- Azure 已完成基本部署與驗收，VM 目前運作中，正式網站已經是多房間（2026/12/7 切換）；沒有新的明確授權時，不登入、啟動、部署或變更雲端資源。
- 正式 SQLite → MySQL 遷移已完成，不重跑遷移、不清空或重建資料庫，不覆蓋既有設定或備份。
- `.env`、金鑰、資料庫、備份、日誌及 `instance/` 都是私人資料，不提交、上傳或顯示內容。設定範例只保留空白秘密欄位。
- 使用自己的工作分支，提出 Pull Request 供組員審查；不 force push、不直接覆蓋別人的工作。Push 與合併依當次授權範圍進行。
- 修改前說明檔案範圍，完成後回報測試結果與尚未人工驗收的項目。模擬測試不能取代實體 Camera／Voice、重連與跨網路驗收。
- 本機測試使用隔離 SQLite；不以正式 MySQL 作測試庫。測試命令與安全檢查見 CONTRIBUTING.md。

不要把 GitHub 連接器的讀取檔案功能視為已提交程式；需要改版時，在本機 clone 或 Claude Code 的工作分支完成修改、測試與 Pull Request。
