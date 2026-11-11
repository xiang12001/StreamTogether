# 主播聊天室管理與即時投票

本功能在本機分支 `feature/host-moderation-polls` 開發；不代表 Azure 已升級。

## 新功能與使用方式

- 主播後台新增「聊天室管理」，可以直接聊天；只有**正在開播的登入工作階段**能刪除觀眾的一般留言。
- 觀眾頁、主播頁與獨立聊天室同步顯示「此留言已由主播移除」。重新整理後仍隱藏原文；正在顯示的對應彈幕也移除。
- 刪除採軟刪除：原始 `messages` 資料保留，新增 `message_moderations` 保存刪除者與時間；一般歷史接口不送出被刪除原文。
- 禮物／斗內留言通知目前不提供刪除，此版本處理一般聊天訊息。
- 主播可在直播中發起一題投票，題目最多 100 字，2～4 個不重複選項，每項最多 50 字。
- 登入觀眾每帳號每題一票，不可改票；訪客與主播只能看結果。同帳號多開分頁仍只有一票。
- 得票數與百分比即時更新；晚加入或重新整理能取得目前題目、結果與自己的投票狀態。
- 主播可手動結束，結束後能開下一題；停播、主播斷線、登出或網站重啟會結束未完成投票，資料保留。
- 投票權限與留言管理不新增觀看人數、不操作 Camera／Mic、不重新建立影音連線。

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

在 PowerShell 專案根目錄，先讀取檢查（不會建立不存在的 SQLite）：

```powershell
.\.venv\Scripts\python.exe -m deploy.migrate_interactions --sqlite instance/streamtogether.sqlite3
```

若 `SQLITE_PATH` 不是預設值，使用實際路徑；不要把整份 `.env` 貼到聊天或報告。
已有資料時先依 README 使用 SQLite backup API，備份到一個**未存在的新檔名**。
完成備份後才啟動 `python app.py`；或先執行 `--apply` 升級並再次檢查。
首次啟動、還沒有 SQLite 時，App 會建立新資料庫，不需要執行升級工具。

MySQL 只供之後組員審查並確認範圍後使用：

```bash
python -m deploy.migrate_interactions --env-file /etc/streamtogether/streamtogether.env
# 明確確認備份、停播、程式版本與權限後，才加 --apply
```

`--check` 模式為預設（不帶 `--apply`）；此工具不連 Azure，不備份、不刪資料。
本功能沒有執行正式 MySQL 升級，不重跑已完成的 SQLite → MySQL 遷移。
回復優先換回上一版程式，保留新增表；不要 DROP 表或用舊資料庫覆蓋新資料。

## 程式與事件流程

- `interaction_store.py`：資料庫交易、軟刪除、投票、結果查詢。
- `interactions.py`：目前主播工作階段驗證、輸入驗證與 Socket.IO 事件。
- `static/js/interactions.js`：投票表單／長條結果、管理權限與操作提示。
- `templates/_poll_panel.html`：主播與觀眾共用投票元件。
- 主播管理 Socket 使用 `/webrtc` namespace；一般聊天仍使用 `/chat`。

| 事件 | 行為 |
| --- | --- |
| `moderation:sync` | 取得自己的管理資格，不能由客戶端指定主播身分 |
| `moderation:delete` | 只送 `message_id`，伺服器驗證後軟刪除 |
| `chat:deleted` | 通知所有聊天室隱藏原文 |
| `moderation:deleted` | 通知主播／觀眾影片移除對應彈幕 |
| `poll:sync` | 取得最新題目、公開票數及自己的選擇，不含其他人的投票明細 |
| `poll:create` | 目前主播建立題目與選項 |
| `poll:vote` | 登入觀眾送 `poll_id` 與 `option_id` |
| `poll:close` | 目前主播結束本場題目 |
| `poll:changed` | 廣播變更通知，各頁重新取得個人化結果 |

## Windows 人工驗收

在本機以 README 啟動；帳號 A 用一般視窗開主播後台，帳號 B 用無痕開觀眾頁，訪客 C 用另一個瀏覽器。
所有連線使用同一個 `http://127.0.0.1:5000`，實際影音請戴耳機。

1. 未開播：A 可聊天，但沒有刪留言權限、不能建立投票。
2. A 開播，B 發言：A 的聊天室管理顯示「刪除留言」。A 刪除後，A／B／C 同步顯示墓碑，對應彈幕立即消失。
3. 重新整理 B／C 與另開獨立聊天室：被刪除的原文不再顯示；其他訊息及禮物正常。
4. A 建立題目與 2～4 選項：B／C 即時看到；空題目、太長、空選項或重複選項應拒絕。
5. B 投票：A／B／C 票數與比例同步更新，B 顯示自己的選擇且無法改票；C 不能投。
6. B 同帳號再開另一分頁：只能看到自己的那一票，不能再投。再用另一帳號投，總票數正確增加。
7. A 手動結束：B 不能再投；A 可發起下一題。晚加入／重新整理仍取得正確結果。
8. 停播、關閉主播分頁、登出主播：投票結束、刪留言按鈕消失；下一場可建立新題目。
9. 維持直播中操作聊天／投票，同時切濾鏡、分享螢幕、送禮，確認影音與原有功能不受影響。
10. 檢查 375px 寬度：題目、長選項、按鈕與聊天室不超出畫面。

自動測試使用假的瀏覽器元件與隔離 SQLite；不能取代實體 Camera／Mic、真實 MySQL、手機、跨網路或 Azure 驗收。

## 本機自動測試

```powershell
$env:STREAMTOGETHER_TEST_MYSQL = '0'
.\.venv\Scripts\python.exe -m unittest discover -s tests -v
node --test tests/test_interactions_client.mjs tests/test_chat_client.mjs tests/test_danmaku_client.mjs
```

Node.js 只供自動測試，網站執行不需要 Node.js。執行後記錄實際結果；未跑過的環境不得標記驗收通過。
