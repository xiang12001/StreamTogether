/**
 * 3D 禮物特效的調度（GIFT-3D.md，#94）：決定用 3D（gift-3d.js＋Three.js）還是平面（gifts.js 的 GiftAlerts），
 * 負責排隊、連送，以及「禮物特效」按鈕的三段（3D／簡易／關）。
 *
 * watch.js／broadcast.js 用 globalThis.StreamTogetherGiftFx?.attach(...) 取得物件，用法和 GiftAlerts 相同
 * （show／clear／setEnabled）；這個檔案沒載入時，兩個頁面照舊只用 GiftAlerts。
 * 暖機：頁面 load 之後閒置時（requestIdleCallback；沒有就等 1.5 秒）才 dynamic import Three.js、建立 renderer、
 * 編譯四級的著色器。偏好是簡易／關、減少動態或沒有 WebGL 時不暖機。暖機完成前收到的禮物直接用平面特效，不等；
 * 載入失敗就一直用平面特效，頁面不會壞。
 * 寄件人名稱與 ×N 一律用 textContent；動畫只在頁面上的 canvas，不畫進主播送出的影像。
 */
import { GIFT_ALERT_RUSH_MS, MAX_GIFT_COMBO, MAX_QUEUED_GIFT_ALERTS } from "./gifts.js";

export const GIFT_FX_MODES = Object.freeze(["3d", "simple", "off"]);
export const GIFT_FX_LABELS = Object.freeze({ "3d": "3D", simple: "簡易", off: "關" });
// 依價格分級：不寫死禮物代號，不認識的禮物照價格落在對應的等級；價格缺少或格式錯誤時用最低一級。
export const GIFT_3D_TIERS = Object.freeze([
  Object.freeze({ name: "crown", label: "皇冠級", minPrice: 500, duration: 5000, emoji: "👑" }),
  Object.freeze({ name: "rocket", label: "火箭級", minPrice: 200, duration: 4000, emoji: "🚀" }),
  Object.freeze({ name: "cake", label: "蛋糕級", minPrice: 50, duration: 3500, emoji: "🍰" }),
  Object.freeze({ name: "rose", label: "玫瑰級", minPrice: 0, duration: 2500, emoji: "🌹" }),
]);
// 降級條件：連續 3 個「一秒」平均每幀都超過 33 ms（低於約 30 fps）。
export const FRAME_BUDGET_MS = 33;
export const SLOW_FRAME_SECONDS = 3;
// 單一幀間隔超過這個值，視為分頁切換或一次性的卡頓，不計入平均。
export const MAX_FRAME_GAP_MS = 250;
// 排隊超過這個時間就算過期（約等於 10 則排隊、每則 1.5 秒加上第一則的長度）；分頁隱藏或回到前景時清掉。
export const GIFT_QUEUE_TTL_MS = 20_000;
export const ENGINE_LOAD_TIMEOUT_MS = 10_000;
// 暖機排在頁面 load 之後的閒置時間；瀏覽器沒有 requestIdleCallback 時改等這麼久。
export const WARMUP_FALLBACK_DELAY_MS = 1500;
// 頁面一直很忙、等不到閒置時，最多等這麼久就暖機（requestIdleCallback 的 timeout）。
export const WARMUP_IDLE_TIMEOUT_MS = 5000;
// 暖機最後讓文字層與畫布「出現」兩幀再停這麼久（幾乎透明）；分頁隱藏、畫面不更新時最多等 PRESHOW_MAX_MS。
export const PRESHOW_HOLD_MS = 100;
export const PRESHOW_MAX_MS = 400;
// 每頁一個 WebGLRenderer：觀看頁 pixelRatio 最多 1.5；主播頁正在編碼送出影像，固定 1。
export const PIXEL_RATIO_CAP = Object.freeze({ watch: 1.5, studio: 1 });
// 兩頁都預設 3D（主播頁也是，使用者決定）；存過偏好的瀏覽器照舊用存的值。
export const DEFAULT_GIFT_FX_MODE = Object.freeze({ watch: "3d", studio: "3d" });
export const GIFT_FX_MODE_KEYS = Object.freeze({
  watch: "streamtogether.giftfx.mode", studio: "streamtogether.giftfx.studio.mode",
});
// 原本的兩段開關（loadDanmakuPreference 的 "on"／"off"）；換成三段後仍尊重「關」，也同步寫回，
// 這樣 gift-fx.js 沒載入時，watch.js／broadcast.js 自己的開關也記得。
export const LEGACY_GIFT_FX_KEYS = Object.freeze({ watch: "streamtogether.giftfx", studio: "streamtogether.giftfx.studio" });
// 自動降級（幀時間過長）記在 sessionStorage：這次瀏覽（含重新整理）都用平面特效，關掉分頁後重來。
export const GIFT_FX_DEGRADED_KEY = "streamtogether.giftfx.degraded";
export const DEGRADE_REASONS = Object.freeze({
  "no-webgl": "這個瀏覽器不支援 WebGL",
  "reduced-motion": "系統設定了減少動態效果",
  "context-lost": "顯示卡的 WebGL 暫時無法使用",
  slow: "畫面更新太慢（連續幾秒每幀超過 33 毫秒）",
  "load-failed": "3D 元件載入失敗",
  error: "3D 特效發生錯誤",
});
const PREVIEW_SENDER = "預覽";
// 與 gifts.js 的 GiftAlerts 相同：伺服器算出的名字顏色，格式不符就不套用。
const NAME_COLOR_PATTERN = /^#[0-9a-f]{6}$/;

export function giftTier(price) {
  const value = Number.isFinite(price) ? price : 0;
  return GIFT_3D_TIERS.find((tier) => value >= tier.minPrice) || GIFT_3D_TIERS.at(-1);
}

// 後面還有人排隊時一律縮短（和 GiftAlerts 相同的 GIFT_ALERT_RUSH_MS）。
export function giftFxDuration(tier, waiting = 0) {
  return waiting > 0 ? GIFT_ALERT_RUSH_MS : tier.duration;
}

export function nextGiftFxMode(mode) {
  const index = GIFT_FX_MODES.indexOf(mode);
  return GIFT_FX_MODES[(index + 1) % GIFT_FX_MODES.length];
}

function storageOf(name) {
  try {
    return globalThis[name] ?? null;
  } catch {
    // 封鎖網站資料時，讀 localStorage／sessionStorage 本身就會丟出例外。
    return null;
  }
}

export function loadGiftFxMode(page, storage = storageOf("localStorage")) {
  try {
    const value = storage?.getItem(GIFT_FX_MODE_KEYS[page]);
    if (GIFT_FX_MODES.includes(value)) return value;
    if (storage?.getItem(LEGACY_GIFT_FX_KEYS[page]) === "off") return "off";
  } catch {
    // 無痕視窗或封鎖網站資料：用預設值，不記住。
  }
  return DEFAULT_GIFT_FX_MODE[page];
}

export function storeGiftFxMode(page, mode, storage = storageOf("localStorage")) {
  try {
    storage?.setItem(GIFT_FX_MODE_KEYS[page], mode);
    storage?.setItem(LEGACY_GIFT_FX_KEYS[page], mode === "off" ? "off" : "on");
  } catch {
    // 無法保存只影響下次載入，本頁照目前的選擇運作。
  }
}

export function prefersReducedMotion(win = globalThis) {
  try {
    return win?.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches === true;
  } catch {
    return false;
  }
}

// 先用一個暫時的 canvas 試 WebGL，沒有就不必下載 Three.js；試完立刻釋放這個 context。
export function webglAvailable(doc = globalThis.document) {
  try {
    const canvas = doc?.createElement?.("canvas");
    const gl = canvas?.getContext?.("webgl2") || canvas?.getContext?.("webgl");
    if (!gl) return false;
    gl.getExtension?.("WEBGL_lose_context")?.loseContext?.();
    return true;
  } catch {
    return false;
  }
}

/** 幀時間監看：每秒算一次平均，連續 seconds 秒都超過 budget 就回傳 true（要降級）。 */
export class FrameMonitor {
  constructor({ budget = FRAME_BUDGET_MS, seconds = SLOW_FRAME_SECONDS, maxGap = MAX_FRAME_GAP_MS } = {}) {
    this.budget = budget;
    this.seconds = seconds;
    this.maxGap = maxGap;
    this.slowSeconds = 0;
    this.restart();
  }

  // 每段演出開始時呼叫：演出之間的空檔不算進幀時間；連續變慢的秒數保留，下一段接著算。
  restart() {
    this.last = null;
    this.windowStart = null;
    this.windowFrames = 0;
    this.windowTime = 0;
  }

  frame(now) {
    if (this.last === null) {
      this.last = now;
      this.windowStart = now;
      return false;
    }
    const delta = now - this.last;
    this.last = now;
    if (!(delta > 0) || delta > this.maxGap) {
      this.windowStart = now;
      this.windowFrames = 0;
      this.windowTime = 0;
      return false;
    }
    this.windowFrames += 1;
    this.windowTime += delta;
    if (now - this.windowStart < 1000) return false;
    const average = this.windowTime / this.windowFrames;
    this.slowSeconds = average > this.budget ? this.slowSeconds + 1 : 0;
    this.windowStart = now;
    this.windowFrames = 0;
    this.windowTime = 0;
    return this.slowSeconds >= this.seconds;
  }
}

// 只接受形狀正確的事件（規則與 GiftAlerts 相同）；保留原始資料，退回平面特效時原樣交給 GiftAlerts。
function giftEvent(data) {
  const gift = data?.gift;
  if (typeof data?.sender !== "string" || typeof gift?.name !== "string" || typeof gift?.emoji !== "string") return null;
  return {
    data,
    sender: data.sender,
    color: typeof data.color === "string" && NAME_COLOR_PATTERN.test(data.color) ? data.color : null,
    code: typeof gift.code === "string" ? gift.code : gift.name,
    name: gift.name,
    emoji: gift.emoji,
    price: Number.isInteger(gift.price) && gift.price > 0 ? gift.price : 0,
    count: 1,
  };
}

// 預設的 3D 元件載入：暖機時才下載 Three.js 與 gift-3d.js（瀏覽器會快取，同一頁只載一次）。
async function loadDefaultEngine() {
  const [THREE, { Gift3DEngine }] = await Promise.all([
    import("./vendor/three/three.module.min.js"),
    import("./gift-3d.js"),
  ]);
  return (options) => new Gift3DEngine({ THREE, ...options });
}

// DevTools Performance 看得到的時間點（gift-fx:warmup-start 等），量測暖機各段用；不支援時略過。
function mark(name) {
  try {
    globalThis.performance?.mark?.(`gift-fx:${name}`);
  } catch {
    // 量測用，失敗不影響特效。
  }
}

const roundMs = (value) => Math.round(value * 10) / 10;
const initialWarm = () => ({ state: "idle", reason: null, startedMs: null, readyMs: null, phases: null });

function withTimeout(promise, ms, setTimer, clearTimer) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimer(timer)),
    new Promise((_, reject) => { timer = setTimer(() => reject(new Error("3D 元件載入逾時")), ms); }),
  ]);
}

export class GiftFx {
  constructor({
    page, alerts, toggle = null, preview = null,
    doc = globalThis.document, win = globalThis,
    storage = storageOf("localStorage"), session = storageOf("sessionStorage"),
    loadEngine = loadDefaultEngine, now = () => globalThis.performance?.now?.() ?? Date.now(),
    setTimeout = (callback, delay) => globalThis.setTimeout(callback, delay),
    clearTimeout = (id) => globalThis.clearTimeout(id),
    webgl = () => webglAvailable(doc), reducedMotion = () => prefersReducedMotion(win),
  }) {
    this.page = page;
    this.alerts = alerts;
    this.toggle = toggle;
    this.previewSelect = preview;
    this.doc = doc;
    this.win = win;
    this.storage = storage;
    this.session = session;
    this.loadEngine = loadEngine;
    this.now = now;
    this.setTimer = setTimeout;
    this.clearTimer = clearTimeout;
    this.hasWebgl = webgl;
    this.reducedMotion = reducedMotion;
    this.monitor = new FrameMonitor();
    this.queue = [];
    this.current = null;
    this.engine = null;
    // 暖機（載入 Three.js、建立 renderer、編譯著色器）：狀態 idle／scheduled／loading／ready／skipped／failed。
    this.warm = initialWarm();
    this.warmLoad = null;
    // 每次釋放 WebGL 就加一：釋放前開始、釋放後才完成的暖機結果不再使用。
    this.generation = 0;
    this.stage = null;
    this.endTimer = null;
    this.paused = false;
    this.degradedReason = this.readDegraded();
    // 最近幾段 3D 演出的幀時間（量測與除錯用）：{ tier, frames, averageMs, maxMs }。
    this.history = [];
    this.mode = loadGiftFxMode(page, storage);
    this.alerts.setEnabled(this.mode !== "off");
    this.bind();
    this.renderToggle();
    // 頁面 load 之後才排暖機，不和頁面本身的載入搶時間。
    if (this.doc?.readyState === "complete") this.scheduleWarmUp();
    else this.win?.addEventListener?.("load", () => this.scheduleWarmUp(), { once: true });
  }

  bind() {
    this.toggle?.addEventListener?.("click", () => this.setMode(nextGiftFxMode(this.mode)));
    this.previewSelect?.addEventListener?.("change", () => {
      const name = this.previewSelect.value;
      // 選完立刻回到「預覽特效」，同一級可以再選一次。
      this.previewSelect.value = "";
      if (name) this.preview(name);
    });
    this.doc?.addEventListener?.("visibilitychange", () => this.visibilityChanged());
    // 關閉或離開頁面：釋放 WebGL；從往返快取回來時再暖機。
    this.win?.addEventListener?.("pagehide", () => this.dispose());
    this.win?.addEventListener?.("pageshow", (event) => {
      if (event?.persisted) this.scheduleWarmUp();
    });
  }

  readDegraded() {
    try {
      return this.session?.getItem(GIFT_FX_DEGRADED_KEY) === "slow" ? "slow" : null;
    } catch {
      return null;
    }
  }

  renderToggle() {
    if (!this.toggle) return;
    this.toggle.textContent = `禮物特效：${GIFT_FX_LABELS[this.mode]}`;
    this.toggle.setAttribute("aria-pressed", String(this.mode !== "off"));
    const reason = this.mode === "3d" && this.degradedReason ? `（目前改用簡易：${DEGRADE_REASONS[this.degradedReason]}）` : "";
    this.toggle.title = `切換禮物特效：3D → 簡易 → 關${reason}`;
  }

  setMode(mode) {
    if (!GIFT_FX_MODES.includes(mode)) return;
    this.mode = mode;
    storeGiftFxMode(this.page, mode, this.storage);
    // 換模式時立即清掉正在播與排隊的特效；聊天室禮物行、排行榜與語音不受影響。
    this.clear();
    this.alerts.setEnabled(mode !== "off");
    this.renderToggle();
    // 切到 3D 才暖機（閒置時），切換當下不會卡。
    if (mode === "3d") this.scheduleWarmUp();
  }

  // 與 GiftAlerts 相同的開關介面（watch.js／broadcast.js 在 gift-fx.js 接手時不會呼叫，留著相容）。
  setEnabled(enabled) {
    if (enabled !== true) this.setMode("off");
    else if (this.mode === "off") this.setMode(DEFAULT_GIFT_FX_MODE[this.page]);
  }

  // 3D 可不可用：沒有 WebGL、減少動態或已降級時改用平面。WebGL 只檢查一次；減少動態每次都看系統設定。
  can3D() {
    if (this.degradedReason) return false;
    if (this.webglChecked === undefined) this.webglChecked = this.hasWebgl() === true;
    if (!this.webglChecked) {
      this.degradedReason = "no-webgl";
      this.renderToggle();
      return false;
    }
    return !this.reducedMotion();
  }

  // 回傳 "shown"、"queued"、"combo"、"dropped"、"off" 或 "flat"（交給平面特效），方便測試與除錯。
  // 暖機還沒完成的禮物直接用平面特效，不等（送禮那一刻不卡）；之後的禮物才用 3D。
  show(data) {
    const event = giftEvent(data);
    if (!event) return "dropped";
    if (this.mode === "off") return "off";
    if (this.mode === "3d" && this.isReady() && this.can3D()) return this.enqueue(event);
    if (this.mode === "3d" && !this.isReady()) this.scheduleWarmUp();
    this.alerts.show(data);
    return "flat";
  }

  // 主播後台「預覽特效」：只在這一頁播放，不送任何 socket 事件、不扣點。不論目前模式，能用 3D 就用 3D；
  // 還沒暖機時先暖機（主播自己按的，等暖機完成再播，回傳 "pending"）。
  preview(name) {
    const tier = GIFT_3D_TIERS.find((item) => item.name === name);
    if (!tier) return "dropped";
    const data = {
      sender: PREVIEW_SENDER, color: null,
      gift: { code: `preview-${tier.name}`, name: tier.label, emoji: tier.emoji, price: Math.max(tier.minPrice, 10) },
    };
    if (!this.can3D()) {
      if (this.mode === "off") return "off";
      this.alerts.show(data);
      return "flat";
    }
    if (this.isReady()) return this.enqueue(giftEvent(data));
    const generation = this.generation;
    this.warmUp({ force: true }).then((engine) => {
      if (generation !== this.generation) return;
      if (engine) this.enqueue(giftEvent(data));
      else if (this.mode !== "off") this.alerts.show(data);
    });
    return "pending";
  }

  enqueue(event) {
    event.receivedAt = this.now();
    // 和最後一則（還在排隊的，或正在播的）同一人、同一種禮物：只加次數，不重播、不延長時間。
    const last = this.queue.length ? this.queue.at(-1) : this.current?.event;
    if (last && last.sender === event.sender && last.code === event.code && last.count < MAX_GIFT_COMBO) {
      last.count += 1;
      if (last === this.current?.event) this.combo(last.count);
      return "combo";
    }
    if (!this.current && !this.paused) {
      this.start(event);
      return "shown";
    }
    if (this.queue.length >= MAX_QUEUED_GIFT_ALERTS) return "dropped";
    this.queue.push(event);
    return "queued";
  }

  // 只在暖機完成後呼叫（show／preview／排隊都先確認過），所以這裡同步開演，不等任何載入。
  start(event) {
    const engine = this.engine;
    if (!engine || !this.isReady()) {
      // 保險：3D 不能用時交給平面特效，連送次數照樣累加。
      for (let index = 0; index < event.count; index += 1) this.alerts.show(event.data);
      return;
    }
    const tier = giftTier(event.price);
    const duration = giftFxDuration(tier, this.queue.length);
    const current = {
      event, tier, duration, remaining: duration, startedAt: null, playing: false,
      frames: 0, frameTime: 0, maxFrame: 0, lastFrame: null,
    };
    this.current = current;
    this.renderCaption(current);
    this.monitor.restart();
    engine.play({ tier: tier.name, duration, count: event.count });
    current.playing = true;
    if (this.paused) {
      engine.pause();
      return;
    }
    current.startedAt = this.now();
    this.endTimer = this.setTimer(() => this.finish(), current.remaining);
  }

  isReady() {
    return this.warm.state === "ready" && this.engine !== null;
  }

  // 不暖機的原因（null 表示可以）：偏好不是 3D（預覽 force 例外）、已改用平面、減少動態。WebGL 在暖機時才試。
  warmBlocker(force = false) {
    if (!force && this.mode !== "3d") return this.mode === "off" ? "mode-off" : "mode-simple";
    if (this.degradedReason) return this.degradedReason;
    if (this.reducedMotion()) return "reduced-motion";
    return null;
  }

  // 排一次暖機：requestIdleCallback（最多等 WARMUP_IDLE_TIMEOUT_MS），沒有就 setTimeout 1.5 秒。不能暖機時記下原因。
  scheduleWarmUp() {
    if (["scheduled", "loading", "ready", "failed"].includes(this.warm.state)) return;
    const blocker = this.warmBlocker();
    if (blocker) {
      this.warm = { ...this.warm, state: "skipped", reason: blocker };
      return;
    }
    this.warm = { ...this.warm, state: "scheduled", reason: null };
    const generation = this.generation;
    const run = () => {
      if (generation === this.generation && this.warm.state === "scheduled") this.warmUp();
    };
    const idle = this.win?.requestIdleCallback;
    if (typeof idle === "function") idle.call(this.win, run, { timeout: WARMUP_IDLE_TIMEOUT_MS });
    else this.setTimer(run, WARMUP_FALLBACK_DELAY_MS);
  }

  /**
   * 暖機：先用暫時的 canvas 試 WebGL → dynamic import Three.js 與 gift-3d.js → 建立 WebGLRenderer（含 matcap 貼圖）
   * → 編譯四級的著色器並在隱藏的畫布上畫一次。回傳 Promise：完成時是 3D 元件，不能用或失敗時是 null（不會丟出例外）。
   * 各段時間記在 this.warm.phases，也用 performance.mark（gift-fx:*）標在 DevTools Performance 上。
   */
  warmUp({ force = false } = {}) {
    if (this.isReady()) return Promise.resolve(this.engine);
    if (this.warmLoad) return this.warmLoad;
    // 失敗過（載入失敗、逾時、建立 renderer 失敗）：這一頁不再重試。
    if (this.warm.state === "failed") return Promise.resolve(null);
    const blocker = this.warmBlocker(force) || (this.can3D() ? null : this.degradedReason || "reduced-motion");
    if (blocker) {
      this.warm = { ...this.warm, state: "skipped", reason: blocker };
      return Promise.resolve(null);
    }
    const generation = this.generation;
    const times = { start: this.now() };
    this.warm = { ...initialWarm(), state: "loading", startedMs: roundMs(times.start) };
    mark("warmup-start");
    mark("import-start");
    this.warmLoad = withTimeout(Promise.resolve().then(() => this.loadEngine()), ENGINE_LOAD_TIMEOUT_MS,
      this.setTimer, this.clearTimer).then((create) => {
      if (generation !== this.generation) return null;
      times.imported = this.now();
      mark("import-end");
      mark("renderer-start");
      const stage = this.ensureStage();
      try {
        this.engine = create({
          canvas: stage.canvas,
          pixelRatio: Math.min(Number(this.win?.devicePixelRatio) || 1, PIXEL_RATIO_CAP[this.page]),
          onFrame: (time) => this.frame(time),
          onContextLost: () => this.degrade("context-lost"),
          onError: () => this.degrade("error"),
        });
      } catch (error) {
        // 建立 WebGLRenderer 失敗（例如顯示卡驅動不支援）：和沒有 WebGL 一樣處理。
        throw Object.assign(error instanceof Error ? error : new Error(String(error)), { degradeReason: "no-webgl" });
      }
      times.created = this.now();
      mark("renderer-end");
      mark("compile-start");
      const engine = this.engine;
      // 編譯失敗或逾時也照常（第一次用到時才編譯）。
      return Promise.resolve(engine.prepare?.()).then(() => engine, () => engine);
    }).then((engine) => {
      if (!engine || generation !== this.generation) return null;
      times.compiled = this.now();
      mark("compile-end");
      mark("preshow-start");
      return this.preShow().then(() => engine);
    }).then((engine) => {
      if (!engine || generation !== this.generation) return null;
      times.ready = this.now();
      mark("preshow-end");
      mark("warmup-end");
      this.warm = {
        state: "ready", reason: null, startedMs: roundMs(times.start), readyMs: roundMs(times.ready),
        phases: {
          importMs: roundMs(times.imported - times.start), createMs: roundMs(times.created - times.imported),
          compileMs: roundMs(times.compiled - times.created), preshowMs: roundMs(times.ready - times.compiled),
          totalMs: roundMs(times.ready - times.start), engine: { ...(engine.timings ?? {}) },
        },
      };
      return engine;
    }, (error) => {
      if (generation !== this.generation) return null;
      // 載入失敗、逾時或建立 renderer 失敗：這一頁之後都用平面特效，不再重試。
      const reason = error?.degradeReason || "load-failed";
      this.degrade(reason);
      this.warm = { ...this.warm, state: "failed", reason };
      return null;
    });
    return this.warmLoad;
  }

  // 3D 的畫布與文字層放在平面特效圖層（#gift-layer）後面、同一個播放器框內；暖機時建立（沒演出時由 CSS 隱藏）。
  // 畫布對螢幕閱讀器隱藏；文字層是 aria-live，和平面特效一樣會念出「某某 送了 某禮物」。
  ensureStage() {
    if (this.stage) return this.stage;
    const doc = this.doc;
    const root = doc.createElement("div");
    root.className = "gift-3d-stage";
    const canvas = doc.createElement("canvas");
    canvas.className = "gift-3d-canvas";
    canvas.setAttribute("aria-hidden", "true");
    const caption = doc.createElement("div");
    caption.className = "gift-3d-caption";
    caption.setAttribute("aria-live", "polite");
    const sender = doc.createElement("strong");
    sender.className = "gift-3d-sender";
    const action = doc.createElement("span");
    action.className = "gift-3d-action";
    const count = doc.createElement("span");
    count.className = "gift-3d-count";
    count.hidden = true;
    caption.append(sender, action, count);
    root.append(canvas, caption);
    const layer = this.alerts.container;
    if (layer?.after) layer.after(root);
    else layer?.parentNode?.append?.(root);
    this.stage = { root, canvas, caption, sender, action, count };
    return this.stage;
  }

  /**
   * 暖機最後讓文字層與畫布先「出現」一下（文字層 1% 不透明、畫布是透明的）：兩幀後再停 PRESHOW_HOLD_MS 就收起。
   * 瀏覽器第一次畫文字層（字、圓角、陰影）與合成畫布圖層時要準備的東西，這時就做完，不留到第一個禮物。
   * 沒有 requestAnimationFrame（測試、舊瀏覽器）就略過；分頁隱藏時畫面不更新，最多等 PRESHOW_MAX_MS。
   */
  preShow() {
    const stage = this.stage;
    const raf = this.win?.requestAnimationFrame;
    if (!stage || typeof raf !== "function") return Promise.resolve();
    return new Promise((resolve) => {
      const timers = [];
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        for (const timer of timers) this.clearTimer(timer);
        delete stage.root.dataset.warming;
        if (!this.current) this.hideCaption();
        stage.caption.setAttribute("aria-live", "polite");
        stage.caption.removeAttribute?.("aria-hidden");
        resolve();
      };
      // 這段示範文字不念給螢幕閱讀器、也不放進無障礙樹。
      stage.caption.setAttribute("aria-live", "off");
      stage.caption.setAttribute("aria-hidden", "true");
      stage.sender.textContent = PREVIEW_SENDER;
      stage.action.textContent = `送了 ${GIFT_3D_TIERS[0].label}`;
      stage.count.textContent = "×2";
      stage.count.hidden = false;
      stage.root.dataset.warming = "";
      timers.push(this.setTimer(finish, PRESHOW_MAX_MS));
      raf.call(this.win, () => raf.call(this.win, () => { timers.push(this.setTimer(finish, PRESHOW_HOLD_MS)); }));
    });
  }

  renderCaption(current) {
    const stage = this.ensureStage();
    const { event, duration } = current;
    stage.sender.textContent = event.sender;
    stage.sender.style.color = event.color || "";
    stage.action.textContent = `送了 ${event.name}`;
    stage.caption.style.animationDuration = `${duration}ms`;
    stage.root.dataset.tier = current.tier.name;
    // 重新觸發淡入淡出動畫（長度跟著這一段演出）。
    stage.caption.classList.remove("is-playing");
    void stage.caption.offsetWidth;
    stage.caption.classList.add("is-playing");
    this.renderCount(event.count, false);
  }

  renderCount(count, bump) {
    const element = this.stage?.count;
    if (!element) return;
    element.hidden = count < 2;
    element.textContent = count < 2 ? "" : `×${count}`;
    if (!bump) return;
    // ×N 跳動：移除再加回 class，讓 CSS 動畫重播。
    element.classList.remove("is-bumped");
    void element.offsetWidth;
    element.classList.add("is-bumped");
  }

  combo(count) {
    this.renderCount(count, true);
    if (this.current?.playing) this.engine?.combo(count);
  }

  frame(time) {
    const current = this.current;
    if (current?.playing) {
      if (current.lastFrame !== null && time > current.lastFrame) {
        const delta = time - current.lastFrame;
        if (delta <= MAX_FRAME_GAP_MS) {
          current.frames += 1;
          current.frameTime += delta;
          current.maxFrame = Math.max(current.maxFrame, delta);
        }
      }
      current.lastFrame = time;
    }
    if (this.monitor.frame(time)) this.degrade("slow");
  }

  finish() {
    const current = this.current;
    if (!current) return;
    this.clearTimer(this.endTimer);
    this.endTimer = null;
    this.record(current);
    this.current = null;
    this.engine?.stop();
    this.hideCaption();
    const following = this.paused ? null : this.queue.shift();
    if (following) this.start(following);
  }

  record(current) {
    if (!current.playing || !current.frames) return;
    this.history.push({
      tier: current.tier.name, frames: current.frames,
      averageMs: Math.round((current.frameTime / current.frames) * 100) / 100,
      maxMs: Math.round(current.maxFrame * 100) / 100,
    });
    if (this.history.length > 20) this.history.shift();
  }

  // 只清自己的文字層；不動 #gift-layer（主播頁可能同時有平面特效在播）。
  hideCaption() {
    if (!this.stage) return;
    const { caption, sender, action, count, root } = this.stage;
    caption.classList.remove("is-playing");
    count.classList.remove("is-bumped");
    sender.textContent = "";
    action.textContent = "";
    count.textContent = "";
    count.hidden = true;
    delete root.dataset.tier;
  }

  visibilityChanged() {
    if (this.doc?.hidden) this.pause();
    else this.resume();
  }

  // 分頁隱藏：暫停演出（計時器與畫面都停），並清掉排隊太久的禮物。
  pause() {
    this.dropExpired();
    if (this.paused) return;
    this.paused = true;
    const current = this.current;
    if (current?.playing && current.startedAt !== null) {
      current.remaining = Math.max(0, current.remaining - (this.now() - current.startedAt));
      current.startedAt = null;
      this.clearTimer(this.endTimer);
      this.endTimer = null;
      this.engine?.pause();
    }
  }

  resume() {
    this.dropExpired();
    if (!this.paused) return;
    this.paused = false;
    const current = this.current;
    if (current?.playing) {
      this.monitor.restart();
      current.lastFrame = null;
      this.engine?.resume();
      current.startedAt = this.now();
      this.endTimer = this.setTimer(() => this.finish(), current.remaining);
    } else if (!current) {
      const following = this.queue.shift();
      if (following) this.start(following);
    }
  }

  dropExpired() {
    const cutoff = this.now() - GIFT_QUEUE_TTL_MS;
    this.queue = this.queue.filter((event) => event.receivedAt >= cutoff);
  }

  // 改用平面特效：正在播與排隊中的禮物交給 GiftAlerts（連送次數照樣累加），3D 之後都不再用。
  degrade(reason) {
    if (this.degradedReason) return;
    this.degradedReason = reason;
    if (reason === "slow") {
      try {
        this.session?.setItem(GIFT_FX_DEGRADED_KEY, "slow");
      } catch {
        // 無法記住只影響重新整理後，這一頁照樣改用平面特效。
      }
    }
    const pending = [this.current?.event, ...this.queue].filter(Boolean);
    // 這一頁之後都不再用 3D：釋放 WebGLRenderer 與畫布，也不再暖機。
    this.dispose();
    this.warm = { ...this.warm, state: "skipped", reason };
    if (this.mode !== "off") {
      for (const event of pending) {
        for (let index = 0; index < event.count; index += 1) this.alerts.show(event.data);
      }
    }
    this.renderToggle();
  }

  // 停掉 3D 的演出、排隊與計時器（WebGLRenderer 留著重複使用）。
  stop3D() {
    this.clearTimer(this.endTimer);
    this.endTimer = null;
    if (this.current) this.record(this.current);
    this.current = null;
    this.queue = [];
    this.engine?.stop();
    this.hideCaption();
  }

  // 停播、換場、斷線或關閉特效時立即清掉畫面、佇列與計時器（3D 與平面都清）。
  clear() {
    this.stop3D();
    this.alerts.clear();
  }

  // 釋放 WebGL（關閉頁面或 context lost）；從往返快取回來、還能用 3D 時再暖機。進行中的暖機結果不再使用。
  dispose() {
    this.generation += 1;
    this.stop3D();
    this.engine?.dispose();
    this.engine = null;
    this.warmLoad = null;
    this.warm = initialWarm();
    this.stage?.root?.remove?.();
    this.stage = null;
  }
}

let attached = null;

/** watch.js（page: "watch"）／broadcast.js（page: "studio"）的掛勾：回傳和 GiftAlerts 用法相同的物件。 */
export function attachGiftFx({ page, alerts, toggle = null, doc = globalThis.document, ...options } = {}) {
  if (!Object.hasOwn(DEFAULT_GIFT_FX_MODE, page) || !alerts) return null;
  const preview = page === "studio" ? doc?.getElementById?.("gift-preview") ?? null : null;
  attached = new GiftFx({ page, alerts, toggle, preview, doc, ...options });
  return attached;
}

// 量測與除錯用（唯讀）：目前模式、改用平面的原因、暖機狀態與各段時間，以及最近幾段 3D 演出的幀時間。
export function giftFxStats() {
  if (!attached) return null;
  return {
    page: attached.page, mode: attached.mode, degraded: attached.degradedReason,
    warmup: JSON.parse(JSON.stringify(attached.warm)),
    history: attached.history.map((item) => ({ ...item })),
  };
}

globalThis.StreamTogetherGiftFx = Object.freeze({ attach: (options) => attachGiftFx(options), stats: giftFxStats });
