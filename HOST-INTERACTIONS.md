# 主播聊天室管理與即時投票

本功能在本機分支 `feature/host-moderation-polls` 開發；不代表 Azure 已升級。

## 新功能與使用方式

- 主播後台新增「聊天室管理」，可以直接聊天；只有**正在開播的登入工作階段**能刪除觀眾的一般留言。
- **只能刪本場直播期間的留言**：開播時記下當時最大的留言 id，之後的留言才算本場；開播前、停播期間或上一場的留言不顯示刪除按鈕，伺服器也拒絕（`NOT_CURRENT_STREAM`）。開播當下若資料庫讀不到起點，這一場暫停刪留言（`MODERATION_UNAVAILABLE`）。
- **刪留言限流**：每位主播（登入工作階段）任意 10 秒內最多 5 則，超過回 `RATE_LIMITED`；格式錯誤或非主播的請求不計數。
- 觀眾頁、主播頁與獨立聊天室同步顯示「此留言已由主播移除」。重新整理後仍隱藏原文；正在顯示的對應彈幕也移除。
- 刪除採軟刪除：原始 `messages` 資料保留，新增 `message_moderations` 保存刪除者與時間；一般歷史接口不送出被刪除原文。目前沒有復原工具（見「後續項目」）。
- 禮物／斗內留言通知目前不提供刪除，此版本處理一般聊天訊息。
- 主播可在直播中發起一題投票，題目最多 100 字，2～4 個不重複選項，每項最多 50 字。
- 登入觀眾每帳號每題一票，不可改票；訪客與主播只能看結果。同帳號多開分頁仍只有一票。
- 發起／結束投票只在主播後台；主播在同一瀏覽器開 `/watch` 只看結果，狀態列提示到主播後台管理。
- 得票數與百分比由伺服器**合併約 0.3 秒內的變更後廣播一次公開結果**，各頁直接套用，不必回頭查詢；晚加入或重新整理能取得目前題目、結果與自己的投票狀態。
- **直播中只顯示本場的投票**，不顯示上一場的題目；沒開播時顯示最近一題的最後結果。
- 主播可手動結束，結束後能開下一題；停播、主播斷線、登出或網站重啟會結束未完成投票，資料保留。
- 換場當下若資料庫暫時錯誤、沒能結束舊題目：各頁仍顯示「投票已結束」（不屬於本場直播的題目一律不算進行中），伺服器每 5 秒在背景重試，恢復後結束該題並廣播最後結果。
- 聊天室連線（`/chat`）單獨斷線時暫時隱藏刪除按鈕，重新連上後依原本權限恢復，不必按「重新讀取投票與權限」。
- 投票權限與留言管理不新增觀看人數、不操作 Camera／Mic、不重新建立影音連線；主播切換麥克風、鏡頭或螢幕分享不會讓各頁重新查詢投票。
- `poll:sync`、`moderation:sync` 每個連線各自 5 秒內最多 5 次（照表情反應的滑動視窗做法），超過回 `RATE_LIMITED`，頁面保留目前畫面並在 2 秒後重試一次。

## 資料結構與升級

只新增四張表，不清空、重建或刪除既有資料：

| 表 | 用途 |
| --- | --- |
| `message_moderations` | 一則留言一筆墓碑，保存刪除者與刪除時間 |
| `polls` | 題目、主播、直播場次、開始／結束時間與結果版本 |
| `poll_options` | 題目選項，與題目組成複合主鍵 |
| `poll_votes` | 投票紀錄，`(poll_id, user_id)` 主鍵保證每帳號一票 |

SQLite／MySQL 皆有結構與共用資料層。MySQL 使用 InnoDB、列鎖、外鍵及交易。
新增資料表於 App 啟動時自動建立；**啟動新版前先停止舊程式並備份**。
既有 `.env`、SECRET_KEY、帳號、訊息、點數、送禮與每日領點資料均應保留。

### 升級工具會列出所有會變更的表

App 啟動與升級工具的 `--apply` 都執行完整的 `initialize()`：資料庫若還沒升級禮物／領點結構（例如目前的正式 MySQL），會連同四張互動表一起補上 `users.points`、`gift_transactions`、`gift_transactions.message`、`daily_point_claims` 及缺少的舊版索引。因此 `deploy.migrate_interactions` 先列出**所有**會變更的表；`--apply` 必須以 `--confirm-tables` 列出完全相同的清單（順序、空白不拘）才執行，清單不同就輸出 `"mode": "refused"` 與完整清單後拒絕，資料庫維持原狀。

| 輸出欄位 | 意義 |
| --- | --- |
| `tables_to_change` | `--apply` 會變更的每一張表，也就是 `--confirm-tables` 要列出的清單 |
| `changes` | 每張表的變更：`create_table`、`add_column:欄位`、`add_index:索引`（SQLite）、`add_unique_index:欄位`（MySQL） |
| `other_tables_to_change` | 四張互動表以外也會被變更的表；不是空的，代表會一併升級禮物／領點或舊版索引 |
| `counts` | 各既有表筆數（只計數，不讀內容）；`--apply` 後比對，既有表筆數改變就回報失敗 |
| `status` | `ready`（不需變更）、`migration_needed`、`incompatible`（既有表結構不相容，拒絕執行） |

在 PowerShell 專案根目錄，先讀取檢查（不寫入，也不會建立不存在的 SQLite）：

```powershell
.\.venv\Scripts\python.exe -m deploy.migrate_interactions --sqlite instance/streamtogether.sqlite3
```

若 `SQLITE_PATH` 不是預設值，使用實際路徑；不要把整份 `.env` 貼到聊天或報告。
已有資料時先依 README 使用 SQLite backup API，備份到一個**未存在的新檔名**。
完成備份後才啟動 `python app.py`（App 啟動會直接補齊上述結構，不經確認）；或先以工具升級並再次檢查：

```powershell
# 逗號清單換成檢查輸出的 tables_to_change；以下只是「只缺四張互動表」時的例子
.\.venv\Scripts\python.exe -m deploy.migrate_interactions --sqlite instance/streamtogether.sqlite3 --apply --confirm-tables message_moderations,poll_options,poll_votes,polls
```

首次啟動、還沒有 SQLite 時，App 會建立新資料庫，不需要執行升級工具。SQLite 的 `--apply` 與 App 啟動相同，會把日誌模式設為 WAL。

MySQL 只供之後負責 Azure 的組員備份並確認範圍後使用：

```bash
python -m deploy.migrate_interactions --env-file /etc/streamtogether/streamtogether.env
# 核對 tables_to_change／other_tables_to_change；確認已停止服務、已 mysqldump 備份、程式版本與權限後才執行：
python -m deploy.migrate_interactions --env-file /etc/streamtogether/streamtogether.env --apply --confirm-tables <tables_to_change 以逗號連接>
```

正式環境要**先用本工具確認並升級、再啟動新版**：直接啟動新版程式也會由 `initialize()` 補齊全部結構，不會列出清單。完整的正式升級順序見 `deploy/DEPLOY.md` 第 16 節。
`--check` 模式為預設（不帶 `--apply`）；此工具不連 Azure，不備份、不刪資料。
本功能沒有執行正式 MySQL 升級，不重跑已完成的 SQLite → MySQL 遷移。
回復優先換回上一版程式，保留新增表；不要 DROP 表或用舊資料庫覆蓋新資料。

## 程式與事件流程

- `interaction_store.py`：資料庫交易、軟刪除、投票、結果查詢（`poll_snapshot` 使用一般讀取交易，不取得寫入鎖）。
- `interactions.py`：目前主播工作階段驗證、輸入驗證、限流、合併廣播與 Socket.IO 事件。
- `static/js/interactions.js`：投票表單／長條結果、管理權限與操作提示；直接套用 `poll:changed` 的公開結果。
- `templates/_poll_panel.html`：主播與觀眾共用投票元件。
- 主播管理 Socket 使用 `/webrtc` namespace；一般聊天仍使用 `/chat`。

鎖的順序固定為 `room.lock` → `write_lock` → `chat_message_lock`（詳見 `interactions.py` 開頭說明）：

- `room.lock` 是 WebRTC signaling 共用的鎖，互動功能只在裡面複製直播狀態，**不在鎖內查資料庫**；只有開播／停播的換場處理例外（每場各一次）。
- `write_lock` 讓發起／結束投票、投票、刪留言與換場互相排隊：寫入在鎖內確認仍是同一場才寫入；停播會等進行中的寫入 commit 再結束該題，不會留下屬於已結束場次的進行中投票。
- `poll:sync`、`moderation:sync` 不取得 `write_lock`，資料庫查詢不在任何鎖內。
- 換場時若沒能結束舊投票，背景重試（`STALE_POLL_RETRY_DELAY`，預設 5 秒）只取得 `write_lock`，不取得 `room.lock`；同一時間只有一個重試迴圈，成功或下一次換場成功後停止。

| 事件 | 行為 |
| --- | --- |
| `moderation:sync` | 取得自己的管理資格 `{can_moderate, after_message_id}`；`after_message_id` 為本場留言起點（id 大於它的才可刪），不能由客戶端指定主播身分；每連線 5 秒 5 次 |
| `moderation:delete` | 只送 `message_id`，伺服器驗證主播、本場範圍與限流後軟刪除；失敗碼含 `HOST_REQUIRED`、`NOT_CURRENT_STREAM`、`RATE_LIMITED`、`MODERATION_UNAVAILABLE`、`NOT_FOUND`、`OWN_MESSAGE` |
| `chat:deleted` | 通知所有聊天室隱藏原文 |
| `moderation:deleted` | 通知主播／觀眾影片移除對應彈幕 |
| `poll:sync` | 取得題目、公開票數及自己的選擇（直播中只取本場），另回 `stream_id`、`is_host_account` 供前端判斷能否投票；不含其他人的投票明細；每連線 5 秒 5 次 |
| `poll:create` | 目前主播建立題目與選項 |
| `poll:vote` | 登入觀眾送 `poll_id` 與 `option_id`；成功 ACK 回 `{poll_id, option_id}`，前端直接標記自己的選擇 |
| `poll:close` | 目前主播結束本場題目 |
| `poll:changed` | 約 0.3 秒內的變更合併成一次廣播，內容為公開結果 `{poll}`（題目、選項票數、版本、場次），不含任何人的選擇或主播帳號 id；各頁只套用不比畫面舊的版本 |

## Windows 人工驗收

在本機以 README 啟動；帳號 A 用一般視窗開主播後台，帳號 B 用無痕開觀眾頁，訪客 C 用另一個瀏覽器。
所有連線使用同一個 `http://127.0.0.1:5000`，實際影音請戴耳機。

1. 未開播：A 可聊天，但沒有刪留言權限、不能建立投票。
2. A 開播，B 發言：A 的聊天室管理顯示「刪除留言」（有滑鼠時移到留言上、或按 Tab 才會出現；觸控裝置一直顯示）。A 刪除後，A／B／C 同步顯示墓碑，對應彈幕立即消失。
3. 重新整理 B／C 與另開獨立聊天室：被刪除的原文不再顯示；其他訊息及禮物正常。
4. A 建立題目與 2～4 選項：B／C 即時看到；空題目、太長、空選項或重複選項應拒絕。
5. B 投票：A／B／C 票數與比例同步更新，B 顯示自己的選擇且無法改票；C 不能投。
6. B 同帳號再開另一分頁：只能看到自己的那一票，不能再投。再用另一帳號投，總票數正確增加。
7. A 手動結束：B 不能再投；A 可發起下一題。晚加入／重新整理仍取得正確結果。
8. 停播、關閉主播分頁、登出主播：投票結束、刪留言按鈕消失；下一場可建立新題目。
9. 維持直播中操作聊天／投票，同時切濾鏡、分享螢幕、送禮，確認影音與原有功能不受影響。
10. 檢查 375px 寬度：題目、長選項、按鈕與聊天室不超出畫面。
11. **只能刪本場留言**：開播前 B 先發言一則；A 開播後 B 再發言。A 的聊天室管理只在開播後那則顯示「刪除留言」。停播再開播，上一場的留言按鈕消失。
12. **刪留言限流**：B（或多個帳號）在本場發 6 則以上，A 在 10 秒內連刪 6 則，第 6 則顯示「刪除太快，請稍候再試。」，約 10 秒後可再刪。
13. **新一場不顯示舊投票**：A 發起投票、B 投票、A 停播，B／C 仍看到最後結果；A 重新開播後，B／C 顯示「目前沒有投票，等待主播發起」。
14. **投票即時性**：B、另一帳號 D 與 C 同時開著頁面，B、D 連續投票，A／B／C／D 的票數約 0.3 秒內一起更新，不需重新整理；B、D 各自顯示「✓ 你的選擇」。
15. **主播操作不重抓投票**：投票進行中，A 切麥克風、關／開鏡頭、分享螢幕，B／C 的投票區不閃爍、不跳回「正在連線並讀取投票…」。
16. **投票潮時的影音**：準備 5 個以上觀眾分頁，投票進行中同時讓新觀眾加入或重新整理觀眾頁，新觀眾應正常連上影音，不明顯變慢。
17. **讀取限流提示**：在 B 的觀眾頁連按「重新讀取投票與權限」6 次以上，顯示「讀取太頻繁，請稍候再試。」，畫面保留原本結果，約 2 秒後自動恢復。
18. **停播時資料庫暫時錯誤**：以獨立測試資料庫啟動（`$env:SQLITE_PATH = 'instance/manual-interactions.sqlite3'`）。A 發起投票、B 投票後，另開 PowerShell 以下方指令鎖住寫入 30 秒，A 在 15 秒內停播（約 10 秒後才完成）。B／C 顯示「投票已結束，以下為最後結果。」、沒有投票按鈕；終端機出現「未能結束舊投票；資料庫恢復後會自動重試。」。放鎖後約 5～15 秒出現「已結束換場時未能結束的舊投票。」，唯讀查詢的 `closed_at` 不再是 `None`，票數保留。
19. **聊天室單獨重連**：A 的主播後台顯示 B 留言的「刪除留言」後，在 A 的 DevTools 於 `static/js/chat.js` 的 `renderMessages` 第一行下中斷點，讓 B 再發一則留言使其暫停，在 Console 執行 `socket.disconnect(); setTimeout(() => socket.connect(), 2000)`，取消中斷點並繼續執行。聊天室短暫顯示連線中斷，重新連上後「刪除留言」自動出現，不必按「重新讀取投票與權限」；之後停播，按鈕立即消失。
20. **主播同瀏覽器開觀眾頁**：A 開播後在同一瀏覽器另開 `/watch`，投票區沒有「發起投票」表單，顯示「目前沒有投票；請在主播後台發起投票。」；A 從主播後台發起投票後，`/watch` 只顯示題目與票數，沒有「投這一票」與「結束投票」。主播後台照常可結束投票。

第 18 項用的指令（只對獨立測試資料庫；鎖住後 `rollback`，不改資料）：

```powershell
.\.venv\Scripts\python.exe -c "import sqlite3, time; c = sqlite3.connect('instance/manual-interactions.sqlite3', isolation_level=None); c.execute('BEGIN EXCLUSIVE'); print('locked 30s'); time.sleep(30); c.rollback(); print('released')"
.\.venv\Scripts\python.exe -c "import sqlite3; c = sqlite3.connect('file:instance/manual-interactions.sqlite3?mode=ro', uri=True); print(c.execute('SELECT id, closed_at FROM polls ORDER BY id DESC LIMIT 1').fetchone())"
```

自動測試使用假的瀏覽器元件與隔離 SQLite；不能取代實體 Camera／Mic、真實 MySQL、手機、跨網路或 Azure 驗收。

## 後續項目

已修正：鎖重新設計、sync 移到鎖外、合併廣播、限流、只能刪本場留言、新一場不顯示舊投票；
`fix/interactions-followups` 另修正升級工具列出所有會變更的表並須確認、停播時結束投票失敗會自動重試、`/chat` 重新連線恢復刪除按鈕、主播同瀏覽器的觀眾頁不顯示投票管理。仍待處理：

- **刪留言的復原工具**：目前只能軟刪除、沒有復原方式；需要時另做管理用的查詢／復原，不 DROP、不覆蓋資料。
- **其他升級工具同樣會默默補齊**：`deploy.migrate_gifts`、`deploy.migrate_points_superchat` 的 `--apply` 也執行完整的 `initialize()`，會一併建立領點／四張互動表，但輸出只列出各自的結構。正式升級請用 `deploy.migrate_interactions` 一次列出並確認全部變更；那兩個工具若要繼續使用，需比照補上確認清單。
- **真實 MySQL 整合測試**：互動功能目前只有 MySQL 替身測試；升級工具的 MySQL 清單也只以替身驗證，正式執行前請組員以 `--check` 核對。
- **並行 sync 的吞吐量**：sync 移出 `room.lock` 後不再阻擋 signaling，但本機量測多條執行緒同時 sync 時，總完成時間比改前序列執行時長（4 執行緒 620 次約 2.9 秒 → 約 4 秒，推測為 Python GIL 與 SQLite 檔案鎖競爭）。前端已不會因投票產生大量 sync，若開播瞬間觀眾很多仍嫌慢，可再評估以獨立的讀取鎖序列化 sync 查詢（不影響 `room.lock`）。

## 本機自動測試

```powershell
$env:STREAMTOGETHER_TEST_MYSQL = '0'
.\.venv\Scripts\python.exe -m unittest discover -s tests -v
node --test tests/test_interactions_client.mjs tests/test_chat_client.mjs tests/test_danmaku_client.mjs
# 完整前端測試清單見 CONTRIBUTING.md
```

Node.js 只供自動測試，網站執行不需要 Node.js。執行後記錄實際結果；未跑過的環境不得標記驗收通過。
