# AR 禮物特效（#108）

觀眾送禮時，在**主播送出的影像**裡把禮物戴在主播頭上，所有觀眾看到同一個畫面。偵測與繪製都在主播的瀏覽器：
MediaPipe 的臉部偵測在 Web Worker 執行，禮物畫在現有濾鏡的 canvas 上（`FilterPipeline`），觀眾端不需要額外運算。

## 目前進度

| 階段 | 內容 | 狀態 |
|---|---|---|
| 1 | MediaPipe 與模型放進 vendor；`.wasm`／`.mjs` 的 MIME；打包清單；雜湊測試 | 完成 |
| 2 | 偵測（Web Worker）、座標換算、平滑、四級與排隊規則 | 完成（邏輯與工作執行緒；頁面還沒接上） |
| 3 | 畫在送出的畫面、主播開關、預覽 | 完成（實機檢查在第 5 階段） |
| 4 | `arfx:state`（伺服器）、觀眾端精簡演出 | 完成 |
| 5 | 量測（四種情況、延遲）與自動關閉的門檻 | 完成（實機人工驗收還沒做） |

## 第三方函式庫：MediaPipe

- **套件**：npm `@mediapipe/tasks-vision` **1.2.3**（`npm view` 的 `latest`，2026-11-11 發佈；`nightly` 是 1.3.0-rc，不用）。
- **取得方式**：`npm pack @mediapipe/tasks-vision@1.2.3 --ignore-scripts` 到 TEMP 解開，壓縮檔的 sha512 與登錄的
  `dist.integrity`（`sha512-sxJyfhbN…qWkNeQ==`）相同。只複製下表的檔案，專案沒有 `npm install`、沒有 `node_modules`。
- **不從外部 CDN 載入**：bundle、wasm 與模型都由網站自己的 `/static` 提供。

| 檔案（`static/js/vendor/mediapipe/`） | 位元組 | SHA-256 | 說明 |
|---|---:|---|---|
| `vision_bundle.mjs` | 155,990 | `fb0c02c296f44ce0cc324ba16bd646d8773eb4a7847db4019cc4d0430db7a9b5` | ES 模組版 bundle，未修改 |
| `wasm/vision_wasm_module_internal.js` | 336,662 | `d29996249490361715c769c6a49b43ad47e6ac9a28a8e8bce8d02b238e897851` | wasm 載入程式（模組版，給 module worker） |
| `wasm/vision_wasm_module_internal.wasm` | 14,665,738 | `a269e84b12aefc93c9d6a4d62b01f41e5434a9fa941533bb8e75b1e3d1669e46` | wasm 本體（1.x 只有 SIMD 版） |
| `blaze_face_short_range.tflite` | 229,746 | `b4578f35940bf5a1a655214a1cce5cab13eba73c1297cd78e1a04c2380b0152f` | FaceDetector 模型 |
| `LICENSE.txt` | 12,331 | `8707eef0533987efc5b155d64761eeb6e20793f50b9bd1a68dad1cf4719d0ed8` | Apache License 2.0 全文 |

- **沒有複製**：`vision_bundle.cjs`／`.js`、兩個 `.map`、`vision.d.ts`、`README.md`，以及一般 worker 用的
  `wasm/vision_wasm_internal.{js,wasm}`（和模組版擇一，偵測固定在 module worker）。合計 15.4 MB（套件解開 31.4 MB）。
- **模型**：`https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite`
  （固定版本 `1`；下載當時和 `latest` 的內容相同）。適合 2 公尺內、正面鏡頭的臉，每張臉給臉框與 6 個關鍵點
  （右眼、左眼、鼻尖、嘴、右耳、左耳）。
- **授權**：
  - 套件：`package.json` 寫 `Apache-2.0`，但 npm 套件沒有附授權全文；`LICENSE.txt` 取自 MediaPipe 儲存庫的
    `v1.2.3` 標籤（`https://github.com/google-ai-edge/mediapipe/blob/v1.2.3/LICENSE`，和 master 相同）。
  - 模型：官方 model card（`https://storage.googleapis.com/mediapipe-assets/MediaPipe%20BlazeFace%20Model%20Card%20(Short%20Range).pdf`）
    寫「Licensed under Apache License, Version 2.0」。
- **改版本時**：一起更新上表、`tests/test_ar_vendor.py` 的雜湊、`deploy/package_release.py` 與 PR 說明。

### MediaPipe 內建的使用統計

`vision_bundle.mjs` 建立任何任務（包括 FaceDetector）時，都會每 60 秒把使用統計用 `fetch` POST 到
`https://odml.pa.googleapis.com/v1/log`（任務種類、執行模式、呼叫次數與耗時，附 wasm 裡的 API key；不含影像）。
這是外部請求，本專案不送：偵測的工作執行緒只允許同源的 `fetch` 與 `XMLHttpRequest`，外部網址直接拒絕，
MediaPipe 收到失敗後停止重試（`installSameOriginGuard`，見下一節）。

## 偵測：`static/js/ar-worker.js`

- **module worker**（`new Worker(url, { type: "module" })`）：啟動時先裝上同源限制，收到 `init` 才 dynamic import
  `vendor/mediapipe/vision_bundle.mjs`，用模組版 wasm（`FilesetResolver.forVisionTasks(base + "wasm", true)`）
  建立 FaceDetector：`delegate: "CPU"`、`runningMode: "VIDEO"`、`minDetectionConfidence: 0.5`。
- **訊息**（主執行緒 ↔ 工作執行緒）：

  | 方向 | 訊息 | 說明 |
  |---|---|---|
  | → | `{ type: "init", minDetectionConfidence }` | 載入 MediaPipe 與模型 |
  | ← | `{ type: "ready" }`／`{ type: "error", code: "LOAD_FAILED" }` | |
  | → | `{ type: "detect", id, frame, width, height, timestamp }` | `frame` 是 ImageBitmap，放在 transfer 清單（不複製像素） |
  | ← | `{ type: "result", id, faces, elapsed, error? }` | 一定回覆；失敗時 `faces` 是空陣列、`error` 是 `NOT_READY`／`DETECT_FAILED` |
  | → | `{ type: "close" }` | 釋放偵測器 |

  `faces` 最多兩張，面積大的在前：`{ box: {x, y, w, h}, keypoints: [6 × {x, y}], score }`，全部是 0～1 的比例。
  偵測後一定關閉影格；VIDEO 模式要求的時間戳記由工作執行緒保證遞增。
- **實機檢查**（headless Chrome 158，本機 5011 埠；只在本機，人臉用 MediaPipe 官方測試資料 `portrait.jpg`，不放進 repo）：
  - 載入（含 15 MB wasm，本機網路）：328 ms。
  - 偵測寬 320 的縮圖（CPU）：第一次 13～70 ms，之後每次 6.0～8.4 ms；人像偵測到一張臉（信心 0.92），
    關鍵點順序和上面的假設相同（本人的右眼在畫面左邊）。
  - 使用統計：同時開一個**沒有同源限制**的對照 worker，CDP 攔下所有 googleapis 請求並直接讓它失敗（不會真的送出）。
    約 60 秒後對照 worker 嘗試送到 `odml.pa.googleapis.com`（CORS 預檢就被攔下）；只開本專案的 worker 等 75 秒，
    **沒有任何對外請求**。
  - MediaPipe 載入時會在主控台印出 WebGL 與 XNNPACK 的初始化訊息（不含影像或臉部資料）；它在工作執行緒裡用
    OffscreenCanvas 的 WebGL 2 做影像轉換，推論本身在 CPU。

## 座標換算、平滑與排隊：`static/js/ar-gifts.js`

純邏輯，不碰 DOM（`tests/test_ar_gifts_client.mjs`）。

- **偵測的節奏**（`FaceDetectionClient`）：約每 66 ms（15 次／秒）送一張寬 320 的縮圖；上一張還沒有結果就跳過，
  超過 1 秒沒有結果就不再等。縮圖與傳送都是非同步的，**畫面輸出永遠不等偵測**。載入超過 30 秒、工作執行緒不能建立
  或回報錯誤時 `start()` reject，由頁面自動關閉 AR 並顯示原因。
- **平滑與偵測延遲**（`FaceTracker`）：每一格往最新的偵測結果做指數移動平均（位置 70 ms、大小 110 ms 的時間常數；
  角度由平滑後的雙眼算出）。偵測還沒回來時用上一次的位置；最新結果持續沒有臉 200 ms，或超過 1 秒沒有任何結果時
  **不畫**。臉再出現時直接跳到新位置，不從舊位置滑過去。多張臉只用面積最大的一張。
- **座標**（送出畫面的像素，`facePose`）：

  | 位置 | 怎麼算 |
  |---|---|
  | 傾斜角（roll） | 雙眼連線的角度（用像素算，16:9 畫面不會變形） |
  | 頭頂（皇冠、派對帽） | 臉框中心沿「臉的上方」走 0.85 個臉框高，跟著頭傾斜 |
  | 肩膀（火箭） | 臉框中心往下 1.35 個臉框高、往旁邊 1.15 個臉框寬；臉在左半邊用右肩，反之用左肩；超出畫面拉回邊緣內 |
  | 耳邊（玫瑰） | 比較看得到的那隻耳朵（臉轉向右邊時用畫面左邊那隻），往上 0.15 個臉框高、往外 0.08 個臉框寬 |
  | 左右轉頭（yaw） | 鼻尖偏離雙眼中點的距離（以眼距為單位），0.45 視為轉 60° |

- **四級**（沿用 gift-fx 的 `giftTier`）：皇冠級（≥500）皇冠戴在頭上 5 秒、火箭級（≥200）從肩膀發射 4 秒、
  蛋糕級（≥50）派對帽 3.5 秒、玫瑰級耳邊玫瑰 2.5 秒。出現 0.45 秒、消失 0.4 秒（短演出按比例縮短）。
- **排隊與連送**（`ArShowQueue`，沿用 gift-fx 的規則）：一次一個 AR 演出；和最後一則（排隊中或正在播）同一人、
  同一種禮物只加 ×N，不重播、不延長、不重複堆疊；最多排 10 則、超過 20 秒過期；後面還有人排隊時縮短成 1.5 秒。
  「預覽」的寄件人是「預覽」，只在主播這一頁。
- **自動關閉**（門檻依量測決定，見「量測」）：
  - `FrameTimeGuard`：FilterPipeline 畫一格（含 AR）的時間，每秒平均連續 3 秒超過 **17 ms**。
  - `RateGuard`：每秒畫出的格數低於鏡頭送來格數的 60%、連續 2 秒（鏡頭本身少於 10 fps 時不判斷，光線不足不會誤判）；
    或編碼連續 2 次受 CPU 限制（開 AR 時已經受限不算）。
- **偏好**：`localStorage` 的 `streamtogether.arfx`，只有 `"on"` 是開，預設關；讀寫都包在 try/catch。

## 繪製：`static/js/ar-render.js`

- **外觀和 3D 特效一致**：暖機時建立一個 `Gift3DEngine`（gift-3d.js），用它的模型與 matcap 材質把皇冠
  （7 個左右轉頭的角度：−60°～60°，每 20°）、火箭、玫瑰算繪成 320×320 的圖片；光束、光暈 sprite 與粒子藏起來
  （加法混合疊在影片上會變成色塊）。派對帽沒有對應的 3D 模型，用 gift-3d 的配色畫成圖片。算完就釋放 renderer，
  **播放時每一格只用 `drawImage` 與少量 2D 粒子，不跑 WebGL**。
- **每一級**（大小都相對臉框）：

  | 等級 | 位置 | 動畫 |
  |---|---|---|
  | 皇冠 | 頭頂，寬約 1.05 個臉框；跟著歪頭旋轉，依轉頭選最接近的角度 | 從上方彈跳落下、輕微上下浮動與閃光、往上淡出 |
  | 火箭 | 開演時的肩膀（之後不跟著頭） | 點火抖動 → 沿弧線加速飛出畫面上方，拖火焰與煙（粒子最多 160 個） → 煙散去 |
  | 派對帽 | 頭頂，歪戴一點 | 彈跳落下、輕輕搖、往上淡出 |
  | 玫瑰 | 看得到的那隻耳朵（左邊時翻面） | 長出來、輕輕擺、縮小淡出 |

- 連送時在禮物旁畫「×N」（只有數字）；寄件人名稱不畫進影像，由觀眾端的特效顯示。

## 主播頁：`static/js/ar-studio.js`

- **開關**：後台預覽工具列的「AR 禮物：開／關」，預設關，偏好存 localStorage。開啟（或頁面載入時偏好是開）就預先載入
  MediaPipe、模型與禮物圖片（「AR 禮物：載入中…」），好了才經 canvas。
- **開播前先準備禮物圖片**：AR 關著時也在頁面載入後閒置時（`requestIdleCallback`，最多等 5 秒）算好禮物圖片並暖機 2D 繪製，
  分段做（每張圖、每一級之間讓瀏覽器處理一格畫面）；不下載 MediaPipe。直播中第一次開 AR 時只剩建立偵測（約 0.53 秒，
  在工作執行緒）。沒有這一步時，直播中第一次開 AR 會讓送出的畫面停約 0.84 秒（見「量測」）。
- **送出的路徑**：`broadcast.js` 的 `syncVideo` 多一個條件——AR 開著、載入完成、畫面來源是鏡頭時經 canvas，
  用 `pipeline.setAugment(...)` 把 AR 交給 FilterPipeline。和濾鏡、連麥、頻譜同一套切換流程，**沒有另外 replaceTrack**。
  `FilterPipeline` 把 AR 畫在主畫面（含濾鏡）之上、鏡頭小視窗與連麥來賓之下，延遲測試的標記仍在最上面；AR 畫失敗只略過 AR。
- **每一格**：送偵測縮圖（不等結果）→ 取平滑後的臉 → 有臉而且有演出才畫。`FilterPipeline` 量這一格從開始畫到送出的
  時間交給自動關閉的判斷。
- **只在畫面來源是「鏡頭」時畫**：分享螢幕、「螢幕＋我的鏡頭」與只分享螢幕時暫停（狀態列寫明），切回鏡頭自動恢復。
- **自動關閉**：下列情況關閉 AR、停止偵測並在狀態列寫原因；這個分頁記住（sessionStorage，偏好不變），
  主播再按一次就重新開啟。

  | 原因 | 說明 |
  |---|---|
  | `load` | MediaPipe、模型或禮物圖片載入失敗（含不支援 module worker、超過 30 秒） |
  | `worker` | 偵測的工作執行緒出錯 |
  | `frame-time` | 每幀處理時間連續超過預算（門檻見「量測」） |
  | `fps` | 畫出的格數連續明顯少於鏡頭送來的格數 |
  | `cpu` | 編碼連續受 CPU 限制 |
  | `canvas` | 無法經過畫面合成送出 |

  開啟後的前 2 秒（切到 canvas 軌、編碼器穩定）不判斷。鏡頭送來的格數用 `MediaStreamTrack.stats.totalFrames`
  （Chrome）；沒有這個資訊的瀏覽器不做 fps 判斷，只看每幀處理時間與 CPU 限制。
- **預覽特效**：「預覽特效」選單多一組「AR」選項，在選單的父層用 capture 先處理（gift-fx 看不到 `ar-` 開頭的值），
  只在這一頁播放，不扣款、不送任何事件。AR 沒在畫（沒開、還沒開播、分享螢幕）時選項停用，並提示先開啟。
- **觀眾送禮**：只收這一場（`stream_id`）的 `gift:show`，AR 真的在畫時才排進 AR 演出。

## 量測

### 環境與方法

- **電腦**：Windows 11、AMD Ryzen 5 4600H（內建 Radeon 顯示＋NVIDIA GeForce GTX 1650）、可用記憶體 15.4 GB；
  Chrome 158.0.8127.36 無頭模式；硬體編碼（`D3D12VideoEncodeAccelerator`），送出 1280×720、30 fps。
  主播、觀眾與網站在同一台電腦（127.0.0.1），隔離的暫存 SQLite，5011 埠。和延遲報告不是同一台電腦，延遲的絕對值不能直接比較。
- **方法**：和 [docs/reports/latency-report.md](docs/reports/latency-report.md) 的「自製量測（端到端）」相同。
  - 主播端的鏡頭換成「合成鏡頭」：1280×720、30 fps 的 canvas，最上方 24 個黑白方塊編碼當下時間（ms），下面是會動的背景，
    中間是 MediaPipe 官方測試資料的人像（`portrait.jpg`，緩慢左右移動、歪頭），讓偵測與 AR 真的在跑。
    人像只在本機量測用，不放進 repo；截圖也不放。
  - 觀眾端用 `requestVideoFrameCallback` 逐格讀方塊裡的時間：延遲 ＝ `expectedDisplayTime` − 方塊裡的時間（同一個時鐘）。
    火箭飛出畫面上方時會蓋到方塊，那幾格讀不到就不算。
  - 每 250 ms 取樣：主播的 outbound-rtp（`framesEncoded` 增量、`framesPerSecond`、`qualityLimitationReason`、`totalEncodeTime`），
    每格處理時間（FilterPipeline 從開始畫到送出，`StreamTogetherArGifts.measure()`），以及 AR 本身的時間；
    觀眾的 inbound-rtp（`framesDropped`、`freezeCount`）。
  - 每種情況量 20 秒（切換後先等 6 秒）。皇冠、火箭用主播頁的 AR 預覽連續播（每 5.05／4.05 秒一個），畫面上的演出與觀眾送禮相同。
  - 全程用 CDP 攔下所有 googleapis 請求並記錄：**所有量測都沒有任何對外請求**。

### 四種情況（最後的程式，兩輪：A3、A4）

| 情況 | 送出 fps（平均／最差一秒） | 每格處理時間（平均／最差一格／最差一秒的平均） | AR 本身 | 觀眾掉格／凍結 | 端到端延遲（平均／p95） |
|---|---|---|---|---|---|
| AR 關（直接送鏡頭） | 30／29.2、30／29.3 | 不經過 canvas，沒有這一段 | — | 0／0、0／0 | 46.7／48.4、46.8／58.7 ms |
| AR 開、沒有特效 | 30／29.1、29.8／26.8 | 4.14／8.0／4.38、4.43／19.7／6.31 ms | 0.73、0.72 ms | 0／0、0／0 | 65.3／71.2、77.0／89.9 ms |
| AR 播皇冠 | 30／29.1、29.6／27.3 | 4.29／9.0／4.74、5.37／19.2／7.79 ms | 0.83、1.08 ms | 0／0、0／0 | 58.1／64.1、90.4／102.3 ms |
| AR 播火箭 | 30／28.3、30／28.2 | 4.80／7.3／5.13、4.81／8.6／5.38 ms | 1.08、1.09 ms | 0／0、0／0 | 58.6／65.7、85.0／88.1 ms |

- `qualityLimitationReason` 在所有取樣都是 `none`；編碼每格 3.8～4.4 ms，AR 開關差不多。
- 偵測（工作執行緒，不在主執行緒）：每次平均 11.6～14.2 ms，第一次 196～312 ms；約 15 次／秒。
- **延遲**：AR 關 46.7～51.9 ms（四輪），AR 開 57～90 ms，**多 6～43 ms**，每一輪差很多。同一輪裡播特效和不播特效差不多，
  沒有隨特效變重而增加；增加的主要是改經 canvas 送出本身——和延遲報告裡開濾鏡的情況相同（濾鏡也經同一條 canvas）：
  畫面從鏡頭軌換成 canvas 軌後，接收端的對嘴要幾秒才重新收斂，所以剛開 AR 的那一段比較高（A1：89 → 79 → 68 ms 依序下降）。
- 修正前的兩輪（A1、A2）：其他數字相近，但**第一次播火箭時送出的畫面停約 0.25 秒**（那 250 ms 只送出 0～3 格），觀眾端凍結一次
  （280、299 ms）；之後的火箭不會。主執行緒那時每格只花 1.7～1.9 ms，是第一次用到放射狀漸層與 `lighter` 混合時 GPU 準備著色器。
  改成載入時先在看不見的 canvas 上把四級各畫幾格（`warmUpDrawing`）後，A3、A4 都沒有凍結。

### 直播中開啟 AR 的那一刻

每個情況是新的瀏覽器（第一次開才有載入與暖機），從按下前 2 秒量到 AR 真的在畫之後 6 秒。

| 情況 | 按下到開始畫 | 最差的 250 ms（fps） | 觀眾凍結 |
|---|---|---|---|
| 修正前：直接送鏡頭時第一次開 | 1.35 秒 | 7.5 | 1 次、840 ms |
| 修正前：濾鏡開著時第一次開 | 1.36 秒 | 7.3 | 1 次、833 ms |
| 修正後（閒置時先準備圖片）：濾鏡開著時第一次開 | 0.53 秒 | 26.1 | 0 |
| 修正後：直接送鏡頭時第一次開（兩輪） | 0.53、0.57 秒 | 11.5、19.7 | 1 次 204 ms、0 |
| 對照：沒有 AR，第一次開濾鏡（兩輪） | 立即 | 7.6、15 | 1 次 222 ms、0 |
| 同一頁第二次開 AR（各輪） | 0.53 秒 | 25.8～26.5 | 0 |

- 修正前的停頓來自第一次準備禮物圖片與暖機（約 0.6 秒，主執行緒與 GPU）；改成頁面載入後閒置時先做（見「主播頁」）。
- 修正後直接送鏡頭時偶爾還有一次約 0.2 秒的凍結，和**沒有 AR、第一次開濾鏡**一樣（鏡頭軌第一次換成 canvas 軌），不是 AR 造成的。
- 這個量測的合成鏡頭也在主播頁的主執行緒上畫，主執行緒忙時鏡頭本身也會慢；真的鏡頭不受主執行緒影響，直接送鏡頭時的停頓
  應該更少（未用真鏡頭量測）。

### 自動關閉的門檻

先暫時讓自動關閉不觸發（只在本機量測，量完改回），用 CPU 降速（CDP `Emulation.setCPUThrottlingRate`）看每格處理時間與
送出格數的關係；AR 開著、連續播皇冠，每個倍數逐秒記錄 15 秒：

| CPU 降速 | 每秒畫出／送出的格數 | 每格處理時間（每秒平均的範圍） |
|---|---|---|
| 1 倍 | 29.96／30.03 | 4.20～5.15 ms |
| 2 倍 | 29.96／29.96 | 8.80～9.68 ms |
| 3 倍 | 29.94／28.78 | 12.96～14.72 ms |
| 4 倍 | **24.5／23.3**（最差一秒 21.2） | 18.28～20.85 ms |
| 6 倍 | 15.6／11.7 | 23.87～31.55 ms |

- 送出格數在每格約 15 ms 以下維持 30 fps，到 18～21 ms 就掉到 21～27 fps（比 33 ms 的一格時間早，因為頁面其他工作也一起變慢）。
- **門檻**：每秒平均超過 **17 ms**、連續 **3 秒**就關閉（`AR_FRAME_BUDGET_MS`、`AR_SLOW_SECONDS`）。3 倍時最差的一秒 15.69 ms
  （驗證那一輪），4 倍時最好的一秒 18.28 ms，兩邊各留約 1.3 ms；一般情況（不降速）最差的一秒 7.79 ms。
- **用真的程式驗證**：3 倍時 AR 開、皇冠、火箭三段都沒有自動關閉（送出 29.3～29.6 fps，最差一秒 16.17 ms，觀眾沒有凍結）；
  4 倍時開 AR 後幾秒內自動關閉（原因「每幀處理時間連續超過預算」，當時畫出約 23 fps）；不降速的四輪都沒有觸發。
- **送出格數**（`RateGuard`）：畫出的格數低於鏡頭送來的 60%、連續 2 秒（和 3D 禮物特效的主播頁保險相同的比例）；
  鏡頭的格數用 `MediaStreamTrack.stats.totalFrames`。Chrome 158 的假鏡頭有這個值（每秒 19 格），合成鏡頭（canvas）沒有，
  所以**這次量測沒有用到這一道**（未量測），只有單元測試。上表 4 倍時是 0.82、6 倍時 0.52。
- **CPU 限制**：所有量測（含 10 倍降速）`qualityLimitationReason` 都沒有出現 `cpu`（硬體編碼），這一道只有單元測試（未量測）。

### 未量測

- 真的鏡頭與真人（只用合成鏡頭＋測試人像）、有畫面的 Chrome、其他電腦與瀏覽器、手機。
- 軟體編碼（libvpx）：這次只量了硬體編碼。
- 多位觀眾（只量 1 位）、跨網路。
- 送出格數與 CPU 限制兩道自動關閉在實機上的觸發（原因見上）。

## 伺服器：`arfx:state`

主播的 AR 有沒有畫在送出的畫面上，觀眾端要知道（改成精簡演出，避免和影片裡的 AR 重複）。偵測與繪製都在主播的瀏覽器，
伺服器只轉狀態。

- **事件**：`arfx:state`（`/webrtc`），`{ stream_id, enabled }`，回覆 `{ ok, enabled, changed }`。主播頁在 AR 真的畫在
  送出的畫面時（開著、載入完成、畫面來源是鏡頭、直播中）送 `true`，否則 `false`；同一場同一個狀態不重送。
- **權限**：只接受目前開播的主播（同一條連線、同一次登入、同一個帳號、同一場直播），和改標題相同（`live_info.py`）。
  `enabled` 一定要是布林值。
- **限流**：和改標題相同的規則，每次登入任意 30 秒內最多 5 次，額度分開計算（`AR_STATE_LIMIT`）；超過回 `RATE_LIMITED`，
  主播頁 6 秒後重送最新的狀態。多房間模式另外列入帳號寫入額度（`RoomSocketIO.WRITES`，訪客不能送）。
- **房間狀態**：`LiveRoom.ar_effects`（`webrtc.py`），放進 `stream:state`：觀眾加入時的同步與之後的廣播都帶這個欄位。
  開播與停播都清成 `false`；狀態改變時才廣播，`stream_id` 不變，觀眾不重新連線。
- **多房間**：狀態在各頻道自己的房間，廣播只送到同一個頻道；帶別的頻道的場次回 `HOST_REQUIRED`。
- 不記錄任何影像或臉部資料；伺服器只知道開或關。

## 觀眾端：精簡演出（`static/js/gift-fx.js`）

- `watch.js` 在建立 socket 後呼叫 `giftFx.listen(socket)`（一行；沒載入 gift-fx.js 時不動作），gift-fx 自己看
  `stream:state` 的 `ar_effects`（停播或沒有這個欄位時一律當作關）。
- 主播開著 AR、觀眾的禮物特效是「3D」時：寄件人與 ×N 用原本的平面橫幅（GiftAlerts，連送照常合併成 ×N），加一圈粒子
  （皇冠 18、火箭 14、蛋糕 12、玫瑰 10 個，CSS 動畫約 1.1 秒後移除），**不播大型 3D 模型**。減少動態時只有橫幅。
- 觀眾選「簡易」或「關」時照自己的設定。正在播的 3D 演出播完為止。
- 主播頁：AR 真的在畫時 `ar-studio.js` 呼叫 `StreamTogetherGiftFx.setArEffects(true)`，本機預覽上的禮物也改成精簡演出；
  主播自己從「預覽特效」選的 3D 預覽不受影響。

## 伺服器與部署：`.wasm` 與 `.mjs` 的類型

- **Flask**：`app.py` 的 `register_static_mime_types()` 在建立應用程式時登記 `.wasm` → `application/wasm`、
  `.mjs` → `text/javascript`。Windows 的 `mimetypes` 會讀登錄檔，其他程式可能改掉或沒有這兩種類型。
- **Caddy**（`deploy/Caddyfile`）：所有請求（含 `/static`）都 `reverse_proxy` 給應用程式，沒有 `file_server`，
  也不改 `Content-Type`，所以類型由 Flask 決定。Caddy 另外送 `X-Content-Type-Options: nosniff`，類型錯了瀏覽器不會猜，
  所以 Flask 這邊一定要對。
- **打包**：`deploy/package_release.py` 的正式清單列出上表五個檔；開發封裝的 `static` 副檔名加上 `.mjs`、`.wasm`、`.tflite`。
- **Git**：`.gitattributes` 把 `*.wasm`、`*.tflite` 標成 binary，不做換行轉換。

## 隱私

- 畫面只在主播的瀏覽器處理：縮小的影格傳給同一個分頁的工作執行緒偵測，**不上傳畫面**。
- **不保存臉部資料**：偵測結果只留最新的位置供下一格繪製，不寫進 localStorage、資料庫或伺服器。
- **不寫日誌**：不記錄臉框或關鍵點；MediaPipe 內建的使用統計被擋下（見上一節）。

## 已知限制

- 只在畫面來源是「鏡頭」時啟用；螢幕分享與「螢幕＋我的鏡頭」先不做。
- 只畫一張臉（面積最大的）；blaze_face_short_range 適合 2 公尺內、正面的臉，太遠、側臉太多或光線太暗時偵測不到，AR 就不畫。
- 左右轉頭由鼻尖位置估計（沒有 3D 姿態），皇冠只在 −60°～60° 之間換圖。
- 開 AR 會改經 canvas 送出，延遲比直接送鏡頭多（量測：多 6～43 ms），和開濾鏡相同。
- 「送出格數」那一道自動關閉需要 `MediaStreamTrack.stats`（Chrome 有）；沒有的瀏覽器只看每幀處理時間與 CPU 限制。
- 頁面載入後閒置時會先準備禮物圖片（約 0.6 秒，分段做），AR 關著也會做。

## 人工驗收（5011 埠）

準備（在 `feature/ar-gifts` 的工作目錄，用專案的虛擬環境；資料庫是全新的暫存 SQLite）：

```powershell
$env:DATABASE_BACKEND = 'sqlite'
$env:SQLITE_PATH = Join-Path $env:TEMP "st-ar-gifts-$(Get-Date -Format yyyyMMdd-HHmmss).sqlite3"
$env:MULTIROOM_ENABLED = '0'
$env:PORT = '5011'
$env:SECRET_KEY = [guid]::NewGuid().ToString('N') * 2
python app.py
```

- 一般視窗當主播（要有鏡頭）：`http://127.0.0.1:5011/register` 註冊 → `/broadcast` →「開始直播」。
- 另一個 Chrome 個人資料（或無痕視窗）當觀眾：註冊 → `/watch`，按「每日領 NT$500」。

1. **開 AR**：主播按「AR 禮物：關」→ 變成「載入中…」→「AR 禮物：開」。預覽換成經 canvas 的畫面；觀眾畫面不斷線。
   重新整理主播頁，按鈕仍是「開」（偏好存在這台電腦）。
2. **預覽四級**：「預覽特效」選單的「AR 皇冠／AR 火箭／AR 派對帽／AR 玫瑰」各選一次：禮物畫在主播頭上（火箭從肩膀、玫瑰在耳邊），
   觀眾畫面裡也看得到；觀眾的聊天室、排行榜沒有任何變化（只在本機、不扣款）。AR 關著時這些選項是停用的。
3. **觀眾實際送禮**：觀眾送玫瑰、蛋糕、火箭、皇冠 → 主播畫面裡出現對應的 AR，觀眾自己的畫面只顯示寄件人、×N 與一圈粒子
   （不播大型 3D 模型）。同一位觀眾連送同一種禮物 → AR 不重播、畫面上出現 ×N。
4. **轉頭和歪頭**：皇冠播放中左右轉頭、歪頭 → 皇冠跟著移動、傾斜，轉頭時換成對應的角度。
5. **離開畫面**：皇冠播放中離開鏡頭 → 約 0.2 秒內 AR 消失；回到畫面 → 直接出現在新位置（演出時間照常計算）。
6. **分享螢幕**：AR 開著時按「分享螢幕」→ AR 暫停、狀態列寫明；觀眾送禮時觀眾端恢復完整的 3D 特效。切回鏡頭 → AR 恢復。
7. **關 AR**：按「AR 禮物：開」→ 變成「關」，畫面換回直接送鏡頭（沒有開濾鏡時），觀眾不斷線；觀眾端的禮物恢復 3D。
8. **自動關閉**：在 DevTools 的 Performance 面板把 CPU 設成 6x slowdown（主播頁）→ 開 AR、播皇冠 → 幾秒內 AR 自動關閉，
   狀態列寫「每幀處理時間連續超過預算」；重新整理後先不開（這個分頁記住），再按一次就重新開啟。
9. **隱私**：主播頁 DevTools 的 Network（含工作執行緒）裡，開 AR 後沒有任何對外網址的請求（模型與 wasm 都來自自己的網站）。
