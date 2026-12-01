# 3D 禮物特效（#94）

觀看頁的禮物特效從平面橫幅改成 Three.js 的 3D 演出，依價格分四級；平面的 GiftAlerts 保留，當作退路。

## 目前進度

| 階段 | 內容 | 狀態 |
|---|---|---|
| 1 | Three.js vendor 檔、雜湊測試、打包清單 | 完成 |
| 2 | `gift-fx.js`：決定 3D 或平面、排隊、連送、三段偏好、退路判斷 | 完成 |
| 3 | `gift-3d.js`：四種等級的 3D 演出、資源釋放 | 完成 |
| 4 | 範本與頁面掛勾、「禮物特效」三段按鈕、主播後台「預覽特效」 | 完成 |
| 5 | 完整回歸、5006 埠實機量測、量測後的效能修正、人工驗收步驟 | 完成 |
| 6 | 消除第一個 3D 禮物的卡頓：拿掉環境圖、改用 matcap、頁面載入後提前暖機；預覽選單只寫等級 | 完成（人工驗收還沒做） |
| 7 | 主播頁預設 3D、載入後暖機；主播端送出影像的量測與自動退回 | 進行中：預設與暖機完成；**主播端量測與自動退回未完成** |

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
| `LICENSE.txt` | `LICENSE`，未修改（加 `.txt` 才會進開發版封裝） | 1,081 | `8b378ebe60e2fe500158cb0ac71cb5e8b7d92953c2abcc63a0eb90499653b5bc` |

- **為什麼是 r185、為什麼有兩個 build 檔**：
  - 最新的 r187（`three@0.187.0`）在 npm 與官方 GitHub 都沒有 `three.module.min.js`；r186 起不再附壓縮版。
  - r171 起 `three.module.min.js` 會 `import` 同資料夾的 `three.core.min.js`，所以兩個都要帶。
  - 使用者選擇 r185：最後一個附壓縮版的版本。兩個檔共約 751 KB，壓縮傳輸約 190 KB；r187 未壓縮版要 2.13 MB。
- **拿掉的 `RoomEnvironment.js`**（第 6 階段）：
  - 原本從 `examples/jsm/environments/` 複製一份（改了 import 路徑），搭配 PMREMGenerator 做皇冠的環境反光。
  - 量測發現它是第一個 3D 禮物最大的停頓（見「效能量測」），已刪除檔案、雜湊測試與打包清單；金屬感改用 matcap。
- **雜湊鎖定**：`tests/test_gift_3d.py` 檢查三個檔案的 SHA-256，並確認 `RoomEnvironment.js` 不在了；換版本時要一起更新測試、本文件與 PR 說明。
- **載入時機**：範本不載入 Three.js。頁面 load 之後閒置時，`gift-fx.js` 才 dynamic import 並暖機（見下一節）。

## 調度：`static/js/gift-fx.js`

- **掛勾**：
  - `watch.js`（`page: "watch"`）與 `broadcast.js`（`page: "studio"`）用 `globalThis.StreamTogetherGiftFx?.attach({ page, alerts, toggle })` 取得 GiftFx。
  - 它的 `show`／`clear`／`setEnabled` 和 GiftAlerts 用法相同。這個檔案沒載入時，兩個頁面照舊只用 GiftAlerts。
- **暖機**（第 6 階段）：頁面 `load` 之後，用 `requestIdleCallback` 排一次（最多等 5 秒；瀏覽器沒有 `requestIdleCallback` 時改用 `setTimeout` 1.5 秒）。
  1. 先用暫時的 canvas 試 WebGL，沒有就不下載 Three.js。
  2. dynamic import Three.js 與 `gift-3d.js`。
  3. 建立 WebGLRenderer 與 matcap 貼圖。
  4. 編譯四級的著色器，並在隱藏的畫布上畫一次。
  5. 讓文字層與畫布「出現」兩幀再停 0.1 秒（文字層 1% 不透明、畫布透明，看不出來）。瀏覽器第一次畫文字層與合成畫布的準備在這時做完。示範文字不念給螢幕閱讀器（`aria-live="off"`、`aria-hidden`）。分頁隱藏、畫面不更新時最多等 0.4 秒。
  - 偏好是「簡易」或「關」、減少動態、沒有 WebGL，或這次瀏覽已經改用平面時，不暖機。切回 3D、從往返快取回到頁面（`pageshow`）時再排。
  - **暖機完成前收到的禮物用平面特效，不等。** 完成後的禮物才用 3D。
  - 主播後台也預設 3D（第 7 階段，使用者決定；原本預設「簡易」），和觀看頁一樣在 load 之後閒置時暖機，不等第一次預覽或送禮。主播後台在按「開始直播」之前不開鏡頭，頁面大多閒著，load 之後很快就會暖機（實測時間待第 7 階段的量測整理）。
  - 「預覽特效」不論目前模式，能用 3D 就用 3D；還沒暖機時先暖機再播。
  - 各段時間在 `StreamTogetherGiftFx.stats().warmup`，也用 `performance.mark`（`gift-fx:warmup-start` 等）標在 DevTools Performance 上。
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
  - 兩頁都預設 3D（主播頁原本預設簡易，第 7 階段改成 3D）；存在 localStorage（`streamtogether.giftfx.mode`、`streamtogether.giftfx.studio.mode`），讀寫都包在 try/catch。
  - 存過偏好的瀏覽器照舊用存的值：選過「簡易」或「關」的主播不會被改成 3D。只有按過按鈕才會存，沒按過的用新的預設。
  - 原本兩段開關的 key 會同步寫入：之前選了「關」的人換成三段後仍是「關」；gift-fx.js 沒載入時，舊開關也記得。
- **退路**：以下情況改用平面 GiftAlerts。

  | 情況 | 處理 |
  |---|---|
  | 沒有 WebGL | 暖機時先用暫時的 canvas 試，沒有就不下載 Three.js |
  | prefers-reduced-motion | 不暖機；每則禮物都看一次系統設定 |
  | webglcontextlost | 釋放 WebGL，這一頁之後都用平面 |
  | 幀時間過長 | 連續 3 秒、每秒平均每幀超過 33 ms 就降級，並記在 sessionStorage（這次瀏覽、含重新整理） |
  | Three.js 載入失敗或超過 10 秒 | 暖機失敗，改用平面，這一頁不再重試 |
  | 建立 WebGLRenderer 失敗 | 同上 |

  降級時，正在播與排隊中的禮物會交給 GiftAlerts，連送次數照樣累加。
- **分頁隱藏**：暫停演出與計時器，不開始新的；排隊超過 20 秒的禮物在隱藏與回到前景時清掉。
- **清除與釋放**：
  - 停播、換場、斷線時 `clear()` 清掉 3D 與平面、佇列與計時器。
  - `pagehide` 時釋放 WebGLRenderer 並移除畫布；從往返快取回來時再暖機。
- **畫布**：放在 `#gift-layer` 後面、同一個播放器框裡，暖機時建立（沒演出時由 CSS 隱藏）。
  - 寄件人名稱與 ×N 是疊在上面的 DOM，一律 textContent。
  - 文字層是 `aria-live`，畫布對螢幕閱讀器隱藏。
- **pixelRatio**：觀看頁最多 1.5，主播頁固定 1。

## 3D 演出：`static/js/gift-3d.js`

`gift-fx.js` 暖機時 dynamic import 這個檔案與 Three.js，傳入 `THREE`。這個檔案自己不 import Three.js，測試可以換成假的 renderer。

模型全部用 Three.js 幾何體在程式裡組出來，沒有下載模型或貼圖檔；光暈與 matcap 貼圖都是程式畫的。顏色配合紫色主題（#7C3AED）與金色。

| 等級 | 演出 |
|---|---|
| 皇冠（5 秒） | 畫面變暗到 55% 再恢復；五道從上方打下的光束；金屬皇冠（環、上下金邊、五個尖角與珍珠、寶石）旋轉降落並略為回彈；寶石光暈閃爍；落地時一圈金光、約半秒輕微鏡頭震動；40 枚金幣分批落下翻轉 |
| 火箭（4 秒） | 火箭從左下畫面外沿曲線飛到右上方，邊飛邊自轉；噴嘴有閃爍的火焰光暈、火花與煙霧粒子；55% 時炸開（閃光＋兩波紫金色煙火） |
| 蛋糕（3.5 秒） | 兩層蛋糕從上方彈跳落下，第一次落地壓扁一下；三根蠟燭火焰閃爍；落地時從兩側噴出 90 條彩帶 |
| 玫瑰（2.5 秒） | 玫瑰從右上方旋轉飛入；45% 時 48 片花瓣炸開，翻轉飄落 |

- **材質**（第 6 階段）：
  - 模型都用 `MeshMatcapMaterial`，不需要燈光與環境圖。
  - matcap 是程式畫的 128×128「打好光的小球」，有 OffscreenCanvas 就用，沒有就用 canvas 2D。
    - 金、銀、紫：金屬，有天空／地面的反射、一道柔光箱亮帶、主高光與邊緣光。
    - 寶石：偏亮、中心更亮，看起來像在發光。
    - satin：柔和的白，靠 material 的顏色上色（蛋糕、花瓣、彩帶、珍珠）。
  - 同一張 matcap＋同一個顏色只建一個 material，整頁共用（`engine.material(kind, color)`），全部雙面。
  - 小物件（金幣、彩帶、花瓣）都用 instanced＋每個的顏色。
  - 需要編譯的著色器只有 5 種：
    - matcap（一般）
    - matcap（instanced）
    - 光束（MeshBasicMaterial）
    - 光暈（SpriteMaterial）
    - 粒子（PointsMaterial）
  - 粒子與光暈 sprite 和原本相同。
- **時間軸**：動畫都用 0～1 的進度撰寫。排隊時縮短成 1.5 秒也會完整播完，金幣、彩帶從落地那一刻才開始。
- **連送**：在主角附近加一圈亮點，不換模型、不重播。
- **效能**：
  - 整頁一個 WebGLRenderer，`alpha`、`powerPreference: "low-power"`。
  - 只在演出時跑 requestAnimationFrame；每幀最多前進 50 ms。
  - 粒子（含金幣、彩帶、花瓣）同時最多 600 個。
  - 暖機（`prepare()`）：四種演出各建一次，用 `compileAsync` 編譯著色器，再在隱藏的畫布上實際畫一次後清掉。瀏覽器有些著色器版本要到真正繪製時才準備。最多等 4 秒（`PREPARE_TIMEOUT_MS`），失敗或逾時照常。
  - 每段結束釋放這一段的 geometry 與自己的 material（Sprite 共用的 geometry 除外），畫布清成透明。
  - 共用的 matcap material，以及暖機留下的一組光暈／光束／粒子 material，在整頁釋放時才釋放，著色器程式因此留在快取。
  - 畫布大小由 ResizeObserver 通知，下一幀才重設；動畫每一幀都不讀版面。每段開場讀一次。
  - 不用 EffectComposer／bloom 後製。
- **錯誤處理**：
  - `webglcontextlost` 會阻止預設處理、停止演出並通知 gift-fx.js。
  - 演出中發生錯誤時也停下來並通知，改用平面特效。
  - `dispose()` 釋放 renderer、共用的 material 與貼圖，並立即釋放 WebGL context。

## 頁面掛勾

| 檔案 | 改了什麼 |
|---|---|
| `templates/watch.html`、`templates/broadcast.html` | 只新增：`gift-fx.js` 放在 `watch.js`／`broadcast.js` 正前面；`gift-fx.css` 放在 `chat-compact.css` 前面。兩處都避開 #93 改過的行 |
| `templates/broadcast.html` | 多一個「預覽特效」選單（`#gift-preview`），放在「禮物特效」按鈕旁；選項只寫「皇冠級／火箭級／蛋糕級／玫瑰級」 |
| `static/js/watch.js`、`static/js/broadcast.js` | `const gifts = 掛勾 ?? GiftAlerts`；按鈕的兩個函式各加一行「交給 gift-fx.js」。沒有新的 import 或元素查詢 |
| `static/css/gift-fx.css` | 畫布、文字層、×N 跳動、暖機時的預先顯示、預覽選單 |
| `deploy/package_release.py` | 新檔案加進正式封裝清單 |

- **Three.js 的載入**：範本不載入，由 `gift-fx.js` 在頁面載入後閒置時 dynamic import。
- **3D 畫布的位置**：由 `gift-fx.js` 插在 `#gift-layer` 後面，和主播送出影像用的 `#filter-canvas` 是不同的元素。
- **gift-fx.js 沒載入時**：`watch.js`／`broadcast.js` 照舊是「禮物特效：開／關」兩段，Codex 的 `tests/test_media_pages.mjs` 測的就是這個情況。
- **量測用的唯讀資訊**：`globalThis.StreamTogetherGiftFx.stats()` 回傳目前模式、改用平面的原因、暖機狀態與各段時間，以及最近幾段 3D 演出的幀時間（rAF 間隔）。

## 效能量測

### 環境與方法

| 項目 | 內容 |
|---|---|
| 日期 | 2026-11-30 |
| 機器 | Windows 11、NVIDIA GeForce GTX 1650；WebGL 走 ANGLE（Direct3D11） |
| 瀏覽器 | 無頭 Chrome 158，devicePixelRatio 1，視窗 1280×800。主播與觀眾是同一個 Chrome 的兩個獨立瀏覽環境 |
| 網站 | `feature/gift-3d`，每次都用全新的暫存 SQLite，埠 5006，單一直播間 |
| 影像 | Chrome 的假攝影機，1280×720、約 20 fps |
| 帳號 | 每輪都註冊新的主播與觀眾（帳號加時間戳），註冊後先確認已登入才繼續。觀眾領每日金額後共 NT$1,500 |

- **幀時間**：用 CDP 錄 DevTools Performance 的 trace（和 Performance 面板錄的是同一種資料），取**觀眾頁那個程序**的 `DrawFrame` 間隔，也就是畫面實際更新的間隔。
  - trace 是整個瀏覽器的，主播頁的畫格也在裡面，所以用 `/watch` 所在的程序過濾。第 5 階段沒有過濾，見下面「第 5 階段的更正」。
  - 無頭模式的畫面更新間隔約 8.3 ms（約 120 Hz），沒有特效時平均也是 8.3～8.5 ms。
- **冷快取**：
  - Chrome 的 GPU 程序會快取編譯好的著色器，同一個瀏覽器裡的第二個觀看頁不會再卡。所以每一輪都開全新設定檔的瀏覽器。
  - 帳號設定時觀眾的特效先設「簡易」，確保量到的那次重新整理才是第一次暖機。
  - 顯示卡驅動自己的著色器快取（不在瀏覽器設定檔裡）無法清除。
- **一輪的流程**：
  - **錄 trace 的一輪**：重新整理觀看頁（量頁面載入與暖機），再依序送玫瑰、蛋糕、火箭、皇冠。每一級都是這頁的第一個，玫瑰也是這頁的第一個禮物。最後再送一個皇冠截圖（開演後 2.75 秒）。
  - **WebRTC 的一輪**：另開一個瀏覽器、不錄 trace，用同樣的流程取觀眾端 `getStats()` 的 inbound-rtp（video）。計算每個區間 framesDropped、freezeCount 的增加量，區間是按下到演出結束後 0.6 秒。
- **分段**：用 `performance.mark` 標出各段。修改後的程式裡有這些標記；修改前的程式是量測時暫時加上，沒有提交。
- **GPU 程序的長工作**：看裡面在做什麼，分成 WebGL、頁面光柵化（`RendererRasterWorker`）和畫面呈現（Present）。
- 量測腳本是一次性的工具，沒有放進 repo。

### 修改前：第一個 3D 禮物的停頓組成

程式是第 5 階段的 `de7d3a8`。量了兩輪，時間從按下送禮算起，數字是「第一輪／第二輪」。

| 階段 | 開始 | 長度 | 期間最長的畫面停頓 | 那段停頓是什麼 |
|---|---|---|---|---|
| dynamic import／解析 Three.js | 47／42 ms | 67／84 ms | 和下一段同一個停頓 | — |
| 建立 WebGLRenderer | 115／127 ms | 335／384 ms | 299／357 ms | 頁面光柵化 250／276 ms（不是 WebGL；GPU 程序忙，建立 context 只能等） |
| PMREMGenerator＋RoomEnvironment | 453／512 ms | 834／938 ms | **608／675 ms** | **WebGL 606／652 ms（最大的一段）** |
| 著色器編譯（compileAsync） | 1,287／1,450 ms | 385／285 ms | 175／16 ms | 第一輪的 175 ms 是頁面光柵化；編譯本身沒有長停頓 |
| 開演第一幀 | 1,675／1,737 ms | 18／14 ms | 14／16 ms | — |

- 按下後 1.7 秒才開演，整段最差的一幀 608／675 ms，超過 50 ms 的幀各 5 個。
- WebRTC（另一輪）：這個禮物的區間掉 13 幀、凍結 2 次。

### 修改內容（第 6 階段）

| 項目 | 內容 |
|---|---|
| 拿掉 PMREMGenerator 與 RoomEnvironment | 金屬感改用程式畫的 matcap；`RoomEnvironment.js`、雜湊測試與打包清單一併刪除 |
| 合併材質 | 全部改成雙面的 MeshMatcapMaterial，同色共用。四級演出要編譯的著色器從 8 種（其中 4 種是 PBR 的 MeshStandardMaterial，另外還有環境圖自己用的）減到 5 種，都是不需要燈光的。種類依材質、雙面、透明、instanced 等組合計算，和 `tests/test_gift_3d_client.mjs` 用的算法相同 |
| 提前暖機 | 頁面 load 之後閒置時載入、建立 renderer、編譯並畫一次、預先顯示文字層（見「調度」） |
| 暖機完成前的禮物 | 用平面特效，不等 |
| 預覽選單 | 選項拿掉「（500 點以上）」這類說明 |

### 修改前後對照

修改後的數字來自最終程式：錄 trace 兩輪、WebRTC 一輪。

**暖機**（修改前沒有暖機，成本在第一個禮物裡）。數字是「第一輪／第二輪／WebRTC 那輪」，時間從頁面開始導覽算起：

| 項目 | 數字 |
|---|---|
| 開始 | 271／234／290 ms（load 事件後 37／24／41 ms） |
| 完成 | 661／704／632 ms |
| 總長 | **390／470／342 ms** |
| 載入 Three.js | 79／71／52 ms |
| 建立 renderer＋matcap | 65／62／58 ms（renderer 25／21／21，matcap 40／41／36） |
| 編譯＋畫一次 | 129／227／107 ms |
| 預先顯示文字層 | 117／110／126 ms（大部分是等畫面更新） |
| 影像開始播放 | 830／869／766 ms，**都在暖機完成之後** |
| 暖機期間最差的一幀 | 41.9／38.2 ms，沒有超過 50 ms 的幀 |
| 暖機期間最長的主執行緒工作 | 47.5／113.1 ms |
| WebRTC | 暖機時影像還沒開始播放，沒有可掉的幀 |

- **暖機超過 300 ms**：發生在頁面 load 事件之後幾十毫秒，在影像開始播放之前就完成。
  - 這段時間影像還沒出現，所以看不到停頓。
  - 主執行緒最長被佔用 113 ms，頁面在這時候對點擊的反應會慢一點。

**每一級的第一個禮物**（錄 trace，從按下到演出結束，單位 ms）：

| 禮物 | 修改前：最差的一幀（>50 ms 幾幀） | 修改後：最差的一幀（>50 ms 幾幀） | 修改前：掉幀／凍結 | 修改後：掉幀／凍結 |
|---|---|---|---|---|
| 玫瑰（這頁的第一個禮物） | 608.3（5）／675.1（5） | **228.1（3）／228.8（3）** | **13／2** | **0／1** |
| 蛋糕 | 28.4（0）／35.5（0） | 14.9（0）／16.0（0） | 0／0 | 0／0 |
| 火箭 | 60.5（2）／69.0（2） | 51.5（1）／54.4（2） | 0／0 | 0／0 |
| 皇冠 | 16.5（0）／35.7（0） | 14.2（0）／13.2（0） | 0／0 | 0／0 |

- **開演延遲**：玫瑰從 1.7 秒變成 43～53 ms；其他三級修改前 32～81 ms，修改後 31～58 ms。
- **目標「送禮時單幀 ≤ 50 ms、影像不掉幀」**：
  - 蛋糕、皇冠達成。
  - 火箭差一點：開場 0.1～0.25 秒有 1～2 幀 51～54 ms。修改前也有（60～69 ms）。GPU 程序裡是沒有標名的工作或畫面呈現（Present），不是 WebGL 或光柵化，原因未查證。
  - **這頁的第一個禮物沒有達成**：最差 228 ms、超過 50 ms 的 3 幀。掉幀從 13 幀變成 0，但還有 1 次凍結。原因見下一節。

### 第一個禮物剩下的停頓：頁面其他元件第一次出現

- 修改後，玫瑰（這頁第一個禮物）剩下的長工作全部是**頁面光柵化**（117、227、140 ms），沒有 WebGL。
- **對照**：特效設成「關」再送第一個禮物（不播 3D、也沒有平面橫幅），一樣有 211、230、176 ms 的停頓。GPU 程序的長工作都是頁面光柵化（60、146、231、174 ms）。
- 所以這些停頓不是 3D 特效造成的，是禮物送出時頁面其他元件第一次畫新的東西。
  - 時間點和聊天室的禮物行、排行榜（按下後約 0.1～0.2 秒），以及熱度列車每 3 秒一次的更新（`hype.js`）吻合。
  - 但沒有逐一關掉這些元件驗證（未量測）。
- 同一頁之後的禮物沒有這個停頓。
- 暖機最後預先顯示文字層，是否把文字層第一次光柵化的成本完全移走：因為和頁面其他元件同時發生，分不開（未量測）。
- 這部分不在 #95 的範圍，建議另開 issue 處理（例如頁面載入後也預先畫一次這些元件）。

### 外觀

| 修改前（PBR＋環境圖） | 修改後（matcap） |
|---|---|
| ![修改前的皇冠](docs/gift-3d/crown-before.png) | ![修改後的皇冠](docs/gift-3d/crown-after.png) |

- 兩張都是無頭 Chrome、同一個時間點（皇冠開演後 2.75 秒）的截圖，背景是假攝影機的畫面。
- 修改後：
  - 金色、珍珠、紫色寶石與光暈、金幣、光束都在。
  - 金屬的反光細節比原本少，比較像烤漆的金色；皇冠正面的金色比原本略深。
  - 第一版 matcap 的暗部太暗（皇冠正面變咖啡色），已調亮。
- 有畫面的 Chrome、不同螢幕上的觀感，要人工確認（人工驗收第 2 步）。

### 第 5 階段的更正

- **畫格取錯程序**：第 5 階段的幀時間有幾格取到主播頁的畫格。原本是挑 `DrawFrame` 最多的程序，主播頁和觀眾頁一樣多時，就變成先出現的那個。
- **改用觀眾頁重算**：差異都在 4 ms 內，結論不變。

  | 等級 | 第二輪（從按下）：平均／最差 | 第一輪（演出中）：平均／最差 |
  |---|---|---|
  | 沒有特效 | 8.45／49.2 | 8.33／13.8 |
  | 玫瑰（第一個 3D） | 15.92／776.2 | 8.58／81.6 |
  | 蛋糕 | 8.41／28.0 | 8.32／15.0 |
  | 火箭 | 8.56／58.0 | 8.32／11.8 |
  | 皇冠 | 8.34／18.2 | 8.35／17.6 |

- **「768 ms 那一段是預熱編譯」說錯了**：那時沒有分段標記，是推測。這次加上標記重量，最大的停頓在 PMREMGenerator＋RoomEnvironment；著色器編譯本身沒有長停頓（見上面的組成表）。
- WebRTC 那一輪是獨立的瀏覽器（冷快取），數字不受影響：第一個 3D 禮物掉 13 幀、凍結 3 次，皇冠演出中不掉幀。

### 未量測

| 項目 | 原因 |
|---|---|
| 有畫面的 Chrome、手動操作 Performance 面板 | 這次用無頭 Chrome 透過 CDP 錄同一種 trace。面板上的 Frames 要人工看（人工驗收第 11 步） |
| 其他顯示卡（內顯、筆電省電模式）、Mac、手機（iOS Safari、Android Chrome） | 只有這一台機器。暖機長度與停頓和顯示卡、驅動、ANGLE 後端有關，換機器要重量 |
| 回訪（瀏覽器已有著色器快取）的情況 | 每一輪都用全新設定檔，量的是第一次造訪。重開瀏覽器後快取是否仍有效沒有量 |
| devicePixelRatio 大於 1（pixelRatio 上限 1.5 的情況） | 無頭模式 DPR 是 1 |
| 真實攝影機、主播與觀眾在不同網路 | 主播與觀眾在同一台機器，用假攝影機 |
| 主播端播 3D 時，對送出影像（outbound-rtp）的影響 | 第 7 階段補量中，結果還沒整理（主播端量測未完成） |
| 頁面其他元件第一次光柵化的個別來源 | 見「第一個禮物剩下的停頓」 |
| 自動改用平面（太慢、WebGL 遺失、減少動態）在實機上的觸發 | 量測中沒有發生（`degraded` 一直是 `null`）。單元測試有測，實機見人工驗收第 8 步 |
| 長時間直播、大量禮物下的記憶體 | 每輪只送 4～5 個禮物 |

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
3. **觀眾**：另一個 Chrome 個人資料開 `/register`，註冊新帳號（預設 NT$1,000），到 `/watch`，按每日領取的按鈕（＋NT$500，共 NT$1,500）。#103（台幣顯示）合併前按鈕寫「領取今日點數」，合併後寫「每日領 NT$500」。

步驟：
1. **暖機**：
   - 觀看頁的「禮物特效」按鈕寫「禮物特效：3D」。
   - 頁面載入約 1 秒後，F12 Console 執行 `StreamTogetherGiftFx.stats().warmup`，`state` 是 `"ready"`，`phases` 有各段時間。
2. 依序送禮，確認演出。四種共 NT$760，NT$1,500 夠用：
   - 玫瑰（NT$10）：約 2.5 秒，從右上方旋轉飛入，花瓣炸開飄落。
   - 蛋糕（NT$50）：約 3.5 秒，彈跳落下，蠟燭火焰閃爍，兩側噴彩帶。
   - 火箭（NT$200）：約 4 秒，從左下飛過，有火焰與煙霧，在空中炸成紫金色煙火。
   - 皇冠（NT$500）：約 5 秒，畫面變暗、光束、金色皇冠旋轉降落、寶石光暈、金幣雨、落地時輕微震動。
   - 每段下方都有「名字 送了 禮物」。
   - 外觀和 `docs/gift-3d/crown-after.png` 比對，金屬與寶石的感覺可以接受。
3. **暖機完成前的禮物用平面**：
   - F12 → Network 把網速設成「Slow 3G」，重新整理，影像一出來就送玫瑰：應該是平面橫幅。
   - 等 `stats().warmup.state` 變成 `"ready"` 後再送，才是 3D。
4. **連送**：快速連按 3 次玫瑰。玫瑰不重播，多一圈亮點，×2、×3 會跳動。
5. **按鈕三段**：
   - 按一下變「簡易」，送禮時是原本的平面橫幅。
   - 再按變「關」，送禮時不顯示特效（聊天室與排行榜照常）。
   - 「簡易」或「關」時重新整理：`stats().warmup` 是 `skipped`，`reason` 是 `mode-simple`／`mode-off`（不暖機）。
   - 再按回「3D」：約 1 秒內 `state` 變成 `"ready"`。重新整理後記得最後的選擇。
6. **主播後台**：
   - 用沒存過偏好的瀏覽器（或新的 Chrome 個人資料）開 `/broadcast`：預覽上的按鈕寫「禮物特效：3D」。
   - 頁面載入約 1 秒後（還沒按「開始直播」），F12 Console 執行 `StreamTogetherGiftFx.stats().warmup`，`state` 是 `"ready"`。
   - 按一下切到「簡易」再重新整理：仍是「簡易」，`warmup.reason` 是 `mode-simple`（存過的偏好不會被改回 3D）。切回 3D 再繼續。
   - 「預覽特效」選單的選項只寫「皇冠級／火箭級／蛋糕級／玫瑰級」，沒有金額；滑鼠提示是「在本機預覽上播放一段禮物特效（不送出、不扣款）」。
   - 選一級：已經暖機，直接播 3D；只在主播預覽上播，觀眾頁沒有任何變化，餘額不變。
   - 開播後請觀眾送禮：主播預覽上也是 3D。
7. **畫面上看不到暖機**：重新整理觀看頁時，播放器上不應出現閃一下的文字或方框（暖機的預先顯示是 1% 不透明）。
8. **退路**：
   - 減少動態：觀眾頁 F12 → 右上角 ⋮ → More tools → Rendering → 「Emulate CSS media feature prefers-reduced-motion」選 reduce，送禮應改成平面；重新整理後 `stats().warmup.reason` 是 `reduced-motion`。
   - WebGL 遺失：播放 3D 時在觀眾頁 Console 執行
     `document.querySelector('.gift-3d-canvas').getContext('webgl2').getExtension('WEBGL_lose_context').loseContext()`。
     應立刻改用平面，按鈕的滑鼠提示寫出原因，之後都用平面。
   - 太慢：F12 → Performance → CPU 選「20× slowdown」，連送幾個大禮物。連續約 3 秒變慢後，自動改用平面，重新整理後這個分頁仍是平面；關掉分頁重開才恢復。
9. **分頁隱藏**：連送幾個禮物後切到別的分頁 30 秒再回來。正在播的接著播完，排隊太久的不會補播。
10. **劇場模式**：演出中切換劇場模式，畫面跟著放大，不會變形太久。
11. **幀時間（有畫面的 Chrome）**：
    - 觀眾頁 F12 → Performance 錄製，從重新整理開始（看暖機），再送幾個禮物，看 Frames 的幀時間。
    - 暖機在影像出來前完成；之後各級第一個 3D 演出應接近沒有特效時。
    - 這頁的第一個禮物可能還有約 0.2 秒的停頓，是頁面其他元件第一次出現（見「第一個禮物剩下的停頓」）。
    - `globalThis.StreamTogetherGiftFx.stats()` 也列出每段的平均與最大幀時間（rAF 間隔）。
12. **WebRTC**：觀眾的 Chrome 先開 `chrome://webrtc-internals`，送皇冠，看 inbound-rtp（video）的 framesDropped 與 jitterBufferDelay／jitterBufferEmittedCount 有沒有明顯變化。

- **Console 會看到的訊息**：`favicon.ico` 的 404 是原本就有的。原本第一個 3D 禮物時的 `THREE.WebGLProgram … warning X4122`（Direct3D 對 PBR 著色器的精度提示）在這次量測中已經沒有出現。

## 接手說明

- 分支 `feature/gift-3d`，Draft PR 連結 #94。每完成一個階段就 commit、push，並更新 PR 說明與上面的進度表。
- 接下來：
  - 人工驗收（上面的步驟）。
  - 這頁第一個禮物時，頁面其他元件第一次光柵化的停頓（約 0.2 秒）：不在 #95 範圍，建議另開 issue。
  - 火箭開場 1～2 幀 51～54 ms：修改前也有，原因未查證。
- 規則：
  - 不改扣款、價格、排行榜與資料庫。
  - 畫面上的金額用新台幣（固定 1 點 = NT$1，#98／#103）。要顯示金額時用 `gifts.js` 的 `formatTWD`（#103 合併後才有）；#103 合併後要 merge origin/main，並跑 `tests/test_twd_display.py` 的掃描。
  - Codex 的 `tests/test_media_pages.mjs`、`tests/test_chat_client.mjs` 不能改：`watch.js`、`broadcast.js` 只用 `globalThis.StreamTogetherGiftFx?.` 掛勾，不新增 import 或元素查詢。
  - #93 也改了 `watch.html`、`broadcast.html`：範本只加最小的掛勾，而且避開 #93 改過的那幾行。
- 本機測試：用全新的暫存 SQLite，埠 5006。
