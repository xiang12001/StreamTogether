# 分享直播 QR code（掃描加入）

主播後台、觀看頁與頻道頁的「分享」按鈕會開啟分享視窗，內容是頻道名稱、觀看網址與 QR code，還有「複製連結」「全螢幕顯示」「下載 QR（PNG）」三個按鈕。用途：Demo 時把 QR 投影出來，觀眾用手機掃描直接進到觀看頁。

## 1. 使用方式

- **主播後台**：標題「主播後台」旁邊的「分享」。
- **觀看頁**：影片下方資訊列「送禮」旁邊的「分享」。頻道頁 `/channels/<slug>`（多房間）用的就是觀看頁，按鈕在同一個位置。
- **分享視窗**：
  - 複製連結：用瀏覽器的剪貼簿。不支援或被拒絕時（例如用私有 IP 的 `http://` 網址開啟），改成選取網址文字，請按 Ctrl＋C（手機長按）手動複製。
  - 全螢幕顯示：QR 放大到畫面短邊約 70%，下方是網址與「用手機掃描加入直播」。瀏覽器支援時進入真正的全螢幕；不支援時（例如 iPhone）蓋滿瀏覽器視窗。
  - 下載 QR（PNG）：檔名 `streamtogether-<頻道>-qr.png`。單房間沒有頻道代號，檔名是 `streamtogether-watch-qr.png`（`watch` 是系統保留字，不會和頻道撞名）。
  - 關閉：「關閉」按鈕、Esc，或點視窗外面。全螢幕時按 Esc 先離開全螢幕，再按一次才關閉視窗。
- **本機網址提醒**：網址的主機是 `localhost`、`127.x`、`::1` 或私有 IP（`10.x`、`172.16–31.x`、`192.168.x`）時，QR 上方顯示「這是本機網址，其他裝置可能無法連線；部署到 Azure 後再用手機掃描加入。」全螢幕畫面也會顯示。

## 2. 觀看網址

網址＝瀏覽器的 `location.origin`＋觀看路徑。只放路徑，不帶查詢參數、`#` 或登入資訊。

觀看路徑由伺服器在 `templates/_share.html` 用 `url_for` 決定：

| 模式 | 觀看路徑 |
|---|---|
| 單房間（`MULTIROOM_ENABLED=0`） | `/watch` |
| 多房間，頻道頁已啟用（`CHANNEL_PAGES_ENABLED`） | `/channels/<slug>`（頻道固定網址） |
| 多房間，頻道頁還沒啟用（只有 PR18 的房間） | 不顯示分享。這時只有 `/watch?channel=<slug>` 這種帶查詢參數的網址 |

- 正式環境切換成多房間後（`deploy/DEPLOY.md` 第 20 節），分享的是頻道固定網址；已經印出或投影過的 `/watch` QR 會開到 `DEFAULT_CHANNEL_SLUG` 的頻道。
- 用 `location.origin`，不用伺服器組的完整網址：經過 Caddy 反向代理時，瀏覽器網址列上的 `https://` 網域才是手機要開的網址。
- 本機測試時 origin 是 `http://127.0.0.1:5004`，手機打不開是預期結果，提醒文字說的就是這件事。

## 3. QR code

- 由 qrcode-generator 產生：錯誤修正等級 **M**、自動選最小的版本、位元組模式（先轉成 UTF-8）。一般的觀看網址是版本 2～4（25×25～33×33 格）。
- 畫面上用 SVG：白色背景，四周留白 **4 格**，黑色模組。深色主題也一樣，顏色寫死、不用主題變數，避免手機掃不到。
- PNG 用 canvas：每格 16 px，同樣白底、留白 4 格；版本 3 是 592×592 px。

## 4. 第三方函式庫：qrcode-generator

| 項目 | 內容 |
|---|---|
| 名稱 | qrcode-generator（Kazuhiko Arase） |
| 版本 | 2.0.4（npm 最新版，2025-08-07 發布；GitHub 標籤 `js2.0.4`，和 npm 記錄的 gitHead 是同一個 commit） |
| 來源網址 | https://raw.githubusercontent.com/kazuhikoarase/qrcode-generator/83b7e8fe3fddd3b0368dbafd6ce56995bd25e3c8/js/dist/qrcode.js |
| 本機檔案 | `static/js/vendor/qrcode.js`，56,694 bytes，原檔未修改，開頭保留原授權聲明 |
| SHA-256 | `79ec86f82856005b1c887905cfccfcfbec3821ca61c7fd5a952faa5f778f791c` |
| SHA-384（頁面 `integrity`） | `e9EFD6BGC90bkW9aDV5xbbBfzwN7G8YImHao2lfLVKV/hPB0E0go+H3I64h7oHtA` |
| git blob | `df13f829bf41f36b82f0ed85751ed3b4c39cfeb8`，和 GitHub 上那個 commit 的檔案相同 |
| 授權 | MIT。檔案開頭有授權聲明；完整條文：https://github.com/kazuhikoarase/qrcode-generator/blob/js2.0.4/LICENSE |

- 下載後核對過大小與 git blob（和 GitHub 檔案清單一致），並確認開頭的授權聲明。只下載這一個檔案。
- 執行時從本機 `static/` 載入，不用外部 CDN。頁面用一般 `<script defer>` 載入，帶上表格裡的 SHA-384 作為 `integrity`。這個檔案會在全域建立 `qrcode`。
- 「QR Code」是 DENSO WAVE 的註冊商標，檔案開頭的聲明也有寫。
- 要更新函式庫時，一起更新：
  - 這一節的版本、網址、雜湊值。
  - `watch.html`、`broadcast.html` 的 `integrity`。
  - `tests/test_share_qr_client.mjs` 的已知向量（可能要重算，測試會失敗提醒）。

## 5. 程式位置

| 檔案 | 內容 |
|---|---|
| `static/js/share-qr.js` | 網址組成、本機判斷、QR 矩陣與 SVG／PNG、分享視窗（開關、Esc、全螢幕、複製、下載）。不 import 其他模組 |
| `static/css/share-qr.css` | 分享視窗與全螢幕畫面 |
| `templates/_share.html` | 分享按鈕與 `<dialog>`，並決定觀看路徑 |
| `static/js/vendor/qrcode.js` | qrcode-generator 2.0.4 原檔 |
| `templates/watch.html`、`templates/broadcast.html` | 只有新增：head 的 CSS／script、一個按鈕、頁尾的視窗 |
| `deploy/package_release.py` | 新檔案加進發布清單 |

沒有改 `broadcast.js`、`watch.js`、`webrtc.py` 與訊號流程。沒有新的 Python 套件，也沒有新的資料表。

## 6. 限制

- iPhone 的 Safari 不支援一般元素的全螢幕：「全螢幕顯示」會蓋滿瀏覽器視窗，網址列可能還在。
- `navigator.clipboard` 只在 HTTPS 或 localhost 可用；用私有 IP 的 `http://` 開啟時會改成選取文字。
- 多房間但頻道頁沒啟用時不顯示分享，原因見第 2 節。
- QR 用的是目前這一頁的 origin。主播用 `http://127.0.0.1:5004` 開後台，QR 就是 127.0.0.1（會顯示本機提醒）；要給手機掃，請在部署後的 HTTPS 網址開後台。
- 本機提醒只判斷 `localhost`、`::1` 與 IPv4 私有網段；其他 IPv6 私有位址（`fc00::/7`、`fe80::/10`）不會顯示提醒。

## 7. 測試

```powershell
$env:STREAMTOGETHER_TEST_MYSQL = '0'
$env:MULTIROOM_ENABLED = '0'
<repo 根目錄>\.venv\Scripts\python.exe -m unittest tests.test_share_qr -v
node --test tests/test_share_qr_client.mjs
# 完整回歸
<repo 根目錄>\.venv\Scripts\python.exe -m unittest discover -s tests
node --test (Get-ChildItem tests\*.mjs | ForEach-Object { $_.FullName })
```

- `tests/test_share_qr_client.mjs`（前端）：
  - 觀看網址的組成（單房間、多房間、不帶查詢參數、不能指到別的網站）。
  - 本機與私有 IP 的判斷。
  - QR：4 組網址的模組矩陣和直接用函式庫算出的已知向量一致；測試裡另外寫了一個獨立的解碼器，照 ISO/IEC 18004 的擺放規則讀回網址，並檢查錯誤修正等級 M 與每個區塊的錯誤修正碼。
  - SVG 與 PNG 的白底、4 格留白；複製失敗時的退路；對話框開關與 Esc；全螢幕與不支援時的退路；下載檔名。
  - 函式庫保留授權聲明，SHA-256 和本文件記錄的一樣。
- `tests/test_share_qr.py`（伺服器）：
  - 主播後台、觀看頁（訪客與登入）、頻道頁都有新元素的 id，而且只出現一次。
  - 觀看路徑：單房間是 `/watch`，多房間是 `/channels/<slug>`；頻道頁沒啟用時不輸出分享。
  - 頁面的 `integrity` 和函式庫的 SHA-384 一致；新檔案都在發布清單。

結果（Windows 11、Python 3.14.5、Node.js 26.13.1，`STREAMTOGETHER_TEST_MYSQL=0`、`MULTIROOM_ENABLED=0`）：

| | main `e3b96fd`（改之前） | 這個分支 |
|---|---|---|
| Python | 781 個 OK，5 個跳過 | 787 個 OK，5 個跳過（新增 6 個） |
| JS | 547 個全部通過（43 個檔案） | 566 個全部通過（44 個檔案，新增 19 個） |

- 5 個跳過和 main 相同，都是環境條件：3 個需要 MySQL 測試庫、1 個需要 Bash、1 個需要 Caddy。
- 先寫測試再實作。實作前：
  - `tests/test_share_qr.py` 6 個中 5 個失敗。唯一通過的是「頻道頁沒啟用時不顯示分享」，這個反向條件本來就成立。
  - `tests/test_share_qr_client.mjs` 找不到 `share-qr.js`，整個檔案無法載入。
- 另外用無頭 Chrome 158 在本機實際操作過一次（暫存 SQLite、port 5014，做完就關掉）：
  - 觀看頁與主播後台的分享視窗能開、能關；Esc 第一次離開全螢幕，第二次關閉視窗，焦點回到「分享」。
  - 全螢幕的 QR 是畫面短邊的 70%（桌機 560 px、手機 273 px）。
  - 深色、淺色主題的 QR 都是白底黑格；手機寬度 390 px 的版面正常。
  - Console 沒有錯誤，只有既有的 `favicon.ico` 404。
  - 無頭模式不給剪貼簿與真正的全螢幕，所以走的是「選取文字」與「蓋滿視窗」這兩個退路。真正的全螢幕、實際複製與手機掃描仍要人工驗收。

## 8. 人工驗收

1. **本機**：三個頁面都能打開分享視窗、複製連結、全螢幕、下載 PNG，本機網址的提醒有出現。
   - 照 `docs/HANDOFF.md` 5.2 用暫存 SQLite 啟動（單房間），檢查主播後台 `/broadcast` 與觀看頁 `/watch`：
     - 按「分享」→ 視窗出現，頻道名稱是「StreamTogether 直播間」，網址是 `http://127.0.0.1:5004/watch`，QR 上方有本機提醒。
     - 按「複製連結」→ 寫「已複製連結。」，貼到記事本是同一個網址。
     - 按「全螢幕顯示」→ 整個螢幕變白底，QR 約螢幕高度的 70%，下面是網址和「用手機掃描加入直播」；按 Esc 回到分享視窗，再按 Esc 視窗關閉，焦點回到「分享」按鈕。
     - 按「下載 QR（PNG）」→ 下載 `streamtogether-watch-qr.png`，打開是白底黑格、四周有留白。
     - 切到淺色主題再看一次：QR 一樣是白底黑格。
   - 頻道頁 `/channels/<slug>` 只在多房間才有：照 ROOM-ISOLATION.md 與 CHANNEL-PAGES.md，對一個暫存資料夾裡的全新 SQLite 做完 channels_v1、rooms_v1、pages_v1 遷移，再用 `MULTIROOM_ENABLED=1` 啟動。不要用 `instance/` 裡的資料庫。檢查網址是 `/channels/<slug>`、下載檔名是 `streamtogether-<slug>-qr.png`。
2. **手機掃描**：至少用 2 支不同的手機（iPhone 相機、Android 相機或 LINE 掃描）掃全螢幕的 QR，確認讀出的網址正確。本機測試時手機打不開網頁是預期結果。
3. **部署到 Azure 後**：在 HTTPS 網址開主播後台並開播，手機用 4G（關掉 Wi-Fi）掃描，應該直接進到觀看頁並看到直播。手機在行動網路要經過 TURN，見 `deploy/DEPLOY.md` 第 17 節。

人工驗收紀錄：尚未進行。
