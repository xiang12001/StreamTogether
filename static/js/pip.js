/** 鏡頭小視窗（#43）：分享螢幕時疊在畫面上的「我的鏡頭」。
 *
 * - 預設長方形、直角、沒有外框也沒有陰影，維持鏡頭原本比例；另有圓形可選。大小分小、中、大。
 * - 在主播預覽畫面上用滑鼠或觸控直接拖曳；另有四個角落按鈕，方便鍵盤操作。
 * - 位置以 0～1 的比例儲存（0 靠左／上、1 靠右／下），限制在畫面邊距內；設定記在 localStorage（try/catch）。
 *
 * 觀眾看到的是合成後的畫面：實際繪製在 studio-effects.js 的 FilterPipeline，不改訊號或事件。
 * broadcast.js 只經 globalThis.StreamTogetherPip 使用；沒載入時沿用右下角的圓形小視窗。
 */
import { DEFAULT_PIP, PIP_SHAPES, PIP_SIZES, clampRatio, normalizePip, pipLayout, pipMargin } from "./studio-effects.js";

export const PIP_STORAGE_KEY = "streamtogether.pip";
export const PIP_CORNERS = Object.freeze({
  "top-left": Object.freeze({ x: 0, y: 0 }),
  "top-right": Object.freeze({ x: 1, y: 0 }),
  "bottom-left": Object.freeze({ x: 0, y: 1 }),
  "bottom-right": Object.freeze({ x: 1, y: 1 }),
});

// 無痕視窗或封鎖網站資料時 localStorage 可能不存在或丟出例外：用預設值、不記住。
export function loadPip(storage = () => globalThis.localStorage, key = PIP_STORAGE_KEY, defaults = DEFAULT_PIP) {
  try {
    return normalizePip(JSON.parse(storage()?.getItem(key) || "null"), defaults);
  } catch {
    return normalizePip(null, defaults);
  }
}

export function storePip(pip, storage = () => globalThis.localStorage, key = PIP_STORAGE_KEY) {
  try {
    storage()?.setItem(key, JSON.stringify(pip));
  } catch {
    // 無法保存只影響下次載入，本頁仍照目前設定運作。
  }
}

// ===== 座標換算 =====
/** object-fit: contain 的實際內容範圍（相對於元素左上角）；四周可能有黑邊。 */
export function containBox(boxWidth, boxHeight, contentWidth, contentHeight) {
  if (!(boxWidth > 0 && boxHeight > 0 && contentWidth > 0 && contentHeight > 0)) return null;
  const scale = Math.min(boxWidth / contentWidth, boxHeight / contentHeight);
  const width = contentWidth * scale;
  const height = contentHeight * scale;
  return { left: (boxWidth - width) / 2, top: (boxHeight - height) / 2, width, height, scale };
}

/** 畫面座標（clientX／clientY）換成 canvas 座標；超出畫面時照比例回傳，由呼叫端限制範圍。 */
export function toCanvasPoint(clientX, clientY, rect, canvasWidth, canvasHeight) {
  const box = containBox(rect.width, rect.height, canvasWidth, canvasHeight);
  if (!box) return null;
  return { x: (clientX - rect.left - box.left) / box.scale, y: (clientY - rect.top - box.top) / box.scale };
}

/** 小視窗在預覽上的範圍（相對於預覽元素），給拖曳用的把手定位。 */
export function previewBox(rect, canvasWidth, canvasHeight, layout) {
  const box = containBox(rect.width, rect.height, canvasWidth, canvasHeight);
  if (!box) return null;
  return {
    left: box.left + layout.x * box.scale, top: box.top + layout.y * box.scale,
    width: layout.width * box.scale, height: layout.height * box.scale,
  };
}

/** 小視窗左上角想放在 (x, y) 時的比例位置；限制在邊距內，沒有移動空間的方向維持原值。 */
export function positionFromCorner(x, y, layout, canvasWidth, canvasHeight, current = DEFAULT_PIP) {
  const margin = pipMargin(canvasWidth, canvasHeight);
  const ratio = (value, size, total, fallback) => {
    const space = total - margin * 2 - size;
    return space > 0 ? clampRatio((value - margin) / space, fallback) : fallback;
  };
  return { x: ratio(x, layout.width, canvasWidth, current.x), y: ratio(y, layout.height, canvasHeight, current.y) };
}

// 同一個元件可以建立多份：我的鏡頭（預設）與連麥來賓（#24，cohost-host.js 以自己的 storageKey 與預設值建立）。
export class PipControls {
  constructor({ handle = null, stage = null, sizes = {}, shapes = {}, corners = {} }, {
    storage = () => globalThis.localStorage, storageKey = PIP_STORAGE_KEY, defaults = DEFAULT_PIP,
  } = {}) {
    this.handle = handle;
    this.stage = stage;
    this.sizes = sizes;
    this.shapes = shapes;
    this.corners = corners;
    this.storage = storage;
    this.storageKey = storageKey;
    this.defaults = defaults;
    this.pip = loadPip(storage, storageKey, defaults);
    this.host = null;
    this.drag = null;
    for (const [size, button] of Object.entries(sizes)) button?.addEventListener("click", () => this.update({ size }));
    for (const [shape, button] of Object.entries(shapes)) button?.addEventListener("click", () => this.update({ shape }));
    for (const [corner, button] of Object.entries(corners)) button?.addEventListener("click", () => this.update(PIP_CORNERS[corner]));
    handle?.addEventListener("pointerdown", (event) => this.startDrag(event));
    handle?.addEventListener("pointermove", (event) => this.moveDrag(event));
    for (const name of ["pointerup", "pointercancel", "lostpointercapture"]) handle?.addEventListener(name, () => this.endDrag());
    this.render();
  }

  // broadcast.js 提供：active()（小視窗正在畫面上）、size()（canvas 寬高）、aspect()（鏡頭比例）、apply(pip)。
  attach(host) {
    this.host = host;
    this.sync();
  }

  options() {
    return { ...this.pip };
  }

  update(change, { store = true } = {}) {
    this.pip = normalizePip({ ...this.pip, ...change }, this.defaults);
    if (store) storePip(this.pip, this.storage, this.storageKey);
    this.host?.apply(this.options());
    this.sync();
  }

  layout() {
    const { width, height } = this.host.size();
    return pipLayout(width, height, { ...this.pip, aspect: this.host.aspect() });
  }

  startDrag(event) {
    if (!this.host?.active() || this.drag || (event.button !== undefined && event.button > 0)) return;
    const { width, height } = this.host.size();
    const point = toCanvasPoint(event.clientX, event.clientY, this.stage.getBoundingClientRect(), width, height);
    if (!point) return;
    const layout = this.layout();
    event.preventDefault?.();
    // 記下按在小視窗的哪裡，拖曳時不會跳到指標位置。
    this.drag = { id: event.pointerId, dx: point.x - layout.x, dy: point.y - layout.y };
    try { this.handle.setPointerCapture?.(event.pointerId); } catch { /* 指標已離開 */ }
    this.handle.classList.toggle("is-dragging", true);
  }

  moveDrag(event) {
    if (!this.drag || (event.pointerId !== undefined && event.pointerId !== this.drag.id)) return;
    if (!this.host?.active()) {
      this.endDrag();
      return;
    }
    const { width, height } = this.host.size();
    const point = toCanvasPoint(event.clientX, event.clientY, this.stage.getBoundingClientRect(), width, height);
    if (!point) return;
    // 拖曳中只更新畫面，放開才記住。
    this.update(positionFromCorner(point.x - this.drag.dx, point.y - this.drag.dy, this.layout(), width, height, this.pip), { store: false });
  }

  endDrag() {
    if (!this.drag) return;
    this.drag = null;
    this.handle.classList.toggle("is-dragging", false);
    storePip(this.pip, this.storage, this.storageKey);
  }

  // broadcast.js 更新畫面、canvas 尺寸改變或視窗縮放時呼叫：把手跟著小視窗移動，沒有小視窗時隱藏。
  sync() {
    this.render();
    if (!this.handle) return;
    const active = !!this.host?.active();
    const { width, height } = active ? this.host.size() : { width: 0, height: 0 };
    const box = active && width > 0 && height > 0
      ? previewBox(this.stage.getBoundingClientRect(), width, height, this.layout()) : null;
    this.handle.hidden = !box;
    if (!box) {
      this.endDrag();
      return;
    }
    for (const key of ["left", "top", "width", "height"]) this.handle.style[key] = `${box[key].toFixed(1)}px`;
    this.handle.classList.toggle("is-circle", this.pip.shape === "circle");
  }

  render() {
    for (const [size, button] of Object.entries(this.sizes)) button?.setAttribute("aria-pressed", String(this.pip.size === size));
    for (const [shape, button] of Object.entries(this.shapes)) button?.setAttribute("aria-pressed", String(this.pip.shape === shape));
  }
}

export function initPip(doc = globalThis.document, options = {}) {
  const handle = doc?.getElementById?.("pip-handle");
  if (!handle) return null;
  const group = (prefix, names) => Object.fromEntries(names.map((name) => [name, doc.getElementById(`${prefix}-${name}`)]));
  const controls = new PipControls({
    handle,
    stage: doc.getElementById("filter-canvas"),
    sizes: group("pip-size", Object.keys(PIP_SIZES)),
    shapes: group("pip-shape", [...PIP_SHAPES]),
    corners: group("pip-corner", Object.keys(PIP_CORNERS)),
  }, options);
  const sync = () => controls.sync();
  globalThis.window?.addEventListener?.("resize", sync);
  if (typeof globalThis.ResizeObserver === "function") new globalThis.ResizeObserver(sync).observe(doc.getElementById("filter-canvas"));
  return controls;
}

// 瀏覽器載入時建立掛勾；測試在 Node import 時沒有 document，不做任何事。
const pageControls = initPip(globalThis.document);
if (pageControls) globalThis.StreamTogetherPip = pageControls;
