# StreamTogether

## 多房間上正式 MySQL（PR #134）

正式 MySQL 也能開多房間：以 `deploy/migrate_multiroom.py` 明確遷移（不建 trigger、可續跑、記錄版本與校驗），root 只對 `channel_active_polls`、`channel_follows` 授權 DELETE，再設定 `MULTIROOM_ENABLED=1` 與 `DEFAULT_CHANNEL_SLUG`。
設計與決定見 [docs/MULTIROOM-MYSQL.md](docs/MULTIROOM-MYSQL.md)，切換步驟與三層退路見 `deploy/DEPLOY.md` 第 20 節。CI 的 `mysql` job 以 MySQL 8.0.46 跑全部多房間、遷移與退路的測試。本機開發仍用 SQLite 的三個遷移工具。

## PR18：多直播間事件隔離（本機開發）

`feature/multiroom-isolation` 以尚未合併的 PR17 為基礎，新增每頻道 Socket.IO／WebRTC／聊天／互動狀態隔離及 rooms_v1 安全遷移。
預設維持單房間，只有明確遷移的隔離 SQLite 才可設 `MULTIROOM_ENABLED=1`；不連 Azure／正式 MySQL，不自動升級既有庫。
Windows 使用方法、測試、堆疊合併順序與 PR19 頁面計畫見 [ROOM-ISOLATION.md](ROOM-ISOLATION.md)。

## PR17：多直播間資料基礎（本機開發）

2026/11/21 從最新 `origin/main`（`02c0df6`）建立 `feature/channel-schema-migration`。
第一批新增頻道識別／資料層及 SQLite 的 check、記憶體預演、計畫核對、先備份再交易套用。
網站啟動不會自動升級頻道；既有帳號／聊天／點數原欄位保留。PR17 本身維持單房間；
多主播與事件隔離由上方 PR18 接續，完整頻道頁由 PR19 規劃。既有本機庫未套用，Azure／正式 MySQL 未操作。
功能盤點、資料歸屬、Windows 指令及 PR2～PR4 驗收設計見 [MULTIROOM.md](MULTIROOM.md)。

## 新增：置頂訊息、首頁直播縮圖（本機開發）

分支 `feature/pinned-thumbnail`，由合併 #11～#15 後的 main 開出。

- **置頂訊息**：主播在後台聊天室管理按「置頂」，那則訊息顯示在所有聊天室（含訪客）的最上方；可以按「取消置頂」。
  - 一次一則，只能置頂本場的留言，主播自己的留言也可以。
  - 停播、主播斷線、登出，或那則被刪除時自動清掉。
- **首頁直播縮圖**：主播後台的「首頁縮圖」卡片有三種來源：
  - **自動**（預設）：每 30 秒抓一次送給觀眾的畫面，包含濾鏡與螢幕分享。
  - **固定畫面**：按一下固定目前的畫面。
  - **上傳圖片**：在瀏覽器縮小到 640×360 以內、重新壓成 JPEG，照片的位置等資訊不會上傳。
  - 伺服器只收 JPEG（最多 256 KB、1280×720），再移除一次所有中繼資料。
  - 縮圖只存在伺服器記憶體、只在這一場有效，停播後清掉，舊網址回 404。
- 只有目前開播的主播可以操作，都以既有的 `SlidingWindowLimiter` 限流（置頂 10 秒 5 次、縮圖 60 秒 10 次）。

不改資料庫結構、不需要遷移；沒有部署或升級 Azure，也沒有動正式 MySQL。說明、事件與逐步驗收見 [PINNED-THUMBNAIL.md](PINNED-THUMBNAIL.md)。自動測試通過；使用者已在電腦本機確認置頂與取消置頂、自動縮圖、濾鏡後的縮圖、固定畫面、上傳圖片、另存的縮圖沒有 GPS、停播後清掉（2026/11/20）。**訪客看到置頂、刪除時清除置頂、只有主播能操作、限流、螢幕分享與關閉攝影機時的縮圖、舊縮圖網址 404、手機寬度、實體手機、跨網路尚未人工驗收。**

## 新增：表情選單、@提及、直播資訊列、首頁直播卡片（本機開發）

分支 `feature/live-info`，由 `feature/twitch-ui` 開出（包含 #11～#14 的內容）。

- **表情選單**：聊天輸入框旁的 😊 按鈕，點一下表情就插在游標位置；選單保持開啟可連續插入，Esc 或點外面關閉。訊息仍是純文字，長度規則不變。
- **@提及**：輸入 `@` 時從聊天室最近發言的帳號裡選名字（上下鍵＋Enter／Tab，或滑鼠）；別人的訊息裡出現 `@你的帳號名稱` 時，整則訊息以紫色底與「@你」標籤標示。只在瀏覽器判斷，伺服器不變。
- **直播資訊列**：觀眾頁影片正下方顯示直播標題、主播名稱、已直播時間（每秒更新，以伺服器時鐘校正）、觀看人數（沿用 `viewers:count`）。
  - 主播可以在**直播中**按「更新標題」修改，所有觀眾頁立即更新、不重新連線。只有目前開播的主播可以改，以既有的 `SlidingWindowLimiter` 限流（每次登入 30 秒最多 5 次）。標題只存在伺服器記憶體。
- **首頁直播卡片**：LIVE 標籤、標題、主播、觀看人數、已直播時間，點了進觀眾頁；沒開播時顯示「目前沒有直播」。每 15 秒向新的唯讀 `/api/live` 更新。

標題、主播名稱與留言都以 `textContent` 顯示；`stream:state` 與 `/api/live` 都不含帳號 id。**主播的帳號名稱因此成為公開資訊**（觀眾頁與首頁都會顯示），帳號 id 仍不外流。不改資料庫結構、不需要遷移；沒有部署或升級 Azure，也沒有動正式 MySQL。說明、事件與逐步驗收見 [LIVE-INFO.md](LIVE-INFO.md)。自動測試通過；使用者已在電腦本機確認首頁卡片、資訊列、改標題（含 `<b>` 標題照原文顯示）、表情選單、@提及與 375px 手機寬度（2026/11/20）。**限流、只有主播能改、實體手機、跨網路、裝置時鐘不準尚未人工驗收。**

## 新增：聊天室徽章與名字顏色、禮物特效、劇場模式（本機開發）

分支 `feature/twitch-ui`，由 `feature/viewer-quality` 開出，並以 merge 併入 `fix/interactions-followups`。參考 Twitch 的三個看得到的功能：

- **聊天室徽章與名字顏色**：
  - 目前開播的主播，名字前面有紅色「主播」標籤；停播後消失。目前只有主播有管理權限，沒有另外的管理員，所以只有這一種徽章。
  - 每個帳號的名字有固定顏色，由伺服器依帳號 id 算出、不存資料庫，在深色底上對比至少 5:1。
  - 沒有帳號的舊匿名訊息顯示灰色（訪客只能閱讀、不能發言）。
  - 廣播不含帳號 id；徽章用 HMAC 帳號代號比對，主播沒發言時看不出主播是哪個帳號。
- **禮物特效**：送禮時在播放器上方中央疊一層 DOM 動畫，顯示誰送了什麼，不畫進影片串流。
  - 一次播一則、其餘排隊，同一人連送同一種禮物併成「×N」。
  - 每則 2.5～4.5 秒，後面有人排隊時縮成 1.5 秒，佇列最多 10 則。
  - 觀眾頁與主播頁各有「禮物特效：開／關」，像彈幕一樣可以關掉。
- **劇場模式**（觀眾頁）：聊天欄的「劇場模式」一鍵放大影片、聊天室放在旁邊；手機寬度改成影片在上、聊天室在下。按 Esc 離開，不影響影音連線。

不改資料庫結構、不需要遷移；沒有部署或升級 Azure，也沒有動正式 MySQL。說明、事件與逐步驗收見 [TWITCH-UI.md](TWITCH-UI.md)。自動測試通過；使用者已在電腦本機確認徽章、名字顏色、禮物特效（含 ×5 合併與關閉）與劇場模式（含 375px 手機寬度）（2026/11/20）。**減少動態效果、實體手機、跨網路、訪客灰色名字尚未人工驗收。**

## 新增：觀眾自選畫質（本機開發）

分支 `feature/viewer-quality`。

- 觀眾頁的「畫質」選單：**自動**（預設，與原本相同）、**高**（原解析度，最高 1.5 Mbps）、**中**（約 480p，最高 800 kbps）、**低**（約 360p，最高 400 kbps）。
- 只影響自己的畫面：主播端只為這位觀眾的影像 sender 降低解析度與位元率，其他觀眾不變。
- **只能往下調**：每一級都和原本的平分上限取小值、不放大解析度，省下的預算也不分給別人，主播的上傳與編碼負擔不會變重（手機開播也一樣）。
- 主播的瀏覽器不支援縮小解析度時，那位觀眾自動改回「自動」並看到提示。
- `quality:set` 以伺服器端連線身分為準（訪客也能選）；`quality:report` 只接受目前開播的主播。兩者都用既有的 `SlidingWindowLimiter` 限流。
- 不改資料庫，選擇只存在伺服器記憶體與觀眾的瀏覽器。

數值、事件與逐步驗收見 [VIEWER-QUALITY.md](VIEWER-QUALITY.md)。電腦本機一位主播、兩位觀眾已人工測過部分項目（2026/11/20）：只有選「低」的觀眾變成 640×360，另一位維持 1280×720；選「低」時延遲測試量得出數字；重新整理後保留選擇。**主播端 CPU 與上傳量、不支援時退回、螢幕分享中切換、手機寬度、iPhone 開播與跨網路尚未人工驗收**；沒有部署或升級 Azure，也沒有動正式 MySQL。

## 新增：一鍵延遲測試與 iPhone 濾鏡相容模式（本機開發）

分支 `feature/latency-test` 分兩部分：

- **iPhone 濾鏡相容模式**：iOS 上的瀏覽器（含 Google Chrome）都是 WebKit，canvas `ctx.filter` 預設關閉，舊版因此在 iPhone 上無法切換濾鏡。現在改用混合模式近似，見第 4 節「濾鏡」。
- **一鍵延遲測試**：
  - 主播按預覽下方的「延遲測試」，約 13 秒內在送出的畫面左上角加上黑白方塊標記。
  - 觀眾頁偵測標記的顯示時間，經伺服器校正兩端時鐘後，顯示 10 次「畫面送出到觀眾顯示」的實測延遲與平均。實測包含編碼、網路、緩衝、解碼與顯示，**不含鏡頭感光**。
  - 實測與原本的「估計延遲（RTT/2＋緩衝）」分開顯示。
  - 只有目前開播的主播能啟動；同時一場；每位主播 60 秒最多 3 次。不改資料庫。

Demo 時助教用碼表量延遲：主播先開「延遲量測模式」（#124），步驟見 [DEMO-LATENCY.md](DEMO-LATENCY.md)。

原理、誤差（以 720p、15 fps 計算）、事件與逐步驗收見 [LATENCY-TEST.md](LATENCY-TEST.md)。**iPhone 尚未實機驗收**（需 HTTPS 部署）；沒有部署或升級 Azure，也沒有動正式 MySQL。

## 新增：主播刪留言與即時投票（本機開發）

分支 `feature/host-moderation-polls` 新增主播後台聊天室管理與單題即時投票。
只有目前開播的登入工作階段可刪除觀眾一般留言／發起與結束投票；留言採軟刪除，重新整理不回復原文。
只能刪本場直播期間的留言，每位主播 10 秒內最多刪 5 則；投票結果約 0.3 秒內合併廣播，直播中只顯示本場的投票。
登入觀眾每帳號每題一票；投票結果保留，停播或重啟後結束。既有帳號、聊天、禮物與點數不清空。
本機啟動新版會只增不刪地建立四張表，已有資料先備份；沒有部署／升級 Azure 或正式 MySQL。
使用方式、資料表、事件及逐步驗收見 [HOST-INTERACTIONS.md](HOST-INTERACTIONS.md)。

電子工程綜整課程三人直播平台專題。固定使用 HTML／CSS／Vanilla JavaScript、Python 3.11+、Flask、Flask-SocketIO、WebRTC、SQLite（本機）／MySQL（正式環境）。Azure L12 已完成 Step 05 基本部署及影音／聊天初步驗收；GitHub 私有儲存庫已完成初次匯入，目前進入 12/13 Demo 前的功能開發，每項功能在自己的分支開發並以 Pull Request 合併。TURN（coturn）已在 2026/12/4 上線（[DEPLOY.md](deploy/DEPLOY.md) 第 17 節）；表情反應（`feature/reactions`）已通過自動測試及本機基本人工驗收；虛擬禮物斗內（`feature/gifts`，只用 Demo 點數、不接真實金流）已通過自動測試及本機基本人工驗收；訪客唯讀聊天室、彈幕、觀看人數、直播標題與聊天限流（`feature/danmaku`）已通過自動測試及本機基本人工驗收；主播後台的濾鏡、背景音樂與預覽彈幕開關（`feature/studio-effects`）已通過自動測試及本機部分人工驗收；主播螢幕分享（`feature/screen-share`）已通過自動測試及本機基本人工驗收；每日免費領點與斗內留言語音（`feature/points-superchat`）已通過自動測試及本機基本人工驗收。

## 目前範圍與驗收狀態

截至 **2026/11/10**，Step 04 已加入註冊、登入、登出、帳號權限及可切換的資料層。Step 05 的 `deploy/` 提供正式入口、Gunicorn／Caddy／systemd 範本、唯讀檢查、備份與遷移工具，以及 [部署指南](deploy/DEPLOY.md)。Windows 本機繼續使用下方的啟動方法與現有 SQLite。

**Azure L12 目前運作中，正式網站已經是多房間**（2026/12/7 切換）。正式環境的最新狀態以 [DEPLOY.md](deploy/DEPLOY.md)「最新狀態」為準，下表是各功能的驗收紀錄。既有正式 MySQL 遷移已完成，不得重跑遷移或以新庫取代舊資料。

| 功能 | 狀態 |
| --- | --- |
| Step 01 首頁／健康檢查、Step 02 基本聊天 | 使用者已通過基本驗收 |
| Step 03 Camera／Voice 實際影音傳輸 | 使用者確認本機與 Azure 觀眾基本影像／聲音正常 |
| 影音邊界與權限清理 | 靜音、鏡頭開關、停重播、重連、多觀眾、登出撤銷**尚未完成人工驗收** |
| Step 04 帳號／權限／SQLite | 已通過基本本機測試；Azure 已確認既有帳號登入狀態，完整回歸依第 5 節執行 |
| Azure 聊天人工驗收 | 舊三則訊息顯示、雙向即時同步、重新整理後保留，使用者均回報通過 |
| Step 05 B1～B9 | 使用者回報完成，包含 SQLite → MySQL 正式遷移及資料驗證 |
| Step 05 B10～B11 | 截圖確認 Caddyfile 備份／原生驗證、三服務 active／enabled，管理連接埠僅監聽 loopback |
| Step 05 B12 外部自動檢查 | 34 通過、0 失敗，包含 HTTPS、HTTP 轉址、WebSocket、訪客權限與私密路徑封鎖 |
| 跨裝置／跨網路、TURN、NSG 複核、VM 重開機恢復 | **尚未完成本輪驗收**；TURN 已在 2026/12/4 上線（[DEPLOY.md](deploy/DEPLOY.md) 第 17 節） |
| 觀眾頁連線數據、主播擷取預設、每位觀眾位元率上限（`feature/latency-stats`） | 自動測試通過；使用者回報本機單一觀眾通過（2026/11/11）。多觀眾位元率分配、鏡頭不支援時退回、碼表實測與跨網路**尚未人工驗收** |
| 表情反應（`feature/reactions`） | 自動測試通過；使用者回報本機通過（2026/11/11）：開播前按鈕停用、主播與觀眾頁都顯示、連按限流、停播後清除。同時 20 個上限、兩位觀眾各自限流、手機版面、跨網路**尚未人工驗收** |
| 虛擬禮物斗內（`feature/gifts`） | 自動測試通過，MySQL 只以替身驗證。使用者回報本機通過（2026/11/11）：送火箭後剩 800 點，動畫、聊天室通知、排行榜正常；送皇冠後剩 300 點、按鈕變灰；停播後排行榜清空。第 5 節第 11 步其餘項目**尚未人工驗收**。正式環境升級（[DEPLOY.md](deploy/DEPLOY.md) 第 14 節）已在 2026/11/11 隨 `c572e18` 執行，之後在正式的 MySQL 上運作（2026/12/4 比對 VM 上的程式才確認） |
| 訪客唯讀聊天室、彈幕、觀看人數、直播標題、聊天限流（`feature/danmaku`） | 自動測試通過；不改資料庫結構。使用者回報本機通過（2026/11/11）：直播標題、觀看人數、訪客唯讀聊天室、彈幕（含開關）、聊天限流、停播清除。手機寬度、同時 30 則上限、減少動態效果、跨網路**尚未人工驗收** |
| 主播濾鏡、背景音樂、預覽彈幕開關（`feature/studio-effects`） | 自動測試通過；只改前端，不改後端與資料庫。使用者回報本機通過（2026/11/11）：濾鏡切換不斷線、濾鏡中表情／禮物／彈幕仍在上層、背景分頁 30 秒畫面持續、音樂混音與靜音、停播重設。延遲比較、不支援時退回、本機監聽、手機寬度、跨網路**尚未人工驗收**；第 5 節第 13 步其餘小步（主播預覽彈幕開關、濾鏡中關鏡頭、直播中換曲、新觀眾一進來就是濾鏡畫面）未在本次回報中，不推定通過 |
| 一鍵延遲測試（`feature/latency-test` 第二部分） | 自動測試通過；不改資料庫，測試狀態只在伺服器記憶體。使用者回報電腦本機手動測試（2026/11/20）：成功 10／10 次，實測平均 84 ms，估計延遲 40 ms。濾鏡／螢幕分享中測試、取消與中斷、限流提示、背景分頁、碼表對照、手機寬度、跨網路、**iPhone 實機尚未人工驗收**（步驟見 [LATENCY-TEST.md](LATENCY-TEST.md)） |
| 觀眾自選畫質（`feature/viewer-quality`） | 自動測試通過；不改資料庫，選擇只存在伺服器記憶體與觀眾瀏覽器。使用者回報電腦本機一主播兩觀眾測試（2026/11/20）：選「低」的觀眾 640×360、接收約 447 kbps（含聲音），另一位維持 1280×720、約 2.49 Mbps；選「低」時延遲測試量得出數字；重新整理後保留選擇。主播端 CPU／上傳量、不支援時退回、螢幕分享中切換、手機寬度、iPhone 開播、跨網路**尚未人工驗收**（步驟見 [VIEWER-QUALITY.md](VIEWER-QUALITY.md)） |
| 聊天室徽章與名字顏色、禮物特效、劇場模式（`feature/twitch-ui`） | 自動測試通過；不改資料庫結構。使用者回報電腦本機確認（2026/11/20）：主播徽章、名字顏色、禮物特效（含 ×5 合併與關閉）、劇場模式（含 375px 手機寬度）。減少動態效果、實體手機、跨網路、訪客灰色名字**尚未人工驗收**（步驟見 [TWITCH-UI.md](TWITCH-UI.md)） |
| 表情選單、@提及、直播資訊列、首頁直播卡片（`feature/live-info`） | 自動測試通過；不改資料庫結構，標題與開播時間只在伺服器記憶體。使用者回報電腦本機確認（2026/11/20）：首頁卡片、資訊列、改標題（含 `<b>` 標題照原文顯示）、表情選單、@提及、375px 手機寬度。限流、只有主播能改、實體手機、跨網路、裝置時鐘不準**尚未人工驗收**（步驟見 [LIVE-INFO.md](LIVE-INFO.md)） |
| 置頂訊息、首頁直播縮圖（`feature/pinned-thumbnail`） | 自動測試通過；不改資料庫結構，置頂與縮圖只在伺服器記憶體。使用者回報電腦本機確認（2026/11/20）：置頂與取消置頂、自動縮圖、濾鏡後的縮圖、固定畫面、上傳圖片、另存的縮圖沒有 GPS、停播後清掉。訪客看到置頂、刪除時清除置頂、只有主播能操作、限流、螢幕分享與關閉攝影機時的縮圖、舊縮圖網址 404、手機寬度、實體手機、跨網路**尚未人工驗收**（步驟見 [PINNED-THUMBNAIL.md](PINNED-THUMBNAIL.md)） |
| iPhone 濾鏡相容模式（`feature/latency-test` 第一部分） | 自動測試通過；只改前端。沒有 `ctx.filter` 的瀏覽器（iOS 的 WebKit）改用混合模式近似，預覽被暫停時自動恢復播放。**iPhone 尚未實機驗收**（需 HTTPS 部署） |
| 主播螢幕分享（`feature/screen-share`） | 自動測試通過；後端只在 `stream:state` 多一個 `screen_sharing` 欄位，不改資料庫。使用者回報本機通過（2026/11/11）：分享分頁時觀眾看得到且小字清楚、鏡頭小視窗與「螢幕分享中」標籤正常、按瀏覽器「停止共用」自動切回鏡頭且直播持續、分頁聲音混音正常、停播後重新開播回到鏡頭。第 5 節第 14 步其餘小步、手機、Firefox／Safari、跨網路**尚未人工驗收** |
| 每日免費領點、斗內留言＋語音（`feature/points-superchat`） | 自動測試通過，MySQL 只以替身驗證。資料庫只新增 `daily_point_claims` 表與 `gift_transactions.message` 欄位；本機 SQLite 已備份並遷移。使用者回報本機通過（2026/11/11）：領點加 500 後顯示「明天再來」、留言送禮的大卡片與語音、聊天室顯示留言、未點擊頁面時提示啟用語音、XSS 留言只顯示原文。第 5 節第 15 步其餘小步**尚未人工驗收**。正式環境升級（[DEPLOY.md](deploy/DEPLOY.md) 第 15 節）已在 2026/11/11 隨 `c572e18` 執行，之後在正式的 MySQL 上運作（2026/12/4 比對 VM 上的程式才確認） |

`/health` 只代表程式可回應，不能代表資料庫、影音或 TURN 已通過驗收。組員分工：林鼎翔負責前端與影音介面，吳建鄅負責後端／帳號／資料庫，葉典其負責部署與環境。協作方式請先閱讀 [CONTRIBUTING.md](CONTRIBUTING.md)、[AGENTS.md](AGENTS.md) 與 [CLAUDE.md](CLAUDE.md)。

## 1. Windows 環境與依賴

從 PowerShell 或 VS Code Terminal 執行，需 Python 3.11 以上；不必啟用虛擬環境或變更 PowerShell 執行原則。

```powershell
Set-Location -LiteralPath 'C:\Users\user\OneDrive\桌面\streamtogether'
python --version
```

首次使用才建立 `.venv`；已有 `.venv` 請跳過建立命令，直接安裝依賴。

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe -m pip check
```

若找不到 `python`，可試 `py -3`。這台電腦已安裝 Python 3.14.5，可用以下完整路徑建立環境：

```powershell
& 'C:\Users\user\AppData\Local\Python\pythoncore-3.14-64\python.exe' -m venv .venv
```

SQLite、unittest 是 Python 內建模組。本機啟動不需要安裝 MySQL 伺服器、Node.js 或 npm。`PyMySQL[rsa]` 同時安裝 MySQL 安全登入方式所需的 cryptography。Socket.IO 瀏覽器端程式已放在 `static/vendor/`，不依賴外部 CDN。

## 2. 環境設定與資料保護

以下命令只在 `.env` 不存在時複製範本，已有 SECRET_KEY 時保留原值；不顯示密鑰。

```powershell
if (-not (Test-Path -LiteralPath .env)) {
    Copy-Item -LiteralPath .env.example -Destination .env
}
.\.venv\Scripts\python.exe -c "import secrets; from dotenv import dotenv_values, set_key; dotenv_values('.env').get('SECRET_KEY') or set_key('.env', 'SECRET_KEY', secrets.token_hex(32))"
```

系統環境變數優先於專案根目錄 `.env`，不讀取父資料夾的設定。不要把 `.env` 放入 Git、截圖或報告，範本 `.env.example` 不含真實憑證。

| 設定 | 用途 |
| --- | --- |
| `SECRET_KEY` | 必須自行設定；用於 Flask session 簽章，沒有內建預設值 |
| `PORT`／`FLASK_DEBUG` | 預設 `5000`／`0` |
| `DATABASE_BACKEND` | `sqlite` 或 `mysql`；本機維持 `sqlite` |
| `SQLITE_PATH` | 預設 `instance/streamtogether.sqlite3`，相對於專案根目錄 |
| `MYSQL_HOST`／`MYSQL_PORT` | MySQL 主機與連接埠，預設 `127.0.0.1`／`3306` |
| `MYSQL_DATABASE`／`MYSQL_USER`／`MYSQL_PASSWORD` | MySQL 模式必須設定資料庫、專用帳號與密碼；不寫入程式碼 |
| `SESSION_HOURS` | 登入有效期，預設 12 小時，可設 1～168 |
| `SESSION_COOKIE_SECURE` | 本機 HTTP 設 `0`；正式 HTTPS 使用 `1` |
| `WEBRTC_STUN_URLS` | 逗號分隔 STUN URL，預設 `stun:stun.l.google.com:19302`；空值只嘗試 host candidates |

登入 Cookie 使用 HttpOnly、SameSite=Lax。註冊／登入／登出 POST 都驗證 CSRF token；登出網址的 GET 只顯示確認頁，不改變狀態。密碼使用 Werkzeug scrypt 加鹽雜湊，資料庫不保存明文密碼。資料庫只保存登入 token 的 SHA-256 摘要；HTTP 登出後撤銷該 token 並清理該次登入的聊天室／直播。Socket.IO 每次聊天或主播操作也會向資料庫驗證登入，不能沿用已登出的 session 副本。有效期到期會拒絕後續受保護操作；沒有計時器主動切斷已建立且閒置的影音連線，登出則會即時停止直播。

啟動時會以只增不刪的方式建立 `users`、`auth_sessions`、`messages`，舊 `messages` 補上可為 NULL 的 `user_id`。舊訊息的 ID、暱稱、內容與時間保持原值，不自動將歷史匿名暱稱歸屬給後來註冊的同名帳號。SQLite 結構遷移使用交易；遇到不相容結構或重複資料會報錯，不刪表重建。最近 50 則只是顯示上限，較舊資料仍保留。

禮物功能另外只新增 `users.points`（`DEFAULT 1000`，既有帳號直接取得 1000 點，不 UPDATE 任何列）與 `gift_transactions` 表。App 啟動時會自動補上；也可以先執行唯讀檢查 `.\.venv\Scripts\python.exe -m deploy.migrate_gifts --sqlite instance/streamtogether.sqlite3`，加上 `--apply` 才會執行。回復工具 `deploy.rollback_gifts` 會刪除送禮紀錄與點數，用法與正式環境步驟見 [DEPLOY.md](deploy/DEPLOY.md) 第 14 節。

每日領點與斗內留言另外只新增 `daily_point_claims` 表（領點紀錄，`(user_id, claim_date)` 唯一）與可為 NULL 的 `gift_transactions.message` 欄位，舊送禮紀錄的留言維持 NULL，不寫入任何既有列。App 啟動時同樣會自動補上，所以**要先備份再啟動新版網站**；唯讀檢查為 `.\.venv\Scripts\python.exe -m deploy.migrate_points_superchat --sqlite instance/streamtogether.sqlite3`，加上 `--apply` 才會執行。回復工具 `deploy.rollback_points_superchat` 會刪除領點紀錄與留言（已領的點數保留，不會扣回），用法見 [DEPLOY.md](deploy/DEPLOY.md) 第 15 節。

Step 04 修改前的原始碼與 SQLite 備份在 `instance/backups/`，已由 Git 忽略。資料庫備份透過 SQLite `Connection.backup()` 建立，包含已提交的 WAL 資料；請勿在服務運行時只複製 `.sqlite3` 主檔。可用下列命令再次建立備份（專案根目錄執行，不覆蓋舊備份）：

```powershell
.\.venv\Scripts\python.exe -c "from pathlib import Path; import sqlite3; from datetime import datetime; from dotenv import dotenv_values; p=Path(dotenv_values('.env').get('SQLITE_PATH') or 'instance/streamtogether.sqlite3'); d=Path('instance/backups'); d.mkdir(parents=True,exist_ok=True); target=d/('manual-'+datetime.now().strftime('%Y%m%d-%H%M%S-%f')+'.sqlite3'); source=sqlite3.connect(p.resolve().as_uri()+'?mode=ro',uri=True); dest=sqlite3.connect(target); source.backup(dest); dest.close(); source.close(); print(target)"
```

備份包含聊天內容與帳號雜湊，請留在本機私有位置。還原前必須停止服務，保留當下資料的另一份備份，再由組員確認要還原的版本；本次沒有執行還原或清空資料。

## 3. 啟動、網址與停止

```powershell
.\.venv\Scripts\python.exe app.py
```

| 頁面 | 本機網址／權限 |
| --- | --- |
| 首頁 | <http://127.0.0.1:5000/> |
| 註冊 | <http://127.0.0.1:5000/register> |
| 登入／登出確認 | <http://127.0.0.1:5000/login>、<http://127.0.0.1:5000/logout> |
| 主播 | <http://127.0.0.1:5000/broadcast>，需登入 |
| 觀眾 | <http://127.0.0.1:5000/watch>，訪客可看直播與聊天紀錄，登入才能發言 |
| 獨立聊天室 | <http://127.0.0.1:5000/chat>，需登入 |
| 健康檢查 | <http://127.0.0.1:5000/health> |
| ICE 設定 | <http://127.0.0.1:5000/api/ice> |

`/health` 預期回傳 `{"service":"streamtogether","status":"ok"}`。伺服器若已在執行，直接開啟網址，不要重複啟動。在啟動服務的終端機按 Ctrl+C 停止；本機不使用自動重載，修改程式後要重新啟動。

固定監聽 `127.0.0.1`，請用 `python app.py` 啟動 Flask-SocketIO，勿用 `flask run`。Port 5000 若由其他服務占用，不要隨意停止未知程序；可在 `.env` 改 `PORT=5001`，重啟後使用相應網址。正式環境使用第 8 節的 Gunicorn／Caddy／systemd 架構。

## 4. 帳號規則與聊天事件

- 帳號為 1～30 字，只能使用 Unicode 文字／數字／底線；移除前後空白並做 NFKC 正規化。比較名稱時使用 casefold，同名、英文大小寫或全形等正規化後重複帳號會被拒絕。
- 密碼為 8～128 字，不可全空白；註冊需再次確認。成功註冊會自動登入，不提供預設帳號或密碼。
- `/broadcast` 網頁與 `broadcast:start/stop/media` 事件都檢查登入。訪客仍可連 `/webrtc` 當觀眾，不能透過直接送事件繞過開播限制。
- 訪客唯讀：`/chat` Socket.IO namespace 接受訪客連線，訪客在觀看頁可以看到最近 50 則紀錄與即時訊息、禮物通知，但沒有輸入框，`chat:send` 一律回 `AUTH_REQUIRED`。獨立 `/chat` 網頁仍需登入。登出時只關閉該次登入的聊天室連線，訪客連線不受影響。
- 訊息顯示資料庫帳號名稱、純文字內容及時間。後端忽略客戶端傳來的 `nickname`，使用參數化 SQL；前端以 `textContent` 顯示舊暱稱與內容，避免 HTML 注入。
- 訊息去除前後空白後為 1～200 個 Unicode 字元。Enter 送出、Shift+Enter 換行；emoji 以前後端一致的 code point 計數。
- 發言限流：以**帳號**為單位，任意 5 秒內最多 3 則（滑動視窗，同帳號多分頁或重新連線共用額度）。超過時回 `RATE_LIMITED` 與「發言太快，請稍後再試」，該則不存檔、不廣播、不產生彈幕，輸入框保留草稿。格式錯誤或儲存失敗的訊息不占額度。限流狀態只在記憶體，重新啟動即重設。
- 彈幕：每則存檔成功的聊天訊息，除了出現在聊天室，也會在主播頁與所有觀眾頁（含訪客）的影片上由右往左飄過約 8 秒。只在直播中顯示、只飄新訊息（不飄歷史與禮物通知）；換行壓成空白，超過 40 字以「…」截斷；每頁同時最多 30 則，超過的新彈幕不顯示（聊天室仍有紀錄）。觀眾頁聊天欄標題旁的「彈幕：開／關」只影響自己的瀏覽器，偏好存在 localStorage。主播後台的預覽標題列也有同樣的開關，關閉時立即清除；偏好另存在 `streamtogether.danmaku.studio`，與同一瀏覽器的觀眾頁互不影響。
- 濾鏡（主播後台「直播效果」）：原始、黑白、復古、暖色、冷色、高對比六種，只在直播中可以切換。
  - **處理方式**：選了濾鏡後，主播瀏覽器依鏡頭影格率把畫面畫到 canvas（`ctx.filter`；暖色、冷色另以 soft-light 疊色），再以 `canvas.captureStream()` 輸出，並用 `RTCRtpSender.replaceTrack()` 換掉每位觀眾的影像軌。不重新交換 SDP，觀眾不會斷線或重新連線。
  - **切換**：濾鏡之間只改繪製參數，沿用同一條軌道；回到原始時換回鏡頭軌並停止 canvas。新觀眾加入時直接收到目前的畫面。主播預覽在開濾鏡時改顯示 canvas，看到的就是觀眾收到的畫面。
  - **解析度與延遲**：canvas 尺寸跟著鏡頭，觀眾收到的解析度與沒開濾鏡時相同；主播「連線數據」另外顯示「濾鏡 黑白（輸出 1280×720）」。繪製計時器在 Web Worker 中執行，分頁切到背景時不會像 requestAnimationFrame 一樣停止。最多增加一個影格的延遲（30 fps 約 33 ms）。
  - **iPhone／iPad 相容模式**：iOS 上的所有瀏覽器（含 Google Chrome）底層都是 WebKit，canvas 的 `ctx.filter` 預設關閉（只是實驗功能），舊版因此一律顯示「不支援濾鏡」。現在沒有 `ctx.filter` 時改用混合模式（`globalCompositeOperation`）近似：黑白以 `saturation` 疊灰色；復古以 `color` 疊 55% 棕褐色再暗 5%；高對比以 `overlay` 自疊 45%（中間調對比斜率同為 1.45）；暖色／冷色只有原本的 soft-light 色調，少了小幅飽和度提升。色調與電腦版略有不同，主播「連線數據」顯示「濾鏡 黑白（輸出 …，相容模式）」。瀏覽器忽略某個混合模式時只跳過那一步，不會把畫面蓋成灰色。Chrome／Edge／Firefox 照舊使用 `ctx.filter`。
  - **iOS 預覽暫停**：WebKit 會把捲出畫面的靜音 `<video>` 自動暫停，canvas 就會一直畫同一格。繪製時發現來源影片暫停，最多每秒呼叫一次 `play()` 請它繼續；實際效果須以 iPhone 實機確認，開播時預覽盡量留在畫面內。
  - **退回原始**：瀏覽器不支援 `captureStream`、2D canvas 或 `replaceTrack`，或替換失敗時，自動改回原始畫面並在「直播效果」下方說明原因。
  - **與既有功能**：關閉攝影機時 canvas 軌一起停用，觀眾看到黑畫面；靜音不影響畫面。停播後回到原始。
- 背景音樂（主播後台「直播效果」）：
  - **混音**：主播選擇本機音樂檔（只以 object URL 在這台電腦讀取，不上傳），直播中按播放後，以 Web Audio 把麥克風與音樂混成一條聲音軌，同樣以 `replaceTrack` 換給所有觀眾。混音器在直播中第一次按播放或調整麥克風音量時才建立；沒用到背景音樂的直播，送出的仍是原本的麥克風軌。
  - **控制**：音樂循環播放；音樂音量預設 50%、麥克風音量預設 100%，拖動後立即生效。選檔隨時可以，播放、音量與監聽只在直播中啟用。直播中換檔會停止舊音樂，等主播再按播放。
  - **麥克風靜音**：只關閉原始麥克風，混音軌與音樂照常送出，觀眾頁顯示「麥克風：靜音」。
  - **本機監聽**：預設關閉，開啟後只把音樂（不含麥克風）播到主播的喇叭或耳機。用喇叭時麥克風會再收進音樂，請戴耳機。
  - **停播**：停止音樂並關閉混音器；已選的檔案保留，下次開播不會自動播放。不支援 Web Audio 的瀏覽器停用這一區，麥克風照常。
- 螢幕分享（主播後台「直播效果」最上方）：
  - **切換**：直播中按「分享螢幕」，在瀏覽器的選擇視窗（`getDisplayMedia`）選分頁、視窗或整個螢幕；按「切回鏡頭」回到鏡頭。
    - 和濾鏡一樣以 `replaceTrack` 換掉每位觀眾的影像軌，不重新交換 SDP，觀眾不會斷線。
    - 新觀眾加入時直接收到目前的畫面。
    - 選擇視窗不列出主播後台自己的分頁，避免畫面無限重複。
  - **鏡頭小視窗**：預設開啟。
    - 沿用濾鏡的 canvas 管線，把螢幕與右下角的圓形鏡頭合成一條影像軌；外圈為品牌色。
    - 分享中可隨時取消或重新勾選；取消時直接送螢幕軌。
    - 瀏覽器無法合成時，自動改成只分享螢幕並說明原因。
  - **清晰度**：
    - 分享時送出的軌道設 `contentHint = "detail"`。
    - 每個影像 sender 改用 `degradationPreference: "maintain-resolution"`：頻寬不足時先降影格率、保留解析度，讓文字看得清楚。
    - 解析度上限 1920×1080、影格率最多 30；位元率上限沿用 6 Mbps 平分預算。
    - 切回鏡頭後恢復 `maintain-framerate` 的低延遲設定。
    - 主播「連線數據」顯示例如「螢幕分享（輸出 1920×1080，優先清晰度，含鏡頭小視窗）」。
  - **分頁聲音**：「一併分享分頁聲音」預設不勾。
    - 勾選後分享 Chrome／Edge 分頁，並在選擇視窗開啟分頁音訊。分頁聲音會與麥克風、背景音樂混成同一條聲音軌送出，不進本機監聽。
    - 只收分頁聲音，不收整台電腦的聲音。分享視窗或整個螢幕時沒有聲音，頁面會說明。
    - 勾選在分享中鎖定，下次分享才生效。
  - **停止共用**：主播按瀏覽器自己的「停止共用」時，自動切回鏡頭，直播繼續。
  - **與既有功能**：
    - 分享中濾鏡按鈕停用，切回鏡頭後恢復原本選的濾鏡。
    - 分享中按「關閉攝影機」只隱藏小視窗，螢幕照常送出。
    - 麥克風靜音只關麥克風，分頁聲音與背景音樂照常。
    - 停播或斷線時停止螢幕擷取，下次開播從鏡頭開始；兩個勾選保留。
  - **觀眾頁**：主播回報分享狀態後，LIVE 徽章旁顯示「螢幕分享中」。同一場只更新標籤，不重新連線。
  - **不支援時**：沒有 `getDisplayMedia` 的瀏覽器（手機瀏覽器）按鈕停用並說明原因，請改用電腦版 Chrome 或 Edge。
- 觀看人數：已加入觀眾的觀看頁分頁數（含訪客、不含主播連線；同一人開兩個分頁算 2，未開播時代表在等待的人）。主播頁大字顯示，另以小字顯示實際影音連線數；觀眾頁顯示於主播資訊列。有人進出時即時更新。
- 直播標題：主播開播前可填（選填），連續空白壓成一個後最多 40 個 Unicode 字元，不接受控制字元。直播中可按「更新標題」修改（`feature/live-info`，只有目前開播的主播、每次登入 30 秒最多 5 次）；只存在伺服器記憶體，停播、主播斷線或登出時清除，不寫入資料庫。觀眾頁標題即時更新；首頁直播卡片每 15 秒更新一次。詳見 [LIVE-INFO.md](LIVE-INFO.md)。
- 直播資訊列與首頁直播卡片（`feature/live-info`）：觀眾頁影片正下方、首頁卡片都顯示標題、主播帳號名稱、已直播時間與觀看人數；已直播時間以伺服器時鐘計算，每秒更新。不含帳號 id。
- 表情選單與 @提及（`feature/live-info`，只在瀏覽器處理）：輸入框旁的 😊 插入表情；輸入 `@` 從最近發言的帳號裡選名字，被 @ 的訊息以紫色底與「@你」標示。`chat:send` 與伺服器規則不變。
- 置頂訊息（`feature/pinned-thumbnail`）：主播後台的聊天室管理在本場留言旁有「置頂」，置頂的訊息顯示在所有聊天室最上方（含訪客），可以取消。一次一則；停播、主播斷線、登出或那則被刪除時自動清除。只存在伺服器記憶體。詳見 [PINNED-THUMBNAIL.md](PINNED-THUMBNAIL.md)。
- 首頁直播縮圖（`feature/pinned-thumbnail`）：主播後台的「首頁縮圖」選自動（每 30 秒抓送給觀眾的畫面）、固定畫面或上傳圖片。瀏覽器縮小並重新壓成 JPEG；伺服器檢查格式與大小並移除中繼資料，只存在記憶體，停播後清除。首頁直播卡片的預覽框顯示這張縮圖。
- 表情反應：觀眾頁影片下方有 ❤️ 😂 👏 😮 四個按鈕，訪客也能按，只在直播中啟用。伺服器只接受 `heart`／`laugh`／`clap`／`wow` 四個代號並轉發，不寫入資料庫；每個連線在任意 1 秒內最多轉發 3 次（滑動視窗），超過的直接丟掉。主播頁與所有觀眾頁的影片上飄出表情約 2 秒，每頁同時最多顯示 20 個，超過的新表情不顯示。
- 禮物斗內（Demo 模擬金額，不會真的付款，也不能儲值或兌現）：介面上的金額用新台幣顯示，固定 1 點 = NT$1（#98，只改顯示；資料庫與 API 欄位仍是點數）。每個帳號（含既有帳號）都有 NT$1,000。目錄在 `gifts.py`：🌹 玫瑰 NT$10、🍰 蛋糕 NT$50、🚀 火箭 NT$200、👑 皇冠 NT$500。
  - **送禮資格**：只有登入、已加入觀眾的連線在直播中才能送；主播不能送給自己（同帳號開觀眾頁也不行）。
  - **扣款**：瀏覽器只送禮物代號，價格與扣款以伺服器為準。伺服器在同一筆交易內重新驗證登入、條件式扣款並寫入 `gift_transactions`；餘額不足會整筆拒絕，不會扣款。
  - **顯示**：成功後，主播頁與所有觀眾頁（含訪客）的影片上方中央出現禮物特效（`feature/twitch-ui`，見 [TWITCH-UI.md](TWITCH-UI.md)）。
    - 內容是 emoji、送禮者（帳號顏色）與「送了 某禮物」；不畫進影片串流。
    - 一次一則、其餘排隊（最多 10 則），同一人連送同一種禮物併成「×N」。
    - 停留 2.5～4.5 秒，後面有人排隊時 1.5 秒。
    - 觀眾頁聊天欄標題旁、主播頁預覽標題列各有「禮物特效：開／關」，偏好分別存在 localStorage 的 `streamtogether.giftfx`／`streamtogether.giftfx.studio`。
    - 聊天室同時加一行禮物通知（有留言時另起一行顯示）。這行只即時顯示、不存進 `messages`，重新整理後不會出現在歷史紀錄中。
    - 觀眾頁顯示自己的餘額（例如 NT$1,000），旁邊有一行小字「Demo 模擬金額，不會真的付款」。
  - **排行榜**：「本場」指一次開播到停播（同一個 `stream_id`），依送禮總金額列前 5 名，同分時先達到的排前面；停播後清空，重新開播從零開始，餘額保留。
- 每日免費領取（`feature/points-superchat`）：登入的人每天（台灣時間，午夜換日）可以領一次 NT$500。觀眾頁「餘額」旁有「每日領 NT$500」按鈕，訪客看不到；領過就停用並顯示「明天再來」，頁面開著跨過午夜會自動恢復。
  - **防重複**：瀏覽器只送 `points:claim`，不帶金額或日期。伺服器以台灣日期直接寫入 `daily_point_claims`，同一天第二次由資料庫的 `(user_id, claim_date)` 唯一限制擋下，整筆回滾，不會只入帳沒紀錄；兩個分頁同時按也只有一邊成功。領取紀錄永久保留。不需要直播中，也不廣播給其他人。
- 斗內留言＋語音（`feature/points-superchat`）：送禮時可以在「斗內留言」輸入一句話（選填，最多 50 字，規則同聊天訊息：去頭尾空白、不可含空字元；只有空白視為沒有留言），按下禮物時一起送出，存在 `gift_transactions.message`。
  - **主播大卡片**：主播後台右側最上方放大顯示「誰送了什麼＋留言」，一次一張、其餘排隊（最多 20 則）。停留時間依價格：未滿 NT$50 5 秒、NT$50～199 8 秒、NT$200～499 12 秒、NT$500 以上 20 秒，顏色也越醒目。卡片上的金額用新台幣顯示（例如「送了 皇冠・NT$500」）。停播時清空。
  - **語音**：主播頁與所有觀眾頁（含訪客）都用瀏覽器內建語音（zh-TW）念出「某某送了某禮物，新台幣 500 元：留言」（沒有留言時只念送禮與金額），預設開啟，一次念一則，最多排 10 則（太多時丟掉最舊的）；瀏覽器若 30 秒沒回報念完，就跳到下一則，避免卡住。觀眾頁聊天欄標題旁、主播頁預覽標題列各有「語音：開／關」，偏好分別存在 localStorage 的 `streamtogether.tts`／`streamtogether.tts.studio`。瀏覽器規定頁面要先被點過才能發聲，被擋下時影片右上角顯示「🔈 點一下啟用語音」，點它或頁面任何地方就會開始念。主播請戴耳機，避免麥克風把語音再送給觀眾。
  - 所有名稱與留言都以 textContent 顯示，不交給 HTML parser。
- 名字顏色與主播徽章（`feature/twitch-ui`）：
  - 聊天訊息與禮物行的名字，用伺服器依帳號 id 算出的固定顏色（`chat.NAME_COLORS`，不存資料庫）；沒有帳號的舊匿名訊息顯示灰色。
  - 目前開播中的主播帳號，名字前面加紅色「主播」標籤，停播、斷線或登出時移除。
  - 廣播不含帳號 id，改附 HMAC 帳號代號 `author`，由瀏覽器和 `chat:host` 的主播代號比對。詳見 [TWITCH-UI.md](TWITCH-UI.md)。
- 劇場模式（`feature/twitch-ui`，只在觀眾頁）：聊天欄的「劇場模式：關／開」或 Esc 切換。
  - 桌面：隱藏導覽列、影片撐滿左側全高、聊天室貼右側。
  - 62rem 以下：影片在上並固定在頂端、聊天室在下填滿剩下的高度。
  - 只改版面、不重新連線；偏好存在 localStorage 的 `streamtogether.theater`（預設關閉）。
  - 彈幕、表情與禮物特效圖層跟著影片放大，播放器原生全螢幕看不到的效果，在劇場模式看得到。

| namespace | 事件 | 資料／行為 |
| --- | --- | --- |
| `/chat` | `chat:history` | 連線時（含訪客）取得 `{messages, host, pinned}`，最近 50 則由舊到新；`host` 是目前主播的帳號代號，沒有直播時為 `null`；`pinned` 是目前置頂的訊息（格式同 `chat:message`），沒有時為 `null` |
| `/chat` | `chat:pinned` | `{message}`：置頂、換置頂、取消置頂，或停播／刪除時自動清除（`null`）時廣播 |
| `/chat` | `chat:send` | 登入帳號只送 `{content}`，資料庫 commit 後才廣播；訪客回 `AUTH_REQUIRED`，超過每帳號 3 則／5 秒回 `RATE_LIMITED` |
| `/chat` | `chat:message` | `{id,nickname,content,created_at,author,color}`，時間為 UTC，頁面顯示裝置時間；`author`／`color` 是帳號代號與名字顏色，舊匿名訊息為 `null`，不含帳號 id |
| `/chat` | `chat:host` | `{host}`：開播、停播、換主播時廣播目前主播的帳號代號（或 `null`），主播帳號沒變不重送；瀏覽器據此重畫「主播」徽章 |
| `/chat` | `chat:auth_required` | 登出後顯示重新登入提示並關閉該聊天室連線 |
| `/webrtc` | `broadcast:start/stop/media` | 登入主播管理直播；登出會停止該次登入的直播。`broadcast:start` 可帶選填的 `title`（≤ 40 字）；`broadcast:media` 可帶選填的布林 `screen_sharing`（沒給視為 `false`，非布林值拒絕），開播與停播時重設為 `false` |
| `/webrtc` | `stream:state` | `{live, broadcaster_id, stream_id, title, host_name, started_at, camera_enabled, mic_enabled, screen_sharing}`；`broadcaster_id` 是主播的連線 SID（不是帳號 id），`host_name` 是主播帳號名稱，`started_at` 是開播時間（Unix 毫秒）；未開播時 `title`、`host_name` 為空字串、`started_at` 為 `null`、`screen_sharing` 為 `false` |
| `/webrtc` | `viewer:join/retry` | 訪客也可加入；每位觀眾獨立配對。`viewer:join` 的 ACK 另附 `server_time`（伺服器 Unix 毫秒），觀眾頁用來校正已直播時間 |
| `/webrtc` | `broadcast:title` | 只有目前開播的主播送 `{stream_id, title}`，規則同開播標題；成功 ACK `{ok, title, changed}`，改變時廣播 `stream:state`（`stream_id` 不變）。失敗帶 `code`（`INVALID_INPUT`、`HOST_REQUIRED`、`RATE_LIMITED`、`STORAGE_ERROR`）；每次登入 30 秒最多 5 次。詳見 [LIVE-INFO.md](LIVE-INFO.md) |
| HTTP | `GET /api/live` | 首頁直播卡片用：沒開播 `{"live": false}`；直播中 `{live, title, host_name, viewers, elapsed_ms, thumbnail}`（`thumbnail` 是縮圖版本或 `null`），`Cache-Control: no-store`，只讀伺服器記憶體 |
| `/webrtc` | `moderation:pin`／`moderation:unpin` | 目前開播的主播送 `{message_id}`，只限本場、未被移除的留言；成功 ACK `{ok, message?, changed}`。與刪留言分開計算，每位主播 10 秒 5 次。詳見 [PINNED-THUMBNAIL.md](PINNED-THUMBNAIL.md) |
| `/webrtc` | `broadcast:thumbnail` | 只有目前開播的主播送 `{stream_id, image}`（JPEG 二進位，最多 256 KB、1280×720）；伺服器移除中繼資料後存在記憶體，ACK `{ok, version, width, height, bytes}`，失敗帶 `code`；每次登入 60 秒 10 次，不廣播 |
| HTTP | `GET /api/live/thumbnail?v=版本` | 版本是這一場目前的縮圖時回 `image/jpeg`，否則 404；`Cache-Control: no-store`、`nosniff` |
| `/webrtc` | `viewers:count` | `{count}`：連線時單獨送一次，加入／離開觀眾使人數改變時廣播給所有連線 |
| `/webrtc` | `danmaku:show` | 聊天訊息存檔後廣播 `{id, nickname, content}` 給所有連線；頁面在直播中才顯示 |
| `/webrtc` | `webrtc:offer/answer/ice` | 驗證 SID、stream_id、connection_id 與方向，僅轉送對應的另一端 |
| `/webrtc` | `reaction:send` | 已加入的觀眾（含訪客）送 `{reaction}`；只在直播中、代號合法且未超過每連線 3 次／秒時轉發 |
| `/webrtc` | `reaction:show` | 廣播 `{reaction}` 給 namespace 內所有連線（含送出者），不存資料庫 |
| `/webrtc` | `gift:sync` | 任何連線都可呼叫，ACK 回 `{catalog, balance, daily, leaderboard}`；`daily` 為 `{date, amount, claimed, reset_in}`（`reset_in` 是距台灣午夜的秒數）。訪客或登入失效時 `balance`、`daily` 為 `null` |
| `/webrtc` | `points:claim` | 登入連線領今日點數，不需直播中、不帶任何參數；成功 ACK `{balance, amount, daily}`，失敗帶 `code`（`AUTH_REQUIRED`、`ALREADY_CLAIMED`（附目前 `balance` 與 `daily`）、`STORAGE_ERROR`）；不廣播 |
| `/webrtc` | `gift:send` | 客戶端只送 `{gift, message?}`；成功 ACK `{balance, gift}`，失敗帶 `code`（`AUTH_REQUIRED`、`INSUFFICIENT_POINTS`、`SELF_GIFT`、`NOT_LIVE`、`NOT_VIEWER`、`INVALID_GIFT`、`INVALID_MESSAGE`），點數不足時附目前 `balance` |
| `/webrtc` | `gift:show` | 交易 commit 後廣播 `{id, stream_id, sender, color, gift, message, created_at}` 給所有連線；`color` 是送禮者的名字顏色，`message` 沒有留言時為 `null` |
| `/webrtc` | `gift:leaderboard` | 本場前 5 名 `{stream_id, version, entries}`；前端只套用本場且 `version` 不比目前舊的資料 |
| `/chat` | `chat:gift` | 廣播禮物通知 `{id, nickname, gift_code, gift_name, emoji, price, message, created_at, author, color}`，只即時顯示 |
| `/webrtc` | `latency:clock` | 任何連線（含訪客）校正時鐘，ACK `{server_time}`（伺服器毫秒）；每連線 10 秒 16 次，不碰資料庫 |
| `/webrtc` | `latency:start/mark/stop` | 只有目前開播的主播（同一連線、同一次登入、同一場）；同時一場、每位主播 60 秒最多啟動 3 次；`mark` 每場最多 10 個且編號遞增。詳見 [LATENCY-TEST.md](LATENCY-TEST.md) |
| `/webrtc` | `latency:test`／`latency:mark` | 廣播測試開始／結束，以及每個編號的送出時間（伺服器時間）；`stream:state` 欄位不變 |
| `/webrtc` | `measure:state`／`measure:reconnect` | 延遲量測模式（#124）：只有目前開播的主播；`measure:state` 每次登入 30 秒 5 次，狀態放進 `stream:state` 的 `measure_mode`；`measure:reconnect` 60 秒 3 次，通知本房觀眾重新連線。詳見 [LOW-LATENCY.md](LOW-LATENCY.md) |
| `/webrtc` | `quality:set` | 已加入的觀眾（含訪客）送 `{quality}`（`auto`／`high`／`medium`／`low`），身分以伺服器端 SID 為準；每連線 10 秒 5 次。直播中且選擇改變時以 `viewer:quality` 只轉給主播；`viewer:joined` 另附 `quality`。詳見 [VIEWER-QUALITY.md](VIEWER-QUALITY.md) |
| `/webrtc` | `quality:report`／`quality:status` | 只有目前開播的主播可回報套用結果，配對須相符、以觀眾計每 10 秒 10 次；伺服器只通知那位觀眾，`applied: false` 時把該觀眾改回自動 |

同一 Chrome 一般視窗的分頁共用 Cookie，登入／登出會影響同一瀏覽器工作階段。測試不同帳號或訪客，請使用一般視窗加無痕視窗，或兩個不同 Chrome 設定檔。登出另一個獨立登入工作階段不會停止本次登入的直播。

## 5. Windows 帳號與雙分頁人工驗收

以下是完整的**人工回歸清單**，不是整份已通過紀錄；已知結果見文件開頭的狀態表。每次改版仍應記錄操作、預期與實際結果，不能由基本影音／聊天成功推定其他情境通過。

1. 在一般 Chrome 開 `/register`，填入新帳號與兩次相同密碼。成功後導回網站並顯示登入帳號。登出，再以 `/login` 登入，應恢復登入狀態。錯誤密碼、重複帳號、空白及過短密碼應顯示錯誤；註冊失敗不應自動登入。
2. 以無痕視窗開 `/broadcast`，應導向登入；開 `/watch` 可看直播區，聊天區顯示最近 50 則與即時訊息，但沒有輸入框，只有「登入發言」與「建立帳號」按鈕。
3. 一般視窗開分頁 A `/chat`，分頁 B `/watch`。兩頁應看到原本保留的歷史訊息；從任一頁送訊息，另一頁無須重整即時收到，名稱為帳號且不可編輯。
4. 送出 `<b>test</b>`、`<img src=x onerror="alert(1)">`，應顯示原文、不執行程式。空白及 201 字應拒絕，200 字可送出。測試文字也會存入聊天紀錄，本程式不自動清除。
5. 重整分頁，應保留訊息。超過 50 則時，新分頁顯示最新 50 則，由舊到新；舊資料仍在 SQLite。可重啟服務後重查，資料不應消失。
6. 一般視窗開 `/broadcast` 開播，由你授權 Camera／Mic；無痕 `/watch` 應可看見並聽見影音。若 Chrome 阻擋聲音，按「播放影像與聲音」並確認音量；使用耳機避免回授。
7. 保持聊天室與直播開著，在同一一般視窗的另一分頁按「登出」。原聊天室應停止連線、觀眾應回到等待狀態，主播應停止並釋放 tracks。舊頁不能再次送訊息或開播，登入後請重整再用。無痕訪客仍可觀看並閱讀聊天，但不能發言。
8. 重新登入開播，另行驗收靜音／取消靜音、關閉／開啟鏡頭、停止／重開播、主播分頁關閉、觀眾離開與重新連線。這些尚未完成的實體測試請逐一紀錄，不能以自動測試結果代替。
9. 開播後主播頁應顯示實際擷取設定（目標 1280×720・30 fps・回音消除／降噪開）及每位觀眾影像上限；鏡頭不支援 720p 時應改用瀏覽器預設照常開播。觀眾頁影片下方「連線數據」每秒更新估計延遲、解析度、影格率、接收位元率（含聲音）與連線類型，可收合。再開第二、第三個觀眾頁，上限依 6 Mbps 預算平分（3 位為 2 Mbps），關閉一個後回升；停播後數字回到「—」。
10. 表情反應：無痕視窗開兩個 `/watch` 分頁當訪客 A、B。未開播時四個表情按鈕為灰色、按了沒反應；開播後啟用，A 按任一表情，主播預覽與 A、B 的影片上都會飄出相同表情，約 2 秒後消失，播放器控制列仍可點。A 在 1 秒內連按約 10 次，各頁每秒最多出現 3 個；A、B 同時連按時各自最多 3 個／秒。A、B 持續連按約 10 秒，在 DevTools Console 執行 `document.querySelectorAll('#reaction-layer .reaction').length`，數值始終不超過 20，畫面與影音保持順暢。停播後按鈕回到停用、殘留表情立即消失。表情不出現在聊天室，重整後也沒有紀錄。DevTools 手機寬度（約 375px）四個按鈕維持一列。已知限制：限流以連線為單位（同一人開多個分頁額度會倍增）；播放器原生全螢幕只放大 `<video>`，看不到表情圖層。
11. 禮物斗內（`feature/gifts`）。驗收前先建立本機 SQLite 備份（第 2 節的命令），再依序執行：
    1. 執行 `.\.venv\Scripts\python.exe -m deploy.migrate_gifts --sqlite instance/streamtogether.sqlite3`，應顯示 `migration_needed`。加上 `--apply` 再執行一次，`after.status` 應為 `ready`，且帳號數、訊息數不變。然後啟動網站。
    2. 一般視窗以帳號 A 開 `/broadcast` 開播；無痕視窗以帳號 B 開 `/watch`；另一個 Chrome 設定檔以訪客身分開 `/watch`。
       - B 看到「剩餘點數 1,000 點」和 4 個禮物按鈕（含價格）。
       - 訪客的按鈕停用，並有登入連結。
       - 未開播時所有按鈕停用。
    3. B 送 🚀 火箭：
       - B 剩 800 點。
       - 主播頁、B 與訪客頁的影片上方中央都出現 🚀、B 的名字與「送了 火箭」的禮物特效，約 3.5 秒後消失（`feature/twitch-ui` 起；之前是左上角的小橫幅）。
       - B 的聊天室與 A 另開的 `/chat` 分頁各多一行禮物通知。
       - 兩邊的排行榜都顯示 B 200 點。
    4. B 再送 👑 皇冠，剩 300 點；價格高於餘額的皇冠按鈕應變灰。
    5. 驗證點數以伺服器為準：在 B 的無痕視窗另開一個 `/watch` 分頁（同一帳號）。在舊分頁把點數花到不足後，回到新分頁（顯示的點數已過期）按一個已不夠點數的禮物。應顯示「點數不足」並更新為正確餘額，排行榜不變。
    6. 驗證價格竄改無效：在 B 的 DevTools Console 執行下列程式。回應的 `balance` 應只少 10（伺服器價格，不是 0）；把 `gift` 改成 `"diamond"` 應回傳 `INVALID_GIFT`。
       ```js
       const s = io("/webrtc");
       s.on("connect", () => s.emit("viewer:join", {}, () => s.emit("gift:send", { gift: "rose", price: 0 }, console.log)));
       ```
    7. A 自己開 `/watch` 送禮，應顯示「主播不能送禮給自己」，A 的點數不變。
    8. B 在另一分頁登出後，回原分頁送禮，應要求重新登入，點數不變。
    9. 停播：排行榜清空、按鈕停用。重新開播後排行榜是空的。
       - 直播中重新整理觀眾頁，排行榜與點數仍正確；聊天室的禮物行會消失（設計如此）。
       - 重啟網站後點數仍保留。
    10. 以 DevTools 手機寬度（約 375px）檢查：禮物按鈕兩兩一列，橫幅不超出影片。

    已知限制：送禮沒有另外限流（每次都要扣點）；同時大量送禮時，禮物特效一次一則、最多再排隊 10 則（同一人連送同一種禮物併成 ×N），其餘只出現在聊天室與排行榜。點數不轉給主播。
12. 訪客唯讀聊天室、彈幕、觀看人數、直播標題、聊天限流（`feature/danmaku`）。一般視窗帳號 A 開 `/broadcast`；無痕視窗帳號 B 開 `/watch`；另一個 Chrome 設定檔以訪客開 `/watch`。
    1. **訪客唯讀**：在桌面寬度下，訪客的聊天欄從頂部撐到視窗底部，下方不留空白。訪客看得到最近 50 則紀錄，B 送出的訊息也會即時出現。訪客沒有輸入框，只有登入／建立帳號按鈕。
    2. **觀看人數**：A 的「目前觀看人數」與 B、訪客頁的「👁 N 人觀看」都是 2（未開播時也顯示）。訪客再開一個 `/watch` 分頁變成 3，關掉後回到 2，不需重新整理。A 的「影音連線」小字在開播後才增加。
    3. **直播標題**：A 在標題欄貼上 41 個字，字數顯示紅色，「開始直播」停用。改成「期末 Demo 彩排」後開播。B 與訪客頁的標題即時改成「期末 Demo 彩排」；首頁直播卡最慢約 15 秒顯示這個標題。輸入 `<b>粗體</b>` 當標題時應顯示原文。（`feature/live-info` 起直播中可以修改標題，步驟見 [LIVE-INFO.md](LIVE-INFO.md)。）
    4. **彈幕**：B 送一則訊息，主播預覽、B 與訪客頁的影片上都會由右往左飄過（約 8 秒），同時出現在聊天室。播放器控制列仍可點。含換行的訊息顯示成一行，超過 40 字的以「…」結尾。
    5. **開關**：訪客按「彈幕：關」，畫面上的彈幕立即消失，之後的訊息只出現在聊天室。重新整理後仍維持關閉；再按一次恢復顯示。B 的彈幕不受影響。
    6. **限流**：B 在 5 秒內連送 4 則，第 4 則顯示「發言太快，請稍後再試」，輸入框保留文字，聊天室與彈幕都沒有這一則；等幾秒後再按送出即成功。B 在另一個分頁送也算同一份額度；A 另開 `/watch` 發言不受 B 影響。
    7. **上限**：準備兩、三個帳號輪流連續發言約 20 秒，在訪客頁的 DevTools Console 執行 `document.querySelectorAll('#danmaku-layer .danmaku').length`，數值始終不超過 30，畫面保持順暢。
    8. **停播**：A 停播後，殘留的彈幕立即消失，觀眾頁標題回到「StreamTogether 直播間」，重新整理首頁不再顯示標題。A 的輸入框恢復可編輯並保留原文字（只在本頁）。之後的訊息只出現在聊天室，不再飄過影片。重新開播時若清空標題，觀眾頁顯示預設名稱。
    9. 以 DevTools 手機寬度（約 375px）檢查：聊天在影片正下方，彈幕開關與標題不擠壓、彈幕不超出影片，主播頁標題欄與按鈕正常換行。
    10. 開啟作業系統的「減少動態效果」後，彈幕改為在影片右側淡入淡出、不移動。

    已知限制：觀看人數以觀看頁分頁計算，同一人多開分頁會重複計算。彈幕不存資料庫，重新整理後不會重播，觀眾在訊息送出後才進來就看不到。播放器原生全螢幕只放大 `<video>`，看不到彈幕。限流狀態在記憶體，正式環境固定 1 個 worker；改成多 worker 時需要共用儲存。
13. 主播濾鏡、背景音樂、預覽彈幕開關（`feature/studio-effects`）。一般視窗帳號 A 開 `/broadcast`；無痕視窗帳號 B 開 `/watch`。準備一個 mp3 檔，**全程戴耳機**。
    1. **濾鏡切換**：
       - 開播前「直播效果」的濾鏡按鈕是灰色；開播後「原始」為選取狀態。
       - 依序點六種濾鏡：A 的預覽與 B 的畫面約 1 秒內一起變化。B 不會黑屏、不會出現「正在重新建立影音連線」。
       - B 的「連線數據」解析度、連線類型和開濾鏡前一樣；A 的「影音連線」數字不變。A 的連線數據多一段「濾鏡 ○○（輸出 1280×720）」。
       - 在 A 的瀏覽器開 `chrome://webrtc-internals`：仍是同一個 PeerConnection，outbound-rtp 的 frameWidth 為 1280（或與鏡頭相同）。
    2. **延遲**：把手機碼表放進鏡頭，B 分別在「原始」與「黑白」時同框拍照比較，延遲沒有明顯差異（預期最多多一個影格）。
    3. **背景分頁**：開「黑白」後，A 切到另一個分頁（或把主播視窗縮到最小）約 30 秒，B 的畫面持續流暢、不定格。
    4. **與既有功能**：
       - 濾鏡中按「關閉攝影機」，B 看到黑畫面；開回來後仍是濾鏡畫面。
       - 再開一個觀眾頁 C，一進來就是濾鏡畫面。
       - 停播後按鈕回到「原始」；重新開播時是原始畫面。
    5. **不支援時退回**：開播前在 A 的 DevTools Console 執行 `HTMLCanvasElement.prototype.captureStream = undefined`，開播後點「黑白」。應顯示「這個瀏覽器不支援濾鏡，已改用原始畫面。」，維持原始畫面，B 不受影響。測完重新整理頁面恢復。
    6. **背景音樂**：
       - 開播前選擇 mp3：顯示檔名，「播放音樂」仍是灰色。
       - 開播後按播放：B 同時聽到人聲與音樂。
       - 拖「音樂音量」和「麥克風音量」，B 聽到的音量跟著改變。
       - 按「麥克風靜音」：B 仍聽到音樂，觀眾頁顯示「麥克風：靜音」；取消靜音後人聲恢復。
       - 勾選「本機監聽」，A 的耳機聽到音樂；取消後聽不到。按暫停，B 聽不到音樂。
       - 直播中換一首：舊的停止，按播放後是新的。
       - 停播後音樂停止；重新開播不會自動播放，檔名仍在。
    7. **主播彈幕開關**：B 發言，A 的預覽有彈幕。A 按「彈幕：關」，殘留彈幕立即消失，之後的訊息不再飄過預覽；重新整理後仍是關閉。B 頁面的彈幕與開關不受影響；A 在同一瀏覽器另開 `/watch`，觀眾頁的開關也不受影響。
    8. 以 DevTools 手機寬度（約 375px）檢查：濾鏡按鈕每列 3 個，音樂控制與滑桿正常換行。
    9. **iPhone 相容模式**（需 HTTPS 部署；iPhone 連不到本機 127.0.0.1）：iPhone（Safari 或 Google Chrome）以帳號 A 開 `/broadcast` 開播，電腦以帳號 B 開 `/watch`。
       - 依序點六種濾鏡：不再出現「這個瀏覽器不支援濾鏡」，A 的預覽與 B 的畫面一起變化；B 不黑屏、不重新連線。
       - A 的「連線數據」顯示「濾鏡 ○○（輸出 …，相容模式）」。黑白沒有殘留色彩；復古偏棕；高對比明暗更分明；暖色／冷色有色調。
       - 開「黑白」後把 A 的頁面往下捲到預覽完全離開畫面約 10 秒，B 的畫面持續更新、不定格；捲回後預覽正常。
       - 切回「原始」、停播再開播，畫面恢復正常。

    已知限制：濾鏡最多增加一個影格的延遲，畫在主執行緒上，舊電腦開濾鏡時 CPU 用量會增加。iPhone 的相容模式只是近似，色調與電腦版不同；預覽捲出畫面時的自動恢復播放是否有效，依 iOS 版本而定，須實機確認。分頁在背景時能否持續送出畫面依瀏覽器而定，須依第 3 小步實測。WebRTC 的聲音編碼以人聲為主，音樂音質有限。播放器原生全螢幕只放大 `<video>`，看不到彈幕與效果圖層（觀眾端畫面本身已套用濾鏡，不受影響）。
14. 主播螢幕分享（`feature/screen-share`）。一般視窗帳號 A 開 `/broadcast`；無痕視窗帳號 B 開 `/watch`。另開一個有小字的分頁（例如文件或投影片）和一個有聲音的分頁（例如影片）。**全程戴耳機**。
    1. **開播前後**：開播前「分享螢幕」是灰色，「右下角顯示鏡頭小視窗」已勾選，「一併分享分頁聲音」沒有勾。開播後可以按「分享螢幕」。
    2. **分享（含小視窗）**：按「分享螢幕」，選有小字的分頁。
       - A 的預覽：該分頁畫面，右下角有圓形鏡頭。
       - B：約 1 秒內看到同樣畫面；不黑屏，不出現「正在重新建立影音連線」；LIVE 旁出現「螢幕分享中」。
       - A 的「影音連線」數字不變；A 的連線數據多一段「螢幕分享（輸出 …，優先清晰度，含鏡頭小視窗）」。
       - B 的連線數據解析度不超過 1920×1080，小字看得清楚。
       - A 開 `chrome://webrtc-internals`：仍是同一個 PeerConnection。
    3. **開關小視窗**：分享中取消勾選，小視窗消失；再勾回，小視窗出現。B 都不斷線。
    4. **切回鏡頭**：按「切回鏡頭」，B 回到鏡頭畫面，「螢幕分享中」消失。
    5. **濾鏡**：先選「黑白」再分享。濾鏡按鈕變灰，下方提示「切回鏡頭後恢復「黑白」」，螢幕畫面不是黑白。切回鏡頭後恢復黑白。
    6. **分頁聲音**：勾選「一併分享分頁聲音」，分享有聲音的分頁，並在 Chrome 選擇視窗確認已開分頁音訊。
       - B 同時聽到分頁聲音與人聲；再播放背景音樂，三者同時聽到。
       - 按「麥克風靜音」：只少了人聲，觀眾頁顯示「麥克風：靜音」。
       - 切回鏡頭：分頁聲音消失，人聲（取消靜音後）與音樂照常。
       - 勾選後改分享整個螢幕：分享區說明「這次分享沒有聲音」。
    7. **瀏覽器停止共用**：分享中按 Chrome 下方的「停止共用」。A 自動切回鏡頭並說明「你已在瀏覽器停止共用…」；LIVE 徽章仍在，B 不斷線，標籤消失。
    8. **背景分頁**：開著小視窗分享另一個分頁，切到那個分頁操作約 30 秒。B 的畫面持續更新，小視窗裡的鏡頭也在動。
    9. **與既有功能**：
       - 分享中按「關閉攝影機」：小視窗消失，螢幕照常；觀眾頁顯示「攝影機：關閉」。開回後小視窗恢復。
       - 分享中再開一個觀眾頁 C：一進來就是螢幕畫面，並有「螢幕分享中」。
       - B 送表情、禮物、發言：A 的預覽上仍顯示在最上層。
       - 分享中停播：Chrome 的共用提示列消失。重新開播是鏡頭畫面，兩個勾選維持上次的設定。
    10. **取消**：在選擇視窗按「取消」，畫面維持鏡頭，分享區說明「已取消分享螢幕」。
    11. **不支援時**：開播前在 A 的 DevTools Console 執行 `navigator.mediaDevices.getDisplayMedia = undefined`，再開播。「分享螢幕」應為灰色，並說明「這個瀏覽器不支援螢幕分享（手機瀏覽器…）」。測完重新整理頁面恢復。實體手機須在 HTTPS 部署上確認。
    12. 以 DevTools 手機寬度（約 375px）檢查：螢幕分享按鈕與兩個勾選框正常換行；觀眾頁標籤不擠壓標題。

    已知限制：
    - 小視窗合成畫在主執行緒的 canvas 上，最多增加一個影格的延遲；1080p 合成時 CPU 用量比濾鏡高。
    - 文字清晰度仍受每位觀眾的位元率上限影響（觀眾越多越低）。
    - 分頁聲音只在 Chrome／Edge 分享分頁時可用；Firefox、Safari 與分享視窗／整個螢幕時沒有聲音。
    - 用喇叭時麥克風會再收進分頁聲音，請戴耳機。
    - 分享整個螢幕時若畫面中有主播後台，會出現畫面重複。
    - 播放器原生全螢幕只放大 `<video>`，看不到「螢幕分享中」標籤與效果圖層。
15. 每日免費領點、斗內留言＋語音（`feature/points-superchat`）。一般視窗帳號 A 開 `/broadcast`；無痕視窗帳號 B 開 `/watch`；另一個 Chrome 設定檔以訪客開 `/watch`。**主播全程戴耳機**，觀眾頁開喇叭或耳機確認語音。
    1. **準備**：新版網站啟動時會自動新增結構，所以先停止網站，再備份並遷移本機 SQLite：
       ```powershell
       .\.venv\Scripts\python.exe -m deploy.backup_sqlite --source instance/streamtogether.sqlite3 --destination instance/backups/before-points-superchat.sqlite3
       .\.venv\Scripts\python.exe -m deploy.migrate_points_superchat --sqlite instance/streamtogether.sqlite3
       .\.venv\Scripts\python.exe -m deploy.migrate_points_superchat --sqlite instance/streamtogether.sqlite3 --apply
       ```
       第一次檢查應為 `migration_needed`；`--apply` 後 `after.status` 為 `ready`，`users`、`messages`、`gift_transactions` 筆數與檢查時相同，`gift_messages` 為 0。然後啟動網站。
    2. **領點**：B 的「剩餘點數」旁有「領取今日點數」。按下後：
       - 點數加 500，按鈕變灰並顯示「明天再來」。
       - 重新整理後仍是「明天再來」，點數不變；重啟網站後也一樣。
       - 不用開播也能領。訪客頁看不到這個按鈕。
    3. **同時領取**：換帳號 C，在兩個分頁都開 `/watch`，盡量同時按「領取今日點數」。只有一邊加點，另一邊顯示「今天已經領過點數，明天再來。」並更新成正確餘額；資料庫只有一筆紀錄（可用 `migrate_points_superchat` 檢查 `counts.daily_point_claims`）。
    4. **繞過前端**：在 B 的 DevTools Console 執行下列程式，應回 `ALREADY_CLAIMED`，點數不變：
       ```js
       const s = io("/webrtc");
       s.on("connect", () => s.emit("points:claim", { amount: 99999 }, console.log));
       ```
    5. **留言送禮**：A 開播。B 在「斗內留言」輸入「加油！」後送 🚀 火箭：
       - A 右側「斗內留言」出現大卡片：🚀、B、「送了 火箭・200 點」、「加油！」，約 12 秒後消失。
       - A、B 與訪客頁都聽到「B送了火箭：加油！」（zh-TW 語音）。
       - B 與訪客頁的聊天室禮物行下方多一行「加油！」。
       - B 的留言欄送出後清空。
    6. **排隊與時間**：B 連送 🌹（留言「一」）、👑（不留言）、🍰（留言「三」）。A 的卡片依序顯示，下方「還有 N 則排隊」遞減；玫瑰約 5 秒、皇冠約 20 秒（金色）、蛋糕約 8 秒。語音依序念完，皇冠只念「B送了皇冠」。
    7. **限制與 XSS**：
       - 留言輸入 51 個字：字數變紅，禮物按鈕全部停用，提示「最多 50 字」；刪到 50 字恢復。
       - 送出 `<img src=x onerror=alert(1)>` 當留言：卡片、聊天室都顯示原文，不跳出 alert，語音照念原文。
       - 只輸入空白就送：視為沒有留言。
    8. **語音被擋**：訪客開一個新的 `/watch` 分頁後**完全不要點頁面**，等 B 送禮：影片右上角出現「🔈 點一下啟用語音」。點它後開始念剛才那則；之後的禮物直接念。
    9. **語音開關**：
       - 訪客按「語音：關」，正在念的語音停止，之後不念；重新整理後仍是關閉。卡片、聊天室與排行榜不受影響。
       - A 按主播頁的「語音：關」，不影響同一瀏覽器另開的觀眾頁開關。
    10. **停播**：A 停播時卡片與排隊立即清空，未念完的語音停止；重新開播後卡片從空白開始。
    11. **跨日**（選做）：把電腦時間調到台灣時間 23:59 後開 `/watch` 並領取，等過了午夜，按鈕自動恢復「領取今日點數」。測完改回正確時間。
    12. 以 DevTools 手機寬度（約 375px）檢查：「領取今日點數」與點數同列或換行不超出、留言欄與字數不擠壓、聊天欄兩個開關正常換行、語音提示不超出影片。

    已知限制：
    - 語音使用作業系統內建的中文語音，音色與速度依電腦而定；沒有中文語音的電腦會用預設語音念。
    - 語音只在各自的瀏覽器播放，不混進直播聲音；主播用喇叭時麥克風會收進去再送給觀眾。
    - 每日領點沒有額外限流，重複請求都會被唯一限制擋下並回滾。
    - 點數不轉給主播；回復結構時已領的點數保留。
16. 聊天室徽章與名字顏色、禮物特效、劇場模式（`feature/twitch-ui`）：依 [TWITCH-UI.md](TWITCH-UI.md)「Windows 人工驗收」的 8 個步驟執行，涵蓋：
    - 名字顏色與灰色舊訊息。
    - 開播／停播時的「主播」徽章。
    - 禮物特效的排隊、×N 與開關。
    - 劇場模式的桌面與手機寬度版面、Esc 離開。
    - 減少動態效果。
17. 表情選單、@提及、直播資訊列、首頁直播卡片（`feature/live-info`）：依 [LIVE-INFO.md](LIVE-INFO.md)「Windows 人工驗收」的 9 個步驟執行，涵蓋：
    - 首頁卡片的未開播、開播、改標題、停播與自動更新。
    - 觀眾頁資訊列的主播名稱、已直播時間、觀看人數。
    - 直播中改標題、HTML 標題只顯示原文、限流與只有主播能改。
    - 表情插在游標位置、鍵盤操作；@ 選名字不誤送；被 @ 的標示。
    - 手機寬度與劇場模式版面。
18. 置頂訊息、首頁直播縮圖（`feature/pinned-thumbnail`）：依 [PINNED-THUMBNAIL.md](PINNED-THUMBNAIL.md)「Windows 人工驗收」的 8 個步驟執行，涵蓋：
    - 置頂、換置頂、取消置頂；訪客與新進來的人看得到；刪除與停播時清除；只有主播能置頂。
    - 自動縮圖含濾鏡、螢幕分享與關閉攝影機；固定畫面；上傳照片後另存的縮圖沒有 GPS。
    - 停播後首頁回到圓點、舊縮圖網址 404；手機寬度。

本機預覽固定靜音；一位主播對每位觀眾各建立一個 RTCPeerConnection。主播斷線後須重新按開始，不自動取得裝置。另開第二個觀眾頁確認配對獨立，關閉一個觀眾不應中斷另一個。拒絕裝置權限、等待權限時取消、裝置拔除、自動播放限制也需要人工驗收。

本機使用 `127.0.0.1` 或 `localhost`，不要直接將本機 HTTP 改成區域網路 IP 進行跨裝置驗收；跨裝置測試須使用可用的 HTTPS 部署。Azure HTTPS 已完成基本驗收，但 VM 目前已停止；TURN 尚未部署，STUN 無法保證所有網路可直連。觀眾頁「連線數據」的估計延遲＝RTT/2＋觀眾端 jitter buffer，不含主播端擷取／編碼及觀眾端解碼／顯示，因此低於真實的鏡頭到螢幕延遲。主播按「延遲測試」時，觀眾頁另外顯示實測的「畫面送出到觀眾顯示」（含編碼、網路、緩衝、解碼與顯示，不含鏡頭感光，見 [LATENCY-TEST.md](LATENCY-TEST.md)）。報告引用時須與實體碼表同框量測並列，三者不能互相取代。主播對每位觀眾的影像 sender 以 6 Mbps 總預算平分位元率上限（500 kbps～2.5 Mbps）並偏好維持影格率，用來避免觀眾多時上傳排隊；觀眾自選「高／中／低」畫質時，只把那位觀眾的上限與解析度再往下調（見 [VIEWER-QUALITY.md](VIEWER-QUALITY.md)）；觀眾端在瀏覽器支援時把 `jitterBufferTarget` 設為 0，Chrome 視為最小緩衝提示，實際緩衝仍依網路抖動調整。

## 6. SQLite／MySQL 資料庫測試

日常本機使用 `DATABASE_BACKEND=sqlite`，不需安裝 MySQL。自動測試建立隔離的暫存 SQLite，不碰你的 `instance/streamtogether.sqlite3`，涵蓋：舊四欄資料遷移、重複啟動、失敗回滾、帳號唯一性、密碼雜湊、登入撤銷、參數化 SQL、Unicode 與最近 50 則。

需要另設獨立 MySQL 8 開發資料庫時，才於私有 `.env` 設定 `DATABASE_BACKEND=mysql` 與全部 `MYSQL_*`，然後重啟本機網站；不要把正式資料庫憑證用於測試。使用 PyMySQL、utf8mb4 及 `schema.mysql.sql`；資料庫須由管理者事先建立，程式只建立／補齊資料表，不建立伺服器或雲端資源。設定錯誤會報錯，不會自動改用 SQLite。

**切換連線不等於搬移資料。** SQLite 與 MySQL 是各自的儲存庫；切換前須備份並規劃使用者／聊天資料的匯入與核對，不能讓缺少舊紀錄的新庫取代原資料。Azure 的 SQLite → MySQL 正式遷移已由使用者回報完成，**不得重新執行**；本機 SQLite 原檔與私有備份繼續保留。MySQL DDL 會隱式 commit，結構調整雖只增不刪，仍須事先備份並在獨立測試庫驗證。

Windows 預設測試以模擬 MySQL 連線驗證設定、參數化查詢及遷移分支；本輪沒有提供獨立 MySQL 測試服務，因此該選用整合測試仍跳過。這與 Azure 正式 MySQL 曾通過連線／結構檢查及聊天人工驗收是不同證據。選用整合測試只有在 `STREAMTOGETHER_TEST_MYSQL=1` 時執行，且 `TEST_MYSQL_DATABASE` 必須以 `streamtogether_test_` 開頭。另需用環境變數設定 `TEST_MYSQL_HOST`、`TEST_MYSQL_PORT`、`TEST_MYSQL_USER`、`TEST_MYSQL_PASSWORD`；不要把密碼直接寫進報告或 shell 歷史。此測試會在獨立測試庫新增並保留測試紀錄，不刪表。

## 7. 自動測試與紀錄

```powershell
.\.venv\Scripts\python.exe -m unittest discover -s tests -v
.\.venv\Scripts\python.exe -m pip check
```

若開發環境有支援 `node:test` 的 Node.js，可加跑前端控制器模擬測試；網站執行不需要 Node.js：

```powershell
node --test tests/test_webrtc_client.mjs tests/test_media_pages.mjs tests/test_chat_client.mjs tests/test_gifts_client.mjs tests/test_danmaku_client.mjs tests/test_studio_effects_client.mjs tests/test_speech_client.mjs tests/test_superchat_client.mjs tests/test_interactions_client.mjs tests/test_latency_client.mjs tests/test_viewer_quality_client.mjs tests/test_theater_client.mjs tests/test_live_info_client.mjs tests/test_chat_compose_client.mjs tests/test_thumbnail_client.mjs
```

前端測試使用假的 Socket／RTCPeerConnection／裝置／螢幕擷取／canvas／Web Audio／語音合成，不會要求真實鏡頭、麥克風或螢幕，也不會發出聲音。影音訊號測試通過只能證明程式流程，不能宣稱實際靜音、關鏡頭、斷線重連通過；濾鏡、背景音樂與螢幕分享的模擬測試也只能證明軌道替換與清理流程，不能代替實際畫面、文字清晰度、延遲與音質驗收；語音測試只能證明念出的文字、排隊與被擋時的提示流程，不能代替實際聽到的聲音。

`feature/pinned-thumbnail`「置頂訊息、首頁直播縮圖」本機驗證（2026/11/20）：

- 分支由合併 #11～#15 後的 main 開出。改程式前的基準為 Python 330 項（325 通過、5 跳過）、JavaScript 232 項全部通過。
- Python unittest：共 **349 項，344 通過、0 失敗／錯誤、5 跳過**（跳過項目同前）。新增 `tests/test_pinned_thumbnail.py` 19 項：
  - **JPEG 檢查**：保留解碼需要的段落、移除 EXIF（虛構 GPS 字樣）／XMP／ICC／註解與結尾附加資料；漸進式多段掃描；灰階；尺寸與 256 KB 上限；拒絕 PNG、GIF、SVG、不完整、段落長度錯誤、無失真、算術編碼、12 位元、CMYK、未知段落、段落過多。
  - **置頂**：主播置頂後主播、觀眾、訪客都收到，新連線的歷史紀錄帶著置頂；同一則不重送；換置頂後舊按鈕不能取消新置頂；只有主播（同一次登入）；只限本場、找不到與已移除都拒絕；刪除置頂中的留言時先刪除再取消；停播、主播斷線、HTTP 登出都清除；限流與刪留言分開；不改資料庫。
  - **縮圖**：主播上傳後 `/api/live` 帶版本、首頁版面一載入就有縮圖；讀圖回應不含中繼資料、`no-store`／`nosniff`／CSP；換圖後舊版本 404；只有開播的那條連線；格式錯誤不改縮圖；限流（假時鐘）；停播、斷線、登出都清除；JPEG 檢查時沒有持有 `room.lock`；不改資料庫。
  - 既有測試調整：`test_live_info.py` 的 `/api/live` 欄位多 `thumbnail`。
- JavaScript node:test：**253 通過、0 失敗**，新增 21 項：
  - `test_thumbnail_client.mjs`（12 項，新檔）：縮小尺寸（不放大、直式畫面）、壓縮與降品質、不支援 JPEG 時說明原因、圖片檔檢查與解碼退回 `<img>`、釋放解碼後的圖片；自動／固定／上傳三種模式、計時器、沒有畫面時重試、較舊的操作不蓋掉新的、圖片處理中換模式或停播、停播重設。
  - `test_media_pages.mjs`（2 項）：主播後台縮圖卡片開播前停用、自動抓鏡頭與濾鏡畫面、固定畫面、伺服器拒絕時顯示原因、停播後重設且不留計時器；分享螢幕時抓螢幕畫面、上傳圖片的解碼與縮小。
  - `test_chat_client.mjs`（3 項）：置頂區（訪客、內容只當文字、主播徽章、新訊息不重建）、刪除後不顯示原文、主播後台的置頂／取消置頂按鈕。既有兩個「自己的留言沒有刪除按鈕」改成直接檢查沒有刪除按鈕（自己的留言現在有置頂按鈕）。
  - `test_interactions_client.mjs`（1 項）：置頂按鈕轉成 `moderation:pin`／`moderation:unpin`，失敗時顯示原因。
  - `test_live_info_client.mjs`（3 項）：縮圖網址的版本檢查、版本改變才換圖、讀圖失敗改回圓點、沿用伺服器版面。既有首頁卡片測試的圓點改在 `dot` 元素。
- 另以 Windows 內建的 System.Drawing 產生真實 JPEG、插入虛構 EXIF 與尾端資料，`clean_jpeg` 清理後仍可正常解碼、像素值正確（一次性的本機檢查，沒有加入專案）。
- `pip check` 通過。
- 不改資料庫結構、不需要遷移；沒有對 Azure 或正式 MySQL 做任何操作，也沒有使用 `instance/` 的資料庫。
- 使用者本機人工驗收（2026/11/20）：
  - 已確認：置頂與取消置頂、自動縮圖、濾鏡後的縮圖、固定畫面、上傳圖片、另存的縮圖沒有 GPS、停播後清掉。
  - **尚未驗收**：訪客與新進來的人看到置頂、刪除時清除置頂、只有主播能置頂、置頂限流、螢幕分享與關閉攝影機時的縮圖、非圖片檔的錯誤訊息、舊縮圖網址 404、手機寬度、實體手機、跨網路；沒有部署到 Azure。PINNED-THUMBNAIL.md 各步驟中未在回報裡提到的細項，不推定通過。

`feature/live-info`「表情選單、@提及、直播資訊列、首頁直播卡片」本機驗證（2026/11/20）：

- 分支由 `feature/twitch-ui` 開出。改程式前的基準為 Python 316 項（311 通過、5 跳過）、JavaScript 210 項全部通過。
- Python unittest：共 **330 項，325 通過、0 失敗／錯誤、5 跳過**（跳過項目同前）。新增 `tests/test_live_info.py` 14 項：
  - **stream:state**：開播時帶主播帳號名稱與開播時間（假時鐘驗證），停播、主播斷線、HTTP 登出都清除；不含帳號 id；`viewer:join` 的 ACK 附 `server_time`。
  - **改標題**：直播中的主播改標題後只廣播一次、`stream_id` 不變；相同標題不廣播；空字串清除；格式錯誤（含少了 `title`、41 字、控制字元、單獨 surrogate）回 `INVALID_INPUT` 且不廣播。
  - **權限**：沒開播、觀眾、訪客、其他帳號、主播帳號另開的分頁、舊場次、停播後、登出後都回 `HOST_REQUIRED`。
  - **限流**：每次登入 30 秒 5 次（假時鐘驗證視窗邊界），被擋下時標題不變；其他連線被拒絕的請求不占額度。
  - **首頁與 /api/live**：只有公開欄位、不含 SID 與場次編號、`no-store`；首頁卡片的標題跳脫、主播、人數與 `1:05` 格式；新腳本可載入且 `chat-compose.js` 在 `chat.js` 之前；資料庫結構前後相同；提及列的名字顏色對比至少 5:1；「已直播時間」格式與前端同一張表。
  - 既有測試調整：`test_webrtc.py` 的等待狀態多兩個欄位；`test_latency.py`、`test_quality.py` 的 `stream:state` 欄位清單加上 `host_name`／`started_at`（仍確認沒有延遲測試與畫質欄位）。
- JavaScript node:test：**232 通過、0 失敗**，新增 22 項：
  - `test_live_info_client.mjs`（7 項，新檔）：已直播時間格式、人數與名稱、時差換算、`UptimeClock` 的對齊與單一計時器、首頁卡片的資料檢查與 textContent、每 15 秒更新／失敗保留／背景暫停／不重複請求。
  - `test_chat_compose_client.mjs`（8 項，新檔）：表情清單、插入位置、`@` 判斷（含 email）、最近發言者、候選過濾、提及比對（全形、大小寫、名稱邊界、特殊字元）、表情選單與 @選單的鍵盤與滑鼠操作。
  - `test_chat_client.mjs`（4 項）：表情插在游標位置與 200 字上限、登入失效與送出後關閉、@ 選名字的 Enter 不送出、提及標示。
  - `test_media_pages.mjs`（3 項）：直播資訊列（主播名稱只當文字、時差校正、單一計時器、停播與斷線重設、舊版伺服器）、直播中改標題的成功與清除、限流與 Enter。既有「開播後鎖定標題」的測試改成「直播中仍可編輯」。
- `pip check` 通過。
- 不改資料庫結構、不需要遷移；沒有對 Azure 或正式 MySQL 做任何操作，也沒有使用 `instance/` 的資料庫。
- 使用者本機人工驗收（2026/11/20）：
  - 已確認：首頁卡片、資訊列、改標題（含 `<b>` 標題照原文顯示）、表情選單、@提及、375px 手機寬度。
  - **尚未驗收**：標題限流、只有主播能改標題、實體手機、跨網路、裝置時鐘不準時的校正；沒有部署到 Azure。LIVE-INFO.md 各步驟中未在回報裡提到的細項，不推定通過。

`feature/twitch-ui`「聊天室徽章與名字顏色、禮物特效、劇場模式」本機驗證（2026/11/20）：

- 分支由 `feature/viewer-quality` 開出，以 `git merge` 併入 `fix/interactions-followups`，沒有衝突。合併後、改程式前的基準為 Python 303 項（298 通過、5 跳過）、JavaScript 196 項全部通過。
- Python unittest：共 **316 項，311 通過、0 失敗／錯誤、5 跳過**（跳過項目同前）。新增 `tests/test_twitch_ui.py` 13 項：
  - **配色**：從 `style.css` 讀實際色碼，每個帳號顏色與訪客灰色在聊天區三種底色、禮物通知行、禮物特效漸層上對比都至少 5:1；主播徽章白字至少 4.5:1；格式與前端檢查一致、不和灰色重複；顏色依帳號 id 固定、不需要 `SECRET_KEY`、會分散使用色盤。
  - **帳號代號**：同帳號固定、不同帳號不同、換 `SECRET_KEY` 就不同；`public_message` 拿掉 `user_id`，舊匿名訊息兩者都是 `None`。
  - **Socket.IO**：
    - 訊息與歷史都帶 `author`／`color`、不含 `user_id`，彈幕欄位不變。
    - 帳號制度前的匿名舊訊息沒有顏色與代號。
    - `chat:host` 在開播時送出主播代號，且與主播留言的 `author` 相同。
    - 更新鏡頭／麥克風不重送；直播中才連上的聊天室在歷史紀錄就拿到代號；停播、重新開播、主播斷線、HTTP 登出都會更新。
  - **頁面與封裝**：觀眾頁有劇場模式、禮物特效開關與 `#watch-page`；主播頁有特效開關、沒有劇場模式。`studio-effects.js` 不碰禮物；特效圖層在播放器裡；正式封裝包含 `theater.js`，開發封裝包含 `TWITCH-UI.md`。
  - 既有測試調整：`test_chat.py` 三處改用廣播格式比對資料庫內容；`test_database.py` 的訊息欄位多 `user_id`；`test_gifts.py` 的 `chat:gift` 多 `author`／`color`，並檢查 `gift:show` 的 `color`。
- JavaScript node:test：**210 通過、0 失敗**，淨增 14 項：
  - `test_gifts_client.mjs`：原本 3 項小橫幅測試改成 6 項禮物特效測試，涵蓋：
    - 停留時間與排隊縮短。
    - textContent 與帳號顏色、拒絕格式不符的顏色。
    - 一次一則、依序排隊、佇列上限與清除。
    - ×N 合併規則與 99 次上限。
    - 關閉與重新開啟。
  - `test_chat_client.mjs`（4 項）：
    - 帳號顏色、舊匿名訊息與格式錯誤的顏色顯示灰色。
    - 主播徽章只給代號相同的帳號、在名字前面，同名匿名訊息不加；`chat:host` 開播／停播／換人即時重畫。
    - 禮物行與被刪的留言保留顏色。
    - 重新連線以新歷史更新代號。
  - `test_theater_client.mjs`（4 項，新檔）：偏好預設關閉（含封鎖）；按鈕切換 class、文字、aria-pressed 並記住；Esc 只在劇場模式中且未被處理時離開；缺少元素不出錯。
  - `test_media_pages.mjs`（3 項）：
    - 觀眾頁禮物特效一次一則；關閉後立即清除，語音與排行榜照常；偏好沿用、封鎖時預設開啟。
    - 主播頁特效開關另存 key，關閉後大卡片照常。
    - 劇場模式切換、Esc 離開、不送任何 Socket.IO 事件也不重新連線、偏好沿用。
    - 既有觀眾頁禮物測試改成檢查特效結構與 3.5 秒計時器。
- `pip check` 通過。
- 不改資料庫結構、不需要遷移；沒有對 Azure 或正式 MySQL 做任何操作，也沒有使用 `instance/` 的資料庫。
- 使用者本機人工驗收（2026/11/20）：
  - 已確認：主播徽章、名字顏色、禮物特效（含 ×5 合併與關閉）、劇場模式（含 375px 手機寬度）。
  - **尚未驗收**：減少動態效果、實體手機、跨網路、訪客灰色名字（需要帳號制度前的匿名舊訊息）。步驟見 [TWITCH-UI.md](TWITCH-UI.md)。

`feature/viewer-quality`「觀眾自選畫質」本機驗證（2026/11/20）：

- Python unittest：共 **298 項，293 通過、0 失敗／錯誤、5 跳過**（跳過項目同前）。新增 `tests/test_quality.py` 13 項：
  - **身分**：沒加入的連線與主播連線回 `VIEWER_REQUIRED`；轉發給主播的 `viewer_id` 是伺服器端 SID，payload 帶別人的 id 無效；其他觀眾收不到。
  - **轉發與記憶**：沒開播時只記住；配對（開播、重新連線、重新開播）時 `viewer:joined` 附上選擇；沒改變不轉發；「自動」不記；斷線清除；`stream:state` 欄位不變；不查資料庫。
  - **限流**：每連線 10 秒 5 次（假時鐘驗證邊界），被擋下的不改設定也不轉發，其他觀眾不受影響，斷線清除紀錄。
  - **回報**：觀眾、同帳號另一分頁、其他帳號、錯誤場次回 `HOST_REQUIRED`；過期配對回 `PEER_CHANGED`；格式錯誤回 `INVALID_INPUT`；只通知那位觀眾；不支援時只把那位觀眾改回自動，之後重新配對不再嘗試；過期回報不轉發；回報限流只計主播的請求、以觀眾分開；登出後拒絕；資料庫錯誤不洩漏細節；正式封裝清單包含新檔。
  - 既有 `test_webrtc.py` 的配對輔助函式改為明確檢查 `viewer:joined` 的 `quality` 為 `auto`。
- JavaScript node:test：**193 通過、0 失敗**，新增 16 項：
  - `test_viewer_quality_client.mjs`（6 項）：代號與未知值；720p 基準的數值；直拍、1080p 螢幕、較小來源與不放大；任何觀眾數與尺寸都不高於自動；偏好存取（含封鎖）；說明文字。
  - `test_webrtc_client.mjs`（3 項）：`limitSenders` 設定並讀回縮小倍率、改回自動時還原成 1；沒選過時不寫該欄位；瀏覽器拒絕或忽略倍率時回傳 `false`。
  - `test_media_pages.mjs`（7 項）：主播只調整那位觀眾、其他觀眾的 sender 完全不動、觀眾數變動不重複回報、改回自動還原；不支援時那位觀眾改回自動並回報；開播 ACK 前的改選；螢幕分享與切回鏡頭重算倍率；觀眾頁送出與回報顯示、只採用目前連線與目前選擇；加入後才送、送出中改選只送最新、重新連線再送；限流與不支援時改回選單並記住。
- `pip check` 通過。
- 不改資料庫結構、不需要遷移；沒有對 Azure 或正式 MySQL 做任何操作，也沒有使用 `instance/` 的資料庫。
- 使用者本機人工驗收（2026/11/20）：電腦本機一位主播、兩位觀眾（分開的瀏覽器）。
  - 一位觀眾選「低」後變成 640×360、接收位元率約 447 kbps；另一位觀眾維持 1280×720、約 2.49 Mbps。
  - 選「低」時延遲測試量得出數字；重新整理後選擇保留。
  - 447 kbps 高於 400 kbps，是因為「接收位元率」含聲音而且每秒取樣；依程式判斷影像上限已套用。說明見 [VIEWER-QUALITY.md](VIEWER-QUALITY.md)「人工驗收紀錄」。
- **尚未人工驗收**：主播端 CPU 與上傳量、不支援時改回自動、螢幕分享中切換、手機寬度、iPhone 開播、跨網路與 Azure。VIEWER-QUALITY.md 其餘步驟未在本次回報中，不推定通過。

`feature/latency-test` 第二部分「一鍵延遲測試」本機驗證（2026/11/20）：

- Python unittest：共 **285 項，280 通過、0 失敗／錯誤、5 跳過**（跳過項目同前）。新增 `tests/test_latency.py` 10 項：
  - **時鐘校正**：訪客也能校正，回傳高解析度的伺服器毫秒；不查資料庫；每連線 10 秒 16 次（假時鐘驗證邊界），其他連線不受影響，斷線清除紀錄。
  - **權限**：沒開播、觀眾、其他帳號、同帳號另一個分頁、錯誤場次都回 `HOST_REQUIRED`；格式錯誤（含 bool、負數、超過上限、無限大）回 `INVALID_INPUT`；被拒絕時不廣播。成功時觀眾與訪客都收到開始通知。
  - **限流**：同時只能一場（`TEST_RUNNING` 不計數）；非主播請求不計數；60 秒內第 4 次回 `RATE_LIMITED`，60 秒後恢復。
  - **標記**：轉發內容、同一編號只轉發一次、可跳號不可倒退、編號與時間格式、時間超出範圍、錯誤的測試編號（`TEST_ENDED`）、觀眾偽造標記都拒絕且不轉發。
  - **結束與清除**：`stop` 只通知一次、重複結束視為成功；停播、主播斷線、登出都清除測試；逾時（12 秒＋5 秒寬限）後下一次事件通知 `timeout`；`stream:state` 欄位不變；資料庫錯誤回 `STORAGE_ERROR` 不洩漏細節；正式封裝清單包含新檔。
- JavaScript node:test：**177 通過、0 失敗**，新增 17 項：
  - `test_latency_client.mjs`（11 項）：
    - 標記版面與位元；解碼 0～15 全部編號；低對比、上下同色與不完整資料拒絕。
    - 主播 1280×720／1920×1080／直立 720×1280 畫出的標記，觀眾以 1280～480 寬（含 ±40 雜訊）都讀回同一編號；一般畫面讀不到。
    - 偵測器連續 2 格才確認、時間取第一格、讀不到的格子重新計算、影格數跳號時標示；沒有 rVFC 時退回 rAF。
    - 排程（準備、換號、跳號、結束）；時鐘校正取最小 RTT、不對稱時仍在誤差上限內、失敗與限流處理。
    - 結果換算、統計與各狀態；結果與誤差文字（15 fps 時「一格約 67 ms」）。
  - `test_media_pages.mjs`（5 項）：
    - 主播原始畫面：校正 8 次、送出 `latency:start`；兩位觀眾換成帶標記的 canvas 軌，沒有新的連線、offer 或重新連線；每個編號送一次換算後的時間；時間到自動送 `stop`、換回鏡頭軌、停止 canvas 與全部計時器。
    - 開著濾鏡時沿用同一條軌道且濾鏡照常、測完保留；測試中關鏡頭時取消並通知；測試中停播不殘留計時器。
    - 螢幕分享不開小視窗：測試中送螢幕＋標記、不畫鏡頭，關鏡頭不影響，測完換回螢幕軌。
    - 伺服器限流或無法校正時鐘時顯示原因、不改畫面。
    - 觀眾頁：不理會別場或格式錯誤的測試；校正時鐘、只讀左上角標記區；顯示每次結果、平均與誤差；舊編號不覆蓋；估計延遲不受影響；結束後不再讀畫面；換場時中斷。
  - `test_studio_effects_client.mjs`（1 項）：標記畫在濾鏡、色調與小視窗之後，不受濾鏡影響，失敗只略過標記，加上或移除都沿用同一條輸出軌。
- `pip check` 通過。
- 不改資料庫結構、不需要遷移；沒有對 Azure 或正式 MySQL 做任何操作，也沒有使用 `instance/` 的資料庫。
- 使用者本機人工驗收（2026/11/20）：在電腦本機執行延遲測試，成功 **10／10 次，實測平均 84 ms**；當時「連線數據」的估計延遲為 40 ms。實測比估計多約 44 ms，符合實測另外包含編碼、解碼與顯示的預期。
- **尚未人工驗收**：數值與碼表對照、跨網路與 Azure、**iPhone 實機**（iPhone 開播與 iPhone 濾鏡相容模式）。步驟見 [LATENCY-TEST.md](LATENCY-TEST.md)「Windows 人工驗收」。
- 下列小步未在本次回報中，不推定通過：
  - 第 1～4 步除了上述結果以外的細節（開播前按鈕停用、觀眾不黑屏不重新連線、「影音連線」數字不變、時鐘校正誤差數值）
  - 濾鏡中測試（第 5 步）、螢幕分享中測試（第 6 步）
  - 取消與中斷（第 7 步）、限流提示（第 8 步）、背景分頁（第 9 步）、Console 繞過（第 10 步）
  - 碼表對照（第 11 步）、手機寬度（第 12 步）、iPhone 主播（第 13 步）

`feature/latency-test` 第一部分「iPhone 濾鏡相容模式」本機驗證（2026/11/20）：

- 原因：iOS 上的瀏覽器都是 WebKit，canvas `ctx.filter` 預設關閉（MDN 標為需開啟「Canvas Filters」偏好設定；caniuse 列 iOS 18～27.2 皆為預設關閉）。舊版 `FilterPipeline.start()` 一看到沒有 `filter` 屬性就回報不支援，頁面改回原始畫面。`captureStream`（Safari 11 起）、混合模式與 `replaceTrack` 在 iOS 都可用。
- Python unittest：共 **275 項，270 通過、0 失敗／錯誤、5 跳過**（跳過項目同前）。只改前端，後端與資料庫不變。
- JavaScript node:test：**160 通過、0 失敗**，淨增 4 項：
  - `test_studio_effects_client.mjs`（新增 3 項）：沒有 `ctx.filter` 時各濾鏡的混合模式步驟與順序、高對比自疊的不透明度、每格結束還原合成與不透明度、不在 context 留下 `filter` 屬性、沿用同一條輸出軌、有 `ctx.filter` 時行為不變；瀏覽器忽略混合模式時跳過該步驟；來源影片暫停時每秒最多呼叫一次 `play()`，被拒絕或丟錯都不影響繪製。原「沒有 ctx.filter 回報不支援」改為只檢查 `captureStream`／2D context，相容步驟也必須凍結。
  - `test_media_pages.mjs`（拆成 2 項）：沒有 `captureStream` 仍改回原始並說明；沒有 `ctx.filter` 時兩位觀眾都換成 canvas 軌、沒有新的連線或 offer、連線數據標示「相容模式」，切回原始時換回鏡頭軌。
- `pip check` 通過。
- **iPhone 尚未實機驗收**：需 HTTPS 部署後依第 5 節第 13 步第 9 小步確認；相容模式的實際色調、預覽捲出畫面後是否定格都只有模擬測試。

`feature/points-superchat` 本機驗證（2026/11/11）：

- Python unittest：共 **238 項，233 通過、0 失敗／錯誤、5 跳過**（跳過：選用 MySQL 整合三項（原有、禮物、本分支新增）、Bash、Caddy）。新增 49 項：
  - **台灣日期**：UTC 15:59:59 仍是當天、16:00:00 起算隔天；距午夜秒數與跨年。
  - **每日領點（SQLite）**：加 500 點並寫紀錄；同一天第二次回 `ALREADY_CLAIMED`、點數與筆數不變；隔天可再領且保留前一天紀錄；繞過程式直接插入重複列會被唯一限制拒絕；**8 條執行緒同時用同一登入領取、以及同帳號兩個登入工作階段各用自己的連線同時領取，都只成功 1 次**、點數 1500、紀錄 1 筆；登出、過期、無登入不能領；不合法的點數或日期整筆拒絕。
  - **MySQL 替身**：`FOR UPDATE` 後先 INSERT 再加點、全部參數化；1062 重複鍵轉成 `ALREADY_CLAIMED` 並 rollback、不加點；其他錯誤不洩漏訊息；已有禮物結構的舊庫只多一句 `ADD COLUMN message`，沒有 UPDATE／DELETE／DROP。
  - **斗內留言**：存進送禮紀錄並廣播到主播、觀眾、訪客與聊天室；`<img …>` 原文保存；50 字（含 emoji）可送，51 字、空字元、單獨 surrogate、非字串都回 `INVALID_MESSAGE` 且不扣點、不廣播；空白存成 NULL；不寫進 `messages`。
  - **舊庫升級**：已有送禮紀錄的 SQLite 升級後帳號、點數、訊息與送禮紀錄逐欄不變，留言為 NULL，可重複初始化。
  - **遷移／回復工具**：check 不改檔、不建檔；apply 只新增結構、可重跑、尚未做禮物升級的舊庫也一併補齊；rollback 缺少旗標或備份就拒絕，成功時只移除新表與留言欄位、已領點數保留、可再遷移；MySQL 回復只用 root socket 執行兩句既定 DDL；錯誤訊息不洩漏密碼；release 允許清單包含新檔。
  - **選用 MySQL 整合**（預設跳過）：在 `streamtogether_test_` 開頭的獨立測試庫，6 條執行緒同時領點只成功 1 次，並寫入含 emoji 的留言。
  - 既有測試調整：`gift:sync` 完整比對多了 `daily: null`、`chat:gift` 多了 `message: null`、MySQL 全新結構的 `CREATE TABLE` 由 4 句變 5 句。
- JavaScript node:test：**137 通過、0 失敗**，新增 19 項：
  - `test_speech_client.mjs`（8 項）：念出文字格式、zh-TW 與語音選擇、一次一則、關閉與不支援、頁面沒被點過時提示並保留、`not-allowed` 時放回佇列、10 則上限丟最舊、瀏覽器沒回報念完時 30 秒後跳到下一則、speak 例外不卡住。
  - `test_superchat_client.mjs`（5 項）：價格分級與停留時間、textContent 顯示、沒有留言不產生留言列、一次一張與排隊數、佇列上限與 clear。
  - `test_chat_client.mjs`（1 項）：禮物行另起一行顯示留言（textContent），非字串或空白留言略過。
  - `test_media_pages.mjs`（5 項）：領點按鈕各狀態、送出只帶事件、成功後「明天再來」並排程午夜重新同步；已領與另一分頁先領；留言隨禮物送出、超過 50 字停用、成功清空與失敗保留；觀眾頁語音、被擋提示、點一下解除、開關偏好；主播大卡片、排隊、停留時間、語音與停播清除。測試用的假頁面加入新的 DOM id 與 `speech.js`。
- `pip check` 通過。以暫存 SQLite（放在 Claude 的暫存資料夾，不用 `instance/`）與測試用 SECRET_KEY 實際啟動網站：`/health`、`/watch`、`/static/js/speech.js` 等靜態檔回 200，`/watch` 有領點按鈕、留言欄、語音開關與提示；訪客開 `/broadcast` 回 302；`migrate_points_superchat` 檢查為 `ready`，`rollback_points_superchat` 唯讀檢查列出 `will_drop`。
- 本機 SQLite 遷移（使用者授權後執行）：先以 `deploy.backup_sqlite` 備份到被 Git 忽略的 `instance/backups/`，再執行 `migrate_points_superchat` 的 check → apply → check，狀態由 `migration_needed` 變為 `ready`。前後帳號 2、訊息 1、送禮紀錄 5 筆不變；領點紀錄 0 筆、有留言的送禮 0 筆。備份與遷移後的 `users`、`auth_sessions`、`messages`、`gift_transactions` 原有欄位逐列摘要相同，新增的 `message` 皆為 NULL，integrity 為 ok、外鍵違規為 0。沒有執行回復；沒有對 Azure 或正式 MySQL 做任何操作。
- 使用者本機人工驗收（2026/11/11）：
  - 領點後點數加 500，按鈕顯示「明天再來」（第 2 小步）
  - 附留言送禮時，主播頁大卡片顯示、語音念出正常；聊天室禮物行顯示留言（第 5 小步）
  - 送 XSS 字串當留言時只顯示原文（第 7 小步）
  - 未點擊過的頁面收到禮物時提示「點一下啟用語音」（第 8 小步）
- **尚未人工驗收：**真實 MySQL 8 引擎（DATE 欄位、唯一鍵、`CHECK`、回復 DDL）、正式環境升級、Safari／Firefox 語音、手機實機與跨網路。
- 下列小步未在本次回報中，不推定通過：
  - 第 2 小步的重新整理／重啟網站後仍是「明天再來」、不開播也能領、訪客看不到按鈕
  - 兩分頁同時領點（第 3 小步）、Console 繞過前端（第 4 小步）
  - 卡片排隊與各價格的停留時間（第 6 小步）
  - 51 字停用與只有空白的留言（第 7 小步）
  - 點一下後開始念出（第 8 小步）
  - 語音開關與偏好記憶（第 9 小步）、停播清除（第 10 小步）、跨日恢復（第 11 小步）、手機寬度（第 12 小步）

`feature/screen-share` 本機驗證（2026/11/11）：

- Python unittest：共 **189 項，185 通過、0 失敗／錯誤、4 跳過**（跳過項目同前：選用 MySQL 兩項、Bash、Caddy）。
  - 新增 3 項：
    - 主播送 `screen_sharing: true` 後，觀眾收到同一個 `stream_id` 的狀態、沒有新的配對；晚進來的觀眾也拿得到；沒給時視為 `false`。
    - 非布林值拒絕且不廣播；觀眾不能設定。
    - 停播、重新開播、主播斷線都重設。
  - 等待狀態的完整比對多了 `screen_sharing: false`。
  - 不改資料庫；沒有新增檔案，正式封裝允許清單不用改。
- JavaScript node:test：**118 通過、0 失敗**，新增 16 項：
  - `test_studio_effects_client.mjs`（6 項）：
    - 輸出尺寸等比縮到 1920×1080 以內，小視窗的位置與大小。
    - 合成順序（先畫螢幕，再畫裁成圓形的鏡頭，最後描外圈）；換來源沿用同一條輸出軌；關鏡頭或鏡頭沒畫面時不畫小視窗；小視窗失敗時主畫面照常。
    - 外圈預設顏色與 `contentHint`。
    - 分頁聲音接進混音軌但不進本機監聽，可替換與中斷，`close` 時釋放。
    - 擷取設定（上限 1080p、只收分頁聲音、排除主播自己的分頁）且在點擊當下呼叫。
    - 各種錯誤的中文訊息。
  - `test_media_pages.mjs`（10 項）：
    - 開播前與不支援時停用並說明。
    - 不開小視窗：每位觀眾換成螢幕軌、改用 `maintain-resolution`；沒有新的 PeerConnection、offer 或重新連線；切回時恢復 `maintain-framerate` 並停止螢幕擷取。
    - 開小視窗：送出合成軌；分享中開關小視窗；新觀眾直接拿到目前畫面。
    - 先選濾鏡再分享：濾鏡暫停並保留選取，切回後恢復。
    - 瀏覽器停止共用時自動切回鏡頭、不停播。
    - 分頁聲音與麥克風、音樂混音；靜音時照常；切回後中斷；沒有聲音時說明。
    - 取消選擇與擷取錯誤。
    - 分享中關鏡頭只隱藏小視窗；停播後釋放，下一場從鏡頭開始。
    - 選擇期間停播或斷線，遲到的擷取被停止。
    - 觀眾頁標籤顯示與隱藏，不重新連線。
  - 既有測試調整：兩個 `broadcast:media` 完整比對加上 `screen_sharing: false`。測試用的假頁面加入新的 DOM id、`getDisplayMedia` 與 canvas 裁切方法。
  - 濾鏡改由同一個 `syncVideo()` 決定送出的影像，原有濾鏡與背景音樂測試全部照常通過。
- `pip check` 通過。
- 以暫存 SQLite（放在系統暫存資料夾，不用 `instance/`）與測試用 SECRET_KEY 實際啟動網站，18 項檢查通過：
  - 訪客開 `/broadcast` 回 302。
  - 測試帳號登入後 `/broadcast` 回 200，有螢幕分享按鈕、兩個勾選框（小視窗預設勾選、分頁聲音預設不勾）、說明、螢幕預覽與濾鏡提示。
  - `/watch` 有預設隱藏的「螢幕分享中」標籤。
  - 相關 JS／CSS 回 200。
- 使用者本機人工驗收（2026/11/11）：
  - 分享分頁時觀眾看得到畫面，小字清楚（第 2 小步）
  - 鏡頭小視窗與觀眾頁「螢幕分享中」標籤正常（第 2 小步）
  - 按瀏覽器「停止共用」自動切回鏡頭，直播持續（第 7 小步）
  - 分頁聲音混音正常（第 6 小步）
  - 停播後重新開播回到鏡頭畫面（第 9 小步）
- **尚未人工驗收：**手機寬度（第 12 小步）、實體手機、Firefox／Safari、跨裝置／跨網路與 Azure。
- 下列小步未在本次回報中，不推定通過：
  - 第 2 小步的 `chrome://webrtc-internals` 與「影音連線」數字核對
  - 分享中開關小視窗（第 3 小步）、按「切回鏡頭」（第 4 小步）、濾鏡暫停與恢復（第 5 小步）
  - 第 6 小步的靜音只少人聲、切回後分頁聲音消失、分享整個螢幕時的「沒有聲音」提示
  - 背景分頁 30 秒（第 8 小步）
  - 第 9 小步的分享中關鏡頭、新觀眾直接看到螢幕、表情／禮物／彈幕在上層
  - 取消選擇（第 10 小步）、不支援時停用（第 11 小步）

`feature/studio-effects` 本機驗證（2026/11/11）：

- Python unittest：共 **186 項，182 通過、0 失敗／錯誤、4 跳過**（跳過項目同前：選用 MySQL 兩項、Bash、Caddy）。本分支沒有修改後端或資料庫，只在正式封裝允許清單（`deploy/package_release.py`）加入新的 `static/js/studio-effects.js`。
- JavaScript node:test：**102 通過、0 失敗**，新增 27 項：
  - `test_studio_effects_client.mjs`（12 項）：六種濾鏡的代號與拒絕原型鍵；影格間隔；Worker 計時與 setTimeout 退回；canvas 尺寸跟著鏡頭（不是 300×150）且第一格畫好才交出軌道；切換濾鏡沿用同一條軌道、冷暖色疊色、解析度改變時跟著改；等不到畫面或被停止時清除計時器；不支援 `captureStream`／2D context／`ctx.filter` 時回報；單格繪製失敗略過；混音節點連線與監聽預設關閉；播放前恢復 AudioContext、換檔中斷舊音樂；close 釋放全部資源；不支援 Web Audio 時回報並釋放。
  - `test_webrtc_client.mjs`（2 項）：`addLocalStream` 可指定送出的軌道；`replaceTrack` 依 kind 替換且不重新協商，沒有 sender、不支援、被拒絕或已關閉時回傳 false。
  - `test_media_pages.mjs`（13 項）：
    - 兩位觀眾時切換黑白：每個影像 sender 換成 canvas 軌；沒有新的 RTCPeerConnection、offer 或重新連線；位元率上限保留；連線數據顯示「輸出 1280×720」。
    - 濾鏡之間只改繪製參數；新觀眾直接拿到濾鏡軌；回到原始換回鏡頭並停止 canvas；連點時最後一次生效。
    - 濾鏡中關鏡頭時兩條影像軌一起停用；停播釋放全部軌道與計時器。
    - 不支援或 replaceTrack 失敗時全部改回原始，不中斷觀眾。
    - 背景音樂：開播前不能播放；播放時才建立混音器並換成混音軌；麥克風靜音時音樂照常、伺服器收到 `mic_enabled: false`；滑桿與監聽生效；新觀眾拿到混音軌；換檔；停播釋放；只調麥克風音量也會啟用、下一場沿用；播放失敗或替換失敗時改回麥克風原音；不支援 Web Audio 時停用；非音樂檔提示。
    - 主播彈幕開關：關閉立即清除、偏好存在主播專用 key 且不影響觀眾頁、重新整理沿用、storage 被封鎖時預設開啟。
  - 觀眾頁彈幕偏好的讀寫改由 `danmaku.js` 共用，既有觀眾頁測試不變並通過。
- `pip check` 通過。以暫存 SQLite（放在系統暫存資料夾，不用 `instance/`）實際啟動網站：`/static/js/studio-effects.js`、`/static/js/broadcast.js` 回 200；訪客開 `/broadcast` 回 302；以測試帳號登入後 `/broadcast` 回 200，濾鏡列、canvas、音樂選檔（`accept="audio/*"`）、播放、兩個音量滑桿、本機監聽與彈幕開關都在頁面上。
- 使用者本機人工驗收（2026/11/11）：
  - 濾鏡切換不斷線
  - 濾鏡中表情、禮物、彈幕仍在上層
  - 背景分頁 30 秒畫面持續
  - 音樂混音與麥克風靜音
  - 停播重設
- **尚未人工驗收：**
  - 第 13 步的碼表延遲比較（第 2 小步）、不支援時退回（第 5 小步）、本機監聽、手機寬度（第 8 小步），以及跨裝置／跨網路與 Azure。
  - 下列小步未在本次回報中，不推定通過：主播預覽彈幕開關（第 7 小步）、濾鏡中關鏡頭與新觀眾一進來就是濾鏡畫面（第 4 小步）、直播中換曲（第 6 小步）。

`feature/danmaku` 本機驗證（2026/11/11）：

- Python unittest：共 **186 項，182 通過、0 失敗／錯誤、4 跳過**（跳過項目同前：選用 MySQL 兩項、Bash、Caddy）。新增 16 項：
  - **聊天室**：訪客收到歷史與即時訊息但不能發言；訪客讀取歷史失敗時拒絕連線。訊息存檔後在 `/webrtc` 產生彈幕事件（訪客也收得到），格式錯誤、訪客送出、儲存失敗都不產生。
  - **限流**：每帳號 5 秒 3 則（假時鐘驗證滑動視窗邊界）；同帳號多分頁與重新連線共用額度，不同帳號互不影響；格式錯誤或儲存失敗的訊息不占額度。被擋下的訊息不存檔、不廣播、不產生彈幕。
  - **觀看人數**：連線時單獨送一次；加入與離開時廣播；重複 join 不重發；主播不計入、訪客計入；停播後仍計入等待的觀眾；同一連線改成開播時離開觀眾。
  - **直播標題**：空白正規化並送給晚進來的觀眾；40 個 emoji 可接受、41 個拒絕；非字串與控制字元拒絕；空白視為未填。停播、主播斷線與登出都會清除；首頁標題經過跳脫。
  - **發佈清單**：每個 `static/js`、`static/css`、`templates` 檔案都在正式封裝允許清單中。
  - 既有測試調整：訪客與無效 token 從「不能連入聊天室」改為「可唯讀、不能發言」；對 `/webrtc` 事件完全比對的斷言濾掉新的人數事件；等待狀態加上 `title`；一般聊天測試改用每次前進 5 秒的假時鐘，避免被新的限流擋下。
- JavaScript node:test：**75 通過、0 失敗**。淨增 12 項（原「訪客不建立聊天室 Socket」改寫為唯讀模式測試）：
  - `test_danmaku_client.mjs`：以 textContent 顯示；空白壓縮與 40 字截斷；無效資料丟棄；30 則上限丟棄新的；軌道輪流；8 秒移除；clear 清掉計時器。
  - 觀眾頁：只在直播中且開啟時顯示彈幕；關閉時立即清除；偏好寫入 localStorage，不存在或被封鎖時預設開啟；人數與標題顯示、停播與斷線時重設。
  - 主播頁：標題字數與 40 字上限，送出正規化標題，開播後鎖定、停播後保留草稿；只在自己直播時顯示彈幕；觀看人數更新。
  - 聊天室：訪客唯讀模式（連線、顯示、不送出、連線失敗不顯示登入提示）；限流時保留草稿並可再送。
- `pip check` 通過。以暫存 SQLite（不用 `instance/`）實際啟動網站：`/`、`/watch`、`/static/js/danmaku.js` 回 200，訪客 `/watch` 有聊天紀錄區、沒有表單，`/broadcast` 對訪客回 302。實際 Socket.IO HTTP polling 以訪客連 `/chat`：收到 `chat:history`，`chat:send` 回 `AUTH_REQUIRED`。
- 使用者本機人工驗收（2026/11/11）：直播標題、觀看人數、訪客唯讀聊天室、彈幕（含開關）、聊天限流、停播清除，即第 5 節第 12 步的第 1～6、8 小步。
- **尚未人工驗收：**第 12 步的同時 30 則上限（第 7 小步）、手機寬度（第 9 小步）、減少動態效果（第 10 小步），以及跨裝置／跨網路與 Azure。

`feature/gifts` 本機驗證（2026/11/11）：

- Python unittest：共 **169 項，165 通過、0 失敗／錯誤、4 跳過**。跳過的是選用的 MySQL 整合（原有一項、禮物一項）、Bash、Caddy。新增 42 項：
  - **資料層（SQLite）**：新帳號與既有帳號 1000 點，舊資料列逐欄不變且可重複初始化；同一交易扣點與寫紀錄；點數不足或送給自己整筆回滾；登出、過期或無登入無法扣點；寫紀錄失敗時不扣點（測試庫 trigger 模擬）；8 條執行緒併發不超支；排行榜依場次、前 5 名、同分時先達到的排前面。
  - **MySQL 替身**：`FOR UPDATE`、參數化 SQL、條件式扣點、begin／commit 各一次、點數不足時 rollback、Decimal 轉 int；既有帳號只多一個 `ADD COLUMN`。
  - **Socket.IO**：只扣伺服器價格（忽略 price／quantity）；主播、觀眾、訪客與聊天室都收到通知；訪客、已登出的舊 socket、未開播、未加入的連線、主播本人與無效代號都被拒絕；sync 與換場。
  - **遷移工具**：check 不改檔、不建檔；apply 只新增結構且可重跑；rollback 缺少旗標或備份就拒絕，成功時只少了禮物結構；MySQL 回復只用 root socket 執行既定 DDL，錯誤訊息不洩漏密碼；release 允許清單已包含新檔。
- JavaScript node:test：**61 通過、0 失敗**。新增 13 項：
  - 禮物橫幅的 textContent、3 個上限與排隊、clear；排行榜場次與 version 判斷。
  - 觀眾頁：按鈕依目錄與餘額啟用；送出只帶代號且不能連點；拒絕、登入失效與 ACK 逾時的處理；只顯示本場、換場時清除。
  - 主播頁：只顯示自己這一場。
  - 聊天室禮物行的位置與純文字顯示。
- `pip check` 通過。也以暫存 SQLite 實際啟動網站：`/watch` 顯示禮物區與排行榜，靜態檔正常，`migrate_gifts` 檢查為 `ready`。
- 本機 SQLite 遷移（使用者授權後執行）：先以 `deploy.backup_sqlite` 備份到被 Git 忽略的 `instance/backups/`，再執行 `migrate_gifts` 的 check → apply → check，狀態由 `migration_needed` 變為 `ready`。備份與遷移後的 `users` 原 5 欄、`auth_sessions`、`messages` 逐欄摘要相同，integrity 為 ok、外鍵違規為 0，唯一帳號為 1000 點。
- 使用者本機人工驗收：觀眾 B 送火箭後剩 800 點，禮物動畫、聊天室通知、排行榜都正常；送皇冠後剩 300 點，皇冠按鈕變灰；停播後排行榜清空。
- **尚未人工驗收：**第 5 節第 11 步的下列項目：
  - 訪客頁的停用按鈕與動畫
  - 過期分頁的點數不足處理（第 5 小步）
  - Console 價格竄改（第 6 小步）
  - 主播自送、登出後送禮
  - 重新開播、重新整理與重啟網站後的保留狀態
  - 手機版面

  另外尚未驗收：真實 MySQL 8 引擎（CHECK、FOR UPDATE、回復 DDL）、正式環境升級、跨網路與多人同時送禮的畫面表現。

`feature/reactions` 本機驗證（2026/11/11）：

- Python unittest：共 **127 項，124 通過、0 失敗／錯誤、3 跳過**（選用 MySQL、Bash、Caddy）。新增 7 項：訪客表情廣播給主播與所有觀眾、未直播拒絕、無效代號拒絕、滑動視窗限流（假時鐘）、限流以連線為單位、主播／未加入連線不能送及斷線清除、不存取資料庫。
- JavaScript node:test：**48 通過、0 失敗**（新增 6 項：表情圖層代號驗證、2 秒移除、位置範圍、同時 20 個上限與 clear；觀眾頁按鈕啟用／停用與送出；觀眾頁與主播頁顯示及停播清除）。
- `pip check` 通過。
- 使用者本機人工驗收：開播前表情按鈕停用；表情同時出現在主播與觀眾頁；連按時有限流；停播後殘留表情清除。
- **尚未人工驗收：**第 5 節第 10 步中的同時顯示 20 個上限、兩位觀眾同時連按各自限流、手機版面、聊天室無紀錄；跨裝置／跨網路與 Azure。

`feature/latency-stats` 本機驗證（2026/11/11）：

- Python unittest：共 **120 項，117 通過、0 失敗／錯誤、3 跳過**（同上，選用 MySQL、Bash、Caddy）。本分支沒有修改後端或資料庫。
- JavaScript node:test：**42 通過、0 失敗**（新增 21 項：擷取預設與退回、位元率分配與 setParameters、jitterBufferTarget、getStats 解析與顯示、頁面 DOM id 與 template 一致）。
- `pip check` 通過。
- 使用者本機人工驗收（單一觀眾）：主播 720p 擷取正常；觀眾頁估計延遲約 30 ms、960×540、29 fps、2.45 Mbps、直連 UDP；按鈕與重新開播正常。
- **尚未人工驗收：**多觀眾實際位元率分配、鏡頭不支援 720p 時退回、碼表端到端延遲、跨網路與 TURN relay 判定。

GitHub 匯入前本機驗證（2026/11/10）：

- Python unittest：共 **120 項，117 通過、0 失敗／錯誤、3 跳過**。跳過項目為選用真實 MySQL、Bash 與 Caddy 原生檢查；不連正式資料庫。
- JavaScript node:test：**21 通過、0 失敗**；使用工具內建 Node runtime，測試不開啟實體鏡頭或麥克風。
- `pip check` 通過：`No broken requirements found.`
- Azure 停機前 B12 外部檢查：**34 通過、0 失敗**。本機私有紀錄為 `instance/deployment-checks/l12-b12-20261110-4497880897c2.json`，不提交 Git；不能據此推定完整影音邊界測試或重開機恢復通過。

Step 04 驗證紀錄（2026/11/9）：

- Python unittest：共 77 項，**76 通過、0 失敗／錯誤、1 跳過**。跳過的是真實 MySQL 整合；涵蓋帳號 15 項、帳號整合 8 項、資料層 20 項（含跳過）、聊天 12 項、骨架 5 項、WebRTC signaling 17 項。
- JavaScript node:test：**21 通過、0 失敗**（PeerSession 9、影音頁控制器 6、帳號聊天室前端 6）；透過工具內建 Node runtime 執行，沒有安裝全機 Node.js。
- `pip check`：`No broken requirements found.`
- 本機 HTTP：首頁、帳號頁、觀眾頁、health、ICE、主要靜態檔正常；訪客 `/broadcast`、`/chat` 回 302 導向登入。
- 實際 Socket.IO HTTP polling 連線：訪客可加入觀眾、不能開播、不能連入聊天室。這是傳輸／權限檢查，不是影音裝置驗收。
- 原 SQLite 遷移前後均為 3 則訊息，四個既有欄位的 SHA-256 摘要一致，`integrity_check` 正常，沒有建立測試帳號或寫入測試訊息到本機資料庫。核對記錄在 `instance/backups/step04-migration-verification.json`。
- 初次測試發現測試程式未關閉 SQLite 連線，造成 Windows 暫存檔清理錯誤；已修正並完整重跑，以上為修正後結果。
- **當時仍待人工驗收：**新版帳號／聊天室／影音回歸；Step 03 靜音、關鏡頭、斷線重連；真實 MySQL 服務及跨網路測試。後續已確認項目以文件開頭的最新狀態表為準。

歷史紀錄：Step 02 Python 16 項通過；Step 03 Python 33 項與 JavaScript 15 項通過，0 失敗。這些是當時程式版本的自動測試，不是目前版本的人工驗收。

## 8. Step 05 部署材料與已完成紀錄

完整遠端操作步驟、NSG 規則、資料遷移、更新與回滾請閱讀 [deploy/DEPLOY.md](deploy/DEPLOY.md) 與 [L12 清單](deploy/L12-CHECKLIST.md)。L12 已完成 B1～B11 及 B12 基本驗收，VM 現已由使用者停止並解除配置。這些文件保留原始新機流程供參考，**不得對既有 VM 重跑安裝、遷移或覆寫設定**；重新啟動、更新、回滾及未完成驗收須另確認範圍。

正式服務架構為 Caddy（TCP 80／443）→ Gunicorn（1 worker、100 threads，`127.0.0.1:5000`）→ Flask-SocketIO → 同機 loopback MySQL。正式入口為 `deploy.wsgi:create_application()`，包含單一代理的 HTTPS scheme 處理。Gunicorn 是 Ubuntu 專用依賴，不安裝到目前 Windows 環境，不使用 Werkzeug 開發伺服器上線。

本機可安全執行的準備命令：

```powershell
.\.venv\Scripts\python.exe -m unittest discover -s tests -v
.\.venv\Scripts\python.exe -m deploy.check_config --env-file deploy/.env.example --json
.\.venv\Scripts\python.exe -m deploy.migrate_sqlite_to_mysql --source instance/streamtogether.sqlite3
.\.venv\Scripts\python.exe -m deploy.package_release --output instance/backups/step05-release.zip
```

空白環境範本的檢查應回傳失敗，指出尚未填寫的網域、密鑰與資料庫密碼；這是預期的安全拒絕，不是上線成功。資料遷移工具沒有 `--apply` 時只讀取來源與列出筆數／摘要，不連線 MySQL。封裝工具使用固定清單，只包含程式及空白範本，不包含 `.env`、SQLite、備份、虛擬環境或 PDF；已有輸出會拒絕覆寫。

`setup.sh` 預設 `--plan`；`--apply` 是已確認新機的初始化工具，以 root 在 `/opt/streamtogether` 執行，只準備 Python／依賴及目錄，並非既有 L12 的更新命令。MySQL、Caddy 套件安裝和服務啟動由指南分開列出。NSG 原始規劃僅公開 TCP 80／443，SSH 限管理者 IP；MySQL、Gunicorn、Caddy 管理介面不公開。有效 NSG 尚待本輪另行複核。TURN 設定僅預留，不能將 HTTPS 通過當作跨網路影音已通過。

Step 05 準備階段歷史結果：Python **114 通過、0 失敗／錯誤、3 跳過**（共 117 項），JavaScript **21 通過、0 失敗**，`pip check` 通過。當時跳過項目是真實 MySQL、Bash、Caddy 原生檢查；後續 Caddy／systemd 實機及基本影音／聊天驗收見文件開頭，最新本機測試見第 7 節。

## 9. Git 保護與主要檔案

`.gitignore` 排除 `.env` 及其他私有環境檔、`.venv`、`instance/`、SQLite 主檔與 WAL／SHM／journal、資料備份、日誌及快取；只允許 `.env.example`。提交前必須確認沒有忽略檔已被追蹤：

```powershell
git check-ignore -v .env .env.local .venv/Scripts/python.exe instance/streamtogether.sqlite3 instance/streamtogether.sqlite3-wal instance/streamtogether.sqlite3-shm instance/backups/example.sqlite3 sample.db
git status --short --untracked-files=all
git ls-files --cached --ignored --exclude-standard
```

第一個命令應列出忽略規則，最後一個應沒有輸出；`git status` 不應列出真實密鑰、資料庫或虛擬環境。`.gitignore` 不能移除已在歷史裡的憑證，若查出歷史含機密，停止發布，先規劃憑證撤銷／輪替及歷史處理，不刪除本機資料，也不自行改寫歷史。組員新機請安裝 [Git for Windows](https://git-scm.com/install/windows)；本機檢查工具若位於被忽略的 `instance/tools/`，不隨專案提交，其他組員不應依賴該路徑。

專案已匯入名為 `StreamTogether` 的 **Private Repository**。每項功能從最新 main 建立自己的分支，經 Pull Request 審查後合併，流程見 [CONTRIBUTING.md](CONTRIBUTING.md)；**Push 前必須先列出提交檔案及安全檢查結果，取得使用者確認**。不使用 force push，不在 Git remote URL、命令或文件放入存取權杖。GitHub 登入與授權透過官方登入流程完成，不提供密碼或權杖給 AI。

```text
streamtogether/
├── app.py                       Flask 工廠、設定、頁面、ICE、health
├── auth.py                      註冊／登入／登出、CSRF、session 權限
├── database.py                  SQLite／MySQL 資料層與非破壞性遷移
├── chat.py                      聊天室（訪客唯讀）、輸入驗證、每帳號限流、名字顏色與主播徽章代號、即時事件與彈幕廣播
├── webrtc.py                    主播權限、逐觀眾 signaling、直播標題、觀看人數、登出清理
├── gifts.py                     禮物目錄（伺服器價格）、送禮交易（含斗內留言）、每日領點與廣播
├── latency.py                   一鍵延遲測試：時鐘校正、主播權限、限流與標記轉發（見 LATENCY-TEST.md）
├── quality.py                   觀眾自選畫質：觀眾身分、主播回報、限流與轉發（見 VIEWER-QUALITY.md）
├── live_info.py                 直播中改標題（主播權限與限流）、首頁直播卡片的公開資料（見 LIVE-INFO.md）
├── thumbnail.py                 首頁直播縮圖：主播權限、JPEG 檢查與移除中繼資料、限流（見 PINNED-THUMBNAIL.md）
├── TWITCH-UI.md                 聊天室徽章與名字顏色、禮物特效、劇場模式的說明與人工驗收
├── LIVE-INFO.md                 表情選單、@提及、直播資訊列、首頁直播卡片的說明與人工驗收
├── PINNED-THUMBNAIL.md          置頂訊息、首頁直播縮圖的說明與人工驗收
├── schema.sql                   SQLite users／auth_sessions／messages／gift_transactions／daily_point_claims
├── schema.mysql.sql             MySQL 對應結構
├── templates/                   原頁面、帳號頁面及共用聊天／帳號導覽
├── static/css/                  style、chat、media、auth
├── static/js/                   app、home（首頁直播卡片）、chat、chat-compose（表情選單與 @提及）、live-info（已直播時間與資訊列格式）、broadcast、watch、webrtc-common、gifts（禮物特效佇列與主播斗內大卡片）、danmaku、theater（觀眾頁劇場模式）、studio-effects（濾鏡含 iPhone 相容模式、背景音樂與螢幕分享）、speech（斗內語音）、interactions（投票與留言管理）、latency-test（延遲測試標記與計算）、viewer-quality（觀眾自選畫質的數值與說明）、thumbnail（首頁縮圖的縮小、壓縮與模式）
├── static/vendor/               Socket.IO 固定版本、授權及來源
├── tests/                       帳號、資料、聊天、影音、禮物、領點、首頁與 JS 模擬測試
├── deploy/DEPLOY.md             Step 05 SSH、Ubuntu、HTTPS、資料遷移與回滾指南；第 14 節禮物升級、第 15 節領點與斗內留言升級
├── deploy/                      正式入口、設定範本、檢查／備份／封裝／遷移工具（含 migrate_gifts／rollback_gifts、migrate_points_superchat／rollback_points_superchat）
├── requirements.txt
├── .env.example
├── .gitignore
├── AGENTS.md
├── CLAUDE.md                     Claude 協作入口與驗收界線
├── CONTRIBUTING.md              三人分支、PR 與安全協作流程
└── README.md
```

`.env`、`.venv/`、`instance/`、`logs/` 與快取只存在本機，不列入版本控制。

## 官方參考

- [Flask session](https://flask.palletsprojects.com/en/stable/quickstart/#sessions)
- [Werkzeug 密碼雜湊](https://werkzeug.palletsprojects.com/en/stable/utils/#module-werkzeug.security)
- [Flask-SocketIO 的 session 副本行為](https://flask-socketio.readthedocs.io/en/latest/implementation_notes.html)
- [PyMySQL 連線設定](https://pymysql.readthedocs.io/en/latest/modules/connections.html)
- [SQLite 一致性備份介面](https://www.sqlite.org/backup.html)
- [getUserMedia](https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getUserMedia)
- [MediaStreamTrack.enabled](https://developer.mozilla.org/en-US/docs/Web/API/MediaStreamTrack/enabled)
