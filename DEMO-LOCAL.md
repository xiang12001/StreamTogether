# 期末 Demo：隔離環境與操作

本工具供 Windows 本機驗收，與 `PR20-ACCEPTANCE.md`、[技術證據](DEMO-EVIDENCE.md)一起使用。只用已安裝的 Python 及現有依賴，不安裝套件、不部署、不開放 LAN。實際雙 Wi-Fi 的入口與 HTTPS／TURN 必須另獲授權；`127.0.0.1` 只能代表這台電腦。

## 建立全新的六角色環境

後續獲准進行真人驗收時，先進入已核對的獨立工作區及六角色工具版本。Issue #33 補強版分支為 `codex/issue33-acceptance-hardening`，以 #37 為起點。本次補強期間僅跑本機單元及隔離測試。下方 `$demoPython` 請指向這台電腦**既有且已核對**的 Python 虛擬環境；沒有依賴時停止，不自動安裝。

```powershell
$demoPython = (Resolve-Path -LiteralPath '.\.venv\Scripts\python.exe').Path
# 若獨立clone沒有.venv，可填另一個已核對的既有venv完整路徑；不複製正式.env。
$demoInitText = & $demoPython -I -B tools/joint_acceptance.py init --port 5051
if ($LASTEXITCODE -ne 0) { throw $demoInitText }
$demoInit = $demoInitText | ConvertFrom-Json
$demoWorkspace = $demoInit.workspace
$demoTool = Join-Path $demoWorkspace 'source\tools\joint_acceptance.py'
& $demoPython -I -B $demoTool verify --workspace $demoWorkspace
& $demoPython -I -B $demoTool roles --workspace $demoWorkspace
```

`init` 只接受新建的隨機 TEMP 目錄，不接受指定既有目的地。`--port` 可選1024～65535，省略時為5050；本輪使用5051保留舊5050服務。埠號寫入新環境標記，後續命令不得覆寫；換埠須新建環境，不能改舊標記。輸出 JSON 給出本機實際位置與URL；不能把別台電腦的 TEMP 絕對路徑當成啟動命令。驗收期間保留上述變數。終端關閉後，可從本輪初始化 JSON 找回路徑，重新指定 `$demoWorkspace` 和 `$demoTool`，不必再執行 Migration。

安全流程：

1. 複製 Python／SQL／templates／static／tools 成唯讀驗證的來源快照；不複製 `.env`、SQLite、`.git`、venv。每個來源檔保存 SHA256。
2. 在匯入 app 前清除繼承的應用環境變數、替換 dotenv 為不尋找／不讀檔的函式；強制新 SQLite，阻擋 MySQL、外部 SQLite、`.env` 讀取及外部網路。僅允許本輪 TEMP 寫入及所選 `127.0.0.1:<port>` 網路，不會為換埠放寬至所有localhost連線。
3. 新資料庫依序執行 `channels_v1` → `rooms_v1` → `pages_v1` 的 check／plan、記憶體 dry-run、獨立備份、apply、ready 核對。任一步失敗即停，保留部分成果；不在該目錄重跑，改用新 `init`。
4. 六帳號以網站原有註冊／登入、CSRF、頻道設定與登出流程建立；不偽造 Session，不改產品授權。最後唯讀驗所有權、名稱、分類、完整性及外鍵。
5. `seed` 在完整基線重跑時只讀資料，不新增帳號／Session、不改 DB 雜湊、不重跑 Migration。缺少角色可在全體預檢後補齊；若密碼、所有權或設定衝突則拒絕，不覆寫。

這是防止誤用的測試邊界，不宣稱能執行惡意程式碼的系統安全沙箱。工具／來源被修改或目錄連結不符時拒絕使用。所有 TEMP、備份及日誌保留，不自動清理舊資料。

## 六角色對應與登入

`roles.json` 的 `owned_slug` 是帳號**自己的**頻道，`watch_slug` 是本次安排觀看的頻道。四位觀眾仍可擁有自己的預設頻道；viewer 是測試任務，不是可繞過授權的特殊資料庫角色。頻道 slug 每次 init 由網站產生，不能沿用舊庫的值。

| 帳號 | 測試任務 | 展示／觀看頻道 | 分類 |
| --- | --- | --- | --- |
| JointHostA | 主播 A | 自己的「A 頻道 🧑‍💻」，標題 PR20-A | technology／科技 |
| JointHostB | 主播 B | 自己的「B 音樂頻道 🎵」，標題 PR20-B | music／音樂 |
| JointA1 | A 觀眾 1 | JointHostA 的 `watch_slug` | 科技 |
| JointA2 | A 觀眾 2 | JointHostA 的 `watch_slug` | 科技 |
| JointB1 | B 觀眾 1 | JointHostB 的 `watch_slug` | 音樂 |
| JointB2 | B 觀眾 2 | JointHostB 的 `watch_slug` | 音樂 |

密碼在每個新環境隨機產生，六角色共用該環境的測試密碼；只在明確執行 `roles` 時顯示。登入 `roles` 輸出的URL（本輪 `http://127.0.0.1:5051/login`）。憑證僅存該 TEMP 的 `credentials.json`，包含私有 Session key；不要截圖、加入 Git 或貼進報告。`roles.json` 不含密碼。每個環境使用唯一 Session Cookie 名稱，避免相同host不同port互相覆寫登入；Cookie本身不以port隔離，這不代表兩埠具有瀏覽器Cookie保密邊界。頁面、localhost 日誌與程式測試都不會自動把人工案例標 PASS。

開始人工驗收前可跑 `seed`／`verify`；人工改名稱或圖片後，基線驗證可能拒絕，這是保護測試資料的設計。不要拿 `seed` 當還原工具。要重置則新建另一環境，保留原證據。

## 只啟停本輪 localhost

```powershell
& $demoPython -I -B $demoTool start --workspace $demoWorkspace
& $demoPython -I -B $demoTool status --workspace $demoWorkspace
# 本輪驗收結束，僅請本輪服務自行停止。
& $demoPython -I -B $demoTool stop --workspace $demoWorkspace
```

`start` 先檢查標記內指定埠。占用就拒絕，不終止既有 PID、不自動改埠、不重設防火牆。服務固定 `127.0.0.1`、debug／reloader 關閉。`stop` 先檢查標記與server state的host／port吻合，再對同源實例驗 run ID／PID／隨機識別，最後以本輪私有停止檔讓該服務自行退出；沒有 `taskkill` 或依名稱掃殺程序。停止失敗時保留錯誤並人工調查，不改殺其他服務。

`runtime/server.json` 含本輪識別 nonce，屬私有狀態，不能提交。`audit/server-start-*`／`server-end-*` 只保存無 nonce 的紀錄。若已有別輪服務，先向擁有者確認處理方式；不能把它當成本輪六角色網站。

## 真實 HTTP／Socket.IO 自動驗收

```powershell
& $demoPython -I -B tools/demo_http_acceptance.py --workspace $demoWorkspace
```

此命令先驗來源快照與本輪服務識別，再透過真HTTP表單與六個獨立CookieJar登入，使用既有Socket.IO／Engine.IO codec及stdlib實作有界polling。沒有requests／Playwright／WebSocket client依賴時也不安裝新套件。只允許標記內的 127.0.0.1 埠，停用代理及自動 redirect。使用新的獨立 TEMP SQLite，開跑前核對六個角色、空閒狀態、禮物目錄價格、帳本及必要餘額。

測試包含CSRF／所有權拒絕、目錄／追蹤、兩主播與四觀眾的應用層直播狀態、聊天室／投票／禮物隔離、切房及停重播。測試中的Camera／Mic旗標不代表有Track。沒有真實PeerConnection、WebSocket升級、瀏覽器呈現、BFCache或聲音，不能將這份PASS填入人工影音案例。

每次會留下測試聊天、投票及禮物交易，四位觀眾最低各需一份當前玫瑰價格。前置檢查失敗以 `BLOCKED` 保留證據，並在測試登入及寫入前停止。HTTP 測試使用一次性環境，重跑先用 `init` 建立另一份獨立暫存庫。請分開安排 HTTP 測試與真人驗收。後續保留 `audit/live-http-*.json` 與每項證據，不重置既有交易、帳號或歷史結果。

## Chrome 操作與預期結果

每個身分使用獨立 Chrome 設定檔；同一設定檔多分頁、同一無痕群組均共享 Cookie。這些設定檔由操作者建立，不要求安裝擴充功能或調整安全設定。首次六角色初始化後**沒有開播**；首頁直播列表應空白，切換「所有頻道」才看到帳號頻道。頁面顯示六個擁有者頻道；Schema 另保留 ownerless legacy 頻道，不把它當第七個測試角色。

| 順序／案例 | 操作 | 應看到的結果 |
| --- | --- | --- |
| 六角色前置（歷史工具 ID `P02`） | 六設定檔分別登入六帳號，刷新 | 導覽列各自維持身分；四觀眾不會變成主播帳號 |
| PR20-P09、PR20-P10 | A／B 開「我的頻道」和設定；觀眾開 A 的觀看網址，再試帶 A slug 的主播後台 | A／B 只有自己的設定／後台；觀眾不得控制 A。錯誤 CSRF POST 應拒絕，不能因此更改他人資料 |
| PR20-P05 | 所有頻道搜尋 PR20-A／科技、音樂，改名稱／觀眾排序 | 名稱、分類及固定 slug 對應正確；尚未開播時觀眾排序無法驗證非零順序 |
| PR20-P07、PR20-P11、PR20-P12 | 觀眾追蹤／取消 A；A 上傳合規圖片、移除、試不合規檔 | 設定刷新保留、他人資料不變；不安全格式拒絕。圖片解碼／404 備援需另取實際瀏覽器證據 |
| R01、V01 | A、B 各自開後台，允許 Camera／Mic，開始直播；使用耳機防回授 | 兩邊 LIVE、兩個不同標題；權限拒絕有提示，不假裝開播成功 |
| R02、R03 | A1/A2 開 A `watch_slug`、B1/B2 開 B | 各看／聽到正確主播；記錄媒體狀態、實際登入觀眾帳號數，不能只憑 LIVE 判影音成功 |
| R04、R05 | A1 發 A-only；B1 發 B-only；兩主播各開不同投票、兩邊分別投票 | 訊息及票數只在本房；同帳號同題不可重投；即時投票不能省略 |
| R06、R07 | 每觀眾先送一朵玫瑰，核對點數及榜單 | 各帳號扣一次目錄價格；榜單只列本房贈送者。餘額全站共用，切房不會重新送 1000 點 |
| R08、R09 | A pin A-only，A/B 用不同縮圖 | B 不出現 A 的置頂／縮圖；A 下播後該場縮圖與 pin 清除 |
| PR20-L01～PR20-L06、PR20-L08～PR20-L11 | A1 A→B→A、重整、前後景、返回、模擬離線／恢復或登出；A 停重播或離頁 | B 持續。核對舊 ACK、異房資料、Track／Peer／timer，BFCache 以實際命中為準。 |
| PR20-L07 | 同一帳號開第一頁，再開第二頁，關其中一頁，最後全關 | 人數依序 +1、不變、不變、−1。其他分頁的聊天及 WebRTC Socket 均維持。 [Issue #33 的 L07 更新](https://github.com/xiang12001/StreamTogether/issues/33#issuecomment-7191437244) |
| V03～V05 | 畫質、延遲、全螢幕／劇場 | 畫質只影響該觀眾；延遲依下節口徑；不把控制台模擬值當真影音 |
| D02、D03 | 真裝置、不同 Wi-Fi | 行動裝置跨機與跨網路需另核准可達 HTTPS 入口。 |
| S60 | 雙房長時連線 | 準備兩套可同時擷取的影音來源，兩主播和四觀眾至少跑 60 分鐘，每 5 分鐘留證。 |

六角色只有六頻道，不足以真正驗超過每頁上限的分頁；PR20-P06 必須在另一新環境經正常註冊建立足夠頻道再驗，不能用目前資料聲稱通過。首次註冊介面可另在新環境以虛構帳號測試，避免混入六角色基線。

## 結果、日誌與證據

```powershell
# 下列為命令格式。填入實測變數及已去識別化的本輪證據，並依實際結果選定狀態。
& $demoPython -I -B $demoTool record --workspace $demoWorkspace --case R05 `
  --status $demoResult --operator $demoOperator --tested-at $demoTestedAt `
  --browser $demoBrowser --browser-version $demoBrowserVersion `
  --isolation $demoRoleIsolation --expected $demoExpected --actual $demoActual `
  --evidence $demoEvidencePath --redacted
```

例如 `$demoTestedAt` 填含時區的 ISO 8601 實測時間，`$demoEvidencePath` 填 `audit/evidence/` 下本輪既有日誌或截圖的相對路徑。`--evidence` 可重複。新人工 PASS 與 FAIL 都需要 Git 來源、完整欄位及已去識別化證據。舊環境缺少來源資訊或新增案例時，保留原紀錄，另建新 `init`。`results.json` 是人工自述紀錄，不是獨立驗證結論；每次變更前保存快照、另追加 `events.jsonl`。`setup_status=PASS` 只代表初始化成功。`audit/prepare-summary.json`、`audit/migrations/`、`backups/` 提供來源雜湊、計畫、預演、apply／備份雜湊。截圖請去除 Cookie、憑證、SDP／ICE 原文與個人資料，保存在本輪私有證據目錄，不自動提交 Git。

新增驗收紀錄使用 `PASS`／`FAIL`／`BLOCKED`／`NOT_RUN`／`UNKNOWN`。`TIMEOUT` 另記執行狀態，`NOT_IMPLEMENTED` 只描述工具覆蓋。逾時使用 `--execution-status TIMEOUT` 並填實際結果，不能填 PASS。可由 [案例與工具對照](PR20-ACCEPTANCE.md#10-issue-33-條件與工具對照) 核對適用的案例 ID。

## 延遲量測與離線聲光事件

本機開啟 `tools/demo-cue.html`，只產生可見明暗／可選短音，不讀 Camera／Mic、不連網。按鈕與倒數時間不是實際聲光起點；先小音量確認，避免回授。事件必須由主播鏡頭／麥克風收進去，才包含擷取延遲；螢幕分享本頁屬另一個來源情境，不冒稱鏡頭到顯示。

影像：用同一錄影裝置同框拍到來源事件與觀眾螢幕，以首個明確變化影格差除以 fps；記錄取樣不確定度（兩端影格判定及螢幕刷新）。聲音：同一錄音裝置錄到來源與觀眾喇叭兩個可辨認起點，用波形樣本差／取樣率；記錄來源／喇叭／錄音裝置距離與聲音傳播條件。無法分辨則不納入有效樣本。這兩種方法不需要兩台電腦時鐘同步。

助教碼錶：從實際來源明暗／聲響開始，到觀眾螢幕／喇叭出現時停止；每種情境至少量五次，記錄人工反應誤差，與同框／同錄結果並列。不要在兩台未校時電腦上直接相減時間戳；若採校時方法，必須填時鐘方法及誤差界線。

```powershell
$demoMeasureText = & $demoPython -I -B tools/demo_measurements.py init
$demoMeasure = ($demoMeasureText | ConvertFrom-Json).workspace
& $demoPython -I -B tools/demo_measurements.py summary --workspace $demoMeasure --save
& $demoPython -I -B tools/demo_measurements.py session --help
& $demoPython -I -B tools/demo_measurements.py sample --help
```

`session` 分別建立 video／audio 情境，填 RTLab1／RTLab2、兩端裝置與瀏覽器、畫質、實際時間（含 `+08:00`）、量測方法、connection type 與條件。未知 ICE 類型填 `unknown`，不能猜 relay。`sample` 必須填**實際量到的** delay、不確定度、事件編號、證據與 `--attest`；不提供可誤當實測的預設數字。`summary --save` 以新檔保存各情境平均／中位數／最大值；零樣本就是零樣本，不宣稱小於1秒。合成數字只在單元測試出現。

現有平台一鍵 canvas 標記測試繼續保留；它不含鏡頭感光及音訊，與完整來源→輸出測量分開記錄。HTTP RTT、signaling 時間、處理事件 ACK 都不等於影音端到端延遲。

兩台電腦演練時，另外分開記錄以下四種口徑，不混算平均：

| 指標 | 起點／終點與時鐘 | 保存方式 |
| --- | --- | --- |
| 影像端到端 | 同一錄影時間軸：來源真實變化→觀眾螢幕真實變化 | video session＋至少5個實測sample |
| 聲音端到端 | 同一錄音時間軸：來源聲響→觀眾喇叭輸出 | audio session＋至少5個實測sample，註明距離 |
| WebRTC建立時間 | 同一觀眾瀏覽器的連線日誌：開始建立→connection connected；另記首個解碼影格時間，不能用signaling ACK代替 | 本輪私有timing plan填原始兩時刻、同一時基、差值和證據；未取得維持null |
| 訊息／投票應用層 | 同一client的單調時鐘：emit前→ACK，或emit前→本client收到對應投票／聊天事件 | checker報告的標示指標，或人工記錄；不宣稱DOM顯示或影音延遲 |

RTLab1／RTLab2的測試條件需另存兩端OS／瀏覽器版本、網路、裝置、畫質、參與人數、前景狀態、ICE類型／unknown、原始時間與不確定度。現在loopback入口不能供第二台電腦使用；取得可達HTTPS入口授權後再填實測時間與結果。未量到的欄位維持空值。

## 跨網路安全診斷（待入口授權）

先驗兩台網站可達與 HTTPS、安全來源、權限及 autoplay 解除靜音；再看 ICE／Peer 狀態、選中 candidate-pair 的 host／srflx／relay 類型與收送位元組是否增加。記錄「建立失敗」「ICE失敗」「已連線但無track／無解碼」「有影像但音訊被瀏覽器阻擋」等觀察，不單憑畫面空白判斷原因。

僅保留經人工去識別的狀態摘要；`chrome://webrtc-internals` 原始 dump 可含 IP、SDP、裝置資訊及 TURN 憑證，不能直接貼報告／Git。此工具未配置或測試 TURN；本機刻意不繼承正式 STUN/TURN 設定。跨網路問題附可重現步驟與狀態交 Claude Code 協調，不直接改核心檔。

## 有上限的應用層測試與容量準備

```powershell
& $demoPython -I -B tools/demo_load.py run --cycles 2
& $demoPython -I -B tools/demo_measurements.py profile --workspace $demoMeasure
```

`demo_load run` 每次自建新隔離庫，用正常登入、Socket.IO test client 模擬兩主播／四觀眾，1～3輪，並行聊天／投票／禮物、切房、停重播及對帳，保留原有限流；worker 最多45秒，逾時只終止該自有 worker（它不產生子程序），保留失敗庫與日誌。來源初始化另有180秒上限。所有連線最後應釋放，背景 notifier 只等待有界時間。無實際服務或影音，ACK p95 只代表本機 handler 呼叫，不是網路／影音延遲；CPU／RSS 沒量就寫 NOT_RUN。

`profile` 只是計畫：預設兩房四觀眾60秒，有事件預算、actor分配及停止條件；不會發請求，也不是已完成60秒測試。硬上限四房／24觀眾／3600秒／4096事件。未實作的媒體吞吐、較高觀眾數與60分鐘長測仍為 NOT_RUN；不得拿保護上限當可用容量。正式壓測前另確認可用裝置、總頻寬／CPU／記憶體停止界線及安全入口。
