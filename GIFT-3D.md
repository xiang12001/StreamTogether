# 3D 禮物特效（#94）

觀看頁的禮物特效從平面橫幅改成 Three.js 的 3D 演出，依價格分四級；平面的 GiftAlerts 保留，當作退路。

## 目前進度

| 階段 | 內容 | 狀態 |
|---|---|---|
| 1 | Three.js vendor 檔、雜湊測試、打包清單 | 完成 |
| 2 | `gift-fx.js`：決定 3D 或平面、排隊、連送、三段偏好、退路判斷 | 完成（還沒接到頁面） |
| 3 | `gift-3d.js`：四種等級的 3D 演出、資源釋放 | 完成（還沒接到頁面） |
| 4 | 範本與頁面掛勾、「禮物特效」三段按鈕、主播後台「預覽特效」 | 完成 |
| 5 | 完整回歸、5006 埠實機量測（幀時間、webrtc 統計）、量測後的效能修正、人工驗收步驟 | 完成（人工驗收還沒做；第一個 3D 禮物的停頓待決定，見「第 5 階段」） |

## 第三方函式庫：Three.js

| 項目 | 內容 |
|---|---|
| 版本 | r185（npm `three@0.185.1`，2026-07-01 發布） |
| 取得方式 | `npm pack three@0.185.1` 下載到暫存資料夾解開，只複製需要的檔案；專案裡沒有 `npm install` |
| 來源 | https://registry.npmjs.org/three/-/three-0.185.1.tgz |
| 套件完整性 | `sha512-5aojFCXKwnjBRZvUnt3WFfEcvUJgkN5LlijRFN95hMy8WVkG4I0QNcJE+OuWvuJ0bOdStrbfXn0pkd6/QyiAlg==`（和 npm 的 dist.integrity 相同） |
| 授權 | MIT；兩個 build 檔的檔頭保留原授權註解，全文在 `LICENSE.txt` |

| 檔案（`static/js/vendor/three/`） | 來源 | 大小 | SHA-256 |
|---|---|---|---|
| `three.module.min.js` | `build/three.module.min.js`，未修改 | 365,552 | `86bcee248b64f44bcfc23c331ae74619061957d59cab040171dcb6fb5900beb6` |
| `three.core.min.js` | `build/three.core.min.js`，未修改 | 385,386 | `05b2609338c76cd65daf74f3ac515bc9a5045e1b3b33edc07d8c9bd55250fa90` |
| `RoomEnvironment.js` | `examples/jsm/environments/RoomEnvironment.js`，**有修改** | 5,242 | `44b2ed6f4cb52fe8ceee470d911900643bb61214bebfc1136ba3522bcf69f09d` |
| `LICENSE.txt` | `LICENSE`，未修改（加 `.txt` 才會進開發版封裝） | 1,081 | `8b378ebe60e2fe500158cb0ac71cb5e8b7d92953c2abcc63a0eb90499653b5bc` |

- **為什麼是 r185、為什麼有兩個 build 檔**：
  - 最新的 r187（`three@0.187.0`）在 npm 與官方 GitHub 都沒有 `three.module.min.js`；r186 起不再附壓縮版。
  - r171 起 `three.module.min.js` 會 `import` 同資料夾的 `three.core.min.js`，所以兩個都要帶。
  - 使用者選擇 r185：最後一個附壓縮版的版本。兩個檔共約 751 KB，壓縮傳輸約 190 KB；r187 未壓縮版要 2.13 MB。
- **RoomEnvironment.js 的修改**：
  - 檔頭加兩行註解（來源、MIT、改了什麼）。
  - `from 'three'` 改成相對路徑 `'./three.module.min.js'`，不需要在範本加 importmap。
  - 原檔的 SHA-256 是 `55f466192cc84298755a424c5e040345006b2ee1455589b3b54126c2ea4123f4`。`tests/test_gift_3d.py` 會把這兩處改回去，確認和原檔完全相同。
- **雜湊鎖定**：`tests/test_gift_3d.py` 檢查四個檔案的 SHA-256；換版本時要一起更新測試、本文件與 PR 說明。
- **載入時機**：頁面載入時不下載。第一次需要 3D 演出時，`gift-fx.js` 才用 dynamic import 載入；載入失敗就改用平面特效。載入後先預熱著色器再開演（見「第 5 階段」）。

## 調度：`static/js/gift-fx.js`

- **掛勾**：
  - `watch.js`（`page: "watch"`）與 `broadcast.js`（`page: "studio"`）用 `globalThis.StreamTogetherGiftFx?.attach({ page, alerts, toggle })` 取得 GiftFx。
  - 它的 `show`／`clear`／`setEnabled` 和 GiftAlerts 用法相同。這個檔案沒載入時，兩個頁面照舊只用 GiftAlerts。
- **分級**：依 `gift.price`，不寫死禮物代號。價格缺少或格式錯誤時用最低一級。

  | 等級 | 價格 | 長度 |
  |---|---|---|
  | 皇冠級 | ≥500 | 5 秒 |
  | 火箭級 | ≥200 | 4 秒 |
  | 蛋糕級 | ≥50 | 3.5 秒 |
  | 玫瑰級 | 其他 | 2.5 秒 |

- **排隊與連送**：沿用 `gifts.js` 的常數與規則。
  - 佇列上限 `MAX_QUEUED_GIFT_ALERTS`（10），連送上限 `MAX_GIFT_COMBO`（99）。
  - 開始播放時後面還有人排隊，就縮短成 `GIFT_ALERT_RUSH_MS`（1.5 秒）。
  - 同一人連送同一種禮物不重播：正在播的只加粒子、×N 跳動；排隊中的只加次數。
- **三段按鈕**：「禮物特效：3D／簡易／關」依序切換。
  - 觀看頁預設 3D，主播頁預設簡易；存在 localStorage（`streamtogether.giftfx.mode`、`streamtogether.giftfx.studio.mode`），讀寫都包在 try/catch。
  - 原本兩段開關的 key 會同步寫入：之前選了「關」的人換成三段後仍是「關」；gift-fx.js 沒載入時，舊開關也記得。
- **退路**：以下情況改用平面 GiftAlerts。

  | 情況 | 處理 |
  |---|---|
  | 沒有 WebGL | 先用暫時的 canvas 試，沒有就不下載 Three.js |
  | prefers-reduced-motion | 每則禮物都看一次系統設定 |
  | webglcontextlost | 釋放 WebGL，這一頁之後都用平面 |
  | 幀時間過長 | 連續 3 秒、每秒平均每幀超過 33 ms 就降級，並記在 sessionStorage（這次瀏覽、含重新整理） |
  | Three.js 載入失敗或超過 10 秒 | 改用平面 |
  | 建立 WebGLRenderer 失敗 | 改用平面 |

  降級時，正在播與排隊中的禮物會交給 GiftAlerts，連送次數照樣累加。
- **分頁隱藏**：暫停演出與計時器，不開始新的；排隊超過 20 秒的禮物在隱藏與回到前景時清掉。
- **清除與釋放**：
  - 停播、換場、斷線時 `clear()` 清掉 3D 與平面、佇列與計時器。
  - `pagehide` 時釋放 WebGLRenderer 並移除畫布，回到頁面後需要時再建立。
- **畫布**：放在 `#gift-layer` 後面、同一個播放器框裡，第一次需要 3D 時才建立。
  - 寄件人名稱與 ×N 是疊在上面的 DOM，一律 textContent。
  - 文字層是 `aria-live`，畫布對螢幕閱讀器隱藏。
- **pixelRatio**：觀看頁最多 1.5，主播頁固定 1。

## 3D 演出：`static/js/gift-3d.js`

`gift-fx.js` 第一次需要 3D 時 dynamic import 這個檔案與 Three.js，傳入 `THREE`、`RoomEnvironment`。這個檔案自己不 import Three.js，測試可以換成假的 renderer。

模型全部用 Three.js 幾何體在程式裡組出來，沒有下載模型或貼圖檔；光暈貼圖是程式畫的漸層 canvas。顏色配合紫色主題（#7C3AED）與金色。

| 等級 | 演出 |
|---|---|
| 皇冠（5 秒） | 畫面變暗到 55% 再恢復；五道從上方打下的光束；金屬皇冠（環、上下金邊、五個尖角與珍珠、寶石）旋轉降落並略為回彈；寶石光暈閃爍；落地時一圈金光、約半秒輕微鏡頭震動；40 枚金幣分批落下翻轉 |
| 火箭（4 秒） | 火箭從左下畫面外沿曲線飛到右上方，邊飛邊自轉；噴嘴有閃爍的火焰光暈、火花與煙霧粒子；55% 時炸開（閃光＋兩波紫金色煙火） |
| 蛋糕（3.5 秒） | 兩層蛋糕從上方彈跳落下，第一次落地壓扁一下；三根蠟燭火焰閃爍；落地時從兩側噴出 90 條彩帶 |
| 玫瑰（2.5 秒） | 玫瑰從右上方旋轉飛入；45% 時 48 片花瓣炸開，翻轉飄落 |

- **時間軸**：動畫都用 0～1 的進度撰寫。排隊時縮短成 1.5 秒也會完整播完，金幣、彩帶從落地那一刻才開始。
- **連送**：在主角附近加一圈亮點，不換模型、不重播。
- **效能**：
  - 整頁一個 WebGLRenderer，`alpha`、`powerPreference: "low-power"`。
  - 環境圖（RoomEnvironment＋PMREMGenerator）只做一次。
  - 只在演出時跑 requestAnimationFrame；每幀最多前進 50 ms。
  - 粒子（含金幣、彩帶、花瓣）同時最多 600 個。
  - 第一個 3D 禮物前預熱：四種演出各建一次，用 `compileAsync` 編譯著色器，留住這一組 material，讓編譯好的程式留在快取。最多等 4 秒（`PREPARE_TIMEOUT_MS`），失敗或逾時照常播放。
  - 每段結束釋放 geometry／material（Sprite 共用的 geometry 除外），畫布清成透明。預熱留下的那一組 material 在整頁釋放時才釋放。
  - 畫布大小由 ResizeObserver 通知，下一幀才重設；動畫每一幀都不讀版面。每段開場讀一次。
  - 不用 EffectComposer／bloom 後製。
- **錯誤處理**：
  - `webglcontextlost` 會阻止預設處理、停止演出並通知 gift-fx.js。
  - 演出中發生錯誤時也停下來並通知，改用平面特效。
  - `dispose()` 釋放 renderer、共用貼圖與環境圖，並立即釋放 WebGL context。

## 頁面掛勾

| 檔案 | 改了什麼 |
|---|---|
| `templates/watch.html`、`templates/broadcast.html` | 只新增：`gift-fx.js` 放在 `watch.js`／`broadcast.js` 正前面；`gift-fx.css` 放在 `chat-compact.css` 前面。兩處都避開 #93 改過的行 |
| `templates/broadcast.html` | 多一個「預覽特效」選單（`#gift-preview`），放在「禮物特效」按鈕旁 |
| `static/js/watch.js`、`static/js/broadcast.js` | `const gifts = 掛勾 ?? GiftAlerts`；按鈕的兩個函式各加一行「交給 gift-fx.js」。沒有新的 import 或元素查詢 |
| `static/css/gift-fx.css` | 畫布、文字層、×N 跳動、預覽選單 |
| `deploy/package_release.py` | 新檔案加進正式封裝清單 |

- **Three.js 的載入**：範本不載入，第一次需要 3D 時才由 `gift-fx.js` dynamic import。
- **3D 畫布的位置**：由 `gift-fx.js` 插在 `#gift-layer` 後面，和主播送出影像用的 `#filter-canvas` 是不同的元素。
- **gift-fx.js 沒載入時**：`watch.js`／`broadcast.js` 照舊是「禮物特效：開／關」兩段，Codex 的 `tests/test_media_pages.mjs` 測的就是這個情況。
- **量測用的唯讀資訊**：`globalThis.StreamTogetherGiftFx.stats()` 回傳目前模式、改用平面的原因，以及最近幾段 3D 演出的幀時間（rAF 間隔）。

## 第 5 階段：實機量測

### 環境與方法

| 項目 | 內容 |
|---|---|
| 日期 | 2026-11-30 |
| 機器 | Windows 11、NVIDIA GeForce GTX 1650；WebGL 走 ANGLE（Direct3D11） |
| 瀏覽器 | 無頭 Chrome 158，devicePixelRatio 1。主播與觀眾是同一個 Chrome 的兩個獨立瀏覽環境 |
| 網站 | `feature/gift-3d`，全新暫存 SQLite，埠 5006，單一直播間 |
| 影像 | Chrome 的假攝影機，1280×720、約 20 fps |
| 帳號 | 每輪都註冊新的主播與觀眾（帳號加時間戳），註冊後先確認已登入才繼續。觀眾領每日點數後共 1,500 點，四個禮物送完剩 740 點 |

- **幀時間**：用 CDP 錄 DevTools Performance 的 trace（和 Performance 面板錄的是同一種資料），取觀眾頁 `DrawFrame` 事件的間隔，也就是畫面實際更新的間隔。
  - 「從按下」：按下送禮到演出結束前 0.3 秒，含下載、建立 WebGL 與預熱。
  - 「演出中」：3D 畫面出現（`.gift-3d-stage` 的 `data-tier` 變成該等級）到演出結束前 0.3 秒。
  - 另外記下 `StreamTogetherGiftFx.stats()` 的 rAF 間隔，也就是 3D 動畫本身的幀時間。主執行緒卡住時，影像照常更新，只有 rAF 看得出來；GPU 程序卡住時，整頁停住，`DrawFrame` 才看得出來。
  - 無頭模式的畫面更新間隔約 8.3 ms（約 120 Hz），沒有特效時平均也是 8.3～8.5 ms。
- **WebRTC**：觀眾頁 `getStats()` 的 inbound-rtp（video），和 `chrome://webrtc-internals` 顯示的是同一組計數器。
  - 每個區間取頭尾兩次的差：framesDropped、freezeCount 的增加量，以及 jitterBufferDelay ÷ jitterBufferEmittedCount 的每幀平均。
  - 主要結果那一輪不錄 trace，避免錄製本身的負擔影響數字。
- 量測腳本是一次性的工具，沒有放進 repo。

### 量測後做的修正

| 修正前的量測看到的問題 | 修正 |
|---|---|
| 每段演出結束釋放 material 時，Three.js 也刪掉著色器程式；下一段開場重新編譯，單幀卡 90～240 ms | `prepare()`：第一個 3D 禮物前預熱四種演出，留住一組 material（見上面「3D 演出」的「效能」） |
| 每一幀讀 `canvas.clientWidth`，在 rAF 裡強迫重新排版，單幀最多 69 ms | 改用 ResizeObserver |

### 幀時間

以下兩輪都是修正後的程式。同一頁依序送玫瑰、蛋糕、火箭、皇冠，玫瑰是這頁第一個 3D 禮物。單位 ms，括號是超過 33 ms 的幀數。

第二輪：

| 等級 | 開演延遲 | 從按下：平均／最差 | 演出中：平均／p95／最差 | 3D 動畫 rAF：平均／最差 |
|---|---|---|---|---|
| 沒有特效（對照，3 秒） | — | — | 8.45／9.24／48.5（1） | — |
| 玫瑰（第一個 3D） | 2,034 | 15.71／**779.4**（7） | 11.82／11.19／**604.3**（2） | 8.68／66.7 |
| 蛋糕 | 37 | 8.42／28.1（0） | 8.42／9.43／28.1（0） | 8.43／25.0 |
| 火箭 | 108 | 8.54／58.2（2） | 8.53／9.31／58.2（2） | 8.75／83.5 |
| 皇冠 | 51 | 8.34／20.0（0） | 8.34／9.18／18.2（0） | 8.46／33.4 |

第一輪（這輪只算「演出中」）：

| 等級 | 開演延遲 | 演出中：平均／p95／最差 | 3D 動畫 rAF：平均／最差 |
|---|---|---|---|
| 沒有特效（對照，3 秒） | — | 8.33／8.79／13.7（0） | — |
| 玫瑰（第一個 3D） | 2,554 | 8.58／8.90／81.6（1） | 8.74／91.7 |
| 蛋糕 | 39 | 8.32／9.29／15.0（0） | 8.41／16.7 |
| 火箭 | 32 | 8.32／9.33／12.0（0） | 8.66／108.5 |
| 皇冠 | 51 | 8.35／9.32／17.6（0） | 8.46／24.9 |

- **第二個起的禮物**：
  - 蛋糕、火箭、皇冠的平均和沒有特效時相同（8.3～8.5 ms），p95 都在 9.5 ms 以下。
  - 最差的幾幀出現在開場：第二輪的火箭有一個 69 ms 的主執行緒工作（其中 Layout 60 ms），第一輪的火箭有一個 109 ms 的。
  - 兩輪都沒有觸發「太慢改用平面」。
- **第一個 3D 禮物會讓整頁停頓**：建立 WebGL、環境圖與預熱都在這時候。
  - 按下後 2.0～2.6 秒才開演；平面特效是立刻開演。
  - GPU 程序的主執行緒有幾個長工作，最長的三個：第二輪 272、144、768 ms，第一輪 353、251、767 ms。這段期間整頁都不更新，包括直播影像。
  - 最長的畫面停頓：第二輪 779 ms，第一輪 774 ms。第一輪的停頓都在開演前，所以「演出中」沒有算到。
  - 768 ms 那一段是預熱編譯：觀眾頁主執行緒同時在 `GetProgramiv` 等了 770 ms。`compileAsync` 在這個環境沒有讓編譯在背景進行。
  - 第二輪在玫瑰演出中段（花瓣炸開之後）另有一次 604 ms 的 GPU 程序長工作，第一輪沒有。原因未查證，可能是 ANGLE 在第一次實際繪製時才編譯的著色器變體。

### WebRTC（觀眾端）

不錄 trace 的一輪：同一頁先等 5 秒，送玫瑰當第一個 3D 禮物，再送兩次皇冠。

| 區間 | 長度 | framesDropped 增加 | jitterBufferDelay（每幀平均） | freezeCount 增加 | 解碼幀數 |
|---|---|---|---|---|---|
| 送禮前 | 5.1 s | 0 | 3.3 ms | 0 | 101 |
| 第一個 3D 禮物（玫瑰，含載入與預熱） | 6.1 s | **13** | 8.2 ms | **3** | 109 |
| 安靜 1 | 5.1 s | 0 | 9.5 ms | 0 | 102 |
| 安靜 2 | 5.1 s | 0 | 7.7 ms | 0 | 103 |
| 皇冠 1 演出中 | 5.2 s | 0 | 10.9 ms | 0 | 104 |
| 皇冠 1 之後 | 5.1 s | 0 | 9.2 ms | 0 | 103 |
| 皇冠 2 演出中 | 5.1 s | 0 | 8.2 ms | 0 | 102 |
| 皇冠 2 之後 | 5.1 s | 0 | 8.1 ms | 0 | 100 |

- **皇冠**：
  - 演出中 framesDropped、freezeCount 都沒有增加。
  - jitterBufferDelay 是 8.2～10.9 ms，前後安靜時是 7.7～9.5 ms，在同一範圍，看不出明顯變化。
- **第一個 3D 禮物**：這 6.1 秒掉 13 幀、凍結 3 次。這段包含載入與預熱，也就是上面錄 trace 時量到整頁停頓的那段（這一輪沒錄 trace，無法對到確切時間點）。
- **jitterBufferDelay 變大**：送禮前 3.3 ms，之後都在 8～11 ms。沒有「同樣時間不送禮」的對照，分不出原因是第一個禮物的停頓，還是連線後本來就會變化。
- **錄 trace 的兩輪**：也記了皇冠前／中／後，但錄製本身會增加負擔，僅供參考。
  - framesDropped 都沒有增加。
  - jitterBufferDelay：第二輪 15.5／11.7／12.2 ms，第一輪 8.8／6.6／10.8 ms。
  - 第一輪在皇冠前、後各有 1 次凍結，演出中沒有。

### 未量測

| 項目 | 原因 |
|---|---|
| 有畫面的 Chrome、手動操作 Performance 面板 | 這次用無頭 Chrome 透過 CDP 錄同一種 trace。面板上的 Frames 要人工看（人工驗收第 9 步） |
| 其他顯示卡（內顯、筆電省電模式）、Mac、手機（iOS Safari、Android Chrome） | 只有這一台機器。第一個禮物的停頓和顯示卡、驅動、ANGLE 後端有關，換機器要重量 |
| devicePixelRatio 大於 1（pixelRatio 上限 1.5 的情況） | 無頭模式 DPR 是 1 |
| 真實攝影機、主播與觀眾在不同網路 | 這次主播與觀眾在同一台機器，用假攝影機 |
| 主播後台播 3D 預覽時，對送出影像（outbound-rtp）的影響 | 這次只量觀眾頁；主播頁預設簡易 |
| 自動改用平面（太慢、WebGL 遺失、減少動態）在實機上的觸發 | 量測中沒有發生（`degraded` 一直是 `null`）。單元測試有測，實機見人工驗收第 6 步 |
| 長時間直播、大量禮物下的記憶體 | 每輪只送 3～4 個禮物 |
| 同樣時間不送禮時的 jitterBufferDelay | 見上面「jitterBufferDelay 變大」 |

### 待決定：第一個 3D 禮物的停頓

這個 PR 先不改，選項：

| 選項 | 效果 | 代價 |
|---|---|---|
| 維持現狀 | 每頁只停一次，之後的禮物都順 | 第一個禮物晚 2.0～2.6 秒開演，整頁停約 0.8 秒 |
| 不預熱，只留住用過的 material | 第一個禮物少了預熱編譯那一段 | 每一級第一次開場改成卡一下（修正前量到開場重新編譯單幀 90～240 ms）；建立 WebGL 與環境圖的停頓仍在 |
| 減少著色器種類（統一 material 設定） | 縮短編譯時間（縮短多少未量測） | 要改演出外觀，改完要重新量測 |
| 頁面閒置時就載入並預熱 | 停頓移到送禮以外的時間 | 違反「第一次需要 3D 時才 dynamic import」；停頓仍在，只是換時間 |

## 人工驗收（本機 5006 埠）

準備：
1. 在 `feature/gift-3d` 的 worktree 用全新的暫存 SQLite 開網站：

   ```powershell
   $env:DATABASE_BACKEND = 'sqlite'
   $env:SQLITE_PATH = "$env:TEMP\st-gift3d-$(Get-Date -Format yyyyMMddHHmmss).sqlite3"
   $env:MULTIROOM_ENABLED = '0'
   $env:PORT = '5006'
   $env:SECRET_KEY = [guid]::NewGuid().ToString('N') * 2
   & <repo 根目錄>\.venv\Scripts\python.exe app.py
   ```

2. **主播**：Chrome 一般視窗開 `http://127.0.0.1:5006/register`，註冊新帳號，到 `/broadcast` 按「開始直播」。
3. **觀眾**：另一個 Chrome 個人資料開 `/register`，註冊新帳號（1000 點），到 `/watch`，按「領取今日點數」（＋500，共 1500 點）。

步驟：
1. 觀看頁的「禮物特效」按鈕寫「禮物特效：3D」。
2. 依序送禮，確認演出。四種共 760 點，1500 點夠用：
   - 玫瑰（10 點）：約 2.5 秒，從右上方旋轉飛入，花瓣炸開飄落。
   - 蛋糕（50 點）：約 3.5 秒，彈跳落下，蠟燭火焰閃爍，兩側噴彩帶。
   - 火箭（200 點）：約 4 秒，從左下飛過，有火焰與煙霧，在空中炸成紫金色煙火。
   - 皇冠（500 點）：約 5 秒，畫面變暗、光束、金屬皇冠旋轉降落、寶石光暈、金幣雨、落地時輕微震動。
   - 每段下方都有「名字 送了 禮物」。
3. **連送**：快速連按 3 次玫瑰。玫瑰不重播，多一圈亮點，×2、×3 會跳動。
4. **按鈕三段**：
   - 按一下變「簡易」，送禮時是原本的平面橫幅。
   - 再按變「關」，送禮時不顯示特效（聊天室與排行榜照常）。
   - 再按回「3D」。重新整理後記得最後的選擇。
5. **主播後台**：
   - 預覽上的禮物特效預設「簡易」（平面）。
   - 「預覽特效」選單選每一級，只在主播預覽上播 3D；觀眾頁沒有任何變化，點數不變。
6. **退路**：
   - 減少動態：觀眾頁 F12 → 右上角 ⋮ → More tools → Rendering → 「Emulate CSS media feature prefers-reduced-motion」選 reduce，送禮應改成平面。
   - WebGL 遺失：播放 3D 時在觀眾頁 Console 執行
     `document.querySelector('.gift-3d-canvas').getContext('webgl2').getExtension('WEBGL_lose_context').loseContext()`。
     應立刻改用平面，按鈕的滑鼠提示寫出原因，之後都用平面。
   - 太慢：F12 → Performance → CPU 選「20× slowdown」，連送幾個大禮物。連續約 3 秒變慢後，自動改用平面，重新整理後這個分頁仍是平面；關掉分頁重開才恢復。
7. **分頁隱藏**：連送幾個禮物後切到別的分頁 30 秒再回來。正在播的接著播完，排隊太久的不會補播。
8. **劇場模式**：演出中切換劇場模式，畫面跟著放大，不會變形太久。
9. **幀時間（有畫面的 Chrome）**：
   - 觀眾頁 F12 → Performance 錄製，送一個禮物，演出結束後停止，看 Frames 的幀時間。
   - 這頁第一個 3D 禮物應該看得到「第 5 階段」量到的停頓；之後的禮物應接近沒有特效時。
   - `globalThis.StreamTogetherGiftFx.stats()` 也列出每段的平均與最大幀時間（rAF 間隔）。
10. **WebRTC**：觀眾的 Chrome 先開 `chrome://webrtc-internals`，送皇冠，看 inbound-rtp（video）的 framesDropped 與 jitterBufferDelay／jitterBufferEmittedCount 有沒有明顯變化。

- **Console 會看到的訊息**：
  - 第一個 3D 禮物時有一次 `THREE.WebGLProgram: Program Info Log … warning X4122`。這是 Direct3D 著色器編譯器的精度提示，不是錯誤，演出照常。
  - `favicon.ico` 的 404 是原本就有的。

## 接手說明

- 分支 `feature/gift-3d`，Draft PR 連結 #94。每完成一個階段就 commit、push，並更新 PR 說明與上面的進度表。
- 五個階段都已完成。接下來是：
  - 等使用者決定第一個 3D 禮物的停頓怎麼處理（「第 5 階段」的「待決定」）。
  - 人工驗收（上面「人工驗收」的步驟）。
- 規則：
  - 不改扣點、價格、排行榜與資料庫。
  - Codex 的 `tests/test_media_pages.mjs`、`tests/test_chat_client.mjs` 不能改：`watch.js`、`broadcast.js` 只用 `globalThis.StreamTogetherGiftFx?.` 掛勾，不新增 import 或元素查詢。
  - #93 也改了 `watch.html`、`broadcast.html`：範本只加最小的掛勾，而且避開 #93 改過的那幾行。
- 本機測試：用全新的暫存 SQLite，埠 5006。
