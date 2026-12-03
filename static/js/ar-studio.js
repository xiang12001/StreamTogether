/**
 * AR 禮物特效的主播頁掛勾（AR-GIFTS.md，#108）。broadcast.js 經 globalThis.StreamTogetherArGifts 使用：
 * - attach({ socket, live, usable, sync, track, sessions })：live() 是目前場次，usable() 是畫面來源是不是「鏡頭」，
 *   sync() 是 broadcast.js 的 syncVideo（開關 AR 時經同一套濾鏡切換流程換到／離開 canvas，不另外 replaceTrack）。
 * - layer()：AR 開著、載入完成、來源是鏡頭時回傳 FilterPipeline.setAugment 用的物件，否則 null。
 * - sync()：broadcast.js 的控制項更新時呼叫，重新判斷來源與場次。
 * - canvasFailed()：canvas 無法送出時自動關閉 AR。
 *
 * 「AR 禮物：開／關」預設關，偏好存 localStorage（ar-gifts.js）。開啟（或頁面載入時偏好是開）就預先載入 MediaPipe、
 * 模型與禮物圖片；載入失敗自動關閉並顯示原因。播放中每幀處理時間或送出的格數超出門檻時自動關閉，這一個分頁記住
 * （sessionStorage，不寫進 localStorage），主播再按一次就重新開啟。
 * 「預覽特效」的 AR 選項只在這一頁播放：不扣款、不送任何事件。偵測結果只留在記憶體，不送出、不寫日誌。
 */
import {
  AR_DISABLE_REASONS, ArShowQueue, FaceDetectionClient, FaceTracker, FrameTimeGuard, RateGuard, facePose, loadArPreference,
  outboundLimitation, storeArPreference,
} from "./ar-gifts.js";
import { createArSprites, drawArShow } from "./ar-render.js";

export const AR_LABELS = Object.freeze({ on: "AR 禮物：開", off: "AR 禮物：關", loading: "AR 禮物：載入中…" });
export const AR_SESSION_KEY = "streamtogether.arfx.disabled";
// 每秒取樣一次送出的格數與編碼限制；開啟後先等 2 秒（切到 canvas 軌、編碼器穩定）才開始判斷。
export const AR_SAMPLE_MS = 1000;
export const AR_SETTLE_MS = 2000;
// arfx:state 被限流時，等這麼久再送最新的狀態。
export const AR_STATE_RETRY_MS = 6000;
export const PREVIEW_PREFIX = "ar-";
const PREVIEW_HINT = "AR 預覽要先開啟 AR 禮物，並在開播後使用（畫面來源是鏡頭）。";
// 延遲量測模式（measure-mode.js）暫停 AR 時的原因：不寫進分頁紀錄（AR_DISABLE_REASONS 沒有這個值）。
export const MEASURE_REASON = "measure";

function defaultNow() {
  return globalThis.performance?.now?.() ?? Date.now();
}

function storageOf(name) {
  try {
    return globalThis[name] ?? null;
  } catch {
    return null;
  }
}

function newWindow() {
  return { frames: 0, total: 0, max: 0, arFrames: 0, arTotal: 0, arMax: 0, secondStart: null, secondTotal: 0, secondFrames: 0, worstSecond: 0 };
}

function defaultCreateWorker() {
  return new Worker(new URL("./ar-worker.js", import.meta.url), { type: "module" });
}

// 頁面 load 之後閒置時（和 gift-fx.js 的暖機相同；沒有 requestIdleCallback 時等 1.5 秒）。
function defaultScheduleIdle(callback, win = globalThis) {
  const run = () => (typeof win.requestIdleCallback === "function"
    ? win.requestIdleCallback(callback, { timeout: 5000 })
    : win.setTimeout(callback, 1500));
  if (win.document?.readyState === "complete") run();
  else win.addEventListener?.("load", run, { once: true });
}

/**
 * 鏡頭實際送來的累計格數：優先用 MediaStreamTrack.stats.totalFrames（Chrome），沒有時回傳 null。
 * 用鏡頭自己的格數當基準：光線不足時鏡頭本身變慢，畫出的格數一起降，不會誤判成 AR 太慢。
 */
export function sourceFrames(track) {
  try {
    const total = track?.stats?.totalFrames;
    return Number.isFinite(total) ? total : null;
  } catch {
    return null;
  }
}

export class ArStudio {
  constructor({
    doc = globalThis.document, socket = null, live = () => null, usable = () => true, sync = () => {}, track = () => null,
    sessions = () => [], storage = storageOf("localStorage"), session = storageOf("sessionStorage"), now = defaultNow,
    createWorker = defaultCreateWorker, loadSprites = () => createArSprites({ doc }), random = Math.random,
    scheduleIdle = (callback) => defaultScheduleIdle(callback),
    setInterval: startInterval = (callback, ms) => globalThis.setInterval(callback, ms),
    clearInterval: stopInterval = (id) => globalThis.clearInterval(id),
    setTimeout: startTimeout = (callback, ms) => globalThis.setTimeout(callback, ms),
  } = {}) {
    Object.assign(this, { doc, socket, live, usable, track, sessions, storage, session, now, createWorker, loadSprites, random });
    this.syncVideo = sync;
    this.startInterval = startInterval;
    this.stopInterval = stopInterval;
    this.startTimeout = startTimeout;
    this.toggle = doc?.getElementById?.("ar-toggle") ?? null;
    this.status = doc?.getElementById?.("ar-status") ?? null;
    this.previewSelect = doc?.getElementById?.("gift-preview") ?? null;
    this.previewGroup = doc?.getElementById?.("ar-preview-options") ?? null;
    this.queue = new ArShowQueue({ now });
    this.tracker = new FaceTracker();
    this.frameGuard = new FrameTimeGuard();
    this.rateGuard = new RateGuard();
    this.client = null;
    this.sprites = null;
    this.showState = new WeakMap();
    this.state = "off";
    this.reason = null;
    this.loadToken = 0;
    this.effective = false;
    this.sampler = null;
    this.sample = null;
    this.drawn = 0;
    this.arTime = { frames: 0, total: 0, max: 0 };
    this.frameTime = { frames: 0, total: 0, max: 0 };
    // 量測用的區段統計（measure() 取用後歸零）：每格處理時間、AR 本身的時間、最差一秒的平均。
    this.window = newWindow();
    this.sent = { stream: null, enabled: false };
    this.retryTimer = null;
    this.augment = Object.freeze({
      draw: (context, width, height, info) => this.draw(context, width, height, info),
      measured: (ms) => this.measured(ms),
    });
    // 這個分頁自動關閉過：重新整理也先不開（偏好不變），主播再按一次才開。
    const disabled = this.readSessionReason();
    this.enabled = loadArPreference(storage) && !disabled;
    if (disabled) this.reason = disabled;
    this.toggle?.addEventListener?.("click", () => (this.enabled ? this.disable() : this.enable()));
    // 「預覽特效」的 AR 選項：在選單的父層用 capture 先處理，gift-fx 看不到 ar- 開頭的值。
    this.previewSelect?.parentElement?.addEventListener?.("change", (event) => this.previewChanged(event), true);
    socket?.on?.("gift:show", (data) => this.gift(data));
    this.render();
    // 禮物圖片與 2D 繪製的暖機約 0.5 秒（AR-GIFTS.md 的量測）：直播中第一次開 AR 時才做，送出的畫面會停一下，
    // 所以 AR 關著也在頁面載入後閒置時先做好（開播前；不下載 MediaPipe）。偏好是開時直接載入全部。
    if (this.enabled) this.load();
    else scheduleIdle(() => { this.prepareSprites().catch(() => {}); });
  }

  /** 禮物圖片（含 2D 暖機）：只做一次，閒置時的預先準備與開啟 AR 共用同一個結果。失敗時下次再試。 */
  prepareSprites() {
    this.spritesLoading ??= Promise.resolve().then(() => this.loadSprites()).then((sprites) => {
      this.sprites = sprites;
      return sprites;
    }, (failure) => {
      this.spritesLoading = null;
      throw failure;
    });
    return this.spritesLoading;
  }

  readSessionReason() {
    try {
      const value = this.session?.getItem?.(AR_SESSION_KEY);
      return value && Object.hasOwn(AR_DISABLE_REASONS, value) ? value : null;
    } catch {
      return null;
    }
  }

  writeSessionReason(reason) {
    try {
      if (reason) this.session?.setItem?.(AR_SESSION_KEY, reason);
      else this.session?.removeItem?.(AR_SESSION_KEY);
    } catch {
      // sessionStorage 不能用時只影響「重新整理後要不要先關著」。
    }
  }

  enable() {
    this.enabled = true;
    this.reason = null;
    this.writeSessionReason(null);
    storeArPreference(true, this.storage);
    this.load();
    this.render();
  }

  /** 主播手動關閉：存偏好；auto 是自動關閉的原因（不改偏好，這個分頁記住）。
   *  remember 為 false 時（延遲量測模式的暫停）偏好與分頁紀錄都不動，結束後由 resume() 開回來。 */
  disable(auto = null, { remember = true } = {}) {
    this.enabled = false;
    this.reason = auto;
    if (remember && auto) this.writeSessionReason(auto);
    else if (remember) storeArPreference(false, this.storage);
    this.loadToken += 1;
    this.client?.stop();
    this.client = null;
    this.state = "off";
    this.queue.clear();
    this.tracker.reset();
    this.stopSampling();
    this.render();
    this.refresh();
  }

  /** 延遲量測模式（measure-mode.js）：暫時關閉 AR（不改偏好）；回傳原本是否開著。 */
  suspend() {
    if (!this.enabled) return false;
    this.disable(MEASURE_REASON, { remember: false });
    return true;
  }

  /** 量測模式結束：開回 AR（原本就開著，偏好不變）。 */
  resume() {
    if (this.enabled) return;
    this.enable();
  }

  /** 預先載入偵測（工作執行緒＋模型）與禮物圖片；兩個都好了才算可用。失敗就自動關閉並顯示原因。 */
  load() {
    if (this.state === "loading" || this.state === "ready") return;
    const token = ++this.loadToken;
    this.state = "loading";
    this.tracker.reset();
    this.client = new FaceDetectionClient({
      createWorker: this.createWorker, now: this.now,
      onResult: (faces, time) => this.tracker.observe(faces, time),
      onFailure: () => { if (token === this.loadToken) this.disable("worker"); },
    });
    Promise.all([this.client.start(), this.prepareSprites()]).then(() => {
      if (token !== this.loadToken) return;
      this.state = "ready";
      this.render();
      this.refresh();
    }, () => {
      if (token === this.loadToken) this.disable("load");
    });
    this.render();
  }

  get ready() {
    return this.enabled && this.state === "ready";
  }

  /** broadcast.js 的 syncVideo 呼叫：要畫 AR 時回傳 FilterPipeline 的 augment，否則 null。 */
  layer() {
    return this.ready && this.usableNow() ? this.augment : null;
  }

  usableNow() {
    try {
      return !!this.usable();
    } catch {
      return false;
    }
  }

  liveNow() {
    try {
      return this.live() ?? null;
    } catch {
      return null;
    }
  }

  /** 控制項更新時呼叫：AR 是否真的畫在送出的畫面（開著、載入完成、鏡頭、直播中）改變時重新同步。 */
  refresh() {
    const effective = this.ready && this.usableNow() && !!this.liveNow();
    if (effective !== this.effective) {
      this.effective = effective;
      if (effective) this.startSampling();
      else this.stopSampling();
      this.syncVideo();
      // 本機預覽上的禮物特效（gift-fx.js）也改成精簡演出，避免和畫面裡的 AR 重複；主播自己按的 3D 預覽不受影響。
      globalThis.StreamTogetherGiftFx?.setArEffects?.(effective);
    }
    this.emitState();
    this.render();
  }

  /** 告訴伺服器（觀眾端據此改成精簡演出）；同一場同一個狀態不重送，被限流時稍後送最新的。 */
  emitState() {
    const stream = this.liveNow();
    const enabled = this.effective;
    if (!stream || !this.socket?.emit) {
      if (!stream) this.sent = { stream: null, enabled: false };
      return;
    }
    if (this.sent.stream === stream && this.sent.enabled === enabled) return;
    this.sent = { stream, enabled };
    this.socket.emit("arfx:state", { stream_id: stream, enabled }, (reply) => {
      if (reply?.ok !== false || this.retryTimer !== null) return;
      // 被拒絕（例如限流）：之後重送目前的狀態。
      this.sent = { stream: null, enabled: false };
      this.retryTimer = this.startTimeout(() => {
        this.retryTimer = null;
        this.emitState();
      }, AR_STATE_RETRY_MS);
    });
  }

  gift(data) {
    const stream = this.liveNow();
    if (!this.effective || !stream || data?.stream_id !== stream) return "skipped";
    return this.queue.push(data);
  }

  previewChanged(event) {
    const select = this.previewSelect;
    if (!select || event?.target !== select || !String(select.value).startsWith(PREVIEW_PREFIX)) return;
    event.stopImmediatePropagation?.();
    event.stopPropagation?.();
    const name = select.value.slice(PREVIEW_PREFIX.length);
    select.value = "";
    if (!this.effective) {
      this.setStatus(PREVIEW_HINT);
      return;
    }
    this.queue.preview(name);
  }

  // ===== 每一格（FilterPipeline 呼叫） =====

  draw(context, width, height, info = {}) {
    const started = this.now();
    this.drawn += 1;
    const source = info.source;
    this.client?.offer(source, source?.videoWidth ?? info.sourceWidth, source?.videoHeight ?? info.sourceHeight, started);
    const face = this.tracker.current(started);
    const show = this.queue.current(started);
    if (face && show && this.sprites) {
      let state = this.showState.get(show.event);
      if (!state) {
        state = {};
        this.showState.set(show.event, state);
      }
      drawArShow(context, {
        show, pose: facePose(face, width, height), sprites: this.sprites, width, height, time: started, state, random: this.random,
      });
    }
    const spent = this.now() - started;
    this.arTime.frames += 1;
    this.arTime.total += spent;
    this.arTime.max = Math.max(this.arTime.max, spent);
    this.window.arFrames += 1;
    this.window.arTotal += spent;
    this.window.arMax = Math.max(this.window.arMax, spent);
  }

  /** 每格處理時間（FilterPipeline 從開始畫到送出）：連續超過預算就自動關閉。開啟後前 2 秒只記錄、不判斷。 */
  measured(ms) {
    if (!this.effective) return;
    const time = this.now();
    this.frameTime.frames += 1;
    this.frameTime.total += ms;
    this.frameTime.max = Math.max(this.frameTime.max, ms);
    const span = this.window;
    span.frames += 1;
    span.total += ms;
    span.max = Math.max(span.max, ms);
    if (span.secondStart === null) span.secondStart = time;
    span.secondTotal += ms;
    span.secondFrames += 1;
    if (time - span.secondStart >= 1000) {
      span.worstSecond = Math.max(span.worstSecond, span.secondTotal / span.secondFrames);
      span.secondStart = time;
      span.secondTotal = 0;
      span.secondFrames = 0;
    }
    if (time - (this.sample?.startedAt ?? 0) < AR_SETTLE_MS) return;
    const verdict = this.frameGuard.record(ms, time);
    if (verdict) this.disable(verdict);
  }

  /** 量測用（AR-GIFTS.md 的量測）：上次呼叫後的每格處理時間與 AR 本身的時間，取完歸零。不含臉部資料。 */
  measure() {
    const span = this.window;
    this.window = newWindow();
    return {
      frames: span.frames, averageMs: span.frames ? span.total / span.frames : null, maxMs: span.max,
      arFrames: span.arFrames, arAverageMs: span.arFrames ? span.arTotal / span.arFrames : null, arMaxMs: span.arMax,
      worstSecondAvgMs: span.worstSecond,
    };
  }

  startSampling() {
    this.stopSampling();
    this.frameGuard.reset();
    this.rateGuard.reset();
    this.sample = { startedAt: this.now(), frames: sourceFrames(this.track()), drawn: this.drawn, at: this.now() };
    this.sampler = this.startInterval(() => { void this.sampleRate(); }, AR_SAMPLE_MS);
  }

  stopSampling() {
    if (this.sampler !== null) this.stopInterval(this.sampler);
    this.sampler = null;
  }

  /** 每秒：鏡頭送來的格數、畫出的格數、編碼限制 → RateGuard；開啟後前 2 秒不判斷。 */
  async sampleRate() {
    if (!this.effective || !this.sample) return null;
    const time = this.now();
    const frames = sourceFrames(this.track());
    const seconds = Math.max(0.001, (time - this.sample.at) / 1000);
    const source = frames !== null && this.sample.frames !== null ? (frames - this.sample.frames) / seconds : null;
    const drawn = (this.drawn - this.sample.drawn) / seconds;
    this.sample = { ...this.sample, frames, drawn: this.drawn, at: time };
    let reason = null;
    for (const session of this.sessions() ?? []) {
      try {
        // 和 gift-fx.js 的主播頁保險相同：每位觀眾一條連線（webrtc-common 的 session），各有 getStats。
        const report = await session?.getStats?.();
        reason = outboundLimitation(report) ?? reason;
        if (reason === "cpu") break;
      } catch {
        // 取樣失敗不影響直播。
      }
    }
    this.lastSample = { source, drawn, reason };
    if (!this.effective || time - this.sample.startedAt < AR_SETTLE_MS) return null;
    const verdict = this.rateGuard.update({ source, drawn, reason });
    if (verdict) this.disable(verdict);
    return verdict;
  }

  /** canvas 無法送出（broadcast.js 的 syncVideo 失敗）：關閉 AR，送出的畫面照原本的規則退回。 */
  canvasFailed() {
    if (this.enabled) this.disable("canvas");
  }

  setStatus(text) {
    if (!this.status) return;
    this.status.textContent = text ?? "";
    this.status.hidden = !text;
  }

  render() {
    if (this.toggle) {
      const loading = this.enabled && this.state === "loading";
      this.toggle.textContent = loading ? AR_LABELS.loading : (this.enabled ? AR_LABELS.on : AR_LABELS.off);
      this.toggle.setAttribute?.("aria-pressed", String(this.enabled));
    }
    if (this.previewGroup) this.previewGroup.disabled = !this.effective;
    if (this.reason === MEASURE_REASON) {
      this.setStatus("延遲量測模式中，AR 禮物暫停；關閉量測模式後自動恢復。");
    } else if (this.reason) {
      this.setStatus(`AR 禮物已自動關閉：${AR_DISABLE_REASONS[this.reason] ?? "發生錯誤"}。可以再按一次「AR 禮物」重新開啟。`);
    } else if (this.ready && !this.usableNow()) {
      this.setStatus("AR 禮物只在畫面來源是「鏡頭」時畫在送出的畫面；分享螢幕時暫停。");
    } else if (this.status?.textContent !== PREVIEW_HINT || this.effective) {
      this.setStatus("");
    }
  }

  stats() {
    const average = ({ frames, total, max }) => ({ frames, averageMs: frames ? total / frames : null, maxMs: max });
    return {
      enabled: this.enabled, state: this.state, effective: this.effective, reason: this.reason,
      detection: this.client ? { ...this.client.stats } : null,
      arDraw: average(this.arTime), frame: average(this.frameTime),
      frameGuard: { ...this.frameGuard.stats }, rateGuard: { ...this.rateGuard.stats },
      lastSample: this.lastSample ?? null, playing: this.queue.playing?.show?.name ?? null,
      // 繪製暖機的耗時與準備禮物圖片的總耗時（ms，ar-render.js；含分段時讓瀏覽器喘口氣的時間）；還沒準備時為 null。
      drawingWarmUpMs: this.sprites?.warmUpMs ?? null, spritesPreparedMs: this.sprites?.preparedMs ?? null,
      faceVisible: this.tracker.visible(this.now()),
    };
  }
}

let attached = null;

export function attachArGifts(options = {}) {
  attached = new ArStudio(options);
  return attached;
}

globalThis.StreamTogetherArGifts = Object.freeze({
  attach: (options) => attachArGifts(options),
  layer: () => attached?.layer() ?? null,
  sync: () => attached?.refresh(),
  canvasFailed: (failure) => attached?.canvasFailed(failure),
  // 量測與除錯用（唯讀）：開關狀態、偵測次數與耗時、每格時間、門檻判斷；不含臉部資料。
  stats: () => attached?.stats() ?? null,
  // 量測用：上次呼叫後的每格處理時間（取完歸零）。
  measure: () => attached?.measure() ?? null,
  // 延遲量測模式（measure-mode.js）：暫停與恢復，不改主播的偏好。suspend 回傳原本是否開著。
  suspend: () => attached?.suspend() ?? false,
  resume: () => attached?.resume(),
});
