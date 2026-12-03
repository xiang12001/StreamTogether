# 連線品質儀表板（#23）

主播後台的「連線品質」卡片：每位觀眾實際收到的品質，以及本場觀看人數與留言量的折線圖。

## 主播看到什麼
- 表格：每位觀眾一列（以「觀眾 1、2…」標示，不顯示帳號），延遲（RTT）、掉包率、接收位元率、解析度與 fps、直連或 TURN 中繼。約每 5 秒更新；延遲超過 300 ms 或掉包超過 5% 標成紅色；超過 15 秒沒有回報時標「等待回報」；觀眾離開時移除。
- 摘要：目前人數、本場峰值、本場留言數。
- 折線圖：每 15 秒一點，線是觀看人數，長條是這 15 秒的留言數。停播後全部清除。
- 連線路徑（#124）：
  - 表格的連線欄改成細分的路徑：直連（本機位址／公開位址）、TURN 中繼（UDP／TCP／TLS）。
  - 「連線數據」分頁另有「觀眾連線路徑」清單，每位觀眾一行，附來回時間。
  - 有觀眾經 TURN 中繼時，「連線數據」分頁的標籤出現黃色「TURN」，清單下方說明延遲會比較高；沒有人經 TURN 時收起。
  - 觀看頁「詳細統計資料」也有「連線路徑」，原本的「連線類型」不變。

## 做法
- 觀看頁沿用每秒一次的 `getStats`（`streamtogether:playback-stats` 事件），由 `static/js/stats-report.js` 每 5 次送一次 `stats:report`。掉包率是兩次回報之間影像與聲音合計的「掉的封包 ÷（掉的＋收到的）」。
- 伺服器 `connection_stats.py`：檢查欄位與範圍（多的欄位一律拒絕）、必須是已加入且與目前主播配對的觀看連線、同一場；每條連線 10 秒最多 3 次；只轉給本房目前的主播（`stats:viewer`），不含帳號 id。伺服器不保存回報。
  - `path`（#124）是可省略的欄位：local、public、direct、relay-udp、relay-tcp、relay-tls、relay、unknown，有帶才轉給主播。
  - 新版觀看頁會帶 `path`，舊版伺服器會拒絕這種回報，所以觀看頁與伺服器要一起部署。
  - 路徑分類在 `webrtc-common.js` 的 `pathCode()`：看目前選到的 candidate pair。host 算本機位址，srflx 算公開位址，prflx 依位址判斷；這一端用 relay 時，`relayProtocol` 就是連到 TURN 的方式。
- 主播端 `static/js/connection-dashboard.js`：表格與 SVG 圖表自繪，不用外部函式庫；人數沿用 `viewers:count`、留言量沿用 `danmaku:show`。
- `watch.js`、`broadcast.js` 各只加一行掛勾。

## 尚未人工驗收
- 觀眾從 Wi-Fi 切到手機網路時，該列的數字是否跟著變化；TURN 中繼要等 TURN 部署後才看得到。