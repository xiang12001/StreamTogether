# StreamTogether PR20 組員交接

更新日期：2026/11/23（Asia/Taipei）。程式與自動化測試基準為 `64f934b899140d3c840b44cba533c6b8a67766ec`。

目前已完成 PR19 整合與 PR20 自動化驗證；PR20 程式碼已 Push 到 GitHub。雙主播、四觀眾的 Chrome 人工驗收尚未開始，PR19／PR20 也尚未進行正式部署。本次收尾只新增本文件，不開發功能、不重跑測試、不建立帳號、不啟動服務。

## Issue #33 六角色工具補強

本機分支 `codex/issue33-acceptance-hardening` 以 PR #37 的 `db5ffe9ba332eab5c5cccc080fd5f408033b22c3` 建立。PR #37 仍以 PR #19 的 `test/multiroom-integration` 為 base，核對的 #19 HEAD 為 `dd7f640064c51795219cd63f8e51cb6bbe2cc60b`。 [PR #19](https://github.com/xiang12001/StreamTogether/pull/19) · [PR #37](https://github.com/xiang12001/StreamTogether/pull/37)

- 新增驗收紀錄使用 `PASS`／`FAIL`／`BLOCKED`／`NOT_RUN`／`UNKNOWN`。`TIMEOUT` 另記執行狀態，`NOT_IMPLEMENTED` 只描述工具覆蓋。 對照 [案例與工具對照](PR20-ACCEPTANCE.md#10-issue-33-條件與工具對照) 分開判讀工具、模擬結果和人工證據。
- L07 採同帳號計一位觀眾。第一個分頁 +1、第二個不變、關其中一頁不變、全關 −1。其餘分頁的聊天與 WebRTC 應持續。#37 的基礎版本仍按分頁計數，正式驗收要先確認受測版含最新規則。 [Issue #33 的 L07 更新](https://github.com/xiang12001/StreamTogether/issues/33#issuecomment-7191437244)
- B4、B14、B15、C1 與單房間 60 分鐘結果保留於 [#90 同步紀錄](DEMO-RESULTS.md#20261201-issue-90-同步紀錄)。雙房六角色的真實影音與長跑仍為 `NOT_RUN`。
- 後續依 [本機操作](DEMO-LOCAL.md) 準備獨立暫存資料庫、六個隔離瀏覽器身分、兩個可同時擷取的影音來源及充分的測試點數。

下文保存原 PR20 交接階段的版本與測試紀錄。

## 1. 專案概述

StreamTogether 是電子工程綜整課程三人共同開發的網頁直播平台。既有程式包含帳號註冊與登入、主播開播與螢幕分享、觀眾影音、即時聊天室、主播刪留言、即時投票、表情與彈幕、Demo 點數與虛擬禮物、排行榜，以及多頻道目錄、設定與追蹤。虛擬禮物使用站內點數，不接真實金流。各項人工驗收範圍仍須分開記錄，不能因程式存在就宣稱全部完成。

| 技術 | 用途與環境 |
| --- | --- |
| Python／Flask | 後端路由、頁面、帳號與 API；以 `create_app()` 建立應用程式 |
| Flask-SocketIO | 聊天及互動事件；傳送 WebRTC 配對訊號，並在不同頻道之間隔離事件 |
| WebRTC | 瀏覽器之間傳送直播影音；目前沿用 P2P 架構，Socket.IO 負責 offer／answer／ICE 訊號 |
| SQLite | Windows 本機開發與隔離驗收資料庫；PR19／PR20 多房間須先明確完成三階段遷移 |
| MySQL／PyMySQL | 既有正式部署的資料層；本輪未連線或驗收真實 MySQL |
| HTML／CSS／Vanilla JavaScript | 網頁結構、排版與播放器／互動控制，沒有使用 React |
| Azure VM | 既有 Ubuntu 雲端部署環境；不代表目前在線，本輪未連線確認或操作 |
| Gunicorn／Caddy／systemd | Ubuntu 正式服務：Caddy 提供 HTTPS 與反向代理，Gunicorn 執行應用程式，systemd 管理服務 |

本機驗收與正式部署是不同環境。既有正式架構為 Caddy → Gunicorn（1 worker／100 threads）→ Flask-SocketIO → 同機 loopback MySQL；這是部署架構設定，不是 PR20 已完成容量驗收的證據。

**目前 `MULTIROOM_ENABLED=1` 只支援明確遷移的 SQLite。** `app.py` 會在建立 Store 前拒絕多房間搭配 MySQL。不能將本輪 SQLite 通過視為正式 MySQL 多頻道已支援或可直接部署。TURN／coturn、Safari、跨網路及長時間穩定度仍待規劃與驗收。

## 2. GitHub 與分支狀態

以下為本次收尾開始時的實查結果：

| 項目 | 狀態 |
| --- | --- |
| Repository | https://github.com/xiang12001/StreamTogether |
| 遠端 `main` | `a7c16da9514be677e8f1ef6e8a70b5d0ac295359` |
| PR19 初始 WIP | `4463108`，不是最終整合成果 |
| PR19 整合基礎 Commit | `a7c16da9514be677e8f1ef6e8a70b5d0ac295359` |
| PR20 遠端分支 | `origin/test/multiroom-integration` |
| 已 Push 的 PR20 程式 Commit | `64f934b899140d3c840b44cba533c6b8a67766ec` |
| 本機 Worktree | `C:\Users\user\Desktop\電子工程總整課程\StreamTogether-pr20-integration` |
| 本機分支 | `codex/pr20-integration`，追蹤 `origin/test/multiroom-integration` |
| 原 PR19 Worktree | `StreamTogether-pr19-integration`；HEAD 為 `a7c16da`，乾淨 |
| 原本機 `main` Worktree | `StreamTogether`；HEAD 為 `c32c5d6`，乾淨，本次未更新 |

`64f934b` 直接接在 `a7c16da` 之後。本機原始 `main` 比遠端舊，不能把本機 `c32c5d6` 當成遠端最新版。PR17 → PR18 → PR19 → PR20 是原本的依賴順序；目前接手基準是已整合 PR19 的 `a7c16da` 與其後的 PR20 `64f934b`。

**PR20 程式碼已經 Commit 並 Push，不是尚未上傳。** 本文件的文件 Commit 接在 `64f934b` 之後，只補交接紀錄。下一位組員應從 GitHub `test/multiroom-integration` 的最新文件 Commit 開始，並確認其包含 `64f934b`；最新 SHA 以 `git ls-remote`、`git log` 及交付回報為準。

本次只同步原有 PR20 分支，不更新或合併 `main`，不建立新 Pull Request。文件中的「PR20」是專案階段名稱，不代表 GitHub Pull Request 已建立或合併。

## 3. PR19 開發成果

| 成果 | 實作與用途 |
| --- | --- |
| 多頻道目錄 | `channel_pages.py`、`channel_catalog.py`、`templates/directory.html`、`static/js/directory.js`；首頁、搜尋、分類、排序、追蹤列表及分頁 |
| 固定頻道網址 | `/channels/<slug>`；以穩定 slug 分享頻道，改顯示名稱不改固定網址 |
| 頻道設定 | `/settings/channel`、`static/js/channel-settings.js`；編輯名稱、簡介、預設標題、描述、分類與標籤 |
| 頭像與封面 | 驗證 JPEG 格式、大小與尺寸，移除中繼資料，支援上傳與移除；不接受 SVG 或遠端圖片 URL |
| 頻道追蹤 | 登入後以 CSRF 表單追蹤／取消追蹤；資料層驗證身分與交易，不接受客戶端指定 owner id |
| 主播控制台 | `/studio` 導向自己的後台；沿用聊天、投票、禮物、鏡頭／麥克風與直播控制 |
| `pages_v1` readiness | `app.py` 在建立 Store 前檢查；ready 才啟用 `CHANNEL_PAGES_ENABLED`。未完成 pages 遷移保留 PR18 頁面，部分或損壞結構拒絕啟動，不在啟動時自動遷移 |
| `CatalogStoreMixin` | `database.py` 的 `DatabaseStore` 接入 `channel_catalog.py`，讓實際 Store 可使用目錄、Profile、追蹤與設定方法 |
| 發布封裝 | `deploy/package_release.py` 納入必要 Python 模組、HTML、CSS 與 JavaScript；排除機密、資料庫與測試資料 |
| Unicode 名稱驗證 | `channel_identity.py` 拒絕控制碼、空白或純不可見名稱，保留合法中文、組字與 Emoji |
| 導覽權限 | `templates/_account_nav.html` 限頻道擁有者顯示目前頻道後台入口；後端仍獨立檢查權限 |
| 聊天室生命週期 | `static/js/chat.js` 清理自身 `/chat` namespace、listener 與舊 ACK；不誤關 WebRTC Socket、PeerConnection 或媒體軌 |
| 背景輪詢與圖片備援 | `directory.js` 在背景／離頁停止輪詢並取消請求，返回恢復；`platform.js` 在圖片失敗時顯示備援，避免無限重試 |

PR19 歷史測試紀錄為 **Python 483 PASS／5 SKIP、JavaScript 297 PASS**，來源為先前交接及 `PR20-ACCEPTANCE.md`。這是過去紀錄，並非本次重跑 PR19 的結果。PR19 Chrome 人工驗收延後與 PR20 聯合進行，不能標成已完成。

## 4. PR20 開發成果

`64f934b` 相對 `a7c16da` 僅修改以下五個檔案，合計 1,039 行新增、3 行刪除：

| 檔案 | 成果 |
| --- | --- |
| `README.md` | 更新 PR20 本機整合進度及人工驗收入口 |
| `PR20-ACCEPTANCE.md` | PR19＋PR20 聯合驗收計畫、逐步操作、證據格式與通過門檻 |
| `tests/test_multiroom_integration.py` | 新增 7 項 Python 整合測試，使用全新 TEMP SQLite 與 Flask／Socket.IO test client |
| `tests/test_chat_client.mjs` | 新增 2 項聊天室多房間、舊事件與生命週期測試，保留原有斷言 |
| `tests/test_media_pages.mjs` | 新增 4 項影音切房、重連、停止與 BFCache 模擬測試，保留原有斷言 |

涵蓋雙主播、四觀眾；WebRTC offer／answer／ICE 定向；跨頻道訊號偽造與舊世代拒絕；聊天、投票、pin、縮圖隔離；主播權限；禮物交易、收禮者及當場排行榜歸屬；切房、重整、重連、停播／重播、登出與資源清理。

**點數是全站帳號餘額，不是每頻道獨立錢包。** 同一帳號跨房送禮仍使用同一餘額，每日額度不能跨房重領。隔離的是交易、收禮頻道／場次與榜單。PR20 新增案例驗證成功扣款、跨房對帳及不同使用者的並行交易歸屬；失敗回滾、餘額不足與同帳號並行不超支，另由完整回歸中的既有 `tests/test_gifts.py` 涵蓋。

自動 fixture 使用 `IntegratedHostA/B` 與 `IntegratedA1/A2/B1/B2` 等虛構身分；這不代表後續 `Joint*` 人工驗收帳號已建立。JavaScript 的 DOM、Socket、PeerConnection、媒體與 BFCache 行為均為模擬。PR20 本身主要增加測試與驗收文件，沒有修改正式產品功能、Schema 或 Migration 程式。

## 5. 最新自動化測試結果

以下為 2026/11/23、以 `64f934b` 在獨立 PR20 Worktree 實際完成的測試紀錄；本次文件收尾只讀取已保存日誌，沒有重跑測試。

| 測試 | PASS | FAIL／ERROR | SKIP | TIMEOUT |
| --- | ---: | ---: | ---: | ---: |
| Python 專項 | 7 | 0 | 0 | 0 |
| JavaScript 專項 | 119 | 0 | 0 | 0 |
| Python 完整回歸 | 490 | 0 | 5 | 0 |
| JavaScript 完整回歸 | 303 | 0 | 0 | 0 |

Python 完整回歸共執行 495 項。成功完成各輪的 **ResourceWarning 均為 0**。環境為 **Windows、Python 3.14.7、Node.js 24.22.1**；使用既有 Python 虛擬環境與 Node，沒有安裝／升級套件。

實際測試命令由 TEMP 隔離執行器包覆執行，不是直接在含私有設定的終端執行：

```text
python -m unittest tests.test_multiroom_integration -v
node --test tests/test_chat_client.mjs tests/test_media_pages.mjs
python -m unittest discover -s tests -v
node --test tests/*.mjs
```

Windows 的最後一項由執行器明確展開 17 個 `.mjs` 檔案。這些命令是執行紀錄，不代表可以省略隔離與逾時防護。

五項 Python SKIP 使用原有條件，未新增跳過或降低測試標準：

| 測試 | 原因 |
| --- | --- |
| `test_database.OptionalMySQLIntegrationTests.test_dedicated_mysql_account_message_and_revocation` | 沒有獨立 MySQL 測試服務 |
| `test_gifts.OptionalMySQLGiftIntegrationTests.test_dedicated_mysql_gift_transaction_and_leaderboard` | 沒有獨立 MySQL 測試服務 |
| `test_points_superchat.OptionalMySQLPointsSuperchatIntegrationTests.test_dedicated_mysql_daily_claim_unique_and_gift_message` | 沒有獨立 MySQL 測試服務 |
| `test_deploy.OptionalNativeValidationTests.test_bash_syntax_and_plan` | 隔離 Windows 執行環境未提供 Bash，原生驗證待進行 |
| `test_deploy.OptionalNativeValidationTests.test_caddy_native_adapt_does_not_start_server` | 隔離 Windows 執行環境未提供 Caddy，原生驗證待進行 |

逾時防護使用 **Windows Job Object**：先以 suspended 建立程序、加入本輪專用 Job，再 resume；逾時只終止該 Job 的程序樹，不使用 `taskkill /IM python.exe`。Python 單項上限 90 秒、完整回歸 600 秒；JavaScript 整輪 180 秒。class setup／teardown 等階段仍由整輪逾時涵蓋。專用自我測試約 3 秒觸發預期逾時，確認 5 個本輪程序全部結束；這不是產品測試 TIMEOUT。各成功測試輪也確認沒有殘留子程序。

保留的工具失敗紀錄：`node-pr20-01` 因 Node 路徑轉義失敗；`python-full-01`、`python-full-02` 因進度檔替換的 Windows 鎖定問題中止。只修 TEMP 工具（Node 路徑及追加式 JSONL 進度），再確認專項通過後重新完整回歸。最終結果取自下列成功輪，不將失敗輪算為通過。

| 成功輪目錄 | 證據 |
| --- | --- |
| `runs/python-pr20-03/` | 7 項 Python 專項；`stdout.log`、`stderr.log`、`summary.json`、`process-result.json` |
| `runs/node-pr20-02/` | 119 項 JavaScript 專項；stdout／stderr、程序結果及 Node guard 紀錄 |
| `runs/python-full-03/` | Python 490 PASS／5 SKIP；stdout／stderr、測試摘要與程序結果 |
| `runs/node-full-01/` | JavaScript 303 PASS；stdout／stderr、程序結果及 Node guard 紀錄 |

## 6. 測試安全性

本輪自動化測試已確認：

- 匯入 `app.py` 前先攔截 dotenv 函式，匯入後再核對別名，沒有讀取 Repository／原工作區的正式 `.env`。測試自行建立的 TEMP 假設定及已追蹤 `.env.example` 依測試需求處理，不能與正式 `.env` 混為一談。
- 以白名單建立子程序環境，不沿用應用程式密碼、Token、API Key 或正式設定；`STREAMTOGETHER_TEST_MYSQL=0`。
- 在初始化前攔截 PyMySQL 公開入口及實際 `Connection.connect`，實際 MySQL 連線為 0；阻擋外部網路，沒有連線 Azure。
- SQLite 檔案連線只允許本輪 TEMP `db` 子目錄；另允許 Migration 的記憶體預演。未使用正式 SQLite 或原始 `instance/streamtogether.sqlite3`。
- 所有測試資料、Migration 備份、啟動器、輸出與日誌均放在本輪 TEMP；沒有修改 Schema／Migration 程式。fixture 的暫存資料依既有測試流程清理，不刪除舊 TEMP 紀錄。
- 沒有安裝或升級套件，沒有修改產品與測試程式，也沒有啟動直播服務。
- 自動測試前後比對 PR20／PR19／原 main 共 406 個已追蹤檔案，雜湊一致；本次交接唯一新增檔案為 `PR20-HANDOFF.md`。

原始紀錄根目錄：

```text
C:\Users\user\AppData\Local\Temp\StreamTogether-PR20-Tests-944a26cc712b4e4c9ffc18ae2a676464
```

總表為 `verification-summary.json`，含每輪日誌路徑、五項 SKIP、執行環境、TEMP 資料庫位置及保留的工具錯誤紀錄；檔案前後核對為 `before-tests.json`／`after-tests.json`。Python 完整回歸的資料庫根目錄為 `runs/python-full-03/db/`，實際連線位置記錄在該輪 `summary.json`。

**TEMP 可能被 Windows 或清理工具刪除，且不會隨 GitHub 同步。** 本文件保存測試結論與證據索引，不包含原始日誌、啟動器或資料庫。需要長期保存時，應另將核准的測試日誌安全備份；不要把整個 TEMP、SQLite、私有設定或金鑰直接加入 Repository，也不要刪除現有紀錄。若 TEMP 已消失，不應宣稱仍能取得原始證據。

## 7. 尚未完成的工作

以下全部為 **NOT_RUN／尚未完成**，不得以自動化通過替它們填 PASS：

| 項目 | 下一位組員需完成 |
| --- | --- |
| A. 全新人工驗收環境 | 在唯一的新 TEMP 建立 SQLite、必要的 check／plan、dry-run、全新備份與 channels_v1 → rooms_v1 → pages_v1；不沿用或覆蓋原資料庫 |
| B. 兩位主播 | 建立虛構 `JointHostA`、`JointHostB`，確認有效登入及主播權限 |
| C. 四位觀眾 | 建立虛構 `JointA1`、`JointA2`、`JointB1`、`JointB2`；各兩位觀看 A／B |
| D. Profile 與所有權 | 正確設定兩位主播各自的 Profile、固定 slug 與 channel owner；觀眾不可取得控制權 |
| E. 科技分類與歸屬 | 確認分類 key `technology`（顯示「科技」）、A／B 歸屬及目錄篩選結果；其他分類按驗收案例另測 |
| F. Chrome 聯合驗收 | 依 `PR20-ACCEPTANCE.md` P01～P13 與 L01～L11 操作，保存裝置、時間、版本及證據 |
| G. 真實雙主播影音 | 四位觀眾實際看到／聽到正確主播，不以假 SDP 或 mock track 取代 |
| H. 各房互動與交易 | 驗證聊天、投票、禮物、全站餘額、每日額度及各房排行榜，不串台、不重扣、不超支 |
| I. 切換與清理 | 驗證切房、重整、返回、真正 Socket 重連、停播／重播、登出撤銷與資源釋放；實際 BFCache 命中另記證據 |
| J. 實體裝置 | 驗證攝影機、麥克風、靜音、關鏡頭、權限拒絕／恢復與螢幕分享；一相機＋螢幕分享不等於雙實體相機通過 |
| K. 延伸驗收 | Safari／iPhone／iPad、跨網路、TURN 及至少 60 分鐘穩定度；真實 MySQL 多房間與正式部署另行規劃 |

六個身分需使用各自獨立的 Chrome 設定檔或其他已核准隔離方式。同一設定檔的多個分頁共用 Cookie，同一無痕群組也共用登入，不能當成六個獨立帳號。只使用虛構個資與測試密碼，不在交接或截圖暴露 Cookie／Token。

原交接當時尚未準備或啟動人工服務。後續 5051 歷史紀錄另見 [DEMO-RESULTS.md](DEMO-RESULTS.md)。未來必須先審查隔離啟動器，再限 `127.0.0.1:5050`、debug／reloader 關閉、前景執行。自動測試 runner 封鎖實際網路，不可直接拿來當人工伺服器啟動器。手機的 `127.0.0.1` 指手機本身，沒有另行核准的跨裝置入口時，手機／跨網路維持 NOT_RUN，不自行開放 LAN、部署 Azure 或改防火牆。

## 8. 已知風險

1. `tests/test_multiroom_integration.py` 的並行 worker 仍可能在等待逾時後持鎖，導致後續同步 cleanup 卡住。worker 的 `join(timeout)` 不能保證整個測試程序退出。本次只加入 TEMP 程序層級逾時保障，**沒有根本修正原測試的鎖與清理流程**。後續執行仍須保留程序樹防護；逾時另記 `execution_status=TIMEOUT`，附當時步驟與證據。產品缺陷需另行重現及判定。
2. DOM、Socket、PeerConnection 與 BFCache mock 只能證明模擬條件下的邏輯；不能證明真實瀏覽器影音、相機釋放、BFCache 命中、跨網路或長時間資源趨勢。
3. 多房間目前僅支援明確遷移的 SQLite；正式 MySQL 的舊單房間結果不等於新多房間相容，不能直接照既有部署指南上線 PR19／PR20。
4. `CHANNEL-PAGES.md`／`PR20-ACCEPTANCE.md` 留有早期分支、clone 與未提交檔案的歷史敘述。接手版本與工作區以本文件及當時實際 Git 查詢為準，驗收步驟仍依 `PR20-ACCEPTANCE.md`；不要因舊文描述就改動原 PR19／main。
5. TEMP 路徑與執行器內的本機絕對路徑不具可攜性。另一台電腦需要重新核對 Python／Node、原始碼路徑、隔離規則與全新資料庫，不能直接複製命令執行。

## 9. 下一位組員建議工作順序

1. 閱讀 `README.md`，連同 `AGENTS.md`、`CLAUDE.md`、`CONTRIBUTING.md` 確認架構與授權範圍。
2. 閱讀 `PR20-ACCEPTANCE.md` 的流程、證據與通過門檻。
3. 閱讀本份 `PR20-HANDOFF.md`，區分已通過自動化與尚未人工驗收。
4. 查詢 GitHub `test/multiroom-integration` 最新 SHA，從含 `64f934b` 的最新版建立自己的獨立工作區／分支；若有新 Commit 先審查，不覆蓋組員工作。
5. 經授權建立全新 TEMP 人工測試資料庫與安全啟動器，先確認不讀正式 `.env`、不連 MySQL、不碰原始資料庫。
6. 建立並核對兩位 `JointHost*` 與四位 `Joint*` 觀眾、頻道所有權、Profile、分類及 Cookie 隔離。
7. 進行 Chrome 人工驗收，依案例記錄 PASS／FAIL／BLOCKED／NOT_RUN／UNKNOWN 與真實證據；即時投票必測。
8. 僅針對實際重現的問題修正，不重新製作已完成的多頻道功能。
9. 修正後在隔離資料庫及程序樹逾時保障下執行相關測試與必要回歸；套件、雲端與正式資料庫操作另外取得授權。
10. 依實際問題及分工決定後續 PR；不把本次文件 Push 當成合併 main 或部署授權。

可先執行以下唯讀查詢核對版本，不會啟動平台：

```powershell
git status -sb
git branch --show-current
git rev-parse HEAD
git log -3 --oneline
git ls-remote origin refs/heads/test/multiroom-integration refs/heads/main
```

## 10. 最後的交接聲明

- **已完成的程式整合**：PR19 多頻道頁面、資料層、readiness、封裝及後續權限／生命週期修正；PR20 測試與驗收計畫。程式基準 `64f934b` 已在 GitHub。
- **已通過的自動化測試**：Python 專項 7、JavaScript 專項 119；完整回歸 Python 490 PASS／5 SKIP、JavaScript 303 PASS；成功輪皆 0 FAIL／ERROR／TIMEOUT，ResourceWarning 0。
- **尚未完成的人工驗收**：新的六角色環境、Chrome 雙主播四觀眾、實體影音、各房互動、重連／清理、Safari／TURN 與長時間穩定度；目前均不得標 PASS。
- **尚未進行的正式部署**：本次沒有操作 Azure、正式 MySQL 或正式 SQLite，沒有合併 main，沒有部署 PR19／PR20。歷史基本部署不代表這一版已上線。

這份交接代表本階段整合、自動化證據與待辦已整理完成，不代表整個直播平台已完成。文件同步後停止工作，下一階段依新的明確任務再開始。
