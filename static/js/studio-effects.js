// 主播端直播效果：濾鏡（canvas 處理後送出）與背景音樂（Web Audio 混音後送出）。
// 兩者都只在主播瀏覽器處理，伺服器與觀眾頁不需改動；頁面以 replaceTrack 換掉送出的軌道，不重新協商。
// 本模組不 import 其他檔案，方便測試以 data URL 載入。

function effectError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// ===== 濾鏡 =====
export const ORIGINAL_FILTER = "original";
// filter 是 canvas 2D 的 ctx.filter（與 CSS filter 相同語法）；tint 以 soft-light 疊在畫面上，
// 用來做 CSS 濾鏡函式做不到的冷暖色調。原始不經過 canvas，直接送鏡頭軌。
export const FILTERS = Object.freeze([
  { code: ORIGINAL_FILTER, label: "原始", filter: null, tint: null },
  { code: "grayscale", label: "黑白", filter: "grayscale(1)", tint: null },
  { code: "vintage", label: "復古", filter: "sepia(0.55) contrast(1.05) brightness(0.95) saturate(0.9)", tint: null },
  { code: "warm", label: "暖色", filter: "saturate(1.15)", tint: "rgba(255, 140, 40, 0.32)" },
  { code: "cool", label: "冷色", filter: "saturate(1.05)", tint: "rgba(40, 130, 255, 0.32)" },
  { code: "contrast", label: "高對比", filter: "contrast(1.45) saturate(1.15)", tint: null },
].map((item) => Object.freeze(item)));

// 以 === 比對代號，未知字串（含 __proto__ 等原型鍵）一律回傳 null。
export function findFilter(code) {
  return FILTERS.find((item) => item.code === code) || null;
}

export const DEFAULT_FRAME_RATE = 30;

export function frameIntervalMs(frameRate) {
  const rate = Number(frameRate);
  const fps = Number.isFinite(rate) && rate > 0 ? Math.min(60, Math.max(1, rate)) : DEFAULT_FRAME_RATE;
  return Math.max(1, Math.round(1000 / fps));
}

// 分頁在背景或視窗被蓋住時 requestAnimationFrame 會停止、主執行緒計時器會被節流；
// Worker 內的計時器不受影響，因此由 Worker 定時通知主執行緒繪製。
const TICKER_WORKER_SOURCE = `let timer = null;
self.onmessage = (event) => {
  clearInterval(timer);
  timer = null;
  if (event.data > 0) timer = setInterval(() => self.postMessage(0), event.data);
};`;

function createTickerWorker() {
  const { Worker: WorkerClass, Blob: BlobClass, URL: URLApi } = globalThis;
  if (typeof WorkerClass !== "function" || typeof BlobClass !== "function" || typeof URLApi?.createObjectURL !== "function") {
    return null;
  }
  let url = null;
  try {
    url = URLApi.createObjectURL(new BlobClass([TICKER_WORKER_SOURCE], { type: "text/javascript" }));
    return { worker: new WorkerClass(url), url };
  } catch {
    if (url) URLApi.revokeObjectURL(url);
    return null;
  }
}

export class FrameTicker {
  constructor(callback, intervalMs, { createWorker = createTickerWorker } = {}) {
    this.callback = callback;
    this.intervalMs = intervalMs;
    this.createWorker = createWorker;
    this.worker = null;
    this.workerUrl = null;
    this.timer = null;
    this.running = false;
  }

  start() {
    if (this.running) return;
    this.running = true;
    const created = this.createWorker();
    if (created) {
      this.worker = created.worker;
      this.workerUrl = created.url;
      this.worker.onmessage = () => { if (this.running) this.callback(); };
      this.worker.postMessage(this.intervalMs);
    } else {
      // 沒有 Worker 時退回串接的 setTimeout；背景分頁可能被節流，但前景照常。
      this.scheduleTimeout();
    }
  }

  scheduleTimeout() {
    this.timer = globalThis.setTimeout(() => {
      this.timer = null;
      if (!this.running) return;
      this.callback();
      if (this.running && this.timer === null) this.scheduleTimeout();
    }, this.intervalMs);
  }

  stop() {
    this.running = false;
    if (this.timer !== null) {
      globalThis.clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.worker) {
      this.worker.onmessage = null;
      this.worker.terminate();
      this.worker = null;
      if (this.workerUrl) globalThis.URL?.revokeObjectURL?.(this.workerUrl);
      this.workerUrl = null;
    }
  }
}

// 從預覽 <video>（原始鏡頭）定時畫到 canvas，再以 captureStream 輸出成新的影像軌。
// 切換濾鏡只改繪製參數，同一條輸出軌持續送出，觀眾端不需要重新連線。
export class FilterPipeline {
  constructor(source, canvas, { frameRate = DEFAULT_FRAME_RATE, createWorker, onResize } = {}) {
    this.source = source;
    this.canvas = canvas;
    this.intervalMs = frameIntervalMs(frameRate);
    this.frameRate = Math.round(1000 / this.intervalMs);
    this.createWorker = createWorker;
    this.onResize = onResize;
    this.current = null;
    this.context = null;
    this.stream = null;
    this.track = null;
    this.ticker = null;
    this.pending = null;
    this.started = false;
    this.stopped = false;
  }

  setFilter(code) {
    const chosen = findFilter(code);
    if (!chosen) throw effectError("INVALID_FILTER", "未知的濾鏡。");
    this.current = chosen;
  }

  get width() { return this.canvas?.width || 0; }
  get height() { return this.canvas?.height || 0; }

  // 回傳輸出影像軌；第一格畫好才 resolve，避免觀眾換到空白畫面。
  start(code, { firstFrameTimeoutMs = 3000 } = {}) {
    if (this.started) return Promise.reject(effectError("ALREADY_STARTED", "濾鏡已啟動。"));
    this.started = true;
    try {
      this.setFilter(code);
      if (this.stopped) throw effectError("CANCELLED", "濾鏡已取消。");
      if (typeof this.canvas?.captureStream !== "function" || typeof this.canvas?.getContext !== "function") {
        throw effectError("UNSUPPORTED", "這個瀏覽器不支援濾鏡。");
      }
      this.context = this.canvas.getContext("2d");
      // 不支援 ctx.filter 的瀏覽器設定後不會有效果，視同不支援，交給頁面退回原始畫面。
      if (!this.context || !("filter" in this.context)) throw effectError("UNSUPPORTED", "這個瀏覽器不支援濾鏡。");
      this.stream = this.canvas.captureStream(this.frameRate);
      this.track = this.stream?.getVideoTracks?.()[0] || null;
      if (!this.track) throw effectError("UNSUPPORTED", "這個瀏覽器不支援濾鏡。");
      // 與鏡頭相同，頻寬不足時優先保持流暢。
      try { this.track.contentHint = "motion"; } catch { /* 不支援 contentHint 時略過 */ }
    } catch (failure) {
      this.stop();
      return Promise.reject(failure);
    }
    return new Promise((resolve, reject) => {
      this.pending = { resolve, reject };
      const maxWaitTicks = Math.max(1, Math.ceil(firstFrameTimeoutMs / this.intervalMs));
      let waited = 0;
      const tick = () => {
        const drawn = this.draw();
        if (!this.pending) return;
        if (drawn) {
          const { resolve: done } = this.pending;
          this.pending = null;
          done(this.track);
        } else if (++waited >= maxWaitTicks) {
          const { reject: fail } = this.pending;
          this.pending = null;
          this.stop();
          fail(effectError("NO_FRAME", "鏡頭沒有提供畫面，濾鏡無法套用。"));
        }
      };
      this.ticker = new FrameTicker(tick, this.intervalMs, { createWorker: this.createWorker });
      tick();
      if (!this.stopped) this.ticker.start();
    });
  }

  // 回傳是否畫出一格；來源尚未有畫面（寬高為 0）時不畫。
  draw() {
    const { source, canvas, context, current } = this;
    if (this.stopped || !context || !current) return false;
    const width = source?.videoWidth || 0;
    const height = source?.videoHeight || 0;
    if (!(width > 0 && height > 0)) return false;
    // canvas 尺寸跟著鏡頭，觀眾收到的解析度與沒開濾鏡時相同（不是 canvas 預設的 300×150）。
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
      this.onResize?.({ width, height });
    }
    try {
      context.globalCompositeOperation = "source-over";
      context.filter = current.filter || "none";
      context.drawImage(source, 0, 0, width, height);
      if (current.tint) {
        context.filter = "none";
        context.globalCompositeOperation = "soft-light";
        context.fillStyle = current.tint;
        context.fillRect(0, 0, width, height);
        context.globalCompositeOperation = "source-over";
      }
      return true;
    } catch {
      // 來源暫時無法繪製（例如裝置切換中）時略過這一格，下一次再畫。
      return false;
    }
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.ticker?.stop();
    this.ticker = null;
    for (const track of this.stream?.getTracks?.() || (this.track ? [this.track] : [])) track.stop();
    if (this.pending) {
      const { reject } = this.pending;
      this.pending = null;
      reject(effectError("CANCELLED", "濾鏡已取消。"));
    }
  }
}

// ===== 背景音樂 =====
export const DEFAULT_MUSIC_VOLUME = 0.5;
export const DEFAULT_MIC_VOLUME = 1;

function defaultAudioContext() {
  return globalThis.AudioContext || globalThis.webkitAudioContext;
}

export function audioMixingSupported(AudioContextClass = defaultAudioContext()) {
  const prototype = AudioContextClass?.prototype;
  return typeof AudioContextClass === "function"
    && typeof prototype?.createMediaStreamDestination === "function"
    && typeof prototype?.createMediaStreamSource === "function"
    && typeof prototype?.createMediaElementSource === "function";
}

export function clampVolume(value, fallback = 1) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(1, Math.max(0, number)) : fallback;
}

// 麥克風 → micGain ─┐
// 音樂 → musicGain ─┴→ MediaStreamDestination（送給觀眾的混音軌）
//          └→ monitorGain → 本機喇叭（本機監聽，預設 0）
// 麥克風靜音由頁面關閉原始麥克風軌，這裡的混音軌保持啟用，音樂照常送出。
export class AudioMixer {
  constructor(micStream, {
    AudioContextClass = defaultAudioContext(),
    createAudio = () => new globalThis.Audio(),
    micVolume = DEFAULT_MIC_VOLUME,
    musicVolume = DEFAULT_MUSIC_VOLUME,
    monitor = false,
    onMusicState,
  } = {}) {
    if (!audioMixingSupported(AudioContextClass)) throw effectError("UNSUPPORTED", "這個瀏覽器不支援背景音樂混音。");
    this.closed = false;
    this.audio = null;
    this.musicSource = null;
    this.createAudio = createAudio;
    this.onMusicState = onMusicState;
    this.context = new AudioContextClass();
    try {
      this.destination = this.context.createMediaStreamDestination();
      this.micGain = this.context.createGain();
      this.musicGain = this.context.createGain();
      this.monitorGain = this.context.createGain();
      this.micSource = this.context.createMediaStreamSource(micStream);
      this.micSource.connect(this.micGain);
      this.micGain.connect(this.destination);
      this.musicGain.connect(this.destination);
      this.musicGain.connect(this.monitorGain);
      this.monitorGain.connect(this.context.destination);
      this.track = this.destination.stream?.getAudioTracks?.()[0] || null;
      if (!this.track) throw effectError("UNSUPPORTED", "這個瀏覽器不支援背景音樂混音。");
    } catch (failure) {
      this.close();
      throw failure?.code ? failure : effectError("UNSUPPORTED", "無法建立背景音樂混音。");
    }
    this.setMicVolume(micVolume);
    this.setMusicVolume(musicVolume);
    this.setMonitor(monitor);
  }

  setGain(node, value) {
    if (this.closed || !node?.gain) return;
    const param = node.gain;
    // 平滑過渡，避免拖動滑桿時出現爆音；不支援時直接設定。
    if (typeof param.setTargetAtTime === "function") param.setTargetAtTime(value, this.context.currentTime || 0, 0.015);
    else param.value = value;
  }

  setMicVolume(value) {
    this.micVolume = clampVolume(value, DEFAULT_MIC_VOLUME);
    this.setGain(this.micGain, this.micVolume);
  }

  setMusicVolume(value) {
    this.musicVolume = clampVolume(value, DEFAULT_MUSIC_VOLUME);
    this.setGain(this.musicGain, this.musicVolume);
  }

  setMonitor(enabled) {
    this.monitor = !!enabled;
    this.setGain(this.monitorGain, this.monitor ? 1 : 0);
  }

  // 換成新的音樂檔（object URL）；舊的停止並中斷連線，新的等主播按播放。
  setMusic(url) {
    if (this.closed) return;
    this.clearMusic();
    if (!url) return;
    const audio = this.createAudio();
    audio.loop = true;
    audio.preload = "auto";
    audio.src = url;
    const notify = () => { if (this.audio === audio) this.onMusicState?.(); };
    audio.onplay = notify;
    audio.onpause = notify;
    audio.onerror = notify;
    this.musicSource = this.context.createMediaElementSource(audio);
    this.musicSource.connect(this.musicGain);
    this.audio = audio;
  }

  clearMusic() {
    const audio = this.audio;
    this.audio = null;
    if (audio) {
      audio.onplay = audio.onpause = audio.onerror = null;
      audio.pause();
      audio.removeAttribute?.("src");
      audio.load?.();
    }
    try { this.musicSource?.disconnect(); } catch { /* 已中斷 */ }
    this.musicSource = null;
  }

  get hasMusic() { return !!this.audio; }
  get playing() { return !!this.audio && !this.audio.paused; }

  // 由使用者點擊觸發：先恢復 AudioContext（瀏覽器的自動播放限制），再播放音樂。
  async play() {
    const audio = this.audio;
    if (this.closed || !audio) return false;
    if (this.context.state === "suspended") await this.context.resume();
    if (this.closed || this.audio !== audio) return false;
    await audio.play();
    return !this.closed && this.audio === audio;
  }

  pause() {
    this.audio?.pause();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.clearMusic();
    for (const node of [this.micSource, this.micGain, this.musicGain, this.monitorGain]) {
      try { node?.disconnect(); } catch { /* 已中斷 */ }
    }
    this.track?.stop();
    try {
      const closing = this.context?.close?.();
      closing?.catch?.(() => {});
    } catch { /* 已關閉 */ }
  }
}
