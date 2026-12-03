// 主播端直播效果：濾鏡與螢幕分享的鏡頭小視窗（canvas 處理後送出）、背景音樂與分頁聲音（Web Audio 混音後送出）。
// 都只在主播瀏覽器處理；頁面以 replaceTrack 換掉送出的軌道，不重新協商。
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
// compat 是瀏覽器沒有 ctx.filter 時的近似做法（相容模式）。iPhone／iPad 上的所有瀏覽器（含 Chrome）
// 都是 WebKit，canvas 濾鏡預設關閉；混合模式（globalCompositeOperation）則早已支援。
// 每一步依序執行：fill 是以該混合模式疊一層顏色；self 是把同一格畫面以該不透明度、該混合模式再畫一次。
//   黑白：saturation 疊灰色，飽和度歸零、保留亮度。
//   復古：color 疊 55% 棕褐色（取 CSS sepia 對中灰的色相與彩度）、再疊 5% 黑（等於亮度 0.95）。
//   高對比：畫面以 overlay 自疊 45%，中間調的對比斜率為 1＋0.45＝1.45，與 contrast(1.45) 相同。
//   暖色／冷色：只有 tint，少了 ctx.filter 的小幅飽和度提升。
export const FILTERS = Object.freeze([
  { code: ORIGINAL_FILTER, label: "原始", filter: null, tint: null, compat: [] },
  { code: "grayscale", label: "黑白", filter: "grayscale(1)", tint: null,
    compat: [{ operation: "saturation", fill: "#808080" }] },
  { code: "vintage", label: "復古", filter: "sepia(0.55) contrast(1.05) brightness(0.95) saturate(0.9)", tint: null,
    compat: [{ operation: "color", fill: "rgba(172, 153, 119, 0.55)" }, { operation: "source-over", fill: "rgba(0, 0, 0, 0.05)" }] },
  { code: "warm", label: "暖色", filter: "saturate(1.15)", tint: "rgba(255, 140, 40, 0.32)", compat: [] },
  { code: "cool", label: "冷色", filter: "saturate(1.05)", tint: "rgba(40, 130, 255, 0.32)", compat: [] },
  { code: "contrast", label: "高對比", filter: "contrast(1.45) saturate(1.15)", tint: null,
    compat: [{ operation: "overlay", self: 0.45 }] },
].map((item) => Object.freeze({ ...item, compat: Object.freeze(item.compat.map((step) => Object.freeze(step))) })));

// ===== 進階濾鏡（濾鏡加強）=====
// 在基本畫面之後另外畫的步驟（effects），以及用縮小再放大畫主畫面的 base；都不需要 ctx.filter，
// 所以 iPhone 的相容模式也是同樣的效果。每一步都只多畫一兩次小圖或一次填色，CPU 負擔與基本濾鏡相近：
//   柔焦：把畫面縮到 1/8 再放大（便宜的模糊），以 screen 疊 35%，有柔光感。
//   暗角：放射狀漸層，四角變暗。
//   像素化：縮到每格 16 像素再不平滑放大。
//   漫畫：提高對比與飽和（相容模式以 overlay 自疊近似），再以 multiply 疊網點。
export const EXTRA_FILTERS = Object.freeze([
  { code: "softfocus", label: "柔焦", filter: "brightness(1.04) saturate(1.05)", tint: null, compat: [],
    effects: [{ kind: "glow", scale: 0.125, alpha: 0.35, operation: "screen" }] },
  { code: "vignette", label: "暗角", filter: "contrast(1.05)", tint: null, compat: [],
    effects: [{ kind: "vignette", strength: 0.62 }] },
  { code: "pixelate", label: "像素化", filter: null, tint: null, compat: [], base: { kind: "pixelate", block: 16 } },
  { code: "comic", label: "漫畫", filter: "contrast(1.5) saturate(1.6)", tint: null,
    compat: [{ operation: "overlay", self: 0.5 }], effects: [{ kind: "halftone", size: 7, alpha: 0.22 }] },
].map((item) => Object.freeze({
  ...item,
  compat: Object.freeze(item.compat.map((step) => Object.freeze(step))),
  effects: Object.freeze((item.effects || []).map((step) => Object.freeze(step))),
  base: item.base ? Object.freeze(item.base) : null,
})));
// 主播後台的濾鏡按鈕：基本六種＋進階四種。
export const ALL_FILTERS = Object.freeze([...FILTERS, ...EXTRA_FILTERS]);

function defaultScratchCanvas() {
  try {
    if (typeof globalThis.OffscreenCanvas === "function") return new globalThis.OffscreenCanvas(1, 1);
    return globalThis.document?.createElement?.("canvas") || null;
  } catch {
    return null;
  }
}

// 有 ctx.filter 才用 CSS 濾鏡語法；否則改用上面的 compat 步驟。
export function supportsContextFilter(context) {
  return !!context && "filter" in context;
}

// iOS 會把捲出畫面的靜音 <video> 自動設成暫停，canvas 就會一直畫同一格；最多每秒請它繼續播放一次。
export const RESUME_RETRY_MS = 1000;

function defaultNow() {
  return globalThis.performance?.now?.() ?? Date.now();
}

// 以 === 比對代號，未知字串（含 __proto__ 等原型鍵）一律回傳 null。
export function findFilter(code) {
  return ALL_FILTERS.find((item) => item.code === code) || null;
}

export const DEFAULT_FRAME_RATE = 30;
// canvas 輸出的解析度上限；鏡頭 720p 不受影響，分享螢幕時超過 1080p 的畫面等比縮小。
export const MAX_OUTPUT_WIDTH = 1920;
export const MAX_OUTPUT_HEIGHT = 1080;
// 送出軌道的 contentHint：鏡頭與濾鏡偏好流暢（motion），螢幕分享偏好清晰（detail），讓文字看得清楚。
export const CAMERA_CONTENT_HINT = "motion";
export const SCREEN_CONTENT_HINT = "detail";

// 瀏覽器不支援 contentHint 時略過，不影響送出。
export function setContentHint(track, hint) {
  if (!track) return false;
  try {
    track.contentHint = hint;
    return true;
  } catch {
    return false;
  }
}

// 等比縮到上限以內；已在範圍內時維持原尺寸。
export function fitOutputSize(width, height, maxWidth = MAX_OUTPUT_WIDTH, maxHeight = MAX_OUTPUT_HEIGHT) {
  const scale = Math.min(1, maxWidth / width, maxHeight / height);
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

// ===== 鏡頭小視窗（#43）=====
// 設定由 pip.js 管理：shape 長方形（預設，維持鏡頭原本比例）或圓形；size 是小視窗寬度占畫面寬度的比例；
// x、y 是 0～1 的位置（0 靠左／上、1 靠右／下）。沒有外框也沒有陰影。
export const PIP_SIZES = Object.freeze({ small: 0.2, medium: 0.28, large: 0.36 });
export const PIP_SHAPES = Object.freeze(["rectangle", "circle"]);
export const DEFAULT_PIP = Object.freeze({ shape: "rectangle", size: "small", x: 1, y: 1 });
export const DEFAULT_PIP_ASPECT = 16 / 9;
// 邊距約畫面短邊的 3.5%。
export const PIP_MARGIN_RATIO = 0.035;
// 沒有載入小視窗設定時的樣式：右下角的圓形，直徑約短邊的 26%。
export const FALLBACK_PIP_RATIO = 0.26;
// 連麥來賓的小視窗（#24）：與鏡頭小視窗同一套繪製；預設左下角、大小「中」、長方形，不和右下角的鏡頭重疊。
export const DEFAULT_GUEST_PIP = Object.freeze({ shape: "rectangle", size: "medium", x: 0, y: 1 });

export function clampRatio(value, fallback = 1) {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : fallback;
}

// 儲存的設定可能是舊格式或被改過：不認得的值一律用預設（defaults：我的鏡頭或連麥來賓的預設值）。
export function normalizePip(value, defaults = DEFAULT_PIP) {
  const source = value && typeof value === "object" ? value : {};
  return {
    shape: PIP_SHAPES.includes(source.shape) ? source.shape : defaults.shape,
    size: Object.hasOwn(PIP_SIZES, String(source.size)) ? source.size : defaults.size,
    x: clampRatio(source.x, defaults.x),
    y: clampRatio(source.y, defaults.y),
  };
}

export function pipMargin(width, height) {
  return Math.round(Math.min(width, height) * PIP_MARGIN_RATIO);
}

// 回傳小視窗在畫面上的長方形（圓形時是外接正方形）。太高時等比縮小，一定留在邊距內。
export function pipLayout(width, height, { shape = DEFAULT_PIP.shape, size = DEFAULT_PIP.size, x = 1, y = 1, aspect = DEFAULT_PIP_ASPECT } = {}) {
  const margin = pipMargin(width, height);
  const ratio = shape === "circle" ? 1 : (Number.isFinite(aspect) && aspect > 0 ? aspect : DEFAULT_PIP_ASPECT);
  let boxWidth = width * (PIP_SIZES[size] ?? PIP_SIZES[DEFAULT_PIP.size]);
  let boxHeight = boxWidth / ratio;
  const limit = height - margin * 2;
  if (boxHeight > limit) {
    boxHeight = limit;
    boxWidth = boxHeight * ratio;
  }
  boxWidth = Math.max(1, Math.round(boxWidth));
  boxHeight = Math.max(1, Math.round(boxHeight));
  return {
    x: Math.round(margin + clampRatio(x) * Math.max(0, width - margin * 2 - boxWidth)),
    y: Math.round(margin + clampRatio(y) * Math.max(0, height - margin * 2 - boxHeight)),
    width: boxWidth, height: boxHeight,
  };
}

export function fallbackPipLayout(width, height) {
  const diameter = Math.round(Math.min(width, height) * FALLBACK_PIP_RATIO);
  const margin = pipMargin(width, height);
  return { x: width - margin - diameter, y: height - margin - diameter, width: diameter, height: diameter };
}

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

// ===== 直接處理影格（#80）=====
// 瀏覽器有 MediaStreamTrackProcessor／MediaStreamTrackGenerator／VideoFrame 時：從來源軌道直接讀影格、畫完立刻
// 做成 VideoFrame 交給輸出軌。實測（Chrome、720p30）比「等 <video> 顯示（約 15 ms）＋canvas captureStream 擷取
// （約 10 ms）」少約 20 ms；畫濾鏡本身只要 0.2～0.5 ms（canvas 2D 已在 GPU 上），所以不另外改寫成 WebGL。
// 沒有這些 API（Safari、Firefox）時照舊用 captureStream。
/** 連麥並排（鏡頭直播）的每一格：寬、高各是畫面的一半，垂直置中；上下各留四分之一高的底色。 */
export function splitPanel(width, height) {
  return { width: width / 2, height: height / 2, y: height / 4 };
}

export function frameRelaySupported(scope = globalThis) {
  return typeof scope?.MediaStreamTrackProcessor === "function" && typeof scope?.MediaStreamTrackGenerator === "function"
    && typeof scope?.VideoFrame === "function";
}

function defaultRelay() {
  return frameRelaySupported() ? {
    Processor: globalThis.MediaStreamTrackProcessor, Generator: globalThis.MediaStreamTrackGenerator, VideoFrame: globalThis.VideoFrame,
  } : null;
}

// 從來源 <video>（鏡頭或分享的螢幕）定時畫到 canvas，再以 captureStream 輸出成新的影像軌。
// 有 relay（上面）且給了來源軌道時，改成直接讀影格、畫完立刻輸出；來源軌道讀不到時仍從 <video> 畫，輸出不中斷。
// 有 overlay 時疊上鏡頭小視窗。切換濾鏡、來源或小視窗的樣式與位置都只改繪製參數，
// 同一條輸出軌持續送出，觀眾端不需要重新連線。
export class FilterPipeline {
  constructor(source, canvas, {
    frameRate = DEFAULT_FRAME_RATE, createWorker, onResize, overlay = null, pip = null, now = defaultNow,
    createScratch = defaultScratchCanvas, sourceTrack = null, relay = defaultRelay(),
  } = {}) {
    this.source = source;
    this.canvas = canvas;
    // 直接處理影格：來源軌道、API（測試可注入）、目前的讀取器與輸出寫入器。
    this.sourceTrack = sourceTrack;
    this.relay = relay || null;
    this.reader = null;
    this.readGeneration = 0;
    this.writer = null;
    this.frameInput = null;
    this.lastTimestamp = 0;
    this.overlay = overlay;
    this.setPip(pip);
    // 連麥可保留右側畫面，即使來賓暫時關閉鏡頭。
    this.guest = null;
    this.guestPip = null;
    this.splitGuest = false;
    // AR 禮物特效（ar-studio.js，AR-GIFTS.md）：{ draw(context, width, height, info), measured(ms) }；null 代表不畫。
    this.augment = null;
    // 最近一格的處理時間（ms，從開始畫到送出）；AR 開著時交給 augment.measured 判斷要不要自動關閉。
    this.lastDrawMs = null;
    this.intervalMs = frameIntervalMs(frameRate);
    this.frameRate = Math.round(1000 / this.intervalMs);
    this.createWorker = createWorker;
    this.onResize = onResize;
    this.now = now;
    // 每個來源 <video> 上次請它繼續播放的時間。
    this.resumedAt = new WeakMap();
    // 進階濾鏡用的小 canvas（縮小再放大）與快取的漸層、網點圖樣；第一次用到時才建立。
    this.createScratch = createScratch;
    this.scratch = null;
    this.effectCache = null;
    this.marker = null;
    this.current = null;
    this.context = null;
    // start() 時偵測；false 代表用 compat 混合模式（相容模式）。
    this.contextFilter = false;
    this.stream = null;
    this.track = null;
    this.ticker = null;
    this.pending = null;
    this.started = false;
    this.stopped = false;
    // 跟著來源的新影格畫（requestVideoFrameCallback）：目前監看的 <video>、回呼編號與上次因新影格畫出的時間。
    this.frameSource = null;
    this.frameHandle = null;
    this.lastFrameDrawAt = null;
  }

  setFilter(code) {
    const chosen = findFilter(code);
    if (!chosen) throw effectError("INVALID_FILTER", "未知的濾鏡。");
    this.current = chosen;
  }

  // 換主畫面來源（鏡頭 ↔ 螢幕）；新來源還沒有畫面時保留上一格，不會送出空白。
  // track：新來源的影像軌（直接處理影格用）；沒給時沿用原本的軌道。
  setSource(source, track) {
    this.source = source;
    if (track !== undefined && track !== this.sourceTrack) {
      this.sourceTrack = track;
      if (this.writer && !this.stopped) void this.readFrames(track);
    }
    if (this.ticker && !this.stopped) this.watchFrames();
  }

  // 是否正在直接讀來源軌道的影格（讀不到時退回從 <video> 畫）。
  get relaying() {
    return !!this.reader;
  }

  // 直接讀來源軌道的影格：每格畫完就輸出。軌道結束或讀取失敗時退回 <video> 的 requestVideoFrameCallback。
  async readFrames(track) {
    const generation = ++this.readGeneration;
    const previous = this.reader;
    this.reader = null;
    previous?.cancel?.().catch?.(() => {});
    if (!this.relay || !track || track.readyState === "ended" || this.stopped) return;
    let reader;
    try {
      reader = new this.relay.Processor({ track }).readable.getReader();
    } catch {
      return;
    }
    this.reader = reader;
    this.unwatchFrames();
    try {
      for (;;) {
        const { value: frame, done } = await reader.read();
        if (done || this.stopped || generation !== this.readGeneration) {
          frame?.close?.();
          break;
        }
        this.frameInput = frame;
        try {
          if (this.draw()) this.lastFrameDrawAt = this.now();
        } finally {
          this.frameInput = null;
          frame.close?.();
        }
      }
    } catch {
      // 讀取中斷（例如鏡頭被拔掉）：下面退回 <video>。
    } finally {
      if (generation === this.readGeneration) {
        this.reader = null;
        if (!this.stopped && this.ticker) this.watchFrames();
      }
    }
  }

  // 把 canvas 目前的畫面做成一格輸出（只在直接處理影格時；captureStream 會自己擷取）。
  // 上一格還沒送進輸出軌時丟掉這一格，不讓佇列越排越長而增加延遲。
  emit() {
    const writer = this.writer;
    if (!writer || this.stopped) return false;
    if (writer.desiredSize !== null && writer.desiredSize <= 0) return false;
    let frame;
    try {
      // 時間戳記（微秒）一定要遞增；來源影格與計時器補畫的格子共用同一個時鐘。
      const timestamp = Math.max(this.lastTimestamp + 1, Math.round(this.now() * 1000));
      this.lastTimestamp = timestamp;
      frame = new this.relay.VideoFrame(this.canvas, { timestamp });
    } catch {
      return false;
    }
    writer.write(frame).then(() => frame.close?.(), () => frame.close?.());
    return true;
  }

  // 低延遲：來源支援 requestVideoFrameCallback 時，鏡頭每送來一格就馬上畫，不必等下一次計時器
  // （平均少等半格，也不會因為兩個 30 fps 的節拍錯開而重複或漏掉影格）。計時器照常保留：
  // 分頁在背景、來源沒有新影格（螢幕畫面靜止、攝影機關閉）時，由計時器繼續畫。
  watchFrames() {
    // 正在直接讀來源軌道的影格：不必再跟著 <video> 畫，否則同一格會畫兩次。
    if (this.reader) {
      this.unwatchFrames();
      return;
    }
    const source = this.source;
    if (this.frameSource === source && this.frameHandle !== null) return;
    this.unwatchFrames();
    if (this.stopped || typeof source?.requestVideoFrameCallback !== "function") return;
    this.frameSource = source;
    const onFrame = () => {
      if (this.stopped || this.frameSource !== source) return;
      this.frameHandle = source.requestVideoFrameCallback(onFrame);
      if (this.draw()) this.lastFrameDrawAt = this.now();
    };
    this.frameHandle = source.requestVideoFrameCallback(onFrame);
  }

  unwatchFrames() {
    if (this.frameSource && this.frameHandle !== null) this.frameSource.cancelVideoFrameCallback?.(this.frameHandle);
    this.frameSource = null;
    this.frameHandle = null;
    this.lastFrameDrawAt = null;
  }

  // 最近一格是跟著來源的新影格畫的：計時器這次不必再畫同一格。
  get followingFrames() {
    return this.lastFrameDrawAt !== null && this.now() - this.lastFrameDrawAt < this.intervalMs * 1.5;
  }

  // 小視窗的樣式與位置（pip.js）；null 代表沿用右下角的圓形。下一格就套用，送出的軌道不變。
  setPip(pip) {
    this.pip = pip ? normalizePip(pip) : null;
  }

  // 鏡頭小視窗的來源；null 代表不畫（沒分享螢幕或主播關了攝影機）。
  setOverlay(overlay) {
    this.overlay = overlay || null;
  }

  // 鏡頭直播時左右並排；分享螢幕時將來賓畫在小視窗內。
  setGuest(element, pip = null, { split = false } = {}) {
    this.guest = element || null;
    this.guestPip = this.guest && !split ? normalizePip(pip, DEFAULT_GUEST_PIP) : null;
    this.splitGuest = split;
  }

  // 延遲測試標記：callback(context, width, height) 在每格最後呼叫，畫在濾鏡與小視窗之上；null 代表不畫。
  // 音樂頻譜（#63）：callback(context, width, height) 畫在來賓之上、延遲測試標記之下；null 代表不畫。
  setVisualizer(callback) {
    this.visualizer = typeof callback === "function" ? callback : null;
  }

  setMarker(callback) {
    this.marker = typeof callback === "function" ? callback : null;
  }

  // AR 禮物特效：畫在主畫面（含濾鏡）之上、鏡頭小視窗與連麥來賓之下，只疊在主播自己的畫面上。
  // 同一條輸出軌持續送出，開關 AR 不換軌道。
  setAugment(augment) {
    this.augment = augment && typeof augment.draw === "function" ? augment : null;
  }

  get width() { return this.canvas?.width || 0; }
  get height() { return this.canvas?.height || 0; }

  // 首頁縮圖只取有畫面的部分（broadcast.js）：連麥並排時是中間的兩格，上下的底色不放進縮圖；其他時候是整個畫面（null）。
  contentRegion() {
    const { width, height } = this;
    if (!this.splitGuest || !(width > 0 && height > 0)) return null;
    const panel = splitPanel(width, height);
    return { x: 0, y: panel.y, width, height: panel.height };
  }

  // 瀏覽器沒有 ctx.filter，濾鏡以混合模式近似（主播「連線數據」會標示）。
  get compatibilityMode() { return !!this.context && !this.contextFilter; }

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
      if (!this.context) throw effectError("UNSUPPORTED", "這個瀏覽器不支援濾鏡。");
      // 沒有 ctx.filter（例如 iPhone）不再視為不支援：canvas 與 captureStream 照常可用，濾鏡改用混合模式近似。
      this.contextFilter = supportsContextFilter(this.context);
      if (this.relay) {
        // 直接處理影格：輸出軌由 Generator 產生，每畫好一格就送出（emit）。
        this.track = new this.relay.Generator({ kind: "video" });
        this.writer = this.track.writable.getWriter();
        this.stream = null;
      } else {
        this.stream = this.canvas.captureStream(this.frameRate);
        this.track = this.stream?.getVideoTracks?.()[0] || null;
      }
      if (!this.track) throw effectError("UNSUPPORTED", "這個瀏覽器不支援濾鏡。");
      // 與鏡頭相同，頻寬不足時優先保持流暢；分享螢幕時由頁面改成 detail。
      setContentHint(this.track, CAMERA_CONTENT_HINT);
    } catch (failure) {
      this.stop();
      return Promise.reject(failure);
    }
    return new Promise((resolve, reject) => {
      this.pending = { resolve, reject };
      const maxWaitTicks = Math.max(1, Math.ceil(firstFrameTimeoutMs / this.intervalMs));
      let waited = 0;
      const tick = () => {
        // 已經跟著來源的新影格在畫：計時器這次跳過（第一格畫好之前照常畫）。
        if (!this.pending && this.followingFrames) return;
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
      if (!this.stopped) {
        this.ticker.start();
        this.watchFrames();
        if (this.relay && this.sourceTrack) void this.readFrames(this.sourceTrack);
      }
    });
  }

  // 回傳是否畫出一格；來源尚未有畫面（寬高為 0）時不畫。
  draw() {
    const { canvas, context, current } = this;
    if (this.stopped || !context || !current) return false;
    const drawStartedAt = this.now();
    this.resumePaused(this.source);
    this.resumePaused(this.overlay);
    this.resumePaused(this.guest);
    // 直接讀到的影格（VideoFrame）優先；沒有時從 <video> 畫。
    const source = this.frameInput || this.source;
    const sourceWidth = (this.frameInput ? source.displayWidth : source?.videoWidth) || 0;
    const sourceHeight = (this.frameInput ? source.displayHeight : source?.videoHeight) || 0;
    if (!(sourceWidth > 0 && sourceHeight > 0)) return false;
    // canvas 尺寸跟著來源，觀眾收到的解析度與沒經過 canvas 時相同（不是 canvas 預設的 300×150）；
    // 超過 1920×1080 時等比縮小。
    const { width, height } = fitOutputSize(sourceWidth, sourceHeight);
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
      this.onResize?.({ width, height });
    }
    const panel = this.splitGuest ? splitPanel(width, height) : null;
    try {
      if (panel) {
        // 送出保留完整鏡頭的兩格，供各個觀眾自選版面。
        if (this.contextFilter) context.filter = "none";
        context.globalCompositeOperation = "source-over";
        context.globalAlpha = 1;
        context.fillStyle = "#171820";
        context.fillRect(0, 0, width, height);
        context.save();
        try {
          context.translate(0, panel.y);
          context.beginPath();
          context.rect(0, 0, panel.width, panel.height);
          context.clip();
          this.drawPrimary(source, panel.width, panel.height, sourceWidth, sourceHeight);
        } finally {
          context.restore();
        }
      } else {
        this.drawPrimary(source, width, height, sourceWidth, sourceHeight);
      }
    } catch {
      // 來源暫時無法繪製（例如裝置切換中）時略過這一格，下一次再畫。
      return false;
    }
    if (panel) {
      try { this.drawGuestPanel(panel); } catch { /* 下一格再試 */ }
    } else {
      try { this.drawOverlay(width, height); } catch { /* 下一格再試 */ }
      try { this.drawGuest(width, height); } catch { /* 下一格再試 */ }
    }
    if (this.visualizer) {
      try {
        if (this.contextFilter) context.filter = "none";
        context.globalCompositeOperation = "source-over";
        context.globalAlpha = 1;
        this.visualizer(context, width, height);
      } catch {
        // 頻譜畫失敗只略過頻譜。
      } finally {
        context.globalAlpha = 1;
        context.globalCompositeOperation = "source-over";
      }
    }
    if (this.marker) {
      try {
        // 標記一律用純黑白、一般合成，不受濾鏡影響。
        if (this.contextFilter) context.filter = "none";
        context.globalCompositeOperation = "source-over";
        context.globalAlpha = 1;
        this.marker(context, width, height);
      } catch {
        // 標記畫失敗只略過標記，主畫面這一格照常送出。
      }
    }
    this.emit();
    this.lastDrawMs = this.now() - drawStartedAt;
    if (this.augment?.measured) {
      try { this.augment.measured(this.lastDrawMs); } catch { /* 只是量測 */ }
    }
    return true;
  }

  drawPrimary(source, width, height, sourceWidth, sourceHeight) {
    const { context, current } = this;
    context.globalCompositeOperation = "source-over";
    context.globalAlpha = 1;
    // 相容模式不碰 filter 屬性。
    if (this.contextFilter) context.filter = current.filter || "none";
    if (!current.base || !this.drawBase(source, current.base, width, height)) context.drawImage(source, 0, 0, width, height);
    if (!this.contextFilter) this.drawCompat(source, current.compat, width, height);
    if (current.tint) {
      if (this.contextFilter) context.filter = "none";
      context.globalCompositeOperation = "soft-light";
      context.fillStyle = current.tint;
      context.fillRect(0, 0, width, height);
      context.globalCompositeOperation = "source-over";
    }
    if (current.effects?.length) this.drawEffects(source, current.effects, width, height);
    if (!this.augment) return;
    context.save();
    try {
      if (this.contextFilter) context.filter = "none";
      context.globalCompositeOperation = "source-over";
      context.globalAlpha = 1;
      this.augment.draw(context, width, height, { source: this.source, frame: this.frameInput, sourceWidth, sourceHeight });
    } catch {
      // AR errors must not interrupt the video frame.
    } finally {
      context.restore();
    }
  }

  drawGuestPanel({ width, height, y }) {
    const { context, guest } = this;
    context.save();
    try {
      if (this.contextFilter) context.filter = "none";
      context.globalCompositeOperation = "source-over";
      context.globalAlpha = 1;
      context.fillStyle = "#252632";
      context.fillRect(width, y, width, height);
      if (guest?.videoWidth > 0 && guest.videoHeight > 0) {
        const scale = Math.min(width / guest.videoWidth, height / guest.videoHeight);
        const guestWidth = guest.videoWidth * scale;
        const guestHeight = guest.videoHeight * scale;
        const guestX = width + (width - guestWidth) / 2;
        const guestY = y + (height - guestHeight) / 2;
        context.drawImage(guest, guestX, guestY, guestWidth, guestHeight);
      } else {
        context.fillStyle = "#d6d7e1";
        context.font = `${Math.min(22, width / 15)}px sans-serif`;
        context.textAlign = "center";
        context.textBaseline = "middle";
        context.fillText(guest ? "正在等待來賓畫面" : "來賓鏡頭已關閉", width * 1.5, y + height / 2, width * 0.9);
      }
      context.fillStyle = "#171820";
      context.fillRect(width - 1, y, 2, height);
    } finally {
      context.restore();
    }
  }

  // ===== 進階濾鏡 =====
  // 縮小用的小 canvas：回傳已畫好來源的 { canvas, width, height }；瀏覽器不支援時回傳 null。
  shrink(source, width, height) {
    if (!this.scratch) this.scratch = this.createScratch?.() || null;
    const scratch = this.scratch;
    const context = scratch?.getContext?.("2d");
    if (!context) return null;
    if (scratch.width !== width || scratch.height !== height) {
      scratch.width = width;
      scratch.height = height;
    }
    context.imageSmoothingEnabled = true;
    context.drawImage(source, 0, 0, width, height);
    return { canvas: scratch, width, height };
  }

  // 主畫面的特殊畫法（像素化）；畫不出來時回傳 false，改用一般畫法。
  drawBase(source, base, width, height) {
    if (base.kind !== "pixelate") return false;
    const small = this.shrink(source, Math.max(1, Math.ceil(width / base.block)), Math.max(1, Math.ceil(height / base.block)));
    if (!small) return false;
    const { context } = this;
    context.imageSmoothingEnabled = false;
    try {
      context.drawImage(small.canvas, 0, 0, small.width, small.height, 0, 0, width, height);
    } finally {
      context.imageSmoothingEnabled = true;
    }
    return true;
  }

  drawEffects(source, effects, width, height) {
    const { context } = this;
    for (const effect of effects) {
      context.save();
      try {
        if (this.contextFilter) context.filter = "none";
        context.globalAlpha = 1;
        context.globalCompositeOperation = "source-over";
        if (effect.kind === "glow") this.drawGlow(source, effect, width, height);
        else if (effect.kind === "vignette") this.drawVignette(effect, width, height);
        else if (effect.kind === "halftone") this.drawHalftone(effect, width, height);
      } catch {
        // 單一效果失敗只略過這一步，畫面照常送出。
      } finally {
        context.restore();
      }
    }
  }

  drawGlow(source, effect, width, height) {
    const small = this.shrink(source, Math.max(1, Math.round(width * effect.scale)), Math.max(1, Math.round(height * effect.scale)));
    if (!small) return;
    const { context } = this;
    context.globalCompositeOperation = effect.operation;
    context.globalAlpha = effect.alpha;
    context.imageSmoothingEnabled = true;
    context.drawImage(small.canvas, 0, 0, small.width, small.height, 0, 0, width, height);
  }

  cached(key, create) {
    if (!this.effectCache || this.effectCache.context !== this.context) this.effectCache = { context: this.context, items: new Map() };
    if (!this.effectCache.items.has(key)) this.effectCache.items.set(key, create());
    return this.effectCache.items.get(key);
  }

  drawVignette(effect, width, height) {
    const { context } = this;
    const gradient = this.cached(`vignette:${width}x${height}:${effect.strength}`, () => {
      const radius = Math.hypot(width, height) / 2;
      const value = context.createRadialGradient(width / 2, height / 2, radius * 0.45, width / 2, height / 2, radius);
      value.addColorStop(0, "rgba(0, 0, 0, 0)");
      value.addColorStop(1, `rgba(0, 0, 0, ${effect.strength})`);
      return value;
    });
    context.fillStyle = gradient;
    context.fillRect(0, 0, width, height);
  }

  drawHalftone(effect, width, height) {
    const { context } = this;
    const pattern = this.cached(`halftone:${effect.size}`, () => {
      const tile = this.createScratch?.();
      const tileContext = tile?.getContext?.("2d");
      if (!tileContext) return null;
      tile.width = effect.size;
      tile.height = effect.size;
      tileContext.fillStyle = "#000";
      tileContext.beginPath();
      tileContext.arc(effect.size / 2, effect.size / 2, effect.size * 0.3, 0, Math.PI * 2);
      tileContext.fill();
      return context.createPattern(tile, "repeat");
    });
    if (!pattern) return;
    context.globalCompositeOperation = "multiply";
    if (context.globalCompositeOperation !== "multiply") return;
    context.globalAlpha = effect.alpha;
    context.fillStyle = pattern;
    context.fillRect(0, 0, width, height);
  }

  // 相容模式：依序以混合模式疊色或自疊畫面；結束時回到一般合成。
  drawCompat(source, steps, width, height) {
    const { context } = this;
    try {
      for (const step of steps || []) {
        context.globalCompositeOperation = step.operation;
        // 瀏覽器會忽略不支援的混合模式設定；這時跳過這一步，避免整個畫面被一般疊色蓋住。
        if (context.globalCompositeOperation !== step.operation) continue;
        if (step.fill) {
          context.fillStyle = step.fill;
          context.fillRect(0, 0, width, height);
        } else {
          context.globalAlpha = step.self;
          context.drawImage(source, 0, 0, width, height);
          context.globalAlpha = 1;
        }
      }
    } finally {
      context.globalAlpha = 1;
      context.globalCompositeOperation = "source-over";
    }
  }

  // 來源 <video> 被暫停（iOS 捲出畫面時）就請它繼續播放；同一個元素最多每秒一次，失敗留到下一次。
  resumePaused(element) {
    if (!element || element.paused !== true || typeof element.play !== "function") return false;
    const now = this.now();
    const last = this.resumedAt.get(element);
    if (last !== undefined && now - last < RESUME_RETRY_MS) return false;
    this.resumedAt.set(element, now);
    try {
      element.play()?.catch?.(() => {});
    } catch {
      // 例如瀏覽器暫時不允許播放；下一次再試。
    }
    return true;
  }

  drawOverlay(width, height) {
    return this.drawPip(this.overlay, this.pip, width, height);
  }

  drawGuest(width, height) {
    return this.guest ? this.drawPip(this.guest, this.guestPip, width, height) : false;
  }

  // 長方形畫整個鏡頭；圓形取鏡頭中央的正方形再裁切。都不描邊、沒有陰影；鏡頭還沒有畫面時不畫。
  // pip 為 null 時是沒有載入小視窗設定的舊樣式（右下角圓形）。
  drawPip(overlay, pip, width, height) {
    const { context } = this;
    const overlayWidth = overlay?.videoWidth || 0;
    const overlayHeight = overlay?.videoHeight || 0;
    if (!(overlayWidth > 0 && overlayHeight > 0)) return false;
    const circle = !pip || pip.shape === "circle";
    const box = pip ? pipLayout(width, height, { ...pip, aspect: overlayWidth / overlayHeight }) : fallbackPipLayout(width, height);
    const side = Math.min(overlayWidth, overlayHeight);
    const crop = circle
      ? { x: (overlayWidth - side) / 2, y: (overlayHeight - side) / 2, width: side, height: side }
      : { x: 0, y: 0, width: overlayWidth, height: overlayHeight };
    context.save();
    try {
      if (this.contextFilter) context.filter = "none";
      context.globalCompositeOperation = "source-over";
      if (circle) {
        context.beginPath();
        context.arc(box.x + box.width / 2, box.y + box.height / 2, box.width / 2, 0, Math.PI * 2);
        context.closePath();
        context.clip();
      }
      context.drawImage(overlay, crop.x, crop.y, crop.width, crop.height, box.x, box.y, box.width, box.height);
    } finally {
      context.restore();
    }
    return true;
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.ticker?.stop();
    this.ticker = null;
    this.unwatchFrames();
    this.readGeneration += 1;
    this.reader?.cancel?.().catch?.(() => {});
    this.reader = null;
    this.writer?.close?.().catch?.(() => {});
    this.writer = null;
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
// 自動避讓（#63）時背景音樂降到原本的 30%。
export const DUCK_RATIO = 0.3;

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
// 音樂 → musicGain ─┼→ MediaStreamDestination（送給觀眾的混音軌）
//   │  分頁聲音 → tabGain ─┘（分享螢幕時才接上；分頁本身已在播放，不進本機監聽）
//   └→ monitorGain → 本機喇叭（本機監聽，預設 0）
// 麥克風靜音由頁面關閉原始麥克風軌，這裡的混音軌保持啟用，音樂與分頁聲音照常送出。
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
    this.tabSource = null;
    this.tabGain = null;
    this.createAudio = createAudio;
    this.onMusicState = onMusicState;
    // 連麥（#24）：來賓輸入與不含來賓的第二個輸出都在連麥開始時才建立，沒連麥時的混音圖與原本相同。
    this.guestSource = null;
    this.guestGain = null;
    this.guestVolume = 1;
    this.minusDestination = null;
    this.minusTrack = null;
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

  // 換掉麥克風輸入（演出模式切換時）：混音軌不變，觀眾不用換軌；失敗時保留原本的輸入並回傳 false。
  setMicrophone(micStream) {
    if (this.closed) return false;
    let source;
    try {
      source = this.context.createMediaStreamSource(micStream);
      source.connect(this.micGain);
    } catch {
      return false;
    }
    const previous = this.micSource;
    this.micSource = source;
    try { previous?.disconnect(); } catch { /* 已中斷 */ }
    return true;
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
    // 自動避讓（#63）中，手動調整的音量也套用避讓比例。
    this.setGain(this.musicGain, this.musicVolume * (this.ducked ? DUCK_RATIO : 1));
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

  // 分享螢幕時一併送出的分頁聲音；傳 null 中斷。成功接上回傳 true。
  setTabAudio(stream) {
    if (this.closed) return false;
    this.clearTabAudio();
    if (!stream) return false;
    try {
      if (!this.tabGain) {
        this.tabGain = this.context.createGain();
        this.tabGain.connect(this.destination);
        // 頻譜開著時，後來才接上的分頁聲音也一起分析（#63）。
        if (this.visualAnalyser) this.tabGain.connect(this.visualAnalyser);
        // 連麥中才接上的分頁聲音，來賓也要聽得到。
        if (this.minusDestination) this.tabGain.connect(this.minusDestination);
      }
      this.tabSource = this.context.createMediaStreamSource(stream);
      this.tabSource.connect(this.tabGain);
      return true;
    } catch {
      this.clearTabAudio();
      return false;
    }
  }

  clearTabAudio() {
    try { this.tabSource?.disconnect(); } catch { /* 已中斷 */ }
    this.tabSource = null;
  }

  get hasTabAudio() { return !!this.tabSource; }

  // ===== 連麥（#24）=====
  // 第二個輸出：麥克風、背景音樂與分頁聲音，不含來賓（mix-minus），只送給來賓自己的下行。
  // 回傳輸出軌；瀏覽器不支援時回傳 null，呼叫端不開始連麥。
  enableMixMinus() {
    if (this.closed) return null;
    if (this.minusDestination) return this.minusTrack;
    try {
      const destination = this.context.createMediaStreamDestination();
      const track = destination.stream?.getAudioTracks?.()[0] || null;
      if (!track) return null;
      for (const node of [this.micGain, this.musicGain, this.tabGain]) node?.connect(destination);
      this.minusDestination = destination;
      this.minusTrack = track;
      return track;
    } catch {
      return null;
    }
  }

  disableMixMinus() {
    const destination = this.minusDestination;
    const track = this.minusTrack;
    this.minusDestination = null;
    this.minusTrack = null;
    if (!destination) return;
    for (const node of [this.micGain, this.musicGain, this.tabGain]) {
      try { node?.disconnect(destination); } catch { /* 已中斷 */ }
    }
    track?.stop();
  }

  // 來賓的聲音：接進送給一般觀眾的混音與主播自己的喇叭（主播要聽得到來賓），不接進 mix-minus。
  // 傳 null 中斷；成功回傳 true。
  setGuest(stream) {
    if (this.closed) return false;
    this.clearGuest();
    if (!stream) return false;
    try {
      if (!this.guestGain) {
        this.guestGain = this.context.createGain();
        this.guestGain.connect(this.destination);
        this.guestGain.connect(this.context.destination);
        if (this.visualAnalyser) this.guestGain.connect(this.visualAnalyser);
        this.setGain(this.guestGain, this.guestVolume);
      }
      this.guestSource = this.context.createMediaStreamSource(stream);
      this.guestSource.connect(this.guestGain);
      return true;
    } catch {
      this.clearGuest();
      return false;
    }
  }

  clearGuest() {
    try { this.guestSource?.disconnect(); } catch { /* 已中斷 */ }
    this.guestSource = null;
  }

  // ===== 音樂視覺化與自動避讓（#63）=====
  // 頻譜：分析送給觀眾的聲音（麥克風、音樂、分頁聲音、來賓）；第一次需要時才建立，沒開時混音圖不變。
  analyser() {
    if (this.closed) return null;
    if (!this.visualAnalyser) {
      try {
        const analyser = this.context.createAnalyser();
        analyser.fftSize = 128;
        analyser.smoothingTimeConstant = 0.8;
        for (const node of [this.micGain, this.musicGain, this.tabGain, this.guestGain]) node?.connect(analyser);
        this.visualAnalyser = analyser;
      } catch {
        return null;
      }
    }
    return this.visualAnalyser;
  }

  // 麥克風音量（0～1 的 RMS）：給自動避讓判斷主播有沒有在講話；第一次需要時才建立。
  micLevel() {
    if (this.closed) return 0;
    if (!this.levelAnalyser) {
      try {
        const analyser = this.context.createAnalyser();
        analyser.fftSize = 512;
        this.micGain.connect(analyser);
        this.levelAnalyser = analyser;
        this.levelBuffer = new Float32Array(analyser.fftSize);
      } catch {
        return 0;
      }
    }
    this.levelAnalyser.getFloatTimeDomainData(this.levelBuffer);
    let sum = 0;
    for (const value of this.levelBuffer) sum += value * value;
    return Math.sqrt(sum / this.levelBuffer.length);
  }

  // 壓低或恢復背景音樂：壓低要快（約 0.05 秒），恢復慢一點（約 0.35 秒），聽起來不突兀。
  setDucked(ducked) {
    const next = !!ducked;
    if (this.closed || next === !!this.ducked) return;
    this.ducked = next;
    const param = this.musicGain?.gain;
    if (!param) return;
    const value = this.musicVolume * (next ? DUCK_RATIO : 1);
    if (typeof param.setTargetAtTime === "function") param.setTargetAtTime(value, this.context.currentTime || 0, next ? 0.05 : 0.35);
    else param.value = value;
  }

  // 0～1；觀眾與主播喇叭聽到的來賓音量一起調整，0 等於靜音來賓。
  setGuestVolume(value) {
    this.guestVolume = clampVolume(value, 1);
    this.setGain(this.guestGain, this.guestVolume);
  }

  get hasGuest() { return !!this.guestSource; }

  // 混音器不是在點擊當下建立時，AudioContext 可能被自動播放限制暫停；盡量恢復，失敗不影響直播。
  async resume() {
    if (!this.closed && this.context.state === "suspended") await this.context.resume();
  }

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
    this.clearTabAudio();
    this.clearGuest();
    this.disableMixMinus();
    for (const node of [this.micSource, this.micGain, this.musicGain, this.monitorGain, this.tabGain, this.guestGain,
      this.visualAnalyser, this.levelAnalyser]) {
      try { node?.disconnect(); } catch { /* 已中斷 */ }
    }
    this.track?.stop();
    try {
      const closing = this.context?.close?.();
      closing?.catch?.(() => {});
    } catch { /* 已關閉 */ }
  }
}

// ===== 螢幕分享 =====
export const SCREEN_UNSUPPORTED_MESSAGE = "這個瀏覽器不支援螢幕分享（手機瀏覽器目前無法分享螢幕），請改用電腦版 Chrome 或 Edge。";

// 需要安全來源（localhost／HTTPS）與 getDisplayMedia；手機瀏覽器沒有這個 API。
export function screenShareSupported(mediaDevices, secureContext = true) {
  return !!secureContext && typeof mediaDevices?.getDisplayMedia === "function";
}

// 解析度上限 1080p（ideal／max 只會縮小，不會因為螢幕較小而失敗）；影格率最多 30。
// selfBrowserSurface：選單不列出主播後台自己的分頁，避免畫面無限重複。
// systemAudio：只收分頁聲音，不收整台電腦的聲音（可能包含觀眾頁的直播聲音而形成回音）。
// 不支援這些選項的瀏覽器會忽略它們。
export function screenCaptureOptions({ audio = false } = {}) {
  return {
    video: {
      width: { max: MAX_OUTPUT_WIDTH },
      height: { max: MAX_OUTPUT_HEIGHT },
      frameRate: { ideal: DEFAULT_FRAME_RATE, max: DEFAULT_FRAME_RATE },
    },
    audio: !!audio,
    selfBrowserSurface: "exclude",
    systemAudio: "exclude",
  };
}

// getDisplayMedia 需要使用者點擊：呼叫端必須在點擊處理函式中、任何 await 之前呼叫。
export function captureScreen(mediaDevices, { audio = false } = {}) {
  return mediaDevices.getDisplayMedia(screenCaptureOptions({ audio }));
}

const SCREEN_ERROR_MESSAGES = Object.freeze({
  NotAllowedError: "已取消分享螢幕（或系統未允許瀏覽器錄製螢幕），畫面維持鏡頭。",
  NotFoundError: "找不到可以分享的畫面，畫面維持鏡頭。",
  NotReadableError: "無法擷取螢幕畫面，請關閉其他正在錄影或分享螢幕的軟體後再試。",
  AbortError: "螢幕分享被中斷，畫面維持鏡頭，請再試一次。",
  InvalidStateError: "請直接點「分享螢幕」按鈕再試一次。",
  NotSupportedError: "這個瀏覽器無法分享螢幕，請改用電腦版 Chrome 或 Edge。",
  TypeError: "這個瀏覽器無法分享螢幕，請改用電腦版 Chrome 或 Edge。",
});

export function screenShareErrorMessage(error) {
  const name = error?.name;
  return (typeof name === "string" && Object.hasOwn(SCREEN_ERROR_MESSAGES, name))
    ? SCREEN_ERROR_MESSAGES[name] : "無法開始分享螢幕，畫面維持鏡頭，請再試一次。";
}
