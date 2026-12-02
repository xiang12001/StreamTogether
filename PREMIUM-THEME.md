# 質感主題與分類封面

照「質感版設計稿」改版全站外觀。設計稿在 `docs/design/premium/`，只當參考，不打包上線。

- **只改前端**：templates、CSS、JS 與測試。伺服器事件、扣款、WebRTC、資料庫都沒動。
- **保留結構**：既有元素的 id 與 JavaScript 行為不變。
- **不載入外部資源**：字型、圖片都由網站自己提供，Demo 現場不需要外部網路。

## 色彩

變數名稱沿用原本的（`--bg`、`--surface`…），新增的變數用於漸層、玻璃與金色。

| 變數 | 黑色「黑曜石」（`style.css`） | 淺色「珍珠灰紫」（`platform.css`） |
|---|---|---|
| `--bg` | `#07070A` | `#F3F1F7` |
| `--surface` | `#0F0F14` | `#FFFFFF`（卡片加陰影 `0 4px 16px rgba(30,16,60,0.06)`） |
| `--surface-2` | `#16151D` | `#F3F1F7` |
| `--surface-3` | `#1E1B2E` | `#EDE9FE` |
| `--border`／`--border-strong` | `rgba(255,255,255,0.08)`／`0.14` | `rgba(30,16,60,0.08)`／`0.14` |
| `--text` | `#F4F4F6` | `#120E1C` |
| `--text-muted` | `#A3A3B2` | `#5E5870` |
| `--text-faint` | `#85859A` | `#6B6480` |
| `--accent`／`--accent-text` | `#7C3AED`／`#C4B5FD` | `#7C3AED`／`#6D28D9` |
| `--accent-soft` | `rgba(139,92,246,0.12)` | `rgba(139,92,246,0.10)` |

- **LIVE 標籤**：底色 `#E11D48`、白字，兩套主題相同；旁邊的發光點是 `#FF375F`（`--live-glow`）。
- **香檳金**（禮物與金額）：
  - 黑色主題：`#E9C77B`，亮 `#F7E3B5`，深 `#D4A651`；金額文字用 `linear-gradient(90deg, #F7E3B5, #D4A651)`。
  - 淺色主題：文字 `#8A5A12`（`--gold-ink`）；`#A86B12`（`--gold-icon`）只用在圖示與邊框。
- **主要按鈕**（開始直播、送禮、立即觀看、送出、登入與註冊）：`linear-gradient(135deg, #7C3AED, #C026D3)`，陰影 `0 8px 28px rgba(168,85,247,0.4)` 加 `inset 0 1px 0 rgba(255,255,255,0.25)`。
  - 主播後台照 `STUDIO-DASHBOARD.md` 只有「開始直播」一個主按鈕，聊天的「送出」仍是次要外觀。
- **次要按鈕**：黑色主題是透明底加細邊線，淺色主題是白底加細邊線。

### 對比

`tests/test_premium_theme.py` 檢查兩套主題：

| 項目 | 門檻 |
|---|---|
| `--text`、`--text-muted`、`--text-faint`、`--accent-text` 在四種底色上 | 4.5:1 |
| 金額文字：黑色 `--gold`、淺色 `--gold-ink` | 4.5:1 |
| `--gold-icon`（只用在圖示與邊框） | 3:1 |
| 白字在 LIVE 標籤與主要按鈕漸層的兩端 | 4.5:1 |
| 影片上金色大字（以最亮的影片畫面估算） | 3:1 |

最低的組合：
- 黑色主題：`--text-faint` 在 `--surface-3` 上，4.65:1。
- 淺色主題：`--text-faint` 在 `--surface-3` 上，4.70:1。

## 質感細節（`static/css/premium.css`）

`premium.css` 在每一頁的 `polish.css` 之前、其他樣式之後載入。`polish.css` 仍是最後一個（`tests/test_ui_polish.py`）。

- **圓角**：播放器與大卡片 18px（`--radius-xl`），一般卡片 16px，按鈕與輸入框 12px，標籤 999px。
- **玻璃**：
  - 聊天室與浮在影片上的元素（人數、畫質徽章、展開聊天室的把手）用半透明底、`backdrop-filter: blur(18px)` 加細邊線。
  - 不支援 `backdrop-filter` 的瀏覽器改用不透明底，文字對比不變。
- **播放器**：圓角 18px，陰影是 1px 細邊加 `0 30px 80px` 的深色陰影（淺色主題用 `rgba(46,16,101,0.28)`）。
- **頂部導覽**：半透明玻璃；品牌圖示改成紫到粉的漸層。
- **字級**：
  - 觀看頁標題 26px／800／字距 −0.02em。
  - 首頁精選標題最大 44px／900／−0.03em，窄螢幕自動縮小。
  - 區塊標題 26px／800；小標籤 12px／600／字距 0.12em。
- **數字**：時間、人數、金額用 `tabular-nums`，每秒更新時不跳動。
- **動畫**：連結、按鈕、卡片與輸入框統一 180ms `ease-out`；`prefers-reduced-motion` 時關閉。
  - 禮物、彈幕等內容動畫原本就有減少動態的處理，不受影響。
- **圖示**：觀看頁資訊列的「送禮」原本是 🎁，改用網站的禮物線條圖示。

## 禮物的金色樣式

3D 特效與 AR 本身不改，3D 模式影片上的說明文字也不變。

- **影片上的禮物名稱卡**（`gifts.js` 的 `GiftAlerts`；gift-fx 的精簡演出與簡易模式都用它）：
  - 玻璃卡片：`rgba(18,14,28,0.88)` 加 `blur(18px)`、金色細邊，越貴的禮物金光越亮。
  - 第一行是送禮者（帳號顏色）；第二行是金色漸層的「送了 禮物・NT$金額」，連送時加斜體的 ×N。
  - 玻璃比設計稿的 0.7 更不透明：0.7 疊在亮的影片畫面上，帳號顏色的名字只有 2.6:1；0.88 時至少 5:1（`tests/test_twitch_ui.py`）。
  - 金額是新的第四個節點 `.gift-alert-price`，以 `textContent` 寫入，價格不明時隱藏。前三個節點的順序不變，畫面上由 CSS 排到禮物名稱後面。
- **聊天室的禮物訊息**：金色細邊的膠囊、淡金漸層底、皇冠線條圖示。
  - `chat.js` 寫入的文字不變：「🎁 送了 🌹 玫瑰（NT$10）」由 Codex 的 `tests/test_chat_client.mjs` 鎖定，所以文字裡的 🎁 留著。
- **排行榜前三名**：金、銀、銅漸層的名次徽章（深色數字，對比至少 4.5:1）；第一名整列淡金底加金色細邊。

## 分類封面

六張插畫照 `docs/design/premium/Home.dc.html` 的 SVG，放在 `static/img/categories/<代號>.svg`：

| 代號 | 分類 | 光色 | 圖案 |
|---|---|---|---|
| `singing` | 唱歌 | `#E879F9` | 麥克風與音波 |
| `instrument` | 樂器演奏 | `#F59E0B` | 吉他與音符 |
| `chatting` | 聊天 | `#2DD4BF` | 兩個對話泡泡 |
| `gaming` | 遊戲 | `#60A5FA` | 手把與像素 |
| `learning` | 學習 | `#34D399` | 打開的書與星光 |
| `other` | 其他 | `#A78BFA` | 四角星 |

- 300×400，最下層是深色底 `#0F0A1C`，上面是分類光色的放射漸層與白色線條圖案。
- 不含 script、事件、外部連結或嵌入圖片（`tests/test_premium_theme.py` 檢查）；打包清單包含六張圖。
- `categories.css` 依 `data-category` 設定 `--cat-cover`（封面）與 `--cat-glow`（光色）：
  - 封面永遠是深色，兩套主題相同。
  - 標籤與框線用的 `--cat` 也改成封面的光色；淺色主題用較深的版本，在白底上至少 3:1。

封面用在四個地方：

1. **首頁「瀏覽分類」**：
   - 改成直式封面卡（3:4）；依區塊寬度排成寬版 6 欄、平板 3 欄、手機 2 欄（container query）。
   - 名稱與「N 個直播中／目前沒有直播」疊在底部的深色漸層上。
   - 有直播的分類浮起 6px，並發出該分類顏色的光；減少動態時不位移。
   - 按鈕、`data-category`、展開清單與 `category-browser.js` 都沒變；線條圖示仍會補上，只是封面卡片上用插畫代替。
2. **精選直播卡**：
   - 主播沒有縮圖（或縮圖讀不到）時，預覽框改用這一場分類的封面當背景，左右兩緣淡進深色底。
   - `home.js` 在 `#live-card-preview` 標上認得的分類代號（伺服器版面也先畫好），顯示條件在 CSS。
3. **分類的小圖示**：
   - 觀看頁資訊列、左側欄、精選直播與分類清單的分類標籤，圖示改成封面縮小的樣子：深色底、分類光色、白色線條圖示。
   - 原本的線條圖示放大成封面插畫看不清楚，所以沿用線條圖示，換上封面的底色與光。
4. **主播儀表板的分類**：
   - 改成可點選的封面小圖：六個真的 radio 按鈕，Tab 進入、方向鍵切換，螢幕閱讀器念出名稱與選取狀態。
   - 由 `stream-category.js` 的 `CategoryCoverPicker` 產生，和原本的 `#stream-category` 同步。選封面時改 select 並送出 `change`，開播前只記下、直播中送 `broadcast:category`、失敗時換回，都是原本的流程。
   - 原本的 select 留在 DOM 裡，JavaScript 與測試照常運作，畫面上由 CSS 隱藏；JavaScript 沒載入時照常顯示 select。
   - 忙碌（開播中、送出中）時用 `aria-disabled`，不用 `disabled`，鍵盤焦點不會跑掉；這時的選擇不採用。

## 字體

英數用 Inter，中文用系統字體：

```css
--font-sans: "Inter", "PingFang TC", "Microsoft JhengHei", "Noto Sans TC", sans-serif;
```

Inter 的檔案放在 `static/fonts/`，由網站自己提供：

| 項目 | 內容 |
|---|---|
| 版本 | Inter 4.1（2024-11-16 發布，GitHub 上最新的正式版） |
| 來源 | 官方 GitHub release <https://github.com/rsms/inter/releases/tag/v4.1> 的 `Inter-4.1.zip` |
| 壓縮檔 SHA-256 | `9883fdd4a49d4fb66bd8177ba6625ef9a64aa45899767dde3d36aa425756b11e` |
| 使用的檔案 | zip 裡的 `web/InterVariable.woff2`（可變字型，一個檔涵蓋 100～900 的粗細，352,240 bytes） |
| 字型 SHA-256 | `693b77d4f32ee9b8bfc995589b5fad5e99adf2832738661f5402f9978429a8e3` |
| 授權 | SIL Open Font License 1.1（OFL），原文在 `static/fonts/Inter-LICENSE.txt`（zip 裡的 `LICENSE.txt`） |

- 字型的雜湊由 `tests/test_premium_theme.py` 鎖定。
- `.gitattributes` 把 `*.woff2` 標成二進位檔，不做換行轉換。
- 打包清單（`deploy/package_release.py`）包含字型與授權。
- 只用一般體：×N 的斜體由瀏覽器合成，不另外載入 387 KB 的斜體檔。

## 測試

- `tests/test_premium_theme.py`：
  - 色票與設計稿相同，淺色主題的兩段設定相同。
  - 上面「對比」一節的所有組合。
  - Inter 的雜湊、檔頭、授權與 `@font-face`；CSS 不從外部載入。
  - 每一頁在 `polish.css` 之前載入 `premium.css`、打包清單、設計稿留在 `docs/`。
  - 主要按鈕的漸層、減少動態、玻璃的不透明退路、「送禮」的線條圖示。
  - 禮物的金色樣式：聊天膠囊的深金文字、禮物名稱卡的金色文字、排行榜徽章的數字。
  - 分類封面：六張 SVG 的大小、底色、光色與安全性，`categories.css` 的對應、欄數與減少動態，封面上的文字對比，範本與打包清單。
- `tests/test_premium_theme_client.mjs`：
  - 禮物名稱卡的金額節點與順序、價格不明時不顯示。
  - 精選直播標上分類（不認得或沒開播時拿掉）。
  - 主播後台的封面小圖：六個 radio、和 select 同步、開播前只記下、直播中送出與失敗換回、伺服器改分類時跟著換、忙碌時不採用。

## 截圖（`docs/premium-theme/`）

headless Chrome、Chrome 假鏡頭播放一段深色舞台的測試影片，帳號都是測試帳號，本機 5016 埠。禮物特效切到「簡易」，才看得到影片上的金色名稱卡（3D 模式顯示的是 3D 特效自己的說明文字）。

| 檔案 | 內容 |
|---|---|
| `home-{1280,1920}-{dark,light}.png` | 首頁：精選直播（左大圖、右 44px 標題）與「瀏覽分類」 |
| `watch-{1280,1920}-{dark,light}.png` | 觀看頁：玻璃聊天室、金色禮物名稱卡與禮物膠囊、播放器陰影、分類小圖示 |
| `studio-{1280,1920}-{dark,light}.png` | 主播儀表板：唯一的漸層主按鈕、分類封面小圖 |
| `home-categories-1280-{dark,light}.png` | 六張分類封面卡；「唱歌」有直播，浮起並發光 |
| `home-cover-fallback-1920-dark.png` | 精選直播沒有縮圖時的分類封面（截圖時把縮圖藏起來模擬） |
| `watch-leaderboard-1280-{dark,light}.png` | 排行榜前三名的金、銀、銅徽章 |

## 人工驗收（5016 埠）

用隔離的暫存 SQLite 啟動（不要用正式 MySQL）：

```powershell
$env:DATABASE_BACKEND = 'sqlite'
$env:SQLITE_PATH = Join-Path $env:TEMP "st-premium-theme-$(Get-Date -Format yyyyMMdd-HHmmss).sqlite3"
$env:MULTIROOM_ENABLED = '0'
$env:PORT = '5016'
$env:SECRET_KEY = [guid]::NewGuid().ToString('N') * 2
.\.venv\Scripts\python.exe app.py
```

1. **黑色主題**：首頁、觀看頁、主播儀表板、聊天室頁、登入與註冊的底色、卡片、文字和設計稿一致。
2. **淺色主題**：右上角切換，卡片是白底加淡陰影；文字都看得清楚。
3. **主要按鈕**：開始直播、送禮、觀看直播、送出、登入與註冊是紫到洋紅的漸層；主播後台只有「開始直播」是漸層。
4. **玻璃**：聊天室與影片上的人數、畫質徽章是半透明、背後模糊。
5. **字型**：關掉網路後重新整理，英數字仍是 Inter（開發人員工具 → Network 看到 `InterVariable.woff2` 來自本機）。
6. **減少動態**：作業系統開啟後，按鈕與卡片沒有過場動畫。
7. **禮物**：觀眾把「禮物特效」切到「簡易」後送火箭與皇冠：
   - 影片上方是玻璃金邊的名稱卡，「送了 皇冠・NT$500」是金色漸層，連送有斜體 ×N。
   - 聊天室的禮物行是金邊膠囊加皇冠圖示。
   - 排行榜前三名是金、銀、銅徽章。
   - 淺色主題下文字都看得清楚。
8. **分類封面**：
   - 首頁「瀏覽分類」是六張直式封面；縮小視窗變 3 欄、手機寬度變 2 欄。
   - 主播開播後，該分類的卡片浮起並發光，寫「1 個直播中」。
   - 精選直播在主播還沒有縮圖時用分類封面當背景。
   - 觀看頁資訊列與左側欄的分類標籤有封面樣子的小圖示。
9. **主播後台的分類**：
   - 「直播資訊」裡是六張封面小圖：用 Tab 移進去、方向鍵切換，選到的有發光外框。
   - 開播前選好，開播後觀眾看到同一個分類。
   - 直播中改選，觀眾頁的分類標籤立即更新。

## 還沒人工驗收

上面的截圖與檢查都是 headless Chrome 搭配假鏡頭，不能取代實機驗收。還沒驗收的項目：
- 有畫面的 Chrome 搭配真實鏡頭：上面第 1～9 步全部，特別是亮的真實畫面上，禮物名稱卡與浮在影片上的元素是否清楚。
- Edge、Firefox、Safari；平板與手機寬度（分類 3 欄與 2 欄只確認過 CSS 規則，沒有截圖）；高解析度螢幕（devicePixelRatio 2）。
- 不支援 `backdrop-filter` 的瀏覽器上的不透明退路。
- 螢幕閱讀器朗讀主播後台的封面小圖（radio 群組的名稱、選取與忙碌狀態）。
- 關掉網路後重新整理，確認 Inter 從本機載入（第 5 步）。
