# 質感播放器：控制列與觀看頁整理

照「質感版設計稿」（`docs/design/premium/Main.dc.html`、`Light.dc.html`）改版觀看頁的播放器，是質感主題（`PREMIUM-THEME.md`，#118）的第二部分。

- **只改前端**：templates、CSS、JS 與測試。伺服器事件、扣款、WebRTC、資料庫與 `/health` 等伺服器路由都沒動。
- **保留結構**：原本的按鈕、選單與卡片都是同一個節點，只是搬位置或換上圖示；id 不變，原本的程式照常更新它們。
- **不載入外部資源**：圖示是範本裡的線條圖示（`templates/_icons.html`），不用 emoji。

## 自訂控制列

取代 `<video>` 的原生控制。`player-controls.js` 載入後才關掉 `<video controls>`，沒有 JavaScript 時仍有原生控制。

影片底部一條，底部漸層加深（下緣約 85% 黑），任何畫面上的白色圖示都看得清楚：

| 位置 | 內容 |
|---|---|
| 左 | 播放／暫停、靜音＋音量滑桿、紅點「直播中」與已直播時間 |
| 右 | 彈幕、字幕、禮物特效、同台（只在有來賓上台時出現）、齒輪、劇場模式、全螢幕 |

- **只有圖示**：
  - 開：白色圖示＋下方 2px 紫線。
  - 關：灰色圖示＋斜線。劇場模式與同台是版面選擇，關的時候維持白色、不畫斜線。
  - 滑鼠移上或鍵盤聚焦時，在按鈕上方顯示名稱與狀態，例如「字幕：開」。
- **沿用原本的按鈕**：`#danmaku-toggle`、`#caption-toggle`、`#gift-fx-toggle`、`#cohost-layout-toggle`、`#theater-toggle`、`#fullscreen-toggle` 都是原本的節點。
  - 原本寫進按鈕的文字（例如「彈幕：開」）改寫到按鈕內的隱藏文字 `.control-label`，螢幕閱讀器仍讀得到。
  - 寫入的程式是原本的那幾個（`watch.js`、`captions.js`、`gift-fx.js`、`theater.js`、`notify.js`、`player-fullscreen.js`、`cohost-layout.js`），各自只多一行：有 `.control-label` 時寫進去，沒有時寫進按鈕本身，所以其他頁面與測試的假元素行為不變。
  - `aria-label` 與 `title` 由 `watch-ui.js` 跟著這段文字更新，`aria-pressed` 照舊由各自的程式設定。
  - 這幾個檔案沒有新增 import：Codex 的 `tests/test_media_pages.mjs` 把 `watch.js` 與 `theater.js` 當成 data: 模組載入，只認得原本的 import。
- **播放、音量**（`player-controls.js`）：
  - 播放／暫停直接控制 `<video>`；沒有影音時停用。自動播放被瀏覽器擋下時，照舊由畫面中央的「播放影像與聲音」處理（`watch.js`）。
  - 音量滑桿記在這個瀏覽器（`streamtogether.playerVolume`）；拉到 0 等於靜音。靜音不記，避免下次開頁沒有聲音。
- **淡出**（`watch-ui.js` 的 `IdleControls`）：
  - 滑鼠 3 秒不動就淡出，滑鼠離開播放器時立即淡出。
  - 暫停時（含還沒開始播放）、齒輪選單打開時、鍵盤焦點在控制列裡時不淡出。只認鍵盤焦點（`:focus-visible`），用滑鼠按過開關後照樣淡出。
  - 觸控裝置：點一下影片顯示或隱藏；點控制列只是操作按鈕，保持顯示。
  - 沒在直播時一直顯示（劇場模式、全螢幕與設定仍可以用）。
- **應援棒**：控制列出現期間人海變暗（45%），圖示看得清楚。
- **字幕**：控制列出現期間往上讓位。
- **全螢幕**：沿用 `player-fullscreen.js`（整個 `#watch-player` 全螢幕）；iPhone 等不支援的瀏覽器改用影片的原生全螢幕。
- **窄的播放器**：寬度 36rem 以下按鈕縮小、先收起音量滑桿與時間；27rem 以下再收起劇場模式與「直播中」。

## 齒輪選單

控制列上方的玻璃選單（原本的 `<details id="quality-menu">`），每一項有文字與開關，整列都可以點：

| 項目 | 元素 | 記在哪裡 |
|---|---|---|
| 畫質 | 原本的 `#quality-select`（`watch.js`） | 伺服器（這個分頁） |
| 語音朗讀 | 原本的 `#tts-toggle`（`watch.js`），從控制列搬進來 | 這個瀏覽器 |
| 提示音 | 原本的 `#notify-sound`（`notify.js`），從控制列搬進來 | 這個瀏覽器 |
| 顯示應援棒 | 原本的 `#crowd-toggle`（`crowd-lightsticks.js`） | 這個瀏覽器 |

- 開關：勾選框用 `appearance: none` 畫成開關；`aria-pressed` 的按鈕也畫成同一種開關。
- 鍵盤（`player-controls.js` 的 `GearMenu`）：
  - 在齒輪上按 Enter 或空白鍵打開，按向下鍵進入選單。
  - 方向鍵上下、Home、End 在項目之間移動，畫質清單裡的上下鍵留給清單本身換選項。
  - Esc 收起並把焦點放回齒輪；這個 Esc 標記為已處理，劇場模式不會跟著離開。
  - 按到外面照舊由 `shell.js` 收起。
- 打開時限制高度：放在控制列與頂部導覽列之間，太高時選單內捲動（全螢幕時不扣導覽列）。
- 原本的「顯示畫質徽章」（`#quality-badge-toggle`）留在 DOM 裡保持勾選，`quality-badge.js` 照常運作；畫面上收起。

## 測試

- `tests/test_premium_player_client.mjs`：
  - 淡出與保持顯示的條件（暫停、選單、鍵盤焦點）、滑鼠離開、觸控點一下顯示或隱藏。
  - 開關的名稱與狀態（`aria-label`、`title` 跟著隱藏文字）、原本的程式把文字寫進隱藏文字。
  - 播放／暫停、靜音與音量、記住的音量。
  - 齒輪選單的鍵盤操作與高度。
- `tests/test_premium_player.py`：範本掛勾、控制列與齒輪選單的內容、載入順序、打包清單、樣式。
