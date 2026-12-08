# 多房間上正式 MySQL：盤點與設計（第 0 階段）

2026/12/7，以 main `2357034` 為基準。目標：正式網站（Azure、MySQL）可以開多房間模式，每個頻道的聊天室各自獨立。

本文件只盤點與設計：沒有修改網站程式，沒有連線 Azure 或正式 MySQL，也沒有對任何資料庫執行遷移。文中 MySQL 的行為（trigger 權限、CHECK 限制、binlog 預設等）依 MySQL 8.0 官方手冊（連結在第 11 節），還沒在真的 MySQL 上驗證，第 1 階段的 CI 要逐項確認。需要決定的事在第 10 節。

## 摘要

- **現況**：多房間在 SQLite 上已完成，隔離有自動測試。隔離靠每個房間一份記憶體狀態，加上帶頻道條件的 SQL，SQLite 與 MySQL 共用同一份程式。MySQL 還缺：
  - 三個階段的結構與遷移工具；
  - 網站啟動時的結構檢查；
  - 兩張表的 DELETE 權限；
  - InnoDB 鎖的差異處理；
  - 在真 MySQL 上跑過的測試。
- **結構**：三個階段在同一個維護時段套用。新增 5 張表（4 張功能表、1 張遷移帳本），messages、gift_transactions、polls 各加 `channel_id`。不寫進 `schema.mysql.sql`，網站啟動不會自動建立。
- **Trigger**：SQLite 的 16 個 trigger，MySQL 一個都不建，改用複合外鍵、`DEFAULT 1`、權限，以及程式補值、`reconcile` 和啟動檢查（第 3.4 節）。原因有二：
  - 正式 MySQL 8.0 預設開 binlog，建 trigger 要 root 等級的權限；
  - app 帳號看不到 trigger，網站啟動時無法確認它們還在。
- **權限**：遷移用現有的 app 帳號就夠。另外要 root 對 `channel_active_polls`、`channel_follows` 兩張表授權 DELETE。
  - 原因：程式會刪這兩張表的列，app 帳號沒有 DELETE，多房間在啟動時就會失敗。
  - 這會改變 DEPLOY.md §7「不授權 DELETE」的規則，需要決定。
- **退路**：
  - 把 `MULTIROOM_ENABLED` 改回 0，就能直接回到單房間，不必還原資料庫。
  - 換回舊版程式也可以，再開多房間前跑一次 `reconcile`。
  - 最壞情況才還原 mysqldump。
- **時程**：約 5～7 個工作天，不含等授權與審查。正式切換的停站時間預估 20～35 分鐘，以演練實測為準。
- **已決定（第 10 節）**：Demo 前上線，12/10 晚上切換，以 12/10 中午的檢查點為準；DELETE 只授權兩張表；不建 trigger；在 VM 上另開資料庫演練；Demo 主播用好記的 slug；舊聊天不顯示。

## 1. 盤點

### 1.1 多房間相關的程式

| 範圍 | 檔案 | 做什麼 |
| --- | --- | --- |
| 啟動與 HTTP | [app.py](../app.py#L134-L156) | `MULTIROOM_ENABLED=1` 時，不是 SQLite 就拒絕啟動；檢查 rooms_v1、pages_v1，不自動遷移。HTTP 以 `?channel=` 或 `DEFAULT_CHANNEL_SLUG` 選房。另有 `/api/channel/me`，登出時逐房撤銷 |
| 房間 | [rooms.py](../rooms.py) | `RoomRegistry`／`RoomContext`：每個頻道一份記憶體狀態。`ScopedStore`：只開放明列的頻道範圍方法與全站方法。`RoomSocketIO`：連線以 `auth.channel` 綁定，廣播改送該房的私有 group，拒絕跨房的定向通知；還有事件限流與每帳號的寫入額度 |
| 頻道資料 | [channel_identity.py](../channel_identity.py)、[channel_store.py](../channel_store.py)、[channel_catalog.py](../channel_catalog.py) | slug 規則與保留字（含 `legacy-room`）、顯示名稱、擁有者驗證、頻道資料與圖片、追蹤 |
| 頻道頁 | [channel_pages.py](../channel_pages.py) | `/channels/<slug>`、`/studio`、`/settings/channel`、`/api/channels`、追蹤、頭像與封面 |
| 資料層 | [database.py](../database.py)、[interaction_store.py](../interaction_store.py) | 聊天、禮物、榜單、刪留言、置頂、投票的 SQL 帶 `channel_id` 條件，SQLite 與 MySQL 共用 |
| 遷移 | [channel_migration.py](../channel_migration.py)、[room_migration.py](../room_migration.py)、[channel_page_migration.py](../channel_page_migration.py) | 三個階段，只支援 SQLite |
| 功能模組 | chat、interactions、gifts、latency、quality、live_info、thumbnail、captions、cohost、songs、hype、crowd、webrtc、audience、connection_stats | 一律經 `extension()`／`room_extensions()` 取當房的狀態 |
| 前端 | `templates/`、`static/js/` | `<body data-channel>`。broadcast.js、watch.js、interactions.js、chat.js、crowd-stress.js 連線時帶 `auth.channel`；`_share.html` 決定分享網址 |
| 部署 | [deploy/check_config.py](../deploy/check_config.py#L93-L94) | 正式 MySQL 必須 `MULTIROOM_ENABLED=0` |
| 測試 | `tests/` | 7 個多房間專用測試檔共 136 項，另有 15 個功能測試檔的多房間版本，全部用暫存 SQLite。136 項的分布：test_channel_pages 43、test_multiroom 24、test_channel_migration 20、test_channel_catalog 17、test_room_migration 12、test_channel_page_migration 11、test_channel_identity 9 |

### 1.2 三個遷移階段做了什麼

| | channels_v1 | rooms_v1 | pages_v1 |
| --- | --- | --- | --- |
| 前置 | PR #16 的 9 張基礎表 | channels_v1 | channels_v1、rooms_v1 |
| 新表 | `channels`、`channel_schema_migrations` | `channel_active_polls`、`room_schema_migrations` | `channel_profiles`、`channel_follows`、`page_schema_migrations` |
| 新欄位 | `messages`、`gift_transactions`、`polls` 各加可為 NULL 的 `channel_id`（外鍵到 channels） | 無 | 無 |
| 索引 | 三張表各加 `(channel_id, id)` | 主鍵 `channel_id`、`poll_id` 唯一 | `channel_follows(channel_id, user_id)` |
| trigger | 14 個（第 3.4 節） | 2 個：進行中的投票必須屬於同一頻道 | 無 |
| 資料 | 建立 legacy 頻道（id 1）與每個帳號的頻道；聊天全歸 legacy；禮物依收禮者、投票依主播歸屬 | 未結束的投票放進 `channel_active_polls` | 無（頻道資料在第一次儲存時才建立） |
| 驗證 | 原欄位摘要與 `sqlite_sequence` 不變；`quick_check`、`foreign_key_check`；每個物件的 SQL 與預期逐字相同；沒有 NULL 的 `channel_id`；每個帳號都有頻道；禮物與投票的頻道擁有者一致 | 物件 SQL、版本紀錄；對應表與投票的頻道一致 | 物件 SQL、版本紀錄 |

三個工具的流程相同：

1. check：唯讀快照。
2. dry-run：複製到記憶體實際執行。
3. apply：`BEGIN IMMEDIATE`，重算計畫摘要，建立並驗證全新備份，在單一交易裡套用、驗證，再 commit。

重跑是 no-op，沒有 DROP 或降版指令。

### 1.3 SQLite 專用的地方

| 類別 | 用法 | 在哪裡 | MySQL 的對應 |
| --- | --- | --- | --- |
| trigger | 16 個。用到 `RAISE(ABORT)`、`WHEN`、`BEFORE UPDATE OF 欄位`、AFTER INSERT 再 UPDATE 同一張表、`lower(hex(randomblob(8)))` | channel_migration.py、room_migration.py | 不建 trigger（第 3.4 節）。MySQL 的 trigger 不能修改觸發它的那張表，也沒有 `UPDATE OF 欄位` |
| 交易 | `BEGIN IMMEDIATE` 鎖整個資料庫；DDL 與資料回填在同一個交易，失敗就整筆回滾 | 三個遷移工具、執行期的 `SQLiteStore._begin` | MySQL 的 DDL 隱式 commit，不能整段回滾，改成分步、記帳本、可重跑（第 5 節）。執行期靠 `FOR UPDATE` 列鎖，已抽象成 `row_lock` |
| PRAGMA | `foreign_keys = ON`、`quick_check`、`foreign_key_check`、`table_info`、`foreign_key_list`、`journal_mode = WAL` | 遷移工具、`SQLiteStore` | InnoDB 一律檢查外鍵；結構改查 `INFORMATION_SCHEMA` |
| 結構比對 | 從 `sqlite_master` 取每個物件的原始 SQL，逐字比對 | 遷移工具、app 啟動檢查 | 比對 `INFORMATION_SCHEMA` 的欄位、索引、外鍵、CHECK |
| 流水號 | `sqlite_sequence` 算進摘要，確認 AUTOINCREMENT 的高水位沒變 | channel_migration.py | `INFORMATION_SCHEMA.TABLES.AUTO_INCREMENT`。先把 `information_schema_stats_expiry` 設 0，否則會讀到快取值 |
| 備份與預演 | Backup API、`:memory:` 複本、`?mode=ro`／`?mode=rw`、`open("xb")` | 遷移工具 | 備份用 root 的 mysqldump（DEPLOY.md §11）；預演改成演練（第 7.2 節） |
| 型別與 CHECK | `INTEGER PRIMARY KEY AUTOINCREMENT`、`TEXT`、`BLOB`、`COLLATE BINARY`、`GLOB`／`LIKE` 樣式、`typeof(avatar) = 'blob'`、`length()` | 三個階段的 DDL | 第 3.3 節 |
| 啟動檢查 | 用檔案路徑呼叫 `room_migration.check`、`channel_page_migration.check` | app.py | 改成 MySQL 的唯讀檢查（第 3.5 節） |

執行期的 SQL 沒有用 `INSERT OR`、`ON CONFLICT`、`RETURNING`、`REPLACE`。佔位符、重複鍵的判斷、`FOR UPDATE`，`DatabaseStore` 已經依資料庫分開處理。

### 1.4 執行期 SQL 搬到 MySQL 的差異

1. **DELETE 權限**：以下操作會刪列：
   - `close_poll`、`close_stale_polls`（含網站啟動時的 `all_channels=True`）刪 `channel_active_polls`；
   - 取消追蹤刪 `channel_follows`。

   正式 app 帳號只有 SELECT、INSERT、UPDATE、CREATE、ALTER、INDEX、REFERENCES（DEPLOY.md §7），所以多房間在啟動當下就會失敗。
2. **InnoDB 的間隙鎖**：`create_poll` 先執行 `SELECT … FROM channel_active_polls WHERE channel_id = ? FOR UPDATE`。
   - 查不到列時，InnoDB 鎖住的是間隙。兩個頻道幾乎同時開投票，可能互等對方的間隙鎖而死鎖（錯誤 1213），其中一邊會收到「操作未能完成」。
   - SQLite 的 `BEGIN IMMEDIATE` 讓整個資料庫排隊，所以不會遇到。
3. **嚴格模式**：長度上限靠 `STRICT_TRANS_TABLES` 拒絕過長的資料，沒開時 MySQL 會直接截斷。工具與啟動檢查都要確認 `sql_mode`。
4. **只在 SQLite 跑過的 SQL**：
   - 頻道目錄、頻道資料、圖片、追蹤的查詢（`EXISTS`、`CASE`、子查詢、BLOB 參數）語法兩邊通用，但只在 SQLite 測過。
   - 聊天、禮物、投票的 SQL 已在正式 MySQL 的單房間模式執行，多房間只多了 `channel_id` 條件。

## 2. 功能清單：多房間是否隔離、有沒有自動測試

| 功能 | 多房間 | 做法 | 多房間的自動測試 |
| --- | --- | --- | --- |
| 聊天（歷史、即時訊息） | 已隔離 | 歷史查詢帶 `channel_id`；`chat:message` 改送該房 | test_multiroom（聊天歷史、彈幕、XSS） |
| 彈幕 | 已隔離 | `danmaku:show` 只送到該房 | 同上 |
| 置頂 | 已隔離 | 每房一份 `PinnedMessage`；可置頂的留言查詢帶頻道 | test_multiroom（置頂、刪除、跨房 id） |
| 刪留言 | 已隔離 | `moderate_message` 比對頻道；「本場起點」逐頻道計算 | 同上 |
| 禁言 | 已隔離（記憶體） | 每房一份禁言名單 | test_mute |
| 禮物、特效、榜單 | 已隔離 | 寫入時核對收禮者是頻道擁有者；榜單帶頻道 | test_multiroom（禮物帳本、點數、榜單） |
| 點數、每日領點 | 全站共用（設計如此） | `users.points`、`daily_point_claims` 不分頻道 | 同上 |
| 投票 | 已隔離 | `channel_active_polls` 讓每個頻道各有一題；查詢、結束、停播收尾都帶頻道 | test_multiroom（兩房同時投票、並行寫入） |
| 連麥 | 已隔離 | 每房一份狀態；不能邀請別房的觀眾 | test_cohost |
| 應援棒人海（燈海） | 已隔離 | 每房一份狀態 | test_crowd |
| 壓力測試控制台 | 每房各自，**沒有多房間測試** | 用 `/stress/crowd?channel=` 進入，模擬憑證每房一份；`SOCKET_CAPACITY` 是整個行程共用 | 只有單房間的測試 |
| 延遲測試 | 已隔離 | 每房一份狀態 | test_multiroom（縮圖、標題、延遲、畫質、反應） |
| 延遲量測模式 | 已隔離 | 每房一份狀態 | test_measure_mode |
| 頁面通知（提示音、桌面通知） | 跟著事件隔離 | notify.js 只在前端，由連麥、點歌等房內事件觸發 | 只有範本測試（test_notify） |
| 追蹤開播通知 | 未實作 | | |
| QR 分享 | 已隔離 | 有頻道頁時分享 `/channels/<slug>`；沒有頻道頁時不顯示 | test_share_qr |
| 即時字幕 | 已隔離 | 每房一份狀態 | test_captions |
| AR 禮物特效 | 已隔離 | 每房一份狀態 | test_ar_gifts |
| 3D 禮物 | 跟著禮物事件隔離 | 前端繪製，由該房的 `gift:show` 觸發 | 間接（禮物隔離測試）；test_gift_3d 只測檔案與範本 |
| 熱度列車 | 已隔離 | 每房一份狀態 | test_hype |
| 縮圖 | 已隔離 | 每房一份狀態；`/api/live/thumbnail?channel=` 只查該房 | test_multiroom |
| 標題、分類 | 已隔離 | 每房一份狀態 | test_multiroom、test_stream_category |
| 點歌 | 已隔離（扣點全站） | 每房一份點歌清單 | test_songs |
| 觀眾名單、直播摘要 | 已隔離 | 讀該房的直播狀態 | test_audience |
| 連線品質儀表板 | 已隔離 | 只轉給該房主播 | test_connection_stats |
| 觀眾上限 | 每個頻道各自計算 | `VIEWER_LIMIT` 套用在每個頻道 | test_viewer_limit |
| 主播斷線寬限 | 已隔離 | 每房一份狀態 | test_broadcast_resume |
| WebRTC 訊號、觀看人數 | 已隔離 | 連線綁定房間；比對配對、`stream_id`、`connection_id` | test_multiroom、test_webrtc_stability（兩種模式各跑一次） |
| 畫質、表情反應 | 已隔離 | 每房一份狀態 | test_multiroom |
| 登出撤銷 | 只影響該次登入 | 逐房撤銷 | test_multiroom |
| 頻道頁、目錄、追蹤、頻道設定 | 依頻道 | 存在資料庫 | test_channel_pages、test_channel_catalog |
| 連線檢查 `/check` | **缺口** | Socket.IO 那一項沒帶頻道，沒設 `DEFAULT_CHANNEL_SLUG` 會顯示失敗 | 無 |
| 部署 smoke | **缺口** | `/watch`、`/api/live` 和 Socket.IO 都沒帶頻道，沒設 `DEFAULT_CHANNEL_SLUG` 會失敗 | 無 |

自動測試全部使用 SQLite。多房間遇到 MySQL 會直接拒絕啟動，所以 MySQL 上目前沒有任何多房間測試。

### 2.1 每個頻道的聊天室是否完全獨立

在 SQLite 上是，並有自動測試：

- **歷史**：`recent_messages(channel_id)` 只取本頻道最近 50 則。
- **即時訊息**：程式以 `to="main"` 送出 `chat:message`，`RoomSocketIO` 把它改成該房的私有 group（`channel:` 加隨機碼）。
  - 沒有房間 context 時，直接拒絕送出。
  - 連線時加入的也是這個 group。
- **置頂**：每房一份 `PinnedMessage`，新連線隨 `chat:history` 取得該房的置頂，換場時清除。可置頂的留言查詢帶頻道，別房的留言 id 回「找不到」。
- **刪留言**：「本場起點」逐頻道計算，`moderate_message` 同時比對頻道，別房的 id 回 `NOT_FOUND`。`chat:deleted`、`moderation:deleted` 只送本房。
- **彈幕**：`danmaku:show` 只送給本房的 `/webrtc` 連線。
- **其他**：以下都是每房一份：
  - 主播徽章（`chat:host`）、連麥來賓的徽章；
  - 聊天限流：同一帳號在兩個頻道各有「5 秒 3 則」的額度；
  - 禁言名單。

MySQL 使用同一份程式與 SQL，差異只在資料庫層（第 1.4 節），所以第 2 階段要在 MySQL 上重跑這些測試。

遷移前的舊聊天會歸到 legacy 頻道。legacy 的 slug 是保留字，任何網址都選不到，所以多房間開啟後舊聊天不會出現在任何頻道（第 10 節）。

### 2.2 缺口

1. 壓力測試控制台只有單房間的測試。
2. `/check` 的 Socket.IO 檢查，以及部署 smoke 的 `/watch`、`/api/live`、Socket.IO，都不帶頻道。沒設 `DEFAULT_CHANNEL_SLUG` 時都會失敗。
3. 頁面通知與 3D 禮物沒有自己的多房間測試，只靠事件隔離的測試間接涵蓋。
4. 所有多房間測試都只在 SQLite 上跑過。

## 3. MySQL 結構設計

### 3.1 原則

- **只新增**：只加新表與新欄位，不改、不刪既有的欄位或資料。遷移前後，原欄位的摘要、各表筆數、AUTO_INCREMENT 都相同。
- **不寫進 `schema.mysql.sql`**：網站啟動時的 `initialize()` 不會自動建立這些表，只由遷移工具明確套用，和 SQLite 相同。
- **型別沿用 `schema.mysql.sql`**：BIGINT UNSIGNED、時間用 VARCHAR(40)、InnoDB、utf8mb4_unicode_ci。識別字（slug、分類、MIME）用 ascii_bin。
- **不建 trigger**（第 3.4 節）。
- **版本名稱沿用 SQLite**（channels_v1、rooms_v1、pages_v1），程式判斷就緒的規則也相同：channels_v1 與 rooms_v1 是必要條件，pages_v1 決定要不要開頻道頁。正式環境三個一起套用。

### 3.2 DDL

channels_v1：

```sql
-- 遷移步驟帳本（第 5.3 節）
CREATE TABLE multiroom_schema_steps (
    step VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
    version VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    checksum CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    plan CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    applied_at VARCHAR(40) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE channels (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    owner_user_id BIGINT UNSIGNED NULL,
    slug VARCHAR(48) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    display_name VARCHAR(80) NOT NULL,
    description VARCHAR(2000) NOT NULL DEFAULT '',
    created_at VARCHAR(40) NOT NULL,
    CONSTRAINT uq_channels_owner UNIQUE (owner_user_id),
    CONSTRAINT uq_channels_slug UNIQUE (slug),
    -- 給複合外鍵參照：頻道 id 與擁有者成對
    CONSTRAINT uq_channels_id_owner UNIQUE (id, owner_user_id),
    CONSTRAINT fk_channels_owner FOREIGN KEY (owner_user_id) REFERENCES users(id),
    CONSTRAINT chk_channels_slug CHECK (CHAR_LENGTH(slug) BETWEEN 3 AND 48
        AND REGEXP_LIKE(slug, '^[a-z0-9]+(-[a-z0-9]+)*$', 'c')),
    CONSTRAINT chk_channels_display_name CHECK (CHAR_LENGTH(display_name) BETWEEN 1 AND 80),
    -- MySQL 的 CHECK 不能引用 AUTO_INCREMENT 欄位；「legacy 的 id 是 1」改由工具與啟動檢查核對
    CONSTRAINT chk_channels_legacy CHECK (owner_user_id IS NOT NULL OR slug = 'legacy-room')
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 單房間（舊程式或旗標 0）寫入的聊天自動歸 legacy（id 1）；先建立 legacy 頻道再執行
ALTER TABLE messages
    ADD COLUMN channel_id BIGINT UNSIGNED NOT NULL DEFAULT 1,
    ADD INDEX idx_messages_channel (channel_id, id),
    ADD CONSTRAINT fk_messages_channel FOREIGN KEY (channel_id) REFERENCES channels(id);

-- gift_transactions、polls 的 channel_id 可為 NULL：換回舊程式時仍能送禮、開投票；NULL 由 reconcile 補（第 6.2 節）
ALTER TABLE gift_transactions
    ADD COLUMN channel_id BIGINT UNSIGNED NULL,
    ADD INDEX idx_gift_transactions_channel (channel_id, id),
    ADD INDEX idx_gift_transactions_channel_receiver (channel_id, receiver_id),
    ADD CONSTRAINT fk_gift_transactions_channel_owner
        FOREIGN KEY (channel_id, receiver_id) REFERENCES channels (id, owner_user_id);

ALTER TABLE polls
    ADD COLUMN channel_id BIGINT UNSIGNED NULL,
    ADD INDEX idx_polls_channel (channel_id, id),
    ADD INDEX idx_polls_channel_host (channel_id, host_user_id),
    ADD CONSTRAINT fk_polls_channel_owner
        FOREIGN KEY (channel_id, host_user_id) REFERENCES channels (id, owner_user_id);
```

channels_v1 的資料（DML，可以放在交易裡；和上面 DDL 穿插執行，順序見第 5.2 節）：

```sql
INSERT INTO channels (id, owner_user_id, slug, display_name, created_at)
VALUES (1, NULL, 'legacy-room', '歷史共用聊天室（未歸屬）', %s);
-- 每個還沒有頻道的帳號各一列；slug 由 Python 的 secrets 產生（ch- 加 16 個十六進位字元），
-- 顯示名稱用 validate_display_name(帳號名稱)，created_at 沿用帳號的建立時間
INSERT INTO channels (owner_user_id, slug, display_name, created_at) VALUES (%s, %s, %s, %s);
UPDATE gift_transactions AS g JOIN channels AS c ON c.owner_user_id = g.receiver_id
    SET g.channel_id = c.id WHERE g.channel_id IS NULL;
UPDATE polls AS p JOIN channels AS c ON c.owner_user_id = p.host_user_id
    SET p.channel_id = c.id WHERE p.channel_id IS NULL;
```

rooms_v1：

```sql
-- 給 channel_active_polls 的複合外鍵參照（SQLite 用 trigger，不需要這個索引）
ALTER TABLE polls ADD CONSTRAINT uq_polls_id_channel UNIQUE (id, channel_id);

CREATE TABLE channel_active_polls (
    channel_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
    poll_id BIGINT UNSIGNED NOT NULL,
    CONSTRAINT uq_channel_active_polls_poll UNIQUE (poll_id),
    INDEX idx_channel_active_polls_poll_channel (poll_id, channel_id),
    CONSTRAINT fk_channel_active_polls_channel FOREIGN KEY (channel_id) REFERENCES channels(id),
    -- 進行中的投票必須屬於同一個頻道
    CONSTRAINT fk_channel_active_polls_poll FOREIGN KEY (poll_id, channel_id) REFERENCES polls (id, channel_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO channel_active_polls (channel_id, poll_id)
SELECT p.channel_id, p.id FROM polls AS p
LEFT JOIN channel_active_polls AS a ON a.poll_id = p.id
WHERE p.closed_at IS NULL AND a.poll_id IS NULL;
```

pages_v1：

```sql
CREATE TABLE channel_profiles (
    channel_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
    stream_title VARCHAR(40) NOT NULL DEFAULT '',
    stream_description VARCHAR(2000) NOT NULL DEFAULT '',
    category VARCHAR(20) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'just-chatting',
    tags VARCHAR(1024) NOT NULL DEFAULT '[]',
    avatar MEDIUMBLOB NULL,
    avatar_mime VARCHAR(20) CHARACTER SET ascii COLLATE ascii_bin NULL,
    cover MEDIUMBLOB NULL,
    cover_mime VARCHAR(20) CHARACTER SET ascii COLLATE ascii_bin NULL,
    CONSTRAINT fk_channel_profiles_channel FOREIGN KEY (channel_id) REFERENCES channels(id),
    CONSTRAINT chk_channel_profiles_category CHECK (category IN
        ('just-chatting', 'gaming', 'music', 'education', 'technology', 'other')),
    -- CHECK 只擋結果為 FALSE 的資料，NULL 會放行：每個比較都先排除 NULL（對應 SQLite 版的 typeof／IS NOT NULL）。
    CONSTRAINT chk_channel_profiles_avatar CHECK ((avatar IS NULL AND avatar_mime IS NULL)
        OR (avatar IS NOT NULL AND LENGTH(avatar) BETWEEN 1 AND 262144
            AND avatar_mime IS NOT NULL AND avatar_mime = 'image/jpeg')),
    CONSTRAINT chk_channel_profiles_cover CHECK ((cover IS NULL AND cover_mime IS NULL)
        OR (cover IS NOT NULL AND LENGTH(cover) BETWEEN 1 AND 262144
            AND cover_mime IS NOT NULL AND cover_mime = 'image/jpeg'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE channel_follows (
    user_id BIGINT UNSIGNED NOT NULL,
    channel_id BIGINT UNSIGNED NOT NULL,
    created_at VARCHAR(40) NOT NULL,
    PRIMARY KEY (user_id, channel_id),
    INDEX idx_channel_follows_channel (channel_id, user_id),
    CONSTRAINT fk_channel_follows_user FOREIGN KEY (user_id) REFERENCES users(id),
    CONSTRAINT fk_channel_follows_channel FOREIGN KEY (channel_id) REFERENCES channels(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
```

CI 要特別確認的幾點（PR #134 的 mysql job 已在 MySQL 8.0.46 上確認）：

- 複合外鍵在 `channel_id` 為 NULL 時不檢查（InnoDB 的規則）。
- `REGEXP_LIKE` 可以用在 CHECK 裡。
- 外鍵不寫 `ON DELETE` 時，CHECK 引用 `owner_user_id` 不會被拒絕。
- CHECK 的結果是 NULL 時會放行：條件裡的每個比較都要先排除 NULL。最早的版本漏了這一點，「有頭像沒有 MIME」在 MySQL 上沒被擋下，CI 發現後已修正。

### 3.3 型別對照

| SQLite | MySQL | 說明 |
| --- | --- | --- |
| `INTEGER PRIMARY KEY AUTOINCREMENT` | `BIGINT UNSIGNED AUTO_INCREMENT` | 與既有表相同 |
| `INTEGER REFERENCES …`（`channel_id`、擁有者） | `BIGINT UNSIGNED` | 外鍵兩邊的型別要一致 |
| `TEXT COLLATE BINARY`（slug） | `VARCHAR(48) CHARACTER SET ascii COLLATE ascii_bin` | 區分大小寫；程式先用 `canonicalize_slug` 轉成小寫 |
| `TEXT`（名稱、簡介、標題） | `VARCHAR(n)`，utf8mb4_unicode_ci | `CHAR_LENGTH` 和 Python 的 `len` 一樣以字元計算 |
| `TEXT`（時間） | `VARCHAR(40)` | 沿用既有慣例（ISO 字串） |
| `BLOB`（最多 256 KB） | `MEDIUMBLOB` | MySQL 的 `BLOB` 最多 65,535 bytes，裝不下 |
| `GLOB`／`LIKE` 樣式 | `REGEXP_LIKE(..., 'c')` | |
| `typeof(avatar) = 'blob'` | 不需要 | 欄位型別已經固定 |
| `CHECK (owner_user_id IS NOT NULL OR (id = 1 AND slug = 'legacy-room'))` | `CHECK (owner_user_id IS NOT NULL OR slug = 'legacy-room')` | MySQL 的 CHECK 不能引用 AUTO_INCREMENT 欄位；「id 是 1」改由工具與啟動檢查核對 |
| `ON DELETE RESTRICT` | 不寫 | InnoDB 的預設就是拒絕刪除。MySQL 也不允許 CHECK 用到的欄位帶 `ON DELETE`／`ON UPDATE` |
| `tags`（JSON 文字） | `VARCHAR(1024)` | 不用 JSON 型別：MySQL 會改寫空白與格式，讀回的文字和寫入的不同 |
| 三張版本表 | 一張 `multiroom_schema_steps` | MySQL 要逐步記錄才能從中斷處續跑（第 5.3 節） |

### 3.4 SQLite 的 trigger 在 MySQL 怎麼處理

16 個 trigger 的對應：

| SQLite trigger | 用途 | MySQL 的做法 |
| --- | --- | --- |
| `channels_provision_user` | 新帳號在同一交易建立頻道 | 程式：`create_user` 在同一交易建立（只在 MySQL）。舊程式建立的帳號由 `reconcile` 補；多房間啟動時發現沒有頻道的帳號就拒絕 |
| `channels_scope_messages`、`channels_require_messages` | 沒指定頻道的聊天歸 legacy；不准改成 NULL | `channel_id NOT NULL DEFAULT 1` |
| `channels_scope_gift_transactions`、`channels_scope_polls` | 沒指定時依收禮者、主播補上 | 程式補值。舊程式寫入的 NULL 由 `reconcile` 補；啟動檢查發現 NULL 就拒絕 |
| `channels_require_gift_transactions`、`channels_require_polls` | 不准把 `channel_id` 改回 NULL | 程式沒有這種寫入；啟動檢查發現 NULL 就拒絕 |
| `channels_owner_gift_transactions_insert`、`_update` | 頻道擁有者必須是收禮者 | 複合外鍵 `(channel_id, receiver_id)` → `channels(id, owner_user_id)` |
| `channels_owner_polls_insert`、`_update` | 頻道擁有者必須是主播 | 複合外鍵 `(channel_id, host_user_id)` → `channels(id, owner_user_id)` |
| `room_active_poll_insert`、`_update` | 進行中的投票必須屬於同一頻道 | 複合外鍵 `(poll_id, channel_id)` → `polls(id, channel_id)` |
| `channels_identity_immutable` | 頻道 id、擁有者、slug 不能改 | 程式只更新名稱與簡介；加測試確認沒有任何 UPDATE 碰這三欄 |
| `channels_keep_history` | 不能刪頻道 | app 帳號沒有 `channels` 的 DELETE 權限；被引用的頻道另有外鍵擋 |
| `channels_no_replacement` | 擋 `INSERT OR REPLACE` | MySQL 的 `REPLACE` 需要 DELETE 權限，app 帳號沒有 |

兩種做法的取捨：

| | 在 MySQL 建 trigger | 不建，改用約束加程式（建議） |
| --- | --- | --- |
| 建立權限 | binlog 開啟（8.0 預設）且 `log_bin_trust_function_creators=0`（預設）時，建 trigger 需要 SET_USER_ID 或 SUPER，只能用 root。另一條路是把伺服器全域設定改成 `log_bin_trust_function_creators=1`，影響整台 MySQL | app 帳號現有的 CREATE、ALTER、INDEX、REFERENCES 就夠，只多兩張表的 DELETE |
| 執行身分 | trigger 以 DEFINER 的權限執行：root 建立的就以 root 權限執行。改由 app 帳號當 DEFINER 的話，app 帳號需要 TRIGGER 權限，也就能自己建立、刪除 trigger | 沒有額外的執行身分 |
| 啟動時確認結構 | 沒有 TRIGGER 權限的帳號查不到 `INFORMATION_SCHEMA.TRIGGERS`，app 無法像 SQLite 一樣確認 trigger 都在 | 外鍵、CHECK、欄位都查得到，啟動時可以完整核對 |
| 寫法 | 要重寫：trigger 不能修改觸發它的表（改成 BEFORE INSERT 設定 `NEW.channel_id`）；沒有 `UPDATE OF 欄位`；用 `SIGNAL` 取代 `RAISE`；`RANDOM_BYTES()` 不具決定性，依賴 ROW 格式的 binlog | 規則寫在 Python 與宣告式約束，SQLite 與 MySQL 共用 |
| 換回舊程式 | 舊程式寫入時也會自動補 `channel_id` | 舊程式寫入的禮物與投票 `channel_id` 是 NULL，新帳號沒有頻道；再開多房間前要跑 `reconcile`，否則啟動檢查會擋 |
| 手動 SQL | 也會被擋 | 外鍵仍會擋擁有者不符；其餘靠程式 |
| 回復與還原 | 刪 trigger 要 root；dump 帶 DEFINER，還原要 root | 不需要 |
| 測試 | 兩套 trigger 語法都要測 | 同一套 Python，兩種資料庫都測 |

**建議：MySQL 不建 trigger。**主要原因有兩個：

- 只有 root 能建，建好後以 root 權限執行；
- 網站啟動時看不到 trigger，無法確認它們還在。

代價是換回舊程式後要多跑一次 `reconcile`；沒跑時啟動檢查會擋住，不會在不一致的資料上開多房間。SQLite 的 trigger 保持不變。

### 3.5 程式要配合的改動（第 1 階段，不在本 PR）

1. **app.py**：MySQL 的多房間啟動檢查。在建立 store 之前，用唯讀連線查帳本與 `INFORMATION_SCHEMA`；沒就緒就拒絕啟動，不自動遷移。另外確認 `DEFAULT_CHANNEL_SLUG` 指到的頻道存在。
2. **database.py**：`MySQLStore` 在啟動時記下 channels_v1 是否完成（不論 `MULTIROOM_ENABLED` 是多少）。完成時：
   - `create_user` 在同一交易建立頻道。只在 MySQL 做：SQLite 已有 trigger，再建一次會撞到擁有者的唯一限制。
   - `send_gift`、`create_poll` 沒帶 `channel_id` 時，以收禮者、主播的頻道補上。SQLite 也可以這樣做，trigger 只在 NULL 時補，擁有者不符才拒絕。
3. **interaction_store.py 的 `create_poll`**：先鎖頻道列，再用一般讀取檢查 `channel_active_polls`，不對不存在的列 `FOR UPDATE`，避免間隙鎖死鎖。另外，MySQL 寫入遇到 1213（死鎖）、1205（等鎖逾時）時重試整筆；store 方法在交易外沒有副作用，重試是安全的。
4. **deploy/migrate_multiroom.py（新）**：check、dry-run、apply、reconcile（第 5 節）。
5. **deploy/check_config.py**：MySQL 允許 `MULTIROOM_ENABLED=1`，但必須有合法的 `DEFAULT_CHANNEL_SLUG`。
6. **deploy/smoke.mjs**：加可選的 `--channel`，檢查 `/channels/<slug>`、`/api/channels` 和帶頻道的 Socket.IO 連線。
7. **其他**：`package_release` 的檔案清單、`deploy/.env.example`。

## 4. 既有正式資料怎麼歸屬

| 資料 | 歸屬 | 說明 |
| --- | --- | --- |
| `users` | 每個帳號一個頻道 | slug 是 `ch-` 加 16 個隨機十六進位字元；切換時以 `--slug` 指定的帳號（Demo 主播）改用好記的 slug。名稱用帳號名稱，建立時間沿用帳號。觀眾帳號也有頻道（PR17 的規則：每帳號一個頻道）。帳號名稱只允許英數字與底線，一定是合法的頻道名稱；工具仍會檢查，不合法就拒絕 |
| legacy 頻道 | id 1，沒有擁有者，slug `legacy-room` | 放無法歸屬的聊天。slug 是保留字，任何網址都選不到 |
| `messages` | 全部歸 legacy | 聊天紀錄沒有記下發生在誰的直播間，不依發言者猜。**多房間開啟後，舊聊天不會出現在任何頻道**；改回單房間又會看到 |
| `message_moderations` | 跟著留言 | 不加欄位 |
| `gift_transactions` | 依 `receiver_id`，歸收禮者的頻道 | 原本的 `stream_id`、扣點、餘額、留言不變 |
| `polls` | 依 `host_user_id`，歸主播的頻道 | `poll_options`、`poll_votes` 跟著 `poll_id` |
| 未結束的投票 | 放進 `channel_active_polls` | 網站啟動時會把它們結束（重啟後沒有主播在線），結果保留 |
| `users.points`、`daily_point_claims` | 全站共用 | 不綁頻道、不重發、不重算 |
| `auth_sessions` | 不變 | 不必重新登入 |
| `channel_profiles`、`channel_follows` | 空的 | 第一次儲存頻道設定時才建立資料列 |
| 記憶體裡的狀態（置頂、禁言、熱度、燈海、縮圖、標題等） | 不遷移 | 重啟本來就會清除 |

## 5. 遷移流程

### 5.1 工具與模式

新工具 `deploy/migrate_multiroom.py` 只處理 MySQL，SQLite 繼續用原本的三個工具。它和 DEPLOY.md §16 的 `migrate_interactions` 一樣：

- 以 app 帳號執行（`sudo -u streamtogether … --env-file /etc/streamtogether/streamtogether.env`）；
- 不接受命令列密碼；
- 輸出只有狀態、筆數、摘要，不印帳號、聊天或登入資料。

| 模式 | 做什麼 | 寫入 |
| --- | --- | --- |
| `--check`（預設） | 在一致快照內唯讀檢查，項目見下 | 不寫 |
| `--dry-run` | 除了 check 的內容，再列出每一步要執行的 SQL 全文與 SHA-256，以及唯讀算出的預估影響：會建立幾個頻道、會回填幾筆禮物與投票、有幾題未結束的投票 | 不寫 |
| `--apply --plan <摘要> --confirm-steps <步驟清單> --confirm-database <庫名> [--slug 帳號=slug …]` | 重算計畫摘要，不同就拒絕；確認網站已停；依序執行還沒完成的步驟，每步前後檢查並記錄帳本；最後完整驗證。`--slug` 替指定帳號設定好記的頻道網址（第 10 節），只在建立頻道那一步有效 | 寫 |
| `--reconcile --plan <摘要> --confirm-database <庫名>` | 只做資料、單一交易：替沒有頻道的帳號建立頻道，補上 `channel_id` 是 NULL 的禮物與投票，並記錄帳本 | 寫（只有資料） |

`--check` 的檢查項目：

- MySQL 版本、`sql_mode`；
- 9 張基礎表與必要欄位；
- 每一步的狀態：完成、待做、只做一半、不符；
- 各表筆數；
- 計畫摘要（plan）；
- 權限探測（下段）；
- 同一帳號是否還有其他連線，用來判斷網站是否已停。沒有 PROCESS 權限也看得到自己帳號的連線。

權限探測用 `DELETE … WHERE FALSE`：不會刪到任何列，但沒有權限會直接報錯。

**為什麼 dry-run 不實際執行**：

- SQLite 的 dry-run 把資料庫複製到記憶體、實際跑完再丟掉。
- MySQL 的 DDL 會隱式 commit，不能跑完再回滾；要複製一份就得另建資料庫，需要 root。

所以 MySQL 的 dry-run 只列出完整計畫與預估筆數。「實際執行一遍」由兩個地方負責：

- CI（合成資料）；
- 演練（正式資料的備份，第 7.2 節）。

`--confirm-database` 必須和環境檔的 `MYSQL_DATABASE` 相同，避免把演練庫和正式庫弄混。

### 5.2 步驟與可重跑

| # | 版本 | 步驟 | 類型 | 中斷後重跑 |
| --- | --- | --- | --- | --- |
| 1 | channels_v1 | 建立 `multiroom_schema_steps` | DDL | 表已存在且結構相符，就補記帳本 |
| 2 | | 建立 `channels` | DDL | 同上 |
| 3 | | 建立 legacy 與每個帳號的頻道 | DML，單一交易，含帳本 | 只補還沒有頻道的帳號 |
| 4 | | `messages` 加欄位（`DEFAULT 1`）、索引、外鍵 | 單一 ALTER | 欄位、索引、外鍵都在且相符，就補記帳本；只有一部分就拒絕 |
| 5 | | `gift_transactions` 加欄位、索引、複合外鍵 | 單一 ALTER | 同上 |
| 6 | | 回填禮物的 `channel_id` | DML | 只處理 NULL，可以重跑 |
| 7 | | `polls` 加欄位、索引、複合外鍵 | 單一 ALTER | 同第 4 步 |
| 8 | | 回填投票的 `channel_id` | DML | 同第 6 步 |
| 9 | | channels_v1 完成檢查 | 唯讀，加帳本 | |
| 10 | rooms_v1 | `polls` 加 `UNIQUE (id, channel_id)` | 單一 ALTER | 同第 4 步 |
| 11 | | 建立 `channel_active_polls` | DDL | 同第 1 步 |
| 12 | | 未結束的投票放進對應表 | DML | 只放還沒有的 |
| 13 | | rooms_v1 完成檢查 | 唯讀，加帳本 | |
| 14 | pages_v1 | 建立 `channel_profiles` | DDL | 同第 1 步 |
| 15 | | 建立 `channel_follows` | DDL | 同第 1 步 |
| 16 | | pages_v1 完成檢查 | 唯讀，加帳本 | |
| 17 | （root） | 兩張表 `GRANT DELETE` | 權限 | `--check` 用權限探測確認 |

規則：

- **每個 DDL 步驟只有一句。**MySQL 8.0 的單句 DDL 是原子的：中斷時，結果不是完全沒做，就是完全做完。
- **DDL 完成後，在另一個交易寫帳本。**如果在兩者之間中斷，下次執行會發現物件已存在且和預期相同，補記帳本後繼續；和預期不同或只做一半，就拒絕，交給人工處理。
- **DML 步驟和帳本在同一個交易**，一起成功或一起回滾。
- **中途失敗時**，已套用的部分都是加法，所以網站可以先用單房間啟動；修正後重跑 `--apply`，會從中斷處繼續。

### 5.3 版本與校驗

- **帳本**：`multiroom_schema_steps` 每完成一步寫一列：
  - 步驟名稱、所屬版本；
  - `checksum`：工具裡該步 SQL 全文的 SHA-256；
  - `plan`：apply 開始時的計畫摘要；
  - 完成時間。

  三個版本各有一列完成紀錄（`channels_v1`、`rooms_v1`、`pages_v1`）。
- **程式變了要拒絕**：已記錄的步驟，`checksum` 和目前工具的 SQL 不同時拒絕。這代表做到一半之後工具被改過。
- **計畫摘要**：在同一個一致快照裡，對以下內容做 SHA-256（和 SQLite 相同）：
  - `INFORMATION_SCHEMA` 的結構；
  - 所有表依主鍵排序的全部資料列；
  - 各表的 AUTO_INCREMENT。

  apply 會重算一次，有任何改變就拒絕。
- **apply 之後的驗證**：
  - 9 張基礎表的原欄位（不含新的 `channel_id`）摘要、筆數、AUTO_INCREMENT 都和遷移前相同；
  - 外鍵、CHECK、索引都存在；
  - legacy 的 id 是 1；
  - 有頻道的帳號數等於帳號數；
  - 禮物與投票沒有 NULL 的 `channel_id`；
  - 未結束的投票都有對應；
  - `sql_mode` 含 `STRICT_TRANS_TABLES`。
- **啟動檢查**：多房間模式的網站在啟動時做同一套結構與資料檢查（不含全資料摘要）。不通過就拒絕啟動。
- **紀錄保存**：輸出的 JSON 存在 VM 的私有備份目錄（600、root），不放 Git。

### 5.4 權限

| 動作 | 帳號 | 需要的權限 |
| --- | --- | --- |
| `--check`、`--dry-run` | app | SELECT（含 `INFORMATION_SCHEMA`） |
| `--apply`、`--reconcile` | app | CREATE、ALTER、INDEX、REFERENCES、SELECT、INSERT、UPDATE（§7 已有） |
| 兩張表 `GRANT DELETE` | root（本機 Unix socket） | |
| mysqldump 備份 | root（§11） | |
| 還原（最壞情況） | root | CREATE DATABASE、GRANT |

不需要的權限：TRIGGER、SUPER／SET_USER_ID、改 `log_bin_trust_function_creators`、DROP、整個資料庫的 DELETE。

DELETE 只授權給兩張表：

- `channel_active_polls`：結束投票、停播與啟動時的收尾；
- `channel_follows`：取消追蹤。

其他表（含 `channels`、`messages`）仍然不能刪。不想授權的話，替代做法見第 10 節。

### 5.5 停站時間估計

| 項目 | 估計 | 說明 |
| --- | --- | --- |
| 事前：上傳 release、核對 SHA-256、解到暫存目錄、`--check` | 不停站 | 停站前做 |
| 停播、停站 | 1 分鐘 | |
| 備份：兩份 mysqldump、原始碼、環境檔 | 3～5 分鐘 | 第二份 dump 不帶 `--databases`，供演練與還原到新名稱（第 6.3 節） |
| `--check`、`--dry-run`，核對步驟與預估筆數 | 3～5 分鐘 | |
| `--apply` | 以演練實測為準 | 加外鍵的 ALTER 會複製整張表，時間和表的大小成正比；資料量小時通常是秒級 |
| root `GRANT`，再 `--check` | 2 分鐘 | |
| 依允許清單更新程式、`pip check` | 3～5 分鐘 | |
| 設定 `MULTIROOM_ENABLED=1`、`DEFAULT_CHANNEL_SLUG`，跑 `check_config` | 2～3 分鐘 | 改設定前先備份環境檔 |
| 啟動、`/health`、smoke | 2～3 分鐘 | |
| **合計** | **約 20～35 分鐘** | 參考：12/4 更新 `f262d3a` 的類似流程，停站約 19 分鐘 |

網站恢復後，兩位主播的人工驗收（第 7.3 節）約 20～30 分鐘。

### 5.6 正式切換的順序（大綱；第 4 階段寫進 DEPLOY.md）

1. **事前（不停站）**：上傳 release、核對 SHA-256、解到暫存目錄，跑 `--check` 記下筆數。
2. **停站**：停播、停站，確認服務是 `inactive`。
3. **備份**：§11 的 mysqldump、一份不帶 `--databases` 的 mysqldump、原始碼、環境檔。
4. **遷移**：
   1. `--check`，記下 plan；
   2. `--dry-run`，核對步驟與預估筆數；
   3. `--apply --plan … --confirm-steps … --confirm-database …`。
5. **授權**：root 對兩張表 `GRANT DELETE`，再跑 `--check`，應顯示 ready、權限探測通過。
6. **更新程式**：依允許清單更新程式，跑 `pip check`。
7. **設定**：備份環境檔，設定 `MULTIROOM_ENABLED=1` 與 `DEFAULT_CHANNEL_SLUG`，跑 `check_config`。
8. **啟動**：啟動，確認 `/health`，跑 smoke（含 `--channel`）。
9. **驗收**：兩位主播的人工驗收，結果記錄到 DEPLOY.md。

任何一步不通過，都不以 `MULTIROOM_ENABLED=1` 啟動。這時可以：

- 用新程式、`MULTIROOM_ENABLED=0` 啟動；
- 或換回舊版程式（第 6 節）。

## 6. 退路

### 6.1 只改旗標：`MULTIROOM_ENABLED=0`（不必還原資料庫）

步驟：

1. 備份環境檔，把 `MULTIROOM_ENABLED` 改成 0，跑 `check_config`。
2. 重啟（中斷約 1 秒），跑 smoke。

可以直接回到單房間，因為：

- **結構只有加法**：單房間的程式不查 `channel_id`，也不碰新表。
- **聊天**：單房間寫入的聊天，由 `DEFAULT 1` 歸到 legacy。
- **禮物、投票、新帳號**：新程式只看 channels_v1 是否完成，不看旗標，所以旗標是 0 時仍會補禮物、投票的頻道，並替新帳號建立頻道。再開多房間時資料已經一致，不必 `reconcile`。
- **投票**：
  - 單房間啟動時會結束所有未結束的投票，包括多房間留下的。
  - 對應表裡殘留的列不影響單房間，下次以多房間啟動時會清掉。

使用者看到的變化：

- **首頁與頻道頁**：首頁回到一張直播卡片。頻道頁、頻道設定、追蹤的網址回 404，資料保留。
- **聊天**：單房間的聊天室顯示全站最新 50 則，包含多房間期間各頻道的訊息，依時間混在一起。
- **投票與榜單**：投票顯示全站最新一題，榜單仍依場次計算。
- **分享與開播**：分享 QR 回到 `/watch`。任何登入的帳號都能開播，這是單房間原本的規則。
- **再開多房間後**：單房間期間的聊天在 legacy，不會出現在頻道裡。

### 6.2 換回舊版程式（不必還原資料庫）

依 DEPLOY.md §12 換回上一份 release，例如 `ee0f42a`。舊程式可以照常運作，因為：

- 它不讀新表；
- `messages` 有 `DEFAULT 1`；
- 禮物與投票的 `channel_id` 可為 NULL，複合外鍵不檢查 NULL；
- 舊程式的 `initialize()` 只檢查必要欄位，多出來的欄位不影響。

代價：

- 舊程式寫入的禮物、投票沒有頻道；
- 新註冊的帳號沒有頻道。

之後要再開多房間時：

1. 停站，先跑 `--reconcile`；
2. 再以新程式、`MULTIROOM_ENABLED=1` 啟動。

沒跑 `reconcile` 時啟動檢查會拒絕。

禮物與投票的 `channel_id` 要維持可為 NULL，等多房間穩定後再評估是否改成 NOT NULL。改成 NOT NULL 之後，舊程式就不能送禮與開投票，這條退路也就不存在了。

### 6.3 最壞情況：還原 mysqldump

只用在資料有 `reconcile` 修不好的損壞或不一致時。**備份之後的所有寫入（聊天、禮物、點數、註冊）都會遺失。**

1. 停站，先另存一份目前狀態的 dump，供事後調查。
2. root 把「不帶 `--databases`」的那份備份還原到**新的資料庫**，例如 `streamtogether_restore_<時間>`。
3. 核對筆數與摘要。
4. 依 §7 的權限授權 app 帳號。
5. 備份環境檔，把 `MYSQL_DATABASE` 改成新庫。
6. 換回與該資料相容的 release，以單房間啟動。

不要把備份匯回目前的資料庫，有兩個原因：

- **會留下不一致的結構**：dump 裡有 `DROP TABLE IF EXISTS` 和 `SET FOREIGN_KEY_CHECKS=0`。基礎表會被重建成沒有 `channel_id` 的版本，但新表與帳本還留著，結構就不一致了。
- **可能寫回正式庫**：§11 的標準備份帶 `--databases`，檔案裡有 `USE streamtogether`。即使在別的資料庫匯入，資料仍會寫回正式庫。

這些操作都要 root，而且要另經同意。

### 6.4 不做的事

- 不以 DROP 新表、新欄位作為回復手段。不需要，而且要 root 權限，也可能弄丟多房間期間的資料。
- 不自動匯入舊的 dump，也不清空後重跑。

## 7. 測試計畫

### 7.1 GitHub Actions：MySQL 8.0 service container

在 `regression.yml` 加一個 `mysql` job。原本的 SQLite job 不變。

- **映像**：官方 MySQL 8.0 映像，固定到可取得、最接近正式機的版號與 digest。正式機是 Ubuntu 套件 8.0.46。job 一開始印出 `SELECT VERSION()`、`@@sql_mode`、`@@log_bin`。
- **準備**：root 建立 `streamtogether_test_` 開頭的測試庫，預設定序和 §7 一樣是 `utf8mb4_bin`。再建一個測試用 app 帳號，權限和正式環境完全相同；遷移後另授兩張表的 DELETE，用來測權限模型。
- **環境變數**：沿用既有的 `STREAMTOGETHER_TEST_MYSQL=1`、`TEST_MYSQL_*`，庫名必須以 `streamtogether_test_` 開頭。
- **不放正式資料**：測試資料全部由測試程式產生。帳密只是寫在 workflow 裡的測試值，只在當次 job 的暫時容器裡有效，不使用 GitHub Secrets。

測試項目：

1. **遷移**：
   - 準備：建立 Step 05 加上 §14～§16 形狀的基礎結構，放入合成資料。
   - 正常流程：check → dry-run → apply → check（ready）→ 再 apply（no-op）。
   - 中斷：每一步之後中斷，再續跑。
   - 拒絕：以下情況都要拒絕：
     - 結構被改過；
     - 計畫過期；
     - 還有其他連線；
     - 缺 DELETE 權限；
     - `--confirm-database` 不符。
   - 不變量：原欄位摘要與 AUTO_INCREMENT 不變。
   - 歸屬：聊天歸 legacy、禮物依收禮者、投票依主播、點數不變。
2. **多房間功能**：test_multiroom 與各功能檔的多房間案例改成 SQLite、MySQL 都跑，涵蓋：
   - 兩位主播、兩群觀眾；
   - 聊天、置頂、刪留言、彈幕；
   - 投票、禮物、榜單；
   - 登出。
3. **InnoDB 並行**：
   - 兩個頻道同時開投票，觸發死鎖並確認重試成功；
   - 同帳號多分頁同時送禮、投票、領點。
4. **權限模型**：
   - app 帳號不能刪 `channels`、`messages` 的列（錯誤 1142）；
   - app 帳號能刪兩張授權表的列；
   - 資料庫裡沒有任何 trigger（root 查 `INFORMATION_SCHEMA.TRIGGERS`）。
5. **退路**：
   - 旗標改 0 後，單房間的聊天、送禮、投票都正常；
   - 模擬舊程式的寫入（不帶 `channel_id`）：多房間啟動被拒絕 → `reconcile` → 可以啟動。
6. **型別**：
   - 中文、Emoji 名稱；
   - 256 KB 的圖片；
   - 各欄位的長度上限；
   - `sql_mode`。

私有儲存庫的 Actions 分鐘數有額度。這個 job 預估每次 5～10 分鐘，可以只在 pull request 與 main 執行。

### 7.2 演練：用正式資料的備份，在隔離的資料庫上演練

兩種地點的共同規則：

- **備份**：用不帶 `--databases` 的 mysqldump，檔案裡沒有 `USE`，不會寫回正式庫。
- **演練庫**：名稱和正式庫不同，例如 `streamtogether_rehearsal_mr_<日期>`。另建演練帳號，只授權演練庫，權限同 §7。正式 app 帳號本來就只有正式庫的權限。VM 上既有的 `streamtogether_test_` 測試庫不動。
- **流程**：
  1. 還原備份 → `--check` → `--dry-run` → `--apply`（計時）→ `--check`。
  2. 用演練庫的設定建立一次 app（`MULTIROOM_ENABLED=1`），只確認啟動檢查會通過，不對外開放。
  3. 退路演練：旗標改 0；模擬舊程式寫入後跑 `reconcile`；還原到另一個演練庫。
- **報告**：只記筆數、摘要、時間。
- **收尾**：演練完刪除演練庫與 dump，這是破壞性操作，要另經同意。

兩種地點的取捨：

| | VM 上另開一個資料庫 | 在自己的電腦安裝 MySQL |
| --- | --- | --- |
| 資料位置 | 正式資料不離開 VM | 正式 dump 要複製到個人電腦，內容有帳號、密碼雜湊、聊天內容、登入 token 雜湊；用完要安全刪除 |
| 和正式環境一致 | 同一套 MySQL 8.0.46、`sql_mode`、binlog、字元集；量到的時間可以直接代表正式切換 | 版本與設定可能不同：Windows 的 `lower_case_table_names` 預設是 1；官方 8.0 已在 2026/4 結束支援，要從封存下載對應版本。量到的時間只能參考 |
| 對正式網站的風險 | 同一台機器，會用到 CPU 與磁碟（資料小，影響低）。操作錯誤可能打到正式庫，用不同的庫名、帳號權限、不帶 `--databases` 的 dump 防止 | 不影響正式網站 |
| 需要的權限與授權 | root 建庫、建帳號，事後刪庫；VM 要開著，每次都要授權 | 只需授權下載一次 dump |
| 重複執行、故障注入 | 可以，但每次都在正式機上 | 可以隨意重來，也能模擬斷電、kill 程序 |
| 準備時間 | 約 30 分鐘 | 安裝與設定約 1～2 小時 |

**決定：在 VM 上另開一個新的資料庫演練**（第 10 節）。資料不離開 VM，引擎與設定和正式環境相同。

### 7.3 人工驗收：兩位主播同時開播，兩群觀眾互不串台

人員：兩位主播 A、B（不同帳號、不同電腦），各兩位觀眾（A1、A2、B1、B2）。觀眾裡至少要有一位訪客、一位登入、一位用手機。另加一位登入觀眾，同時開著兩個頻道的分頁。

| 項目 | 通過條件 |
| --- | --- |
| 開播 | A、B 同時開播。首頁目錄出現兩張卡片，縮圖與標題正確；各自的觀看人數只算自己的觀眾 |
| 影音 | A 的觀眾只看得到、聽得到 A，B 同理。A 停播不影響 B |
| 聊天 | A 房的訊息只出現在 A 房，包括重新整理後的歷史、彈幕、獨立聊天室頁 `/chat?channel=`。主播徽章正確 |
| 置頂、刪留言、禁言 | 在 A 房操作，B 房沒有變化。被 A 禁言的人在 B 房仍可以發言 |
| 投票 | A、B 同時各開一題（同時按下）。投票、結果、結束都互不影響 |
| 禮物與點數 | 送給 A 的禮物，特效、3D、榜單只出現在 A 房。送禮者的點數在兩房顯示同一個餘額；每日領點全站只能領一次 |
| 其他互動 | 熱度列車、應援棒人海、字幕、AR、點歌、連麥只在自己的房間 |
| 分享 | A、B 的 QR 各自開到自己的頻道頁。舊的 `/watch` 開到預設頻道 |
| 切房與重連 | 觀眾從 A 換到 B 後，A 的影音與訊息消失。A 的網路中斷再恢復，B 不受影響 |
| 登出 | A 登出，只結束 A 的直播與連線 |
| 跨網路 | 至少一位觀眾經 TURN 中繼（不同網路） |
| 延遲量測模式 | A 開量測模式，B 不受影響 |

驗收結果記到 DEPLOY.md「最新狀態」。沒做的項目標「待人工驗收」。

**結果**：使用者回報 2026/12/7 人工驗收全部通過，未提供細項與數字。

## 8. 網址與文件的影響

### 8.1 網址

| 用途 | 單房間（現在） | 多房間（三個階段都完成） |
| --- | --- | --- |
| 首頁 | `/`：一張直播卡片 | `/`：頻道目錄，預設只列直播中，可搜尋、分類、排序；`/api/channels` |
| 觀看 | `/watch` | `/channels/<slug>`（固定網址，分享用）；`/watch?channel=<slug>` 相容；`/watch` 不帶參數時開到預設頻道，沒設預設頻道就回 400 |
| 開播 | `/broadcast` | `/studio`，會轉到自己的 `/broadcast?channel=<slug>`；開別人的頻道回 403。`/broadcast` 不帶參數時是預設頻道，只有擁有者能用 |
| 聊天室頁 | `/chat` | `/chat?channel=<slug>` |
| 直播狀態、縮圖 | `/api/live`、`/api/live/thumbnail?v=` | 加 `channel=<slug>`；不帶時是預設頻道 |
| 壓力測試控制台 | `/stress/crowd` | `/stress/crowd?channel=<自己的 slug>`；主播後台的連結已經帶上 |
| 頻道設定、我的頻道 | 無 | `/settings/channel`、`/api/channel/me` |
| 連線檢查 | `/check` | 不變；Socket.IO 那一項需要預設頻道 |
| health、ICE | `/health`、`/api/ice` | 不變 |

### 8.2 首頁與 QR 分享

- **首頁**：從「一張直播卡片」變成頻道目錄，每 15 秒更新。「開始直播」改連 `/studio`。
- **QR 分享**：
  - 分享頻道的固定網址 `/channels/<slug>`，每位主播的 QR 都不同。
  - 只有 channels_v1 與 rooms_v1、沒有 pages_v1 時，不會顯示分享按鈕。這是正式環境三個階段要一起套用的原因之一。
- **舊的 QR**：已經印出或投影過的 `/watch` QR，會開到 `DEFAULT_CHANNEL_SLUG` 的頻道。

### 8.3 DEMO-LATENCY.md 要改的地方

- **主播**：用 `/studio`（或首頁的「開始直播」）進主播後台。
- **助教的觀眾頁**：用 `/channels/<slug>`，或掃主播後台的分享 QR。
- **`/check`**：網址不變，但 Socket.IO 那一項要設好預設頻道才會通過。
- **同時有另一個頻道在直播時**：如果兩位主播共用同一個上行網路，會互相分走上傳頻寬。量延遲前，請另一位主播停播或換網路。
- **「讓觀眾重新連線以套用」**：只影響自己頻道的觀眾。
- **其他規則不變**：「只留助教一位觀眾」等規則照舊，只計算自己頻道的觀眾。

### 8.4 其他文件與設定

| 檔案 | 要改的內容 |
| --- | --- |
| `deploy/DEPLOY.md` | §7 的權限（兩張表的 DELETE）；新增一節「多房間 MySQL 遷移與回復」；「最新狀態」；smoke 的 `--channel` |
| `README.md` | 多房間說明目前寫「只支援 SQLite」 |
| `MULTIROOM.md`、`ROOM-ISOLATION.md`、`CHANNEL-PAGES.md` | 拿掉「MySQL 多房間尚未實作」，連到本文件 |
| `SHARE-QR.md` | 第 2 節寫「單房間（Demo 與正式環境）」 |
| `STRESS-TEST.md`、`CROWD-LIGHTSTICKS.md` | 控制台在多房間要帶 `?channel=`；`SOCKET_CAPACITY` 由所有房間共用，兩房同時壓測會互相占用 |
| `LATENCY-TEST.md`、`tools/latency_probe.mjs` | 量測工具開 `/broadcast`、`/watch` 時，要能指定頻道 |
| `deploy/.env.example`、`deploy/check_config.py` | `DEFAULT_CHANNEL_SLUG` 與新的檢查規則 |

## 9. 分階段時程與檢查點

| 階段 | 內容 | 估計（工作天） | 檢查點（通過才進下一階段） |
| --- | --- | --- | --- |
| 0 | 本文件 | 完成 | 第 10 節的事項決定；負責資料庫與部署的組員審查本文件（分工見 AGENTS.md） |
| 1 | MySQL 結構與遷移工具、啟動檢查、store 補值與死鎖處理、`check_config`；CI 加 MySQL | 2～3 | CI 的 SQLite 與 MySQL 兩組都通過。遷移在 CI 跑過 check → apply → 中斷續跑 → 重跑 no-op。PR 經審查合併 |
| 2 | 多房間測試改成兩種資料庫都跑；InnoDB 並行與權限測試；壓力測試控制台的多房間測試；smoke 加 `--channel` | 1.5～2 | MySQL 上的多房間測試全部通過；負責前端的組員確認網址與 QR |
| 3 | 演練：正式備份 → 隔離資料庫 → 全流程計時 → 三種退路 | 0.5～1，另需 VM 授權 | 演練報告（只有筆數、摘要、時間）與實測的停站時間；決定要不要切換 |
| 4 | 正式切換與人工驗收；DEPLOY.md 紀錄 | 0.5，停站 20～35 分鐘 | smoke 通過；兩位主播人工驗收；記錄到 DEPLOY.md「最新狀態」 |
| 5 | 其他文件（第 8.4 節） | 0.5，可與 1～2 並行 | 文件 PR 審查 |

合計約 5～7 個工作天，不含等待授權與審查。

已決定 Demo 前上線（第 10 節），排程如下：

| 時間 | 內容 |
| --- | --- |
| 12/7～12/9 晚上 | 第 1～2 階段（程式、CI、MySQL 上的多房間測試、補缺口），文件同時進行 |
| 12/10 上午 | 第 3 階段：在 VM 上另開資料庫演練（需要授權） |
| 12/10 中午 | **檢查點**：演練、CI、本機兩主播實測都通過才繼續；不通過就維持單房間到 Demo |
| 12/10 晚上 | 第 4 階段：正式切換與兩主播驗收 |
| 12/11～12/12 | 觀察；有問題依第 6 節回到單房間 |

這個排程沒有緩衝。任何會影響檢查點的阻礙要立刻提出，不要等到最後。

## 10. 決定（2026/12/7）

| # | 事項 | 決定 |
| --- | --- | --- |
| 1 | 正式切換的時間 | **Demo 前上線**：12/10 晚上切換正式網站，以 12/10 中午的檢查點為準，通過才切換。第 1～2 階段在 12/9 晚上前完成 |
| 2 | DELETE 權限 | 由 root 只對 `channel_active_polls`、`channel_follows` 授權 DELETE，同時修改 DEPLOY.md §7「不授權 DELETE」的規則 |
| 3 | Trigger | MySQL 不建 trigger（第 3.4 節） |
| 4 | 演練地點 | 在 VM 上另開一個新的資料庫（第 7.2 節） |
| 5 | 預設頻道與網址 | `DEFAULT_CHANNEL_SLUG` 指向 Demo 主播的頻道。遷移工具支援在遷移時，替指定帳號設定好記的 slug（`--slug 帳號=slug`，可重複）；帳號和名稱在切換時才提供，不寫進 Git |
| 6 | 舊聊天紀錄 | 歸到 legacy、不顯示，不另外做頁面 |

決定前考慮過的另一個做法，留作參考：

- **不授權 DELETE**：程式改成不用 DELETE，例如進行中的投票改成把 `poll_id` 設成 NULL、取消追蹤改成標記。SQLite 也要新版遷移（rooms_v2、pages_v2），約多 1～2 天。

## 11. 依據與驗證範圍

- **讀過的程式**：main `2357034` 的程式與文件，包括 app.py、rooms.py、database.py、interaction_store.py、channel_store.py、channel_catalog.py、channel_pages.py、channel_identity.py、三個遷移工具、各功能模組、schema.sql、schema.mysql.sql、deploy/check_config.py、deploy/migrate_interactions.py、deploy/smoke.mjs、`.github/workflows/regression.yml`、相關測試，以及 MULTIROOM.md、ROOM-ISOLATION.md、CHANNEL-PAGES.md、SHARE-QR.md、DEMO-LATENCY.md、deploy/DEPLOY.md。
- **沒有做的事**：沒有執行任何遷移，沒有連線 Azure 或正式 MySQL，沒有在真的 MySQL 上驗證本文的 DDL。
- **MySQL 的行為依官方手冊**：
  - Trigger 與 binlog（SUPER／SET_USER_ID、`log_bin_trust_function_creators`）：[Stored Program Binary Logging](https://dev.mysql.com/doc/refman/8.0/en/stored-programs-logging.html)
  - Trigger 的 DEFINER 與執行時的權限：[CREATE TRIGGER](https://dev.mysql.com/doc/refman/8.0/en/create-trigger.html)
  - 看得到哪些 trigger：[INFORMATION_SCHEMA TRIGGERS](https://dev.mysql.com/doc/refman/8.0/en/information-schema-triggers-table.html)
  - CHECK 的限制（AUTO_INCREMENT、外鍵動作）：[CHECK Constraints](https://dev.mysql.com/doc/refman/8.0/en/create-table-check-constraints.html)
  - Trigger 不能修改觸發它的表：[Restrictions on Stored Programs](https://dev.mysql.com/doc/refman/8.0/en/stored-program-restrictions.html)
  - 8.0 預設開 binlog：[The Binary Log](https://dev.mysql.com/doc/refman/8.0/en/binary-log.html)
  - DDL 隱式 commit、單句 DDL 原子：[Implicit Commit](https://dev.mysql.com/doc/refman/8.0/en/implicit-commit.html)、[Atomic DDL](https://dev.mysql.com/doc/refman/8.0/en/atomic-ddl.html)
  - 間隙鎖與插入意向鎖：[InnoDB Locking](https://dev.mysql.com/doc/refman/8.0/en/innodb-locking.html)
  - `REPLACE` 需要 DELETE 權限：[REPLACE](https://dev.mysql.com/doc/refman/8.0/en/replace.html)
  - BLOB 的大小：[Data Type Storage Requirements](https://dev.mysql.com/doc/refman/8.0/en/storage-requirements.html)
