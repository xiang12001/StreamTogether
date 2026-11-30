# 3D 禮物特效（#94）

觀看頁的禮物特效從平面橫幅改成 Three.js 的 3D 演出，依價格分四級；平面的 GiftAlerts 保留，當作退路。

## 目前進度

| 階段 | 內容 | 狀態 |
|---|---|---|
| 1 | Three.js vendor 檔、雜湊測試、打包清單 | 完成 |
| 2 | `gift-fx.js`：決定 3D 或平面、排隊、連送、三段偏好、退路判斷 | 完成（還沒接到頁面） |
| 3 | `gift-3d.js`：四種等級的 3D 演出、資源釋放 | 完成（還沒接到頁面） |
| 4 | 範本與頁面掛勾、「禮物特效」三段按鈕、主播後台「預覽特效」 | 未開始 |
| 5 | 完整回歸、5006 埠實機量測（幀時間、webrtc 統計）、人工驗收步驟 | 未開始 |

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
- **載入時機**：頁面載入時不下載。第一次需要 3D 演出時，`gift-fx.js` 才用 dynamic import 載入；載入失敗就改用平面特效。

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
  - 每段結束釋放 geometry／material（Sprite 共用的 geometry 除外），畫布清成透明。
  - 不用 EffectComposer／bloom 後製。
- **錯誤處理**：
  - `webglcontextlost` 會阻止預設處理、停止演出並通知 gift-fx.js。
  - 演出中發生錯誤時也停下來並通知，改用平面特效。
  - `dispose()` 釋放 renderer、共用貼圖與環境圖，並立即釋放 WebGL context。

## 接手說明

- 分支 `feature/gift-3d`，Draft PR 連結 #94。每完成一個階段就 commit、push，並更新 PR 說明與上面的進度表。
- 規則：
  - 不改扣點、價格、排行榜與資料庫。
  - Codex 的 `tests/test_media_pages.mjs`、`tests/test_chat_client.mjs` 不能改：`watch.js`、`broadcast.js` 只用 `globalThis.StreamTogetherGiftFx?.` 掛勾，不新增 import 或元素查詢。
  - #93 也改了 `watch.html`、`broadcast.html`：範本只加最小的掛勾，而且避開 #93 改過的那幾行。
- 本機測試：用全新的暫存 SQLite，埠 5006。
