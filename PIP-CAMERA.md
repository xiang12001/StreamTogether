# 鏡頭小視窗（#43）

分享螢幕時，主播的鏡頭疊在螢幕畫面上。

## 1. 行為

- **顯示我的鏡頭**（`#screen-pip`）：分享中可隨時開關；關閉攝影機時也會隱藏，螢幕照常送出。
- **預設**：長方形、直角、沒有外框也沒有陰影，維持鏡頭原本比例（一般 16:9），不裁成正方形或圓形。放在右下角。
- **大小**：小、中、大，寬度占畫面寬度的 20%、28%、36%（預設小）。直立鏡頭太高時等比縮小，一定留在畫面邊距內。
- **形狀**：長方形（預設）或圓形；圓形取鏡頭中央的正方形，同樣沒有外框。
- **位置**：在主播的預覽畫面上用滑鼠或觸控直接拖曳；另有左上、右上、左下、右下四個按鈕，鍵盤也能用。
- 設定記在這個瀏覽器的 `localStorage`（`streamtogether.pip`）；被封鎖時用預設，照常使用。
- 分享中改大小、形狀、位置只改 canvas 的繪製參數，送出的是同一條軌道：觀眾不會斷線，也不重新協商。

觀眾看到的是合成後的畫面，位置和主播的預覽相同。伺服器與 Socket.IO 事件沒有改。

## 2. 程式

- `static/js/studio-effects.js`：`pipLayout`（回傳長方形的 x、y、width、height）、`normalizePip`、`FilterPipeline.setPip`、`drawOverlay`（不再描邊）。
- `static/js/pip.js`：設定、按鈕、拖曳與座標換算。拖曳時把預覽元素的座標換成 canvas 座標，考慮 `object-fit: contain` 的黑邊。
- `broadcast.js` 只經 `globalThis.StreamTogetherPip` 使用；沒載入 `pip.js` 時沿用右下角的圓形小視窗（`fallbackPipLayout`，`tests/test_media_pages.mjs` 以這個情況測試）。
- 位置以 0～1 的比例儲存：0 靠左／上，1 靠右／下，所以換了螢幕解析度仍在相同的相對位置。
- 拖曳用的把手（`#pip-handle`）蓋在小視窗上，平常看不見，不會畫進送出的畫面。

## 3. 測試與驗收

測試在 `tests/test_pip_client.mjs`。人工驗收步驟寫在 PR。

真實螢幕分享、觸控裝置拖曳、Safari、Firefox 尚未驗收。
