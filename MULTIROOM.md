# 多直播間開發盤點與 PR1 驗收

> **2026/12 更新**：正式 MySQL 也能開多房間了（PR #134）。設計與決定見 [docs/MULTIROOM-MYSQL.md](docs/MULTIROOM-MYSQL.md)，遷移、切換與退路見 `deploy/DEPLOY.md` 第 20 節。下文是當時的紀錄；其中「MySQL 多房間尚未實作」「啟用時拒絕 MySQL」的說法已不適用。

以下保留 PR17 完成時的盤點。PR18 已新增可選用的 SQLite 多房間事件隔離、投票遷移及自動化驗收；最新實作與限制見 [ROOM-ISOLATION.md](ROOM-ISOLATION.md)，完整頻道介面仍由 PR19 接續。

日期：2026/11/21。fetch 後確認遠端 main 為 `02c0df6`（PR #16）。本機原 main 為 `4d9fd04`；由最新 origin/main 建立 `feature/channel-schema-migration`，未移動 main、改寫歷史或合併。新增測試全部使用 TemporaryDirectory 中的 SQLite，沒有對既有 `instance/streamtogether.sqlite3` 套用遷移，沒有連線 Azure／正式 MySQL。

本批交付 **PR1 的 SQLite 頻道基礎、安全遷移及資料層**。網站維持原單房間，尚未啟用多房間觀看網址、雙主播或跨房間隔離。MySQL 只有結構設計，沒有可執行的 MySQL 遷移，不以 SQLite 結果推定 MySQL 通過。

## 文件與功能盤點

已閱讀 AGENTS.md、CLAUDE.md、CONTRIBUTING.md、README.md、HOST-INTERACTIONS.md、LATENCY-TEST.md、VIEWER-QUALITY.md、TWITCH-UI.md、LIVE-INFO.md、PINNED-THUMBNAIL.md。DEPLOY.md 位於 `deploy/DEPLOY.md`，指定文件均存在。部署指令只作參考，沒有執行。

「自動通過」表示模擬／資料層／路由測試，不能代替實際影音。人工紀錄沿用各文件 2026/11/11、11/20 的回報，未擴大原驗收範圍。

| 狀態 | 功能 | 證據或處置 |
| --- | --- | --- |
| 已完成且自動測試通過 | 註冊、登入、CSRF、session 撤銷、訪客觀看／唯讀聊天、聊天持久化與帳號限流 | auth.py、chat.py；test_auth／account_integration／chat |
| 已完成且自動測試通過 | 單主播逐觀眾 WebRTC 配對、SDP／ICE 驗證、場次世代、登出清理、人數 | webrtc.py；test_webrtc 與前端測試 |
| 已完成且自動測試通過 | 虛擬禮物、每日領點、斗內留言、帳本、榜單、投票、軟刪除 | database／interaction_store／gifts／interactions；真實 MySQL 整合跳過 |
| 已完成且自動測試通過 | Emoji、@提及、主播徽章／名字顏色、禮物特效、劇場模式、首頁單卡片、標題／時間資訊列 | chat-compose／gifts／theater／home／live-info 及對應測試；保留 PR #10～#16 |
| 已完成且自動測試通過 | 置頂、自動／固定／上傳縮圖與中繼資料移除、延遲標記、觀眾手動畫質 | pinned_thumbnail／latency／quality Python 與 JS 測試 |
| 已實作但尚未完整人工驗收 | Camera／Mic 開關、停重播、重連、多觀眾、分享／濾鏡中的切換、前背景恢復 | 原文件只有部分本機紀錄，未測情境仍待人工驗收 |
| 已實作但尚未完整人工驗收 | iPhone 濾鏡相容分支、Safari、手機實機、跨網路、MySQL 真引擎 | 模擬 canvas、375px 寬度或 MySQL 替身不代表實機通過 |
| 需要修正（PR2） | 單一 LiveRoom／PinnedMessage／互動狀態、CHAT_ROOM="main"、namespace 全域廣播、全表查詢 | 逐模組改為房間範圍，不能只把 LiveRoom 換成字典 |
| 需要修正（PR2） | polls.active_slot 全站 UNIQUE／CHECK=1、close_stale_polls 全站收尾 | PR1 保留相容；每頻道唯一與逐房收尾完成前，不能多房同時投票 |
| 需要修正（後續小 PR） | 早期 migrate_gifts／migrate_points_superchat 的清單未完整呈現 initialize 副作用 | HOST-INTERACTIONS.md 已記載；新頻道工具完全不呼叫 initialize，舊工具未重跑 |
| 尚未開發、適合接續新增 | 多房間、頻道頁／控制台、搜尋／分類／標籤／排序、追蹤／收藏／最近觀看 | PR2 → PR3 → PR4 → 探索與追蹤功能 |
| 尚未開發、適合接續新增 | 訊息回覆、禁言／解禁、重複洗版防護、文字過濾、公告／歡迎、管理員 | 先做房間授權，再做 moderation 記錄與角色矩陣 |
| 尚未開發、適合接續新增 | 自訂點數兌換／冷卻、主播禮物統計、直播歷史摘要、健康提示、設定／通知／檢舉 | 擴充既有 gift／poll，維持虛擬點數，逐項測試 |
| 需要未來獨立規劃 | 真正頻寬自動畫質、i18n、完整管理後台／違規流程、TURN、錄影重播、OBS／SRS、水平擴充 | 目前 auto 為既有預算；先定權限、容量、儲存與費用，不直接增加付費服務或改媒體架構 |

## PR1 結構與資料保護

`schema.sql`／`schema.mysql.sql` 保持原樣，網站啟動不會默默執行頻道遷移。只有 `python -m channel_migration` 明確套用，要求完整 PR #16 的九張基礎表，不順便執行其他舊版遷移。

| 結構 | 新增內容與規則 |
| --- | --- |
| channels | id、owner_user_id（UNIQUE／FK users）、slug（UNIQUE／固定）、display_name（1～80 字）、description（0～2000 字）、created_at |
| 系統頻道 | id=1、owner_user_id=NULL、slug=legacy-room；保存無法歸屬的共用聊天，不指派給任一帳號，不接受 owner profile 修改 |
| channel_schema_migrations | version 主鍵、schema_digest、source_digest、applied_at；成功才與結構一同 commit |
| messages.channel_id | 可空 FK（SQLite 加欄位限制），既有聊天全歸 legacy；不依發言者猜測主播 |
| gift_transactions.channel_id | 可空 FK；依原 receiver_id 歸屬，保留原 stream_id、收送者、扣點、餘額、留言等原欄位 |
| polls.channel_id | 可空 FK；依原 host_user_id 歸屬，保留題目、票、關閉狀態與版本 |
| scoped 表索引 | 每表 (channel_id, id)，為頻道歷史查詢準備 |
| 相容 trigger | 新 users 同交易建立頻道；單房間新聊天預設 legacy；新禮物／投票依收禮者／主播補 scope；禁止 NULL 更新、owner 不符、頻道身分 UPDATE／DELETE／REPLACE |

message_moderations 透過 message_id 繼承頻道；poll_options／poll_votes 透過 poll_id 繼承，避免兩份 channel_id 矛盾。users.points 是**全站虛擬餘額**；daily_point_claims 是全站每日領點，不綁頻道、不重發、不重算。gift_transactions 與 daily_point_claims 已是支出／領點帳本，不建立重複扣點的第二套帳本。

置頂、縮圖及直播狀態仍在記憶體；PR2 必須移入每房 RoomContext，不能由資料回填推定已隔離或已永久保存。頻道是穩定 room identity；逐場保留原 stream_id，持久化直播歷史另版設計 live_sessions，不重建舊紀錄。

### 名稱、網址與改名

- 每帳號一頻道。新註冊由 trigger 在同一交易建立，失敗則整筆註冊回滾。
- 預設 slug 為 `ch-` 加 16 個隨機十六進位字元，不暴露帳號／資料庫 id；唯一限制是最後防線，極小機率撞名時安全拒絕整筆寫入。
- 預定分享路徑 `/channels/<slug>`；**本 PR 尚未註冊此路由**，避免進入未隔離的播放頁。現有 /watch、/broadcast 維持原行為。
- 自訂 slug 純函式規則：3～48 個 ASCII 英數／單一連字號，英文轉小寫；拒絕頭尾／連續連字號、空格、中文、全形、斜線、百分比編碼與特殊字元。保留字清單在 channel_identity.py，包含 admin、api、auth、login、broadcast、watch、studio、settings、legacy-room 等。
- display_name 允許中文、英文、數字、空格、Emoji；NFC 正規化／壓縮空白，拒絕控制碼、surrogate 與雙向文字控制碼，Emoji ZWJ 可保留。`<` 等是普通文字，顯示端必須 autoescape／textContent。
- 本版資料層僅改顯示名稱／介紹；slug、owner、id 固定，未開放自選／改 slug API。未來改網址須另做永久 alias、轉址、回收冷卻，防止舊連結被接管。
- profile 寫入在 DB 交易重新核對有效登入與 owner。尚無公開 HTTP／Socket API；未來須加 CSRF／room 綁定與限流。

### MySQL 設計邊界

工具沒有 --env-file／--mysql／連線字串參數，不讀正式設定。MySQL 對應設計採 BIGINT UNSIGNED id／owner／channel FK、slug VARCHAR(48) CHARACTER SET ascii COLLATE ascii_bin UNIQUE、utf8mb4 顯示名稱／介紹、InnoDB；slug 先套相同 canonicalize_slug，不以預設寬鬆 collation 判重。

MySQL DDL 隱式 commit，不能照抄 SQLite transaction 回滾保證。未來另開 schema PR，在**隔離 MySQL 測試服務**驗證 metadata 清單、逐步 version／checksum、可重入 DDL、備份／還原與中斷恢復，再提供工具。PR1 的 MySQL 遷移尚未完成，不適合正式部署。

## Windows check、預演與 apply

本次只在測試自行建立的隔離庫套用。以下 `instance/channel-sandbox.sqlite3` 是**組員另行準備的隔離庫**，須已有 PR #16 結構，並非預設使用者庫。先停止使用該隔離庫的開發網站以減少 plan 過期；工具不會停止程序。

```powershell
# 必須指定已存在檔案；不讀 .env、不建立不存在的來源
.\.venv\Scripts\python.exe -m channel_migration --sqlite instance/channel-sandbox.sqlite3 --check
.\.venv\Scripts\python.exe -m channel_migration --sqlite instance/channel-sandbox.sqlite3 --dry-run

# 用實際 plan 取代佔位值；備份父目錄須存在，目的檔須不存在
$ChannelPlan = 'CHECK_OUTPUT_PLAN_SHA256'
.\.venv\Scripts\python.exe -m channel_migration --sqlite instance/channel-sandbox.sqlite3 --apply --plan $ChannelPlan --backup instance/backups/channel-sandbox-before-v1.sqlite3
.\.venv\Scripts\python.exe -m channel_migration --sqlite instance/channel-sandbox.sqlite3 --check
```

1. check：唯讀一致快照；驗 schema、quick_check／foreign_key_check、版本、所有資料及流水號摘要，只輸出計數／摘要／變更清單，不印個人資料或秘密。
2. dry-run：同快照 backup 至記憶體，真實執行 DDL／回填／驗證再丟棄 clone，來源不寫入。預演產生的隨機 slug 不承諾與 apply 相同。
3. apply：BEGIN IMMEDIATE → 重算 plan（任一資料／schema／流水號改變即拒絕）→ 獨佔建立備份 → 另一條唯讀連線 backup（含已提交 WAL）→ 核對備份摘要 → 單一交易逐句 execute → 核對所有既有原欄位與流水號高水位 → FK／scope／schema 驗證 → commit。
4. 失敗 rollback，已建備份保留。備份中斷可能留下未完成檔，**不能視為已驗證備份**；來源尚未遷移，換新目的檔重新檢查，勿覆蓋舊檔。
5. 再 check 為 ready；用當前 plan 再 apply 是 no-op，不建第二份備份。部分結構、未知版本、缺 trigger、外鍵損壞都拒絕，不猜測／覆蓋。

沒有 DROP／自動降版指令。回復優先退回程式、保留新增結構及相容 trigger；不要用舊備份覆蓋已有新資料的庫。使用 SQLite [交易規則](https://www.sqlite.org/lang_transaction.html) 與 [Backup API](https://www.sqlite.org/backup.html)，不用 executescript。大型庫摘要及記憶體預演需維護時段與足夠記憶體，尚無正式大型容量驗證。

## PR2 房間隔離（尚未實作）

建立 RoomRegistry → RoomContext，各自擁有 LiveRoom、chat lock／pin、互動 notifier／重試、縮圖／延遲／限流。兩個 namespace 均先選頻道；伺服器以 sid 的已驗證綁定選 context，不信任 payload 的 channel、target_id、user_id。

| 入口／事件族 | 必要修改及拒絕測試 |
| --- | --- |
| chat connect／history／send／host／pinned | main 換 channel:<id>；DB 查／寫／pin／delete 帶 channel 條件，重連重驗，禁止全域廣播 |
| broadcast:start／stop／media／title／thumbnail | 有效登入且 owner 相符；核對 sid、token、stream_id，其他頻道／分頁／舊場拒絕 |
| viewer:join／leave／disconnect | 每房 membership／viewer 計數；切房先清 pair／quality／limiter，再綁新房，清理可重複 |
| offer／answer／ICE／peer:ready／reconnect | 同 channel、stream_id、connection_id、對端角色／pair 全部比對，跨房 target 不轉發 |
| gift:sync／send／show／leaderboard、points:claim | server room 決定 receiver／channel／stream；餘額全站共用、交易扣點；特效／通知／榜單逐房，切房不重領 |
| poll:sync／create／vote／close／changed | 逐房 DB 查詢、active poll 約束、notifier／重試；關一房不能 close 另一房 |
| moderation:sync／delete／pin／unpin | owner、本場起點、channel_id 同時比對；墓碑與 pin 只在該房 |
| latency:start／mark／stop／test、quality:set／report | 每房測試／限流、membership／pair／世代一致；跨房回報拒絕，舊背景任務不得廣播 |
| reaction／danmaku／viewers:count／stream:state | 明確 to=room；未加入房間不能互動，斷線只清該房 |
| /api/live、thumbnail、首頁快照 | PR3 加清單及逐頻道縮圖；舊入口明確 legacy/default 對應，不能任指某位主播 |

鎖順序：registry 只查找／綁定，立即釋放，再 room.lock → interaction write_lock → chat_message_lock → pinned.lock。持 room 不回頭拿 registry；切房分兩段，避免同時持兩房 lock。DB I/O 盡量在鎖外，寫入前重驗世代；停播與寫入沿用受測序列規則。背景任務帶 channel＋generation，過期不得通知新場。可濫用事件加滑動視窗，斷線清理；帳號全站額度不能靠切房／多分頁繞過。

投票可另增 channel_active_polls（channel_id PK、poll_id UNIQUE FK）或另版安全重建 polls；先驗舊選項／票完整保留。本版 active_slot 全站唯一未移除，**不能多房同時投票**。PR2 啟用時須移除 legacy default trigger 或明確拒絕無 room scope 的寫入，避免漏傳被相容模式掩蓋。

## PR3、PR4 與後續

PR3：首頁卡片清單（縮圖／標題／主播／人數／LIVE）、搜尋／篩選／排序、頻道頁及 owner 控制台；訪客可看、登入互動。離線／空房／停止提示、textContent、375px／平板／桌面、鍵盤焦點、低動態效果一起驗。離房清 PeerConnection、track、timer、listener、object URL，前背景恢復沿用既有流程。

PR4 以隔離 DB、至少兩主播＋兩群觀眾，逐項記錄自動與人工結果。**目前多房情境全部未驗收**：

- 兩帳號同時開播，各房狀態／人數獨立；主播不能控制他人頻道。
- 聊天／歷史／彈幕／徽章／投票／禮物／特效／榜單／pin／縮圖不串台。
- 偽造 channel／sid／target／stream／connection／poll／message id 被拒絕；XSS 只顯示文字，過期登入／登出撤銷不能沿用。
- 切房先離舊房，舊影音／訊息消失；重新整理、離線、停止／重播、資料保存正常。
- 一房斷線／停播不影響他房；同帳號多分頁／並行投票與送禮不重扣／重投／重領。
- 重複連斷不累積 peer／track／timer／notifier／limiter。
- 實體 Camera／Mic、iPhone Safari、手機橫直向、音訊播放拒絕後手動啟用、跨網路與 TURN relay：**待人工驗收**。

後續小 PR：分類／搜尋 → 追蹤／取消／我的追蹤 → 最近觀看／收藏 → 回覆／禁言／管理 → 主播統計／互動歷史 → 設定／通知／檢舉／i18n。追蹤用 (user_id, channel_id) 唯一與登入／CSRF，擴充既有模組、不造重複聊天室或金流。

## 容量與未來架構

保留 Gunicorn 1 worker／100 threads。100 threads 不是 100 位觀眾或房間容量保證；多 namespace、長連線、DB 等待與記憶體都要量。[Flask-SocketIO 官方部署說明](https://flask-socketio.readthedocs.io/en/latest/deployment.html) 的多程序需負載導向與訊息佇列；目前記憶體 room／pair 也要共享，不能直接增加 worker。

影音為主播逐觀眾 P2P，不經 Flask。上傳約為每路位元率總和，編碼負擔隨觀眾增長；6 Mbps 預算含每路最小值，不能當任意人數硬上限。多房先壓測 signaling／DB 的 p50／p95、threads、鎖等待、CPU、RSS、清理後物件數；再由真瀏覽器量 getStats、上傳／CPU、端到端延遲／掉幀，依結果設容量上限。本批沒有量得最大房數／觀眾數。

TURN 後續保留 /api/ice、短時效認證、環境秘密與 relay candidate／NAT／行動網路矩陣，不建立資源／開埠／啟動 coturn。OBS／SRS／SFU 另比較低延遲、轉碼、主播負擔、NAT、授權與費用；錄影／重播先定告知、配額、保留與存取政策，可再評估 MediaRecorder 或媒體伺服器，均未直接實作／付費。

## 測試與審查

```powershell
$env:STREAMTOGETHER_TEST_MYSQL = '0'
.\.venv\Scripts\python.exe -m unittest tests.test_channel_identity tests.test_channel_migration -v
.\.venv\Scripts\python.exe -m unittest discover -s tests -v
.\.venv\Scripts\python.exe -m pip check
node --test tests/*.mjs
git diff --check
```

新測試涵蓋名稱／保留字、原欄位與流水號保留、唯讀 check／真實預演、WAL 備份、stale plan、重跑、故障回滾、損壞／孤兒拒絕、owner 越權／過期登入、REPLACE、並行套用／註冊、升級後既有 Flask／聊天／signaling 相容。沒有改 JS，完整前端回歸仍需通過。真實 MySQL、Bash、Caddy 依環境跳過。

2026/11/21 本批結果：Python **374 項，369 通過、5 跳過、0 失敗**；其中新增 **25 項全通過**。跳過為 3 項選用真實 MySQL、Bash 與 Caddy 原生驗證。JavaScript **253 通過、0 失敗**，使用工具內建 Node 的 node:test.run 執行所有 15 個 `.mjs`，未安裝全機 Node。`pip check` 通過，沒有新增套件。Python 完整結果在被忽略的 `instance/development-checks/channels-python-tests.log`，JS 摘要在同目錄 `channels-js-tests.json`，不提交。

Git 安全檢查：49 個可達歷史提交未命中高可信度 GitHub Token／AWS access key／私鑰標頭模式，非測試程式的長憑證字串賦值模式沒有候選；歷史路徑與目前追蹤清單未發現 .env／資料庫／私鑰。這是指定模式與人工差異審查，不保證偵測所有秘密。既有忽略規則有效，沒有把備份、日誌、虛擬環境加入變更。

PR1 由吳建鄅審資料與安全，林鼎翔核對後續事件／網址契約，葉典其僅審設計。合併不表示多房已可用、不授權部署。Push 前依 AGENTS.md 列清單與安全結果另取確認，不自行合併 main。
