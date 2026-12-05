# StreamTogether：Claude Code 接手

更新日期：2026/11/24（Asia/Taipei）。本次只保存Demo工具及證據，沒有部署、合併、改正式MySQL或修改WebRTC核心。

## Issue #33 的本機補強交接

本次分支為 `codex/issue33-acceptance-hardening`，從 #37 的 `db5ffe9` 建立。#37 的 base 仍為 #19 的 `test/multiroom-integration`，核對的 #19 HEAD 為 `dd7f640`。

- 使用 [案例與工具對照](PR20-ACCEPTANCE.md#10-issue-33-條件與工具對照) 與 [驗收操作](DEMO-LOCAL.md)。以 `PR20-Pxx` 及 `PR20-Lxx` 區隔歷史同名 ID。L07 以同帳號計一人，並核對聊天與影音各自清理。
- 新增驗收紀錄使用 `PASS`／`FAIL`／`BLOCKED`／`NOT_RUN`／`UNKNOWN`。`TIMEOUT` 另記執行狀態，`NOT_IMPLEMENTED` 只描述工具覆蓋。 新人工 PASS 需附去識別化檔案及 SHA256。下文歷史 M01～M13 保留原回報，若按新證據規則重新判定，缺少可核對的逐項證據時記為 `UNKNOWN`。
- 另見 [#90 同步紀錄](DEMO-RESULTS.md#20261201-issue-90-同步紀錄)。模擬觀眾、Chrome 模擬離線及單房間 60 分鐘長跑各依自身情境判讀。六角色同時真人影音仍待驗收。

下文保存 2026/11/24 的發布交接。

## GitHub與接手版本

- 分支：[test/final-demo-readiness](https://github.com/xiang12001/StreamTogether/tree/test/final-demo-readiness)。
- 新Draft PR：[#37 — Final Demo Readiness: Six-Role Testing and Manual Acceptance](https://github.com/xiang12001/StreamTogether/pull/37)。Draft只供審查，不代表完整驗收通過。
- 本輪19檔工具／真人證據提交SHA：[`e1e35b826c60f45ee1c6ebdd84a52cccba4a06e3`](https://github.com/xiang12001/StreamTogether/commit/e1e35b826c60f45ee1c6ebdd84a52cccba4a06e3)。
- 本交接文件以後續文件提交加入；**分支最新HEAD SHA以PR頁面及 `git rev-parse HEAD` 為準**，不要把上述工具提交誤認為包含此文件的提交。發布回報與新PR說明另記錄最終HEAD。
- Base是 `test/multiroom-integration` 的 `dd7f640064c51795219cd63f8e51cb6bbe2cc60b`；現有[Draft #19](https://github.com/xiang12001/StreamTogether/pull/19)對應內部PR20，仍保留、未合併，沒有覆蓋或修改它。
- 發布前遠端main為 `a7c16da9514be677e8f1ef6e8a70b5d0ac295359`。建議先審查依賴PR，再決定新PR是否改base到main；不能直接合併或force push。

接手先fetch及唯讀比較GitHub最新狀態。用新的clone／worktree及新功能分支，不使用舊WIP `4463108`、不覆蓋任何組員未提交修改。原工作區三個未提交檔案 `app.py`、`database.py`、`deploy/package_release.py` 已確認保留原雜湊。

## 實際提交清單

工具提交 `e1e35b8` 的19個檔案如下，另有本交接文件（共20個不同檔案）：

| 類別 | 檔案 |
| --- | --- |
| 文件 | README.md、DEMO-RESULTS.md、DEMO-EVIDENCE.md、DEMO-LOCAL.md |
| 工具 | tools/__init__.py、tools/acceptance_fixture.py、tools/acceptance_safety.py、tools/joint_acceptance.py、tools/demo-cue.html、tools/demo_http_acceptance.py、tools/demo_load.py、tools/demo_measurements.py |
| 測試 | tests/test_acceptance_harness.py、tests/test_acceptance_network_guard.py、tests/test_acceptance_ports.py、tests/test_demo_cue.mjs、tests/test_demo_http_acceptance.py、tests/test_demo_load.py、tests/test_demo_measurements.py |

不包含.env、密碼／Token／Session key、SQLite、TEST-LOGIN.txt、runtime狀態或私有日誌。沒有修改Schema、WebRTC核心或PR20原有測試。不要把本機TEMP、venv或私人設定加入Git。

## 歷史真人驗收回報

來源：**使用者親自操作並回報的本機Chrome／Edge驗收，不是Codex自動操作**。完整M01～M13見[DEMO-RESULTS.md](DEMO-RESULTS.md)。沒有取得逐項原始錄影或延遲樣本，不補造。

當時回報為 PASS 的項目如下。

1. JointHostA真實開播，動態影像與麥克風正常。
2. JointA1、JointA2同時觀看A，影音正常。
3. A1按F5後正常恢復影音。
4. A停播後觀眾狀態更新，重新開播後無須F5即恢復影音。
5. A頻道三人聊天室即時收發、沒有重複。
6. A頻道投票即時同步、重複投票限制正常。
7. A頻道禮物、扣點及排行榜正常。
8. JointHostB單獨開播，影音正常。
9. JointB1觀看B，動態影像及聲音正常。
10. B聊天室正常，A未出現B訊息。
11. B投票同步、重複投票限制正常，A未出現B投票。
12. B1送禮成功、沒有重複通知、扣點正確，F5後一致。
13. B排行榜正確更新，A收禮統計保持不變。

**A／B隔離是先後操作的驗證，不能宣稱真實雙主播同時隔離通過。**

BLOCKED：同一台電腦同時開播A/B時，B無法取得媒體裝置；B單獨開播成功。疑似裝置競爭，根因未確認；先保存瀏覽器錯誤與重現條件，不直接判定產品Bug或硬體限制。可另用兩個可獨立擷取的裝置驗證，不繞過權限或安全設定。

NOT_RUN：真實雙主播四觀眾同時直播、Azure跨網路影音與TURN、iPhone Safari、長時間穩定性、端到端影音延遲。未列出的圖片、完整分頁、BFCache等情境也不能因上述PASS推定通過。

## 六角色與localhost5051

發布前唯讀確認本機服務仍在 `http://127.0.0.1:5051/`、PID16120；僅loopback、debug／reloader關閉。這是當時狀態，不代表之後或另一台電腦仍運行。沒有停止舊5050服務，也未在本次發布期間操作直播狀態。

目前私有環境位置及登入方式保存在發布者本機的 `LOCAL-HANDOFF-5051.txt`；它與TEST-LOGIN.txt不在Git。TEMP、測試資料與日誌不隨clone同步，不能把其他電腦的絕對路徑當作啟動方式。

需要新環境時，先指定這台電腦已核對、已有依賴的Python，不擅自安裝／升級：

```powershell
$demoPython = Read-Host '既有venv的python.exe完整路徑'
$demoText = & $demoPython -I -B tools/joint_acceptance.py init --port 5051
if ($LASTEXITCODE -ne 0) { throw $demoText }
$demoWorkspace = ($demoText | ConvertFrom-Json).workspace
$demoTool = Join-Path $demoWorkspace 'source\tools\joint_acceptance.py'
& $demoPython -I -B $demoTool verify --workspace $demoWorkspace
& $demoPython -I -B $demoTool roles --workspace $demoWorkspace
& $demoPython -I -B $demoTool start --workspace $demoWorkspace
# 驗收結束只停本輪：
& $demoPython -I -B $demoTool stop --workspace $demoWorkspace
```

`init`只建唯一新TEMP SQLite，先隔離dotenv／正式設定／MySQL，依channels_v1→rooms_v1→pages_v1做check／plan／dry-run／各自備份／apply／驗證。既有ready環境不再執行Migration。5051被占用就拒啟，不殺其他PID；要選別的埠必須新init，不能改舊標記。

| 帳號 | 本次任務 | 頻道 |
| --- | --- | --- |
| JointHostA | 主播A | 自己的「A 頻道 🧑‍💻」，科技／technology，PR20-A |
| JointHostB | 主播B | 自己的「B 音樂頻道 🎵」，音樂／music，PR20-B |
| JointA1、JointA2 | A觀眾 | roles.json內A的watch_slug |
| JointB1、JointB2 | B觀眾 | roles.json內B的watch_slug |

每個帳號都有自己的owner頻道，觀眾是測試分工，不是特殊資料庫權限。slug由網站在各新環境生成；密碼隨機產生，僅本機roles命令顯示，不寫入報告或Git。六角色用獨立瀏覽器設定檔／Cookie環境。完整seed重跑只驗基線，不重設點數或抹除真人設定；有衝突時拒絕而不是覆寫。

HTTP checker會改測試聊天／投票／禮物資料，先匿名確認無LIVE，不可與真人驗收同時啟動。它是真HTTP與Socket.IO polling、媒體旗標模擬，不代表真實PeerConnection。操作詳[DEMO-LOCAL.md](DEMO-LOCAL.md)。

## 已有測試及待補證據

- 歷史產品完整回歸Python490 PASS／5 SKIP、JavaScript303 PASS；本次發布沒有重跑。
- 初批Demo工具Python32 PASS／3 SKIP、JS9 PASS；port7項OK、同源3 PASS、checker安全8 PASS＋idle2 PASS；真HTTP／polling13 PASS。原始日誌在本機私有audit，不在Git。
- port測試原PowerShell包裝器曾把成功stderr視為錯誤；日誌Ran7／OK，已改runner輸出stdout，未抹去這筆歷史。
- 真人影音結果以上述使用者回報為準，不拿mock／polling代替。
- 影像、聲音、WebRTC建立時間與訊息／投票應用ACK分開記錄。既有canvas標記量測不含鏡頭感光與音訊；ACK不是影音延遲。端到端影音樣本目前空白，沒有小於1秒結論。
- RTLab1／RTLab2兩電腦必須有另授權可達的HTTPS入口；loopback不能用於跨網路驗收。本次不部署Azure、不配TURN、不操作正式MySQL。

## Claude Code可獨立規劃的字幕範圍

目前未找到字幕／ASR功能；送禮speechSynthesis是語音播放，不是字幕。建議另建 `feature/subtitles` 分支及獨立測試庫，先做不增加雲端費用的可切換字幕顯示模組：

1. 先定義人工輸入字幕或字幕檔的最小展示範圍；沒有ASR就明確標手動字幕，不宣稱自動辨識。
2. 新增獨立JS／模板模組，使用textContent、長度限制、可讀字體與開關。若跨Socket同步，沿用房間綁定，後端驗主播所有權、限流及本場生命週期；不直接改webrtc.py、broadcast.js、watch.js或webrtc-common.js，整合點先協調。
3. 補跨房、冒充主播、XSS、舊場次、停重播、斷線／頁面清理測試，保留即時投票、聊天、禮物與點數回歸。
4. 瀏覽器SpeechRecognition或雲端ASR另做相容性、音訊資料流與費用評估，未確認前不傳麥克風資料到第三方、不安裝模型或服務。
5. 先完成一主一觀的12/14與12/21穩定演練；字幕是評分項目，不取代真影音、跨網路或端到端延遲量測。

後續Commit／Push／Merge、依賴安裝、正式服務、Azure及MySQL操作，依使用者新的授權執行。本次保存授權不代表未來可直接Push main或部署。
