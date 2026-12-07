# PR19：多頻道頁面與控制台

> **2026/12 更新**：正式 MySQL 也能開多房間了（PR #134）。設計與決定見 [docs/MULTIROOM-MYSQL.md](docs/MULTIROOM-MYSQL.md)，遷移、切換與退路見 `deploy/DEPLOY.md` 第 20 節。下文是當時的紀錄；其中「MySQL 多房間尚未實作」「啟用時拒絕 MySQL」的說法已不適用。

本階段僅 Windows 本機開發及 GitHub 協作，不連 Azure、不操作正式 MySQL、不部署、不自行合併。由尚未合併的 PR18 `b86eb4e` 建立 `feature/channel-pages`，PR base 為 `feature/multiroom-isolation`。合併順序為 PR17 → PR18 → PR19，每次依賴合併後再調整下一個 PR 的 base 並檢查差異。

## 功能與相容

- 完成 pages_v1 且啟用 MULTIROOM_ENABLED 後，首頁顯示所有正在直播的頻道；公開 API `/api/channels` 提供搜尋、分類、最新／觀眾數／名稱排序、直播／全部／追蹤列表及每頁 24 頻道分頁。每 15 秒更新，離頁或背景時停止請求，返回再恢復。
- 卡片有標題、主播、LIVE／離線、觀看分頁數、分類、標籤及當場縮圖。無結果、尚未追蹤、未登入與暫時連線錯誤均有提示。離線頻道列表不建立 RoomContext。
- `/channels/<slug>` 為固定分享網址，英文大小寫導向相同 canonical URL；名稱可用中文、空格及 Emoji，slug 沿用 PR17 不可變規則，不要求查詢資料庫 ID。
- `/settings/channel` 編輯自己的名稱、簡介、預設直播標題、描述、分類及標籤，並上傳／移除頭像與封面。圖片只收最多 256 KB、1280×720 的 JPEG，沿用既有結構清理移除 EXIF 等；不新增影像依賴，不解碼像素，壞圖仍需瀏覽器回退。
- 追蹤／取消追蹤為登入後的 CSRF 表單與交易，複合主鍵避免重複；不可追蹤自己。我的追蹤列表包含已離線的頻道。
- `/studio` 導向自己的主播控制台；直播中標題／縮圖、鏡頭／麥克風、聊天室、投票、禮物與點數沿用 PR18。儲存分類／描述等資料使用 CSRF 表單非同步送出，保留 WebRTC，不改目前場次或配對。預設標題供下次開播，當場標題仍用原本「更新標題」。
- 觀看頁沿用原 WebRTC／聊天／投票／禮物／排行榜與全螢幕／劇場模式，加上頻道資訊、追蹤、分享及離線提示。切房透過完整頁面導覽，沿用 pagehide 的 peer／track／timer／Socket 清理，不在舊 Socket 改頻道。
- 共用深淺色切換、系統偏好、跨分頁偏好同步、鍵盤 focus／略過導覽及行動版排版。無 JavaScript 時仍能瀏覽列表、追蹤及設定；影音需要 JavaScript。
- 沒有 pages_v1 的舊庫維持 PR18 頁面；未啟用 MULTIROOM_ENABLED 則維持舊單房間。啟動不自動遷移，部分或遭修改的頁面結構拒絕啟動。

## Schema 與安全

pages_v1 只新增 `channel_profiles`、`channel_follows`、`page_schema_migrations` 及追蹤索引；不改 PR17／18 的表、trigger 或版本紀錄。profile 缺 row 時讀取預設，不因瀏覽建立資料列。名稱與簡介沿用 channels，直播預設資訊與圖片在 profiles，追蹤另表，原帳號、點數及歷史保留。

遷移工具 `channel_page_migration.py` 要求已完成 channels_v1／rooms_v1，支援 check、記憶體 dry-run、plan 核對、全新備份、BEGIN IMMEDIATE、原欄位／序號摘要驗證、失敗回滾及重跑 no-op。不得把 SQLite 結果視為 MySQL 通過。

所有 mutation 都在後端檢查有效登入、CSRF、頻道所有權及頻率，資料庫交易再驗一次；不接受客戶端 owner/account id。圖片及設定表單請求上限 384 KB。公開 API 明列欄位，排除內部 id、SID、token、stream_id 與餘額；個人化頁面／API及圖片使用 no-store。使用者文字以 Jinja autoescape／textContent 顯示，圖片回應固定 image/jpeg、nosniff 與 restrictive CSP，不接受 SVG 或遠端圖片網址。

## Windows 隔離使用

先依 [ROOM-ISOLATION.md](ROOM-ISOLATION.md) 對全新隔離 SQLite 建立基礎並明確完成 channels_v1、rooms_v1。停止自己本機 app 後再做以下操作，保留原 instance/streamtogether.sqlite3、.env 及所有舊備份：

```powershell
$env:DATABASE_BACKEND = 'sqlite'
$env:SQLITE_PATH = 'instance/你的隔離開發庫.sqlite3'
$Plan = .\.venv\Scripts\python.exe -m channel_page_migration --sqlite $env:SQLITE_PATH --check | ConvertFrom-Json
.\.venv\Scripts\python.exe -m channel_page_migration --sqlite $env:SQLITE_PATH --dry-run
# 備份目錄須存在，檔名必須全新；check 或 dry-run 失敗時先停止，不繼續 apply。
.\.venv\Scripts\python.exe -m channel_page_migration --sqlite $env:SQLITE_PATH --apply --plan $Plan.plan --backup instance/backups/你的全新-pages前備份.sqlite3
$env:MULTIROOM_ENABLED = '1'
.\.venv\Scripts\python.exe app.py
```

進入 `/` 探索、`/studio` 開播、`/settings/channel` 設定，不再需要手動帶 channel query。舊 `/watch?channel=slug` 與 `/broadcast?channel=slug` 保留相容。

## 自動化與人工驗收

```powershell
$env:STREAMTOGETHER_TEST_MYSQL = '0'
$env:MULTIROOM_ENABLED = '0'
.\.venv\Scripts\python.exe -m unittest discover -s tests -v
.\.venv\Scripts\python.exe -m pip check
node --test tests/*.mjs
git diff --check
```

新測試涵蓋資料層權限、追蹤冪等／並行、圖片清理、遷移備份／回滾／預演／重跑、雙房首頁與訊號相容、CSRF／IDOR／XSS、API 隱私、目錄與非同步儲存生命週期、深淺色偏好。完整測試結果於完成後記錄在 PR。

**待人工驗收**：兩位主播與兩群真實觀眾同時播放／互動、鏡頭與麥克風、停播／重播、切換頻道及多分頁長時間資源、iPhone／iPad Safari、橫直向、前背景與音訊解鎖、跨網路／TURN。桌面瀏覽器本機檢視不能取代真機影音驗收。錄影、追蹤開播通知及媒體伺服器未實作；MySQL 多房間已在 PR #134 實作。

## PR20 多主播整合驗收

建立可重複的隔離 fixture 與驗收紀錄：A／B 主播、各兩名觀眾、共用與不同帳號分頁，逐項驗證影音、聊天、投票、點數交易、禮物、置頂、縮圖、分類與追蹤不串台；加入停播／重播、登出、重連、跨房偽造及並行操作。

以瀏覽器自動化的虛擬媒體測試觀察 PeerConnection／track／timer 數與切房後回收；實體 Camera／Mic、Safari、跨網路由組員另記裝置、步驟與結果。量測單 worker／100 threads 下的頻道與觀眾數、CPU／記憶體、主播上傳與延遲；限制值不能當容量承諾。現階段保留 P2P 架構，不直接增加 worker 或新付費服務。追蹤開播通知、收藏、直播歷史與 MySQL schema 另拆後續 PR。
