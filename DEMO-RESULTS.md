# 本輪 Demo 工具交付紀錄

日期：2026/11/24（Asia/Taipei）。工具驗證時的Git基準為 `test/final-demo-readiness`／PR20分支 `dd7f640064c51795219cd63f8e51cb6bbe2cc60b`，遠端main為 `a7c16da`；既有[Draft PR #19](https://github.com/xiang12001/StreamTogether/pull/19)尚未合併。後續已獲授權保存至新[Draft PR #37](https://github.com/xiang12001/StreamTogether/pull/37)，實際發布SHA與接手方式見[AI-HANDOFF.md](AI-HANDOFF.md)。沒有Merge或部署。

本文保留 2026/11/24 兩階段的測試、阻擋及真人回報。後續 #90 補測另按其版本與情境列出。

## 2026/12/01 Issue #90 同步紀錄

下表引用 #90 的 12/01 更新及先前補測，保留受測情境和原始門檻。Issue #33 工具補強沒有重跑以下實服務及真人項目。 [12/01 進度](https://github.com/xiang12001/StreamTogether/issues/90#issuecomment-7286971536) · [原補測與複核](https://github.com/xiang12001/StreamTogether/issues/90#issuecomment-7258822791)

| 項目 | 當時的結果 | 證據範圍 |
| --- | --- | --- |
| B4 觀眾上限 | `FAIL`（接入時間） | 上限為 2，第一位離開後到第三位播放為 **16.402 秒**，超過 15 秒門檻。第三位可自動加入，另一位持續播放。 |
| B14 觀眾重連 | `PASS`（模擬離線） | Chrome 模擬離線 10／30 秒，恢復影音約 4.038／1.842 秒。真實跨網路為 `NOT_RUN`。 |
| B15 Demo 安全模式 | `FAIL`（9／10 項通過） | 頻譜仍隱藏，但 `MusicExtras.sync()` 初始化重新啟用控制項。 |
| 60 分鐘本機連播穩定性 | `PASS`（團隊複核） | Windows／Chrome 158、單房間，1 主播 2 觀眾，以合成鏡頭及假麥克風執行。共 13 個檢查點，影音中斷、缺樣和逾時均為 0。 |
| 同一輪 60 分鐘延遲 | `FAIL`（自動原門檻） | 第 45 分鐘相較起點增加 +35.86／+32.53 ms，超過 +30 ms 門檻，第 50 分鐘回到門檻內。原自動延遲分項及總結果均為 `FAIL`。 |
| C1 訊令補測 | `PASS`（模擬觀眾） | 1／2／4／8 位模擬觀眾完成訊令。六角色真人影音、實體多電腦效能、雙房 60 分鐘聯合驗收均為 `NOT_RUN`。 |

新增驗收紀錄使用 `PASS`／`FAIL`／`BLOCKED`／`NOT_RUN`／`UNKNOWN`。`TIMEOUT` 另記執行狀態，`NOT_IMPLEMENTED` 只描述工具覆蓋。 歷史工具及 unittest 原生摘要的 `SKIP` 保留原義。歷史 `NOT_TESTED`／`NOT_MEASURED` 的未執行情境以 `NOT_RUN` 閱讀。

## 歷史使用者真人驗收回報

整理日期：2026/11/24（Asia/Taipei）。證據來源是使用者在本次交接訊息中親自回報的本機 Chrome／Edge 操作；**不是 Codex 自行自動操作瀏覽器的結果**。未另取得實測時間、原始錄影或逐項截圖，不補造這些證據。測試限隔離 localhost。以下保留原回報；若按現行證據要求重新判定，缺少可核對的逐項證據時記為 `UNKNOWN`。

| 案例 | 原始回報狀態 | 使用者親自確認的結果 |
| --- | --- | --- |
| M01 | PASS | JointHostA 真實開播，動態影像與麥克風正常。 |
| M02 | PASS | JointA1、JointA2 同時觀看 A，影音正常。 |
| M03 | PASS | A1 按 F5 後正常恢復影音。 |
| M04 | PASS | A 停播後觀眾狀態更新，重新開播後無須 F5 即恢復影音。 |
| M05 | PASS | A 頻道三人聊天室即時收發，沒有重複訊息。 |
| M06 | PASS | A 頻道投票即時同步，重複投票限制正常。 |
| M07 | PASS | A 頻道禮物、扣點與排行榜正常。 |
| M08 | PASS | JointHostB 單獨開播，影音正常。 |
| M09 | PASS | JointB1 觀看 B，動態影像與聲音正常。 |
| M10 | PASS | B 頻道聊天室正常，A 頻道沒有出現 B 的訊息。 |
| M11 | PASS | B 頻道投票同步、重複投票限制正常，A 頻道未出現 B 的投票。 |
| M12 | PASS | B1 送禮成功，沒有重複通知，扣點正確，F5 後一致。 |
| M13 | PASS | B 頻道排行榜正確更新，A 頻道收禮統計保持不變。 |

**隔離證據的限制：A、B 是先後開播與操作的驗證。以上不能宣稱已完成兩名主播同時直播時的影音或互動隔離。** A1／A2 同時觀看 A 的通過結果，也不等於雙主播、四觀眾同時直播通過。

| 項目 | 狀態 | 限制及後續 |
| --- | --- | --- |
| 同一台電腦同時開播 A、B | BLOCKED | B 無法取得媒體裝置；B 單獨開播成功。疑似裝置競爭，根因尚未完全確認，不能直接認定為網站 Bug 或瀏覽器／硬體限制。重現與證據交由使用者協調 Claude Code 處理，這次沒有修改 WebRTC 核心。 |
| 真實雙主播、四觀眾同時直播 | NOT_TESTED | 需可同時取得媒體裝置的安全測試環境，保留為後續真人情境。 |
| Azure 跨網路影音與 TURN | NOT_TESTED | 本輪未部署、未操作 Azure 或正式 MySQL；跨網路測試須另授權。 |
| iPhone Safari | NOT_TESTED | 尚無實機驗收回報。 |
| 長時間穩定性 | NOT_TESTED | 尚無長時間連線／影音測試回報。 |
| 端到端影音延遲 | NOT_TESTED | 影像及聲音延遲尚未實測，數據保持空白；HTTP RTT、Socket.IO ACK 或連線建立時間不能代替影音端到端延遲，也沒有低於1秒結論。 |

Chrome 自動控制先前的 BLOCKED 紀錄仍成立；使用者真人回報僅補足本節列出的案例。BFCache、圖片流程、完整跨頁導覽及其他未在回報中明列的項目不因此升級為 PASS。

## 實際測試

| 本輪新增工具測試 | PASS | SKIP | FAIL／ERROR | 範圍 |
| --- | ---: | ---: | ---: | --- |
| 六角色與隔離 CLI | 13 | 3 | 0 | 正常表單／CSRF、所有權、預檢、冪等、補缺、拒絕衝突、來源驗證、結果歷史 |
| localhost 實例識別 | 3 | 0 | 0 | 禁用環境 HTTP proxy、拒絕重導向與不同 run／PID；回應以 mock 驗證 |
| 離線延遲帳本 | 14 | 0 | 0 | 影音／情境分組、統計、輸入／不確定度、真正 subprocess CLI、重複及未確認樣本拒絕 |
| 應用層 smoke 工具 | 2 | 0 | 0 | 參數硬上限、全新庫、三輪兩主播／四觀眾與正常權限、對帳及清理 |
| 聲光 cue JavaScript | 9 | 0 | 0 | DOM／timer／Web Audio 模擬、取消、卸載、舊回呼競態 |

Python 合計 **32 PASS／3 SKIP／0 FAIL**；JavaScript **9 PASS／0 FAIL**。成功輪日誌未出現 ResourceWarning；延遲帳本與 smoke 定向執行另把 ResourceWarning 當錯誤。三個 SKIP 分別為兩個 Windows symlink 權限不足案例，以及 5050 已占用的自建 listener 案例；未修改 Windows 權限，未終止既有服務。

六項負向隔離探測均得到預期拒絕：PyMySQL 公開入口、Connection.connect、外部 SQLite、`.env` 開啟、外部檔案寫入、外部網路 connect。這些六筆是刻意自測的 guard 紀錄，不是非預期違規；本輪成功 smoke 沒有 guard 拒絕。初始化／seed／verify 後 DB 雜湊不變，沒有在同一資料庫重跑遷移。

歷史 **Python 490 PASS／5 SKIP、JavaScript 303 PASS** 沒有在這輪重跑；本輪數字不能寫成最新完整產品回歸數字。產品程式、Schema 與 WebRTC 核心未修改，README 僅增加工具入口。已有即時投票保持原樣，應用層 smoke 也執行正常投票。

## 可用環境及實際邊界

- **PASS：** 新六角色庫已建立，三個既有 SQLite Migration 僅用在此全新庫，計畫／預演／各自備份／apply／ready 與完整性證據保留；六帳號、六個 owner 頻道加一個保留 legacy 頻道。
- **PASS：** A 的名稱／科技、B 的名稱／音樂與四觀眾觀看分配正確。完整 `seed` 重複執行不改 DB；`roles.json` 保存實際 owner／watch slug。
- **BLOCKED：** 新 localhost 網站啟動，因 5050 已被既有服務占用，得到 WinError 10048。工具沒有啟動新服務；status 為 running=false，stop 為 stopped=false（本輪無服務）。原服務未操作。
- **BLOCKED：** 本輪 Chrome 頁面與互動驗收，未將既有服務當成本輪六角色網站；各案例寫入新 `results.json` 的 BLOCKED 歷史。
- **NOT_TESTED：** Camera／Mic、真實影像聲音、雙主播媒體、手機／Safari、跨網路／TURN、60分鐘穩定性及媒體壓測。
- **NOT_MEASURED：** 實際影音延遲、CPU／RSS與媒體容量。新測量目錄保持零樣本，不存在小於1秒結論。

應用層三輪共成功送出聊天12、投票12、禮物12、切房6；核對12筆禮物帳、全站餘額、各房榜單、A停播不改B、最後 binding／member／task 釋放。這是 in-process Flask／Socket.IO test client，沒有網路媒體、真實 PeerConnection 或實體裝置。45秒上限是 worker 防護，不是已完成45秒穩定度測量。

舊驗收庫唯讀重查仍只有 JointHostA/B、JointA1/A2；B1/B2缺少、兩主播維持預設資料、PR20-A／technology在A2。這是既有測試資料問題，舊庫未修寫。新工具由新庫建立正確基線，沒有以此認定產品所有權 Bug。

## 證據索引

以下是本輪獨立開發目錄旁 `audit/` 的檔名索引；原始私有證據不隨 Git 提交，應另外保存。不存在的日誌不能僅依本文件推定可取得。

| 證據 | 檔名 |
| --- | --- |
| GitHub 唯讀狀態 | `github-readonly-20261124.json` |
| 課程下載原文 | `course-source-20261124.txt`，SHA256 `7da13dd2eb97713c9960ce11cb4e16f5bbc9fa2bd771e984d4562d1c59878070` |
| 六角色定向測試與前後SHA | `harness-final-20261124T132731Z-87239a1bd9ad483d9b349af30d16ddcc.log` 及同名 `.json` |
| 識別代理／重導向測試 | `network-guard-7e2e154035914c0a9d94851ac2a6981a.log` |
| 延遲帳本實際CLI修正測試 | `measurement-tests-cli-fix-b771979731ed4276889ed5a2b1faad67.err.log` |
| cue JS 模擬 | `demo-cue-js-3542f7a96b85461ab7fc3496a77de2a3.out.log` |
| 應用層 smoke 工具測試 | `load-targeted-bf8729f8c0cb4f3eabab35d11c8820ad.log` |
| 新六角色環境／拒啟紀錄 | `ready-workspace-receipt.json` |
| 零樣本測量目錄建立憑據 | `measurement-prepared-d0b1079e11894773bcab9429f06f69e3.json` |

新六角色 TEMP 內另保留 `roles.json`、`results.json`、`events.jsonl`、`audit/prepare-summary.json`、`audit/migrations/`、`backups/` 與 `audit/expected-guard-probes.json`。`credentials.json` 與 runtime 識別 nonce 是私有資料，不能加入 Git 或報告。

最初探索輪的 Windows UTF-8、CLI `--attest`、模擬 Socket Cookie 主機名稱與背景 notifier 等待問題，都已在**新增工具**修正並針對性重驗；失敗日誌／測試庫保留，沒有覆蓋。未確認需要改產品程式的 Bug，不將這些工具錯誤交給 Claude 當 WebRTC 錯誤。

## 恢復實際驗收的條件

先確認既有5050服務擁有者及用途，另取得處理它的授權或由擁有者釋放；不能自動殺 PID。本輪工具的 `start` 可在埠號空出後啟動已建環境，詳見 [操作流程](DEMO-LOCAL.md)，不必重跑 Migration。實體單主播／單觀眾、跨 Wi-Fi 的可達 HTTPS 入口仍需另授權；不要自行部署或公開 localhost。

可交付組員審查工具及文件。是否合併、發布、整合 Claude 核心變更，以及真實 Demo 是否可用，需依後續實際驗收決定。

## 最新續作：5051實際服務驗收

已唯讀辨識PID6588為先前Joint-Acceptance測試服務，父程序5520，啟動參數指向舊聯合驗收TEMP。沒有停止它。新六角色環境另以 `init --port 5051` 建立；5051服務已實際啟動，僅監聽127.0.0.1、debug／reloader關閉。原工作區三個未提交檔案保持原雜湊，沒有改產品Schema或影音核心。

埠號在新環境標記內保存，guard、環境PORT、角色登入URL、識別及啟停皆採該值。舊標記無port仍預設5050。Session Cookie使用每個環境唯一名稱，解決同host不同port的Cookie名稱衝突，沒有放寬CSRF／授權。服務識別會先拒絕host／port與標記不符的state，且不用代理、不接受redirect。

| 本次定向測試 | 實際結果 |
| --- | --- |
| 新port工具 | 7項斷言全部OK；含完整自有服務啟停、占用時保留listener、Cookie區分、legacy與guard |
| 同源識別更新 | 3 PASS／0 FAIL |
| 新實服務checker安全單元 | 8 PASS／0 FAIL，後續idle preflight另2 PASS／0 FAIL |
| 真HTTP＋Socket.IO polling驗收 | 13 PASS／0 FAIL／0 BLOCKED；不等於瀏覽器或影音 |

沒有重跑舊完整Python／JavaScript回歸、已通過的JS cue或任何既有資料庫Migration。port測試首次外層PowerShell把unittest成功stderr包為NativeCommandError，外層exit=1；原始日誌明確為Ran7／OK，沒有刪除這筆紀錄。已改該新增測試runner輸出stdout，不降低斷言、不把包裝器錯誤當產品Bug。

實服務十三項通過後的靜態審查補上idle preflight：第一個登入POST前匿名讀LIVE目錄，若已有直播就BLOCKED、不登入／追蹤／建立Socket，也不呼叫一般logout清理；原start階段二次檢查保留。此小改只執行兩個新的mock防護案例，不重跑十三項；最新source SHA與兩項紀錄在持久目錄旁 `audit/idle-preflight-*.json`。十三項報告保留其實際執行版本SHA，不冒充是小改後再次完整跑過。

真HTTP使用六獨立CookieJar、正常login／CSRF，驗證固定頻道、兩主播名稱／分類／所有權、跨主播後台403、缺CSRF400、偽造owner403、目錄搜尋分類名稱排序及追蹤／取消。六角色不足以驗證有內容的多頁導覽，該部分仍NOT_TESTED。

真Engine.IO4／Socket.IO polling使用既有codec與stdlib，不安裝requests或WebSocket套件。涵蓋雙主播四觀眾的應用層狀態、兩房各自聊天、兩題四票及跨房拒絕、四筆禮物／40虛擬點對帳與榜單、A→B→A人數、A停重播不影響B、新場次與舊stop拒絕、清理與登出。Camera／Mic僅為模擬旗標，沒有SDP媒體、PeerConnection或影音Track；WebSocket升級也未測。

首份 `live-http-4ac1520f7a0f46088c4b2c1bf8c9f920.json` 保留。新增ACK計時與來源SHA後的必要重驗保留在 `live-http-513f714ebb284e3b97cab760fc3ba710.json`；兩次共8筆禮物80點，四位觀眾各980點，兩主播各1000點。正常測試交易沒有重置／刪除；六角色資料仍可給真人使用，角色基線驗證不會重設點數。

最新報告中的chat ACK（2樣本）及poll vote ACK（4樣本）是**同一client perf_counter的emit→ACK往返時間**，不含DOM顯示證明，不能稱為影音端到端延遲。video／audio／WebRTC建立時間保持null。雙電腦四類指標與未實測欄位另存新環境 `audit/two-computer-timing-plan.json`，RTLab1／RTLab2仍待可達HTTPS入口授權。

目前分類：

- **PASS：** 新六角色環境、loopback5051實際啟動、真HTTP與polling13項、SQLite quick_check／外鍵、測試自有直播／Socket／登入清理。
- **BLOCKED：** Chrome自動控制，`browsers=[]`、`The browser access host is unavailable`；未重試故障導航或繞過安全限制。人工頁面案例與程式證據分開記錄。
- **NOT_TESTED：** 真人Chrome操作、Camera／Mic／實際影像聲音、BFCache／Track清理、Safari、跨網路／TURN、長時穩定度及實際影音延遲。已向操作者提出第一步主播放入預覽的驗收，取得回報前不填PASS。
- 歷史 13 項實服務案例為 0 FAIL，計數範圍是這 13 項。

本輪服務在測試結束後保留運行供使用者真人驗收，所有自動測試假直播均已停止、polling已斷開、六帳號已登出、追蹤已還原。使用者停止時只使用這個新環境的 `stop`，不要終止舊5050。

原16個成果檔全部保留；本次再新增 `tests/test_acceptance_ports.py`、`tools/demo_http_acceptance.py`、`tests/test_demo_http_acceptance.py`，合計19個待提交檔案。Commit／Push與新Draft PR均需再確認；不修改現有Draft#19，建議新PR在PR20未合併時以 `test/multiroom-integration` 為base，待其合併後再評估改base main。
