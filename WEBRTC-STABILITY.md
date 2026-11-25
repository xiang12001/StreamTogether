# WebRTC signaling 穩健性（#20、#21）

分支 `fix/webrtc-signaling-robustness`（Draft PR #36）。這份說明給組員看：兩個問題的成因、改了什麼、新的限流數值、怎麼測，以及還沒人工驗收的項目。沒有改資料庫、不需要遷移，也沒有部署或連線 Azure／MySQL。

## 1. 主播訊號限流隨觀眾數放大（#20）

### 成因
- WebRTC 的 offer、answer、ICE candidate 都經過 `/webrtc` Socket.IO 轉送（`webrtc.py` 的 `relay`）。
- 多房間模式（`MULTIROOM_ENABLED=1`）下，`rooms.py` 的 `RoomSocketIO.LIMITS` 以「每條連線」計數：ICE 10 秒 120 次、offer 30 次。
- 主播只有一條連線，送給所有觀眾的訊號共用這份額度。開播時，等待中的觀眾會一次全部配對（`broadcast_start`），觀眾多時就超過上限：
  - 12 位觀眾 × 每人 11 個 ICE = 132 個，第 121 個起被回 `RATE_LIMITED`。
  - 31 位觀眾同時配對，第 31 個 offer 被拒。
- 被拒的訊號不會重送（`broadcast.js` 的 `signal()` 只顯示錯誤），那位觀眾就連不上。
- 單房間模式（`MULTIROOM_ENABLED=0`）則完全沒有這段限流。

### 修改
- `webrtc.py` 的 `relay`：先照舊驗證方向、配對、`stream_id`、`connection_id`，**通過之後**才以「這一對配對（`connection_id`）＋方向（主播→觀眾／觀眾→主播）＋事件」計數（`LiveRoom.allow_signal`）。
  - 被拒的訊號不計數，不會用掉真實配對的額度。
  - 驗證之前不建立任何以 `target_id` 為 key 的狀態，送一堆假的 target 也不會讓記憶體增長。
  - 限流紀錄 `LiveRoom.signal_times` 在 `remove_pair`（觀眾離開、`viewer:retry` 換新 `connection_id`）與 `stop`（停播、主播斷線、登出撤銷）時清除。
  - 時間使用 `LiveRoom.clock`（monotonic），測試可以換成假時鐘。
- `rooms.py`：多房間的外層每連線上限調高，只當整體防洗版；其他事件的上限不變。
- 單房間模式：沒有外層限流（維持現狀），但同樣套用每一對的上限。

### 新的限流數值（任意 10 秒內）
| 層級 | ICE | offer | answer | 適用 |
|---|---|---|---|---|
| 每一對、每個方向（`webrtc.SIGNAL_LIMITS`） | 120 | 30 | 30 | 單房間與多房間 |
| 每條連線的外層防洗版（`RoomSocketIO.LIMITS`） | 1200（原 120） | 120（原 30） | 120（原 30） | 只有多房間 |

- 外層數值的由來：每位觀眾配對約需 1 個 offer、約 15 個 ICE（host／srflx candidate 加上 end-of-candidates，依網卡數量而定），所以 ICE 1200 ÷ 15 約可承受 80 位觀眾同時開播。實際 candidate 數依電腦與網路而定，人工驗收時請觀察。
- 主播送給觀眾、觀眾送給主播各自計數；同一位觀眾送給主播的上限維持 10 秒 120 個 ICE。
- 超過上限時回 `{"ok": false, "code": "RATE_LIMITED", "error": "WebRTC 訊號太頻繁，請稍後再試。"}`，該則不轉發。

### 已知取捨
- 外層每連線防洗版從 ICE 120 調到 1200、offer／answer 從 30 調到 120，代價是單一連線在 10 秒內能送出的無效訊號上限也跟著提高。
- 這些訊號仍會在 `relay` 的配對驗證被拒絕，不轉發，也不占用任何一對的額度；但每一則都會短暫取得房間鎖（`live_room.lock`）。
- 主播連線的每則訊號原本就會在鎖內查一次登入（`publisher_authorization`），上限提高後，這類查詢的最多次數也跟著提高。格式錯誤的訊號在取得鎖之前就被拒絕，不受影響。
- 以目前的規模可以接受。日後如有需要，可以把主播與觀眾的外層上限分開：主播維持較高的上限；觀眾只有一個配對，外層上限可以改回與每一對相同的數值。

## 2. 單一 ICE candidate 失敗不讓整次協商失敗（#21）

### 成因
- `static/js/webrtc-common.js` 的 `PeerSession` 會先暫存 remote description 之前收到的 candidate，`setRemote` 時再逐一 `addIceCandidate`。
- 只要其中一個加入失敗，整個 `answerOffer`（觀眾）或 `applyAnswer`（主播）就失敗：觀眾不回 answer，`watch.js` 觸發重新連線。
- remote description 之後才到的 candidate 失敗，同樣會讓 `watch.js` 呼叫 `scheduleRetry`。

### 修改
- 新增 `PeerSession.addRemoteCandidate`：`setRemote` 與 `addCandidate` 都經由它加入 candidate。
  - 單一 candidate 失敗只略過，並把 `candidateFailures` 加 1；不拋錯，其餘 candidate 與協商照常進行。
  - `PeerSession` 已關閉時不加入；關閉途中的失敗是關閉造成的，不計數。
  - `setRemoteDescription`、`createAnswer` 本身的錯誤照舊拋出，原本的錯誤處理與重新連線流程不變。
- `watch.js`、`broadcast.js` 沒有修改：單一 candidate 失敗不再觸發觀眾端重新連線，也不再在主播頁顯示錯誤。如果連線真的建立不起來，仍由 `connectionState` 的 failed／disconnected 與 20 秒逾時的既有流程重新連線。
- 這是防禦性修正：真實環境下什麼情況會讓單一 candidate 失敗，目前還沒有實測。

## 3. 測試
### 命令（在 repo 根目錄）
```powershell
$env:STREAMTOGETHER_TEST_MYSQL = '0'
$env:MULTIROOM_ENABLED = '0'
.\.venv\Scripts\python.exe -m unittest discover -s tests -v
$files = Get-ChildItem tests -Filter *.mjs | ForEach-Object { "tests/$($_.Name)" }
node --test $files
# 只跑這次新增的測試
.\.venv\Scripts\python.exe -m unittest tests.test_webrtc_stability -v
node --test tests/test_webrtc_stability_client.mjs
```
`.venv` 與 `node` 的路徑依各自電腦而定；PATH 找不到時請改用完整路徑。

### 新增的測試
- `tests/test_webrtc_stability.py`（#20）：同一組 10 個情境在單房間與多房間各跑一次，另加 1 個多房間外層上限檢查，共 21 個。以假時鐘控制時間，不 sleep。涵蓋：
  - 12 位觀眾 × 11 個 ICE。
  - 31 位觀眾開播時的 offer。
  - 每一對的 ICE、offer、answer 上限，與滑動視窗。
  - 每一對、每個方向各自計數。
  - 未配對、過期或不存在的 target 被拒，限流紀錄不增長。
  - 觀眾離開、`viewer:retry`、停播、主播斷線時清除限流紀錄。
- `tests/test_webrtc_stability_client.mjs`（#21）：6 個 mock 測試。涵蓋：
  - 暫存 candidate 中間一個失敗（觀眾端與主播端）。
  - remote description 之後的 candidate 失敗。
  - SDP 本身失敗照舊拋錯。
  - 關閉之後不再加入。
  - 加入途中關閉。

### 結果（2026-11-24，Windows 11、Python 3.14.5、Node.js 26.13.1）
| 項目 | 測試數 | PASS | FAIL | ERROR | SKIP | TIMEOUT |
|---|---|---|---|---|---|---|
| Python 修改前（a7c16da） | 488 | 483 | 0 | 0 | 5 | 0 |
| Python 修改後 | 509 | 504 | 0 | 0 | 5 | 0 |
| JS 修改前（a7c16da，17 個檔案） | 297 | 297 | 0 | 0 | 0 | 0 |
| JS 修改後（18 個檔案） | 303 | 303 | 0 | 0 | 0 | 0 |

- Python 的 5 個 SKIP 是環境條件：3 個需要獨立的 MySQL 測試服務，2 個需要 Bash／Caddy 原生工具。修改前後相同。
- 新測試在修改前確實失敗：
  - Python 的 21 個中 10 FAIL、6 ERROR、5 通過。6 個 ERROR 是檢查新限流紀錄的守門測試；5 個通過的是修改前後都應成立的行為。
  - JS 的 6 個中 4 個失敗、2 個通過（守門測試）。
- 與 PR20 的相容性（把 PR20 分支的測試複製到暫存區執行，沒有修改 Codex 的檔案）：
  - `tests/test_multiroom_integration.py`：7／7 通過。
  - PR20 版本的 `tests/test_media_pages.mjs`、`tests/test_chat_client.mjs`：119／119 通過。
- 既有測試：沒有修改。

## 4. 尚未人工驗收
- 多房間模式，一位主播＋四位觀眾：
  1. 四位觀眾先開好觀看頁等待。
  2. 主播開播。
  3. 四位觀眾全部連上，影像與聲音正常，主播頁沒有出現 `RATE_LIMITED` 的錯誤訊息。
- 真實瀏覽器中單一 ICE candidate 失敗的情境：無法以一般操作重現；只需確認一般開播、觀看、重新連線都不受影響。
- 模擬測試不能取代實體 Camera／Voice、重連與跨網路驗收。

## 5. 下一步：主播短暫斷線無感恢復（#22）
- 只有設計，尚未實作。設計草案（待審查）在 #22 的留言：<https://github.com/xiang12001/StreamTogether/issues/22#issuecomment-7132199878>。
- 重點：只有網路層的斷線（`transport close`、`transport error`、`ping timeout`）才進入 20 秒寬限；主動斷線、按停止、登出撤銷都照舊立即停播。
- `broadcast:resume`、`stream:state` 的新欄位等事件說明，等設計審查通過、PR20 合併後，再與 README 的維護者協調更新事件表。
