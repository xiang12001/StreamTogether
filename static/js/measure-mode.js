/** 延遲量測模式（#124；LOW-LATENCY.md、DEMO-LATENCY.md）：給助教用碼表量「鏡頭前 → 觀眾螢幕」時使用。
 *
 * 主播後台一鍵開關（預設關，不記住；停播時自動還原）：
 * - 直接送鏡頭：暫時關閉需要畫面合成的效果（濾鏡、AR 禮物、音樂頻譜、分享螢幕時的鏡頭小視窗），
 *   記住原本的狀態，關閉量測模式時還原。連麥與分享螢幕不會自動結束，只提示。
 * - 擷取：改成 MEASURE_CAPTURE（720p／30 fps，實驗結果見 docs/reports/latency-final-report.md）；鏡頭不支援時瀏覽器用最接近的格式，
 *   畫面上顯示實際拿到的解析度與幀率。不改「直播延遲」記住的選擇。
 * - 聲音：演出模式（關降噪與自動增益、Opus 每包 10 ms）；暫停背景音樂、麥克風音量 100%，聲音直接送麥克風、不經混音器。
 * - 影像：鏡頭改成保持解析度（latency-mode.js 的 MEASURE_DEGRADATION_PREFERENCE），頻寬或編碼器不夠時降幀率、不換解析度，
 *   觀眾端不會因為換解析度而凍結。開關時立即重新套用到每位觀眾，不必重新連線。
 * - 需要重新協商才生效的設定（Opus 每包 10 ms）只影響新的連線：主播按「讓觀眾重新連線以套用」才通知觀眾
 *   （measure:reconnect，觀眾畫面中斷約 1～2 秒），不會自動重連。
 * 觀看頁：主播開啟時（stream:state 的 measure_mode）切到精簡顯示——關環境光、隱藏應援棒、禮物特效改用簡易、
 * 控制列加快淡出、播放緩衝 0；關閉時還原成觀眾自己的設定，不改寫 localStorage 的偏好。兩邊都顯示「延遲量測模式」。
 *
 * broadcast.js、watch.js 只經 globalThis.StreamTogetherMeasure 使用（optional chaining）；沒載入時行為與原本完全相同。
 */
import { request } from "./webrtc-common.js";

// 量測模式的擷取（實驗 1，docs/reports/latency-final-report.md 3.1）：720p／30 fps。合成畫面、1 位觀眾時 41.0 ms，
// 540p60 48.9 ms、720p60 56.9 ms（60 fps 時觀眾端的接收緩衝比較大）。鏡頭不支援時瀏覽器給最接近的格式，畫面上顯示實際幀率。
// RTP playout-delay（實驗 2）不採用：網頁無法讓送出端設定 min／max。
export const MEASURE_CAPTURE = Object.freeze({ width: 1280, height: 720, fps: 30 });
// 聲音：演出模式關降噪與自動增益；回音消除維持開啟（實驗 3，報告 3.3：關掉只少約 0.1 ms，主播沒戴耳機時才不會有回音）。
export const MEASURE_ECHO_CANCELLATION = true;
// 觀看頁控制列：一般 3 秒（watch-ui.js 的 IDLE_DELAY_MS）、量測模式 1 秒淡出。
export const DEFAULT_IDLE_DELAY_MS = 3000;
export const MEASURE_IDLE_DELAY_MS = 1000;
// 實際幀率：每 2 秒算一次預覽鏡頭的影格數；低於設定的 90% 時提醒（光線不足時鏡頭會自動降幀）。
export const FPS_WINDOW_MS = 2000;
export const LOW_FPS_RATIO = 0.9;

/** 改勾選框並觸發 change（和使用者點選相同的流程）；沒有改變時不觸發。 */
export function setChecked(input, checked) {
  if (!input || !!input.checked === !!checked) return false;
  input.checked = !!checked;
  input.dispatchEvent?.(new Event("change", { bubbles: true }));
  return true;
}

/** 改滑桿並觸發 input；沒有改變時不觸發。 */
export function setRange(input, value) {
  if (!input || value === null || value === undefined || String(input.value) === String(value)) return false;
  input.value = String(value);
  input.dispatchEvent?.(new Event("input", { bubbles: true }));
  return true;
}

/** 實際拿到的格式與幀率的說明；measured 是預覽量到的每秒影格數（還沒量到時是 null）。 */
export function captureText(settings, measured, target = MEASURE_CAPTURE) {
  const width = Number(settings?.width) || null;
  const height = Number(settings?.height) || null;
  const configured = Number(settings?.frameRate) || null;
  const parts = [];
  if (width && height) parts.push(`${width}×${height}`);
  if (configured) parts.push(`鏡頭設定 ${Math.round(configured)} fps`);
  if (Number.isFinite(measured)) parts.push(`實際約 ${Math.round(measured)} fps`);
  if (!parts.length) return "";
  let text = `擷取：${parts.join("，")}。`;
  if (configured && configured < target.fps - 1) {
    text += `鏡頭不支援 ${target.fps} fps，已用最接近的 ${Math.round(configured)} fps。`;
  } else if (Number.isFinite(measured) && configured && measured < configured * LOW_FPS_RATIO) {
    text += "實際幀率比設定低：可能是光線不足（鏡頭會自動降幀），請打光後再量。";
  }
  return text;
}

/** 量測時仍需要合成或混音的情況（只提示，不自動結束）。 */
export function pendingNotes({ cohost = false, sharing = false, echoOff = false } = {}) {
  const notes = [];
  if (cohost) notes.push("連麥中：畫面與聲音仍要合成，量延遲前請先結束連麥。");
  if (sharing) notes.push("分享螢幕中：送出的是螢幕畫面；要量鏡頭請先切回鏡頭。");
  if (echoOff) notes.push("回音消除已關閉：主播請戴耳機，避免觀眾聽到回音。");
  return notes;
}

// ===== 主播後台 =====
export class MeasureModeHost {
  constructor(elements, {
    send = request, doc = globalThis.document,
    setTimer = (callback, delay) => globalThis.setTimeout(callback, delay), clearTimer = (id) => globalThis.clearTimeout(id),
    now = () => globalThis.performance?.now?.() ?? Date.now(),
  } = {}) {
    this.el = elements;
    this.send = send;
    this.doc = doc;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.now = now;
    this.host = null;
    this.on = false;
    this.pending = false;
    this.saved = null;
    this.message = "";
    this.reconnectMessage = "";
    this.measured = null;
    this.frames = 0;
    this.windowStart = null;
    this.timer = null;
    this.frameVideo = null;
    this.frameHandle = null;
    elements.toggle?.addEventListener?.("click", () => { void (this.on ? this.disable() : this.enable()); });
    elements.reconnect?.addEventListener?.("click", () => { void this.reconnectViewers(); });
    this.render();
  }

  // broadcast.js 提供：socket、live()（自己的 stream_id 或 null）、busy()、camera()（鏡頭軌）、preview（鏡頭預覽 <video>）、
  // filter { original, current(), select(code)（直播中切換）, set(code)（停播後只記回選擇） }、screenPip（鏡頭小視窗勾選框）、micVolume（麥克風音量滑桿）、
  // music { playing(), toggle() }、cohost()、sharing()。
  attach(host) {
    this.host = host;
    this.sync();
  }

  live() {
    return this.host?.live?.() ?? null;
  }

  // broadcast.js 每次更新按鈕時呼叫：停播後（伺服器已清除狀態）把效果還原。
  sync() {
    if (this.on && !this.pending && !this.live()) void this.restore();
    this.render();
  }

  visualizer() {
    return this.doc?.getElementById?.("music-visualizer") ?? null;
  }

  snapshot() {
    const host = this.host;
    const performance = globalThis.StreamTogetherPerformance;
    return {
      filter: host?.filter?.current?.() ?? null,
      ar: false,
      visualizer: !!this.visualizer()?.checked,
      screenPip: !!host?.screenPip?.checked,
      music: !!host?.music?.playing?.(),
      micVolume: host?.micVolume ? String(host.micVolume.value) : null,
      performance: performance ? { performance: !!performance.performance, echoCancellation: performance.echoCancellation !== false } : null,
    };
  }

  async enable() {
    const streamId = this.live();
    if (this.on || this.pending || !streamId || this.host?.busy?.()) return;
    this.pending = true;
    this.message = "";
    this.reconnectMessage = "";
    this.render();
    try {
      await this.send(this.host.socket, "measure:state", { stream_id: streamId, enabled: true });
    } catch (failure) {
      this.pending = false;
      this.message = failure?.message || "延遲量測模式開啟失敗，請稍後再試。";
      this.render();
      return;
    }
    this.saved = this.snapshot();
    this.on = true;
    try {
      await this.apply();
      this.message = "已開啟：直接送鏡頭、最快的擷取、聲音不經混音器。已連上的觀眾要按下方按鈕才會套用 Opus 每包 10 ms。";
    } finally {
      this.pending = false;
      this.render();
    }
  }

  async apply() {
    const host = this.host;
    const saved = this.saved;
    // 畫面：濾鏡回到原始、AR 暫停（不改偏好）、頻譜與鏡頭小視窗取消勾選。
    if (host?.filter && saved.filter !== null && saved.filter !== host.filter.original) await host.filter.select(host.filter.original);
    saved.ar = !!globalThis.StreamTogetherArGifts?.suspend?.();
    setChecked(this.visualizer(), false);
    setChecked(host?.screenPip, false);
    // 聲音：暫停背景音樂、麥克風音量 100%（不需要混音時直接送麥克風），演出模式。
    if (saved.music && host?.music?.playing?.()) host.music.toggle();
    setRange(host?.micVolume, "100");
    const performance = globalThis.StreamTogetherPerformance;
    if (performance && (!performance.performance || performance.echoCancellation !== MEASURE_ECHO_CANCELLATION)) {
      await performance.change?.({ performance: true, echoCancellation: MEASURE_ECHO_CANCELLATION });
    }
    // 擷取：最快的設定（不改記住的選擇）。
    await globalThis.StreamTogetherLatencyMode?.setMeasure?.(MEASURE_CAPTURE);
    this.startCounting();
  }

  async disable() {
    if (!this.on || this.pending) return;
    const streamId = this.live();
    this.pending = true;
    this.render();
    if (streamId) {
      try {
        await this.send(this.host.socket, "measure:state", { stream_id: streamId, enabled: false });
      } catch (failure) {
        this.pending = false;
        this.message = failure?.message || "延遲量測模式關閉失敗，請稍後再試。";
        this.render();
        return;
      }
    }
    await this.restore();
  }

  // 還原開啟前的狀態（順序和開啟時相反）；停播時也會呼叫（不必通知伺服器）。
  async restore() {
    const saved = this.saved;
    const host = this.host;
    this.stopCounting();
    this.pending = true;
    try {
      await globalThis.StreamTogetherLatencyMode?.setMeasure?.(null);
      const performance = globalThis.StreamTogetherPerformance;
      if (saved?.performance && performance
        && (performance.performance !== saved.performance.performance || performance.echoCancellation !== saved.performance.echoCancellation)) {
        await performance.change?.(saved.performance);
      }
      if (saved) {
        setRange(host?.micVolume, saved.micVolume);
        if (saved.music && this.live() && !host?.music?.playing?.()) host.music.toggle();
        setChecked(host?.screenPip, saved.screenPip);
        setChecked(this.visualizer(), saved.visualizer);
        if (saved.ar) globalThis.StreamTogetherArGifts?.resume?.();
        // 直播中照一般流程切換；已停播時只記回選擇（下一場開播時套用）。
        if (host?.filter && saved.filter !== null && saved.filter !== host.filter.current?.()) {
          if (this.live()) await host.filter.select(saved.filter);
          else host.filter.set?.(saved.filter);
        }
      }
    } finally {
      this.on = false;
      this.saved = null;
      this.pending = false;
      this.message = this.live() ? "已關閉延遲量測模式，效果與設定已還原。" : "";
      this.reconnectMessage = "";
      this.render();
    }
  }

  async reconnectViewers() {
    const streamId = this.live();
    if (!streamId || this.pending) return;
    this.reconnectMessage = "";
    if (this.el.reconnect) this.el.reconnect.disabled = true;
    try {
      const result = await this.send(this.host.socket, "measure:reconnect", { stream_id: streamId });
      const count = Number.isInteger(result?.viewers) ? result.viewers : 0;
      this.reconnectMessage = count
        ? `已請 ${count} 位觀眾重新連線；觀眾畫面會中斷約 1～2 秒，連上後就套用目前的設定。`
        : "目前沒有觀眾；之後連上的觀眾會直接套用目前的設定。";
    } catch (failure) {
      this.reconnectMessage = failure?.message || "無法讓觀眾重新連線，請稍後再試。";
    } finally {
      this.render();
    }
  }

  // 實際幀率：數預覽鏡頭的影格（requestVideoFrameCallback；不支援時不顯示「實際約」）。
  startCounting() {
    this.stopCounting();
    const video = this.host?.preview;
    if (typeof video?.requestVideoFrameCallback !== "function") {
      this.updateCapture();
      return;
    }
    this.frameVideo = video;
    this.frames = 0;
    this.windowStart = this.now();
    const onFrame = () => {
      if (this.frameVideo !== video) return;
      this.frames += 1;
      this.frameHandle = video.requestVideoFrameCallback(onFrame);
    };
    this.frameHandle = video.requestVideoFrameCallback(onFrame);
    this.timer = this.setTimer(() => this.tick(), FPS_WINDOW_MS);
    this.updateCapture();
  }

  tick() {
    const now = this.now();
    const elapsed = now - this.windowStart;
    if (elapsed > 0) this.measured = (this.frames * 1000) / elapsed;
    this.frames = 0;
    this.windowStart = now;
    this.updateCapture();
    this.timer = this.on ? this.setTimer(() => this.tick(), FPS_WINDOW_MS) : null;
  }

  stopCounting() {
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
    if (this.frameVideo && this.frameHandle !== null) this.frameVideo.cancelVideoFrameCallback?.(this.frameHandle);
    this.frameVideo = null;
    this.frameHandle = null;
    this.measured = null;
  }

  updateCapture() {
    const capture = this.el.capture;
    if (!capture) return;
    const text = this.on ? captureText(this.host?.camera?.()?.getSettings?.(), this.measured) : "";
    if (capture.textContent !== text) capture.textContent = text;
    capture.hidden = !text;
  }

  render() {
    const { toggle, status, reconnect, reconnectStatus, badge, notes } = this.el;
    const live = !!this.live();
    if (toggle) {
      toggle.disabled = this.pending || !live || !!this.host?.busy?.();
      toggle.textContent = this.pending ? "切換中…" : this.on ? "延遲量測模式：開" : "延遲量測模式：關";
      toggle.setAttribute?.("aria-pressed", String(this.on));
    }
    if (badge) badge.hidden = !this.on;
    const text = this.message || (live ? "" : "開播後可開啟；量完記得關閉，再展示特效。");
    if (status && status.textContent !== text) status.textContent = text;
    if (reconnect) reconnect.disabled = !live || this.pending;
    if (reconnectStatus && reconnectStatus.textContent !== this.reconnectMessage) reconnectStatus.textContent = this.reconnectMessage;
    if (notes) {
      const list = this.on ? pendingNotes({
        cohost: !!this.host?.cohost?.(), sharing: !!this.host?.sharing?.(), echoOff: MEASURE_ECHO_CANCELLATION === false,
      }) : [];
      const joined = list.join("\n");
      if (notes.dataset?.text !== joined) {
        notes.replaceChildren?.(...list.map((line) => {
          const item = this.doc.createElement("li");
          item.textContent = line;
          return item;
        }));
        if (notes.dataset) notes.dataset.text = joined;
      }
      notes.hidden = !list.length;
    }
    this.updateCapture();
  }
}

// ===== 觀看頁 =====
export class MeasureModeViewer {
  constructor({ badge = null, retry = null } = {}) {
    this.badge = badge;
    this.retry = retry;
    this.on = false;
    this.streamId = null;
  }

  // watch.js 提供 socket：主播按「讓觀眾重新連線以套用」時，伺服器送 measure:reconnect。
  attach({ socket } = {}) {
    socket?.on?.("measure:reconnect", (data) => this.reconnect(data));
  }

  // watch.js 收到 stream:state 時呼叫。
  state(state) {
    const live = state?.live === true;
    this.streamId = live ? state.stream_id ?? null : null;
    const next = live && state?.measure_mode === true;
    if (next === this.on) return;
    this.on = next;
    this.apply(next);
  }

  // 精簡顯示：每個模組只有暫時的開關，不改寫觀眾自己的偏好；沒載入的模組不動作。
  apply(on) {
    globalThis.StreamTogetherAmbientLight?.setSuspended?.(on);
    globalThis.StreamTogetherCrowd?.controller?.setMeasure?.(on);
    globalThis.StreamTogetherGiftFx?.setMeasure?.(on);
    globalThis.StreamTogetherIdleControls?.setDelay?.(on ? MEASURE_IDLE_DELAY_MS : DEFAULT_IDLE_DELAY_MS);
    globalThis.StreamTogetherLatencyMode?.setMeasure?.(on);
    if (this.badge) this.badge.hidden = !on;
  }

  // 和觀看頁的「重新連線」相同（重新協商新的連線）；只接受目前這一場。
  reconnect(data) {
    if (!this.streamId || data?.stream_id !== this.streamId) return false;
    if (!this.retry || this.retry.disabled) return false;
    this.retry.click();
    return true;
  }
}

export function initMeasureMode(doc = globalThis.document, options = {}) {
  const toggle = doc?.getElementById?.("measure-toggle");
  if (toggle) {
    globalThis.StreamTogetherMeasure = new MeasureModeHost({
      toggle, status: doc.getElementById("measure-status"), capture: doc.getElementById("measure-capture"),
      notes: doc.getElementById("measure-notes"), reconnect: doc.getElementById("measure-reconnect"),
      reconnectStatus: doc.getElementById("measure-reconnect-status"), badge: doc.getElementById("measure-badge"),
    }, { doc, ...options });
    return globalThis.StreamTogetherMeasure;
  }
  if (doc?.getElementById?.("watch-page")) {
    const viewer = new MeasureModeViewer({
      badge: doc.getElementById("measure-badge"), retry: doc.getElementById("retry-watch"),
    });
    globalThis.StreamTogetherMeasure = viewer;
    // 精簡顯示用到的模組在頁面載入完成前都已執行；萬一狀態比它們先到，載入完成時再套用一次。
    globalThis.addEventListener?.("load", () => { if (viewer.on) viewer.apply(true); }, { once: true });
    return viewer;
  }
  return null;
}

initMeasureMode(globalThis.document);
