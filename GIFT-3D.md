# 3D 禮物特效（#94）

觀看頁的禮物特效從平面橫幅改成 Three.js 的 3D 演出，依價格分四級；平面的 GiftAlerts 保留，當作退路。

## 目前進度

| 階段 | 內容 | 狀態 |
|---|---|---|
| 1 | Three.js vendor 檔、雜湊測試、打包清單 | 完成 |
| 2 | `gift-fx.js`：決定 3D 或平面、排隊、連送、三段偏好、退路判斷 | 未開始 |
| 3 | `gift-3d.js`：四種等級的 3D 演出、資源釋放 | 未開始 |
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

## 接手說明

- 分支 `feature/gift-3d`，Draft PR 連結 #94。每完成一個階段就 commit、push，並更新 PR 說明與上面的進度表。
- 規則：
  - 不改扣點、價格、排行榜與資料庫。
  - Codex 的 `tests/test_media_pages.mjs`、`tests/test_chat_client.mjs` 不能改：`watch.js`、`broadcast.js` 只用 `globalThis.StreamTogetherGiftFx?.` 掛勾，不新增 import 或元素查詢。
  - #93 也改了 `watch.html`、`broadcast.html`：範本只加最小的掛勾，而且避開 #93 改過的那幾行。
- 本機測試：用全新的暫存 SQLite，埠 5006。
