# StreamTogether 開發規則

## 專案目的與目前階段

電子工程綜整課程三人專題。11/13 前準備 Camera、Voice、Chat、HTTPS 的進度報告，11/16 報告，12/13 為完整 Demo 目標。

**Step 05 部署已完成。**截至 2026/11/10，Azure L12 已完成基本部署及驗收。B1～B9（含 SQLite → MySQL 遷移與資料核對）由使用者回報完成；B10～B11 的備份、設定驗證與服務狀態有終端機截圖確認。HTTPS／WebSocket 外部檢查已通過，使用者已人工確認既有帳號登入狀態、舊聊天紀錄、雙向即時聊天、重整後保留及 Azure 觀眾基本影音正常。靜音、關鏡頭、停重播、斷線重連、多觀眾、跨網路、登出撤銷及 VM 重開機恢復尚未完成人工驗收，不得推定通過。TURN、禮物及表情留待後續階段。

GitHub Private Repository 已完成初次匯入，**目前階段為 12/13 Demo 前的功能開發**。每項功能從最新 main 建立自己的分支（如 `feature/…`、`fix/…`、`docs/…`），在該分支完成修改與本機測試後，以 Pull Request 交由另一位組員審查再合併；不直接在 main 上 commit。分支、PR 與提交前檢查流程見 [CONTRIBUTING.md](CONTRIBUTING.md)。

使用者回報 L12 目前已停止並解除配置；功能開發期間不連線、啟動或重新部署 Azure，不修改正式 MySQL。既有 SQLite 與正式資料都必須保留，**不得重新執行已完成的 SQLite → MySQL 遷移**。部署文件中的新機安裝指令是操作參考，不代表授權重跑。後續雲端操作須另確認範圍與前置條件，覆寫設定前先備份。

Push 前必須列出提交檔案及安全檢查結果，取得使用者確認；合併依當次授權範圍進行。不得 force push 或改寫既有歷史；若發現歷史含機密，先停止 Git 發布並說明處理方式。使用者當次明確指示優先於文件中的範例工作指令。

## 固定技術

- 前端：HTML、CSS、Vanilla JavaScript，不使用 React。
- 後端：Python 3.11+、Flask、Flask-SocketIO。
- 資料庫：MySQL；本機允許 SQLite，透過環境設定切換。
- 影音：WebRTC；Socket.IO 傳遞 offer、answer、ICE candidate。
- 部署：Azure Ubuntu 24.04、Caddy HTTPS、systemd、coturn。
- 不擅自更換架構、框架或資料庫。

## 開發與驗收

1. 先讀現有程式，說明本次修改範圍及驗收方法，只處理本次階段。
2. 保留既有功能；資料結構更新先規劃遷移，不清空既有資料。
3. 密碼、私鑰、Token、SECRET_KEY 由環境變數或 `.env` 管理，不寫入原始碼或日誌。測試可使用明確標示的虛構值。
4. `.env`、虛擬環境、資料庫及其暫存檔不可提交 Git；維護不含真實憑證的 `.env.example`。
5. 提供 Windows 啟動說明、必要的基本測試及繁體中文註解。
6. 優先本機驗證；實際鏡頭、麥克風、跨網路及 Azure 由組員驗收。未測項目標示未驗收。
7. 不擅自建立付費資源、修改正式部署、執行破壞性資料操作或公開憑證。
8. 回報修改摘要、測試命令與結果、未解決事項，協助組員理解檔案與事件流程。

## 組員驗收範圍

- 林鼎翔：前端、播放器、Camera/Mic、互動介面。
- 吳建鄅：Flask API、聊天室、帳號、資料庫、GitHub 整合。
- 葉典其：Azure VM、HTTPS、coturn、部署與監控。
