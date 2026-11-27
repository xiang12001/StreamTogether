/** 鏡頭調整（#86 的 B2）：亮度、曝光、白平衡（色溫）滑桿。
 *
 * - 用鏡頭本身的設定（getCapabilities／applyConstraints），畫面由鏡頭處理，**不增加延遲、不經畫面處理**。
 * - 鏡頭不支援的項目整列隱藏；都不支援時說明。拖曳時最多每 100 ms 套用一次。
 * - 曝光優先用曝光補償；沒有時，鏡頭能切到手動曝光才顯示曝光時間。白平衡要能切到手動才顯示。
 * - 「恢復預設」與停播：改回開播時的設定（原本是自動曝光／自動白平衡就改回自動）。
 *
 * broadcast.js 只經 globalThis.StreamTogetherCameraAdjust 使用（都用 ?. 呼叫），沒載入時行為與原本相同。
 */

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const round2 = (value) => Math.round(value * 100) / 100;
export const APPLY_INTERVAL_MS = 100;
const RESTORABLE = ["brightness", "exposureCompensation", "exposureTime", "colorTemperature", "exposureMode", "whiteBalanceMode"];

function range(capabilities, key) {
  const value = capabilities?.[key];
  return value && Number.isFinite(value.min) && Number.isFinite(value.max) && value.max > value.min ? value : null;
}

export function snap(value, spec) {
  const step = Number.isFinite(spec.step) && spec.step > 0 ? spec.step : 0;
  const snapped = step ? spec.min + Math.round((value - spec.min) / step) * step : value;
  return clamp(round2(snapped), spec.min, spec.max);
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

export function restorable(settings) {
  const out = {};
  for (const key of RESTORABLE) if (settings?.[key] !== undefined) out[key] = settings[key];
  return out;
}

export function outputLabel(control, value) {
  if (control.key === "colorTemperature") return `${Math.round(value)} K`;
  if (control.key === "exposureCompensation") return `${value > 0 ? "+" : ""}${round2(value)}`;
  return String(round2(value));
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

export const NOTES = Object.freeze({
  idle: "開播後可以調整（依鏡頭支援的項目）。",
  noCamera: "目前沒有使用鏡頭。",
  unsupported: "這個鏡頭（或瀏覽器）沒有提供亮度、曝光、白平衡的調整。",
});

/** broadcast.js 在 attach(host) 提供：live()（自己正在直播的 stream_id 或 null）、camera()（目前的鏡頭軌，沒有時 null）。 */
export class CameraAdjust {
  constructor(elements = {}, { setTimer = (callback, ms) => globalThis.setTimeout(callback, ms) } = {}) {
    this.el = elements;
    this.setTimer = setTimer;
    this.host = null;
    this.track = null;
    this.controls = [];
    this.baseline = null;
    this.changed = false;
    this.pending = null;
    this.timer = null;
    for (const input of this.el.sliders || []) input.addEventListener?.("input", () => this.slide(input));
    this.el.reset?.addEventListener?.("click", () => { void this.reset(); });
    this.render();
  }

  attach(host) {
    this.host = host;
    this.sync();
    this.render();
  }

  get live() {
    return !!this.host?.live?.();
  }

  /** broadcast.js 每次更新畫面時呼叫：鏡頭換了（開播、換鏡頭、切到螢幕）就重新讀能力。 */
  sync() {
    const camera = this.live ? (this.host?.camera?.() ?? null) : null;
    if (camera !== this.track) {
      this.track = camera;
      this.controls = manualControls(capabilitiesOf(camera));
      this.baseline = { ...settingsOf(camera) };
      this.changed = false;
      this.render();
    }
  }

  /** 停播：改過的設定改回開播時的值（在停止鏡頭之前呼叫）。 */
  stop() {
    if (this.changed && this.track && this.baseline) void applyCamera(this.track, this.restoreSettings());
    this.track = null;
    this.controls = [];
    this.baseline = null;
    this.changed = false;
    this.render();
  }

  restoreSettings() {
    const settings = restorable(this.baseline);
    // 開播時是自動曝光／自動白平衡：改回自動。
    for (const control of this.controls) {
      if (control.mode && this.baseline?.[control.mode[0]] === undefined) settings[control.mode[0]] = "continuous";
    }
    return settings;
  }

  slide(input) {
    const control = this.controls.find((item) => item.id === input.dataset?.setting);
    const value = Number(input.value);
    if (!control || !this.track || !Number.isFinite(value)) return;
    this.renderOutput(input, control, value);
    const settings = { [control.key]: snap(value, control.spec) };
    if (control.mode) settings[control.mode[0]] = control.mode[1];
    this.pending = { ...(this.pending || {}), ...settings };
    this.changed = true;
    if (this.timer !== null) return;
    this.timer = this.setTimer(() => {
      this.timer = null;
      const pending = this.pending;
      this.pending = null;
      void applyCamera(this.track, pending);
    }, APPLY_INTERVAL_MS);
  }

  async reset() {
    if (!this.track) return;
    await applyCamera(this.track, this.restoreSettings());
    this.changed = false;
    this.render();
  }

  renderOutput(input, control, value) {
    const output = input.parentElement?.querySelector?.("output") ?? null;
    if (output) output.textContent = outputLabel(control, value);
  }

  render() {
    const supported = new Map(this.controls.map((control) => [control.id, control]));
    for (const input of this.el.sliders || []) {
      const control = supported.get(input.dataset?.setting);
      const row = input.closest?.(".camera-adjust-row") ?? input.parentElement;
      if (row) row.hidden = !control;
      if (!control) continue;
      input.min = String(control.spec.min);
      input.max = String(control.spec.max);
      input.step = String(control.spec.step || (control.spec.max - control.spec.min) / 100);
      const current = settingsOf(this.track)[control.key] ?? this.baseline?.[control.key] ?? control.spec.min;
      input.value = String(current);
      this.renderOutput(input, control, Number(current));
    }
    if (this.el.adjust) this.el.adjust.hidden = !this.track || !this.controls.length;
    if (this.el.note) {
      const text = !this.live ? NOTES.idle : (!this.track ? NOTES.noCamera : (this.controls.length ? "" : NOTES.unsupported));
      if (this.el.note.textContent !== text) this.el.note.textContent = text;
      this.el.note.hidden = !text;
    }
  }
}

export function initCameraAdjust(doc = globalThis.document) {
  const adjust = doc?.getElementById?.("camera-adjust");
  if (!adjust) return null;
  return new CameraAdjust({
    adjust,
    note: doc.getElementById("camera-adjust-note"),
    reset: doc.getElementById("camera-adjust-reset"),
    sliders: [...(adjust.querySelectorAll?.("input[type=range]") ?? [])],
  });
}

const pageAdjust = initCameraAdjust(globalThis.document);
if (pageAdjust) globalThis.StreamTogetherCameraAdjust = pageAdjust;
