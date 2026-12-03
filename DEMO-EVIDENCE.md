# 期末 Demo 技術證據與準備清單

本文件以 2026/11/24 的程式檢查、課程來源與使用者最新真人回報為基準。用途是整理能交給助教核對的證據，不是宣告跨網路或全部人工驗收已通過。課程要求與專案舊文件中的 12/13 內部目標不同；正式 Demo 日期依老師文件為 **12/14、12/21**。

## 歷史真人證據範圍

使用者本輪親自回報本機 Chrome／Edge 驗收：A 真實開播、A1／A2 同時觀看影音、A1 F5 恢復、A 停播／重播無須觀眾 F5、A 三人聊天不重複、投票與重複投票限制、禮物扣點及榜單皆 PASS；B 單獨開播及 B1 觀看影音、B 聊天與投票未流入 A、B1 禮物扣點／通知／F5 一致、B 榜單更新且 A 收禮統計不變皆 PASS。完整 13 項原始回報及來源見 [歷史真人驗收結果](DEMO-RESULTS.md)。

這些是**使用者回報的真人操作**。未取得逐項原始畫面、精確操作時間或測量數字。按現行證據要求重作判定時，缺少逐項證據則記為 `UNKNOWN`。A／B 為**先後**開播的隔離驗證，不能寫成雙主播同時直播隔離已通過。

同一電腦 A／B 同時開播時 B 取不到媒體裝置，列 **BLOCKED**；B 單獨成功，疑似裝置競爭但根因尚未確認。真實雙主播四觀眾同時直播、Azure 跨網路影音／TURN、iPhone Safari、長時間穩定性與端到端影音延遲均 **NOT_RUN**。沒有端到端延遲樣本或低於1秒的結論。後文程式盤點及歷史未驗描述須依這個明確範圍判讀，不會自動擴大為全功能 PASS。

## 課程依據與版本

正式來源：[115-1 電子工程總整課程 HackMD](https://hackmd.io/@andrewbartholomeo/rkBTBV1rMl)。本輪已取得來源文字快照，快照 SHA256 為 `7da13dd2eb97713c9960ce11cb4e16f5bbc9fa2bd771e984d4562d1c59878070`。保留下載時間、來源網址、原文與 SHA256 供報告引用；課程若更新，應重新比對日期與要求，不能只引用此離線快照。

課程 Final Demo 的操作要求為：每組 15 分鐘、一台自己的電腦與一台助教提供的電腦、一位主播與一位觀眾、地點 EE601-5 Lab，分別連 RTLab1／RTLab2，主播現場唱歌或演奏，助教用碼錶量測直播延遲。Latency、Chat Room、Reward System、Filters、Subtitles、Background Music、Signup、Login、Homepage、UI/UX、Stress Testing 是評估項目；不能把每個項目都說成課程規定一定要開發。

本輪 Git 核對結果：

| 項目 | 已核對狀態 |
| --- | --- |
| 遠端 `main` | `a7c16da9514be677e8f1ef6e8a70b5d0ac295359` |
| 內部 PR20 測試提交 | `64f934b899140d3c840b44cba533c6b8a67766ec` |
| PR20 分支最新提交 | `dd7f640064c51795219cd63f8e51cb6bbe2cc60b`；相較 `64f934b` 只新增 `PR20-HANDOFF.md` |
| GitHub 實際 PR | [Draft PR #19](https://github.com/xiang12001/StreamTogether/pull/19)，open、draft、尚未合併；內部「PR20」是開發階段名稱 |
| PR base | `main`；本輪 API 的 mergeable 為 unknown，不能據此聲稱有衝突或無衝突 |
| 本輪開發 | 獨立 Clone／`test/final-demo-readiness`，基於 `dd7f640`；只新增測試工具與文件，未 Commit／Push／Merge |

本輪保持與原工作區隔離。原本三個未提交檔案仍保留；沒有修改 WebRTC 核心。Claude Code 的即時工作位置無法由本文件證明，後續應以雙方實際分支及檔案差異協調，不能假設對方沒有工作。

續作已在全新隔離庫於127.0.0.1:5051實際啟動，保留舊5050；真HTTP／Socket.IO polling十三項通過，含聊天、即時投票、禮物與跨房隔離。這十三項程式測試本身不包含Camera／Mic、真實PeerConnection或Chrome呈現；使用者後續真人回報另列於本文件前段及[最新結果](DEMO-RESULTS.md)。RTLab1／RTLab2與完整期末Demo尚未驗收。

## 系統架構與資料流

```mermaid
flowchart LR
    H["主播瀏覽器<br/>Camera / Mic / 畫面效果 / Web Audio"]
    V["觀眾瀏覽器<br/>播放器 / 聊天 / 投票 / 禮物"]
    P["HTML / CSS / Vanilla JavaScript"]
    F["Flask + Flask-SocketIO<br/>登入 / CSRF / 頻道所有權驗證"]
    R["單一程序 RoomRegistry<br/>每頻道 LiveRoom / SID 綁定 / 互動狀態"]
    DB[("隔離 SQLite<br/>帳號 / 頻道 / 聊天 / 投票 / 禮物交易")]
    NET["STUN / TURN<br/>跨 NAT 連線協助<br/>本輪未建置或實測"]
    H --> P
    V --> P
    P <-->|HTTP 表單與目錄 API| F
    H <-->|Socket.IO 訊號與互動| F
    V <-->|Socket.IO 訊號與互動| F
    F <--> R
    F <--> DB
    H <-->|WebRTC P2P 影音，每位觀眾一組配對| V
    H -. ICE .-> NET
    V -. ICE .-> NET
```

`app.py` 建立 Flask 與 `threading` 模式 Socket.IO；`auth.py` 管理可撤銷登入與 CSRF；`rooms.py` 以伺服器綁定的頻道選擇每個事件的狀態及資料範圍。`webrtc.py` 與 `static/js/broadcast.js`、`watch.js`、`webrtc-common.js` 處理影音配對及訊號，這批由 Claude Code 負責的核心不在本輪修改範圍。

影音是主播直接傳給各觀眾的 P2P WebRTC，沒有經 Flask 轉送媒體。Socket.IO 測試中的 SDP／ICE 只證明訊號邏輯，沒有產生真實編碼媒體。點數餘額是全站帳號共用的虛擬餘額；禮物交易與本場排行榜必須依頻道及直播場次區分。不能以「餘額跨頻道同步」誤判為房間串台。

部署參考 `deploy/gunicorn.conf.py` 使用 1 worker、100 threads；房間、配對及部分互動狀態在程序記憶體中。這個設定不是已實測能容納 100 位觀眾的證明，也不能直接增加 worker 數期待共享記憶體狀態。`rooms.py` 的 64 個 context、2048 條 binding 是保護上限，不是量測容量；同一觀眾可能有不同 namespace 或多分頁連線。實際瓶頸還包括主播上傳頻寬、瀏覽器編碼、CPU、記憶體與網路。

現有技術包括 Python、Flask、Flask-SocketIO、HTML／CSS／Vanilla JavaScript、SQLite／MySQL 資料介面、WebRTC、Canvas、Web Audio、瀏覽器 speechSynthesis；Azure／Caddy／systemd／Gunicorn 屬既有部署設計。**本輪沒有啟動 Azure、連線正式 MySQL、公開測試服務或新增付費資源。**

## 功能完整性與證據邊界（真人回報前的程式盤點）

下表保留初始程式盤點，部分當時未驗的本機影音／互動案例已由前段最新真人回報補足；以最新明列項目為準，其餘缺口仍保留。分類套用於「該欄明確描述的範圍」，不是整項功能的全面驗收結論：

- **A：已實作且已有程式測試證據。** 既有測試檔與歷史通過紀錄可核對，但不表示本輪全部重跑。
- **B：已實作，但相關真實瀏覽器／裝置／影音情境尚未驗收。**
- **C：部分實作，距離該需求仍有缺口。**
- **D：在本次檢查的程式範圍未找到實作。**

| 功能／範圍 | 分類 | 程式與測試證據 | 還缺的真實驗收或功能 |
| --- | --- | --- | --- |
| 首頁、目錄、搜尋、分類、排序、分頁、固定頻道網址 | A／B | `channel_pages.py`、`channel_catalog.py`、`static/js/directory.js`；`tests/test_channel_pages.py`、`test_directory_client.mjs` | 歷史 Chrome 已記錄搜尋／分類／排序 PASS；跨頁與完整目錄流程曾被控制工具阻擋，新六角色環境仍需實際操作 |
| 註冊、登入、登出、CSRF、工作階段撤銷 | A／B | `auth.py`；`tests/test_auth.py`、`test_account_integration.py`、`test_channel_pages.py` | 六個獨立瀏覽器身分及新環境人工登入；不能以舊口頭 PASS 代替當下身分核對 |
| 頻道設定、所有權、Unicode 名稱、追蹤、圖片上傳／移除／備援 | A／B | `channel_identity.py`、`channel_catalog.py`、`channel_pages.py`、`static/js/platform.js`；`test_channel_identity.py`、`test_channel_catalog.py`、`test_channel_pages.py`、`test_platform_client.mjs` | 使用者真實上傳 JPEG、404／解碼失敗、跨頁追蹤與取消追蹤尚待完整瀏覽器流程 |
| 主播控制台、開停播、來源切換、麥克風／攝影機控制 | A／B | `templates/broadcast.html`、`static/js/broadcast.js`；`tests/test_webrtc.py`、`test_media_pages.mjs`、`test_multiroom_integration.py` | 真實 Camera／Mic 授權、停重播、聲音與影像；由 Claude Code 的核心修正分支整合後再驗 |
| 聊天、Emoji、@ 提及、主播標示、置頂與刪除留言 | A／B | `chat.py`、`interactions.py`、`static/js/chat.js`、`chat-compose.js`；`test_chat.py`、`test_chat_client.mjs`、`test_chat_compose_client.mjs`、`test_pinned_thumbnail.py` | 真實瀏覽器雙房間聊天、重連、BFCache 與跨頁清理仍未全面通過 |
| 聊天室管理 | C | 已有主播刪除本場留言及每帳號發言限流；`tests/test_interactions.py`、`test_chat.py` | 沒有完整管理員角色、禁言／解除禁言；重複洗版辨識與詞彙過濾未見完整實作 |
| **即時投票**：建立、投票、結束、結果保存、房間隔離 | A／B | `interactions.py`、`interaction_store.py`、`static/js/interactions.js`；`test_interactions.py`、`test_interactions_client.mjs`、`test_multiroom_integration.py` | 真實雙房間同時投票；保留既有一帳號一票與主播權限，不因 Demo 刪除或弱化 |
| 虛擬禮物、每日點數、交易一致性、斗內留言與效果 | A／B | `gifts.py`、`database.py`、`static/js/gifts.js`、`speech.js`；`test_gifts.py`、`test_points_superchat.py`、對應 JS 測試 | 觀眾點擊後主播／觀眾都看到效果、點數一致；語音播放需使用者解鎖及耳機實聽；無真實金流 |
| 本場禮物排行榜 | A／B | `database.py`、`static/js/gifts.js`；`test_gifts.py`、`test_multiroom_integration.py` | 實際雙房間隔離及同分排序；目前本場前五名，不等於完整歷史統計或點數總榜 |
| 畫質選擇、自動降階與連線數據 | A／B | `quality.py`、`static/js/viewer-quality.js`；`test_quality.py`、`test_viewer_quality_client.mjs` | 真實網路壅塞、不同瀏覽器 sender 參數與 CPU／頻寬；數據不能直接解讀為觀看端到端延遲 |
| 畫面標記延遲測試 | A／B | `latency.py`、`static/js/latency-test.js`、`LATENCY-TEST.md`；`test_latency.py`、`test_latency_client.mjs` | 已有程式，不重做；標記範圍是畫面送出至顯示，另需碼錶／同一外部錄影對照及聲音實測；本輪無延遲數值 |
| UI／UX：深淺色、劇場、全螢幕、鍵盤與圖片備援 | A／B | `static/js/platform.js`、`theater.js`、樣式與模板；`test_platform_client.mjs`、`test_theater_client.mjs`、`test_twitch_ui.py` | 實際可讀性、焦點順序、全螢幕退出、不同解析度操作；單元測試不能取代使用者體驗 |
| 手機、iPad、iPhone Safari | C／B | 響應式 CSS、`playsinline`、iOS Canvas 近似濾鏡及前背景處理；`test_studio_effects_client.mjs`、`test_media_pages.mjs` | 響應式與備援有程式；iPhone Safari 影音、自動播放、背景恢復及長時間使用未實機驗收 |
| 濾鏡 | A／B | `static/js/studio-effects.js`：黑白、復古、暖／冷色、高對比與相容模式；`test_studio_effects_client.mjs` | 需確認觀眾收到處理後影像、iOS 近似效果與性能；不是只有主播預覽 CSS |
| 字幕 | D | 本輪搜尋未找到直播字幕、ASR、字幕軌或字幕輸入功能 | `speechSynthesis` 是斗內文字轉語音，並非字幕；不要誤報已完成。是否新增應另估瀏覽器支援及 Demo 收益 |
| 背景音樂 | A／B | `static/js/studio-effects.js` Web Audio 混音、`templates/broadcast.html` 本機音檔控制；`test_studio_effects_client.mjs` | 已有本機檔案、音量與監聽；要實聽觀眾混音、麥克風靜音與停播清理，不必新增一套播放器 |
| 壓力與穩定度 | C | `tests/test_multiroom_integration.py` 已有雙主播四觀眾、並行投票／禮物、停播及資源清理邏輯測試 | 屬 Socket.IO test client／模擬 SDP／ICE；不能當成真實影音壓測。受控應用層負載、長時間與 CPU／RSS 證據需另記 |

歷史完整回歸為 Python **490 passed、5 skipped**，JavaScript **303 passed**，ResourceWarning 與非預期隔離違規均為 0；這是先前 PR20 的記錄，**不是 2026/11/24 本輪重新執行的結果**。更早 PR19 的 483／297 與 localhost HTTP 24 也應保留各自版本、時間及範圍，不能相加成新的測試數量。本輪新增工具的實際測試結果應引用本輪產出的測試日誌，不先在本文件填 PASS 數量。

## 可重現的驗收證據

六角色初始化的預期對應如下；實際 `user_id`、擁有的 slug 與觀看 slug 應由新測試環境產出的角色清單驗證，不能沿用舊 TEMP 的數字：

| 測試帳號 | 測試角色 | 應觀看頻道 | 自己擁有的頻道設定 |
| --- | --- | --- | --- |
| JointHostA | 主播 A | A | `A 頻道 🧑‍💻`／科技，標題 `PR20-A` |
| JointHostB | 主播 B | B | `B 音樂頻道 🎵`／音樂，標題 `PR20-B` |
| JointA1、JointA2 | A 觀眾 | 主播 A 的 slug | 各有自己的預設頻道，不能被改成主播 A 的展示設定 |
| JointB1、JointB2 | B 觀眾 | 主播 B 的 slug | 各有自己的預設頻道，不能被改成主播 B 的展示設定 |

網站原本允許每個帳號擁有頻道，六角色只是測試分配，不是新建資料庫權限角色。帳號與頻道都應經現有登入、CSRF、設定及所有權檢查。測試密碼與 session key 僅在本機新環境生成，不放到 Git、報告截圖、PR 或公開文件。

每項保存案例 ID、Git commit SHA、來源快照摘要與未提交狀態、實測時間和時區、操作者代號、作業系統、瀏覽器及版本、六角色的隔離方式、驗證層、預期及實際結果、日誌或截圖相對路徑與 SHA256。

新增驗收紀錄使用 `PASS`／`FAIL`／`BLOCKED`／`NOT_RUN`／`UNKNOWN`。`TIMEOUT` 另記執行狀態，`NOT_IMPLEMENTED` 只描述工具覆蓋。 新人工 PASS 和 FAIL 都要附可讀取的去識別化證據。操作者先檢查再放入本輪 `audit/evidence/`，以 `--evidence` 附相對路徑，並以 `--redacted` 確認已去識別化。工具登記原檔案的摘要，仍需人工確認畫面及日誌已移除明文 Cookie、密碼、Session Token、私鑰、TURN 憑證、原始 SDP／ICE 及個資。補測另追加結果，保存原始失敗及逾時。 [操作指令](DEMO-LOCAL.md#結果日誌與證據)

HTTP 報告用來核對其應用層案例。B4、B14、B15、C1 及單房間 60 分鐘結果另見 [#90 同步紀錄](DEMO-RESULTS.md#20261201-issue-90-同步紀錄)。六角色真人影音及真實跨網路的證據各自記錄。

若 Chrome 控制工具不能可靠確認來源，標記 BLOCKED 並保留失敗步驟；不再重試同一問題，也不關閉安全限制。只有操作員確實完成且有可核對紀錄的項目，才記錄真人驗收 PASS。HTTP／程式層檢查要另外列出，不能冒充瀏覽器或實體影音。

## 延遲量測的報告口徑

既有 `LATENCY-TEST.md` 的畫面標記量測與 WebRTC 連線數據應保留。它們和助教碼錶的「實體事件至觀眾看到／聽到」範圍不同。HTTP RTT、signaling 時間、RTT/2 加 jitter buffer 都不是端到端影音延遲。

建議可比較的方法：

1. 兩台電腦靠近但各自連 RTLab1／RTLab2，主播放置明確視覺事件（手勢／有編號卡片）在鏡頭內。使用另一台攝錄裝置在**同一段錄影**同時拍到實體事件與觀眾螢幕；以來源事件影格與觀眾顯示影格的差，除以已記錄的錄影 fps。這不需相減兩台不同時鐘。
2. 聲音分開測量：主播發出短促聲音，單一外部錄音同時記錄直接聲與觀眾喇叭聲；保留波形與距離，註明空氣傳播、回音和錄音定位誤差。不要把用耳機避免回授的正常演示與喇叭錄音量測混為同一條件；先測量再切回耳機。
3. 碼錶對照由同一位量測者在看到／聽到來源事件時啟動、觀眾端出現時停止；記錄是人工反應量測，不能報告不合理的小數精度。與助教約定相同事件及口徑，多次量測避免挑最低值。
4. 每種條件多次記錄影像與聲音樣本，保留失敗與無效樣本理由；分開計算樣本數、平均、中位數、最大值。既有畫面標記結果獨立記錄，保留時鐘校正誤差與「不含鏡頭感光」範圍。

條件包含：網路與時間、兩端裝置／OS／瀏覽器版本、來源及輸出解析度／fps、畫質模式、濾鏡／音樂、前景狀態、觀眾數、連線型態 direct／relay／unknown、量測方法與誤差。只記錄 ICE 候選型態等必要摘要，不公開候選 IP、完整 SDP、TURN 密碼或登入 cookie。連線型態無證據時填 unknown。

**目前沒有本輪實際影音延遲結果，也沒有「小於 1 秒」結論。** 記錄工具處理樣本和統計，不會自行替測試填數字。

## 15 分鐘助教 Demo 腳本

以下腳本依正式一主一觀情境安排，雙主播四觀眾的隔離驗收作為準備與備用證據，不占用必要的唱歌、聲音與延遲展示時間。腳本成立的前提是未來另行取得並完成安全可存取的 HTTPS／跨網路環境；`127.0.0.1` 只供同一台電腦準備，不能讓助教電腦連線，也不代表 RTLab1／RTLab2 已通過。

| 時間 | 操作與應觀察結果 | 要保存的證據／失敗處理 |
| --- | --- | --- |
| 0:00–1:00 | 說明一主一觀與網路；展示首頁與頻道卡，確認自己的電腦連 RTLab1、助教電腦連 RTLab2 | 記錄環境與 commit；若授權的 HTTPS 網站無法存取，直接列出阻礙，不能改說 localhost 已跨網路 |
| 1:00–2:00 | 展示註冊或登入、進自己的頻道後台；助教在獨立電腦找到頻道 | 避免錄入密碼，確認主播／觀眾身分不同；註冊遇限流可使用事先建立的測試帳號並說明 |
| 2:00–4:00 | 開 Camera／Mic、確認瀏覽器權限、開始直播；助教看影像、解除自動播放靜音並確認聲音 | 真正看到與聽到後才判 PASS；失敗記瀏覽器錯誤與已去識別的 ICE 摘要，交由核心負責分支處理 |
| 4:00–6:00 | 主播現場唱歌或演奏一小段；觀眾確認持續影像與聲音 | 不以預錄背景音樂代替課程的現場表演要求；使用耳機減少回授 |
| 6:00–8:00 | 助教碼錶量測明確事件；演示既有畫面標記測試並說明量測邊界 | 保存本次原始樣本與方法；不能用 signaling 或 HTTP 時間代填 |
| 8:00–10:00 | 兩端互發聊天室訊息；主播開即時投票，觀眾投票，主播結束並顯示結果 | 展示即時性與一帳號一票；投票功能必須保留 |
| 10:00–11:30 | 觀眾送虛擬禮物，觀察扣點、特效、本場排行榜；主播置頂一則留言 | 確認站內虛擬點數、沒有真實付款；只展示已驗收可用的聲音效果 |
| 11:30–12:30 | 展示一種已驗收濾鏡、背景音樂音量與畫質選擇，再還原穩定設定 | 觀眾確認實際收到效果與混音；未實驗字幕明確說未開發，不假裝展示 |
| 12:30–13:30 | 觀眾離開再加入；主播停止並重新開播，觀眾恢復觀看 | 核對直播狀態、舊畫面停止、重新建立成功；不臨場大量刷新或壓測 |
| 13:30–15:00 | 展示已取得的隔離測試／受控負載摘要、架構與限制，保留問答時間 | 圖表標明模擬或實體、樣本與時間；未通過的跨網路／Safari／長時間項目如實列出 |

正式演示前在助教電腦確認網站可存取、權限、音量、瀏覽器與登入方式。不要要求助教關閉瀏覽器安全設定、安裝不明擴充功能、公開自己的憑證，或在 Demo 現場進行資料庫遷移。

## 可直接用於報告的證據與仍待取得的畫面

| 報告內容 | 現在可引用 | 仍需補上 |
| --- | --- | --- |
| 架構與服務 | 本文件 Mermaid、程式路徑、部署設定的靜態分析 | 部署後實際驗證須另外授權；圖不要畫成已啟動的新服務 |
| 技術與設計理念 | 權限／CSRF、RoomRegistry、P2P、虛擬交易一致性、隔離測試機制 | 各選擇的實測得失與限制 |
| 平台功能 | 功能矩陣與對應測試檔 | 從已驗收的實際網站擷取首頁、控制台、投票、禮物／排行榜與觀眾畫面 |
| Results & Analysis | 具版本及方法的歷史自動化紀錄；本輪新測試的原始日誌 | 實際影音、跨網路、延遲樣本、受控負載數據與錯誤分析 |
| 問題與解法 | 舊六角色資料不一致；以全新庫、所有權驗證、冪等初始化避免角色誤置。瀏覽器控制來源不可確認時標為 BLOCKED | 根因與修正後的對照證據；不能把工具阻礙當成已確認產品 Bug |
| 工作分工與學習心得 | 可整理實際變更的模組、提交、審查與負責範圍 | 每位組員自行確認分工、心得及專業能力內容，不由工具虛構 |
| References | 正式 HackMD、專案文件、使用技術的官方文件 | 完整引用日期與與實際報告內容對應 |

尚未取得的截圖與圖表先列清單，不能產生假網站畫面充當結果。延遲圖只以實測樣本繪製，標示方法／網路／日期；應用層負載圖標出沒有媒體流，不能命名為「WebRTC 最大容量」。發布證據前遮蔽密碼、Cookie、Token、內網 IP／完整 ICE 候選、TURN 憑證及可識別的私人資訊。

## 里程碑與下一步

| 正式日期 | 應完成的內容 | 建議先取得的實證 |
| --- | --- | --- |
| 11/30 Final Report & Demo Description | 確認演示範圍、架構、功能矩陣與 15 分鐘流程 | 六角色初始化／驗證紀錄；可重現的本機操作；列出跨網路待授權事項 |
| 12/07 Final Report | 依課程列出架構、結果分析、工作分工、學習、問題與解法、最終平台畫面 | 整合後真實瀏覽器與影音結果、已取得的截圖、延遲／負載資料；缺項明列 |
| 12/14 Demo with TA | 一主一觀、兩個不同 Wi-Fi、現場表演、碼錶量測 | 事前在授權環境完成完整演練；準備穩定設定及失敗證據，不臨場部署 |
| 12/21 Final Exam / Demo with TA | 修正 12/14 的實際問題，重演必要案例 | 新舊版本與修正回歸對照；不能只保留最好的樣本 |
| 12/21 23:59 Final Document | 課程要求的服務、功能、專業能力、設計理念、分析、進度、分工、問題／解法、技術與引用 | 程式 commit、測試與量測原始證據、實際畫面、成員確認的分工與心得 |

建議優先順序：

1. **先讓正式一主一觀情境可穩定重現。** 完成六角色安全資料與本機流程，與 Claude Code 對照 WebRTC 核心分支的可重現問題；真實 Camera／Mic、停重播與跨網路前置最影響 Demo 成功。公開服務、HTTPS 或 TURN 的實際操作需另行取得授權。
2. **取得可比較的延遲與恢復證據。** 沿用既有標記測試，補碼錶／同框錄影及聲音樣本，不再開發第二套傳輸核心。
3. **在有限時間內完成受控應用層負載。** 設人數、速率、時間、錯誤與停止上限，核對交易及資源釋放；真實媒體負載另做，不以模擬結果宣稱通過。
4. **核心穩定後再做非核心平台亮點。** 優先評估追蹤頻道的站內開播提醒，沿用既有目錄輪詢與登入驗證；其次是本場觀看峰值／互動摘要。先確認現有 API 與資料是否足夠；提醒若只在當前頁面顯示可不需新 Schema，跨裝置持久通知與歷史統計則應獨立設計與遷移。此項為下一批方案，未在本輪擅自修改產品程式。
5. **字幕、錄影、大規模多 worker 等分開估算。** 字幕目前未實作，但屬評估項目而非推定必做；不要在尚未驗證的影音路徑上趕工增加不穩定依賴。

所有階段繼續保留帳號、聊天、**即時投票**、禮物、點數、排行榜與低延遲 WebRTC 的既有設計。不直接修改 main，不 Commit／Push／Merge，也不把這份準備文件當成部署授權。
