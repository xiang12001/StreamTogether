# PR18：多直播間 Socket.IO 與 WebRTC 隔離

> **2026/12 更新**：正式 MySQL 也能開多房間了（PR #134）。設計與決定見 [docs/MULTIROOM-MYSQL.md](docs/MULTIROOM-MYSQL.md)，遷移、切換與退路見 `deploy/DEPLOY.md` 第 20 節。下文是當時的紀錄；其中「MySQL 多房間尚未實作」「啟用時拒絕 MySQL」的說法已不適用。

2026/11/21。PR17 仍為 OPEN／MERGEABLE，沒有審查留言、沒有 GitHub CI 狀態檢查。PR17 的原 25 項頻道測試保留於完整回歸。本分支由 `feature/channel-schema-migration` 的 `5da6f4d` 建立；PR base 應為該分支，**先審／合併 PR17，再把本 PR base 調成 main，審查後才合併本 PR**。本次不自行合併、不部署、不連 Azure／正式 MySQL，也不對既有本機資料庫遷移。

## 已實作

- `MULTIROOM_ENABLED=0` 預設維持單房間，既有路由、事件與資料庫初始化流程相容；不會自動執行本階段遷移。
- 啟用時僅接受已完成 channels_v1＋rooms_v1 的 SQLite；MySQL 在 create_store 之前拒絕，未遷移／不存在的庫拒絕啟動，不建立來源檔案。（2026/12 起 MySQL 改為檢查 `deploy.migrate_multiroom` 的遷移狀態，見 PR #134。）
- 每個頻道有獨立 LiveRoom、viewer／pair／quality、pin、chat lock、互動 write lock／notifier／重試、gift lock、延遲／標題／縮圖及限流狀態。
- `/chat` 與 `/webrtc` 連線以 `auth: {channel: slug}` 固定綁定。訪客可以選擇公開頻道觀看；登入才能寫入聊天／投票／送禮／主播操作。原本訪客 reaction 與畫質選擇保持相容。
- 開播必須是頻道 owner；之後所有主播操作保留 sid＋登入 token＋user＋stream 世代檢查。其他主播／同帳號非開播分頁不能控制該次直播。
- 事件 payload 的 channel／channel_id／room 會拒絕，不能靠事件切房或冒充 owner。訊號除綁定房間外，仍核對配對、方向、stream_id／connection_id。
- 所有房間廣播都走 RoomSocketIO，將 namespace 全域／main 改為該 context 的私有 Socket.IO group。定向通知也查同 namespace 的房間成員，不接受跨房 SID；無 context 廣播拒絕。
- 背景任務捕捉 app＋context、以 finally 回收 task counter；合併投票 notifier 自帶 scope。context 重建換隨機 group generation，舊 context 不會取得新房連線。
- ScopedStore 只允許明列的頻道／全站方法。訊息、pin／軟刪除、投票、送禮／榜單都帶 channel 條件；選項／票透過已核對的 poll 繼承範圍。
- **虛擬餘額、每日領點仍為全站帳本**，同帳號在 A 房花點，B 房讀到的自己餘額也會變；不新增第二套餘額。頻道交易歸屬、收禮者、榜單及特效獨立，不能透過切房／多分頁重領。
- 每 SID 各事件限流，另有每帳號／頻道寫入額度，避免重連／多分頁增加額度；原本聊天、置頂、標題、縮圖、畫質、延遲限流保留。

## 多房間投票與新遷移

`room_migration.py` 只新增 channel_active_polls、room_schema_migrations 及兩個同頻道約束 trigger；**不重建 polls、不改動任何舊欄位、餘額或結果，也不修改 PR17 的版本紀錄／trigger**。

channel_active_polls 以 channel_id 為主鍵、poll_id 唯一且具 FK；scoped create 使用 polls.active_slot=NULL，所以每頻道可各有一題，不受原全站 UNIQUE=1 限制。原單房間仍用 active_slot=1。新增題目／選項／mapping、投票、結束與刪 mapping 都在同一 DB 交易。結束舊題只刪 `(channel_id, poll_id)`，不能誤清新題；停播／重試只 close 該頻道過期題目。

啟動程序會結束所有已失去記憶體主播的舊投票（與原版一樣），並在同一交易清理已結束題目的頻道對應，避免重啟後被殘留對應擋住新投票；舊票與結果保留。房間資料介面不能要求全站清理。執行中停播只影響自己的頻道。請勿用兩個 app 程序共用此資料庫來分攤房間。

check 為唯讀一致快照；dry-run backup 至記憶體真實執行；apply 要求 plan＋全新備份，BEGIN IMMEDIATE 後重算來源摘要，驗證含 WAL 的備份，再單一交易套用／比對原欄位與流水號。來源以 mode=rw 開啟，不建立不存在的來源。重跑 no-op，部分結構／過期計畫／備份碰撞拒絕。備份失敗可能留下未完成的新檔，不能視為有效備份；沒有 DROP／回復覆蓋指令。

## Windows 隔離驗收

以下是組員手動操作說明，本次實際只跑測試的 TemporaryDirectory。請以新檔名準備隔離開發庫，保留原 `instance/streamtogether.sqlite3` 及 .env：

```powershell
$env:DATABASE_BACKEND = 'sqlite'
$env:SQLITE_PATH = 'instance/multiroom-dev-你的新檔名.sqlite3'
$env:MULTIROOM_ENABLED = '0'
# 僅對上述新隔離庫建立既有基礎結構；SECRET_KEY 沿用個人本機設定
.\.venv\Scripts\python.exe -c "from app import create_app; create_app()"

# 備份父目錄須存在，檔名須全新；兩階段都先 check／dry-run
$Channels = .\.venv\Scripts\python.exe -m channel_migration --sqlite $env:SQLITE_PATH --check | ConvertFrom-Json
.\.venv\Scripts\python.exe -m channel_migration --sqlite $env:SQLITE_PATH --dry-run
.\.venv\Scripts\python.exe -m channel_migration --sqlite $env:SQLITE_PATH --apply --plan $Channels.plan --backup instance/backups/multiroom-before-channels-新檔名.sqlite3
$Rooms = .\.venv\Scripts\python.exe -m room_migration --sqlite $env:SQLITE_PATH --check | ConvertFrom-Json
.\.venv\Scripts\python.exe -m room_migration --sqlite $env:SQLITE_PATH --dry-run
.\.venv\Scripts\python.exe -m room_migration --sqlite $env:SQLITE_PATH --apply --plan $Rooms.plan --backup instance/backups/multiroom-before-rooms-新檔名.sqlite3
$env:MULTIROOM_ENABLED = '1'
.\.venv\Scripts\python.exe app.py
```

使用兩個瀏覽器身分各自註冊／登入（登入後自動導回首頁可能尚未選頻道，先取下列 API）。登入瀏覽器的 `/api/channel/me` 回自己的 slug／display_name，不回 account id。各自使用：

- `/broadcast?channel=自己的slug`：主播後台，owner 不符 HTTP 403。
- `/watch?channel=指定slug`：觀看；訪客可觀看、登入後互動。
- `/chat?channel=指定slug`：原獨立聊天室，需登入。
- `/api/live?channel=指定slug` 與 `/api/live/thumbnail?channel=指定slug&v=版本`：只查該房，錯房版本 404。

這些是沿用舊介面的最小接線，非 PR19 的完整頻道頁。所有頁面的 chat／webrtc／投票 Socket 由同一 body data-channel 綁定；首頁 API／縮圖／觀看連結也保留選定頻道。分享時直接使用目前 `/watch?channel=...`。

若要未帶 query／auth.channel 的舊網址繼續運作，在**啟動前**設定 `$env:DEFAULT_CHANNEL_SLUG = '已存在的固定頻道slug'`；它不是自動選第一位主播，也不代表任何登入者都能開播。未設定且缺少頻道的房間 HTTP 回 400、Socket 連線拒絕。帳號、health、ICE 路徑不需選房。頻道頁、導覽、登入後進自己的控制台由 PR19 接續。

切房採離開頁面或先 disconnect 再用另一頻道重連，不在既有 socket 原地改 room。原 pagehide 邏輯關閉 peer、track、timer、畫質／延遲狀態與 socket；新頁由新的綁定開始。真實媒體資源釋放仍須實機驗證。

## 鎖、清理與容量

registry 鎖只管理 context／binding 索引；事件查完即釋放，才取得每連線 RLock → room.lock → interaction write_lock → chat_message_lock → pin.lock。寫入流程在 write_lock 內不回頭取得 room.lock。task counter／notifier 的小鎖不向外取其他鎖。初建 context 不做 DB I/O；頻道 DB 查詢在 registry 鎖外。

get／bind 間若最後一條連線離開，bind 會在索引鎖內重新採用現行 generation，不讓同頻道出現兩份活動 context。排隊事件取得連線鎖後重驗 active；disconnect 後不能再寫。HTTP logout 先撤銷 DB token，再快照 context、逐房停止匹配登入；chat map 鎖不跨 DB／房間鎖，也不在鎖內 server.disconnect，避免與 connect 反向等待。

斷線清除 members、viewer、pair、reaction／quality、每 SID limiter 與 binding；沒有成員、直播、背景任務／待送 notifier／重試的 context 可回收。離線快取受 MAX_ROOM_CONTEXTS（預設 64）與 MAX_ROOM_CONNECTIONS（預設 2048）限制，不是已量測的容量保證。設定從測試／app config 注入，未宣稱可支援該數量的實體影音。

Gunicorn 維持 1 worker、100 threads。context 與配對在單程序記憶體，不能直接加 worker；影音仍為逐觀眾 P2P，CPU／上傳與真實延遲需另外量測，沒有新增 Redis、SFU、SRS 或付費資源。

## 自動化與待人工項目

```powershell
$env:STREAMTOGETHER_TEST_MYSQL = '0'
$env:MULTIROOM_ENABLED = '0'
.\.venv\Scripts\python.exe -m unittest tests.test_room_migration tests.test_multiroom -v
.\.venv\Scripts\python.exe -m unittest discover -s tests -v
.\.venv\Scripts\python.exe -m pip check
node --test tests/*.mjs
git diff --check
```

新自動化涵蓋雙主播／兩群觀眾、SDP／ICE／方向／世代、歷史與彈幕、XSS 純文字、投票／pin／軟刪除／禮物／榜單／縮圖／標題／延遲／畫質／reaction 隔離、owner／偽造 scope／跨房 ID、登出／多分頁／切房／排隊斷線、並行交易、背景 context／counter、容量與回收，以及遷移備份／預演／原資料保留／故障回滾／重跑／過期計畫。

2026/11/21 本機結果：Python 共 410 項，405 通過、5 跳過（3 項需真實 MySQL，另需 Bash／Caddy 各 1 項）；JavaScript 15 個測試檔共 256 項全數通過。PR18 新增 24 項多房間及 12 項遷移／重啟測試；PR17 原 25 項頻道測試也在完整回歸內。`pip check` 與 `git diff --check` 通過。JavaScript 以 Node 內建 node:test runner 跑全部 .mjs，未安裝額外測試依賴。

發布前另檢查 token／私鑰模式、被追蹤的忽略檔及資料庫／.env／虛擬環境／金鑰路徑，均未發現待發布的敏感檔案；未把測試日誌或本機工具加入 Git。模式掃描不能取代人工內容審查。

**待人工驗收**：實際兩主播 Camera／Mic、兩群觀眾聲音與畫面不串台、兩房同時投票／送禮／換鏡頭與分享、長時間切房／重連／多分頁的記憶體與 track、iPhone Safari／橫直向／前背景／播放解鎖、跨網路／TURN。真實 MySQL 多房間尚未實作，本階段會拒絕；Bash／Caddy、正式部署均未操作。

## 檔案清單

新增 5 個檔案：`rooms.py`、`room_migration.py`、`tests/test_multiroom.py`、`tests/test_room_migration.py`、`ROOM-ISOLATION.md`。

修改 28 個檔案：

- 後端：`app.py`、`chat.py`、`database.py`、`gifts.py`、`interaction_store.py`、`interactions.py`、`latency.py`、`live_info.py`、`quality.py`、`thumbnail.py`、`webrtc.py`。
- 前端：`static/js/broadcast.js`、`static/js/chat.js`、`static/js/home.js`、`static/js/interactions.js`、`static/js/watch.js`；`templates/broadcast.html`、`templates/chat.html`、`templates/index.html`、`templates/watch.html`。
- JavaScript 測試：`tests/test_chat_client.mjs`、`tests/test_live_info_client.mjs`、`tests/test_media_pages.mjs`。
- 設定／文件／封裝清單：`.env.example`、`CONTRIBUTING.md`、`README.md`、`MULTIROOM.md`、`deploy/package_release.py`。封裝清單僅確保必要 Python 模組完整，沒有執行部署。

## PR19 計畫

PR19 在本 PR 分支上堆疊（若已合併則從最新 main），完成：多頻道首頁列表與縮圖／觀看人數／LIVE、搜尋／篩選／排序、`/channels/<slug>` 固定頁、登入後自己的控制台、離線／空房提示、導覽／分享／切房清理，以及手機／平板／桌面與鍵盤操作。後端已提供不可變 slug、owner 資料層、房間綁定與唯讀快照；新增列表 API 僅回公開資料，不帶 owner id 或 sid。追蹤／收藏再獨立小 PR，不把它們塞進這次隔離變更。
