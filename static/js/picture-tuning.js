/** 畫面調整（#86）：自動畫面加強與鏡頭調整。
 *
 * 自動畫面加強（預設開）每秒看一次本機預覽（64×36 的小圖），光線不足或畫面太平淡時：
 * 1. 鏡頭支援亮度／曝光補償等設定時，直接調鏡頭（applyConstraints）——鏡頭自己處理，**不增加延遲**；
 * 2. 鏡頭不支援時才經畫面處理（#81 的直接處理影格）：亮度、對比，偏暗時輕微降噪、否則略為銳利。
 *    畫面處理約增加幾 ms（主播「直播延遲」下方會顯示）；超低延遲（60 fps）時不做，電腦負載太高時自動暫停並說明。
 * 光線充足、對比正常時什麼都不做（送原始鏡頭，延遲 0）。和濾鏡可以同時使用（加強在前、濾鏡在後）。
 *
 * 鏡頭調整：亮度、曝光、白平衡（色溫）滑桿，用 getCapabilities／applyConstraints；鏡頭不支援的項目隱藏；
 * 「恢復預設」回到開播時的設定。手動調整後，自動加強不再改鏡頭設定（以主播的選擇為準）。
 *
 * broadcast.js 只經 globalThis.StreamTogetherPicture 使用（都用 ?. 呼叫），沒載入時行為與原本相同。
 */

export const ENHANCE_KEY = "streamtogether.autoEnhance";
export const SAMPLE_INTERVAL_MS = 1000;
export const SAMPLE_WIDTH = 64;
export const SAMPLE_HEIGHT = 36;
// 亮度（0～255 的平均 Y）：低於 DIM_MEAN 才調亮，調到 TARGET_MEAN 附近；高於 BRIGHT_MEAN 視為正常。
export const TARGET_MEAN = 118;
export const DIM_MEAN = 92;
export const BRIGHT_MEAN = 104;
// 對比（第 95 與第 5 百分位的差）：小於 FLAT_SPREAD 才加對比。
export const FLAT_SPREAD = 110;
export const TARGET_SPREAD = 150;
export const MAX_GAIN = 1.6;
export const MAX_CONTRAST = 1.3;
// 調亮超過這個倍數代表很暗、雜訊多：改成輕微降噪，不再銳利化（銳利化會放大雜訊）。
export const DENOISE_GAIN = 1.4;
// 連續幾次判斷「需要」才開始處理、幾次「不需要」才停止，避免開開關關（每次切換都要換軌）。
export const START_SAMPLES = 3;
export const STOP_SAMPLES = 6;
// 畫面處理只在 30 fps 以下做：60 fps 時經畫面處理會多約 30 ms（#80 實測），超過延遲預算。
export const SOFTWARE_MAX_FPS = 30;
// 負載：連續 LOAD_SECONDS 秒「掉格超過 LOAD_DROP_RATIO」或 CPU 壓力是 serious／critical 就暫停畫面處理。
export const LOAD_SECONDS = 5;
export const LOAD_DROP_RATIO = 0.2;
export const SHARPEN_FILTER_ID = "st-enhance-sharpen";

export const STATUS = Object.freeze({
  off: "自動畫面加強已關閉。",
  idle: "開播後每秒檢查一次畫面；光線充足時不做任何處理（不增加延遲）。",
  fine: "畫面亮度與對比正常，沒有做任何處理（不增加延遲）。",
  hardware: "畫面偏暗或平淡：已直接調整鏡頭的亮度與對比（鏡頭自己處理，不增加延遲）。",
  hardwareManual: "你手動調整了鏡頭，自動加強不再改鏡頭設定；按「恢復預設」後恢復自動。",
  software: "畫面偏暗或平淡：已調整亮度與對比（畫面處理，延遲增加量顯示在「直播延遲」下方）。",
  softwareDenoise: "畫面很暗：已調亮並輕微降噪（畫面處理，延遲增加量顯示在「直播延遲」下方）。",
  ultra: "畫面偏暗，但超低延遲（60 fps）時不做畫面處理，避免增加延遲；請讓光線充足，或用下面的「鏡頭調整」。",
  load: "電腦負載太高，自動加強的畫面處理已暫停（濾鏡與其他效果照常）。負載降下來後重新開播，或改成關閉自動加強。",
  unsupported: "這個瀏覽器不支援畫面處理，自動加強只能調整支援的鏡頭設定。",
  screen: "分享螢幕或只分享螢幕時不做自動加強。",
});

export function loadEnhance(storage = () => globalThis.localStorage) {
  try {
    return storage()?.getItem(ENHANCE_KEY) !== "off";
  } catch {
    return true;
  }
}

export function storeEnhance(enabled, storage = () => globalThis.localStorage) {
  try {
    storage()?.setItem(ENHANCE_KEY, enabled ? "on" : "off");
  } catch {
    // 私密瀏覽：這次照常使用，只是不記住。
  }
}

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const round2 = (value) => Math.round(value * 100) / 100;

/** RGBA 像素 → 亮度統計：平均、第 5／95 百分位與兩者的差（對比）。 */
export function lumaStats(data) {
  const count = Math.floor((data?.length || 0) / 4);
  if (!count) return null;
  const histogram = new Uint32Array(256);
  let sum = 0;
  for (let index = 0; index < count; index += 1) {
    const offset = index * 4;
    const y = Math.round(0.299 * data[offset] + 0.587 * data[offset + 1] + 0.114 * data[offset + 2]);
    histogram[y] += 1;
    sum += y;
  }
  const percentile = (q) => {
    const target = q * count;
    let seen = 0;
    for (let value = 0; value < 256; value += 1) {
      seen += histogram[value];
      if (seen >= target) return value;
    }
    return 255;
  };
  const p5 = percentile(0.05);
  const p95 = percentile(0.95);
  return { mean: sum / count, p5, p95, spread: p95 - p5 };
}

/** 依亮度統計決定要調多少（不含遲滯）：亮度倍數、對比倍數、銳利化或降噪。 */
export function plan(stats) {
  if (!stats) return { brightness: 1, contrast: 1, sharpen: false, denoise: false };
  let brightness = 1;
  if (stats.mean < DIM_MEAN) brightness = clamp(TARGET_MEAN / Math.max(stats.mean, 1), 1, MAX_GAIN);
  let contrast = 1;
  if (stats.spread < FLAT_SPREAD) contrast = clamp(TARGET_SPREAD / Math.max(stats.spread, 1), 1, MAX_CONTRAST);
  const active = brightness > 1.04 || contrast > 1.04;
  const denoise = active && brightness >= DENOISE_GAIN;
  return { brightness: round2(brightness), contrast: round2(contrast), sharpen: active && !denoise, denoise };
}

export function needsEnhance(params) {
  return !!params && (params.brightness > 1.04 || params.contrast > 1.04);
}

/** 慢慢靠近目標，畫面不會突然跳亮。 */
export function smooth(previous, next, alpha = 0.4) {
  if (!previous) return next;
  return {
    brightness: round2(previous.brightness + (next.brightness - previous.brightness) * alpha),
    contrast: round2(previous.contrast + (next.contrast - previous.contrast) * alpha),
    sharpen: next.sharpen,
    denoise: next.denoise,
  };
}

/**
 * 畫面處理的參數：{ filter（ctx.filter 字串，加在濾鏡之前）, denoise（輕微降噪，FilterPipeline 用縮小再放大疊回）}；
 * 不需要時回傳 null。降噪不用 ctx.filter 的 blur()：實測 720p30 會多 60 ms 以上。
 */
export function enhanceSettings(params, { sharpenAvailable = false } = {}) {
  if (!needsEnhance(params)) return null;
  const parts = [];
  if (!params.denoise && params.sharpen && sharpenAvailable) parts.push(`url(#${SHARPEN_FILTER_ID})`);
  if (params.brightness > 1.004) parts.push(`brightness(${params.brightness})`);
  if (params.contrast > 1.004) parts.push(`contrast(${params.contrast})`);
  return { filter: parts.length ? parts.join(" ") : null, denoise: !!params.denoise };
}

// ===== 鏡頭設定（getCapabilities／applyConstraints）=====
function range(capabilities, key) {
  const value = capabilities?.[key];
  return value && Number.isFinite(value.min) && Number.isFinite(value.max) && value.max > value.min ? value : null;
}

function snap(value, spec) {
  const step = Number.isFinite(spec.step) && spec.step > 0 ? spec.step : 0;
  const snapped = step ? spec.min + Math.round((value - spec.min) / step) * step : value;
  return clamp(round2(snapped), spec.min, spec.max);
}

/** 自動加強能調的鏡頭設定：亮度或曝光補償（調亮）、對比、銳利度。 */
export function hardwareControls(capabilities) {
  const controls = {};
  for (const key of ["brightness", "exposureCompensation", "contrast", "sharpness"]) {
    const spec = range(capabilities, key);
    if (spec) controls[key] = spec;
  }
  return controls.brightness || controls.exposureCompensation ? controls : null;
}

/**
 * 鏡頭調整是閉迴路（調了鏡頭，下一次看到的畫面就變了）：依「目標 − 目前」一小步一小步改，
 * 回傳新的偏移量（相對開播時的設定，單位是該設定全範圍的比例），在合理範圍內就不動。
 */
export function stepHardware(offsets, stats) {
  const next = { light: offsets?.light ?? 0, contrast: offsets?.contrast ?? 0 };
  if (!stats) return next;
  if (stats.mean < DIM_MEAN) next.light += clamp((TARGET_MEAN - stats.mean) / 255, 0.01, 0.08);
  else if (stats.mean > TARGET_MEAN + 20 && next.light > 0) next.light -= clamp((stats.mean - TARGET_MEAN) / 255, 0.01, 0.08);
  if (stats.spread < FLAT_SPREAD) next.contrast += 0.03;
  else if (stats.spread > TARGET_SPREAD + 30 && next.contrast > 0) next.contrast -= 0.03;
  next.light = round2(clamp(next.light, 0, 0.4));
  next.contrast = round2(clamp(next.contrast, 0, 0.25));
  return next;
}

/** 偏移量 → 要套用的鏡頭設定（以開播時的值為基準）。 */
export function hardwareTargets(controls, baseline, offsets) {
  const targets = {};
  const add = (key, ratio) => {
    const spec = controls?.[key];
    if (!spec || !Number.isFinite(baseline?.[key])) return;
    targets[key] = snap(baseline[key] + ratio * (spec.max - spec.min), spec);
  };
  // 有亮度就調亮度；沒有才用曝光補償（兩個一起調會太亮）。
  if (controls?.brightness) add("brightness", offsets.light);
  else add("exposureCompensation", offsets.light);
  add("contrast", offsets.contrast);
  add("sharpness", offsets.light > 0.2 ? 0 : (offsets.light > 0 || offsets.contrast > 0 ? 0.1 : 0));
  return targets;
}

/** 鏡頭調整的滑桿：亮度、曝光（曝光補償，沒有時用曝光時間）、白平衡（色溫）。 */
export function manualControls(capabilities) {
  const controls = [];
  const brightness = range(capabilities, "brightness");
  if (brightness) controls.push({ id: "brightness", key: "brightness", spec: brightness });
  const compensation = range(capabilities, "exposureCompensation");
  const time = range(capabilities, "exposureTime");
  const manualExposure = Array.isArray(capabilities?.exposureMode) && capabilities.exposureMode.includes("manual");
  if (compensation) controls.push({ id: "exposure", key: "exposureCompensation", spec: compensation });
  else if (time && manualExposure) controls.push({ id: "exposure", key: "exposureTime", spec: time, mode: ["exposureMode", "manual"] });
  const temperature = range(capabilities, "colorTemperature");
  const manualWhite = Array.isArray(capabilities?.whiteBalanceMode) && capabilities.whiteBalanceMode.includes("manual");
  if (temperature && manualWhite) controls.push({ id: "white-balance", key: "colorTemperature", spec: temperature, mode: ["whiteBalanceMode", "manual"] });
  return controls;
}

async function applyCamera(track, settings) {
  if (!track?.applyConstraints || !settings || !Object.keys(settings).length) return false;
  try {
    await track.applyConstraints({ advanced: [settings] });
    return true;
  } catch {
    return false;
  }
}

function capabilitiesOf(track) {
  try {
    return track?.getCapabilities?.() ?? null;
  } catch {
    return null;
  }
}

function settingsOf(track) {
  try {
    return track?.getSettings?.() ?? {};
  } catch {
    return {};
  }
}

/** 瀏覽器的 canvas 有沒有 ctx.filter（iPhone 沒有：只能調鏡頭設定）。 */
export function detectContextFilter(doc = globalThis.document) {
  try {
    const context = doc?.createElement?.("canvas")?.getContext?.("2d");
    return typeof context?.filter === "string";
  } catch {
    return false;
  }
}

// ===== 取樣 =====
export function createSampler(createCanvas = () => globalThis.document?.createElement?.("canvas") ?? null) {
  const canvas = createCanvas();
  if (!canvas) return () => null;
  canvas.width = SAMPLE_WIDTH;
  canvas.height = SAMPLE_HEIGHT;
  let context = null;
  try {
    context = canvas.getContext("2d", { willReadFrequently: true });
  } catch {
    context = null;
  }
  return (source) => {
    if (!context || !(source?.videoWidth > 0)) return null;
    try {
      context.drawImage(source, 0, 0, SAMPLE_WIDTH, SAMPLE_HEIGHT);
      return lumaStats(context.getImageData(0, 0, SAMPLE_WIDTH, SAMPLE_HEIGHT).data);
    } catch {
      return null;
    }
  };
}

/** 文件裡放一個 SVG 銳利化濾鏡（3×3 卷積），ctx.filter 用 url(#…) 引用；做不到時回傳 false（只調亮度與對比）。 */
export function installSharpenFilter(doc = globalThis.document) {
  try {
    if (!doc?.createElementNS || !doc.body) return false;
    if (doc.getElementById?.(SHARPEN_FILTER_ID)) return true;
    const ns = "http://www.w3.org/2000/svg";
    const svg = doc.createElementNS(ns, "svg");
    svg.setAttribute("width", "0");
    svg.setAttribute("height", "0");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("style", "position:absolute;width:0;height:0;overflow:hidden");
    const filter = doc.createElementNS(ns, "filter");
    filter.setAttribute("id", SHARPEN_FILTER_ID);
    filter.setAttribute("color-interpolation-filters", "sRGB");
    const kernel = doc.createElementNS(ns, "feConvolveMatrix");
    kernel.setAttribute("order", "3");
    kernel.setAttribute("kernelMatrix", "0 -0.25 0 -0.25 2 -0.25 0 -0.25 0");
    kernel.setAttribute("preserveAlpha", "true");
    filter.append(kernel);
    svg.append(filter);
    doc.body.append(svg);
    return true;
  } catch {
    return false;
  }
}

/**
 * broadcast.js 在 attach(host) 提供：live()、camera()（鏡頭軌）、preview()（本機預覽 <video>）、
 * cameraSource()（目前送的是鏡頭，不是螢幕或等待畫面）、fps()、canProcess()（瀏覽器能做畫面處理）、
 * syncVideo()（重新決定送出的影像）、setEnhance(filter)（只改處理參數）、pipelineStats()（{ drawn, dropped }）。
 */
export class PictureTuning {
  constructor(elements = {}, {
    storage = () => globalThis.localStorage,
    sampler = createSampler(),
    setTimer = (callback, ms) => globalThis.setInterval(callback, ms),
    clearTimer = (id) => globalThis.clearInterval(id),
    pressure = globalThis.PressureObserver,
    sharpenAvailable = false,
    canProcess = detectContextFilter(),
  } = {}) {
    this.canProcess = canProcess;
    this.el = elements;
    this.storage = storage;
    this.sampler = sampler;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.sharpenAvailable = sharpenAvailable;
    this.enabled = loadEnhance(storage);
    this.host = null;
    this.timer = null;
    this.reset();
    this.pressureState = "nominal";
    this.observePressure(pressure);
    if (this.el.toggle) {
      this.el.toggle.checked = this.enabled;
      this.el.toggle.addEventListener?.("change", () => this.setEnabled(!!this.el.toggle.checked));
    }
    this.el.reset?.addEventListener?.("click", () => { void this.resetManual(); });
    for (const input of this.el.sliders || []) {
      input.addEventListener?.("input", () => this.scheduleManual(input));
    }
    this.render();
  }

  reset() {
    this.track = null;
    this.controls = null;
    this.baseline = null;
    this.offsets = { light: 0, contrast: 0 };
    this.params = null;
    this.software = false;
    this.streak = 0;
    this.loadSeconds = 0;
    this.loadPaused = false;
    this.lastStats = { drawn: 0, dropped: 0 };
    this.manual = false;
    this.manualControls = [];
    this.manualBaseline = null;
    this.manualTimer = null;
    this.pendingManual = null;
    this.blocked = false;
  }

  observePressure(PressureClass) {
    if (typeof PressureClass !== "function") return;
    try {
      const observer = new PressureClass((records) => {
        const last = records?.at?.(-1);
        if (last?.state) this.pressureState = last.state;
      });
      void observer.observe?.("cpu", { sampleInterval: 1000 })?.catch?.(() => {});
    } catch {
      // 不支援 Compute Pressure：只看掉格。
    }
  }

  attach(host) {
    this.host = host;
    this.sync();
  }

  get live() {
    return !!this.host?.live?.();
  }

  setEnabled(enabled) {
    this.enabled = enabled;
    storeEnhance(enabled, this.storage);
    if (!enabled) {
      void this.restoreHardware();
      this.stopSoftware();
    }
    this.render();
  }

  /** broadcast.js 每次更新畫面時呼叫：開播時開始、停播時停止；鏡頭換了就重新讀能力。 */
  sync() {
    const live = this.live;
    if (live && this.timer === null) this.timer = this.setTimer(() => this.tick(), SAMPLE_INTERVAL_MS);
    if (!live && this.timer !== null) {
      this.clearTimer(this.timer);
      this.timer = null;
    }
    const camera = live ? (this.host?.camera?.() ?? null) : null;
    if (camera !== this.track) this.cameraChanged(camera);
    this.render();
  }

  cameraChanged(track) {
    this.track = track;
    const capabilities = capabilitiesOf(track);
    const settings = settingsOf(track);
    this.controls = hardwareControls(capabilities);
    this.baseline = settings;
    this.offsets = { light: 0, contrast: 0 };
    this.manual = false;
    this.manualControls = manualControls(capabilities);
    this.manualBaseline = { ...settings };
    this.renderSliders();
  }

  /** 停播：鏡頭設定改回開播時的值（之後鏡頭才停止，下一個程式拿到原本的設定）。 */
  stop() {
    if (this.timer !== null) {
      this.clearTimer(this.timer);
      this.timer = null;
    }
    void this.restoreHardware();
    const track = this.track;
    const manualBaseline = this.manualBaseline;
    if (this.manual && track && manualBaseline) void applyCamera(track, this.restorable(manualBaseline));
    this.reset();
    this.renderSliders();
    this.render();
  }

  restorable(settings) {
    const out = {};
    for (const key of ["brightness", "exposureCompensation", "contrast", "sharpness", "exposureTime", "colorTemperature",
      "exposureMode", "whiteBalanceMode"]) {
      if (settings?.[key] !== undefined) out[key] = settings[key];
    }
    return out;
  }

  async restoreHardware() {
    if (!this.track || !this.controls || this.manual) return;
    if (!this.offsets.light && !this.offsets.contrast) return;
    this.offsets = { light: 0, contrast: 0 };
    await applyCamera(this.track, hardwareTargets(this.controls, this.baseline, this.offsets));
  }

  /** 送出的影像要不要經畫面處理，以及處理參數（{ filter, denoise }）；不處理時回傳 null。 */
  softwareFilter() {
    if (!this.enabled || !this.software || !this.params || !this.host?.cameraSource?.()) return null;
    return enhanceSettings(this.params, { sharpenAvailable: this.sharpenAvailable });
  }

  tick() {
    if (!this.live) return;
    if (!this.enabled || !this.host?.cameraSource?.()) {
      if (this.software) this.stopSoftware();
      this.render();
      return;
    }
    const stats = this.sampler(this.host.preview?.());
    if (!stats) return;
    this.checkLoad();
    if (this.controls && !this.manual) this.tickHardware(stats);
    else if (!this.controls) this.tickSoftware(stats);
    this.render();
  }

  tickHardware(stats) {
    const next = stepHardware(this.offsets, stats);
    if (next.light === this.offsets.light && next.contrast === this.offsets.contrast) return;
    this.offsets = next;
    void applyCamera(this.track, hardwareTargets(this.controls, this.baseline, next));
  }

  tickSoftware(stats) {
    const target = plan(stats);
    const wanted = needsEnhance(target);
    const allowed = this.canProcess && (this.host?.fps?.() ?? 30) <= SOFTWARE_MAX_FPS && !this.loadPaused;
    this.blocked = wanted && !allowed;
    if (!this.software) {
      this.streak = wanted && allowed ? this.streak + 1 : 0;
      if (this.streak >= START_SAMPLES) {
        this.software = true;
        this.streak = 0;
        this.params = target;
        void this.host?.syncVideo?.();
      }
      return;
    }
    if (!allowed) {
      this.stopSoftware();
      return;
    }
    this.streak = wanted ? 0 : this.streak + 1;
    if (this.streak >= STOP_SAMPLES) {
      this.stopSoftware();
      return;
    }
    this.params = smooth(this.params, wanted ? target : { brightness: 1, contrast: 1, sharpen: false, denoise: false });
    this.host?.setEnhance?.(this.softwareFilter());
  }

  stopSoftware() {
    const was = this.software;
    this.software = false;
    this.params = null;
    this.streak = 0;
    if (was) void this.host?.syncVideo?.();
  }

  /** 負載：畫面處理掉格太多或 CPU 壓力高，連續 LOAD_SECONDS 秒就暫停畫面處理（這一場不再自動開啟）。 */
  checkLoad() {
    if (!this.software) {
      this.loadSeconds = 0;
      return;
    }
    const stats = this.host?.pipelineStats?.() ?? null;
    let dropRatio = 0;
    if (stats) {
      const drawn = stats.drawn - this.lastStats.drawn;
      const dropped = stats.dropped - this.lastStats.dropped;
      this.lastStats = { drawn: stats.drawn, dropped: stats.dropped };
      dropRatio = drawn > 0 ? dropped / drawn : 0;
    }
    const heavy = dropRatio > LOAD_DROP_RATIO || this.pressureState === "serious" || this.pressureState === "critical";
    this.loadSeconds = heavy ? this.loadSeconds + 1 : 0;
    if (this.loadSeconds >= LOAD_SECONDS) {
      this.loadPaused = true;
      this.stopSoftware();
    }
  }

  // ===== 鏡頭調整（手動）=====
  scheduleManual(input) {
    const control = this.manualControls.find((item) => item.id === input.dataset?.setting);
    if (!control || !this.track) return;
    const value = Number(input.value);
    if (!Number.isFinite(value)) return;
    this.renderOutput(input, control, value);
    if (!this.manual) {
      // 第一次手動：自動加強先把自己改過的鏡頭設定還原，之後不再動鏡頭。
      this.manual = true;
      this.offsets = { light: 0, contrast: 0 };
    }
    const settings = { [control.key]: snap(value, control.spec) };
    if (control.mode) settings[control.mode[0]] = control.mode[1];
    this.pendingManual = { ...(this.pendingManual || {}), ...settings };
    if (this.manualTimer) return;
    // 拖曳時最多每 100 ms 套用一次。
    this.manualTimer = globalThis.setTimeout?.(() => {
      this.manualTimer = null;
      const pending = this.pendingManual;
      this.pendingManual = null;
      void applyCamera(this.track, pending);
    }, 100) ?? null;
    if (this.manualTimer === null) {
      const pending = this.pendingManual;
      this.pendingManual = null;
      void applyCamera(this.track, pending);
    }
    this.render();
  }

  async resetManual() {
    if (!this.track) return;
    const baseline = this.restorable(this.manualBaseline);
    // 開播時是自動曝光／自動白平衡：改回自動。
    for (const control of this.manualControls) {
      if (control.mode && this.manualBaseline?.[control.mode[0]] === undefined) baseline[control.mode[0]] = "continuous";
    }
    await applyCamera(this.track, baseline);
    this.manual = false;
    this.offsets = { light: 0, contrast: 0 };
    this.renderSliders();
    this.render();
  }

  renderOutput(input, control, value) {
    const output = input.parentElement?.querySelector?.("output") ?? null;
    if (!output) return;
    const label = control.key === "colorTemperature" ? `${Math.round(value)} K`
      : (control.key === "exposureCompensation" ? `${value > 0 ? "+" : ""}${round2(value)}` : String(round2(value)));
    output.textContent = label;
  }

  renderSliders() {
    const supported = new Map(this.manualControls.map((control) => [control.id, control]));
    for (const input of this.el.sliders || []) {
      const control = supported.get(input.dataset?.setting);
      const row = input.closest?.(".camera-adjust-row") ?? input.parentElement;
      if (row) row.hidden = !control;
      if (!control) continue;
      input.min = String(control.spec.min);
      input.max = String(control.spec.max);
      input.step = String(control.spec.step || (control.spec.max - control.spec.min) / 100);
      const current = settingsOf(this.track)[control.key] ?? this.manualBaseline?.[control.key] ?? control.spec.min;
      input.value = String(current);
      this.renderOutput(input, control, Number(current));
    }
    if (this.el.adjust) this.el.adjust.hidden = !this.track || !this.manualControls.length;
    if (this.el.adjustNote) {
      const text = !this.live ? "開播後可以調整（依鏡頭支援的項目）。"
        : (!this.track ? "目前沒有使用鏡頭。" : (this.manualControls.length ? "" : "這個鏡頭（或瀏覽器）沒有提供亮度、曝光、白平衡的調整。"));
      if (this.el.adjustNote.textContent !== text) this.el.adjustNote.textContent = text;
      this.el.adjustNote.hidden = !text;
    }
  }

  statusText() {
    if (!this.enabled) return STATUS.off;
    if (!this.live) return STATUS.idle;
    if (!this.host?.cameraSource?.()) return STATUS.screen;
    if (this.controls) {
      if (this.manual) return STATUS.hardwareManual;
      return this.offsets.light > 0 || this.offsets.contrast > 0 ? STATUS.hardware : STATUS.fine;
    }
    if (this.loadPaused) return STATUS.load;
    if (this.software) return this.params?.denoise ? STATUS.softwareDenoise : STATUS.software;
    if (this.blocked) return this.canProcess ? STATUS.ultra : STATUS.unsupported;
    return STATUS.fine;
  }

  render() {
    if (this.el.toggle) this.el.toggle.checked = this.enabled;
    const text = this.statusText();
    if (this.el.status && this.el.status.textContent !== text) this.el.status.textContent = text;
    if (this.el.adjustNote && !this.live) this.renderSliders();
  }
}

export function initPictureTuning(doc = globalThis.document) {
  const toggle = doc?.getElementById?.("auto-enhance");
  if (!toggle) return null;
  const adjust = doc.getElementById("camera-adjust");
  return new PictureTuning({
    toggle,
    status: doc.getElementById("auto-enhance-status"),
    adjust,
    adjustNote: doc.getElementById("camera-adjust-note"),
    reset: doc.getElementById("camera-adjust-reset"),
    sliders: [...(adjust?.querySelectorAll?.("input[type=range]") ?? [])],
  }, { sharpenAvailable: installSharpenFilter(doc) });
}

const pagePicture = initPictureTuning(globalThis.document);
if (pagePicture) globalThis.StreamTogetherPicture = pagePicture;
