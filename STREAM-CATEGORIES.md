# 直播分類（#72）

Demo 時只會有一場直播，但首頁要讓人看得出平台的完整樣子：分類一直顯示，內容都是真的直播，不放假的資料。

## 分類清單
固定寫在程式裡（`stream_categories.py`，前端 `static/js/stream-categories.js` 必須相同），不新增資料表：

| 代號 | 名稱 |
|---|---|
| `singing` | 唱歌 |
| `instrument` | 樂器演奏 |
| `chatting` | 聊天（預設） |
| `gaming` | 遊戲 |
| `learning` | 學習 |
| `other` | 其他 |

每個分類有自己的線條圖示（同全站的 24×24 線條風格，寫在 `stream-categories.js`，不用外部圖示庫）與顏色（`static/css/categories.css`，深淺主題各一組，文字一律用 `--text`）。

## 主播
- 主播後台「直播標題」下方的「分類」下拉選單，預設「聊天」。質感主題後畫面上改成六張可點選的封面小圖（radio 群組），select 留在 DOM 裡同步，見 [PREMIUM-THEME.md](PREMIUM-THEME.md)。
- 開播前選的分類跟著 `broadcast:start` 送出；直播中改選送 `broadcast:category`（`live_info.py`）。
- 和標題一樣只存在伺服器記憶體，停播後回到預設。限流規則與標題相同（每次登入任意 30 秒內最多 5 次），額度與改標題分開計算。
- 只有目前開播的主播（同一條連線、同一次登入、同一場）能改；不認得的代號回 `INVALID_INPUT`。

## 顯示
- `stream:state` 與 `/api/live` 多一個 `category` 欄位；多房間的 `/api/channels` 每個頻道多 `stream_category`（這一場的分類，沒在直播時為 `null`；和頻道資料的 `category` 不同）。
- 精選直播卡片、觀看頁資訊列（主播名稱旁）、左側欄都顯示分類標籤；直播中才顯示。
- 首頁精選直播下方「瀏覽分類」：一直顯示 6 張卡片（質感主題後是直式封面卡，插畫在 `static/img/categories/`），寫「N 個直播中」或「目前沒有直播」；有直播的排前面、加紅點。點卡片列出該分類的直播；沒有直播時顯示「這個分類還沒有人開播」與「開始直播」。卡片先由伺服器畫好，`category-browser.js` 每 15 秒更新（單房間讀 `/api/live`，多房間讀 `/api/channels?view=live`）。
- 多房間首頁（頻道目錄）也有同一個區塊；下面原本的篩選與分類連結是頻道資料的分類，兩者不同。

## 檔案
- 伺服器：`stream_categories.py`、`webrtc.py`（開播、狀態、停播清除）、`live_info.py`（`broadcast:category`、公開資料）、`channel_pages.py`、`rooms.py`、`app.py`。
- 前端：`static/js/stream-categories.js`、`stream-category.js`（主播選單、觀看頁標籤）、`category-browser.js`、`home.js`、`sidebar.js`；`broadcast.js`、`watch.js` 只加掛勾。
- 樣式與版面：`static/css/categories.css`、`templates/_category_browser.html`、`index.html`、`directory.html`、`broadcast.html`、`watch.html`。
- 測試：`tests/test_stream_category.py`、`tests/test_stream_category_client.mjs`。
