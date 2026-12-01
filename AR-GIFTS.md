# AR 禮物特效（#108）

觀眾送禮時，在**主播送出的影像**裡把禮物戴在主播頭上，所有觀眾看到同一個畫面。偵測與繪製都在主播的瀏覽器：
MediaPipe 的臉部偵測在 Web Worker 執行，禮物畫在現有濾鏡的 canvas 上（`FilterPipeline`），觀眾端不需要額外運算。

## 目前進度

| 階段 | 內容 | 狀態 |
|---|---|---|
| 1 | MediaPipe 與模型放進 vendor；`.wasm`／`.mjs` 的 MIME；打包清單；雜湊測試 | 完成 |
| 2 | 偵測（Web Worker）、座標換算、平滑、四級與排隊規則 | 未開始 |
| 3 | 畫在送出的畫面、主播開關、預覽 | 未開始 |
| 4 | `arfx:state`（伺服器）、觀眾端精簡演出 | 未開始 |
| 5 | 量測（四種情況、延遲）與自動關閉的門檻 | 未開始 |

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
MediaPipe 收到失敗後停止重試（第 2 階段實作並測試；第 5 階段在真的 Chrome 確認沒有對外請求）。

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
