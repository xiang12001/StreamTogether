/** 鏡頭小視窗（#43）前端測試：假的 canvas、指標事件、localStorage 與主播頁，不開瀏覽器、鏡頭或螢幕。 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  PIP_CORNERS, PIP_STORAGE_KEY, PipControls, containBox, initPip, loadPip, positionFromCorner, previewBox, storePip, toCanvasPoint,
} from "../static/js/pip.js";
import {
  DEFAULT_PIP, FilterPipeline, ORIGINAL_FILTER, PIP_SIZES, normalizePip, pipLayout, pipMargin,
} from "../static/js/studio-effects.js";

async function settle() {
  for (let index = 0; index < 40; index += 1) await Promise.resolve();
}

const near = (actual, expected, tolerance = 1) => assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} 應接近 ${expected}`);

// ===== 位置、大小、邊界與比例 =====
test("預設是右下角的長方形，維持鏡頭原本比例；大小占畫面寬度的 20%、28%、36%", () => {
  assert.deepEqual({ ...DEFAULT_PIP }, { shape: "rectangle", size: "small", x: 1, y: 1 });
  assert.deepEqual({ ...PIP_SIZES }, { small: 0.2, medium: 0.28, large: 0.36 });
  assert.equal(pipMargin(1920, 1080), 38);
  assert.deepEqual(pipLayout(1920, 1080), { x: 1920 - 38 - 384, y: 1080 - 38 - 216, width: 384, height: 216 });
  for (const [size, ratio] of Object.entries(PIP_SIZES)) {
    for (const aspect of [16 / 9, 4 / 3, 1]) {
      const { width, height } = pipLayout(1920, 1080, { size, aspect });
      near(width, 1920 * ratio);
      near(width / height, aspect, 0.01);
    }
  }
});

test("四個角落與中間都在邊距內；圓形是正方形的範圍；直立鏡頭太高時等比縮小", () => {
  for (const [width, height] of [[1920, 1080], [1280, 720], [608, 1080], [1920, 800]]) {
    const margin = pipMargin(width, height);
    for (const shape of ["rectangle", "circle"]) {
      for (const size of Object.keys(PIP_SIZES)) {
        for (const aspect of [16 / 9, 9 / 16, 1]) {
          for (const x of [0, 0.5, 1]) {
            for (const y of [0, 0.5, 1]) {
              const box = pipLayout(width, height, { shape, size, x, y, aspect });
              assert.ok(box.x >= margin - 1 && box.y >= margin - 1, JSON.stringify([width, height, shape, size, aspect, box]));
              assert.ok(box.x + box.width <= width - margin + 1 && box.y + box.height <= height - margin + 1, JSON.stringify([width, height, shape, size, aspect, box]));
              if (shape === "circle") assert.equal(box.width, box.height);
              else near(box.width / box.height, aspect, 0.05);
            }
          }
        }
      }
    }
  }
  const tall = pipLayout(1920, 1080, { size: "large", aspect: 9 / 16 });
  assert.equal(tall.height, 1080 - 76, "高度受邊距限制");
  near(tall.width / tall.height, 9 / 16, 0.01);
});

test("不認得的設定一律用預設；位置限制在 0～1", () => {
  const fallback = { ...DEFAULT_PIP };
  for (const value of [null, undefined, 5, "x", [], { shape: "star", size: "huge", x: "1", y: Number.NaN }, { size: "__proto__" }, { size: "toString" }]) {
    assert.deepEqual(normalizePip(value), fallback, JSON.stringify(value));
  }
  assert.deepEqual(normalizePip({ shape: "circle", size: "large", x: -3, y: 9 }), { shape: "circle", size: "large", x: 0, y: 1 });
  assert.deepEqual(pipLayout(1920, 1080, { size: "nope", aspect: 0 }), pipLayout(1920, 1080));
  assert.deepEqual(pipLayout(1920, 1080, { x: Number.NaN, y: Infinity }), pipLayout(1920, 1080));
});

// ===== 繪製 =====
function makeCanvas() {
  const ctx = {
    filter: "none", globalCompositeOperation: "source-over", globalAlpha: 1, shadowBlur: 0, overlays: [], arcs: [], strokes: 0, clipped: 0, depth: 0, draws: 0,
    drawImage(source, ...args) {
      if (args.length === 8) this.overlays.push({ source, args, clipped: this.clipped > 0, filter: this.filter });
      else this.draws += 1;
    },
    fillRect() {}, save() { this.depth += 1; }, restore() { this.depth -= 1; this.clipped = 0; }, beginPath() {}, closePath() {},
    arc(x, y, radius) { this.arcs.push({ x, y, radius }); }, clip() { this.clipped += 1; }, stroke() { this.strokes += 1; }, strokeRect() { this.strokes += 1; },
  };
  const track = { stop() {}, contentHint: "" };
  return { width: 0, height: 0, ctx, getContext: () => ctx, captureStream: () => ({ getVideoTracks: () => [track], getTracks: () => [track] }) };
}

test("長方形畫整個鏡頭、不裁切、沒有描邊與陰影；圓形取中央正方形裁切、同樣沒有描邊；可在直播中切換", async () => {
  const canvas = makeCanvas();
  const screen = { videoWidth: 1920, videoHeight: 1080 };
  const camera = { videoWidth: 1280, videoHeight: 720 };
  const pipeline = new FilterPipeline(screen, canvas, { createWorker: () => null, overlay: camera, pip: { shape: "rectangle", size: "medium", x: 0, y: 0 } });
  await pipeline.start(ORIGINAL_FILTER);
  let overlay = canvas.ctx.overlays.at(-1);
  assert.deepEqual(overlay.args, [0, 0, 1280, 720, 38, 38, 538, 302]);
  assert.equal(overlay.clipped, false);
  assert.equal(overlay.filter, "none");
  assert.equal(canvas.ctx.arcs.length, 0);

  pipeline.setPip({ shape: "circle", size: "small", x: 1, y: 0 });
  assert.equal(pipeline.draw(), true);
  overlay = canvas.ctx.overlays.at(-1);
  assert.deepEqual(overlay.args, [280, 0, 720, 720, 1920 - 38 - 384, 38, 384, 384]);
  assert.equal(overlay.clipped, true);
  assert.deepEqual(canvas.ctx.arcs, [{ x: 1690, y: 230, radius: 192 }]);

  pipeline.setPip({ shape: "bad", size: "bad" });
  pipeline.draw();
  assert.deepEqual(canvas.ctx.overlays.at(-1).args.slice(4), Object.values(pipLayout(1920, 1080)));
  assert.equal(canvas.ctx.strokes, 0);
  assert.equal(canvas.ctx.shadowBlur, 0);
  assert.equal(canvas.ctx.depth, 0);
  pipeline.setOverlay({ videoWidth: 480, videoHeight: 640 });
  pipeline.draw();
  const [, , sourceWidth, sourceHeight, , , width, height] = canvas.ctx.overlays.at(-1).args;
  assert.deepEqual([sourceWidth, sourceHeight], [480, 640]);
  near(width / height, 3 / 4, 0.01);
  pipeline.stop();
});

// ===== 座標換算 =====
test("object-fit: contain 的內容範圍：左右或上下黑邊都算對", () => {
  assert.deepEqual(containBox(960, 540, 1920, 1080), { left: 0, top: 0, width: 960, height: 540, scale: 0.5 });
  assert.deepEqual(containBox(1000, 540, 1920, 1080), { left: 20, top: 0, width: 960, height: 540, scale: 0.5 });
  assert.deepEqual(containBox(960, 640, 1920, 1080), { left: 0, top: 50, width: 960, height: 540, scale: 0.5 });
  assert.equal(containBox(0, 540, 1920, 1080), null);
  assert.equal(containBox(960, 540, 0, 0), null);
});

test("指標座標換成 canvas 座標，並能換回預覽上的位置", () => {
  const rect = { left: 100, top: 200, width: 1000, height: 540 };
  assert.deepEqual(toCanvasPoint(120, 200, rect, 1920, 1080), { x: 0, y: 0 });
  assert.deepEqual(toCanvasPoint(1080, 740, rect, 1920, 1080), { x: 1920, y: 1080 });
  assert.deepEqual(toCanvasPoint(100, 190, rect, 1920, 1080), { x: -40, y: -20 }, "黑邊與畫面外照比例");
  const layout = pipLayout(1920, 1080);
  const box = previewBox(rect, 1920, 1080, layout);
  const back = toCanvasPoint(rect.left + box.left, rect.top + box.top, rect, 1920, 1080);
  near(back.x, layout.x, 0.001);
  near(back.y, layout.y, 0.001);
  near(box.width, layout.width / 2, 0.001);
  assert.equal(toCanvasPoint(0, 0, { left: 0, top: 0, width: 0, height: 0 }, 1920, 1080), null);
  assert.equal(previewBox(rect, 0, 0, layout), null);
});

test("拖到哪裡就換成 0～1 的位置；超出邊距就貼邊，沒有移動空間的方向維持原值", () => {
  const layout = pipLayout(1920, 1080);
  assert.deepEqual(positionFromCorner(layout.x, layout.y, layout, 1920, 1080), { x: 1, y: 1 });
  assert.deepEqual(positionFromCorner(-500, 99999, layout, 1920, 1080), { x: 0, y: 1 });
  const middle = positionFromCorner(768, 432, layout, 1920, 1080);
  const placed = pipLayout(1920, 1080, { ...middle });
  near(placed.x, 768);
  near(placed.y, 432);
  const full = pipLayout(1920, 1080, { size: "large", aspect: 9 / 16 });
  assert.equal(positionFromCorner(100, 500, full, 1920, 1080, { x: 0.3, y: 0.7 }).y, 0.7);
});

// ===== 記憶 =====
function fakeStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return { values, getItem: (key) => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); } };
}

test("設定記在 localStorage；內容壞掉、不存在或丟出例外時用預設，照常使用", () => {
  const storage = fakeStorage();
  storePip({ shape: "circle", size: "large", x: 0.25, y: 0 }, () => storage);
  assert.deepEqual(loadPip(() => storage), { shape: "circle", size: "large", x: 0.25, y: 0 });
  for (const broken of ["{", "null", "[]", '"text"', '{"size":"huge"}']) assert.deepEqual(loadPip(() => fakeStorage({ [PIP_STORAGE_KEY]: broken })), { ...DEFAULT_PIP }, broken);
  assert.deepEqual(loadPip(() => undefined), { ...DEFAULT_PIP });
  const blocked = () => { throw new Error("test-only storage blocked"); };
  assert.deepEqual(loadPip(blocked), { ...DEFAULT_PIP });
  storePip({ ...DEFAULT_PIP }, blocked);
});

// ===== 控制與拖曳 =====
function buttons(names) {
  return Object.fromEntries(names.map((name) => {
    const listeners = new Map();
    const classes = new Set();
    const node = {
      attributes: new Map(), style: {}, hidden: true, classes, captured: [],
      classList: { toggle: (value, on) => { if (on) classes.add(value); else classes.delete(value); } },
      setAttribute(key, value) { this.attributes.set(key, value); },
      setPointerCapture(id) { this.captured.push(id); },
      addEventListener(event, handler) { listeners.set(event, handler); },
      fire(event, detail = {}) { listeners.get(event)?.({ preventDefault() {}, ...detail }); },
    };
    return [name, node];
  }));
}

function makeControls({ active = true, storage = fakeStorage(), rect = { left: 0, top: 0, width: 960, height: 540 } } = {}) {
  const sizes = buttons(["small", "medium", "large"]);
  const shapes = buttons(["rectangle", "circle"]);
  const corners = buttons(Object.keys(PIP_CORNERS));
  const { handle } = buttons(["handle"]);
  const stage = { rect, getBoundingClientRect() { return this.rect; } };
  const controls = new PipControls({ handle, stage, sizes, shapes, corners }, { storage: () => storage });
  const host = { on: active, applied: [], active() { return this.on; }, size: () => ({ width: 1920, height: 1080 }), aspect: () => 16 / 9, apply(pip) { this.applied.push(pip); } };
  controls.attach(host);
  return { controls, host, sizes, shapes, corners, handle, stage, storage };
}

test("大小、形狀、角落按鈕：立即套用、標出選取、記住設定；沒在分享時也能先設定", () => {
  const { controls, host, sizes, shapes, corners, storage, handle } = makeControls({ active: false });
  assert.equal(handle.hidden, true, "沒有小視窗時沒有把手");
  assert.equal(sizes.small.attributes.get("aria-pressed"), "true");
  sizes.large.fire("click");
  shapes.circle.fire("click");
  corners["top-left"].fire("click");
  assert.deepEqual(controls.options(), { shape: "circle", size: "large", x: 0, y: 0 });
  assert.deepEqual(host.applied.at(-1), controls.options());
  assert.deepEqual([sizes.small, sizes.large, shapes.rectangle, shapes.circle].map((button) => button.attributes.get("aria-pressed")), ["false", "true", "false", "true"]);
  assert.deepEqual(JSON.parse(storage.values.get(PIP_STORAGE_KEY)), controls.options());
  for (const [corner, position] of Object.entries(PIP_CORNERS)) {
    corners[corner].fire("click");
    assert.deepEqual([controls.options().x, controls.options().y], [position.x, position.y], corner);
  }
  assert.deepEqual(makeControls({ storage }).controls.options(), controls.options(), "重新整理後仍在");
});

test("把手蓋在小視窗上：跟著縮放、換大小與形狀移動；沒有小視窗時隱藏", () => {
  const { controls, host, handle, stage, sizes, shapes } = makeControls();
  const layout = pipLayout(1920, 1080);
  assert.equal(handle.hidden, false);
  assert.deepEqual([handle.style.left, handle.style.top, handle.style.width, handle.style.height],
    [layout.x / 2, layout.y / 2, layout.width / 2, layout.height / 2].map((value) => `${value.toFixed(1)}px`));
  stage.rect = { left: 0, top: 0, width: 1000, height: 540 };
  controls.sync();
  assert.equal(handle.style.left, `${(20 + layout.x / 2).toFixed(1)}px`, "左右有黑邊");
  sizes.large.fire("click");
  near(Number.parseFloat(handle.style.width), 1920 * 0.36 / 2);
  shapes.circle.fire("click");
  assert.ok(handle.classes.has("is-circle"));
  host.on = false;
  controls.sync();
  assert.equal(handle.hidden, true);
});

test("拖曳：不跳到指標位置、即時套用、放開才記住；其他指標與右鍵不動作", () => {
  const { controls, host, handle, storage } = makeControls();
  const layout = pipLayout(1920, 1080);
  const start = { pointerId: 7, button: 0, clientX: (layout.x + 100) / 2, clientY: (layout.y + 50) / 2 };
  handle.fire("pointerdown", { ...start, button: 2 });
  assert.equal(controls.drag, null);
  handle.fire("pointerdown", start);
  assert.deepEqual(handle.captured, [7]);
  assert.ok(handle.classes.has("is-dragging"));
  handle.fire("pointermove", { ...start });
  assert.deepEqual([controls.options().x, controls.options().y], [1, 1], "按下後沒移動就不變");
  handle.fire("pointermove", { pointerId: 9, clientX: 0, clientY: 0 });
  assert.deepEqual([controls.options().x, controls.options().y], [1, 1]);
  handle.fire("pointermove", { pointerId: 7, clientX: (400 + 100) / 2, clientY: (300 + 50) / 2 });
  const placed = pipLayout(1920, 1080, { ...host.applied.at(-1) });
  near(placed.x, 400);
  near(placed.y, 300);
  assert.equal(storage.values.size, 0, "拖曳中不寫入");
  handle.fire("pointermove", { pointerId: 7, clientX: -9999, clientY: 9999 });
  assert.deepEqual([controls.options().x, controls.options().y], [0, 1], "拖出畫面就貼邊");
  handle.fire("pointerup");
  assert.equal(handle.classes.has("is-dragging"), false);
  assert.deepEqual(JSON.parse(storage.values.get(PIP_STORAGE_KEY)), controls.options());
  handle.fire("pointermove", { pointerId: 7, clientX: 100, clientY: 100 });
  assert.deepEqual([controls.options().x, controls.options().y], [0, 1], "放開後不再移動");
});

test("拖曳途中停止分享：結束拖曳並隱藏把手；localStorage 被封鎖也能拖", () => {
  const { controls, host, handle } = makeControls({ storage: { getItem() { throw new Error("test-only"); }, setItem() { throw new Error("test-only"); } } });
  handle.fire("pointerdown", { pointerId: 1, button: 0, clientX: 800, clientY: 450 });
  handle.fire("pointermove", { pointerId: 1, clientX: 300, clientY: 300 });
  assert.notEqual(controls.options().x, 1);
  host.on = false;
  handle.fire("pointermove", { pointerId: 1, clientX: 0, clientY: 0 });
  assert.equal(controls.drag, null);
  controls.sync();
  assert.equal(handle.hidden, true);
  handle.fire("pointerdown", { pointerId: 2, button: 0, clientX: 800, clientY: 450 });
  assert.equal(controls.drag, null, "沒有小視窗時不能拖");
});

// ===== 主播頁整合 =====
async function withStudio(body, { pip } = {}) {
  const saved = new Map();
  const install = (name, value) => {
    saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  };
  const elements = new Map();
  const canvas = makeCanvas();
  const element = (id) => {
    if (!elements.has(id)) {
      const listeners = new Map();
      const classes = new Set();
      elements.set(id, {
        id, textContent: "", value: { "music-volume": "50", "mic-volume": "100" }[id] ?? "", disabled: false, hidden: false, checked: id === "screen-pip", files: [],
        dataset: {}, style: {}, attributes: new Map(), srcObject: null, videoWidth: id === "screen-video" ? 1920 : 1280, videoHeight: id === "screen-video" ? 1080 : 720, classes,
        classList: { toggle: (name, on) => { if (on) classes.add(name); else classes.delete(name); } }, setAttribute(name, value) { this.attributes.set(name, value); },
        append() {}, replaceChildren() {}, remove() {}, play: async () => {}, setPointerCapture() {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 960, height: 540 }),
        addEventListener(name, handler) { listeners.set(name, [...(listeners.get(name) || []), handler]); },
        fire(name, event = {}) { return (listeners.get(name) || []).map((handler) => handler({ type: name, preventDefault() {}, ...event })); },
        click() { return this.disabled ? [] : this.fire("click"); },
        ...(id === "filter-canvas" ? canvas : {}),
      });
    }
    return elements.get(id);
  };
  const track = (kind) => ({ kind, enabled: true, onended: null, stopCount: 0, stop() { this.stopCount += 1; }, getSettings: () => ({ width: 1280, height: 720 }) });
  const stream = (...tracks) => ({ getTracks: () => tracks, getVideoTracks: () => tracks.filter((item) => item.kind === "video"), getAudioTracks: () => tracks.filter((item) => item.kind === "audio") });
  const connections = [];
  class Connection {
    constructor() { this.tracks = []; this.connectionState = "new"; this.closeCount = 0; connections.push(this); }
    addTrack(item) { const sender = { track: item, replaced: [], getParameters: () => ({ encodings: [{}] }), async setParameters() {}, async replaceTrack(next) { this.replaced.push(next); this.track = next; } }; this.tracks.push(sender); return sender; }
    getSenders() { return this.tracks; }
    async createOffer() { return { type: "offer", sdp: "v=0" }; }
    async setLocalDescription(description) { this.localDescription = description; }
    close() { this.closeCount += 1; }
  }
  const outgoing = [];
  const handlers = new Map();
  const socket = {
    connected: false, id: undefined,
    on(event, handler) { handlers.set(event, [...(handlers.get(event) || []), handler]); },
    server(event, payload) { for (const handler of handlers.get(event) || []) handler(payload); },
    connect() { this.connected = true; this.id = "host"; this.server("stream:state", { live: false }); this.server("connect"); },
    disconnect() { this.connected = false; this.server("disconnect"); },
    timeout() { return { emit: (event, payload, ack) => this.emit(event, payload, ack) }; },
    emit(event, payload, ack) {
      outgoing.push({ event, payload });
      const state = { live: true, broadcaster_id: "host", stream_id: "stream-one", title: "" };
      if (event === "broadcast:start") { this.server("stream:state", state); ack?.(null, { ok: true, state }); } else ack?.(null, { ok: true });
    },
  };
  const timers = new Map();
  let timerId = 0;
  const storage = fakeStorage(pip ? { [PIP_STORAGE_KEY]: JSON.stringify(pip) } : {});
  try {
    install("document", { body: { dataset: {} }, getElementById: element, createElement: () => element(`created-${elements.size}`) });
    install("window", { isSecureContext: true, addEventListener() {} });
    install("navigator", { mediaDevices: {
      getUserMedia: async () => stream(track("video"), track("audio")), getDisplayMedia: async () => stream(track("video")),
    } });
    install("fetch", async () => ({ ok: true, json: async () => ({ iceServers: [] }) }));
    install("io", () => socket);
    install("RTCPeerConnection", Connection);
    install("localStorage", storage);
    install("setTimeout", (callback, delay) => { timerId += 1; timers.set(timerId, { callback, delay }); return timerId; });
    install("clearTimeout", (id) => { timers.delete(id); });
    install("Worker", undefined);
    install("ResizeObserver", undefined);
    install("StreamTogetherPip", initPip(globalThis.document));
    await import(`../static/js/broadcast.js?pip-test=${Math.random()}`);
    await settle();
    const frame = () => { for (const [id, timer] of [...timers]) if (timer.delay < 100) { timers.delete(id); timer.callback(); } };
    await body({ element, socket, outgoing, connections, canvas, frame, storage, controls: globalThis.StreamTogetherPip });
  } finally {
    socket.disconnect();
    await settle();
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  }
}

test("主播頁：分享螢幕時用長方形小視窗；分享中改大小、形狀、位置與拖曳都不換軌、不重新協商", async () => {
  await withStudio(async ({ element, socket, outgoing, connections, canvas, frame, controls }) => {
    element("start-broadcast").click();
    await settle();
    socket.server("viewer:joined", { viewer_id: "viewer-one", stream_id: "stream-one", connection_id: "c1" });
    await settle();
    const handle = element("pip-handle");
    assert.equal(handle.hidden, true);
    element("toggle-screen").click();
    await settle();
    const layout = pipLayout(1920, 1080);
    let overlay = canvas.ctx.overlays.at(-1);
    assert.equal(overlay.source, element("local-video"));
    assert.deepEqual(overlay.args, [0, 0, 1280, 720, layout.x, layout.y, layout.width, layout.height]);
    assert.equal(overlay.clipped, false);
    assert.equal(handle.hidden, false, "把手蓋在小視窗上");
    const sender = connections[0].tracks.find((item) => item.track.kind !== "audio");
    const replaced = sender.replaced.length;
    const offers = outgoing.filter((item) => item.event === "webrtc:offer").length;
    element("pip-size-large").click();
    element("pip-shape-circle").click();
    element("pip-corner-top-left").click();
    frame();
    overlay = canvas.ctx.overlays.at(-1);
    assert.deepEqual(overlay.args.slice(4), [38, 38, 691, 691]);
    assert.equal(overlay.clipped, true);
    element("pip-shape-rectangle").click();
    handle.fire("pointerdown", { pointerId: 1, button: 0, clientX: 30, clientY: 30 });
    handle.fire("pointermove", { pointerId: 1, clientX: 330, clientY: 130 });
    handle.fire("pointerup", { pointerId: 1 });
    frame();
    near(canvas.ctx.overlays.at(-1).args[4], 38 + 600, 2);
    near(canvas.ctx.overlays.at(-1).args[5], 38 + 200, 2);
    assert.equal(sender.replaced.length, replaced, "同一條合成軌");
    assert.equal(outgoing.filter((item) => item.event === "webrtc:offer").length, offers);
    assert.equal(connections[0].closeCount, 0);
    assert.equal(canvas.ctx.strokes, 0);
    assert.equal(JSON.parse(globalThis.localStorage.getItem(PIP_STORAGE_KEY)).size, "large");
    assert.equal(controls.options().shape, "rectangle");
  });
});

test("主播頁：「顯示我的鏡頭」分享中可隨時切換；關攝影機時小視窗與把手隱藏；切回鏡頭不畫小視窗", async () => {
  await withStudio(async ({ element, canvas, frame }) => {
    element("start-broadcast").click();
    await settle();
    element("toggle-screen").click();
    await settle();
    const handle = element("pip-handle");
    assert.deepEqual(canvas.ctx.overlays.at(-1).args.slice(4), [38, 38, 538, 538], "沿用上次記住的設定");
    element("screen-pip").checked = false;
    element("screen-pip").fire("change");
    await settle();
    assert.equal(handle.hidden, true);
    element("screen-pip").checked = true;
    element("screen-pip").fire("change");
    await settle();
    assert.equal(handle.hidden, false);
    element("toggle-camera").click();
    await settle();
    assert.equal(handle.hidden, true);
    const count = canvas.ctx.overlays.length;
    frame();
    assert.equal(canvas.ctx.overlays.length, count);
    element("toggle-camera").click();
    element("toggle-screen").click();
    await settle();
    frame();
    assert.equal(handle.hidden, true);
  }, { pip: { shape: "circle", size: "medium", x: 0, y: 0 } });
});

test("用到的 id 都在 broadcast.html；pip.js 在 broadcast.js 之前；文字改成「顯示我的鏡頭」", async () => {
  const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");
  const markup = await read("templates/broadcast.html");
  const ids = ["pip-handle", "filter-canvas", "screen-pip", ...Object.keys(PIP_SIZES).map((size) => `pip-size-${size}`),
    "pip-shape-rectangle", "pip-shape-circle", ...Object.keys(PIP_CORNERS).map((corner) => `pip-corner-${corner}`)];
  for (const id of ids) assert.equal(markup.split(`id="${id}"`).length, 2, id);
  assert.ok(markup.indexOf("js/pip.js") < markup.indexOf("js/broadcast.js"));
  assert.ok(markup.includes("顯示我的鏡頭"));
  assert.ok(!markup.includes("右下角顯示鏡頭小視窗"));
  assert.equal(initPip(undefined), null);
  assert.equal(initPip({ getElementById: () => null }), null);
});
