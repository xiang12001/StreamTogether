# StreamTogether 交接文件

寫給接手的組員。內容有：
- 目前做到哪裡
- 剩下哪些工作、各自重要不重要、要花多少時間，方便評估要不要做、怎麼做
- 怎麼開始

日期：2026-11-28。

**所有功能都已合併，但都還沒人工驗收。改程式之前，請先照 `docs/MANUAL-TEST.md` 做完第一批人工測試。**

## 1. 現況

### 1.1 數字
| 項目 | 數字 |
|---|---|
| main 最新 commit | `5a0b0ea`（PR #88 合併） |
| 合併的 PR | 46 個（另有 4 個開著，見下方） |
| 自動測試 | Python 781 個（5 個跳過：3 個需要 MySQL 測試庫、1 個需要 Bash、1 個需要 Caddy）；JS 547 個（43 個檔案） |
| 單房間／多房間 | 正式環境與 Demo 用單房間（`MULTIROOM_ENABLED=0`）。多房間的程式在 main，但預設關閉，而且只支援遷移過的 SQLite |
| 正式環境 | Azure VM 目前停止中。基本部署和 SQLite → MySQL 遷移已完成；之後新增資料表的升級，與 TURN（coturn），都還沒在 VM 上做 |

開著的 PR：
- #18、#19：多房間的隔離與聯合驗收
- #37：六角色測試
- #87：自動畫面加強，延遲超過上限，不合併

### 1.2 已合併、但還沒人工驗收的功能
11/26 以後合併的功能**全部還沒人工驗收**。測試步驟在 `docs/MANUAL-TEST.md`，括號是對應的人工測試節次。

| 功能 | PR | 人工測試 |
|---|---|---|
| WebRTC 訊號限流與 ICE 穩定 | #36 | （自動測試涵蓋；多房間一主播＋四觀眾沒驗收） |
| 即時字幕 | #38 | B11 |
| 介面改版：觀看頁、首頁、主播後台 | #44、#68、#79 | A1、A9、B13 |
| 演出模式 | #47 | A5 |
| 歌詞字幕 | #48 | A6 |
| 鏡頭小視窗 | #49 | B9 |
| TURN 中繼（程式部分） | #50 | C3（部署後） |
| 連麥 | #51 | B1、C2 |
| 連線品質儀表板 | #52 | B2、C7 |
| 觀看人數與本場統計 | #53 | B3 |
| 觀眾上限、壓力測試工具 | #54 | B4、C1 |
| 主播短暫斷線恢復 | #55、#75 | A10、B5、C4 |
| 聊天室禁言 | #56 | B6 |
| 點歌 | #58、#69 | B7 |
| 熱度列車 | #60 | B8 |
| 進階濾鏡 | #62 | A7、C6 |
| 音樂頻譜與自動避讓 | #64 | A4 |
| 手機切換前後鏡頭 | #66 | B10、C5 |
| 延遲優化：低延遲播放、畫面合成跟著影格 | #71 | A8、C8 |
| 直播分類 | #73 | A2、B12 |
| 聲音延遲優化 | #77 | A8、C8 |
| 直播延遲模式、起始位元率、編碼器依觀眾數、畫質徽章 | #81、#83 | A11、A12 |
| 不露臉直播（畫面來源） | #85 | A13 |
| 鏡頭調整 | #88 | A14 |
| Edge 完整流程（main 已有的功能） | — | B16 |

11/11～11/22 合併的 #1～#17（表情、禮物、聊天室、濾鏡、背景音樂、螢幕分享、延遲測試、自選畫質、置頂、縮圖等），部分 PR 說明有組員的人工驗收紀錄，細節見各 PR。第一批人工測試也會再走一次主要流程。

## 2. 第 2 段做了什麼
| 項目 | 做了什麼 | PR | 結果 |
|---|---|---|---|
| A 不露臉直播 | 「開始直播」上方加「畫面來源」：鏡頭／螢幕／螢幕＋我的鏡頭。選「螢幕」不開鏡頭；還沒選畫面或停止分享時送「畫面暫停中」的等待畫面；直播中三種來源都能切換，觀眾不斷線 | #85（`bf70b5d`） | 無頭 Chrome 實機 33／33，三種來源互換時觀眾只建立一次連線、沒有重新協商 |
| B1 自動畫面加強 | 偏暗時自動調亮度與對比、輕微降噪；鏡頭支援時直接調鏡頭 | #87（Draft，**沒合併**） | 經畫面處理時延遲多 12～15 ms，超過 5 ms 的上限（第一版用 blur 時多 43～63 ms） |
| B2 鏡頭調整 | 亮度、曝光、白平衡滑桿，調的是鏡頭本身的設定，不增加延遲 | #88（`5a0b0ea`） | 無頭 Chrome 實機 6／6 |
| C 穩定性加強（**分支 `feature/stability`，已 push、還沒合併**） | 觀眾自動重連不再兩次就放棄、連線中斷的提示改成「會自動重試」；停播原因寫進伺服器日誌；Demo 安全模式 `DEMO_SAFE_MODE`；60 分鐘長時間測試、自動恢復、極端負載、Chrome／Edge 相容性 | 沒有 PR（`ba56739`） | 自動恢復 5 種情況都會自己接回（4～12 秒）；極端負載 3 輪沒有停播；Chrome、Edge 完整流程 12／12；60 分鐘測試沒做完。細節見 `docs/reports/stability-report.md` |
| C6、C7、D、E | 沒做，見第 3 節 | — | — |


## 3. 剩下的工作

重要性是對 12/14 Demo（1 主播、1 觀眾、兩台電腦在不同網路、要唱歌、助教用碼表量延遲）而言：
- **必做**：不做 Demo 可能失敗或扣分。
- **建議**：做了 Demo 比較穩、評分比較好。
- **可不做**：Demo 用不到。

工作量：小＝半天內（≤ 4 小時）、中＝1～2 天（4～12 小時）、大＝3 天以上（12 小時以上）。時數都含寫測試、PR 與自我檢查，不含人工驗收。

### 3.1 D4 正式環境相容性檢查（必做）
- **要做什麼**：
  - 核對正式 VM 的 Python 版本和程式用到的語法、套件是否相容。
  - 檢查 MySQL 路徑的交易，特別是新加的寫入：點歌扣點與退點、禮物、領點。
  - 確認 Caddy 轉發 WebSocket，正式環境的 Socket.IO 走 WebSocket、不是 long-polling。
  - 確認靜態檔有快取和壓縮，更新後不會讀到舊檔。
- **已先查過的**：
  - Ubuntu 24.04 內建 Python 3.12，本機開發用 3.14。
  - 程式裡沒有用到 3.13 以後才有的語法：沒有 `type X =`、`copy.replace`、`warnings.deprecated`、`except*`。
  - f-string 裡也沒有 3.12 才允許的同種引號巢狀。
  - 要在 VM 上實際跑一次測試確認。
- **重要性：必做**。本機測試全部用 SQLite，MySQL 的路徑只有 3 個自動測試，而且預設跳過；點歌（#57）、熱度列車等新功能都沒有在 MySQL 上跑過。如果 WebSocket 退回 long-polling，訊號會變慢。
- **工作量**：中，約 6～8 小時。其中在 VM 上用測試用 MySQL 跑 `STREAMTOGETHER_TEST_MYSQL=1` 約 1 小時，要負責 Azure 的組員做。
- **相關**：
  - `database.py`、`songs.py`、`gifts.py`
  - `deploy/DEPLOY.md` 第 6～9、14～17 節
  - `deploy/Caddyfile`
  - `tests/test_database.py`、`tests/test_gifts.py`、`tests/test_points_superchat.py`：裡面 3 個 MySQL 測試預設跳過
- **風險**：不能用正式資料庫測。要另外建一個測試用的 MySQL database，由負責 Azure 的組員決定。

### 3.2 D5 部署後煙霧測試腳本（建議）
- **要做什麼**：給一個網址，用無頭 Chrome 加假鏡頭自動跑「註冊 → 登入 → 開播 → 另一個視窗觀看 → 聊天 → 停播」，回報每一步通過與否和延遲。
- **重要性：建議**。部署清單已經寫成手動步驟，約 5 分鐘。腳本的好處是彩排前每次部署都能快速確認。
- **工作量**：中，約 4～6 小時。可以從交接資料裡的無頭 Chrome 驗證工具（`verify\lib.mjs`）改寫。
- **相關**：「【部署】Azure 上線清單」issue 的手動步驟。
- **風險**：
  - 腳本會在正式站註冊測試帳號：要約定帳號命名，測完要不要刪也要先決定。
  - Node.js 和 Chrome 要裝在執行腳本的電腦上。

### 3.3 D6 GitHub Actions 自動測試（建議）
- **要做什麼**：每次 push 與 PR 自動跑 Python 和 JS 測試。不放秘密；MySQL、Caddy、Bash 相關的測試照現在的方式跳過。CONTRIBUTING.md 說明怎麼看結果。
- **重要性：建議**。功能凍結後只修 bug，有 CI 可以避免修 A 壞 B。
- **工作量**：小，約 2～3 小時。
- **相關**：`CONTRIBUTING.md` 的測試命令、`requirements.txt`。
- **風險**：
  - Private repo 的 Actions 用量有額度，Python 一次約 4 分鐘。
  - 有 5 個測試依賴環境，在 CI 也會跳過。

### 3.4 D1 裝置錯誤提示與裝置選擇（建議）
- **要做什麼**：
  - 鏡頭被其他程式占用、權限被拒、被拔掉、找不到時，給清楚的說明。現在已有基本訊息，例如「無法讀取攝影機或麥克風；請關閉可能占用裝置的其他軟體」。
  - 開播前可以選鏡頭、麥克風、喇叭（喇叭用 `setSinkId`，不支援就隱藏），避開虛擬裝置；直播中用 `replaceTrack` 切換；記住上次的選擇。
  - 開播前可以預覽畫面，並顯示麥克風音量表。
- **重要性：建議**。Demo 用筆電內建鏡頭和麥克風，通常不用選。但如果電腦裝了虛擬攝影機或虛擬麥克風（OBS、Teams、NVIDIA Broadcast 等），瀏覽器可能預設抓到它。目前沒有選擇介面，只能在 Chrome 網站設定裡改。
- **工作量**：中，約 8～10 小時。
- **相關**：
  - `static/js/webrtc-common.js`：`captureMedia`、`mediaErrorMessage`
  - `static/js/camera-switch.js`：已有鏡頭列舉與切換，可以沿用
  - `static/js/stream-source.js`：開播前的擷取掛勾
- **風險**：
  - 改到開播流程。`tests/test_media_pages.mjs` 固定了預設值，那是 Codex 的檔案，不能改，要用掛勾模組的方式做。
  - 人工驗收要真的拔插裝置。

### 3.5 D2 唱歌防爆音（建議，先量再決定）
- **要做什麼**：
  - 開播後顯示即時輸入音量，太大聲時提醒。
  - 演出模式加「防爆音」限制器。
  - 先量延遲：限制器要讓聲音經過 Web Audio 混音器，實測混音器會多約 20 ms（latency-report 第 10 節）。所以要讓主播自己選要不要開；預設值等組員用內建麥克風試過再決定。
- **重要性：建議**。Demo 要唱歌，筆電內建麥克風離嘴巴近時容易爆音。但限制器會增加延遲，和「碼表量延遲」衝突。
- **工作量**：中，約 6～8 小時，含量測。
- **相關**：
  - `static/js/performance.js`：演出模式
  - `static/js/studio-effects.js`：`AudioMixer`
  - `static/js/music-extras.js`：已有音量偵測
- **風險**：
  - 延遲多約 20 ms。
  - 限制器的參數要用真麥克風調。

### 3.6 D3 安全檢查（建議）
- **要做什麼**：
  - 伺服器與前端所有輸入的長度上限與跳脫，逐一核對。
  - 表單的 CSRF。
  - Session cookie 的 HttpOnly、SameSite，HTTPS 時加 Secure。
  - 全站加 `Content-Security-Policy`、`X-Content-Type-Options` 等基本標頭，而且不能弄壞功能。
  - 寫一份檢查報告。
- **現況**：
  - 已有：註冊、登入、登出的 CSRF；cookie 的 HttpOnly 與 SameSite=Lax；HTTPS 時可設 `SESSION_COOKIE_SECURE=1`。
  - Caddy 已加 `X-Content-Type-Options`、`Referrer-Policy`。
  - 各功能都有長度上限與伺服器端驗證，聊天 200 字、標題 40 字等。
  - **沒有全站 CSP，也沒有完整的檢查報告。**
- **重要性：建議**。評分沒有直接列安全，但助教可能問。
- **工作量**：中，約 6～8 小時。CSP 要把每一頁的 inline script、WebRTC、blob、worker 都試過。
- **相關**：`app.py`（`after_request`）、`deploy/Caddyfile`、`auth.py`、各模組的 `clean_text`。
- **風險**：CSP 太嚴會讓功能壞掉，例如 Worker 的 blob URL、canvas、AudioWorklet。要在功能凍結前留時間全面回歸。

### 3.7 D7 前端錯誤紀錄與「下載本場數據」（可不做）
- **要做什麼**：
  - 全站用 `window.onerror`、`unhandledrejection` 接住錯誤：Console 顯示細節、畫面顯示不擋操作的短提示；另外做一個限流、不含個資、可用環境變數關掉的伺服器紀錄端點。
  - 主播後台加「下載本場數據」（JSON 或 CSV，只在瀏覽器產生）：每位觀眾的延遲、解析度、幀率、掉包、觀看人數變化、延遲測試結果。
- **重要性：可不做**。Demo 當天現場看主播頁與 Console 即可。下載數據對期末文件有幫助，但儀表板與延遲測試已經顯示同樣的資料。
- **工作量**：中，約 8 小時。
- **相關**：`static/js/connection-dashboard.js`、`static/js/stats-report.js`、`connection_stats.py`。
- **風險**：錯誤紀錄端點是新的寫入入口，要限流、限長度、不記個資。

### 3.8 D8 404／500 頁、頁面標題、favicon、分享預覽（可不做）
- **要做什麼**：做有樣式的 404 和 500 頁；每頁加標題、favicon，以及 Open Graph 預覽資訊。
- **重要性：可不做**。對 UI/UX 評分有一點幫助，但 Demo 流程碰不到。
- **工作量**：小，約 2～3 小時。
- **相關**：`templates/`、`app.py`（errorhandler）、`static/`。
- **風險**：低。

### 3.9 C6 開播前連線自我檢查頁 /check（建議）
- **要做什麼**：一個不用登入、不收集資料的 `/check` 頁，按一下逐項檢查，每項顯示綠、黃、紅燈：
  - HTTPS、瀏覽器版本、影音播放、H.264
  - 伺服器連線與時差、WebSocket
  - STUN／TURN 候選位址、TURN 中繼能不能連、UDP 或 TCP
  - 來回時間、大概的頻寬
- **現況：已寫好一半，在分支 `feature/self-check`**，沒有 PR、沒有合併：
  - 已寫好：`check.py`（伺服器時間、下載和上傳測試、全站限流）、`static/js/check.js`、`templates/check.html`、`static/css/check.css`、兩個測試檔。
  - **還沒做**：`app.py` 還沒註冊 blueprint；封裝清單（`deploy/package_release.py`）還沒加；測試還沒跑過；沒有在真的瀏覽器跑過。
  - 那個分支也包含 C 當時還沒完成的修改。接手時從最新 main 開新分支，只把這 6 個檔案拿過去：`git checkout feature/self-check -- <檔案>`。
- **重要性：建議**。彩排和 Demo 當天，在助教電腦和 RTLab 網路上開一次，就能知道 TURN、UDP 通不通，不用開兩個視窗試。
- **工作量**：小～中，約 4 小時：接線、跑測試、實機檢查、寫 manual-test 步驟。
- **風險**：上傳和下載測試會用到 VM 的頻寬，已經做了全站每分鐘 30 次的上限。

### 3.10 C7 主播端 CPU 保護（可不做）
- **要做什麼**：濾鏡、自動畫面加強、頻譜、小視窗全部同時開時，監看主播的 CPU 和掉格；太高時降低處理幀率，或提示主播關掉效果。
- **重要性：可不做**。Demo 量延遲時濾鏡選「原始」、不開頻譜與小視窗（#34 劇本），不會碰到。
- **工作量**：中，約 6 小時。
- **相關**：
  - `FilterPipeline` 的 `stats`：送出與丟掉的格數，B1 的分支已加
  - `picture-tuning.js` 的負載判斷：掉格超過 20% 或 Compute Pressure 回報偏高，可以沿用
- **風險**：降幀率會讓延遲變大，要再量。

### 3.11 B1 自動畫面加強（可不做，或只做「直接調鏡頭」那一半）
- **要做什麼**：
  - 光線不足或畫面平淡時，自動調亮度、對比、清晰度，暗處輕微降噪。
  - 鏡頭支援時直接調鏡頭（不增加延遲）；不支援才經畫面處理。
- **現況：沒合併，在 Draft PR #87**（分支 `feature/picture-tuning`）。功能、單元測試、實機功能檢查都做完了，但延遲超過上限：
  - 第 1 版降噪用 `ctx.filter` 的 `blur()`：多 43～63 ms。
  - 第 2 版改成縮小再疊回：多 12～15 ms。
  - 經畫面處理本身就有固定成本，約 10 ms（canvas 轉成編碼器格式）。
  - 試過的做法與數字都寫在 PR #87。
- **重要性：可不做**。
  - 延遲比畫質重要（Demo 用碼表量延遲）。
  - 光線問題可以用「鏡頭調整」（#88）和現場打光解決。
- **如果要做**：
  - 只保留「直接調鏡頭」那一半，鏡頭支援時自動調，不經畫面處理，延遲 0。
  - 鏡頭不支援時只提示主播用「鏡頭調整」或打光。
  - 工作量小，約 3～4 小時：從 PR #87 拿 `picture-tuning.js` 的 hardware 部分，與 #88 的 `camera-adjust.js` 合併。
- **風險**：自動調鏡頭的閉迴路沒有在真鏡頭上試過，可能忽亮忽暗。要用真鏡頭調參數。

### 3.12 C4 Firefox 相容性（建議，人工）
- **要做什麼**：用 Firefox 開觀看頁，確認能看、能聊天、能送禮，不支援的功能隱藏或有說明，不出現錯誤。
- **現況**：這台開發電腦沒有安裝 Firefox，沒有實測。Chrome 與 Edge 已經實機跑過，見 stability-report.md。
- **重要性：建議**。助教電腦的瀏覽器未知（#34 現場風險 (b)）。
- **工作量**：小，約 1 小時，人工。
- **相關**：`docs/MANUAL-TEST.md` 的相容性一節。
- **風險**：Firefox 沒有 `MediaStreamTrackProcessor`、語音辨識，這些在主播端才用到，觀看頁應該不受影響。但要實測確認。

### 3.13 E 現場建議補進 #34（建議）
- **要做什麼**：把這輪新增的現場建議補進 #34 的劇本：不露臉直播、自動畫面加強、Demo 安全模式。
- **重要性：建議**。Demo 當天照劇本操作。
- **工作量**：小，30 分鐘。
- **風險**：無。

### 3.15 C 穩定性分支收尾（建議）
- **現況**：分支 `feature/stability`（最後 commit `ba56739`，已合併當時的 main）已 push，**沒有 PR、沒有合併**。內容：
  - 觀眾自動重連不再兩次就放棄：2、4、8、15、30 秒退避一直試；瀏覽器回報網路恢復時立刻重連。
  - 連不上網站時的提示改成「會自動重試，不用重新整理」，觀看頁和主播頁都改了。
  - 伺服器日誌記下每次停播的原因，不含帳號、連線、位址。記憶體保留最近 20 筆。
  - `DEMO_SAFE_MODE=1`：關掉連麥、熱度列車、音樂頻譜。文件在 DEPLOY.md 第 19 節、`.env.example`，`check_config` 也會檢查。
  - 新增測試：`tests/test_stop_reasons.py`、`tests/test_demo_safe_mode.py`。這兩個加上相關測試共 67 個已經跑過，全部通過。
- **還沒做**：
  - 完整回歸（Python＋JS 全部）。
  - C1 60 分鐘長時間測試：腳本已寫好，只跑了開頭幾分鐘就停了（見 stability-report）。
  - 開 PR、合併。
- **重要性：建議**。Demo 安全模式和自動重連都讓 Demo 比較穩。
- **工作量**：小，約 2 小時，其中 60 分鐘是長時間測試本身。
- **風險**：分支是在 #88 合併後跟 main 合併的，之後 main 有新提交時要再合併一次。
### 3.14 建議順序（12/10 功能凍結前，三個人）

離功能凍結約 12 天。三個人扣掉其他課程，估計每人能投入 15～20 小時，合計約 50 小時。人工測試、部署、彩排就要約 20 小時（第一批人工測試約 75 分鐘 × 至少 2 輪、部署 4～6 小時、跨網路與手機測試 3 小時、彩排 2 次各 2 小時、修 bug 的時間另計）。所以新功能的時間大約只剩 25～30 小時。

| 順序 | 項目 | 重要性 | 工作量 | 建議誰做 |
|---|---|---|---|---|
| 1 | 第一批人工測試＋修 bug | 必做 | 約 6～10 小時 | 全部 |
| 2 | D4 正式環境相容性 | 必做 | 中，6～8 小時 | 負責 Azure 的組員主導 |
| 3 | 部署與跨網路、手機測試 | 必做 | 6～8 小時 | 負責 Azure 的組員 |
| 4 | C 穩定性分支收尾（3.15） | 建議 | 小，約 2 小時 | 任一位 |
| 5 | C6 /check 頁收尾 | 建議 | 小，約 4 小時 | 任一位 |
| 6 | D6 GitHub Actions | 建議 | 小，2～3 小時 | 任一位 |
| 7 | C4 Firefox、E #34 補充 | 建議 | 小，約 1.5 小時 | 任一位 |
| 8 | D1 裝置選擇 | 建議 | 中，8～10 小時 | 有時間再做 |
| 9 | D2 防爆音 | 建議（先量） | 中，6～8 小時 | 有時間再做 |
| 10 | D3 安全檢查 | 建議 | 中，6～8 小時 | 有時間再做 |
| — | D5、D7、D8、C7、B1 | 可不做／建議 | — | 凍結前不建議開工 |

**建議**：凍結前只做 1～7，合計約 25～35 小時，剛好用完。D1、D2、D3 三選一，看第一批人工測試的結果決定：
- 內建麥克風唱歌會爆音 → 做 D2。
- 抓到虛擬裝置 → 做 D1。
- 都沒問題 → 做 D3。

## 4. 已知的風險與限制
從 #34（Demo 劇本與現場風險）、`docs/reports/latency-report.md`、`docs/reports/stability-report.md` 整理。

### 4.1 Demo 現場
- **回授嘯叫**：同一間教室的兩台電腦會互相收音。主播戴耳機聽伴奏，觀眾端戴耳機或把音量調低。
- **藍牙**：藍牙耳機或喇叭本身就多 100～300 ms，量到的延遲也會不準。兩台電腦都用有線耳機或內建喇叭。
- **助教電腦的瀏覽器未知**：
  - Chrome 148、Edge 158 的完整流程已在無頭模式實機跑過。
  - Firefox 沒有測（開發電腦沒有安裝），步驟在 MANUAL-TEST 的 C9。
  - 網址一定要是 HTTPS，鏡頭與麥克風才能用。
- **光線**：暗的地方鏡頭會拉長曝光、降低幀率，延遲變大。
  - 光線要充足。
  - 「鏡頭調整」（#88）可以調亮。
  - 自動畫面加強沒有合併。
- **主播自己停播**：
  - 已修好一個原因（#74）。原因：恢復請求還沒回來又斷線時，主播頁立刻放棄。
  - 極端負載下（同一台電腦 1 主播＋4 觀眾、每頁都跑聲音偵測）11/27 又發生過一次，原因不明。
  - 這輪同樣條件跑 3 次都沒有發生（stability-report 第 4 節）。
  - 現在伺服器日誌會記下每次停播的原因，例如：
    - `host_stop`：主播按停止
    - `grace_expired`：斷線超過 20 秒寬限
    - `disconnect:...`：連線關閉，後面接原因
    - `logout`：主播登出
  - 現場如果發生，看日誌就知道是哪一種，再照 #34 的說明記下時間與畫面訊息。
- **主播的電腦沒有 H.264 硬體編碼**：
  - 會自動改用 VP8，主播頁會說明。
  - 畫質與延遲會回到 #80 改善前的水準（540p、約 64 ms），但仍有「一連上就清楚」的好處。

### 4.2 網路與部署
- **跨網路、手機都要 HTTPS 正式環境與 TURN**：
  - coturn 的上線步驟在 `deploy/DEPLOY.md` 第 17 節，還沒做。
  - VM 要開在東亞（East Asia 或 Japan East），否則經 TURN 時多 150～300 ms。
  - VM 目前在哪個區域還沒確認。
- **MySQL 路徑**：
  - 本機與自動測試都用 SQLite；MySQL 的 3 個測試預設跳過。
  - 點歌、熱度列車等新功能沒有在 MySQL 上跑過。
  - 部署前要在 VM 用測試用的 MySQL 跑一次（不能用正式資料庫），見「【部署】Azure 上線清單」。
- **Gunicorn 只能 1 個 worker**：直播狀態在記憶體。重新啟動服務會中斷進行中的直播，點歌排隊中的點數也不會自動退回。
- **資料庫升級**：
  - 禮物、領點、互動用的新資料表，正式 MySQL 都還沒升級（DEPLOY.md 第 14～16 節）。
  - 要由負責 Azure 的組員先備份，再照順序做。

### 4.3 效能與延遲
- **延遲的數字都是同一台電腦、無頭 Chrome、本機網路量的**。
  - 範圍：合成畫面畫上 → 觀眾顯示。超低延遲約 42 ms、低延遲約 58 ms。
  - 不含鏡頭感光、螢幕面板與跨網路。
  - 估計碼表量到的是：
    - 30 fps：約 90～140 ms
    - 60 fps：約 70～100 ms
  - **真鏡頭碼表實測（MANUAL-TEST 的 A12、C8）還沒做**。
- **觀眾 3～4 位時**：延遲比改前多 3.5～6 ms（換成 VP8 時接收緩衝還在下降）。
- **超低延遲加濾鏡**：測試中掉到約 46 fps。量延遲時濾鏡選「原始」。
- **觀眾的網站連線中斷時，影音也會重新建立**：
  - 觀看頁的設計是 Socket.IO 斷線就關掉影音、重連後重新配對。
  - 實測恢復網路後約 4～5 秒畫面回來。
  - 影音路徑本身中斷（ICE 失敗、換網路）時約 12 秒，因為觀看頁先等 5 秒，確認不是瞬斷才重試。
- **自動畫面加強**：只要經畫面處理就會多 10 ms 以上，所以沒有合併（PR #87）。

### 4.4 其他
- 即時字幕要用 Chrome 或 Edge，而且要連網。語音會送到 Google 或 Microsoft 辨識，Demo 時要先說明。
- 「關 Wi-Fi 展示無感恢復」會受現場網路影響，要準備備援說明。
- 多房間（PR #18、#19）還沒完成聯合驗收，Demo 不使用。

## 5. 怎麼開始

### 5.1 從最新 main 開一個 worktree
不要直接在 repo 根目錄改。每項工作從最新 main 開分支；要同時跑網站或做第二件事時，另開一個 worktree。

worktree 是同一個 repo 的另一份工作目錄，有自己的分支，不會互相影響。

Windows（PowerShell）：
```powershell
# 在 repo 根目錄
git fetch origin
git worktree add ..\st-work -b feature/你的工作名稱 origin/main
cd ..\st-work
```

macOS（Terminal）：
```bash
# 在 repo 根目錄
git fetch origin
git worktree add ../st-work -b feature/你的工作名稱 origin/main
cd ../st-work
```

不用的 worktree 用 `git worktree remove ../st-work` 移除。

### 5.2 啟動網站（本機測試用，用另開的 SQLite）
- 不要用 repo 根目錄的 `.env`，也不要用 `instance/` 裡的資料庫。
- 啟動前用環境變數指定一個暫存的 SQLite 檔。
- 第一次使用時，先依 README 在 repo 根目錄建立 `.venv` 並安裝 `requirements.txt`。
- 下面的命令都用 repo 裡的 `.venv`。

Windows（PowerShell，在 worktree 目錄）：
```powershell
$env:DATABASE_BACKEND = 'sqlite'
$env:SQLITE_PATH = "$env:TEMP\st-test.sqlite3"
$env:MULTIROOM_ENABLED = '0'
$env:PORT = '5004'
$env:SECRET_KEY = [guid]::NewGuid().ToString('N') * 2
# 選用：Demo 安全模式
# $env:DEMO_SAFE_MODE = '1'
& <repo 根目錄>\.venv\Scripts\python.exe app.py
```

macOS（Terminal，在 worktree 目錄）：
```bash
export DATABASE_BACKEND=sqlite
export SQLITE_PATH="$TMPDIR/st-test.sqlite3"
export MULTIROOM_ENABLED=0
export PORT=5004
export SECRET_KEY="$(python3 -c 'import secrets; print(secrets.token_hex(32))')"
# 選用：export DEMO_SAFE_MODE=1
<repo 根目錄>/.venv/bin/python app.py
```

看到 `Running on http://127.0.0.1:5004` 後：
- 主播後台：Chrome 開 `http://127.0.0.1:5004/broadcast`
- 觀看頁：另一個 Chrome 個人資料開 `http://127.0.0.1:5004/watch`

鏡頭與麥克風只在 `localhost`、`127.0.0.1` 或 HTTPS 下可用。

### 5.3 跑自動測試
Windows（PowerShell，在 worktree 目錄）：
```powershell
$env:STREAMTOGETHER_TEST_MYSQL = '0'
$env:MULTIROOM_ENABLED = '0'
& <repo 根目錄>\.venv\Scripts\python.exe -m unittest discover -s tests
node --test (Get-ChildItem tests\*.mjs | ForEach-Object { $_.FullName })
```

macOS（Terminal，在 worktree 目錄）：
```bash
export STREAMTOGETHER_TEST_MYSQL=0 MULTIROOM_ENABLED=0
<repo 根目錄>/.venv/bin/python -m unittest discover -s tests
node --test tests/*.mjs
```

結果應該是：
- Python 全部 OK，有 5 個跳過：3 個需要 MySQL 測試庫、1 個需要 Bash、1 個需要 Caddy。
- JS 全部 pass。

### 5.4 CONTRIBUTING.md 規則摘要
- 每項工作一個分支，從最新 main 開，用 Pull Request 合併。合併用 merge commit，不刪分支。
- 不 force push，不改寫已 push 的歷史，不直接 commit 到 main。
- `git add` 只加這次改的檔案，用明確路徑。
- commit 前跑 `git diff --cached --check`，並確認 `.env`、`.venv`、`instance/`、SQLite、金鑰都不在追蹤清單（命令在 CONTRIBUTING.md）。也要掃一次秘密樣式，例如密碼、Token、私鑰。
- `.env`、金鑰、資料庫、備份、日誌、`instance/` 都不能進 repo，也不要貼到聊天或 issue。
- PR 說明要寫：問題、改了什麼、測試結果、還沒人工驗收的項目。
- 新功能盡量用「掛勾模組」：做新的 JS 模組，由 `broadcast.js`／`watch.js` 用 `globalThis.StreamTogetherX?.` 呼叫。
  - 原因：`tests/test_media_pages.mjs`、`tests/test_chat_client.mjs`、`tests/test_multiroom_integration.py` 是 Codex 負責的測試，固定了預設值，不要改。
- 正式環境的 MySQL 不能拿來測試。資料庫結構有變動時，要寫升級步驟，例如 DEPLOY.md 第 14～16 節，由負責 Azure 的組員備份後執行。
