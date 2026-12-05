# PR19＋PR20 聯合驗收

日期：2026/11/22（Asia/Taipei）。本文件是可執行的人工驗收清單，並非人工驗收通過紀錄。依本輪授權，先完成 PR20 的自動化整合，再一次驗收 PR19 與 PR20；不以 PR19 Chrome 驗收完成作為 PR20 開發前置。

沿用 PR17～19 的頻道、LiveRoom、Socket.IO／WebRTC、即時投票及虛擬交易架構；本階段不新增 Schema。點數是**全站帳號餘額**，頻道隔離的是交易歸屬、收禮者、當場排行榜及特效，不是替每房建立另一份錢包。

## 1. 結果與證據規則

結果狀態使用下列五種，並依實際驗證層分開記錄。舊資料保留原值及版本，歷史 `NOT_TESTED` 的意義對應 `NOT_RUN`。

| 狀態 | 判定方式 |
| --- | --- |
| `PASS` | 實際執行，結果符合預期，且有足以核對的證據 |
| `FAIL` | 實際執行，結果不符合預期 |
| `BLOCKED` | 環境或前置條件阻擋執行 |
| `NOT_RUN` | 尚未執行 |
| `UNKNOWN` | 有執行或操作回報，證據不足以判定 |

`NOT_IMPLEMENTED` 寫在工具實作欄，表示目前沒有覆蓋該條件的工具。執行逾時另記 `execution_status=TIMEOUT`，附當時的結果狀態、停止原因和證據。逾時不得標成 `PASS`。詳見 [證據規格](DEMO-EVIDENCE.md#可重現的驗收證據)。

| 驗證層 | 可證明範圍 | 不可替代的項目 |
| --- | --- | --- |
| Python Socket.IO test_client／Flask 路由 | 伺服器身分、房間、配對、交易與事件邏輯 | 真實網路傳輸、瀏覽器與影音 |
| JavaScript mock | 狀態機、舊 ACK、peer／track／timer 清理呼叫 | 實際 Chrome BFCache、相機釋放及播放 |
| localhost HTTP | 真實 HTTP、表單、狀態碼、HTML 與圖片回應 | JavaScript 執行、排版、WebSocket 及媒體 |
| Chrome 實際操作 | DOM、導覽、播放、真實 Socket 及裝置行為 | 未使用的裝置、跨網路／TURN、正式 MySQL |

上一輪 PR19 紀錄為 Python 483 通過／5 跳過、JavaScript 297 通過、HTTP 24 通過，三項 SQLite Migration 已通過；Chrome `NOT_RUN`。這些不是本輪 PR20 或真實影音通過證據。ResourceWarning 數量在上一輪無法確認。PR20 自動化結果以本輪完整日誌及最終交付為準，不在本文件預填結果。

## 2. 安全環境與 Windows 啟停

本次補強只執行本機單元及隔離測試。未來六角色人工驗收由操作者先核對測試版本與隔離環境，再依 [DEMO-LOCAL.md](DEMO-LOCAL.md) 準備並操作。下列啟停步驟供該輪使用。

1. 記錄 GitHub main、PR #19 及 PR #37 的 HEAD。六角色工具補強以 PR #37 的 `db5ffe9ba332eab5c5cccc080fd5f408033b22c3` 建立獨立 `codex/issue33-acceptance-hardening`。驗收服務應使用已核對的確切提交及來源快照。
2. 使用本機已安裝的 Python／Node，不安裝或升級套件。不要直接執行 `python app.py`：必須由已核對的隔離啟動器在 **import app 前**清空非必要環境、停用 dotenv 載入、指定虛構測試密鑰、鎖定 SQLite 路徑並阻擋 MySQL。
3. 人工驗收使用全新、唯一 TEMP 根目錄及其 SQLite。首次準備新庫時，才依既有 `channels_v1 → rooms_v1 → pages_v1` 的 check／plan／記憶體預演／全新備份／apply 流程；任一步失敗即停止。**不得重跑 PR19 已通過的庫或把既有庫覆蓋成新庫。** PR20 自動測試建立自己的全新 TEMP fixture，不指向 PR19 驗收庫。
4. 上一輪 TEMP 的人工工具可作流程參考，不能假設其絕對路徑、PR19 固定原始碼或 Python 路徑能直接用於 PR20。聯合驗收前，確認啟動器使用本輪 PR20 副本及獨立測試庫，保留啟動前備份和 SHA256。若無法確認隔離，停止並回報。
5. 在 PowerShell 查埠號，這一步唯讀：

   ```powershell
   Get-NetTCPConnection -LocalPort 5050 -State Listen -ErrorAction SilentlyContinue |
     Select-Object LocalAddress, LocalPort, OwningProcess
   ```

   若已有監聽，依 PID 唯讀識別程序並回報；不停止它、不換用對外位址。埠號空閒才以本輪隔離啟動器啟動，固定 `127.0.0.1:5050`，debug／reloader 均關閉。記錄它的 PID、執行檔、完整命令列及啟動時間。瀏覽器只開 `http://127.0.0.1:5050/`。
6. 不讀正式 `.env`、不使用原始 `instance/streamtogether.sqlite3`、不連 Azure／正式 MySQL。不另開共用同一 SQLite 的第二個 app 程序。失敗留下的 TEMP、備份或日誌保留，不自行清除。
7. 完成時先停止兩名主播，關閉本輪驗收分頁，再回到**本輪啟動服務的終端機**按 `Ctrl+C`。重新執行上述查埠指令，確認無監聽。若需按 PID 停止，先核對 PID、命令列及啟動時間皆屬本輪服務；不能僅因名稱為 python 就停止。結束只保留記錄，不刪除 TEMP。

## 3. 六個身分與基線

使用六個獨立 Chrome 設定檔、已有不同瀏覽器，或不同裝置。**同一設定檔的普通分頁共用 Cookie；同一無痕群組也共用 Cookie，不能當六個獨立身分。** 如果缺少足夠的隔離身分而無法起測，列 `BLOCKED` 並寫出欠缺的條件。全部使用虛構測試帳號與密碼；同機戴耳機防止回授。

| 身分 | 初始網址／角色 | 測試標記 |
| --- | --- | --- |
| HostA | 登入 A → `/studio` | 標題 `PR20-A`；畫面放 A 字卡；說「A 聲音」 |
| HostB | 登入 B → `/studio` | 標題 `PR20-B`；畫面放 B 字卡；說「B 聲音」 |
| A1、A2 | 各自登入 → A 固定頻道網址 | 聊天 `A1-only`、`A2-only` |
| B1、B2 | 各自登入 → B 固定頻道網址 | 聊天 `B1-only`、`B2-only` |

另以未登入身分檢查公開頁面，或暫時登出一位觀眾後恢復。先確認六個畫面導覽列各顯示正確帳號。記錄 A／B 固定 slug、觀看 URL、測試庫備份、每位觀眾起始餘額；不把真實 token、Cookie 或密鑰貼進文件／截圖。

關閉多餘的觀看頁和首頁預覽。登入觀眾在同房按帳號計人數，訪客按分頁計，主播自己的觀看頁及多房間的頻道擁有者排除。登出後仍開著的觀看分頁改算訪客。各頁的觀看人數、首頁卡片、`/api/live` 和目錄值應一致。記錄連線數時另列觀看分頁數。詳見 [Issue #33 的 L07 更新](https://github.com/xiang12001/StreamTogether/issues/33#issuecomment-7191437244)。

## 4. PR19 首頁、帳號與頻道

| 編號 | 實際操作 | 預期結果／需保留證據 |
| --- | --- | --- |
| P01 | 尚未開播時開首頁；「顯示」切「正在直播」與「所有頻道」並套用 | 直播列表有空狀態；所有頻道仍可開離線頻道，不是假 LIVE |
| P02 | A 設中文名稱及正常 Emoji（例如 `A 頻道 🧑‍💻`）、簡介；B 設另一分類與標籤 | 儲存後文字正確；固定 slug／分享網址不因改名改變 |
| P03 | 空白、只有不可見字元、超長名稱各送一次 | 明確拒絕；原有效名稱仍保留。可在開發者工具為名稱欄填 `\u200B` 對應字元，不把六個可見字元當不可見字元測試 |
| P04 | 在簡介或標題填 `<b>純文字</b>`，開公開頁 | 顯示文字，不產生 HTML 標籤或腳本；不可拿已轉義 HTML 原始碼代替實際畫面觀察 |
| P05 | A／B 開播後開首頁，依名稱搜尋；切分類、最新／觀眾數／名稱排序；測無結果 | 兩卡標題、主播、分類、LIVE、觀看人數及縮圖各正確；篩選與排序正確，不回傳別人的個人資料 |
| P06 | 測試庫有超過 24 頻道時換頁，再套搜尋／分類 | 分頁結果不同且不重複，查詢條件保留；不足 25 頻道時分頁項列 `NOT_RUN`，不向原始資料庫灌資料 |
| P07 | A1 追蹤 A，開「我的追蹤」，取消追蹤；登出再看同列表 | A 加入／移除，離線時仍可在追蹤列表查看；登出有登入提示，無上位登入者個人化結果殘留 |
| P08 | 複製固定頻道 URL 到另一隔離身分，重整；測 slug 大小寫 canonical redirect | 進同頻道，名稱與 URL 編碼正確；名稱中文或 Emoji 不需查 DB id，錯誤 slug 不帶到其他房 |
| P09 | A 登入後開 `/studio` 與自己的頻道設定；直接開 B 的 `/broadcast?channel=B的slug` | 自己能操作；他人後台 403，B 的直播不變。訪客進控制台需登入 |
| P10 | 在 A 自己的設定表單改 hidden slug 成 B 再送；另一次刪 CSRF token 後送 | 偽造他人頻道 403；缺／錯 CSRF 400。重新載入後再測有效表單，B 資料未變。只改本輪頁面 DOM，不能改專案原始檔 |
| P11 | 上傳自製無個資 JPEG 作頭像、封面，再移除；試 SVG／文字檔 | 有效圖顯示、移除後備援；不安全格式拒絕且原圖不被錯誤覆寫 |
| P12 | 在 Chrome DevTools 僅阻擋該本機圖片 URL，重整／返回；測結構有效但像素無法解碼的核准測試圖 | 圖片 404／解碼失敗各顯示備援；同一失敗版本不無限重試。記錄 Network 請求數與至少一個輪詢週期；無解碼 fixture 時該子項 `NOT_RUN`。完成取消 DevTools 封鎖 |
| P13 | 深淺色切換、鍵盤 Tab／Enter／Esc、桌面與約 375／768／1024px 寬度 | 卡片、導覽、表單、播放器與聊天室不溢出；焦點可辨識、主要操作可用。模擬寬度不可代替真機 |

## 5. 雙主播、四觀眾與所有互動

1. **雙主播開播**：HostA、HostB 各從自己的控制台開播，確認是不同實際來源／字卡及聲音。A1／A2 看 A，B1／B2 看 B。每房是兩個不同帳號、各有一個觀看分頁；兩位觀眾的聲音、畫面都來自正確主播。首頁兩張卡都 LIVE。只有 mock SDP 成功時，這項仍未通過真實影音。
2. **配對與訊號**：在各觀眾使用的 Chrome 設定檔另開 `chrome://webrtc-internals` 分頁，保留原觀看頁，不要把觀看頁網址改成診斷頁。對照目前頻道與活躍連線，保存去識別化統計。每位觀眾各有自己的 peer，不應接上另一主播或其他觀眾。offer／answer／ICE 的偽造與舊世代拒絕另由自動測試證明；人工觀看正確不能取代這些負向測試。
3. **聊天／彈幕／表情**：四位交錯發送各自標記。A1／A2 與 A 控制台只出現 A 標記，B 同理；表情、彈幕、@提及及禮物特效不跨房。訪客可看，不能發言。重新整理後各房歷史仍獨立。
4. **即時投票（必測，不得弱化）**：A 發起 `A 票題`（選項 `A左／A右`），B 同時發起 `B 票題`（`B上／B下`）。A1／A2 各投一票，B1／B2 各投一票。每房總票數各為 2，票題／選項／票數互不混用。相同帳號重投被拒絕；訪客不能投票，觀眾不能發起／結束。A 結束時只結束 A，B 保持可投；A 結果仍可查看。保存兩房截圖及時間。
5. **虛擬禮物／點數／榜單**：記下餘額，A1 向 A、B1 向 B 各送一份標價已知的站內禮物。只在所屬房顯示禮物、特效及該主播的當場榜單。各帳號扣款等於一筆成功交易的價格；失敗不扣款。由自動測試核對 channel／stream／收禮者及交易合計，不在人工步驟修改資料庫。
6. **跨房同帳號的全站錢包**：A1 在自己的同登入分頁也開 B，送禮或刷新餘額。兩房讀的是同一個帳號餘額；不能因切房多出點數或重領每日額度。交易只歸 B，不能進 A 的當場榜單。這種全站餘額同步是預期行為，不能當串台。完畢關閉額外觀看分頁，重新記錄兩房人數。
7. **置頂／刪除**：A、B 各置頂自己的本場留言，兩房頂部不同。A 取消／刪除自己的置頂，只清 A；B 保留。觀眾無主播按鈕；跨房 message／poll id 操作由自動負向測試驗證拒絕。
8. **標題／縮圖**：A、B 分別設定不同標題與明顯不同的自製縮圖；等待首頁輪詢更新或手動重整。各卡正確，分享與直接觀看仍到正確房。記錄 A 舊縮圖 URL，A 更新或下播後它應 404；B 縮圖不變。自動抓圖的更新週期與首頁輪詢合併可能需約 45 秒，不把這段等待誤判為串台。
9. **主播所有權**：A 帳號直接開 B 的控制台被拒絕；觀眾與 A 不能改 B 的標題、投票、pin、縮圖或停止 B。不要只看前端隱藏按鈕；需保存對應自動測試中的後端拒絕證據。

## 6. 切房、重連與生命週期

| 編號 | 操作 | 預期與觀察 |
| --- | --- | --- |
| L01 | A1 由 A 卡片切到 B，再切回 A | 完整頁面導覽，原房觀看人數減少、新房增加；新頁只見新房媒體、歷史、pin、投票與榜單。原房舊 ACK／事件不得覆蓋新房 UI |
| L02 | A1 重整，另一位 A2 持續觀看 | A1 重新加入且可互動；A2 媒體／投票不中斷；一則新訊息只出現一次 |
| L03 | A1 在 A → B 後按 Chrome「上一頁」 | 若實際 BFCache 命中，舊頁先前已清理，再正確重連；若一般重載亦須正常，但不能標 BFCache PASS |
| L04 | 開頁前以 DevTools 觀察 `pageshow` 的 `event.persisted`，或 Chrome Application → Back/forward cache 測試 | 保存 `persisted: true`／實際還原證據及原因。WebSocket 等條件可能使 BFCache 不可用；未命中填 `NOT_RUN`／`UNKNOWN`，不關閉瀏覽器安全功能來製造結果 |
| L05 | A1 切背景 30 秒、回前景；對首頁亦做一次 | 聊天、媒體及狀態正常，timer／listener 不重複。首頁背景不持續輪詢，回來只恢復一組請求；背景影音可能受平台節流，須分開記錄 |
| L06 | 在 A1 的 DevTools Network 暫設 Offline，再恢復 | 必須觀察到真實 Socket 斷線／重連才能判該子項。重新取得正確房狀態，沒有重複訊息；B 持續正常。若工具未中斷既有 WebSocket，不宣稱已驗證斷線，也不改系統網卡設定 |
| L07 | A1 用同帳號先開 A 的第一個觀看分頁，再開第二個。先關其中一頁，最後全關 | 第一頁人數 +1，第二頁不變，關其中一頁不變，全關後 −1。仍開著的分頁可繼續聊天及看直播。分頁或聊天室清理只能釋放自身連線，其他分頁的聊天與 WebRTC Socket 應維持。 [2026/11/26 更新](https://github.com/xiang12001/StreamTogether/issues/33#issuecomment-7191437244) |
| L08 | A1 於同登入另一分頁登出，再在舊觀看頁嘗試發言／投票／送禮 | 舊登入權限失效；無未授權寫入／扣款，其他帳號與 B 的直播不受影響 |
| L09 | A 停播，B 持續聊天、投票、送禮 | A 顯示離線、舊 peer／pin／縮圖／當場榜單清除；B 的同一直播持續，未被重置、無跨房 stopped 事件 |
| L10 | A 重新開播，A1／A2 恢復觀看 | 新場次重新配對、可重新發投票；不顯示上一場活動投票／pin。舊連線世代／延遲 ACK 由自動測試確認無效，B 不重建場次 |
| L11 | HostA 重新整理或離開後台，再返回 | 原場次因離頁清理而停止，不假定主播自動恢復擷取；依 UI 重新開播並重新授權必要的裝置。B 不受影響 |

Chrome Console 如需觀察 BFCache，可在**測試頁**載入後登記以下觀察器；開啟 Preserve log 並保存頁面及時間。它只觀察事件，無法強迫命中 BFCache：

```js
window.addEventListener('pageshow', event =>
  console.log('PR20 pageshow', location.pathname, event.persisted));
```

此觀察器若在初次 pageshow 後才登記，不會補記已發生的事件。最後可關閉該驗收分頁移除，不需改原始碼。

## 7. 真實影音與裝置（獨立填寫，預設待驗收）

| 項目 | 步驟與預期 |
| --- | --- |
| Camera／Mic | 各主播先拒絕一次權限，看到可理解錯誤且未假開播；再依瀏覽器一般權限操作允許，確認本人預覽及正確房兩觀眾畫面／聲音。無硬體列 NOT_RUN |
| 靜音／關鏡頭 | A 靜音，只讓 A 房失去 A 聲音；關鏡頭只改 A 畫面。恢復後 A 房回來，B 不變 |
| 螢幕分享 | A 分享無個資的 A 字卡分頁，兩位 A 觀眾都收到；瀏覽器「停止共用」後恢復鏡頭，B 不變。記錄有無分享系統聲音 |
| 畫質 | 僅 A1 改低，A2 與 B 不變；以 A1 接收 stats 記錄寬高／位元率，失敗有提示。不支援降級的裝置記錄實際退回行為 |
| 延遲 | A 啟動既有一鍵測試，記錄成功樣本數／平均／時間與 A 觀眾；B 不出現 A 測試狀態。估計 RTT 與實測畫面延遲分欄，不宣稱包含鏡頭感光延遲 |
| 全螢幕／劇場 | 進出全螢幕與劇場，Esc 退出，聊天／投票仍可用且不重建不必要的媒體 |
| iPhone／iPad Safari | 記錄型號、OS、Safari、橫直向、觸控、鍵盤、前背景、鎖屏返回、音訊「點擊播放／解除靜音」；實體裝置未測不可用桌面模擬取代 |
| 裝置連線限制 | 手機上的 `127.0.0.1` 指手機本身，不能用它連 Windows；本輪服務僅 loopback。沒有另行核准的安全跨裝置測試入口時，手機影音及跨網路／TURN 直接列待規劃，不改監聽位址、開防火牆或部署 Azure |

若同機相機不能被兩個主播同時使用，可先記錄「一相機＋一螢幕分享」的實際測試來源；不可把它寫成雙實體攝影機驗收通過。真實 MySQL、多 worker、錄影／重播不在本輪已驗證範圍。

## 8. 資源與長時間穩定度

先記錄正常雙主播四觀眾基線，再於切房 5／10／20 次、重連及停重播後記錄同一指標。不要使用強制 GC 或重開瀏覽器掩蓋累積問題。

- 每頁活躍 PeerConnection、傳送／接收 track、觀看人數、Network 活躍 Socket、重複訊息／請求數。`chrome://webrtc-internals` 保留歷史項目屬正常；要看連線是否 closed、bytes 是否仍增長、track 是否仍 active，不能只數歷史列。
- 主播真的下播／離頁後，攝影機指示燈與擷取狀態關閉；聊天室單獨重連／清理時，影音應保持其原本所有者管理，不能誤關。
- Chrome 工作管理員記錄 CPU／記憶體、主播上傳、各觀眾 stats；記錄固定觀察時間與裝置。記憶體有波動不直接判洩漏，要看重複操作後持續累積、活躍物件／連線未回收的證據。
- 長時間人工驗收另跑至少 60 分鐘，每 5 分鐘記錄人數／延遲／錯誤；中間交錯聊天、各房投票、送禮、A 停重播與觀眾切房。未跑足時間不得標 PASS。若只有 mock／短程測試，長時間項仍 NOT_RUN。
- 並行自動測試需有同步控制與 timeout，所有 worker 有限時間結束、餘額無超支／重扣、帳本歸屬正確、房間與 binding／pair／背景任務回到記錄基線。這不代表正式 Gunicorn 1 worker／100 threads 容量或實際 P2P 頻寬通過。

## 9. 驗收紀錄範本與通過門檻

下表是本次補強分支的六角色驗收狀態。既有部分試用和不同版本的結果另保留在 [歷史驗收紀錄](DEMO-RESULTS.md)。開始聯合人工驗收時按 [案例對照](#10-issue-33-條件與工具對照) 逐項保存證據。

| 實際驗收項目 | 目前狀態 | 執行後證據／備註 |
| --- | --- | --- |
| P01～P13 首頁、設定、權限、圖片 | NOT_RUN | 逐個編號分開記錄 |
| 雙主播＋四觀眾畫面與聲音 | NOT_RUN | 記錄六身分及實際媒體來源 |
| 聊天、即時投票、禮物、全站點數與頻道榜單 | NOT_RUN | 各房各記，不沿用先前單房結果 |
| pin／thumbnail／主播控制限制 | NOT_RUN | 包含負向操作與另一房未變 |
| L01～L11 切房、重連、登出與停重播 | NOT_RUN | BFCache 必須另外記實際命中證據 |
| Camera／Mic／分享／畫質／延遲 | NOT_RUN | 不以模擬媒體替代實體硬體 |
| 手機／iPad／iPhone、跨網路／TURN | NOT_RUN | 安全環境不足時維持待規劃 |
| 60 分鐘穩定度及資源趨勢 | NOT_RUN | 短程自動測試不能填此項 PASS |

```text
日期／時間（Asia/Taipei）：
操作者、OS、瀏覽器版本、實際裝置：
main／PR20 HEAD／分支：
TEMP 根目錄、SQLite 與啟動前備份 SHA256：
隔離啟動器版本、服務 PID／命令列／啟停時間：
六身分 Cookie 隔離方式、來源（camera／screen／mock）：

項目編號：
驗證層：Python mock／JS mock／HTTP／Chrome／實體影音
結果：PASS／FAIL／BLOCKED／NOT_RUN／UNKNOWN
執行狀態（另記 TIMEOUT，如有）：
操作、預期、實際結果：
去識別證據檔相對路徑與 SHA256：
失敗重現步驟／後續負責人：

結束：兩主播停止、驗收分頁關閉、只停止本輪服務、5050 無監聽。
保留：TEMP、SQLite、備份、日誌；未修改原工作區／正式環境。
```

必要門檻：兩主播、四觀眾真實媒體及互動零串台；即時投票完整保留；跨房／非 owner mutation 零成功；虛擬交易無重扣／超支／錯誤收禮者；A 停重播不影響 B；切房／重連未累積活躍資源。Chrome、實體裝置、TURN、長時間與 MySQL 各自報告，不因部分通過就推定整體完成。

若發現 bug，保留本輪隔離環境的重現步驟、最小失敗案例及證據；僅依授權在獨立分支做最小修正。不得為了 PASS 取消 owner／CSRF／scope／stream 世代檢查或刪除投票等原有功能。

## 10. Issue #33 條件與工具對照

以下狀態指這次補強分支的完整驗收條件。自動欄列出能驗證的子項，人工欄列出完成該條件仍須取得的證據。`HTTP` 是 `tools/demo_http_acceptance.py` 的案例 ID，`整合` 是 `tests/test_multiroom_integration.py`。新環境以 `PR20-Pxx` 及 `PR20-Lxx` 記錄本文件的編號，保留歷史同名但不同語義的 `Pxx` 和 `Lxx`。第 5、7、8 節沿用 `Rxx`、`Vxx`、`Dxx`、`S60`。 [Issue #33](https://github.com/xiang12001/StreamTogether/issues/33)

| 條件／記錄 ID | 對應案例及範圍 | 工具實作 | 可自動驗證 | 須人工完成 | 目前狀態 |
| --- | --- | --- | --- | --- | --- |
| P01／`PR20-P01` | `test_home_without_default_channel_has_offline_empty_state`、`test_public_directory_allowlist_includes_offline_accounts_without_internal_ids` | 已實作 | 路由、離線資訊 | 兩個顯示選項及畫面 | `NOT_RUN` |
| P02／`PR20-P02` | HTTP `profiles_ownership`、`test_profile_saves_all_fields_without_changing_identity_or_other_channel` | 已實作 | 設定持久化、固定 slug | Unicode／Emoji 呈現 | `NOT_RUN` |
| P03／`PR20-P03` | `test_profile_validation_is_atomic_for_malicious_and_oversized_values` | 已實作 | 非法輸入及原值持久化 | 表單的拒絕提示 | `NOT_RUN` |
| P04／`PR20-P04` | `test_stored_xss_is_text_in_home_profile_settings_and_directory` | 已實作 | HTML 轉義 | 實際 DOM 文字 | `NOT_RUN` |
| P05／`PR20-P05` | HTTP `directory_search_filter_sort_page`、`test_two_hosts_cards_viewers_categories_and_stop_are_independent`、`test_search_category_sort_and_filter_are_composable` | 已實作 | 查詢、雙房資料及排序 | 開播卡片、無結果及縮圖 | `NOT_RUN` |
| P06／`PR20-P06` | `test_directory_paginates_many_offline_channels_without_runtime_room_creation`、`test_directory_client.mjs` 的分頁連結；HTTP 六角色資料未達 25 頻道 | 已實作（fixture） | 分頁、查詢保留 | 以至少 25 頻道的獨立資料庫跨頁 | `NOT_RUN` |
| P07／`PR20-P07` | HTTP `follow_unfollow`、`test_follow_is_personalized_idempotent_and_not_triggered_by_get` | 已實作 | 追蹤狀態與持久化 | 追蹤列表及登出 | `NOT_RUN` |
| P08／`PR20-P08` | HTTP `profiles_ownership`、`test_fixed_channel_route_canonicalizes_case_and_rejects_invalid_urls` | 已實作 | 路由及重新導向 | 跨隔離設定檔開連結及重整 | `NOT_RUN` |
| P09／`PR20-P09` | HTTP `profiles_ownership`、`test_hidden_studio_link_does_not_replace_backend_ownership_checks` | 已實作 | 非 owner 拒絕 | 控制台與導覽體驗 | `NOT_RUN` |
| P10／`PR20-P10` | HTTP `csrf_idor`、`test_profile_post_requires_csrf_and_ownership_not_payload_ids` | 已實作 | 403／400、資料不變 | 實際表單錯誤及恢復 | `NOT_RUN` |
| P11／`PR20-P11` | `test_media_fallbacks_render_on_directory_profile_and_settings_after_upload_and_remove`、`test_media_upload_rejects_forged_types_bad_csrf_and_oversized_files` | 已實作 | 上傳／移除、型別與權限 | 圖片實際呈現 | `NOT_RUN` |
| P12／`PR20-P12` | `test_platform_client.mjs`、`test_directory_client.mjs` 的圖片錯誤備援及重試案例 | 已實作（mock） | 404／解碼失敗事件、重試行為 | 真實瀏覽器封鎖／解碼及 Network 證據 | `NOT_RUN` |
| P13／`PR20-P13` | `D01` 人工紀錄、`test_platform_client.mjs` 的主題偏好；鍵盤與響應式整體無自動案例 | 部分，鍵盤與響應式為 `NOT_IMPLEMENTED` | 主題偏好 | 深淺色、鍵盤、約 375／768／1024px 及手機圖示 | `NOT_RUN` |
| 第 5 節 1／`R01`～`R03`、`P02` | HTTP `six_role_login`、`two_hosts_four_viewers_simulated`、整合 `test_pages_ready_two_hosts_four_viewers_and_pair_scoped_signaling` | 已實作（模擬旗標、應用層） | 角色、各房 LIVE、觀看配對及人數 | 雙主播同時擷取、四觀眾都看得到且聽得到 | `NOT_RUN` |
| 第 5 節 2／`R02`～`R03` | 整合 `test_pages_ready_two_hosts_four_viewers_and_pair_scoped_signaling` | 已實作（模擬 SDP／ICE） | 配對、拒絕跨房及舊世代 | 去識別化真實 Peer 狀態及影音 | `NOT_RUN` |
| 第 5 節 3／`R04` | HTTP `chat_isolation`、整合 `test_four_viewers_chat_votes_pins_and_thumbnails_remain_independent` | 已實作（聊天及相關事件） | 事件、內容及歷史，以守衛確認負向操作 | 彈幕、@提及、表情及特效的位置和房間 | `NOT_RUN` |
| 第 5 節 4／`R05` | HTTP `poll_isolation`、同一整合聊天／投票案例 | 已實作 | 雙房兩題四票、重投及跨房拒絕 | 票題與結果畫面、A 結束後 B 可投 | `NOT_RUN` |
| 第 5 節 5／`R06` | HTTP `gift_points_leaderboard_isolation`、整合 `test_gift_ledger_leaderboards_and_global_points_reconcile_across_rooms` | 已實作 | 餘額、收禮者、帳本、榜單 | 特效和榜單畫面、扣款對照 | `NOT_RUN` |
| 第 5 節 6／`R07` | 同一整合禮物／全站點數案例、HTTP `channel_switch_reconnect` | 已實作 | 全站點數與房間帳本分開 | 同帳號切房、重新領點的 UI | `NOT_RUN` |
| 第 5 節 7／`R08` | 整合 `test_four_viewers_chat_votes_pins_and_thumbnails_remain_independent`、`test_cross_room_message_moderation_is_rejected_without_mutation` | 已實作 | 跨房雙向拒絕 pin／delete，兩房資料均不變 | 各房置頂與解除的畫面及觀眾按鈕 | `NOT_RUN` |
| 第 5 節 8／`R09` | 整合同一聊天／投票／縮圖案例、`test_directory_thumbnails_keep_the_original_room_and_expire_on_stop` | 已實作 | 標題／縮圖歸屬及舊圖失效 | 首頁輪詢、兩房實圖 | `NOT_RUN` |
| 第 5 節 9／`R10` | HTTP `profiles_ownership`、`host_authorization`，整合 `test_owner_permissions_are_enforced_by_pages_and_all_host_controls` | 已實作 | 非 owner 的控制台、直播及互動操作 | 配合保留瀏覽器拒絕畫面 | `NOT_RUN` |
| L01／`PR20-L01` | HTTP `channel_switch_reconnect`、整合 `test_switch_refresh_reconnect_and_restart_release_only_the_old_generation` | 已實作 | 轉房配對與舊訊號 | A→B→A 真實影音和狀態 | `NOT_RUN` |
| L02／`PR20-L02` | 同一整合切房／重連案例、`test_chat_client.mjs` 的 PR20 重連案例 | 已實作（mock） | 世代、listener、其他頁獨立 | A1 重整後播放且 A2 無中斷 | `NOT_RUN` |
| L03／`PR20-L03` | `test_media_pages.mjs` 的 PR20 配對替換及 BFCache；`test_chat_client.mjs` 的 BFCache 還原 | 已實作（mock） | 模擬復原狀態 | 真的按上一頁，區分還原與重載 | `NOT_RUN` |
| L04／`PR20-L04` | `L03` 歷史工具可記證據，真實命中須 Chrome DevTools；同上僅模擬 | 真實命中為 `NOT_IMPLEMENTED` | 僅模擬事件 | 保存 `event.persisted` 的實際值與原因 | `NOT_RUN` |
| L05／`PR20-L05` | `test_directory_client.mjs` 的前背景／計時器案例、`test_media_pages.mjs` 的播放案例 | 已實作（mock） | 輪詢及資源清理 | 真實前背景節流、播放恢復 | `NOT_RUN` |
| L06／`PR20-L06` | 整合同一切房／重連案例、`test_media_pages.mjs` 的重連 ACK 案例 | 已實作（模擬） | 重連與狀態機；沒有真實跨網路 | DevTools 離線／恢復及實際 Socket | `NOT_RUN` |
| L07／`PR20-L07` | `test_chat_client.mjs` 的離頁只斷自己的 chat、`test_media_pages.mjs` 的影音 Socket 離頁 | Socket 清理已實作，同帳號計數為 `NOT_IMPLEMENTED` | 模擬資源隔離；本堆疊按分頁計數 | 同帳號開／關兩頁與聊天及影音持續 | `NOT_RUN` |
| L08／`PR20-L08` | 整合 `test_logout_and_final_disconnect_clear_bindings_pairs_and_background_tasks`、`test_account_integration.py` 的 session 撤銷案例 | 已實作 | 拒絕舊登入的寫入及訊號 | 多分頁登出後 UI、扣款不變 | `NOT_RUN` |
| L09／`PR20-L09` | HTTP `stop_restart_isolation`、整合切房／重開及並行案例 | 已實作 | A 停播後狀態／清理及 B 保持獨立 | B 影音與互動持續 | `NOT_RUN` |
| L10／`PR20-L10` | HTTP `stop_restart_isolation`、整合切房／重開及 JS 直播世代案例 | 已實作 | 新場次與舊 ACK 拒絕 | A1／A2 真實恢復播放且 B 持續 | `NOT_RUN` |
| L11／`PR20-L11` | `test_media_pages.mjs` 的影音 Socket 離頁、整合登出／最終清理案例 | 已實作（mock） | 離頁清理、背景任務釋放 | 主播重整或離頁後重新授權，B 不受影響 | `NOT_RUN` |
| 第 7 節實體 Camera／Mic、靜音與關鏡頭／`V01` | `test_media_pages.mjs` 的權限／媒體旗標；`V01` 人工記錄 | 真實媒體為 `NOT_IMPLEMENTED` | 模擬權限及旗標 | 兩主播兩套裝置與可辨識聲畫 | `NOT_RUN` |
| 第 7 節螢幕分享、畫質／`V02`、`V03` | `test_screen_sharing_flag_reaches_viewers_without_new_pairing`、`test_media_pages.mjs` 分享及自選畫質 | 已實作（mock） | 狀態、切軌及觀眾設定 | 真實分享畫面及畫質 stats | `NOT_RUN` |
| 第 7 節端到端影音／`V04` | `tools/demo_measurements.py` 記錄、`tests/test_demo_measurements.py` 統計及輸入 | 量測帳本已實作，自動擷取為 `NOT_IMPLEMENTED` | 合成樣本和統計 | 來源／觀眾的原始影音樣本 | `NOT_RUN` |
| 第 7 節全螢幕／劇場、手機／`V05`、`D02` | `test_theater_client.mjs` 模擬；真實 Safari、Firefox、Edge 應另驗 | 劇場 mock 已實作，真機為 `NOT_IMPLEMENTED` | 劇場模式狀態與 Esc | 真瀏覽器、觸控、原生全螢幕 | `NOT_RUN` |
| 第 7 節跨網路及 TURN／`D03` | 操作手冊與證據欄 | `NOT_IMPLEMENTED` | 否 | 獲授權入口後，以真實網路及 relay 查驗 | `NOT_RUN` |
| 第 8 節資源清理與容量 | HTTP `cleanup`、整合 `test_logout_and_final_disconnect_clear_bindings_pairs_and_background_tasks`、`test_bounded_three_cycle_application_simulation_reconciles_and_releases` | 已實作（短程應用層） | 連線、任務及帳本基線 | 活躍 Peer／track、CPU、記憶體趨勢 | `NOT_RUN` |
| 第 8 節 60 分鐘／`S60` | `demo_measurements.py profile` 只產生計畫；`S60` 人工記錄 | 六角色影音長跑為 `NOT_IMPLEMENTED` | 計畫及證據欄 | 真實雙房至少 60 分鐘，每 5 分鐘採樣 | `NOT_RUN` |
| 第 9 節總門檻、全量回歸 | `joint_acceptance.py record`、`tests/test_acceptance_harness.py`、既有全量 Python／JavaScript 指令 | 已實作（記錄及回歸） | 暫存測試與證據格式 | 逐項核對六角色結果及證據 | `NOT_RUN` |

L07 基礎堆疊未實作同帳號計數的自動驗收。其 `webrtc.py` 仍以 `len(live_room.viewers)` 發出計數。#33 提及的新算法由 #53 進入 `main`，本補強分支保留 #37 的程式。正式驗收 L07 前先檢查受測版是否包含該算法。 [Issue #33 更新](https://github.com/xiang12001/StreamTogether/issues/33#issuecomment-7191437244)

Issue #33 留言追加的條件也分開保存結果：

| 追加條件 | 對應案例 | 工具實作 | 可自動驗證 | 須人工完成 | 目前狀態 |
| --- | --- | --- | --- | --- | --- |
| #20、#21 等待開播與 ICE | `test_waiting_viewers_receive_state_before_pair_and_distinct_connections`、`test_malformed_signals_are_rejected_without_broadcast` | 已實作（配對及負向模擬）；原單一 ICE 候選失敗為 `NOT_IMPLEMENTED` | 等待中的配對命令、拒絕無效訊號 | 一位主播及四位已等待觀眾的真影音，觀察原 ICE 情境 | `NOT_RUN` |
| #26 跨房與裝置／辨識 | 整合跨房案例覆蓋房間通訊，辨識方式及字幕流程無對應工具 | 字幕、跨網路及 Edge 實機為 `NOT_IMPLEMENTED` | 跨房一般事件 | 紀錄裝置端／雲端辨識方式及手機、Edge、跨網路的實際結果 | `NOT_RUN` |
| #42 新 UI 的合併後補測 | P05、P13、L09、L10 及 V02～V05；互動視覺另看第 5 節 | 部分有 mock，整組合併後頁面操作為 `NOT_IMPLEMENTED` | 演算法、輪詢狀態與互動事件 | 在合併版 `098d88d` 補查，另記先前 14 步的 `bbca65a`。補查分享、背景音樂、延遲、領點、表情、彈幕／禮物位置、約 1000px 及溢出、多房間導覽、手機圖示關閉、深淺色與鍵盤、Safari／Firefox／Edge 及真手機。 | `NOT_RUN` |

追加來源見 [#20／#21／#26](https://github.com/xiang12001/StreamTogether/issues/33#issuecomment-7169973983) 及 [#42](https://github.com/xiang12001/StreamTogether/issues/33#issuecomment-7175248083)。[Issue #90 的本機補測](DEMO-RESULTS.md#20261201-issue-90-同步紀錄) 另列，供核對版本、情境與缺口。
