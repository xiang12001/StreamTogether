# 即時字幕（#26）

在分支 `feature/26-live-captions` 開發（Draft PR #38）。
- **不改資料庫結構、不需要遷移**；字幕不存檔。
- 沒有部署或連線 Azure，也沒有動正式 MySQL。
- 自動測試已通過（見「測試」）。**實際語音辨識、麥克風、Chrome／Edge 的差異、多房間與跨網路都尚未人工驗收**，步驟見最後一節。

主播說話時，主播頁用瀏覽器的語音辨識轉成文字，經伺服器轉送給同一頻道的觀眾；觀看頁把字幕疊在影片底部。

## 1. 使用方式

### 主播（主播後台左欄的「即時字幕」區塊，按標題展開）
- **只有直播中才能按「開始字幕」**。按下後瀏覽器可能詢問麥克風權限。
- **辨識語言**：中文（台灣）或 English，直播中也可以切換，切換後重新開始辨識。
- **狀態列**說明目前的情況：
  - 裝置端辨識（語音不離開這台電腦），或雲端辨識（語音送到瀏覽器的語音服務）。
  - 麥克風靜音中、正在重試，或權限被拒、找不到麥克風等錯誤。
- **「目前字幕」**顯示最後一則送出的字幕。
- **「清除字幕」**立即清掉觀眾頁上的字幕。
- **麥克風靜音時字幕暫停**，取消靜音後自動恢復。靜音期間不辨識，也不送出任何文字。
- **停止直播、裝置中斷、網站連線中斷或離開頁面時**，字幕自動停止，並清除觀眾頁的字幕。
- 不支援語音辨識的瀏覽器（例如 Firefox）停用按鈕，並說明需要電腦版 Chrome 或 Edge。

### 觀眾（觀看頁）
- 字幕在影片底部置中，最多兩行：上一句已確定的句子，加上目前還在辨識的文字（稍淡）。
- 最後一次更新 5 秒後淡出。
- 聊天室上方的「字幕：開／關」可以關閉字幕。
  - 選擇記在這個瀏覽器（localStorage，預設開啟）；無痕視窗或封鎖網站資料時預設開啟、不記住。
- 換場、停播或網站連線中斷時清除字幕。
- 劇場模式正常顯示；**原生全螢幕看不到字幕**（與彈幕相同，見「限制」）。

## 2. 設計與資料流

```
主播說話
  → 主播瀏覽器的 SpeechRecognition（continuous＋interimResults）
  → captions.js：暫時文字最多每 250 ms 一則，確定的句子立即送出
  → Socket.IO caption:send {stream_id, seq, text, final}（/webrtc namespace）
  → captions.py：驗證、確認是目前的主播、限流（只轉送，不存檔）
  → caption:show 給同一頻道的其他連線（不送回主播）
  → 觀看頁的 CaptionOverlay 以 textContent 顯示
```

- **伺服器 `captions.py`**：
  - 比照 `live_info.py` 的 `set_title`／`is_current_host`。
  - 主播條件：目前開播的主播的**這條連線、這次登入、這個帳號、這一場直播**。
  - 查登入在鎖外完成；鎖內核對主播並送出 `caption:show`，停播之後不會再送出這一場的字幕。
- **限流**：
  - 每次登入任意 10 秒內最多 60 則，通過主播檢查才計數，觀眾與其他連線無法耗盡主播的額度。
  - 多房間另有 `rooms.py` 的外層每連線上限：`caption:send` 同為 10 秒 60 則。
  - **`caption:send` 不列入 `RoomSocketIO.WRITES`**：`WRITES` 的帳號寫入額度是每個事件 10 秒 20 次，會比字幕的 60 則先擋下；暫時文字每秒最多 4 則，連續說話約 5 秒就會被限流。登入與主播身分已由主播檢查保證。
- **前端 `static/js/captions.js`**：
  - 不 import 其他模組，測試直接載入。
  - `captionSupport`：判斷能不能用 `SpeechRecognition`（或 `webkitSpeechRecognition`）。
  - `CaptionRecognizer`：包裝辨識引擎（之後可以換成其他引擎）。
    - 開始前，若瀏覽器有 `SpeechRecognition.available`，先查詢 `{langs: [語言], processLocally: true}`：回答 `available` 就設 `processLocally = true`，在裝置端辨識；否則用雲端辨識，並在狀態列說明。**不自動下載語言包。**
    - 確定的句子立即回報；暫時文字最多每 250 ms 回報一次，期間只保留最新的文字。
    - 辨識結束時，仍在執行就自動重新開始。
    - 錯誤時的處理見下表。
  - `CaptionSender`：
    - seq 從目前時間（毫秒）開始遞增。
    - 暫時文字只送最後 120 字，定稿最多 200 字。
    - 沒有文字或未開播時不送。
  - `CaptionOverlay`：
    - 只顯示目前這一場；一律以 textContent 顯示。
    - 最多兩行；最後一次更新 5 秒後淡出。
    - 伺服器以多執行緒處理事件，訊息順序偶爾會換：晚到的舊暫時文字直接丟掉，晚到的定稿只補上定稿那一行。
  - `StudioCaptions`：主播頁的字幕區塊。

| 辨識錯誤 | 處理 |
|---|---|
| `not-allowed`、`service-not-allowed` | 停止，狀態列顯示「麥克風或語音辨識權限被拒」 |
| `audio-capture` | 停止，顯示「找不到麥克風」 |
| `language-not-supported` | 停止，顯示所選語言不支援 |
| `network` 與其他錯誤 | 退避後重試：250 ms 起逐次加倍，最多 5 秒；收到辨識結果後重設 |
| `no-speech`、`aborted` | 直接重新開始 |

- **防止一直重啟**：辨識啟動後 1 秒內就結束、而且沒有任何結果時，也改用退避。例如同一個帳號開了兩個主播分頁都在辨識、互相中斷。
- **頁面掛勾**：
  - `watch.js`、`broadcast.js` **不 import `captions.js`**，也不新增 `getElementById`。
  - 原因：`tests/test_media_pages.mjs` 以 data URL 載入這兩個頁面程式，只改寫既有的 import，假 DOM 也只認得固定的 id；新增 import 或 id 會讓整份測試失敗。
  - 作法：template 在頁面程式之前另外載入 `captions.js`，由它自己找字幕的 DOM，建立 `globalThis.StreamTogetherCaptions`；頁面程式只經這個掛勾轉交事件，比照 `chat-compose.js` 與 `chat.js`。沒載入時頁面照常運作。
  - 觀看頁（`watch.js`）：`caption:show` 交給 `show`；`stream:state` 換場或停播時呼叫 `setStream`；`disconnect` 與 `pagehide` 時呼叫 `setStream(null)`。
  - 主播頁（`broadcast.js`）：`updateControls` 呼叫 `sync({socket, streamId, micEnabled})`，`streamId` 只有自己正在直播時才有值；`pagehide` 時先 `stop()` 再停播。
  - 停播與釋放裝置時，`updateControls` 也會呼叫 `sync`，字幕模組因此停止並送出清除（用剛結束的那一場的 `stream_id`）。

## 3. 事件格式

### `caption:send`（主播 → 伺服器，`/webrtc`）

```json
{"stream_id": "目前這一場的 stream_id", "seq": 1800000000001, "text": "大家好", "final": false}
```

| 欄位 | 規則 |
|---|---|
| `stream_id` | 字串，1～128 字，與其他直播事件相同；必須是目前這一場 |
| `seq` | 非負整數，最大 2^53 − 1（JavaScript 能精確表示的最大整數） |
| `final` | 布林：`false` 是還在辨識的暫時文字，`true` 是確定的句子 |
| `text` | 字串。去除控制字元（換行、Tab 等當成空白）、連續空白壓成一個後最多 200 字（Unicode code point）；整理前超過 1000 字直接拒絕。**空字串必須搭配 `final: true`，代表清除字幕。** HTML 不處理，觀看頁一律當作文字顯示 |

ACK：
- 成功：`{"ok": true}`。
- 失敗：`{"ok": false, "code": ..., "error": "中文說明"}`，`code` 如下：

| `code` | 情況 |
|---|---|
| `INVALID_INPUT` | 格式錯誤、太長、暫時文字是空白 |
| `HOST_REQUIRED` | 不是目前主播的這條連線／這次登入、場次不符、沒開播或已停播 |
| `RATE_LIMITED` | 超過每次登入 10 秒 60 則；多房間另有每連線 10 秒 60 則 |
| `STORAGE_ERROR` | 暫時無法驗證登入 |

格式檢查在主播檢查之前；被拒絕的請求都不轉送。

### `caption:show`（伺服器 → 同一頻道的其他連線）
- 欄位與 `caption:send` 相同的四個，`text` 是伺服器整理過的版本；多出來的欄位不轉送。
- 不送回主播的連線。
- 單房間時給 `/webrtc` 的其他連線；多房間時只給同一頻道的連線。

## 4. 隱私
- 字幕使用**瀏覽器的語音辨識**：
  - 雲端辨識時，Chrome 會把語音送到 Google、Edge 送到微軟處理。
  - 裝置端辨識（`processLocally`）不外送；瀏覽器回答 `available` 時才使用。
  - 主播頁固定顯示這段提示，由主播主動按「開始字幕」才開始。
- **字幕不會存檔**：
  - 伺服器只轉送，不寫資料庫、不寫日誌。
  - 記憶體裡只有限流用的時間紀錄，沒有字幕內容。
  - 測試會確認資料庫結構不變，暫存資料夾的所有檔案裡也找不到送出的字幕。
- **麥克風靜音時不辨識**，靜音前排隊中的暫時文字也不送出。
- **唱歌時建議關閉字幕**：辨識結果差，也會讓觀眾分心。

## 5. 程式位置

| 檔案 | 內容 |
|---|---|
| `captions.py` | `caption:send` 的驗證、主播檢查、限流與 `caption:show` 轉送；`CaptionState`（限流器） |
| `app.py` | 註冊 `register_caption_handlers` |
| `rooms.py` | `LIMITS` 的 `"caption:send": (60, 10)`（放在最後一行，降低和 PR #36 的衝突）；每個頻道一份 `CaptionState` |
| `static/js/captions.js` | 辨識、節流、送出、觀眾端圖層、主播頁字幕區塊與頁面掛勾 |
| `static/css/captions.css` | 字幕圖層、開關與主播頁字幕區塊的樣式。獨立成新檔，減少和演出模式修改 `media.css` 時的衝突 |
| `templates/watch.html` | `#caption-layer`（`aria-live="polite"`）、`#caption-toggle`；在 `watch.js` 之前載入 `captions.js` |
| `templates/broadcast.html` | `#caption-panel` 字幕區塊與隱私提示；在 `broadcast.js` 之前載入 `captions.js` |
| `static/js/watch.js`、`static/js/broadcast.js` | 只有幾行 `globalThis.StreamTogetherCaptions?.…` 掛勾 |
| `deploy/package_release.py` | 新檔案加進封裝清單（`CAPTIONS.md` 只在開發封裝） |
| `tests/test_captions.py` | 伺服器事件（單房間與多房間各跑一次）與頁面測試 |
| `tests/test_captions_client.mjs` | 前端模組測試（假的辨識引擎、計時器與 DOM） |

## 6. 限制
- **字幕大約比影像晚 1 秒**：瀏覽器要聽到一段話才會給出暫時文字，確定的句子要等停頓之後。
- **唱歌、背景音樂大聲時辨識很差**；專有名詞、人名、中英夾雜容易辨識錯。
- **原生全螢幕看不到字幕**：瀏覽器的影片全螢幕只顯示 `<video>`，看不到疊在上面的 DOM 圖層（與彈幕、表情、禮物特效相同）。要放大看請用劇場模式。
- **只支援有語音辨識的瀏覽器**：電腦版 Chrome、Edge。Firefox 沒有；Safari 與手機的行為未驗收。
- **需要 HTTPS 或 localhost**（瀏覽器取得麥克風的條件，與開播相同）。
- **辨識自己開啟系統預設的麥克風**，不經過直播的混音：
  - 用喇叭播放背景音樂或斗內語音時，辨識也可能收進去，主播宜戴耳機。
  - 主播頁的「麥克風音量」滑桿不影響辨識。
- 每則字幕都會查一次登入（資料庫讀取），與其他主播事件相同；暫時文字最快每秒 4 則。
- **seq 從主播頁的目前時間（毫秒）開始遞增**，觀看頁用它丟掉晚到的舊訊息，換場時從頭計算。主播電腦的時鐘若在同一場內往回調，觀看頁可能把新的字幕當成舊的，直到換場。
- **與 PR #36 的測試交互作用**：
  - PR #36 的 `tests/test_webrtc_stability.py` 中，`test_outer_per_connection_limits_are_raised_only_for_signaling` 逐項比對 `LIMITS` 裡 signaling 以外的事件。
  - PR #36 先合併（`97dd4d3`）；本 PR 合併 main 後，已在這個測試的預期字典補上 `"caption:send": (60, 10)`。
  - `rooms.py` 本身沒有衝突：本 PR 改 `LIMITS` 的最後一行，PR #36 改第一行。

## 7. 測試

在 repo 根目錄執行（Windows PowerShell）：

```powershell
$env:STREAMTOGETHER_TEST_MYSQL = '0'
$env:MULTIROOM_ENABLED = '0'
.\.venv\Scripts\python.exe -m unittest tests.test_captions -v
node --test tests/test_captions_client.mjs
# 完整回歸
.\.venv\Scripts\python.exe -m unittest discover -s tests -v
$files = Get-ChildItem tests -Filter *.mjs | ForEach-Object { "tests/$($_.Name)" }
node --test $files
```

- `tests/test_captions.py`（23 個）：
  - 以下情境在單房間與多房間各跑一次：
    - 同頻道觀眾收到、主播自己收不到。
    - 訪客、觀眾、同登入的另一分頁、同帳號的另一次登入、錯誤場次、沒開播、停播後、登出後一律被拒。
    - 文字整理與 200 字上限、空字串只能清除、格式錯誤被拒。
    - 第 61 則被拒，而且觀眾的請求不占主播的額度。
    - 不碰資料庫。
  - 多房間另外測：A 頻道的字幕不會到 B 頻道、每個頻道各自的狀態與外層上限。
  - 頁面：字幕圖層、開關、字幕區塊與隱私提示、載入順序、封裝清單。
- `tests/test_captions_client.mjs`（22 個）：
  - 支援偵測、裝置端／雲端的選擇、暫時文字節流。
  - 自動重啟與退避、各種錯誤、pause／resume／stop。
  - seq 與長度。
  - 觀眾端圖層：兩行、淡出、順序、暫時文字更新時不重寫定稿那一行（aria-live 不重念）、開關記憶、localStorage 丟出例外。
  - 主播頁區塊、頁面掛勾，以及 captions.js 用到的 id 都在 template。

結果：
- 環境：Windows 11、Python 3.14.5、Node.js 26.13.1。
- Python 以 `STREAMTOGETHER_TEST_MYSQL=0`、`MULTIROOM_ENABLED=0` 執行；多房間測試在測試內明確啟用。

| 項目 | 測試數 | PASS | FAIL | ERROR | SKIP |
|---|---|---|---|---|---|
| Python 修改前基準（a7c16da） | 488 | 483 | 0 | 0 | 5 |
| Python 修改後 | 511 | 506 | 0 | 0 | 5 |
| JS 修改前基準（17 個檔案） | 297 | 297 | 0 | 0 | 0 |
| JS 修改後（18 個檔案） | 319 | 319 | 0 | 0 | 0 |
| Python 合併 main（含 PR #36）後 | 532 | 527 | 0 | 0 | 5 |
| JS 合併 main（含 PR #36）後（19 個檔案） | 325 | 325 | 0 | 0 | 0 |

- 最後兩列在另一台電腦執行：Windows 11、Python 3.14.7、Node.js 26.13.0。
- 新測試在實作前：
  - `tests/test_captions.py`：23 個全部失敗（22 FAIL、1 ERROR）。
  - `tests/test_captions_client.mjs`：找不到 `static/js/captions.js`，整個檔案載入失敗。
- 5 個 SKIP 都是環境條件：3 個需要獨立的 MySQL 測試服務，2 個需要 Bash／Caddy 原生工具。修改前後相同。
- 合併 main 之前沒有修改任何既有測試；合併後只在 PR #36 的 `tests/test_webrtc_stability.py` 補上 `caption:send` 的預期值（見第 6 節）。

## 8. 人工驗收步驟

**準備**：
1. 依 README 在本機以 SQLite 啟動網站。
2. 主播用電腦版 Chrome 開 `http://127.0.0.1:5000/broadcast` 並登入。
3. 觀眾用另一個瀏覽器（或 Chrome 的另一個設定檔）開 `/watch`。
4. 主播戴耳機。

**收集字幕的方法**：
1. 主播頁按 F12 → Network → 選 WS 的 socket.io 連線 → Messages。
2. 篩選 `caption:send`，`final` 為 `true` 的 `text` 依序接起來，就是送出的完整字幕。

每一步記錄日期、瀏覽器版本、電腦與網路。

1. **Chrome、zh-TW、1 分鐘講稿**：
   - 開播、按「開始字幕」，以正常速度念一段約 1 分鐘的講稿（約 250～300 字，含一兩個專有名詞與英文單字）。
   - 觀看頁應在約 1 秒內出現字幕，最多兩行，停頓後 5 秒淡出。
   - 把收集到的字幕和講稿逐字比對，計算字錯率：（替換字數＋刪除字數＋插入字數）÷ 講稿字數。不計標點。
2. **Edge 重複一次**：同一份講稿、同一支麥克風，同樣計算字錯率，並記錄 Edge 的狀態列顯示裝置端還是雲端。
3. **裝置端辨識**：記錄 Chrome 與 Edge 的狀態列顯示「裝置端」還是「雲端」。
   - 本功能不自動下載語言包。若要測裝置端，先在瀏覽器設定自行安裝語言包，記錄版本與步驟。
4. **麥克風靜音**：
   - 字幕進行中按「麥克風靜音」：狀態列顯示字幕暫停，說話時觀看頁不再出現新字幕。
   - 取消靜音後，幾秒內恢復。
5. **停止直播**：
   - 字幕顯示中按「停止直播」，觀看頁的字幕立即消失。
   - 再開播時，按鈕回到「開始字幕」，需要重新按。
   - 另外測「離開主播頁（關分頁）」與「網站連線中斷」各一次。
6. **觀眾開關字幕**：
   - 觀看頁按「字幕：關」，之後不再顯示字幕。
   - 重新整理後仍是關閉；再按「字幕：開」恢復。
   - 確認劇場模式下字幕正常顯示、不擋住彈幕。
7. **多房間**：
   - 依 `MULTIROOM.md` 用隔離的 SQLite 開啟多房間，兩個帳號各自開播。
   - A 頻道開字幕，B 頻道的觀看頁收不到；B 頻道開字幕時，A 頻道也收不到。
8. **觀眾在不同網路**：
   - 觀眾改用手機熱點或另一個網路觀看，字幕與影像都正常。
   - 需要 HTTPS 環境，跨網路影音也依賴 TURN（#32）。

## 人工驗收紀錄

2026/11/25，林鼎翔，本機單房間，Chrome，戴耳機（依交接文件登錄；Chrome 版本、電腦與網路未記錄）。步驟編號對應第 8 節。

| 步驟 | 項目 | 結果 |
|---|---|---|
| 1 | 開始字幕、觀看頁顯示、約 5 秒淡出 | 通過 |
| 1 | 1 分鐘講稿錯字 | 未記錄 |
| 2 | Edge | 未記錄 |
| 3 | 辨識方式（裝置端或雲端） | 未記錄 |
| 4 | 麥克風靜音時字幕暫停 | 通過 |
| 4 | 取消靜音後恢復 | 未記錄 |
| 5 | 停止直播時字幕清除 | 通過 |
| 5 | 再開播時按鈕回到「開始字幕」、離開主播頁、網站連線中斷 | 未記錄 |
| 6 | 觀眾開關字幕、重新整理後記住 | 通過 |
| 6 | 劇場模式 | 通過 |
| 6 | 字幕不擋住彈幕 | 未記錄 |
| 7 | 多房間的頻道隔離 | 未驗收 |
| 8 | 觀眾在不同網路 | 未驗收 |
| — | 主播頁的「清除字幕」 | 通過 |
| — | 手機版面 | 未驗收 |

## 歌詞字幕（#46）

唱歌時語音辨識不準，改由主播自己送歌詞：在後台「歌詞字幕」貼上歌詞，用按鈕或方向鍵一行一行送出，觀眾在同一個字幕圖層看到。

- **沿用**即時字幕的送出（`caption:send`）、驗證、限流、觀眾端顯示與「字幕：開／關」，伺服器沒有修改；不需要語音辨識，不支援語音辨識的瀏覽器也能用。
- **不存檔**：歌詞只在主播這一頁的輸入框，不寫資料庫、不寫 localStorage，重新整理就沒有了。
- **歌詞優先**：歌詞顯示中，語音字幕繼續辨識但不送出；按「清除」後恢復。停止語音字幕不影響歌詞。
- 一行一句：空白行略過，LRC 的時間標記會去掉；太長的一句拆成觀眾畫面放得下的多行（約 36 個全形字）。最多 500 行。
- 「下一行」「上一行」「清除」「從頭開始」。清除只清觀眾的畫面，位置不變，間奏後按「下一行」繼續。
- 方向鍵：↓ → 下一行，↑ ← 上一行。只在「歌詞字幕」展開、勾選方向鍵、正在直播，而且沒有在輸入框打字時才攔截；按住不放不會連跳。
- 觀眾端 5 秒沒更新就淡出，所以顯示中每 3 秒重送同一行：唱得慢也不會消失，中途進來的觀眾也看得到。重送不會重寫畫面上的字，螢幕閱讀器不會重念。
- 按太快被限流時，約 0.8 秒後自動補送目前這一行。
- 停播、換場、斷線或按即時字幕的「清除字幕」時清掉；下一場從第一行開始。
- 程式：`static/js/lyrics.js`（歌詞整理與控制）、`static/js/captions.js` 的 `StudioCaptions`（共用同一個 seq 與優先規則）。測試：`tests/test_lyrics_client.mjs`。

人工驗收步驟寫在 PR。
