# StreamTogether：Azure Ubuntu 24.04 部署作業手冊

## 最新狀態（2026/12/8）

L12 執行 main 的 `1ab8871`，**多房間（MySQL）已開啟**（第 20 節）；TURN（coturn）已上線；**自動更新暫停到 Demo 結束**。時間都是台灣時間（UTC+8）。**已完成的 SQLite → MySQL 正式遷移不得重新執行。** 保留原始 SQLite、備份及既有正式資料，覆寫任何設定前先備份。

| 日期 | 內容 | 結果 |
| --- | --- | --- |
| 2026/11/10 | Step 05 基本部署（`4d9fd04`）：SQLite → MySQL 遷移、Caddy、systemd | B12 外部檢查 **34 通過、0 失敗**；使用者人工確認登入、舊訊息、雙向聊天、重整後保留及基本影音 |
| 2026/11/11 | 部署 `c572e18`（PR #9 每日領點與斗內留言的合併，含禮物） | 當時沒有寫進本文件，2026/12/4 逐檔比對 VM 上的程式才確認。禮物與領點的資料表結構在那時已建立（第 14、15 節） |
| 2026/12/4 04:23～04:43 | 更新到 `f262d3a`，資料表升級（第 12、16 節） | 停站約 19 分鐘；資料表、設定與煙霧測試都通過 |
| 2026/12/4 10:06～10:13 | TURN 上線（第 17 節 17.1～17.6），之後重開 VM 一次 | 全部通過；17.7 跨網路驗收**待人工驗收** |
| 2026/12/4 17:32 | 更新到 `ee0f42a`（#130：延遲量測模式保持解析度，只有前端程式） | 重啟中斷約 1 秒；`smoke.mjs --require-turn` 通過 |
| 2026/12/4 19:00 | 開啟壓力測試控制台：`CROWD_STRESS_ENABLED` 0 → 1（**演練用，Demo 後改回 0**） | 重啟中斷約 1 秒；`smoke.mjs --require-turn` 通過；開關已開 |
| 2026/12/4 14:46 | unattended-upgrades 在網站運作中把 MySQL 套件自動升到 `8.0.46-0ubuntu0.24.04.5`，MySQL 重啟一次 | 當時沒有發現；2026/12/7 查套件的安裝時間才確認 |
| 2026/12/7 22:19～22:31 | 多房間演練（第 20.2 節）：另開演練庫，正式網站照常運作 | 全部符合預期；`--apply` 1.35 秒 |
| 2026/12/7 22:52 | 暫停自動更新（`apt-daily`、`apt-daily-upgrade` 兩個 timer），**Demo 後恢復** | 已停用 |
| 2026/12/7 22:54～22:56 | 多房間切換（第 20.3 節）：更新到 `64b6bc8`、遷移、授權、設定 | 停站約 1 分 28 秒；`smoke.mjs --require-turn --channel` 16 項通過；沒有用到退路 |
| 2026/12/7 22:57 | 刪除演練庫、演練帳號與演練環境檔 | 完成；備份與紀錄保留 |
| 2026/12/7 | 多房間人工驗收（`docs/MULTIROOM-MYSQL.md` 7.3） | 使用者回報 2026/12/7 人工驗收全部通過，未提供細項與數字 |
| 2026/12/8 09:36 | 更新到 `1ab8871`（#136、#137：登入與註冊頁的品牌區拿掉「低延遲」，程式只有一個樣板） | 重啟中斷不到 1 秒；`smoke.mjs --require-turn --channel` 16 項通過；沒有用到退路 |

### 2026/11/10 Step 05 紀錄

B1～B9（含 SQLite → MySQL 遷移及資料核對）由使用者回報完成；B10～B11 的 Caddyfile 備份、設定原生驗證、MySQL／StreamTogether／Caddy active／enabled 及管理連接埠僅監聽 loopback，有終端機截圖確認。B12 的私有紀錄在本機被 Git 忽略的 `instance/deployment-checks/l12-b12-20261110-4497880897c2.json`。

### 2026/12/4 更新到 `f262d3a`

- **Release**：`package_release --production`，194 個檔，SHA-256 `b66bddbd11752e8dfa0ee0660e8c93b18325761a9dc350910baef9a7cddabb10`。上傳後在 VM 核對 SHA-256，檔案清單與允許清單、manifest 一致。
- **順序**：停站 → 三份私有備份 → 上傳核對、解到暫存目錄 → `migrate_interactions --check` → `--apply --confirm-tables` → 再 `--check` → 第 16.1 節第 7 步的三個唯讀檢查 → 依允許清單更新 `/opt/streamtogether` → `pip check` → 補設定、`check_config` → 啟動。
- **資料表**：只新建 `message_moderations`、`polls`、`poll_options`、`poll_votes`；既有 5 張表筆數不變（第 16 節）。
- **程式**：新增 142 個、更新 31 個（含新的 `_release_manifest.json`），全部和 manifest 的 SHA-256 相符，權限維持 root 擁有的 644／755。沒有刪除檔案，舊版留下的 `static/js/app.js` 保留不動。依賴沒有變，`pip check` 通過。
- **設定**：依 `deploy/.env.example` 只補線上缺少的 9 個鍵（`MULTIROOM_ENABLED=0`、`TURN_TTL_SECONDS=`、`TURN_RELAY_ONLY=0`、`COHOST_ENABLED=1`、`VIEWER_LIMIT=12`、`BROADCAST_RESUME_GRACE_SECONDS=20`、`CROWD_STRESS_ENABLED=0`、`CROWD_SIM_MAX=60`、`SOCKET_CAPACITY=100`），既有的值沒有改。實際行為只有觀眾上限從不限變成 12。
- **結果**：服務 active、日誌沒有錯誤；`smoke.mjs` 12 項通過；網站送出的靜態檔與 `f262d3a` 相同。
- **備份**（VM 上，只有 root 可讀）：
  - `/var/lib/streamtogether/mysql-backups/streamtogether-20261203T202352Z.sql`
  - `/var/lib/streamtogether/releases/source-20261203T202352Z.tar.gz`
  - `/var/lib/streamtogether/config-backups/streamtogether.env.20261203T202352Z`
  - 11/11 部署前的備份在 `/var/lib/streamtogether/backups/predeploy-20261111T091626Z-wF7cKM69/`。
  - 暫存目錄 `/opt/streamtogether-staging-release-f262d3a-20261203T202352Z/` 保留，確認不需要後再移除。

### 2026/12/4 TURN 上線

- **前置**：使用者在 Azure 入口網站確認公用 IP 是 Standard、靜態指派，並在 NSG 新增四條輸入規則（UDP 3478、TCP 3478、TCP 5349、UDP 49160–49259）。VM 在 Japan East。
- **coturn**：4.6.1（Ubuntu 套件 `4.6.1-1build4`）。安裝方式與範本的實際差異見 17.2、17.4；`max-bps` 改為 1000000。
- **網站**：`TURN_ENABLED=1`；`/api/ice` 為 `all 14400` 加 STUN 與 UDP、TCP、TLS 三個 TURN 網址；`smoke.mjs --require-turn` 通過。
- **部署電腦的額外檢查**：TCP 3478／5349 可連；UDP 3478 的 STUN Binding 有回應；TLS 5349 的憑證受信任；用網站產生的短效帳密在 UDP、TCP、TLS 都能完成 TURN Allocate（轉送埠在 49160–49259、位址是公用 IP），隨即釋放。
- **重開機**：重開前 streamtogether、caddy、mysql、coturn 都是 enabled；重開後四個都自動 active、重啟次數 0，coturn 沒有綁定錯誤，`/health` 為 200，`smoke.mjs --require-turn` 再次通過。
- **備份**：`/etc/turnserver.conf.bak-20261204020637`（套件原本的設定）、`/etc/streamtogether/streamtogether.env.bak-20261204020924`（17.6 寫入前的網站設定）。

### 2026/12/4 更新到 `ee0f42a`（#130）

- **範圍**：只有程式。沒有資料表、環境變數、Caddy、systemd 或 coturn 的變更，所以沒有備份資料庫與設定，也沒有執行任何 migrate。
- **Release**：`package_release --production`，194 個檔，SHA-256 `4b38f3b7352d8f512bcd0f6722f047154f718142e495b2e1da233649e5366def`。上傳後在 VM 核對 SHA-256，檔案清單與允許清單、manifest 一致。
- **和線上比對**：
  - 只有 4 個檔不同：`static/js/broadcast.js`、`static/js/latency-mode.js`、`static/js/measure-mode.js`、`deploy/coturn/turnserver.conf.example`。
  - `turnserver.conf.example` 只是範本，正式的 `/etc/turnserver.conf` 沒有改。
  - 其餘 190 個相同，沒有新增的檔。
- **更新**：先確認 `/api/live` 的 `live` 是 false，再更新上面 4 個檔與 `_release_manifest.json`。
  - 全部和新 manifest 的 SHA-256 相符，權限維持 root 擁有的 644／755。
  - 沒有刪除檔案，`pip check` 通過。
- **重啟**：17:32:47 重啟，17:32:48 `/health` 回 200，中斷約 1 秒。服務 active、重啟次數 0，日誌沒有錯誤或警告。
- **驗證**：
  - HTTPS `/health` 為 200，憑證驗證通過。
  - `smoke.mjs --require-turn` 12 項通過。
  - 網站送出的三個 JS 與 `ee0f42a` 相同。
- **備份**：`/var/lib/streamtogether/releases/source-20261204T093227Z.tar.gz`（只有 root 可讀）。
- **暫存目錄**：`/opt/streamtogether-staging-release-ee0f42a-20261204T093157Z/` 保留，確認不需要後再移除。

### 2026/12/4 開啟壓力測試控制台（演練用，Demo 後改回 0）

- **目的**：經授權，讓組員驗收時在 Azure 演練應援燈海的壓力測試（`STRESS-TEST.md` 第 5 節）。
- **開始前**：VM 在 18:19 由使用者重新啟動。四個服務自動恢復，`smoke.mjs --require-turn` 通過。
- **範圍**：
  - 只改 `/etc/streamtogether/streamtogether.env` 的 `CROWD_STRESS_ENABLED`（0 → 1）。
  - `CROWD_SIM_MAX`（60）與 `SOCKET_CAPACITY`（100，對應 Gunicorn 的 100 threads）維持原值；模擬觀眾最多 60 人，連線超過 70 條時拒絕新的模擬連線，保留 30 條。
  - Gunicorn、Caddy、coturn 與資料庫都沒有動。
- **備份**：`/var/lib/streamtogether/config-backups/streamtogether.env.20261204T110045Z`（只有 root 可讀）。
- **變更**：
  - 19:00:45 只改上面這一行。比對備份，只有這個鍵改變。
  - 設定檔維持 640 root:streamtogether。
  - `check_config` 為 `[PASS]`。
- **重啟**：確認 `/api/live` 是 false 後，19:00:53 重啟，19:00:54 `/health` 回 200，中斷約 1 秒。服務 active、重啟次數 0，日誌沒有錯誤或警告。
- **驗證**：
  - `smoke.mjs --require-turn` 12 項通過。
  - 沒登入時開 `/stress/crowd`，開啟前後都是 302 轉到登入頁。程式先檢查登入，所以一般人拿不到控制台。
  - 登入後的回應：開關關時 404；開著但不是開播中的主播時 403；開播中的主播時 200。
  - 用訪客身分經 Socket.IO 送空的模擬觀眾憑證，回覆從 `STRESS_DISABLED` 變成 `INVALID_INPUT`，代表執行中的網站已經打開開關。這個回覆在碰到直播狀態或資料庫之前就送出。
- **Demo 後改回 0**：
  1. 把這一行改回 `CROWD_STRESS_ENABLED=0`，跑 `check_config`。
  2. 確認 `/api/live` 是 false 再重啟。
  3. 訪客的同一個檢查應回到 `STRESS_DISABLED`。

  期間沒有改過其他設定時，也可以用上面的備份還原。

### 2026/12/7 多房間演練（第 20.2 節）

- **版本**：main `64b6bc8`，`package_release --production`，196 個檔，SHA-256 `93e1f7dc814626160dd29f93895e423bdb57e8e5d54a5260ac86cd849b965e1d`。上傳後在 VM 核對 SHA-256，檔案清單與允許清單、manifest 一致，解到暫存目錄。和線上的 `ee0f42a` 比，只有 2 個新檔、9 個改過的檔。
- **演練庫**：
  - 可改名還原的備份沒有 `USE`、`CREATE DATABASE`（0.10 秒），還原到 `streamtogether_rehearsal_mr_20261210`（0.70 秒）。
  - 9 張表的筆數與 AUTO_INCREMENT 都和正式庫相同。
  - 演練帳號只有演練庫的 §7 權限。
- **結果**（全部符合預期）：

  | 步驟 | 結果 |
  | --- | --- |
  | `--check` | `migration_needed`，16 步 |
  | `--dry-run --slug` | 預估和筆數相符：5 個頻道、34 筆禮物、1 個 legacy 頻道、0 筆投票 |
  | `--apply` | 1.35 秒；`needs_grant`，三個版本都是 `ready`；原有欄位與 AUTO_INCREMENT 不變 |
  | 授權兩張表的 DELETE | `ready` |
  | 網站啟動檢查 | 多房間、單房間都通過；授權前與 `--reconcile` 前，多房間都拒絕啟動 |
  | 舊版程式（第 2 層退路） | `ee0f42a` 以單房間寫入一個沒有頻道的帳號 → `needs_reconcile` → `--reconcile`（0.26 秒）→ `ready` → 多房間啟動通過 |

- **正式網站**：照常運作、沒有重啟。正式庫只做了唯讀匯出與唯讀 `--check`，plan 和演練庫 `--apply` 前相同。
- **觀察**：
  - 遷移工具的 `other_connections` 在網站運作中也可能是 0，因為網站每次操作才連線。停站要以 `systemctl is-active` 為準。
  - VM 開機後，自動更新的 timer 會在幾分鐘內補跑（這次在 22:26，沒有重啟服務）。12/4 那次則在網站運作中更新並重啟了 MySQL。所以切換前先暫停自動更新（見下方）。
- **紀錄**：`/var/lib/streamtogether/migration-reports/rehearsal-20261207/`（只有 root 可讀；內容只有狀態、筆數與摘要）。
- **收尾**：切換成功後，已刪除演練庫、演練帳號與演練環境檔。可改名還原的備份 `/var/lib/streamtogether/mysql-backups/streamtogether-portable-20261207T142049Z.sql` 保留。

### 2026/12/7 多房間切換（第 20.3 節）

- **開始前**：組員確認 VM 開機、沒有人在直播。main 仍是 `64b6bc8`，所以沿用演練時核對過的暫存目錄（再核對一次 SHA-256）。不停站的預檢：
  - 自動更新的補跑已結束；22:52 暫停自動更新。
  - `check_config`：在記憶體裡加上兩個新值，通過。
  - 啟動：正式設定加上多房間，連到已遷移的演練庫，啟動通過，各頁都回 200。
- **時間**：22:54:28 停站（`inactive`），22:55:56 `/health` 回 200，停站約 1 分 28 秒。中途有一次 SSH 連線逾時，重試後繼續；VM 與資料都沒有異常。
- **備份**（只有 root 可讀）：
  - `/var/lib/streamtogether/mysql-backups/streamtogether-20261207T145428Z.sql`（第 11 節的標準備份）
  - `/var/lib/streamtogether/mysql-backups/streamtogether-portable-20261207T145428Z.sql`（可改名還原，沒有 `USE`）
  - `/var/lib/streamtogether/releases/source-20261207T145428Z.tar.gz`（切換前的 `ee0f42a` 程式）
  - `/var/lib/streamtogether/config-backups/streamtogether.env.20261207T145428Z`
- **遷移**：
  - `--check` 與 `--dry-run` 的 plan 相同（`57791d3a2f9d…`），共 16 步，`--apply` 1.35 秒。
  - 建立 5 個帳號的頻道與 legacy 頻道（Demo 主播的頻道網址用 `--slug` 指定），補上 34 筆禮物的頻道。
  - 原有欄位與 AUTO_INCREMENT 不變，沒有刪除資料。
- **授權**：root 只對 `channel_active_polls`、`channel_follows` 授權 DELETE 給 app 帳號，之後 `--check` 為 `ready`。
- **程式**：依 manifest 更新 `/opt/streamtogether`：
  - 新增 2 個、更新 10 個（含 `_release_manifest.json`），其餘 185 個相同。
  - 全部和 manifest 的 SHA-256 相符，權限維持 root 擁有的 644／755。
  - 沒有刪除檔案，`pip check` 通過。
- **設定**：只設 `MULTIROOM_ENABLED=1` 與 `DEFAULT_CHANNEL_SLUG`（Demo 主播的頻道網址）。比對備份，只有這兩個鍵改變；設定檔維持 640 root:streamtogether；`check_config` 為 `[PASS]`。
- **驗證**：
  - 服務 active、重啟次數 0；日誌沒有錯誤、警告或「多房間（MySQL）尚未就緒」。
  - `smoke.mjs --require-turn --channel <Demo 主播的網址>` 16 項通過。
  - 無頭 Chrome（訪客，不登入）：
    - 首頁是頻道目錄：沒有直播時是空的，「全部」有 5 個頻道，含 Demo 主播的頻道。
    - 頻道頁正常。
    - `/check?channel=` 沒有不通過的項目：頻道的即時連線與 TURN（UDP）都正常；只有部署電腦到 VM 的延遲約 112 ms，列為「注意」。
    - 各頁都沒有 JavaScript 例外（含首頁每 15 秒的自動更新）。
  - 正式庫的 `--check` 為 `ready`。
- **人工驗收**（`docs/MULTIROOM-MYSQL.md` 7.3）：使用者回報 2026/12/7 人工驗收全部通過，未提供細項與數字。
- **退路**：沒有用到（做法見 20.4）。
- **紀錄**：`/var/lib/streamtogether/migration-reports/cutover-20261207/`（只有 root 可讀）。
- **暫存目錄**：`/opt/streamtogether-staging-release-64b6bc8-20261207T141602Z/` 保留，確認不需要後再移除。

### 2026/12/7 暫停自動更新（Demo 後恢復）

- **原因**：VM 從停止狀態開機後，`apt-daily-upgrade.timer` 會在幾分鐘內補跑。12/4 那次在網站運作中自動更新並重啟了 MySQL。為了避免 Demo 前後被更新或重啟，暫停到 Demo 結束。
- **做法**：
  - 先確認補跑已結束（22:26:37～22:26:39，成功），而且沒有 apt／dpkg 在執行。
  - 22:52 執行 `sudo systemctl disable --now apt-daily.timer apt-daily-upgrade.timer`。
  - 暫停前兩個都是 enabled、active，記在 `/var/lib/streamtogether/config-backups/apt-timers-before-pause.20261207T145213Z`（只有 root 可讀）。
  - `unattended-upgrades` 的設定沒有改。
- **影響**：暫停期間不會自動下載套件清單，也不會安裝安全更新。
- **Demo 後恢復**：
  1. 執行 `sudo systemctl enable --now apt-daily.timer apt-daily-upgrade.timer`。
  2. `systemctl list-timers apt-daily.timer apt-daily-upgrade.timer` 要看得到下一次執行的時間。
  3. 恢復後會依排程補跑（時間不固定），可能自動安裝更新並重啟 MySQL 或其他服務，所以要避開直播時段再恢復。

### 2026/12/8 更新到 `1ab8871`（#136、#137）

- **範圍**：#137 拿掉登入、註冊頁品牌區的「低延遲」，其餘是文件；#136 只有文件。正式封裝裡只有 `templates/_auth_brand.html` 改變。沒有資料表、遷移、環境變數、Caddy、systemd 或 coturn 的變更，所以沒有備份資料庫與設定，也沒有執行任何遷移。
- **開始前**：
  - 線上是 12/7 切換時的 `64b6bc8`（`_release_manifest.json` 的 SHA-256 相符）。
  - VM 的開機時間是 12/8 02:36（切換之後）。四個服務都自動恢復，兩個自動更新的 timer 仍是停用。
- **Release**：`package_release --production`，196 個檔，SHA-256 `d0c1fa8f7f066e469211ff8a0290ac3bc6225fef85ee638520c164a117234c78`。上傳後在 VM 核對 SHA-256，檔案清單與允許清單、manifest 一致，解到暫存目錄。
- **和線上比對**：只有 `templates/_auth_brand.html` 不同，另有新的 `_release_manifest.json`。其餘 195 個相同，沒有新增的檔。文件不在正式封裝裡。
- **更新**：先確認沒有任何頻道在直播（`/api/live` 與頻道目錄），再更新上面這個檔與 `_release_manifest.json`。
  - 全部和新 manifest 的 SHA-256 相符，權限維持 root 擁有的 644／755。
  - 沒有刪除檔案，`pip check` 通過。
- **重啟**：樣板有快取，要重啟才會生效。再確認一次沒有人在直播後，09:36:06 重啟，0.85 秒後 `/health` 回 200。服務 active、重啟次數 0；日誌沒有錯誤、警告或「多房間（MySQL）尚未就緒」。
- **驗證**：
  - HTTPS `/health` 為 200，憑證驗證通過。
  - `smoke.mjs --require-turn --channel <Demo 主播的網址>` 16 項通過。
  - 從 HTTPS 取回的登入、註冊頁，品牌區只有「即時互動」「表情與禮物」兩項，沒有「低延遲」。
  - 正式庫的 `migrate_multiroom --check` 仍是 `ready`。
- **備份**：`/var/lib/streamtogether/releases/source-20261208T013530Z.tar.gz`（部署前的 `64b6bc8` 程式，只有 root 可讀）。
- **退路**：沒有用到。
- **暫存目錄**：`/opt/streamtogether-staging-release-1ab8871-20261208T013411Z/` 保留，確認不需要後再移除。

### 待人工驗收

- **17.7 跨網路**：觀眾 `/watch` 與 `/watch?relay=1`，在手機 4G、RTLab1／RTLab2 與學校網路記錄連線類型、協定與延遲。
- **第 19 節**：延遲量測模式開關、觀眾頁標示與「連線路徑」。
- **壓力測試控制台（演練用）**：組員用自己的帳號確認登入但不是開播中的主播時是 403；主播開播並打開「應援棒人海」後，控制台能用；演練結果記在 `STRESS-TEST.md`。Demo 後改回 0。
- **延遲量測模式保持解析度（#130）**：
  - 跨網路開量測模式時，畫面是否維持 720p、幀率接近 30。
  - 主播「連線數據」連線品質表的觀眾解析度是否不再跳動。
- **HTTPS 上的功能**：原帳號登入與舊訊息、聊天、登出；主播刪留言與投票（`HOST-INTERACTIONS.md`）；禮物、領點與斗內留言。
- **影音**：真實鏡頭與麥克風、連麥、停播與重連、觀眾上限 12。
- **之前就待驗收的項目**：靜音、鏡頭開關、多觀眾、跨裝置、登出撤銷、有效 NSG 複核。
- **多房間（7.3 以外、還沒有回報的項目）**：7.3 的項目使用者回報 2026/12/7 人工驗收全部通過（見上）。7.3 沒有列的這幾項還沒有回報：
  - 追蹤、取消追蹤，以及頻道資訊與圖片設定。
  - `/check` 的鏡頭、麥克風檢查。
- **登入與註冊頁的品牌區（#137）**：HTTPS 取回的頁面已確認只有兩項；還要在桌機和手機上各看一次版面（手機只有 Logo 與標語）。
- **Demo 後**：壓力測試控制台改回 0（見上），恢復自動更新（見上）。

下文保留**原始新機部署指南與當時測試紀錄**，不是現階段待執行工作，不得整份重跑。已部署環境的重新啟動、更新或回滾須另確認範圍及前置條件。本文更新時（2026/12/8）VM 在執行中，之後是否停機以使用者回報為準。第 3 節與第 7 節寫的「不開 TURN」是做第 17 節之前的狀態。

各功能的升級步驟：禮物（第 14 節）、每日領點與斗內留言（第 15 節）、主播聊天室管理與即時投票（第 16 節）、TURN（第 17 節）、連麥開關（第 18 節）、延遲量測模式與連線路徑（第 19 節；Demo 當天的現場步驟在根目錄的 `DEMO-LATENCY.md`）、多房間的遷移、切換與退路（第 20 節）。第 16 節的順序固定為**先備份 → `migrate_interactions --check` 核對清單 → `--apply --confirm-tables` → 最後才啟動新版**，因為新版網站一啟動就會自己補齊所有資料表。

## 0. 原始準備階段的範圍與執行界線

原始 Step 05 準備階段只準備檔案、資料保護流程及本機檢查，當時**沒有實際部署**。第 3 節之後的 SSH、Ubuntu、MySQL、Caddy、systemd、DNS 與 NSG 操作，是 VM 資訊及部署範圍另經確認後才執行的作業手冊，不是準備階段已執行的紀錄。後續實際進度以本文頂端為準。不要整份貼入終端機執行。

保留原有 SQLite、帳號雜湊、聊天紀錄、首頁、健康檢查與 WebRTC。不要刪除、重建或以範例資料取代目前資料庫。帳號／聊天／影音已完成基本本機測試；靜音、關鏡頭、斷線重連及跨網路等情境仍須逐項人工記錄，不能因部署設定或模擬測試通過就標記通過。

## 1. 架構及正式執行方式

```text
Chrome ── HTTPS / WSS :443 ──> Caddy（systemd、公開憑證）
                                  │ HTTP / WebSocket，保留 Host
                                  ▼
                         127.0.0.1:5000
                         Gunicorn：1 個 gthread worker，100 threads
                         Flask + Flask-SocketIO + simple-websocket
                                  │ PyMySQL、utf8mb4
                                  ▼
                         MySQL 8，127.0.0.1:3306

主播 Chrome <── WebRTC 影音 ──> 各觀眾 Chrome
      signaling 經上述 Socket.IO；影音不經 Flask 或 Caddy 轉送
```

選用 Ubuntu Server 24.04 單一 VM，起始以 2 vCPU／4 GB 等級評估，例如說明書的 B2s；規格、區域、學生額度與費用須先確認。建議固定公用 IP 與可管理的 DNS 名稱。本階段不建立 VM、MySQL 雲端服務或其他付費資源。

保留既有 `async_mode="threading"`，搭配 Linux Gunicorn gthread 與已使用的 simple-websocket，符合 [Flask-SocketIO 部署方式](https://flask-socketio.readthedocs.io/en/latest/deployment.html)。固定 **1 worker**：直播配對及聊天室連線狀態在單一程序記憶體，不能直接增加 workers、開第二份 app 或使用自動重載。100 threads 是起始設定，不是同時在線人數或負載保證；擴充需要另行設計跨程序狀態、訊息佇列及負載測試。

| 路徑／身分 | 規劃 |
| --- | --- |
| `/opt/streamtogether` | 程式碼與 `.venv`；管理者維護，服務帳號不可改寫原始碼 |
| `streamtogether` | 無互動登入的 systemd app 帳號，不用 root 執行網站 |
| `/var/lib/streamtogether` | 私有狀態、SQLite 備份與遷移來源；不作公開靜態目錄 |
| `/etc/streamtogether/streamtogether.env` | app 正式環境檔，`root:streamtogether`、`0640` |
| `/etc/caddy/streamtogether.env` | 只有 `APP_DOMAIN`、`ACME_EMAIL`，`root:caddy`、`0640` |
| `journalctl -u streamtogether`／`-u caddy` | 作業日誌；不輸出完整環境或連線字串 |

Caddy 代理全部路徑，包括 `/socket.io/`；不把 Socket.IO namespace 改成 URL 子路徑。保留同源政策，不把 CORS 改成 `*`。[Caddy reverse_proxy 原生支援 WebSocket](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)，不需貼 nginx 的 Upgrade 範例。正式入口只有 Caddy；Gunicorn 與 MySQL 不對公網監聽。

## 2. Windows 可先執行的準備

在專案根目錄執行。這些命令不接觸 Azure，不改寫現有 SQLite；備份／ZIP 必須使用尚未存在的新目的檔。

```powershell
Set-Location -LiteralPath 'C:\Users\user\OneDrive\桌面\streamtogether'
.\.venv\Scripts\python.exe -m unittest discover -s tests -v
.\.venv\Scripts\python.exe -m pip check
.\.venv\Scripts\python.exe -m deploy.check_config --help
New-Item -ItemType Directory -Path instance/backups -Force | Out-Null
.\.venv\Scripts\python.exe -m deploy.package_release --output instance/backups/step05-release.zip
Get-FileHash -LiteralPath instance/backups/step05-release.zip -Algorithm SHA256
```

`check_config` 不連資料庫、不啟動 Flask。正式檢查應使用另行填妥的私有部署設定；範本有空白密鑰時應拒絕，這是預期保護。日常 Windows `.env` 保持 `DATABASE_BACKEND=sqlite`、`SESSION_COOKIE_SECURE=0`。

備份透過 SQLite backup API 取得一致快照，不只複製運作中的主檔；已提交資料可能仍在 WAL。正式切換前仍要停止舊寫入並重做最後一份備份，避免快照之後的新資料遺漏。[SQLite 備份原理](https://www.sqlite.org/backup.html)。

```powershell
$BackupStamp = Get-Date -Format 'yyyyMMdd-HHmmss-ffff'
$SqliteBackup = "instance/backups/cutover-$BackupStamp.sqlite3"
.\.venv\Scripts\python.exe -m deploy.backup_sqlite --source instance/streamtogether.sqlite3 --destination $SqliteBackup
Get-FileHash -LiteralPath $SqliteBackup -Algorithm SHA256
```

如果 `SQLITE_PATH` 不是預設值，`--source` 改成實際路徑。備份含帳號密碼雜湊及聊天內容，限組員私有保管，與 ZIP 分開傳送。不把本機 `.env`、`.venv`、原始 SQLite 或 PDF 打包。ZIP 使用原始碼允許清單，包含尚未 commit 的工作檔，不依賴 `git archive` 或不存在的 GitHub 版本。

提交前檢查：

```powershell
git check-ignore -v .env .env.local .venv/Scripts/python.exe instance/streamtogether.sqlite3 instance/streamtogether.sqlite3-wal instance/backups/example.sqlite3 example.env example.pem example.key
git status --short --untracked-files=all
git ls-files --cached --ignored --exclude-standard
```

最後一項應沒有輸出。若查出已追蹤私密檔，先處理追蹤與憑證狀態，不直接刪資料。本階段不 commit 或 push。

## 3. 待確認的 VM、DNS 與 NSG

遠端作業前確認：訂閱／額度、資源群組、Ubuntu 24.04、規格／區域、公用 IP／DNS、SSH 使用者、私鑰位置、可信管理來源 IP/CIDR、網域與 ACME email、現有 NSG／服務／資料庫狀態、可接受維護時段及是否允許安裝／啟動。現有 VM 先盤點，不套用新機流程覆蓋既有部署。

以下是**建議規則**，本階段不套用。來源埠通常為 `*`；表內為 VM **目的埠**。檢查 NIC 與 subnet 有效 NSG，以及衝突的既有 Allow。較小 priority 先比對，命中即停止，詳見 [Azure NSG 規則](https://learn.microsoft.com/en-us/azure/virtual-network/network-security-groups-overview)。

| 建議 priority | 方向／協定 | 來源 | 目的埠 | 動作／目的 |
| --- | --- | --- | --- | --- |
| 100 | Inbound TCP | 組員可信公網 IP `/32` 或核准管理 CIDR | 22 | Allow SSH；可另規劃 Bastion，不改成全網 `0.0.0.0/0` |
| 110 | Inbound TCP | Internet | 80 | Allow HTTP 轉 HTTPS、ACME challenge |
| 120 | Inbound TCP | Internet | 443 | Allow HTTPS 與 WSS |
| 200 | Inbound Any | Any | 22,3306,33060,5000,2019 | Deny；優先於預設 VNet allow，核准 SSH 先命中 100 |
| 預設 | 其餘 Inbound | Any | 其餘 | 維持預設拒絕，檢查廣泛 Allow 規則 |

Caddy 範本只使用 HTTP/1.1、HTTP/2，不需 UDP 443／HTTP/3。MySQL 3306、X Protocol 33060、Gunicorn 5000、Caddy 管理 API 2019 不需公開。MySQL 同時設定 `bind-address`、`mysqlx-bind-address` 為 `127.0.0.1`；NSG 與 loopback 分別檢查。

外連須容許 DNS、套件 HTTPS、ACME HTTPS 與預定 STUN，不直接套用不明的全部封鎖規則。變更 SSH 規則前保留可驗證的管理連線及救援方式，用另一個終端確認新連線。

**不開 TURN 3478／5349 或 relay UDP 範圍，不安裝 coturn。** 影音可能直接在兩個瀏覽器之間傳送；80／443 通了不代表所有 NAT 都能傳影音。後續明確規劃 TURN 後才設定、開埠與實測（第 17 節），不能預先開放整段高位埠。

DNS A 記錄指向已確認的固定 IPv4；只有真的配置且可達的 IPv6 才加 AAAA。Caddy 公開憑證需要正確 DNS、可達的 80／443 及可寫入的持久憑證目錄，參考 [Automatic HTTPS](https://caddyserver.com/docs/automatic-https)。

## 4. Windows PowerShell SSH 與上傳（確認後）

私鑰留在使用者 `.ssh` 或其他私有位置，不放專案、ZIP、Git 或聊天。換成已確認的值，保留主機金鑰驗證：

```powershell
$VmAddress = 'VM_PUBLIC_IP_OR_DNS'
$VmUser = 'AZURE_SSH_USERNAME'
$VmTarget = "$VmUser@$VmAddress"
$SshKey = Join-Path $env:USERPROFILE '.ssh/streamtogether_ed25519'
Get-Command ssh, scp
ssh -i $SshKey -o IdentitiesOnly=yes $VmTarget
```

首次 SHA256 主機指紋先與可信 Azure console／管理員確認值比對，可由可信主控台讀取 `sudo ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`，相符才接受。不要使用 `StrictHostKeyChecking=no`；指紋變更先查原因，不直接清除警告。

確認後建立私有上傳目錄，分開上傳原始碼與備份：

```powershell
ssh -i $SshKey -o IdentitiesOnly=yes $VmTarget 'umask 077; mkdir -p ~/streamtogether-upload'
scp -i $SshKey -o IdentitiesOnly=yes instance/backups/step05-release.zip "${VmTarget}:streamtogether-upload/step05-release.zip"
scp -i $SshKey -o IdentitiesOnly=yes $SqliteBackup "${VmTarget}:streamtogether-upload/cutover.sqlite3"
```

不傳專案 `.env`。遠端以 `sha256sum ~/streamtogether-upload/step05-release.zip ~/streamtogether-upload/cutover.sqlite3` 對照 Windows `Get-FileHash`。

## 5. Ubuntu 前置準備（確認後，新機流程）

以下在 SSH 的 Ubuntu shell 執行，不能直接貼進 PowerShell。先確認不是其他既有網站：

```bash
cat /etc/os-release
uname -m
python3 --version
sudo ss -ltnp
systemctl status mysql caddy streamtogether --no-pager
```

未安裝服務顯示 not found 是正常盤點結果。首次原始碼解壓到新目錄；`unzip -n` 不覆蓋已有檔案，若已有部署改走第 12 節。

```bash
sudo apt-get update
sudo apt-get install -y unzip
sudo install -d -m 0755 /opt/streamtogether
sudo unzip -n ~/streamtogether-upload/step05-release.zip -d /opt/streamtogether
cd /opt/streamtogether
bash deploy/setup.sh --plan
sudo bash deploy/setup.sh --apply
```

`setup.sh` 預設僅顯示計畫；`--apply` 檢查 Ubuntu 24.04／root 後才安裝 Python／建置依賴、建立帳號／私有目錄及虛擬環境、安裝固定 Python 套件。它不安裝 MySQL／Caddy、不執行 systemctl、不開埠、不建立雲端資源、不初始化資料庫。

## 6. MySQL 與 Caddy 安裝（確認後）

這一節安裝正式服務，**本階段尚未執行**。Caddy 的 Ubuntu 套件通常會自動啟動，因此先防止安裝期間提早啟動，再放正式設定。

先加 [Caddy 官方 stable 套件來源](https://caddyserver.com/docs/install#debian-ubuntu-raspbian)，不直接執行網路 shell：

```bash
sudo apt-get install -y debian-keyring debian-archive-keyring apt-transport-https curl gnupg
curl --fail --silent --show-error --location https://dl.cloudsmith.io/public/caddy/stable/gpg.key -o /tmp/streamtogether-caddy-gpg.key
curl --fail --silent --show-error --location https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt -o /tmp/streamtogether-caddy-stable.list
sudo gpg --dearmor --output /usr/share/keyrings/caddy-stable-archive-keyring.gpg /tmp/streamtogether-caddy-gpg.key
sudo install -m 0644 /tmp/streamtogether-caddy-stable.list /etc/apt/sources.list.d/caddy-stable.list
sudo chmod 0644 /usr/share/keyrings/caddy-stable-archive-keyring.gpg
sudo apt-get update
```

新機用暫時 Debian service-start policy 延後啟動。若已有 `/usr/sbin/policy-rc.d`，會停止並保留，改由管理員檢查，不覆蓋：

```bash
sudo bash <<'SH'
set -euo pipefail
policy=/usr/sbin/policy-rc.d
if [ -e "$policy" ] || [ -L "$policy" ]; then
    printf '%s\n' '已有 policy-rc.d；保留原檔，請管理員先檢查。' >&2
    exit 1
fi
(set -o noclobber; printf '#!/bin/sh\nexit 101\n' > "$policy")
trap 'rm -f -- /usr/sbin/policy-rc.d' EXIT
chmod 0755 "$policy"
apt-get install -y mysql-server caddy
SH
```

只移除此流程新建的暫時 policy。安裝後仍檢查 `sudo ss -ltnp`，不先啟動 Caddy；MySQL 先放 loopback 設定。

## 7. 正式環境檔與資料庫帳號（確認後）

密碼／SECRET_KEY 存 VM 私有環境檔，由 systemd 載入。不使用 `source` 載入 dotenv、全量 `env`、`set -x` 或 `--password=...`。不要把 Windows HTTP `.env` 上傳。

`setup.sh --apply` 只在正式環境檔不存在時從 `deploy/.env.example` 建立範本，不覆蓋現有值。用 editor 補妥設定，不顯示真實密鑰：

```bash
sudoedit /etc/streamtogether/streamtogether.env
```

設定 `APP_DOMAIN`、`ACME_EMAIL`、`DATABASE_BACKEND=mysql`、`MYSQL_HOST=127.0.0.1`、`MYSQL_PORT=3306`、`MYSQL_DATABASE=streamtogether`、`MYSQL_USER=streamtogether`、`SESSION_COOKIE_SECURE=1`、`FLASK_DEBUG=0`。新機 SECRET_KEY／MYSQL_PASSWORD 留空後用下段產生；正式更新保留既有值，不每次重產。

```bash
sudo /opt/streamtogether/.venv/bin/python - <<'PY'
import secrets
from dotenv import dotenv_values, set_key
path = '/etc/streamtogether/streamtogether.env'
settings = dotenv_values(path, interpolate=False)
for key in ('SECRET_KEY', 'MYSQL_PASSWORD'):
    if not settings.get(key):
        set_key(path, key, secrets.token_hex(32), quote_mode='never')
print('缺少的密鑰已寫入私有設定；未顯示數值。')
PY
sudo chown root:streamtogether /etc/streamtogether/streamtogether.env
sudo chmod 0640 /etc/streamtogether/streamtogether.env
sudo -u streamtogether /opt/streamtogether/.venv/bin/python -m deploy.check_config --env-file /etc/streamtogether/streamtogether.env
```

`TURN_ENABLED` 維持 0，`TURN_URLS`、`TURN_SHARED_SECRET` 留空。做第 17 節時才在私有設定產生共用金鑰、由後端產生短效憑證，不把共用金鑰傳給瀏覽器或放靜態 JS。

先放 loopback 設定再啟動 MySQL：

```bash
sudo install -m 0644 /opt/streamtogether/deploy/mysql/streamtogether.cnf /etc/mysql/mysql.conf.d/streamtogether.cnf
sudo systemctl enable --now mysql
sudo ss -ltnp
```

若已有 MySQL 設定先比較、備份，不能直接覆蓋。確認 3306 與可能啟用的 33060 僅在 loopback。由 root 經本機 Unix socket 建立專用 DB／帳號，密碼讀自私有環境檔，帳號已存在就停止、不暗中重設。DDL 會隱式 commit，不宣稱整段可回滾：

```bash
sudo /opt/streamtogether/.venv/bin/python - <<'PY'
import re
import pymysql
from dotenv import dotenv_values
cfg = dotenv_values('/etc/streamtogether/streamtogether.env', interpolate=False)
db = cfg.get('MYSQL_DATABASE', '')
user = cfg.get('MYSQL_USER', '')
password = cfg.get('MYSQL_PASSWORD', '')
if not re.fullmatch(r'[A-Za-z][A-Za-z0-9_]{0,63}', db):
    raise SystemExit('MYSQL_DATABASE 名稱無效。')
if not re.fullmatch(r'[A-Za-z][A-Za-z0-9_]{0,31}', user) or not password:
    raise SystemExit('MYSQL_USER 或 MYSQL_PASSWORD 未妥善設定。')
if user.lower() in ('root', 'mysql', 'admin'):
    raise SystemExit('不可使用管理員帳號作為 app 帳號。')
if cfg.get('MYSQL_HOST') != '127.0.0.1':
    raise SystemExit('此流程只允許 loopback MySQL。')
conn = pymysql.connect(user='root', unix_socket='/var/run/mysqld/mysqld.sock', autocommit=True)
try:
    with conn.cursor() as cur:
        cur.execute('SELECT 1 FROM mysql.user WHERE User=%s AND Host=%s', (user, '127.0.0.1'))
        if cur.fetchone():
            raise SystemExit('帳號已存在；保留原設定，請管理員確認權限與密碼。')
        cur.execute(f'CREATE DATABASE IF NOT EXISTS `{db}` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin')
        cur.execute('CREATE USER %s@%s IDENTIFIED BY %s', (user, '127.0.0.1', password))
        grant_db = db.replace('_', '\\_')
        cur.execute(f'GRANT SELECT, INSERT, UPDATE, CREATE, ALTER, INDEX, REFERENCES ON `{grant_db}`.* TO %s@%s', (user, '127.0.0.1'))
except pymysql.MySQLError:
    raise SystemExit('資料庫／帳號建立未完成；請管理員檢查私有設定，未顯示原始錯誤。') from None
finally:
    conn.close()
print('指定資料庫與專用帳號已準備；未顯示密碼。')
PY
```

不授權 `*.*`、`GRANT OPTION`、`DROP` 或整個資料庫的 `DELETE`。唯一的例外是多房間：網站會刪除 `channel_active_polls`（結束投票）與 `channel_follows`（取消追蹤）的列，切換時由 root 只對這兩張表授權 `DELETE`（第 20 節）；其他表仍然不能刪。現行 app 啟動仍會檢查結構、執行 `CREATE TABLE IF NOT EXISTS`，因此需指定 schema 的 CREATE／ALTER／INDEX／REFERENCES；不能只給 SELECT／INSERT 並假設可啟動。若要分離 schema 管理與執行帳號，須另外修改、測試啟動行為。參考 [MySQL 權限](https://dev.mysql.com/doc/refman/8.0/en/privileges-provided.html)。

## 8. SQLite 到 MySQL 遷移（確認後）

首次遷移只允許**全新空白目標資料表**，不合併已運作的 MySQL，不覆蓋既有資料。原始 SQLite 留在 Windows；VM 處理私有備份。

1. 正式切換當下告知組員暫停註冊、聊天及其他寫入，停止舊 Flask。這是後續步驟，本階段不停止目前本機服務。
2. 用第 2 節產生最後備份，核對 integrity、帳號／聊天筆數與摘要，確認快照後無新寫入。原 SQLite 不刪除、不改路徑、不重建。
3. 上傳並核對 SHA-256，存於私有 `/var/lib/streamtogether/backups/`。
4. `init_mysql` 預設唯讀檢查；確認目標後才明確 `--apply` 建立／補齊表。DDL 與資料 INSERT 交易分開，失敗不刪表重試。
5. `migrate_sqlite_to_mysql` 預設只讀來源、不連 MySQL，提出 users／messages 筆數及摘要；確認後才 `--apply`。保留帳號 ID、名稱、username_key、password_hash、created_at，與訊息 ID、暱稱、內容、時間、user_id；舊匿名 NULL user_id 保留。
6. 匯入與逐欄摘要核對成功才 commit。不相容結構、非空目標、重複名稱、孤立 user_id 或一般中途失敗即停止／嘗試回滾資料交易。若連線在 COMMIT 回應階段中斷，提交結果可能不明，先核對目標筆數與摘要，不能盲目重跑或清空。不使用 TRUNCATE、DROP、INSERT IGNORE 或 REPLACE，不略過壞列當成功。
7. 不搬 `auth_sessions`，所有人重新登入。既有密碼雜湊保留，可用原密碼登入；不是明文匯出。
8. 報告摘要、原帳號登入與歷史訊息核對正確，才啟動新網站。失敗保留兩端、備份與報告，由組員決定修正或另建全新目標，不清空任何一端。

私有安裝已核對的備份，若目的檔存在先改成新檔名、不覆蓋：

```bash
sudo /opt/streamtogether/.venv/bin/python -m deploy.backup_sqlite --source "$HOME/streamtogether-upload/cutover.sqlite3" --destination /var/lib/streamtogether/backups/cutover.sqlite3
sudo chown root:streamtogether /var/lib/streamtogether/backups/cutover.sqlite3
sudo chmod 0640 /var/lib/streamtogether/backups/cutover.sqlite3
cd /opt/streamtogether
sudo -u streamtogether .venv/bin/python -m deploy.init_mysql --env-file /etc/streamtogether/streamtogether.env --check
sudo -u streamtogether .venv/bin/python -m deploy.init_mysql --env-file /etc/streamtogether/streamtogether.env --apply
sudo -u streamtogether .venv/bin/python -m deploy.migrate_sqlite_to_mysql --source /var/lib/streamtogether/backups/cutover.sqlite3
sudo -u streamtogether .venv/bin/python -m deploy.migrate_sqlite_to_mysql --source /var/lib/streamtogether/backups/cutover.sqlite3 --env-file /etc/streamtogether/streamtogether.env --apply
```

第一個備份命令使用 exclusive create，目的已存在就停止；失敗後不要繼續後面步驟。備份 API 可能改變 SQLite 實體檔案排列，遠端新備份以 integrity、逐欄 count／摘要驗證，而不是要求它與上傳檔的實體 SHA-256 相同。`--check` 對尚未初始化的新庫可能指出缺表，這是預期；確認它確實是新空白目標才 `--apply`。命令不接受密碼參數。遷移輸出的 count／SHA-256 報告也私有保存，不放 Git；`--apply` 已含 commit 前驗證，不需用清空重跑來檢查。

## 9. Caddy、systemd 與正式啟動（確認後）

先完成環境檔、遷移與 DNS，再裝服務範本。以下為新機；已有設定先備份、比較，不覆蓋未知 Caddyfile／drop-in：

```bash
cd /opt/streamtogether
sudo -u streamtogether .venv/bin/python -m deploy.check_config --env-file /etc/streamtogether/streamtogether.env
sudo install -m 0644 deploy/streamtogether.service /etc/systemd/system/streamtogether.service
sudo install -m 0644 deploy/Caddyfile /etc/caddy/Caddyfile
sudo install -d -m 0755 /etc/systemd/system/caddy.service.d
sudo install -m 0644 deploy/caddy.service.d/streamtogether.conf /etc/systemd/system/caddy.service.d/streamtogether.conf
```

Caddy 環境檔只含兩個公用欄位，不能整份複製 app 密碼。新機使用 exclusive create，檔案已存在會停止，不覆蓋：

```bash
sudo /opt/streamtogether/.venv/bin/python - <<'PY'
import os
from dotenv import dotenv_values
cfg = dotenv_values('/etc/streamtogether/streamtogether.env', interpolate=False)
fields = {}
for key in ('APP_DOMAIN', 'ACME_EMAIL'):
    value = cfg.get(key, '')
    if not value or any(ch in value for ch in '\r\n'):
        raise SystemExit('網域／email 未正確設定。')
    fields[key] = value
os.umask(0o077)
with open('/etc/caddy/streamtogether.env', 'x', encoding='utf-8') as output:
    for key, value in fields.items():
        output.write(f'{key}={value}\n')
print('已建立 Caddy 公用設定；未複製 app 密碼。')
PY
sudo chown root:caddy /etc/caddy/streamtogether.env
sudo chmod 0640 /etc/caddy/streamtogether.env
sudo -u caddy -H .venv/bin/python -m deploy.validate_caddy --env-file /etc/caddy/streamtogether.env --config /etc/caddy/Caddyfile
sudo systemd-analyze verify /etc/systemd/system/streamtogether.service
sudo systemctl daemon-reload
sudo systemctl enable --now streamtogether
curl --fail http://127.0.0.1:5000/health
sudo systemctl enable --now caddy
```

`validate_caddy` 以已安裝的 Caddy 原生驗證，不啟動網站或申請實際憑證；Windows 未裝 Caddy 的靜態測試不能冒稱原生檢查通過。不執行 `caddy environ`、`caddy run --environ` 或全量環境列印。官方 systemd 操作見 [Keep Caddy Running](https://caddyserver.com/docs/running)。

正式 MySQL 環境檔一律明確設定 `MULTIROOM_ENABLED=0`。缺值、空值、非法值與 `1` 都會讓部署預檢失敗。此規則不影響本機 SQLite 多房間。

正式入口為 `deploy/wsgi.py`；由 systemd 載入外部設定，只信任 loopback Caddy 的代理資訊，Cookie 設 Secure。不用 `flask run`、本機 `allow_unsafe_werkzeug` 或公開 `python app.py` 來提供正式網站。

## 10. 部署後檢查與人工驗收（尚未執行）

```bash
sudo systemctl status mysql streamtogether caddy --no-pager
sudo journalctl -u streamtogether -n 100 --no-pager
sudo journalctl -u caddy -n 100 --no-pager
sudo ss -ltnp
curl --fail http://127.0.0.1:5000/health
curl --head http://YOUR_CONFIRMED_DOMAIN/
curl --fail https://YOUR_CONFIRMED_DOMAIN/health
```

換成真實 domain；不用 `curl -k` 跳過驗證。預期 HTTP 轉 HTTPS、受信有效憑證、3306／33060／5000／2019 只在 loopback、SSH 僅核准來源可達。`/health` 只驗證 app 回應，不能代表資料庫或影音成功。

| 驗收範圍 | 要記錄的結果 |
| --- | --- |
| HTTPS／Cookie | 無憑證警告、HTTP 轉 HTTPS、Cookie 有 Secure／HttpOnly／SameSite=Lax，登出後原分頁不能聊天／開播 |
| WebSocket | Chrome DevTools → Network → WS 的 `/socket.io/?EIO=4&transport=websocket...` 有 101 及持續 frames；僅 polling 不能記為 WebSocket 通過 |
| 聊天／資料 | 一般及無痕／不同設定檔登入兩個帳號，兩頁即時同步；原帳號可登入、舊訊息與最新 50 則保留，重啟後仍存在；空白／201 字拒絕、HTML 顯示原文 |
| 權限 | 訪客可 watch、不能聊天，broadcast 導向登入；偽造暱稱無效，登出撤銷該次連線 |
| Signaling | offer／answer／ICE 各送到對應觀眾，兩觀眾配對獨立；HTTPS 無 mixed content |
| 影音 | 組員授權裝置，同裝置／跨裝置／跨網路看影像聽聲音；逐項測靜音、關鏡頭、停／重開播、主播／觀眾斷線重連 |
| STUN／TURN | 現在僅 STUN，對稱 NAT／學校網路不保證成功；記錄網路與 ICE 狀態，TURN 後續，不能宣稱 HTTPS 解決所有穿透 |
| 自動啟動 | 維護時段驗證重開 VM 後 MySQL、app、Caddy 回復；重啟會中斷直播及 Socket.IO，需重新開播 |

公開 HTTP IP 不能替代正式 HTTPS 的 Camera／Mic 驗收。RTT／getStats 不等於端到端影音延遲，另用共同畫面碼表等實際方法量測。

### 10.1 部署後的唯讀煙霧測試

從本機的 Git 工作區執行。需要 Node.js 24 或更新版本。

```bash
node deploy/smoke.mjs --url https://YOUR_CONFIRMED_DOMAIN --timeout-ms 5000 --require-turn
```

- 使用已確認的 HTTPS 網域。腳本以正常的 TLS 憑證驗證發出請求，並核對 HTTP 是否轉址至相同的 HTTPS 網域。
- 腳本檢查首頁、註冊與登入表單、觀看頁、CSS、JavaScript、Socket.IO 客戶端，以及健康、直播狀態與 ICE API。WebSocket 必須能以 Engine.IO 4 握手並取得 Socket.IO 的 `/webrtc` namespace 確認。
- `--require-turn` 用於 #91 的 TURN 配置驗收，要求 ICE API 提供 UDP、TCP、TLS over TCP 三種 TURN URL。只印檢查結果，不印 ICE 帳密或 API 內容。
- 逾時按單一請求或握手計算，預設 5,000 毫秒。出口碼 0 為通過，1 為至少一項檢查失敗，2 為參數或執行環境錯誤。
- 只有測試本機時才使用 `--allow-loopback-http`。此模式會明確標示 HTTPS 憑證與轉址跳過。

帳號流程仍由組員以核准的測試帳號人工驗收，包含註冊、登入／登出、聊天及權限。影音流程須讓主播和觀眾操作真實裝置，測試鏡頭、麥克風、停播／重連及跨網路觀看。TURN 實際中繼請依 #91 用 `/watch?relay=1` 確認雙方有影音且顯示中繼連線。這些操作不會由腳本觸發。

## 11. 備份與故障排查

MySQL 定期備份需私有權限，後續另規劃加密且與 VM 故障隔離的保存。先使用本機 Unix socket 管理權限建立 logical dump，不在參數放密碼、不放 Git：

```bash
sudo install -d -m 0700 /var/lib/streamtogether/mysql-backups
sudo bash <<'SH'
set -euo pipefail
umask 077
target="/var/lib/streamtogether/mysql-backups/streamtogether-$(date -u +%Y%m%dT%H%M%SZ).sql"
set -o noclobber
mysqldump --single-transaction --routines --triggers --databases streamtogether > "$target"
printf '%s\n' 'MySQL 私有備份已建立；還原須另經確認。'
SH
```

備份成功不等於還原通過；在獨立測試庫演練核對，不能對正式庫直接匯回。InnoDB 的 `--single-transaction` 備份期間避免 schema DDL。

- 502：查 app 日誌、loopback 5000、環境檔權限與 MySQL，不因此開放 5000。
- 憑證失敗：查 DNS A／AAAA、80／443、Caddy 日誌與時間同步，不停用 TLS。
- 只有 polling／重複斷線：查單 worker、只有一份 app、代理全部路徑、同源 Host／HTTPS 與 101。
- 登入失效：查 Secure Cookie、固定 SECRET_KEY、時間與 DB；不列印 Cookie／token。
- 有聊天沒影音：查裝置權限、自動播放與 ICE／NAT；網站正常不等於 WebRTC 直連成功。

## 12. 更新、停止與回復

更新先約維護時段，記錄原始碼版本／release SHA-256、私有備份環境檔與 MySQL、保留 SQLite 備份。停 app 寫入後做最後快照，不一邊寫 SQLite 一邊切 MySQL。

```bash
sudo systemctl stop streamtogether
sudo install -d -m 0700 /var/lib/streamtogether/releases
sudo bash <<'SH'
set -euo pipefail
umask 077
target="/var/lib/streamtogether/releases/source-$(date -u +%Y%m%dT%H%M%SZ).tar.gz"
tar --exclude=.venv --exclude=.env --exclude=instance --exclude=logs --exclude=.git -czf "$target" -C /opt streamtogether
SH
```

核對新 ZIP 允許清單與 hash，先解到另一個目錄比較，才按核准檔案清單更新；不刪整個專案目錄。更新固定依賴、測試及設定檢查，確認 schema 相容後 `sudo systemctl start streamtogether`。app 沒有無中斷 reload：避免 Gunicorn HUP 讓新舊 worker 暫時各有獨立直播狀態；維護時段先停播，再 stop／start 或 `restart`，預期所有 Socket.IO／影音重連。

Caddy 有變更則先原生驗證再 `sudo systemctl reload caddy`。其 WebSocket 延後關閉設定不代表 app 重啟時也能不中斷。

回復優先恢復上一份相容程式與依賴，保留正式 SECRET_KEY 和目前 MySQL；先停寫並另備份當下資料。**不自動匯入舊 dump、不用舊 SQLite 覆蓋 MySQL、不刪表、不清空重跑。** 已有新資料或 schema 不相容時先比對，由組員確認修復方案。首次遷移失敗可暫回 Windows SQLite，前提是新庫尚未接受新寫入；否則不能無聲切回丟資料。

停站維護用 `sudo systemctl stop streamtogether`；Caddy／MySQL 視範圍保留。不要以刪除 VM、磁碟、DB 或備份達成停止。

## 13. 階段驗收與待確認事項

| 階段 | 驗收標準 | 本次狀態 |
| --- | --- | --- |
| 本機材料 | 設定／腳本靜態檢查、封裝排除私密檔、備份與遷移保護測試；原功能測試不退步 | 下方紀錄已通過，原生 Linux 檢查列為待驗證 |
| VM／網路 | Ubuntu、SSH 指紋／來源、有效 NSG、DNS、套件與權限確認 | 未執行，等 VM 資訊及授權 |
| MySQL 遷移 | 來源保留、目標空白、筆數／摘要一致，原帳號登入及歷史正確 | 真實 MySQL 未執行 |
| HTTPS／WebSocket | 受信憑證、80 轉 443、Secure Cookie、101、管理埠不公開 | 未實際驗收 |
| 影音／維運 | 跨裝置／網路、邊界情境、重啟與回復有紀錄 | 未實際驗收；TURN 後續處理 |

實際部署前須確認 VM 位址／SSH 使用者、可信來源 IP、主機指紋、網域／DNS、ACME email、現有服務／資料狀態及維護時段。不要傳私鑰、密碼或完整 `.env` 到聊天。本階段準備完畢即停止，等待 VM 資訊確認。

### 本次本機驗證紀錄（2026/11/9）

- Python 完整測試：**117 項，114 通過、0 失敗／錯誤、3 跳過**；其中部署設定 20 項（含 2 跳過）、部署備份／遷移 20 項，其餘為原功能回歸。
- 跳過項目：真實 MySQL 引擎整合、Bash 原生語法／plan、Caddy 原生 adapt。本機未提供這些服務／工具，不能標記為通過。
- JavaScript 原有聊天室／影音模擬回歸：**21 通過、0 失敗**；不開啟實際 Camera／Mic。
- `pip check` 通過；沒有安裝 Gunicorn、Caddy、MySQL 或其他正式伺服器服務到本機。
- 驗證內容包含：正式入口的 HTTPS 代理 scheme／Socket.IO Origin、單 worker 設定、預檢不連資料庫、不啟動程序、秘密不傳 Caddy、空白範本拒絕上線、ZIP 排除私密資料及解壓權限、WAL 備份、非空目標拒絕、保留 ID／雜湊／歷史 NULL、摘要差異及網路中斷處理。
- 指南中的三段 Python 程式已通過語法解析，遠端命令尚未執行。
- 本機原有 1 個帳號、1 筆登入工作階段、3 則訊息的全部資料列摘要與準備前一致，`.env` 位元組摘要相同，仍使用 SQLite。核對紀錄位於私有 `instance/backups/step05-data-verification.json`。
- **尚未驗收：**Ubuntu 24.04 套件安裝、Gunicorn 真實執行、Caddy 公開憑證／101、systemd 原生服務、NSG／DNS、真實 MySQL 遷移、跨裝置／網路影音與重開機恢復。

測試指令：

```powershell
.\.venv\Scripts\python.exe -m unittest discover -s tests -v
.\.venv\Scripts\python.exe -m pip check
```

若有 Node.js：`node --test tests/test_webrtc_client.mjs tests/test_media_pages.mjs tests/test_chat_client.mjs`。本次使用工具內建 Node runtime 執行，沒有安裝全機 Node.js。

## 14. 禮物功能升級與回復（feature/gifts，2026/11/11 隨 c572e18 上線）

> **正式環境（2026/12/4 確認）**：2026/11/11 部署 `c572e18` 時已建立 `users.points` 與 `gift_transactions`，當時的執行方式沒有留下紀錄。2026/12/4 唯讀檢查 `migrate_gifts --check` 為 `ready`。下文保留作為升級與回復的參考；正式環境的禮物功能**待人工驗收**。

本節是 `feature/gifts` 合併後要用的正式升級步驟。**撰寫時沒有連線 Azure、沒有啟動 VM、沒有連線正式 MySQL，也沒有對任何資料庫執行遷移或回復。**實際執行前，須由葉典其確認 VM 狀態、維護時段與授權範圍；不得在沒有新授權時自行啟動 L12。

### 14.0 變更內容與權限

結構只新增、不修改既有資料：

| 項目 | 內容 |
| --- | --- |
| `users.points` | `INT NOT NULL DEFAULT 1000`，另加 `chk_users_points CHECK (points >= 0)`。`ADD COLUMN` 的 DEFAULT 會直接套用到既有列，所以既有帳號都會有 1000 點，**不執行 UPDATE** |
| `gift_transactions` | 新增的 InnoDB 表：送禮紀錄兼點數帳本，`sender_id`／`receiver_id` 都有外鍵指向 `users(id)` |
| 禮物目錄與價格 | 定義在 `gifts.py`，不存資料庫，所以遷移不寫入任何資料列 |
| 新增檔案 | `gifts.py`、`static/js/gifts.js`、`deploy/migrate_gifts.py`、`deploy/rollback_gifts.py`。其餘為既有檔案更新，以 PR 與 release manifest 為準 |

§7 的 app 帳號已有 CREATE、ALTER、INDEX、REFERENCES 權限，足夠執行遷移。回復要用到的 `DROP TABLE` 需要 root 透過本機 Unix socket 執行；app 帳號仍不授予 DROP 權限。

### 14.1 升級

1. 前置條件：VM 已由負責組員依授權啟動，且在約定的維護時段內。先告知組員停播，再停止網站：

   ```bash
   sudo systemctl stop streamtogether
   ```

2. 依 §11 建立 MySQL 私有備份（`mysqldump --single-transaction`），並依 §12 備份目前原始碼。記下兩個備份檔名；MySQL 的 DDL 會隱式 commit，這一步必須在遷移前完成。
3. 依 §12 用 `package_release --production` 產生新 ZIP，先解到另一個目錄比較，再按允許清單更新 `/opt/streamtogether`。
4. 唯讀檢查。預期 `status` 為 `migration_needed`、`missing_base_tables` 為空；記下 `counts.users` 和 `counts.messages`：

   ```bash
   cd /opt/streamtogether
   sudo -u streamtogether .venv/bin/python -m deploy.migrate_gifts --env-file /etc/streamtogether/streamtogether.env
   ```

5. 執行遷移：

   ```bash
   sudo -u streamtogether .venv/bin/python -m deploy.migrate_gifts --env-file /etc/streamtogether/streamtogether.env --apply
   ```

   預期結果：
   - `after.status` 為 `ready`
   - `after.counts.users`、`after.counts.messages` 與第 4 步相同
   - `users_with_starting_points` 等於帳號數
   - `gift_transactions` 為 0

   工具會自行比對筆數，不一致時回傳失敗。若失敗，**不要啟動網站**，保留備份並人工確認。

6. 再做一次唯讀檢查，並執行既有的結構檢查：

   ```bash
   sudo -u streamtogether .venv/bin/python -m deploy.migrate_gifts --env-file /etc/streamtogether/streamtogether.env
   sudo -u streamtogether .venv/bin/python -m deploy.init_mysql --env-file /etc/streamtogether/streamtogether.env --check
   ```

7. 啟動網站：

   ```bash
   sudo systemctl start streamtogether
   curl --fail http://127.0.0.1:5000/health
   sudo journalctl -u streamtogether -n 50 --no-pager
   ```

   接著用兩個帳號依 README 第 5 節第 11 步驗收送禮。`/health` 不能代替送禮驗收。

App 啟動時，也會以同一個只增不刪的 `initialize()` 補齊結構，所以即使漏做第 5 步，網站仍能啟動並自動新增欄位與資料表。但正式環境應先備份，再明確執行第 4～6 步，才能核對結果。

### 14.2 回復

**首選：只回復程式。**舊版程式不讀寫 `points` 和 `gift_transactions`，與新增的結構相容。依 §12 換回上一份 release 並重啟即可；送禮紀錄與點數都會保留，之後可以再升級。

只有組員**明確決定刪除禮物資料**時，才回復結構。這會刪除所有送禮紀錄和每個帳號的點數，之後只能從回復前的 dump 還原。

1. 停止網站，並依 §11 再建立一份 mysqldump：

   ```bash
   sudo systemctl stop streamtogether
   ```

2. 唯讀檢查會失去哪些資料（`gift_transactions` 筆數、`points_spent` 與 `will_drop`）：

   ```bash
   cd /opt/streamtogether
   sudo -u streamtogether .venv/bin/python -m deploy.rollback_gifts --env-file /etc/streamtogether/streamtogether.env
   ```

3. 以 root 透過本機 socket 執行刪除。兩個旗標缺一不可：

   ```bash
   cd /opt/streamtogether
   sudo .venv/bin/python -m deploy.rollback_gifts --env-file /etc/streamtogether/streamtogether.env --apply --confirm-drop-gift-data --admin-socket /var/run/mysqld/mysqld.sock
   ```

   工具只會執行 `DROP TABLE IF EXISTS gift_transactions` 和 `ALTER TABLE users DROP CHECK chk_users_points, DROP COLUMN points`。DDL 會隱式 commit，無法整段回滾；中途失敗時，這兩句可以安全重跑。

4. 依 §12 換回上一版程式後才啟動網站。如果仍是新版程式，啟動時會重新新增欄位與資料表，所有帳號會回到 1000 點。

本機 SQLite 的回復指令如下。工具會先建立備份（目的檔已存在就停止），再在單一交易內刪除；需要 SQLite 3.35 以上：

```powershell
.\.venv\Scripts\python.exe -m deploy.rollback_gifts --sqlite instance/streamtogether.sqlite3 --apply --confirm-drop-gift-data --backup-to instance/backups/before-gift-rollback.sqlite3
```

### 14.3 本次驗證範圍

- 只在 Windows 用暫存 SQLite 和 MySQL 替身測試（見 README 第 7 節）。沒有對 L12、正式 MySQL 或本機 `instance/` 資料庫執行遷移或回復。
- 在真實 MySQL 8 引擎上，以下項目尚未實測：
  - 含 CHECK 的 `ADD COLUMN`
  - `SELECT ... FOR UPDATE` 的鎖定行為
  - 回復用的 DDL

  正式升級前，建議先在名稱以 `streamtogether_test_` 開頭的獨立測試庫，設定 `STREAMTOGETHER_TEST_MYSQL=1` 執行整合測試，並演練一次升級與回復。

## 15. 每日領點與斗內留言升級與回復（feature/points-superchat，2026/11/11 隨 c572e18 上線）

> **正式環境（2026/12/4 確認）**：2026/11/11 部署 `c572e18` 時已建立 `daily_point_claims` 與 `gift_transactions.message`，當時的執行方式沒有留下紀錄。2026/12/4 唯讀檢查 `migrate_points_superchat --check` 為 `ready`，VM 時鐘已同步。下文保留作為升級與回復的參考；正式環境的領點與斗內留言**待人工驗收**。

本節是 `feature/points-superchat` 合併後要用的正式升級步驟。**撰寫時沒有連線 Azure、沒有啟動 VM、沒有連線正式 MySQL，也沒有對任何資料庫（含本機 `instance/`）執行遷移或回復。**實際執行前，須由葉典其確認 VM 狀態、維護時段與授權範圍；不得在沒有新授權時自行啟動 L12。

### 15.0 變更內容與權限

結構只新增、不修改既有資料：

| 項目 | 內容 |
| --- | --- |
| `daily_point_claims` | 新增的 InnoDB 表：領點紀錄兼帳本（`user_id`、`claim_date DATE`、`amount`、`balance_after`、`created_at`）。`uq_daily_point_claims_user_date UNIQUE (user_id, claim_date)` 由資料庫擋下同帳號同一天重複領取；`fk_daily_point_claims_user` 指向 `users(id)`；`amount > 0`、`balance_after >= 0` 有 CHECK。紀錄只新增、不刪除 |
| `gift_transactions.message` | `VARCHAR(50) NULL`，另加 `chk_gift_transactions_message CHECK (message IS NULL OR CHAR_LENGTH(message) BETWEEN 1 AND 50)`。既有送禮紀錄維持 NULL，**不執行 UPDATE** |
| 每日點數與日期 | 500 點定義在 `database.DAILY_CLAIM_POINTS`；台灣日期由伺服器以固定 UTC+8 計算，與 VM 的時區設定無關，但依賴 VM 時鐘正確。遷移不寫入任何資料列 |
| 新增檔案 | `static/js/speech.js`、`deploy/migrate_points_superchat.py`、`deploy/rollback_points_superchat.py`。其餘為既有檔案更新，以 PR 與 release manifest 為準 |

§7 的 app 帳號已有 CREATE、ALTER、INDEX、REFERENCES 權限，足夠執行遷移。回復要用到的 `DROP TABLE` 與 `DROP CHECK` 需要 root 透過本機 Unix socket 執行；app 帳號仍不授予 DROP 權限。

### 15.1 升級

1. 前置條件：VM 已由負責組員依授權啟動，且在約定的維護時段內。先告知組員停播，再停止網站：

   ```bash
   sudo systemctl stop streamtogether
   ```

2. 依 §11 建立 MySQL 私有備份（`mysqldump --single-transaction`），並依 §12 備份目前原始碼。記下兩個備份檔名；MySQL 的 DDL 會隱式 commit，這一步必須在遷移前完成。
3. 依 §12 用 `package_release --production` 產生新 ZIP，先解到另一個目錄比較，再按允許清單更新 `/opt/streamtogether`。
4. 唯讀檢查。預期 `status` 為 `migration_needed`、`missing_base_tables` 為空；記下 `counts` 的 `users`、`messages` 與 `gift_transactions`：

   ```bash
   cd /opt/streamtogether
   sudo -u streamtogether .venv/bin/python -m deploy.migrate_points_superchat --env-file /etc/streamtogether/streamtogether.env
   ```

   若 `users_points_column` 或 `gift_transactions_table` 為 `false`，代表 §14 禮物升級尚未執行：先在同一個維護時段完成 §14.1 第 4～6 步，再回到這裡。§14 的 `--apply` 與本節共用同一個 `initialize()`，會一併建立本節的表與欄位；下一步仍要執行，用來核對結果。

5. 執行遷移：

   ```bash
   sudo -u streamtogether .venv/bin/python -m deploy.migrate_points_superchat --env-file /etc/streamtogether/streamtogether.env --apply
   ```

   預期結果：
   - `after.status` 為 `ready`，`gift_transactions_message_column` 與 `daily_point_claims_table` 都是 `true`
   - `after.counts` 的 `users`、`messages`、`gift_transactions` 與第 4 步相同
   - `daily_point_claims` 與 `gift_messages` 為 0

   工具會自行比對筆數，不一致時回傳失敗。若失敗，**不要啟動網站**，保留備份並人工確認。

6. 再做一次唯讀檢查，並執行既有的結構檢查：

   ```bash
   sudo -u streamtogether .venv/bin/python -m deploy.migrate_points_superchat --env-file /etc/streamtogether/streamtogether.env
   sudo -u streamtogether .venv/bin/python -m deploy.migrate_gifts --env-file /etc/streamtogether/streamtogether.env
   sudo -u streamtogether .venv/bin/python -m deploy.init_mysql --env-file /etc/streamtogether/streamtogether.env --check
   ```

7. 確認 VM 時鐘已同步（每日領點以伺服器時間判斷台灣日期）。應顯示 `System clock synchronized: yes`：

   ```bash
   timedatectl status
   ```

8. 啟動網站：

   ```bash
   sudo systemctl start streamtogether
   curl --fail http://127.0.0.1:5000/health
   sudo journalctl -u streamtogether -n 50 --no-pager
   ```

   接著依 README 第 5 節第 15 步驗收領點、留言、大卡片與語音。`/health` 不能代替這些驗收；語音要在 HTTPS 網址上用實際的瀏覽器確認。

App 啟動時，也會以同一個只增不刪的 `initialize()` 補齊結構，所以即使漏做第 5 步，網站仍能啟動並自動新增表與欄位。但正式環境應先備份，再明確執行第 4～6 步，才能核對結果。

### 15.2 回復

**首選：只回復程式。**舊版程式不讀寫 `daily_point_claims` 與 `gift_transactions.message`；舊版送禮的 INSERT 有列出欄位名稱，`message` 會是 NULL，與新增的結構相容。依 §12 換回上一份 release 並重啟即可；領點紀錄、留言與點數都會保留，之後可以再升級。

只有組員**明確決定刪除這些資料**時，才回復結構。這會刪除所有領點紀錄與斗內留言，之後只能從回復前的 dump 還原。**已領取的點數留在 `users.points`，不會扣回**；送禮紀錄的其他欄位不變。若也要回復禮物功能，先完成本節，再做 §14.2。

1. 停止網站，並依 §11 再建立一份 mysqldump：

   ```bash
   sudo systemctl stop streamtogether
   ```

2. 唯讀檢查會失去哪些資料（`counts.daily_point_claims`、`counts.gift_messages`、`points_claimed` 與 `will_drop`）：

   ```bash
   cd /opt/streamtogether
   sudo -u streamtogether .venv/bin/python -m deploy.rollback_points_superchat --env-file /etc/streamtogether/streamtogether.env
   ```

3. 以 root 透過本機 socket 執行刪除。兩個旗標缺一不可：

   ```bash
   cd /opt/streamtogether
   sudo .venv/bin/python -m deploy.rollback_points_superchat --env-file /etc/streamtogether/streamtogether.env --apply --confirm-drop-points-superchat-data --admin-socket /var/run/mysqld/mysqld.sock
   ```

   工具只會執行 `DROP TABLE IF EXISTS daily_point_claims` 和 `ALTER TABLE gift_transactions DROP CHECK chk_gift_transactions_message, DROP COLUMN message`，不碰 `users`。DDL 會隱式 commit，無法整段回滾；中途失敗時，這兩句可以安全重跑。

4. 依 §12 換回上一版程式後才啟動網站。如果仍是新版程式，啟動時會重新建立空的領點表，所有人當天可以再領一次。

本機 SQLite 的回復指令如下。工具會先建立備份（目的檔已存在就停止），再在單一交易內刪除；需要 SQLite 3.35 以上：

```powershell
.\.venv\Scripts\python.exe -m deploy.rollback_points_superchat --sqlite instance/streamtogether.sqlite3 --apply --confirm-drop-points-superchat-data --backup-to instance/backups/before-points-superchat-rollback.sqlite3
```

### 15.3 本次驗證範圍

- 自動測試只在 Windows 用暫存 SQLite 和 MySQL 替身執行（見 README 第 7 節）。本機 `instance/` 的 SQLite 已在使用者授權後備份並執行 check → apply → check（結果見 README 第 7 節），沒有執行回復。沒有對 L12 或正式 MySQL 做任何操作。
- 在真實 MySQL 8 引擎上，以下項目尚未實測：
  - `DATE` 欄位以 `'YYYY-MM-DD'` 字串參數寫入與查詢
  - 同時領取時唯一鍵回 1062、交易回滾的行為
  - 含 CHECK 的 `ADD COLUMN message`
  - 回復用的 `DROP CHECK`／`DROP COLUMN` 與 `DROP TABLE`

  正式升級前，建議先在名稱以 `streamtogether_test_` 開頭的獨立測試庫，設定 `STREAMTOGETHER_TEST_MYSQL=1` 執行整合測試（含 `tests/test_points_superchat.py` 的選用 MySQL 測試），並演練一次升級與回復。

## 16. 主播聊天室管理與即時投票升級與回復（2026/12/4 已執行）

> **2026/12/4 實際執行（與 16.1 的差異）**：
> - 第 4 步的清單只有 `message_moderations`、`poll_options`、`poll_votes`、`polls` 四張新表；§14、§15 的結構在 2026/11/11 已存在。
> - 這次依當次指示，先把新版 release 解到暫存目錄，在那裡以 streamtogether 帳號執行 `--check` 與 `--apply --confirm-tables`，資料表升級完成後才更新 `/opt/streamtogether`（16.1 是先換程式再升級）。兩種順序都在新版啟動前完成升級。
> - `--apply` 後既有 5 張表筆數不變、4 張新表是空的，再 `--check` 為 `ready`。第 7 步的唯讀檢查：`migrate_points_superchat`、`migrate_gifts` 為 `ready`，`init_mysql` 為 `schema_ok`。
> - 刪留言與投票的人工驗收：**待人工驗收**。

本節是主播刪留言與即時投票（功能說明見根目錄 `HOST-INTERACTIONS.md`）上線時要用的正式升級步驟。**撰寫時沒有連線 Azure、沒有啟動 VM、沒有連線正式 MySQL，也沒有對任何資料庫執行遷移。**實際執行前，須由葉典其確認 VM 狀態、維護時段與授權範圍；不得在沒有新授權時自行啟動 L12。

### 16.0 順序不能調換

1. 先備份
2. 跑 `migrate_interactions --check`，核對會變更的資料表清單
3. 確認後跑 `--apply --confirm-tables`
4. 最後才啟動新版網站

**新版網站一啟動，就會以 `initialize()` 自己補齊所有缺少的資料表、欄位與索引，不列清單、也不經確認。**所以第 16.1 節第 6 步完成前，不要以任何方式啟動新版：不執行 `systemctl start`／`restart`，也不做測試性啟動或 `python app.py`。否則等於跳過核對，默默套用全部結構。

結構只新增、不修改既有資料：

| 項目 | 內容 |
| --- | --- |
| 互動功能的表 | `message_moderations`、`polls`、`poll_options`、`poll_votes`（用途見 `HOST-INTERACTIONS.md`）。遷移不寫入任何資料列 |
| 可能一併套用的表 | 正式 MySQL 若還沒做 §14、§15，`initialize()` 也會建立 `gift_transactions`、`daily_point_claims` 並新增 `users.points`；缺少舊版唯一索引時也會補上。工具會把這些全部列在清單裡 |
| 權限 | §7 的 app 帳號已有 CREATE、ALTER、INDEX、REFERENCES，足夠執行；不需要 DROP |

§14、§15 的 `--apply` 會直接執行完整的 `initialize()`，不列清單。三者要在同一個維護時段完成時，只用本節的 `migrate_interactions` 列出並確認一次，不另外執行 §14、§15 的 `--apply`；它們的唯讀檢查仍用來核對結果（見第 7 步）。

### 16.1 升級

1. 前置條件：VM 已由負責組員依授權啟動，且在約定的維護時段內。先告知組員停播，再停止網站，確認已是 `inactive`：

   ```bash
   sudo systemctl stop streamtogether
   systemctl is-active streamtogether
   ```

2. **備份。**依 §11 建立 MySQL 私有備份（`mysqldump --single-transaction`），並依 §12 備份目前原始碼。記下兩個備份檔名。MySQL 的 DDL 會隱式 commit，無法回滾，這一步必須在第 5 步前完成。
3. 依 §12 用 `package_release --production` 產生新 ZIP，先解到另一個目錄比較，再按允許清單更新 `/opt/streamtogether`。**只更新檔案，不要啟動網站。**
4. **唯讀檢查**，核對會變更的資料表清單：

   ```bash
   cd /opt/streamtogether
   sudo -u streamtogether .venv/bin/python -m deploy.migrate_interactions --env-file /etc/streamtogether/streamtogether.env --check
   ```

   逐項核對輸出：
   - `status` 應為 `migration_needed`。既有表結構不相容或缺少帳號／聊天表時，工具會直接拒絕，不要繼續。
   - `tables_to_change` 是 `--apply` 會變更的每一張表，`changes` 是每張表的變更內容（`create_table`、`add_column:欄位`、`add_unique_index:欄位`）。
     - 正式 MySQL 若停在 Step 05（§14、§15 都還沒做），依 MySQL 替身測試，預期是 `daily_point_claims,gift_transactions,message_moderations,poll_options,poll_votes,polls,users`。其中 `users` 是 `add_column:points`，其餘都是 `create_table`。
     - 實際以輸出為準；出現預期外的表或變更就停止，不要 `--apply`，先請組員確認。
   - `other_tables_to_change` 不是空的，代表會一併套用禮物／領點結構或舊版索引。
   - 記下 `counts`（各既有表筆數，只計數、不讀內容）。

5. **確認後套用。**`--confirm-tables` 填第 4 步核對過的 `tables_to_change`，以逗號連接，順序不拘：

   ```bash
   sudo -u streamtogether .venv/bin/python -m deploy.migrate_interactions --env-file /etc/streamtogether/streamtogether.env --apply --confirm-tables <第 4 步的 tables_to_change>
   ```

   - 清單和這次實際會變更的表不同時，工具輸出 `"mode": "refused"` 與完整清單、回傳 1，資料庫不變。重新做第 4 步核對後再執行；不要照抄沒核對過的清單。
   - 成功時 `mode` 為 `apply`，預期結果：
     - `after.status` 為 `ready`，`after.tables_to_change` 為空
     - `after.counts` 中，既有表的筆數與 `before.counts` 相同；新建的表為 0

     工具會自行比對，不一致時回傳失敗。若失敗，**不要啟動網站**，保留備份並人工確認。

6. 再做一次唯讀檢查，`status` 應為 `ready`、`tables_to_change` 為空：

   ```bash
   sudo -u streamtogether .venv/bin/python -m deploy.migrate_interactions --env-file /etc/streamtogether/streamtogether.env --check
   ```

7. 執行其他既有的唯讀檢查：

   ```bash
   sudo -u streamtogether .venv/bin/python -m deploy.migrate_points_superchat --env-file /etc/streamtogether/streamtogether.env
   sudo -u streamtogether .venv/bin/python -m deploy.migrate_gifts --env-file /etc/streamtogether/streamtogether.env
   sudo -u streamtogether .venv/bin/python -m deploy.init_mysql --env-file /etc/streamtogether/streamtogether.env --check
   ```

   這次若一併建立了 `daily_point_claims`，也依 §15.1 第 7 步確認 VM 時鐘已同步。
8. **最後才啟動新版網站：**

   ```bash
   sudo systemctl start streamtogether
   curl --fail http://127.0.0.1:5000/health
   sudo journalctl -u streamtogether -n 50 --no-pager
   ```

   接著依 `HOST-INTERACTIONS.md`「Windows 人工驗收」的項目，在 HTTPS 網址上驗收刪留言與投票；若一併升級了禮物／領點，也依 §14.1 第 7 步、§15.1 第 8 步驗收。`/health` 不能代替這些驗收。

### 16.2 回復

**只回復程式。**舊版程式不讀寫四張互動表，新增的表與欄位保留即可相容。依 §12 換回上一份 release 並重啟。換回舊版後，主播刪除過的留言會重新顯示原文，因為舊版不讀 `message_moderations`；資料仍保留，再升級後會恢復隱藏。

目前沒有刪除互動表的回復工具。不要手動 DROP 表，也不要用舊 dump 覆蓋新資料。若這次一併套用了禮物／領點結構，而組員明確決定刪除那些資料，才依 §15.2、§14.2 處理。

### 16.3 本次驗證範圍

- 自動測試只在 Windows 用暫存 SQLite 和 MySQL 替身執行。替身只接受 `SELECT`，用來確認檢查模式不執行 DDL、確認清單不符時不改資料庫。沒有對 L12、正式 MySQL 或本機 `instance/` 的資料庫執行升級。
- MySQL 的變更清單只用替身驗證過；在真實 MySQL 8 引擎上，`information_schema` 查詢與 `initialize()` 的 DDL 尚未實測。正式升級前，建議先在名稱以 `streamtogether_test_` 開頭的獨立測試庫，以 Step 05 的結構演練一次 check → apply → check。

## 17. TURN 上線步驟（feature/32-turn，2026/12/4 已執行 17.1～17.6）

主播與觀眾在不同網路，直連與 STUN 都打不通時，由 TURN 伺服器（coturn）轉送影音。這一節寫給操作 VM 的組員照著做；每一步都先看「通過」再做下一步。**任何 Azure 操作都要在授權的維護時段進行。**

### 17.0 開始前

- 網站已是包含 `turn.py` 的版本，`https://網域/health` 正常。先做完第 14～16 節的資料庫升級（如果還沒做）。
- 準備三個值：`<APP_DOMAIN>`（網站網域）、`<PUBLIC_IP>`（VM 的固定公用 IP）、`<VM_PRIVATE_IP>`（VM 內執行 `ip -4 addr show` 看到的私有位址；L12 是 172.16.0.0/12 範圍內的位址，不是 10.x）。
- 密鑰只在 VM 上產生，**不要貼進聊天、GitHub 或截圖**。
- `TURN_ENABLED=0` 時 `TURN_URLS`、`TURN_SHARED_SECRET` 必須空白，否則啟動前檢查（`deploy.check_config`）不通過、網站起不來。所以密鑰先只寫進 coturn，最後一步才一次寫進網站設定。
- **VM 的區域（#80）**：經 TURN 中繼時，影音會先繞到 VM 再到對方，延遲多出「主播→VM＋VM→觀眾」兩段。VM 要開在離台灣近的區域，例如 **East Asia（香港）或 Japan East（東京）**；開在美國或歐洲時，經中繼的來回時間會多 150～300 ms，直接超過延遲目標。部署前請林鼎翔確認現在的 VM 在哪個區域，記在這一節最後；不在東亞時，要另外評估是否在東亞另開一台只跑 coturn 的小 VM（需要另外授權）。
- **UDP 優先（#80）**：`TURN_URLS` 三種都要寫（UDP 3478、TCP 3478、TLS 5349）。網站給瀏覽器時一律把 UDP 排第一，TCP／TLS 只在 UDP 被擋時當備用；TCP 遇到掉封包會整段等重送，延遲明顯變大。觀看頁「連線數據」的「連線類型」與「來回時間」會顯示目前走哪一種。
- **2026/12/4 紀錄**：L12 在 **Japan East**（東京，由 VM 的 metadata 確認），公用 IP 是 Standard、靜態指派。

### 17.1 開放連接埠（Azure NSG）

照 `deploy/coturn/PORTS.md` 新增四條 Inbound Allow：UDP 3478、TCP 3478、TCP 5349、UDP 49160–49259。NIC 與 subnet 的有效規則都要看。VM 內先確認有沒有主機防火牆：

```bash
sudo ufw status
```

通過：NSG 只多這四條；`ufw` 是 inactive，或已放行同樣的埠。22、80、443 的規則不變。

2026/12/4：四條 NSG 規則由使用者在入口網站新增；VM 內 `ufw` 是 inactive，iptables 的 INPUT 預設為 ACCEPT。

### 17.2 安裝 coturn（先不啟動）

```bash
sudo apt-get update
# 先模擬：清單裡不能有 mysql-server 等 MySQL 套件（原因見下方）
apt-get -s -o APT::Get::Upgrade-By-Source-Package=false install coturn | grep -E 'upgraded|^Inst'
sudo env DEBIAN_FRONTEND=noninteractive NEEDRESTART_SUSPEND=1 apt-get -o APT::Get::Upgrade-By-Source-Package=false install --yes coturn
sudo systemctl disable --now coturn
turnserver --version 2>&1 | head -n 1
sudo test -f /etc/turnserver.conf && sudo cp -a /etc/turnserver.conf "/etc/turnserver.conf.bak-$(date +%Y%m%d%H%M%S)"
```

通過：看到版本號；`systemctl is-active coturn` 是 `inactive`。記下版本。

**為什麼不直接 `apt-get install coturn`（2026/12/4 實測）**：Ubuntu 24.04 的 APT（2.8）會把同一個原始套件的其他套件一起升級。coturn 需要的 `libmysqlclient21` 和 MySQL 伺服器出自同一個原始套件，直接安裝會連帶把 `mysql-server-8.0` 等 5 個 MySQL 套件升級，也就會重啟正式資料庫。`APT::Get::Upgrade-By-Source-Package=false` 關掉這個行為；`NEEDRESTART_SUSPEND=1` 避免 needrestart 自動重啟正在使用舊函式庫的服務（MySQL、網站）。

這次實際只多升級三個函式庫的安全更新：`libsqlite3-0`、`libevent-core`、`libevent-pthreads`。新裝的 `sqlite3`、`libevent-extra`、`libevent-openssl` 要求相同版本，所以這三個無法避免。MySQL、網站、Caddy 都沒有被重啟，下一次重啟或重開機時才載入新的函式庫。版本：coturn 4.6.1（Ubuntu 套件 `4.6.1-1build4`）。

### 17.3 TLS 憑證

沿用 Caddy 已申請的憑證，複製一份給 coturn 讀。**不改 Caddy 的設定。**

```bash
DOMAIN='<APP_DOMAIN>'
CRT=$(sudo find /var/lib/caddy -type f -name "$DOMAIN.crt" | head -n 1)
KEY="${CRT%.crt}.key"
sudo test -s "$CRT" -a -s "$KEY" && echo found
sudo install -d -m 0750 -o root -g turnserver /etc/coturn /etc/coturn/certs
sudo install -m 0640 -o root -g turnserver "$CRT" /etc/coturn/certs/fullchain.pem
sudo install -m 0640 -o root -g turnserver "$KEY" /etc/coturn/certs/privkey.pem
sudo openssl x509 -in /etc/coturn/certs/fullchain.pem -noout -subject -enddate
```

通過：印出 `found`，subject 是網站網域，到期日在 Demo 之後。Caddy 大約在到期前 30 天更新憑證；更新後要重做這一步並 `sudo systemctl restart coturn`（會中斷正在轉送的連線，選沒有直播的時候）。

2026/12/4：Let's Encrypt 的憑證，到期日 2027/2/7；Caddy 約在 2027/1 上旬更新，之後要重做這一步並重啟 coturn。複製的金鑰與憑證的公鑰相符。

### 17.4 coturn 設定

```bash
cd /opt/streamtogether
sudo install -m 0640 -o root -g turnserver deploy/coturn/turnserver.conf.example /etc/turnserver.conf
sudo sed -i 's/<APP_DOMAIN>/實際網域/; s/<PUBLIC_IP>/實際公用IP/; s/<VM_PRIVATE_IP>/實際私有IP/g' /etc/turnserver.conf
sudo grep -nE '<|^(external-ip|listening-ip|relay-ip|allowed-peer-ip|realm|server-name)=' /etc/turnserver.conf
```

`sed` 那一行先把三個「實際…」換成真的值再執行；`realm` 與 `server-name` 各一行，`sed` 會逐行替換。通過：`grep` 的結果沒有角括號，三個位址與網域正確。

產生共用密鑰，只寫進 coturn 的設定（不顯示）：

```bash
sudo /opt/streamtogether/.venv/bin/python - <<'PY'
import secrets
path = '/etc/turnserver.conf'
lines = open(path, encoding='utf-8').read().splitlines()
if any(line.startswith('static-auth-secret=') for line in lines):
    raise SystemExit('已經有密鑰，沒有修改。')
with open(path, 'a', encoding='utf-8') as output:
    output.write('static-auth-secret=' + secrets.token_hex(32) + '\n')
print('已寫入密鑰；沒有顯示內容。')
PY
sudo stat -c '%a %U:%G' /etc/turnserver.conf
```

通過：印出「已寫入密鑰」，權限是 `640 root:turnserver`。

**2026/12/4 實際執行與範本的差異**：

- **`max-bps`**：範本當時是 `max-bps=500000`，套用後改成 `max-bps=1000000`，範本也已同步修改。單位是每秒位元組，1000000 約 8 Mbps。舊值是依 2.5 Mbps 估算；低延遲 720p 上限 4 Mbps、一般 1080p 上限 6 Mbps，加上聲音與封包開銷都會超過每秒 500 KB，經 TURN 時超過的封包會被 coturn 丟掉。
- **私有位址**：L12 在 172.16.0.0/12。`denied-peer-ip` 也包含這一段，但 `allowed-peer-ip` 另外允許 VM 自己的位址，coturn 以允許為準，範本不用改。
- **檢查方式**：為了不把設定內容印到終端機，`grep` 改成用程式逐項比對。比對沒有角括號、網域與三個位址、`max-bps` 為 1000000、密鑰只有一行，全部通過。

### 17.5 啟動 coturn

```bash
sudo systemctl enable --now coturn
systemctl is-active coturn
sudo ss -lntup | grep -E ':(3478|5349)\b'
sudo journalctl -u coturn -n 30 --no-pager | grep -iE 'error|cannot|denied' || echo no-errors
```

通過：`active`；看得到 UDP 3478、TCP 3478、TCP 5349；沒有 cert 或 bind 的錯誤。日誌裡不會有密鑰，但貼出去前仍先看過。

從 VM 以外的電腦確認 TLS 埠打得開（例如自己的電腦，PowerShell）：

```powershell
Test-NetConnection <APP_DOMAIN> -Port 3478
Test-NetConnection <APP_DOMAIN> -Port 5349
```

通過：兩個都是 `TcpTestSucceeded : True`。

2026/12/4：

- **監聽**：UDP 3478、TCP 3478、TCP 5349 都在聽，沒有 UDP 5349。
- **日誌**：沒有憑證或綁定錯誤，只有「只有一個位址，不支援 STUN CHANGE_REQUEST」的一般警告。
- **從部署電腦**：`Test-NetConnection` 3478、5349 都是 True。另外用 Node 內建的 `dgram` 送 STUN Binding Request 到 UDP 3478 有回應，用 `tls` 連 5349 時憑證受信任；這兩個是一次性的檢查，沒有提交。

### 17.6 網站設定

把同一把密鑰複製到網站的私有設定，一次寫完四個欄位（不顯示內容）：

```bash
sudo cp -a /etc/streamtogether/streamtogether.env "/etc/streamtogether/streamtogether.env.bak-$(date +%Y%m%d%H%M%S)"
sudo /opt/streamtogether/.venv/bin/python - <<'PY'
from dotenv import dotenv_values, set_key
env = '/etc/streamtogether/streamtogether.env'
secret = next(line.split('=', 1)[1].strip() for line in open('/etc/turnserver.conf', encoding='utf-8')
              if line.startswith('static-auth-secret='))
host = dotenv_values(env, interpolate=False)['APP_DOMAIN']
values = {
    'TURN_URLS': f'turn:{host}:3478?transport=udp,turn:{host}:3478?transport=tcp,turns:{host}:5349?transport=tcp',
    'TURN_SHARED_SECRET': secret, 'TURN_RELAY_ONLY': '0', 'TURN_ENABLED': '1',
}
for key, value in values.items():
    set_key(env, key, value, quote_mode='never')
print('已寫入 TURN 設定；沒有顯示密鑰。')
PY
sudo chown root:streamtogether /etc/streamtogether/streamtogether.env
sudo chmod 0640 /etc/streamtogether/streamtogether.env
cd /opt/streamtogether
sudo -u streamtogether .venv/bin/python -m deploy.check_config --env-file /etc/streamtogether/streamtogether.env
```

通過：`[PASS]`。有 `[FAIL]` 就不要重啟，先修正或用備份還原。

重啟網站（會中斷直播，選沒有直播的時候）：

```bash
sudo systemctl restart streamtogether
curl --fail --silent http://127.0.0.1:5000/health
curl --silent http://127.0.0.1:5000/api/ice | /opt/streamtogether/.venv/bin/python -c "import json,sys; d=json.load(sys.stdin); print(d['iceTransportPolicy'], d.get('credentialTtl'), [u for s in d['iceServers'] for u in ([s['urls']] if isinstance(s['urls'], str) else s['urls'])])"
```

通過：`all 14400` 與 STUN 加三個 TURN 網址。最後一個指令只印網址，不印帳密。

2026/12/4：

- **重啟前**：先確認 `/api/live` 的 `live` 是 false。`check_config` 為 `[PASS]`，網站設定只有 `TURN_ENABLED`、`TURN_URLS`、`TURN_SHARED_SECRET` 改變（`TURN_RELAY_ONLY` 原本就是 0）。
- **重啟後**：`/api/ice` 與上面的通過條件相同，`smoke.mjs --require-turn` 通過。
- **額外檢查**：用 `/api/ice` 的短效帳密，從部署電腦在 UDP、TCP、TLS 各做一次 TURN Allocate，都成功（轉送埠在 49160–49259、位址是公用 IP），隨即釋放。帳密只在記憶體中，沒有顯示。

### 17.7 驗收

1. 主播開播，觀眾開 `https://網域/watch`，看「連線數據」的「連線類型」：同一個網路通常是「直連」，不同網路是「穿透 NAT」或「經 TURN 中繼」。
2. **強制走 TURN**：觀眾改開 `https://網域/watch?relay=1`（只影響這一頁，不影響別人）。通過：有畫面和聲音，連線類型顯示「經 TURN 中繼」。
3. 兩台電腦分別連 RTLab1 與 RTLab2，或一台用手機 4G，重做 1、2。記錄連線類型、協定（UDP／TCP／TLS）、延遲。
4. 學校網路可能擋 UDP：在那裡重做第 2 步，看協定是不是自動變成 TCP 或 TLS。
5. 需要全站強制走 TURN 測試時，才把 `TURN_RELAY_ONLY` 改成 1 並重啟；**測完改回 0**。

全部通過後，在 #32 記錄日期、coturn 版本、實際開放的埠、各網路的連線類型；不要貼出密鑰或 `/api/ice` 的帳密。

2026/12/4：17.1～17.6 與重開機驗證已完成；本節 1～5 **待人工驗收**。

### 17.8 走 443 的評估（還沒做，建議順序）

有些網路只允許 80／443。443 的 TCP 已經是 Caddy 在用，**不改 Caddy** 的前提下：

| 做法 | 影響 | 建議 |
|---|---|---|
| 先用 TCP 3478 與 TLS 5349（本節） | 無 | **先做這個**，在學校網路實測；通了就不用往下 |
| VM 加第二個公用 IP，coturn 的 TLS 改聽那個 IP 的 443 | 多一個 IP 的費用；要另一個網域或 DNS 記錄與憑證；Caddy 要改成只聽第一個 IP | 5349 被擋時的首選；先在本機外的維護時段演練 |
| 另開一台小 VM 專門跑 coturn，聽 443 | 多一台 VM 的費用；與網站完全隔離 | 不想動現有 VM 時用這個 |
| coturn 另外聽 UDP 443（Caddy 沒有用 UDP 443） | 只解決「擋 3478 但放行 UDP 443」的網路 | 效果有限，不優先 |
| 在 443 前面用 SNI 分流（HAProxy、nginx stream 或 Caddy layer4 外掛） | 要動到現有的 443 入口，影響整個網站 | 不建議在 Demo 前做 |

### 17.9 停用與回復

1. `sudoedit /etc/streamtogether/streamtogether.env`：`TURN_ENABLED=0`，`TURN_URLS`、`TURN_SHARED_SECRET` 清空，`TURN_RELAY_ONLY=0`；或還原 17.6 的備份。
2. 跑 `deploy.check_config`，通過後 `sudo systemctl restart streamtogether`。網站回到只有 STUN，行為與之前相同。
3. `sudo systemctl disable --now coturn`，並移除 NSG 的四條規則。

密鑰外洩時：停 coturn → 刪掉 `/etc/turnserver.conf` 的 `static-auth-secret` 那一行 → 重做 17.4 的密鑰指令與 17.6。

### 17.10 本次驗證範圍

- 自動化測試涵蓋：帳密計算（固定向量）、期限、網址與設定檢查、`/api/ice` 的內容不含共用密鑰、關閉時與原本完全相同、範本不含密鑰且與連接埠清單一致。
- **沒有實測**：coturn 的安裝與設定（撰寫的電腦沒有 coturn）、NSG、TLS 憑證、真實的轉送與不同網路。本節的指令是依 Ubuntu 24.04 的 coturn 套件撰寫，實際執行時若版本不同，以 `man turnserver` 為準，並把差異補回本節。
- **2026/12/4 已在 L12 實測**：
  - 安裝、設定、TLS 憑證、NSG 四條規則。
  - 從部署電腦的 STUN 與 TURN Allocate（UDP、TCP、TLS）。
  - 重開機後 coturn 自動啟動、沒有綁定錯誤，所以不需要另外加 `network-online.target`。

  coturn 4.6.1 不需要改本節的設定項目；實際差異只有安裝方式（17.2）、`max-bps` 與檢查方式（17.4）。不同網路的實際轉送仍待 17.7 人工驗收。
- 帳密到期只影響之後新建立的轉送；前端在一半時間自動更新。已建立的轉送是否受影響，以部署後的長時間驗收為準。
- `/api/ice` 對訪客開放（訪客觀眾同樣需要 TURN），目前沒有另外限流；以 coturn 的 `total-quota`、`max-bps` 限制用量。轉送會使用 VM 的對外流量，觀眾多時要留意費用。

## 18. 連麥開關（feature/24-cohost）

- 連麥（#24）預設開啟，不需要資料庫遷移，也不需要新的連接埠；影音走瀏覽器之間的 WebRTC，跨網路時與觀看相同，需要 TURN（第 17 節）。
- 要關閉時，在 `/etc/streamtogether/streamtogether.env` 設 `COHOST_ENABLED=0` 後重啟服務：頁面不顯示連麥，伺服器拒絕所有連麥事件，其他功能不受影響。`check_config.py` 只接受 0 或 1。
- 鏡頭只在 HTTPS 或 localhost 可用；來賓必須用 HTTPS 網址開觀看頁。細節見根目錄的 `COHOST.md`。

## 19. 延遲量測模式與連線路徑（feature/latency-final，#124）

- **不需要新的環境變數，也不需要資料表升級**：
  - 量測模式的狀態只在伺服器記憶體（`LiveRoom.measure_mode`），每一場從關閉開始。
  - 主播頁一鍵開關；沒有開時，行為和原本相同。
- **新的靜態檔**：`static/js/measure-mode.js`、`static/css/measure-mode.css`，已在 `deploy/package_release.py` 的正式清單。
- **伺服器與頁面要一起更新**：
  - 新版觀看頁的連線品質回報（`stats:report`）多帶 `path`（連線路徑），舊版伺服器會拒絕這種回報。
  - 只影響主播的連線品質表與「觀眾連線路徑」，影音不受影響。
- **新的 Socket.IO 事件**：`measure:state`（目前主播，每次登入 30 秒 5 次）、`measure:reconnect`（目前主播，60 秒 3 次）。
  - 沿用 `/webrtc` 命名空間，不需要改 Caddy 或連接埠。
- **部署後檢查**（不影響正式資料）：
  1. 主播開播，在左欄「直播延遲」按「延遲量測模式：關」，變成「開」：預覽上出現「延遲量測模式」。
  2. 觀眾頁的播放器上方出現同樣的標示；「詳細統計資料」的「連線路徑」顯示直連或 TURN 中繼。
  3. 主播再按一次關閉，濾鏡等效果回到原本的設定，觀眾頁的標示消失。
- **Demo 當天的現場步驟**：見根目錄的 `DEMO-LATENCY.md`。設計與實驗數字見 `LOW-LATENCY.md` 與 `docs/reports/latency-final-report.md`。

## 20. 多房間（MySQL）的遷移、切換與退路（PR #134）

設計見 `docs/MULTIROOM-MYSQL.md`（PR #133），程式見 PR #134。**本節撰寫時沒有連線 Azure 或正式 MySQL。** 演練（20.2）與正式切換（20.3）都要另經授權；原定 12/10 上午演練、中午檢查點、晚上切換。**2026/12/7 經授權執行了 20.2 演練與 20.3 切換**（檢查點提前通過），結果見本文件「最新狀態」。

### 20.1 範圍與權限

| 項目 | 內容 |
| --- | --- |
| 新表 | `channels`、`channel_active_polls`、`channel_profiles`、`channel_follows`，以及遷移帳本 `multiroom_schema_steps` |
| 既有表 | `messages`、`gift_transactions`、`polls` 各加 `channel_id`、索引與外鍵；`polls` 另加一個唯一索引。既有資料不改寫，工具會比對遷移前後的原有欄位摘要與 AUTO_INCREMENT |
| 不做的事 | 不建 trigger、不 DROP、不刪除資料；`schema.mysql.sql` 沒有改，網站啟動不會建立這些表 |
| 遷移帳號 | §7 的 app 帳號（`sudo -u streamtogether …`）；CREATE、ALTER、INDEX、REFERENCES 已足夠 |
| root | ① mysqldump 備份；② 只對 `channel_active_polls`、`channel_follows` 授權 DELETE；③ 只有最壞情況才需要的還原 |
| 設定 | `MULTIROOM_ENABLED=1`、`DEFAULT_CHANNEL_SLUG=Demo 主播頻道的網址`；`check_config` 會檢查這兩個值 |
| 啟動檢查 | 多房間在 MySQL 上啟動前，網站會確認遷移完成、資料都有頻道、兩張表已授權 DELETE、`sql_mode` 是嚴格模式；任何一項不成立就拒絕啟動，也不會自己補結構 |

遷移工具 `deploy/migrate_multiroom.py` 有四個模式：

- `--check`：唯讀。輸出 `status`、`plan`（計畫摘要）、`pending_steps`（待做步驟）、各表筆數與權限探測。
- `--dry-run`：唯讀。另外列出每一步的 SQL 全文與預估筆數。
- `--apply`：要提供 `--plan`、`--confirm-steps`、`--confirm-database`，三者都要和 `--check` 的結果相同。中斷後重跑，會從還沒完成的步驟繼續。
- `--reconcile`：只補資料，替換回舊版程式期間寫入的資料補上頻道。

`--slug 帳號=網址` 可以重複，只在建立頻道的那一步有效：替指定帳號設定好記的頻道網址。帳號和網址在切換時才提供，不寫進 Git。

下面的指令用到幾個變數，執行前依實際值設定：

```bash
STAGE=/opt/streamtogether-staging-release-<commit>-<時間>   # 新版 release 解開的暫存目錄（同第 16 節的做法）
PY=/opt/streamtogether/.venv/bin/python                     # 依賴沒有改，沿用現有虛擬環境
summary() { "$PY" -c 'import json,sys; r=json.load(sys.stdin); print(r.get("status"), r.get("plan")); print(",".join(r.get("pending_steps", [])))'; }
```

### 20.2 演練：在 VM 上另開一個新的資料庫（需授權）

正式網站照常運作，不必停站。演練庫名稱和正式庫不同，另建演練帳號，只授權演練庫；正式 app 帳號本來就只有正式庫的權限。VM 上既有的 `streamtogether_test_` 測試庫不動。

1. **可改名還原的備份**（root）：不帶 `--databases`，檔案裡沒有 `USE`，才不會寫回正式庫。

   ```bash
   sudo bash <<'SH'
   set -euo pipefail
   umask 077
   target="/var/lib/streamtogether/mysql-backups/streamtogether-portable-$(date -u +%Y%m%dT%H%M%SZ).sql"
   set -o noclobber
   mysqldump --single-transaction --hex-blob --no-tablespaces streamtogether > "$target"
   if grep -qE '^(CREATE DATABASE|USE )' "$target"; then echo '備份含 USE 或 CREATE DATABASE，停止。' >&2; exit 1; fi
   printf '%s\n' "$target"
   SH
   ```

2. **演練庫、演練帳號與私有環境檔**（root；密碼只寫進 600 的環境檔，不顯示）：

   ```bash
   sudo "$PY" - <<'PY'
   import os
   import secrets
   import pymysql
   NAME = "streamtogether_rehearsal_mr_20261210"
   ENV = "/etc/streamtogether/rehearsal.env"
   if os.path.exists(ENV):
       raise SystemExit("演練環境檔已存在；不覆蓋，請先確認。")
   password = secrets.token_hex(24)
   connection = pymysql.connect(user="root", unix_socket="/var/run/mysqld/mysqld.sock", autocommit=True)
   try:
       with connection.cursor() as cursor:
           cursor.execute("SELECT 1 FROM INFORMATION_SCHEMA.SCHEMATA WHERE SCHEMA_NAME = %s", (NAME,))
           if cursor.fetchone():
               raise SystemExit("演練庫已存在；不覆蓋，請先確認。")
           cursor.execute(f"CREATE DATABASE `{NAME}` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin")
           cursor.execute("CREATE USER 'st_rehearsal'@'127.0.0.1' IDENTIFIED BY %s", (password,))
           escaped = NAME.replace("_", "\\_")
           cursor.execute(f"GRANT SELECT, INSERT, UPDATE, CREATE, ALTER, INDEX, REFERENCES ON `{escaped}`.* "
                          "TO 'st_rehearsal'@'127.0.0.1'")
   finally:
       connection.close()
   fd = os.open(ENV, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
   with os.fdopen(fd, "w", encoding="utf-8") as handle:
       handle.write("\n".join(["DATABASE_BACKEND=mysql", "MYSQL_HOST=127.0.0.1", "MYSQL_PORT=3306",
                               f"MYSQL_DATABASE={NAME}", "MYSQL_USER=st_rehearsal", f"MYSQL_PASSWORD={password}",
                               f"SECRET_KEY={secrets.token_hex(32)}", ""]))
   print("演練庫、演練帳號與私有環境檔已建立；未顯示密碼。")
   PY
   sudo chown root:streamtogether /etc/streamtogether/rehearsal.env
   sudo chmod 0640 /etc/streamtogether/rehearsal.env
   ```

3. **還原到演練庫**（root）：`sudo bash -c 'mysql --database=streamtogether_rehearsal_mr_20261210 < /var/lib/streamtogether/mysql-backups/streamtogether-portable-<時間>.sql'`
4. **演練遷移**（新版程式，演練帳號；`--apply` 用 `time` 計時）：

   ```bash
   cd "$STAGE"
   E=/etc/streamtogether/rehearsal.env
   sudo -u streamtogether "$PY" -m deploy.migrate_multiroom --env-file "$E" --check | tee /dev/stderr | summary
   sudo -u streamtogether "$PY" -m deploy.migrate_multiroom --env-file "$E" --dry-run --slug '<帳號>=<網址>'
   time sudo -u streamtogether "$PY" -m deploy.migrate_multiroom --env-file "$E" --apply --plan <plan> \
       --confirm-steps <pending_steps> --confirm-database streamtogether_rehearsal_mr_20261210 --slug '<帳號>=<網址>'
   ```

   - `--check` 應為 `migration_needed`，`pending_steps` 是 16 個步驟，`other_connections` 是 0。
   - `--dry-run` 的 `estimates` 要和各表筆數對得上，`custom_slugs` 是指定的網址。
   - `--apply` 之後的 `status` 是 `needs_grant`，`versions` 三個都是 `ready`。
5. **授權**（root）：

   ```bash
   sudo mysql -e "GRANT DELETE ON streamtogether_rehearsal_mr_20261210.channel_active_polls TO 'st_rehearsal'@'127.0.0.1';
   GRANT DELETE ON streamtogether_rehearsal_mr_20261210.channel_follows TO 'st_rehearsal'@'127.0.0.1';"
   ```

   再跑一次 `--check`，`status` 應為 `ready`。
6. **網站啟動檢查**：只建立 app、不對外開放，確認多房間與單房間都能在遷移過的庫上啟動：

   ```bash
   cd "$STAGE"
   sudo -u streamtogether "$PY" - <<'PY'
   import os
   from dotenv import dotenv_values
   os.environ.update({k: v for k, v in dotenv_values("/etc/streamtogether/rehearsal.env", interpolate=False).items() if v})
   os.environ.update(MULTIROOM_ENABLED="1", DEFAULT_CHANNEL_SLUG="<網址>", TURN_ENABLED="0")
   from app import create_app
   print("多房間啟動通過；頻道頁：", create_app().config["CHANNEL_PAGES_ENABLED"])
   os.environ["MULTIROOM_ENABLED"] = "0"
   print("單房間啟動通過：", not create_app().config["MULTIROOM_ENABLED"])
   PY
   ```

7. **舊版程式演練**（第 2 層退路）：
   1. 用 `/opt/streamtogether`（目前的正式版）以單房間啟動。
   2. 用舊版的資料層建立一個帳號，模擬換回舊版期間的寫入：

      ```bash
      cd /opt/streamtogether
      sudo -u streamtogether "$PY" - <<'PY'
      import os
      from dotenv import dotenv_values
      os.environ.update({k: v for k, v in dotenv_values("/etc/streamtogether/rehearsal.env", interpolate=False).items() if v})
      os.environ.update(MULTIROOM_ENABLED="0", TURN_ENABLED="0")
      from app import create_app
      store = create_app().extensions["db_store"]
      store.create_user("rehearsal_old_release", "rehearsal_old_release", "rehearsal-only-not-a-password-hash")
      print("舊版程式在遷移過的庫上以單房間啟動，並寫入一個沒有頻道的帳號。")
      PY
      ```

   3. 回到 `$STAGE` 跑 `--check`，應為 `needs_reconcile`。
   4. 跑 `--reconcile --plan <plan> --confirm-database streamtogether_rehearsal_mr_20261210`，之後應為 `ready`。
8. **紀錄**：輸出只有狀態、筆數與摘要，存到 VM 的私有目錄（600、root）。
   - 記下：`--apply` 的時間、各步驟結果、演練中遇到的問題。
   - 回報：只回報這些，不貼出輸出全文。
9. **收尾**（要另經同意）：刪除演練庫、`st_rehearsal` 帳號與 `/etc/streamtogether/rehearsal.env`。可改名還原的備份照備份規則保留。

### 20.3 正式切換（12/10 晚上，以中午的檢查點為準）

0. **事前（不停站）**：
   - 用 `package_release --production` 建立 PR #134 版本的 ZIP，上傳後核對 SHA-256，解到 `$STAGE`。
   - 在 `$STAGE` 跑一次 `--check`（唯讀，網站照常運作），記下筆數，`status` 應為 `migration_needed`。
   - 確認 Demo 主播的帳號與頻道網址。
1. **停站**：告知停播，`sudo systemctl stop streamtogether`，確認是 `inactive`。
2. **備份**（root）：
   - §11 的標準 mysqldump；
   - 20.2 第 1 步的可改名還原備份；
   - §12 的原始碼；
   - 環境檔：`sudo install -m 0600 -o root -g root /etc/streamtogether/streamtogether.env "/var/lib/streamtogether/config-backups/streamtogether.env.$(date -u +%Y%m%dT%H%M%SZ)"`。
3. **遷移**（新版程式、app 帳號）：

   ```bash
   cd "$STAGE"
   E=/etc/streamtogether/streamtogether.env
   sudo -u streamtogether "$PY" -m deploy.migrate_multiroom --env-file "$E" --check | tee /dev/stderr | summary
   sudo -u streamtogether "$PY" -m deploy.migrate_multiroom --env-file "$E" --dry-run --slug '<帳號>=<網址>'
   sudo -u streamtogether "$PY" -m deploy.migrate_multiroom --env-file "$E" --apply --plan <plan> \
       --confirm-steps <pending_steps> --confirm-database streamtogether --slug '<帳號>=<網址>'
   ```

4. **授權**（root；帳號與資料庫名稱以環境檔的 `MYSQL_USER`、`MYSQL_DATABASE` 為準）：

   ```bash
   sudo mysql -e "GRANT DELETE ON streamtogether.channel_active_polls TO 'streamtogether'@'127.0.0.1';
   GRANT DELETE ON streamtogether.channel_follows TO 'streamtogether'@'127.0.0.1';"
   ```

   再跑 `--check`，`status` 應為 `ready`。
5. **更新程式**：依 §12 的允許清單更新 `/opt/streamtogether`，跑 `pip check`。
6. **設定**（root；改之前已在第 2 步備份）：

   ```bash
   sudo "$PY" - <<'PY'
   from dotenv import set_key
   path = "/etc/streamtogether/streamtogether.env"
   set_key(path, "MULTIROOM_ENABLED", "1", quote_mode="never")
   set_key(path, "DEFAULT_CHANNEL_SLUG", "<Demo 主播的網址>", quote_mode="never")
   print("已設定 MULTIROOM_ENABLED 與 DEFAULT_CHANNEL_SLUG；未顯示其他設定。")
   PY
   sudo chown root:streamtogether /etc/streamtogether/streamtogether.env
   sudo chmod 0640 /etc/streamtogether/streamtogether.env
   sudo -u streamtogether "$PY" -m deploy.check_config --env-file /etc/streamtogether/streamtogether.env
   ```

7. **啟動**：`sudo systemctl start streamtogether`，`curl --fail http://127.0.0.1:5000/health`。
   - 看日誌：沒有「多房間（MySQL）尚未就緒」。
   - 在部署電腦跑 `node deploy/smoke.mjs --url https://<網域> --require-turn --channel <Demo 主播的網址>`。
8. **驗收**：兩位主播的人工驗收（`docs/MULTIROOM-MYSQL.md` 7.3），結果記到本文件「最新狀態」。

**停損規則**：第 3～6 步任何一步不通過，都不要設 `MULTIROOM_ENABLED=1`。

- 可以改用新版程式、`MULTIROOM_ENABLED=0` 啟動：新版在遷移一半的資料庫上照常以單房間運作。
- 也可以照 §12 換回舊版。

保留備份與工具輸出，再決定下一步。

### 20.4 退路（三層）

1. **改回單房間，不必還原資料庫**（約 1 秒中斷）：
   1. 先備份環境檔（同 20.3 第 2 步）。
   2. 用 `set_key` 把 `MULTIROOM_ENABLED` 改成 `0`，重新 `chown`、`chmod`，跑 `check_config`。
   3. 確認沒有人在直播，然後 `restart`，跑 smoke（不帶 `--channel`）。

   使用者會看到的變化：
   - 首頁回到一張直播卡片；
   - 頻道頁回 404，資料保留；
   - 單房間聊天室顯示全站最新 50 則；
   - 分享 QR 回到 `/watch`。

   之後再開多房間不必 `reconcile`：新版程式在單房間時，寫入的資料也帶頻道。
2. **換回舊版程式**：
   - 依 §12 換回上一份 release，`MULTIROOM_ENABLED` 必須是 0；舊版的 `check_config` 也只接受 0。
   - 舊版程式不帶頻道寫入，所以再開多房間前要：停站 → 新版 `--check`（應為 `needs_reconcile`）→ `--reconcile --plan <plan> --confirm-database streamtogether` → 設定 → 啟動。
   - 沒有跑 `reconcile` 時，網站會拒絕以多房間啟動。
3. **最壞情況：還原 mysqldump**（要另經同意）：
   - **適用時機**：只用在 `reconcile` 修不好的損壞。**備份之後的寫入都會遺失。**
   - **步驟**：
     1. 停站，另存一份目前狀態的 dump，供事後調查。
     2. root 把**可改名還原**的備份還原到新的資料庫，例如 `streamtogether_restore_<時間>`。
     3. 核對筆數，依 §7 授權 app 帳號。
     4. 備份環境檔，把 `MYSQL_DATABASE` 改成新庫。
     5. 換回與這份資料相容的 release，以單房間啟動。
   - **不要匯回目前的資料庫**：
     - 會留下不一致的結構：dump 裡有 `DROP TABLE IF EXISTS` 與 `SET FOREIGN_KEY_CHECKS=0`，基礎表會被重建，但新表與帳本還留著。
     - §11 的標準備份帶 `USE streamtogether`，會直接寫回正式庫。

### 20.5 驗證範圍

- **GitHub Actions**：PR #134 的 `mysql` job 用 `mysql:8.0.46`（和正式機同版）跑全部回歸。
  - 18 個多房間測試檔改在 MySQL 上跑。
  - 遷移工具的檢查、拒絕、中斷續跑、`--slug`、`reconcile`、啟動檢查、權限模型（DELETE 只開兩張表、不能建 trigger）、兩個頻道同時開投票，以及第 1、2 層退路，都有自動測試。
  - 測試帳號的權限和正式環境相同。
- **L12**：撰寫本節時沒有對 L12 或正式 MySQL 執行任何指令。2026/12/7 經授權執行了 20.2 的演練與 20.3 的切換，結果見「最新狀態」。
