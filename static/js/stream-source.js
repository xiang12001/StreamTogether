/** 畫面來源（不露臉直播，#84）：鏡頭／螢幕／螢幕＋我的鏡頭。
 *
 * - 「螢幕」只要求分享螢幕與麥克風，從頭到尾不呼叫有影像的 getUserMedia（鏡頭燈不會亮），沒有鏡頭的電腦也能開播。
 *   這時「主播名稱＋畫面暫停中」的等待畫面（canvas）當作鏡頭軌：開播後還沒選好螢幕、按了瀏覽器的「停止共用」，
 *   觀眾看到的都是等待畫面，不是黑畫面；broadcast.js 原本的分享螢幕與切回流程照常運作。
 * - 「螢幕＋我的鏡頭」照常開鏡頭，開播後立刻分享螢幕並開鏡頭小視窗；還沒選好螢幕前送等待畫面。
 * - 直播中可以在三種來源之間切換，全部用 replaceTrack（broadcast.js 的 replaceCamera 與分享螢幕流程），不重新協商。
 * - 分享螢幕時首頁縮圖的「自動」改用等待畫面，不會把螢幕上的私人內容放上首頁；「固定目前畫面」照常抓目前畫面。
 *
 * broadcast.js 只經 globalThis.StreamTogetherSource 使用這個模組（都用 ?. 呼叫），沒載入時行為與原本相同。
 */
import { captureMedia, mediaErrorMessage, PREFERRED_MEDIA_CONSTRAINTS, stopTracks } from "./webrtc-common.js";
import {
  FrameTicker, SCREEN_UNSUPPORTED_MESSAGE, captureScreen, screenShareSupported,
} from "./studio-effects.js";

export const SOURCE_KEY = "streamtogether.streamSource";
export const CAMERA = "camera";
export const SCREEN = "screen";
export const SCREEN_CAMERA = "screen-camera";
export const SOURCES = Object.freeze([CAMERA, SCREEN, SCREEN_CAMERA]);
export const DEFAULT_SOURCE = CAMERA;
export const SOURCE_LABELS = Object.freeze({ [CAMERA]: "鏡頭", [SCREEN]: "螢幕", [SCREEN_CAMERA]: "螢幕＋我的鏡頭" });

// 等待畫面：720p、每秒 15 格（延遲測試的標記也畫得上去）；只有文字和一個慢慢移動的光點。
export const WAITING_WIDTH = 1280;
export const WAITING_HEIGHT = 720;
export const WAITING_FPS = 15;
export const WAITING_TITLE = "畫面暫停中";
export const WAITING_HINTS = Object.freeze({
  picking: "主播正在選擇要分享的畫面，請稍候",
  paused: "主播暫停了畫面分享，馬上回來",
});

export const MESSAGES = Object.freeze({
  startingScreen: "正在等待麥克風權限，並請選擇要分享的畫面；可按停止取消。",
  startingScreenCamera: "正在等待攝影機與麥克風權限，並請選擇要分享的畫面；可按停止取消。",
  noCamera: "找不到攝影機。沒有鏡頭也能直播：在「畫面來源」選「螢幕」，只分享螢幕和麥克風。",
  noCameraHint: "這台電腦沒有偵測到鏡頭，可以選「螢幕」直播（只分享螢幕和麥克風）。",
  noMicrophone: "找不到麥克風，請確認麥克風已連接；直播需要麥克風。",
  noDevice: "找不到攝影機或麥克風，請確認裝置已連接。如果這台電腦沒有鏡頭，可以在「畫面來源」選「螢幕」。",
  waitingUnsupported: "這個瀏覽器無法產生等待畫面，請改選「鏡頭」或改用電腦版 Chrome／Edge。",
  screenNoteIdle: "目前送出「畫面暫停中」的等待畫面；按「分享螢幕」選擇要分享的畫面。",
  screenNoteSharing: "分享中：預覽就是觀眾看到的畫面。停止分享（或按瀏覽器的「停止共用」）後，觀眾會看到「畫面暫停中」，直播不會中斷。",
  pickCancelledScreen: "沒有選擇要分享的畫面；觀眾看到「畫面暫停中」。按「分享螢幕」可以再選一次。",
  pickCancelledCamera: "沒有選擇要分享的畫面，已改送鏡頭；按「分享螢幕」可以再選一次。",
  stoppedScreen: "你已停止分享；觀眾看到「畫面暫停中」，直播持續中。按「分享螢幕」可以再分享。",
  stoppedCameraOff: "你已停止分享，而且鏡頭是關閉的，已改成只分享螢幕：觀眾看到「畫面暫停中」，直播持續中。按「分享螢幕」可以再分享，或在畫面來源選回「鏡頭」。",
  switchedCamera: "已切回鏡頭；直播持續中，觀眾不會斷線。",
  switching: "切換中…",
  thumbnail: "分享螢幕時，「自動」縮圖改用「畫面暫停中」的等待畫面，不會把螢幕內容放上首頁；需要時可按「固定目前畫面」。",
  screenOnly: "只分享螢幕和麥克風，鏡頭不會開啟。",
});

export function normalizeSource(value) {
  return SOURCES.includes(value) ? value : DEFAULT_SOURCE;
}

export function usesScreen(source) {
  return source === SCREEN || source === SCREEN_CAMERA;
}

export function loadSource(storage = () => globalThis.localStorage) {
  try {
    return normalizeSource(storage()?.getItem(SOURCE_KEY));
  } catch {
    return DEFAULT_SOURCE;
  }
}

export function storeSource(value, storage = () => globalThis.localStorage) {
  try {
    storage()?.setItem(SOURCE_KEY, normalizeSource(value));
  } catch {
    // 私密瀏覽或停用儲存空間：這次照常使用，只是不記住。
  }
}

/** 畫一格等待畫面：深紫漸層、主播名稱、「畫面暫停中」、一行說明與慢慢移動的光點（讓畫面持續有新影格）。 */
export function drawWaiting(context, { width = WAITING_WIDTH, height = WAITING_HEIGHT, hostName = "", state = "paused", time = 0 } = {}) {
  if (!context) return;
  const gradient = context.createLinearGradient?.(0, 0, width, height);
  if (gradient) {
    gradient.addColorStop(0, "#1c1233");
    gradient.addColorStop(1, "#2d1b55");
    context.fillStyle = gradient;
  } else {
    context.fillStyle = "#231541";
  }
  context.fillRect(0, 0, width, height);
  // 光點：繞著畫面中央慢慢轉，每 12 秒一圈。
  const angle = (time / 12000) * Math.PI * 2;
  context.fillStyle = "rgba(183, 156, 255, 0.18)";
  context.beginPath?.();
  context.arc?.(width / 2 + Math.cos(angle) * width * 0.3, height / 2 + Math.sin(angle) * height * 0.28, height * 0.16, 0, Math.PI * 2);
  context.fill?.();
  context.textAlign = "center";
  context.textBaseline = "middle";
  const font = "'Microsoft JhengHei', 'Noto Sans TC', 'PingFang TC', sans-serif";
  const name = String(hostName || "").slice(0, 30);
  if (name) {
    context.fillStyle = "#c4b5fd";
    context.font = `600 ${Math.round(height * 0.05)}px ${font}`;
    context.fillText(name, width / 2, height * 0.36);
  }
  context.fillStyle = "#ffffff";
  context.font = `800 ${Math.round(height * 0.11)}px ${font}`;
  context.fillText(WAITING_TITLE, width / 2, height * 0.5);
  context.fillStyle = "#d8d3e8";
  context.font = `400 ${Math.round(height * 0.042)}px ${font}`;
  context.fillText(WAITING_HINTS[state] || WAITING_HINTS.paused, width / 2, height * 0.63);
  context.fillStyle = "rgba(255, 255, 255, 0.45)";
  context.font = `600 ${Math.round(height * 0.03)}px ${font}`;
  context.fillText("StreamTogether", width / 2, height * 0.9);
}

/** 等待畫面的影像軌：canvas.captureStream，由 Worker 計時器重畫（分頁在背景時也持續有新影格）。 */
export class WaitingFrame {
  constructor({
    createCanvas = () => globalThis.document?.createElement?.("canvas") ?? null,
    hostName = "", state = "picking", fps = WAITING_FPS, now = () => globalThis.performance?.now?.() ?? Date.now(),
    createTicker = (callback, interval) => new FrameTicker(callback, interval),
  } = {}) {
    this.hostName = hostName;
    this.state = state;
    this.fps = fps;
    this.now = now;
    this.canvas = createCanvas();
    if (this.canvas) {
      this.canvas.width = WAITING_WIDTH;
      this.canvas.height = WAITING_HEIGHT;
    }
    this.context = this.canvas?.getContext?.("2d") ?? null;
    this.ticker = null;
    this.createTicker = createTicker;
    this.stream = null;
    this.track = null;
    this.paint();
  }

  paint() {
    drawWaiting(this.context, { hostName: this.hostName, state: this.state, time: this.now() });
  }

  setState(state) {
    if (this.state === state) return;
    this.state = state;
    this.paint();
  }

  /** 開始送出；瀏覽器不支援 canvas.captureStream 時回傳 null。 */
  start() {
    if (this.track) return this.track;
    if (typeof this.canvas?.captureStream !== "function") return null;
    try {
      this.stream = this.canvas.captureStream(this.fps);
    } catch {
      return null;
    }
    this.track = this.stream?.getVideoTracks?.()[0] ?? null;
    if (!this.track) return null;
    try {
      // 等待畫面是文字：頻寬不足時保留清楚的字。
      this.track.contentHint = "detail";
    } catch {
      // 不支援 contentHint 的瀏覽器照常送出。
    }
    this.ticker = this.createTicker(() => this.paint(), Math.round(1000 / this.fps));
    this.ticker?.start?.();
    return this.track;
  }

  get live() {
    return !!this.track && this.track.readyState !== "ended";
  }

  stop() {
    this.ticker?.stop?.();
    this.ticker = null;
    if (this.stream) stopTracks(this.stream);
    this.stream = null;
    this.track = null;
  }
}

function cameraMissing(devices) {
  return Array.isArray(devices) && !devices.some((device) => device?.kind === "videoinput");
}

/**
 * 畫面來源控制器。broadcast.js 在 attach(host) 提供：
 *   live()（自己正在直播的 stream_id 或 null）、sharing()（正在分享螢幕）、pending()（正在選擇畫面）、
 *   startScreen(pending?)（開始分享；pending 是開播時已開啟的選擇視窗）、endScreen(message)、
 *   replaceCamera(stream)（換掉鏡頭軌，回傳是否換上）、setPip(checked)（鏡頭小視窗）、cameraEnabled()、
 *   captureVideo()（目前直播延遲模式的鏡頭條件）、update()（重畫按鈕）。
 */
export class StreamSource {
  constructor(elements = {}, {
    storage = () => globalThis.localStorage,
    mediaDevices = () => globalThis.navigator?.mediaDevices,
    secureContext = () => globalThis.window?.isSecureContext !== false,
    createStream = (tracks) => new globalThis.MediaStream(tracks),
    createWaiting = (options) => new WaitingFrame(options),
    hostName = "",
  } = {}) {
    this.el = elements;
    this.storage = storage;
    this.mediaDevices = mediaDevices;
    this.secureContext = secureContext;
    this.createStream = createStream;
    this.createWaiting = createWaiting;
    this.hostName = hostName;
    this.host = null;
    this.choice = loadSource(storage);
    // 直播中實際使用的來源；沒有直播時為 null。
    this.active = null;
    // 開播流程中的來源（capture 到 started 之間）。
    this.starting = null;
    // 開播時已開啟的螢幕選擇視窗（getDisplayMedia 的 promise）；交給 broadcast.js 後清空。
    this.pendingDisplay = null;
    // 「螢幕＋我的鏡頭」開播後還沒選好螢幕：送等待畫面。
    this.placeholderActive = false;
    this.waiting = null;
    this.thumbnailFrame = null;
    this.busy = false;
    this.info = "";
    this.hasCamera = null;
    if (!this.screenSupported() && usesScreen(this.choice)) this.choice = DEFAULT_SOURCE;
    for (const radio of this.radios()) {
      radio.addEventListener?.("change", () => { if (radio.checked) this.choose(radio.value); });
    }
    const devices = mediaDevices();
    devices?.addEventListener?.("devicechange", () => { void this.refreshDevices(); });
    void this.refreshDevices();
    this.render();
  }

  radios() {
    return [...(this.el.radios || [])];
  }

  screenSupported() {
    return screenShareSupported(this.mediaDevices(), this.secureContext());
  }

  attach(host) {
    this.host = host;
    this.render();
  }

  get live() {
    return !!this.host?.live?.();
  }

  /** 目前送出的「鏡頭軌」其實是等待畫面（只分享螢幕）。 */
  cameraless() {
    return this.active === SCREEN;
  }

  async refreshDevices() {
    const devices = this.mediaDevices();
    if (typeof devices?.enumerateDevices !== "function") return;
    try {
      const list = await devices.enumerateDevices();
      this.hasCamera = !cameraMissing(list);
    } catch {
      this.hasCamera = null;
    }
    this.render();
  }

  // ===== 開播 =====
  startingText() {
    if (this.choice === SCREEN) return MESSAGES.startingScreen;
    if (this.choice === SCREEN_CAMERA) return MESSAGES.startingScreenCamera;
    return null;
  }

  /**
   * 開播時擷取影音；「鏡頭」回傳 null（broadcast.js 照原本的 captureMedia）。
   * 螢幕的選擇視窗必須在點擊當下開啟，所以這裡在任何 await 之前呼叫 getDisplayMedia。
   */
  capture({ mediaDevices = this.mediaDevices(), isCancelled = () => false, audio = null, video = null, screenAudio = false } = {}) {
    const choice = this.choice;
    if (!usesScreen(choice)) return null;
    this.starting = choice;
    this.info = "";
    if (!this.screenSupported()) {
      this.starting = null;
      return Promise.reject(Object.assign(new Error(SCREEN_UNSUPPORTED_MESSAGE), { name: "ScreenUnsupported" }));
    }
    let display;
    try {
      display = captureScreen(mediaDevices, { audio: !!screenAudio });
    } catch (failure) {
      display = Promise.reject(failure);
    }
    // 先接住拒絕（取消選擇），交給 broadcast.js 時再處理，不會出現未處理的 promise。
    display.catch(() => {});
    this.pendingDisplay = display;
    return choice === SCREEN
      ? this.captureMicrophone(mediaDevices, { isCancelled, audio })
      : captureMedia(mediaDevices, { isCancelled, audio, video });
  }

  async captureMicrophone(mediaDevices, { isCancelled, audio }) {
    const preferred = audio?.preferred ?? PREFERRED_MEDIA_CONSTRAINTS.audio;
    const fallbackAudio = audio?.fallback ?? true;
    let microphone;
    try {
      microphone = await mediaDevices.getUserMedia({ audio: preferred });
    } catch (failure) {
      if (isCancelled() || !["OverconstrainedError", "NotReadableError"].includes(failure?.name)) throw failure;
      microphone = await mediaDevices.getUserMedia({ audio: fallbackAudio });
    }
    const waiting = this.ensureWaiting("picking");
    const track = waiting?.start() ?? null;
    if (!track) {
      stopTracks(microphone);
      this.stopWaiting();
      throw Object.assign(new Error(MESSAGES.waitingUnsupported), { name: "WaitingUnsupported" });
    }
    // fallback 是給「鏡頭不支援 720p」的提示用；只分享螢幕時沒有鏡頭，一律 false。
    return { stream: this.createStream([track, ...microphone.getAudioTracks()]), fallback: false };
  }

  /** 開播成功（收到伺服器確認）後呼叫：要分享螢幕時，把開播時開啟的選擇視窗交給 broadcast.js。 */
  started() {
    this.active = this.starting ?? CAMERA;
    this.starting = null;
    // broadcast.js 把鏡頭軌設成 motion；只分享螢幕時它是文字的等待畫面，改回 detail。
    if (this.active === SCREEN && this.waiting?.track) {
      try {
        this.waiting.track.contentHint = "detail";
      } catch {
        // 不支援時照常。
      }
    }
    const display = this.pendingDisplay;
    this.pendingDisplay = null;
    if (usesScreen(this.active)) {
      this.host?.setPip?.(this.active === SCREEN_CAMERA);
      if (this.active === SCREEN_CAMERA) {
        this.placeholderActive = !!this.ensureWaiting("picking")?.start();
      }
      this.host?.startScreen?.(display);
      // 「螢幕＋我的鏡頭」：選好螢幕前先送等待畫面（同步換掉 outgoing，之後加入的觀眾也拿到等待畫面）。
      if (this.placeholderActive) void this.host?.syncVideo?.();
    }
    this.render();
  }

  /** 開播前就失敗、按停止或停播：釋放等待畫面與還沒交出去的選擇視窗。 */
  reset() {
    const display = this.pendingDisplay;
    this.pendingDisplay = null;
    // 選擇視窗之後才選好：直接停掉，不會留下分享中的螢幕。
    display?.then?.((stream) => stopTracks(stream), () => {});
    this.active = null;
    this.starting = null;
    this.placeholderActive = false;
    this.busy = false;
    this.info = "";
    this.stopWaiting();
    this.render();
  }

  ensureWaiting(state) {
    if (!this.waiting || (this.waiting.track && !this.waiting.live)) {
      this.waiting?.stop();
      this.waiting = this.createWaiting({ hostName: this.currentHostName(), state });
    } else {
      this.waiting.setState(state);
    }
    return this.waiting;
  }

  stopWaiting() {
    this.waiting?.stop();
    this.waiting = null;
  }

  currentHostName() {
    return this.host?.hostName?.() || this.hostName || "";
  }

  /** 「螢幕＋我的鏡頭」開播後還沒選好螢幕時的等待畫面軌；其餘為 null。 */
  placeholder() {
    return this.placeholderActive && this.waiting?.live ? this.waiting.track : null;
  }

  /**
   * 分享螢幕的選擇結果（開播時與直播中都會呼叫）。ok 為 false 代表取消或失敗。
   * 回傳 true 代表送出的畫面要重新決定（「螢幕＋我的鏡頭」選擇中的等待畫面要換掉）；換好後 broadcast.js 呼叫 afterSync()。
   */
  picked(ok) {
    const wasPlaceholder = this.placeholderActive;
    this.placeholderActive = false;
    if (this.active === SCREEN_CAMERA && wasPlaceholder) {
      // 取消時鏡頭開著：改送鏡頭。等待畫面在換軌後（afterSync）才停，觀眾不會看到停掉的軌道。
      if (!ok) {
        this.active = CAMERA;
        this.info = MESSAGES.pickCancelledCamera;
      }
    } else if (this.active === SCREEN) {
      this.waiting?.setState("paused");
      if (!ok) this.info = MESSAGES.pickCancelledScreen;
    }
    if (ok) this.info = "";
    this.render();
    return wasPlaceholder;
  }

  /** 換軌完成後：沒有再用到的等待畫面停掉（只分享螢幕時它就是鏡頭軌，保留）。 */
  afterSync() {
    if (this.waiting && this.active !== SCREEN && !this.placeholderActive) this.stopWaiting();
  }

  /**
   * 主播按瀏覽器的「停止共用」：回傳 true 代表這裡已處理（broadcast.js 不再走原本的「切回鏡頭」）。
   * 只分享螢幕 → 改送等待畫面；螢幕＋我的鏡頭但鏡頭關著 → 改成只分享螢幕（停掉鏡頭）再送等待畫面。
   */
  screenStopped() {
    if (!this.live) return false;
    if (this.active === SCREEN) {
      this.waiting?.setState("paused");
      this.info = MESSAGES.stoppedScreen;
      void this.host.endScreen(MESSAGES.stoppedScreen);
      return true;
    }
    if (this.active === SCREEN_CAMERA && !this.host.cameraEnabled?.()) {
      void this.toScreenOnly(MESSAGES.stoppedCameraOff, { endShare: true });
      return true;
    }
    // 鏡頭開著：照原本的流程切回鏡頭（切回後 followHost 把來源改成「鏡頭」）。
    return false;
  }

  async toScreenOnly(message, { endShare = false } = {}) {
    const waiting = this.ensureWaiting("paused");
    const track = waiting.start();
    if (!track) {
      this.info = MESSAGES.waitingUnsupported;
      this.render();
      return false;
    }
    this.host.setPip?.(false);
    const replaced = await this.host.replaceCamera(this.createStream([track]));
    if (!replaced) {
      this.stopWaiting();
      return false;
    }
    // replaceCamera 沿用原本鏡頭的開關；等待畫面一律開著（鏡頭關著時觀眾也看到「畫面暫停中」，不是黑畫面）。
    track.enabled = true;
    this.active = SCREEN;
    this.host.reportMedia?.();
    this.info = message || "";
    if (endShare) await this.host.endScreen(message);
    this.render();
    return true;
  }

  async captureCamera() {
    const devices = this.mediaDevices();
    const video = this.host?.captureVideo?.() ?? PREFERRED_MEDIA_CONSTRAINTS.video;
    try {
      return await devices.getUserMedia({ video });
    } catch (failure) {
      if (!["OverconstrainedError", "NotReadableError"].includes(failure?.name)) throw failure;
      return devices.getUserMedia({ video: true });
    }
  }

  // ===== 選擇來源 =====
  choose(value) {
    const next = normalizeSource(value);
    if (usesScreen(next) && !this.screenSupported()) {
      this.render();
      return;
    }
    if (!this.live) {
      this.choice = next;
      storeSource(next, this.storage);
      this.info = "";
      this.render();
      return;
    }
    if (this.busy || next === this.active) {
      this.render();
      return;
    }
    this.choice = next;
    storeSource(next, this.storage);
    void this.switchTo(next);
  }

  /** 直播中切換。開分享螢幕的選擇視窗必須在點擊當下，所以每個分支都先同步呼叫 startScreen 再 await。 */
  async switchTo(next) {
    const host = this.host;
    const from = this.active;
    this.busy = true;
    this.info = MESSAGES.switching;
    this.render();
    try {
      if (next === SCREEN) {
        if (!host.sharing() && !host.pending()) host.startScreen();
        await this.toScreenOnly(host.sharing() ? "" : MESSAGES.screenNoteIdle);
      } else if (next === SCREEN_CAMERA) {
        if (!host.sharing() && !host.pending()) host.startScreen();
        if (from === SCREEN) {
          const camera = await this.captureCamera();
          if (!this.live) {
            stopTracks(camera);
            return;
          }
          if (!(await host.replaceCamera(camera))) {
            stopTracks(camera);
            throw new Error("無法切換到鏡頭，請再試一次。");
          }
          this.stopWaiting();
        }
        this.active = SCREEN_CAMERA;
        host.setPip?.(true);
        this.info = "";
      } else {
        if (from === SCREEN) {
          const camera = await this.captureCamera();
          if (!this.live) {
            stopTracks(camera);
            return;
          }
          if (!(await host.replaceCamera(camera))) {
            stopTracks(camera);
            throw new Error("無法切換到鏡頭，請再試一次。");
          }
          this.stopWaiting();
        }
        this.active = CAMERA;
        if (host.sharing()) await host.endScreen(MESSAGES.switchedCamera);
        this.info = MESSAGES.switchedCamera;
      }
    } catch (failure) {
      this.info = this.errorMessage(failure) ?? mediaErrorMessage(failure);
      // 切換失敗：選項回到目前實際的來源。
      this.choice = this.active ?? this.choice;
    } finally {
      this.busy = false;
      this.render();
      host.update?.();
    }
  }

  // ===== broadcast.js 的顯示掛勾 =====
  errorMessage(failure) {
    const name = failure?.name;
    if (name === "ScreenUnsupported" || name === "WaitingUnsupported") return failure.message;
    if (name === "NotFoundError" || name === "DevicesNotFoundError") {
      const wantsCamera = this.choice === CAMERA || this.choice === SCREEN_CAMERA;
      if (wantsCamera && this.hasCamera === false) return MESSAGES.noCamera;
      if (wantsCamera && this.hasCamera !== true) return MESSAGES.noDevice;
      if (this.choice === SCREEN) return MESSAGES.noMicrophone;
    }
    return null;
  }

  /** 分享螢幕失敗的訊息：只分享螢幕時觀眾看到的是等待畫面，不是鏡頭。 */
  screenError(text) {
    if (this.active !== SCREEN || typeof text !== "string") return null;
    return text.replace("畫面維持鏡頭", "觀眾看到「畫面暫停中」");
  }

  screenLabel({ sharing, pending }) {
    if (this.active !== SCREEN) return null;
    if (pending) return "選擇分享畫面中…";
    return sharing ? "停止分享螢幕" : "分享螢幕";
  }

  screenNote({ sharing, supported }) {
    if (!supported || !this.live) return null;
    if (this.active === SCREEN) return sharing ? MESSAGES.screenNoteSharing : (this.info || MESSAGES.screenNoteIdle);
    if (!sharing && this.info && this.info !== MESSAGES.switching) return this.info;
    return null;
  }

  /** 首頁縮圖：分享螢幕（或選擇中）時「自動」改用等待畫面；其餘照原本的來源。 */
  thumbnailSource({ sharing, auto }) {
    if (!auto || !(sharing || this.placeholder())) return null;
    if (this.waiting?.canvas) {
      this.waiting.paint();
      return this.waiting.canvas;
    }
    this.thumbnailFrame ??= this.createWaiting({ hostName: this.currentHostName(), state: "paused" });
    this.thumbnailFrame.paint();
    return this.thumbnailFrame.canvas ?? null;
  }

  // ===== 畫面 =====
  sync() {
    this.render();
  }

  /**
   * 直播中用舊的「分享螢幕／切回鏡頭」按鈕時，來源跟著實際狀態：
   * 鏡頭＋分享中 → 螢幕＋我的鏡頭；螢幕＋我的鏡頭＋沒有分享 → 鏡頭。
   */
  followHost() {
    if (!this.live || this.busy || !this.host) return;
    const sharing = !!this.host.sharing?.() || !!this.host.pending?.() || this.placeholderActive;
    if (this.active === CAMERA && this.host.sharing?.()) this.active = SCREEN_CAMERA;
    else if (this.active === SCREEN_CAMERA && !sharing) this.active = CAMERA;
  }

  render() {
    this.followHost();
    const supported = this.screenSupported();
    const shown = this.live ? (this.active ?? this.choice) : this.choice;
    for (const radio of this.radios()) {
      radio.checked = radio.value === shown;
      radio.disabled = this.busy || (usesScreen(radio.value) && !supported) || (!!this.host?.busy?.() && !this.live);
    }
    const note = this.el.note;
    if (note) {
      let text = "";
      if (!supported) text = `「螢幕」不能用：${SCREEN_UNSUPPORTED_MESSAGE}`;
      else if (this.busy) text = MESSAGES.switching;
      else if (this.info && !this.live) text = this.info;
      else if (shown === SCREEN) text = MESSAGES.screenOnly;
      else if (this.hasCamera === false && shown !== SCREEN) text = MESSAGES.noCameraHint;
      if (note.textContent !== text) note.textContent = text;
      note.hidden = !text;
    }
    const cameraless = this.live ? this.cameraless() : this.choice === SCREEN;
    // 只分享螢幕時沒有鏡頭：隱藏鏡頭開關、鏡頭小視窗與它的大小位置設定。
    if (this.el.cameraButton) this.el.cameraButton.hidden = cameraless;
    if (this.el.pipField) this.el.pipField.hidden = cameraless;
    if (this.el.pipOptions) this.el.pipOptions.hidden = cameraless;
    if (this.el.placeholderText) {
      const text = this.choice === SCREEN ? "按「開始直播」後選擇要分享的畫面（不會開鏡頭）"
        : (this.choice === SCREEN_CAMERA ? "按「開始直播」開啟鏡頭並選擇要分享的畫面" : "按「開始直播」開啟鏡頭");
      if (this.el.placeholderText.textContent !== text) this.el.placeholderText.textContent = text;
    }
    if (this.el.thumbnailNote) {
      const text = this.live && (this.host?.sharing?.() || this.placeholder()) ? MESSAGES.thumbnail : "";
      if (this.el.thumbnailNote.textContent !== text) this.el.thumbnailNote.textContent = text;
      this.el.thumbnailNote.hidden = !text;
    }
  }
}

export function initStreamSource(doc = globalThis.document) {
  const field = doc?.getElementById?.("stream-source");
  if (!field) return null;
  return new StreamSource({
    field,
    radios: field.querySelectorAll?.('input[name="stream-source"]') ?? [],
    note: doc.getElementById("stream-source-note"),
    cameraButton: doc.getElementById("toggle-camera"),
    pipField: doc.getElementById("screen-pip")?.closest?.("label") ?? null,
    pipOptions: doc.querySelector?.(".pip-options") ?? null,
    placeholderText: doc.querySelector?.(".preview-placeholder p") ?? null,
    thumbnailNote: doc.getElementById("thumbnail-source-note"),
  }, { hostName: field.dataset?.hostName || "" });
}

const pageSource = initStreamSource(globalThis.document);
if (pageSource) globalThis.StreamTogetherSource = pageSource;
