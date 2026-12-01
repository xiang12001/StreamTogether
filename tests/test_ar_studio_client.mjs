// AR 禮物特效（AR-GIFTS.md，#108）的繪製與主播頁掛勾：FilterPipeline 的 augment、ar-render.js、ar-studio.js。
// 假的 canvas、DOM、socket 與工作執行緒；不需要瀏覽器、MediaPipe 或 Three.js。
import test from "node:test";
import assert from "node:assert/strict";

import { FilterPipeline } from "../static/js/studio-effects.js";
import { CROWN_YAWS, MAX_FLAME_PARTICLES, drawArShow, nearestCrown, opaqueBounds, warmUpDrawing } from "../static/js/ar-render.js";
import { AR_LABELS, AR_SESSION_KEY, AR_SETTLE_MS, ArStudio, PREVIEW_PREFIX, sourceFrames } from "../static/js/ar-studio.js";
import { AR_PREFERENCE_KEY, ArShowQueue, facePose } from "../static/js/ar-gifts.js";

const W = 1280;
const H = 720;

// ===== 假的 canvas 2D =====

function fakeContext() {
  const ctx = {
    ops: [], images: [], texts: [], transforms: [], gradients: 0, alpha: [],
    globalAlpha: 1, globalCompositeOperation: "source-over", filter: "none", fillStyle: "", strokeStyle: "", lineWidth: 1,
    font: "", textAlign: "left", textBaseline: "alphabetic",
    drawImage(source, ...args) {
      this.ops.push(args.length === 8 ? "overlay" : "image");
      this.images.push({ source, args, alpha: this.globalAlpha, transforms: [...this.transforms] });
    },
    fillRect() { this.ops.push("fillRect"); },
    save() { this.transforms.push("save"); },
    restore() { this.transforms.splice(this.transforms.lastIndexOf("save")); },
    translate(x, y) { this.transforms.push(["translate", x, y]); },
    rotate(angle) { this.transforms.push(["rotate", angle]); },
    scale(x, y) { this.transforms.push(["scale", x, y]); },
    fillText(text, x, y) { this.texts.push({ text, x, y }); },
    strokeText() {},
    createRadialGradient() { this.gradients += 1; return { addColorStop() {} }; },
    beginPath() {}, closePath() {}, moveTo() {}, lineTo() {}, arc() {}, fill() { this.ops.push("fill"); }, clip() {},
  };
  return ctx;
}

// ===== FilterPipeline 的 augment =====

function pipelineCanvas() {
  const ctx = fakeContext();
  return {
    width: 300, height: 150, ctx, getContext: (type) => (type === "2d" ? ctx : null),
    captureStream: () => {
      const track = { kind: "video", enabled: true, stop() {} };
      return { getVideoTracks: () => [track], getTracks: () => [track] };
    },
  };
}

test("FilterPipeline：AR 畫在主畫面之上、鏡頭小視窗與標記之下，每格回報處理時間", async () => {
  let clock = 1000;
  const source = { videoWidth: 640, videoHeight: 360, paused: false };
  const canvas = pipelineCanvas();
  const pipeline = new FilterPipeline(source, canvas, { createWorker: () => null, relay: null, now: () => clock });
  const seen = [];
  pipeline.setOverlay({ videoWidth: 320, videoHeight: 180, paused: false });
  pipeline.setMarker(() => canvas.ctx.ops.push("marker"));
  pipeline.setAugment({
    draw: (context, width, height, info) => {
      context.ops.push("ar");
      seen.push({ width, height, source: info.source, sourceWidth: info.sourceWidth });
      clock += 4;
    },
    measured: (ms) => seen.push({ measured: ms }),
  });
  await pipeline.start("original");
  pipeline.stop();
  const ops = canvas.ctx.ops;
  assert.ok(ops.indexOf("image") < ops.indexOf("ar"), "主畫面先畫");
  assert.ok(ops.indexOf("ar") < ops.indexOf("overlay"), "AR 在鏡頭小視窗之下");
  assert.ok(ops.indexOf("ar") < ops.indexOf("marker"), "延遲測試的標記一定在最上面");
  assert.deepEqual(seen[0], { width: 640, height: 360, source, sourceWidth: 640 });
  assert.deepEqual(seen[1], { measured: 4 }, "處理時間從開始畫到送出");
  assert.equal(pipeline.lastDrawMs, 4);
});

test("FilterPipeline：AR 畫失敗只略過 AR，這一格照常送出；setAugment(null) 移除", async () => {
  const source = { videoWidth: 640, videoHeight: 360, paused: false };
  const canvas = pipelineCanvas();
  const pipeline = new FilterPipeline(source, canvas, { createWorker: () => null, relay: null });
  let marked = 0;
  pipeline.setMarker(() => { marked += 1; });
  pipeline.setAugment({ draw: () => { throw new Error("test-only AR failure"); } });
  const track = await pipeline.start("original");
  assert.ok(track, "第一格照常畫好");
  assert.equal(marked, 1);
  assert.equal(canvas.ctx.globalAlpha, 1);
  pipeline.setAugment(null);
  assert.equal(pipeline.augment, null);
  pipeline.setAugment({ notDraw: true });
  assert.equal(pipeline.augment, null, "沒有 draw 的物件不接受");
  pipeline.stop();
});

// ===== ar-render.js =====

function sprite(width = 320, height = 320, extra = {}) {
  return { image: { width, height }, anchor: { x: 160, y: 250 }, bounds: { x: 60, y: 40, w: 200, h: 220 }, ...extra };
}

function fakeSprites() {
  return {
    crowns: CROWN_YAWS.map((yaw) => ({ yaw, ...sprite(320, 320, { image: { width: 320, height: 320, yaw } }) })),
    rocket: sprite(320, 320, { image: { width: 320, height: 320, name: "rocket" } }),
    rose: sprite(320, 320, { image: { width: 320, height: 320, name: "rose" } }),
    hat: sprite(320, 320, { image: { width: 320, height: 320, name: "hat" } }),
  };
}

function makeFace({ cx = 640, cy = 360, w = 200, h = 220, roll = 0, noseShift = 0 } = {}) {
  const angle = (roll * Math.PI) / 180;
  const rotate = (dx, dy) => ({ x: cx + dx * Math.cos(angle) - dy * Math.sin(angle), y: cy + dx * Math.sin(angle) + dy * Math.cos(angle) });
  const pixels = [rotate(-0.2 * w, -0.1 * h), rotate(0.2 * w, -0.1 * h), rotate(noseShift * 0.4 * w, 0.05 * h),
    rotate(0, 0.25 * h), rotate(-0.45 * w, 0), rotate(0.45 * w, 0)];
  return {
    box: { x: (cx - w / 2) / W, y: (cy - h / 2) / H, w: w / W, h: h / H },
    keypoints: pixels.map(({ x, y }) => ({ x: x / W, y: y / H })), score: 0.9,
  };
}

function playing(name, elapsed, { duration = 5000, count = 1 } = {}) {
  const queue = new ArShowQueue();
  queue.push({ sender: "a", gift: { code: name, price: { crown: 600, rocket: 300, cake: 80, rose: 10 }[name] } }, 0);
  for (let index = 1; index < count; index += 1) queue.push({ sender: "a", gift: { code: name, price: 1 } }, 0);
  const show = queue.current(elapsed);
  return { ...show, duration: show?.duration ?? duration };
}

test("不透明範圍與皇冠角度：取最接近 yaw 的預先算繪圖", () => {
  const data = new Uint8ClampedArray(4 * 4 * 4);
  data[(1 * 4 + 2) * 4 + 3] = 255;
  data[(3 * 4 + 1) * 4 + 3] = 200;
  assert.deepEqual(opaqueBounds(data, 4, 4), { x: 1, y: 1, w: 2, h: 3 });
  assert.equal(opaqueBounds(new Uint8ClampedArray(16), 2, 2), null);
  const crowns = fakeSprites().crowns;
  assert.equal(nearestCrown(crowns, 0).yaw, 0);
  assert.equal(nearestCrown(crowns, (33 * Math.PI) / 180).yaw, 40);
  assert.equal(nearestCrown(crowns, (-90 * Math.PI) / 180).yaw, -60);
});

test("皇冠：戴在頭頂、跟著歪頭旋轉、依轉頭選圖；連送畫 ×N", () => {
  const ctx = fakeContext();
  const pose = facePose(makeFace({ roll: 20, noseShift: 0.25 }), W, H);
  const show = playing("crown", 2000, { count: 3 });
  assert.equal(show.envelope.phase, "hold");
  assert.equal(drawArShow(ctx, { show, pose, sprites: fakeSprites(), width: W, height: H, time: 2000 }), true);
  const crown = ctx.images[0];
  assert.equal(crown.source.yaw, 40, "臉轉向右邊約 33°：用 40° 的圖");
  const rotate = crown.transforms.find((item) => item[0] === "rotate");
  assert.ok(Math.abs(rotate[1] - (20 * Math.PI) / 180) < 1e-9, "跟著頭傾斜");
  const translate = crown.transforms.find((item) => item[0] === "translate");
  assert.ok(translate[2] < pose.center.y - pose.height * 0.5, "在頭頂上方");
  assert.equal(ctx.texts.at(-1).text, "×3");
  const entering = playing("crown", 100);
  const before = fakeContext();
  drawArShow(before, { show: entering, pose, sprites: fakeSprites(), width: W, height: H, time: 100 });
  assert.ok(before.images[0].alpha < 1, "出現時淡入");
});

test("派對帽在頭頂、玫瑰在看得到的耳朵（左邊時翻面）；演出結束不畫", () => {
  const pose = facePose(makeFace({ noseShift: 0.3 }), W, H);
  const hat = fakeContext();
  drawArShow(hat, { show: playing("cake", 1500), pose, sprites: fakeSprites(), width: W, height: H, time: 1500 });
  assert.equal(hat.images[0].source.name, "hat");
  const rose = fakeContext();
  drawArShow(rose, { show: playing("rose", 1200), pose, sprites: fakeSprites(), width: W, height: H, time: 1200 });
  assert.equal(rose.images[0].source.name, "rose");
  assert.ok(rose.images[0].transforms.some((item) => item[0] === "scale" && item[1] === -1), "畫面左邊的耳朵：翻面");
  const done = { ...playing("rose", 0), envelope: { phase: "done", progress: 1, opacity: 0 } };
  assert.equal(drawArShow(fakeContext(), { show: done, pose, sprites: fakeSprites(), width: W, height: H, time: 0 }), false);
  assert.equal(drawArShow(fakeContext(), { show: playing("rose", 10), pose: null, sprites: fakeSprites(), width: W, height: H, time: 0 }), false);
});

test("火箭：發射點在開演時的肩膀、之後不跟著頭；火焰粒子有上限", () => {
  const pose = facePose(makeFace({ cx: 400 }), W, H);
  const state = {};
  const sprites = fakeSprites();
  let time = 0;
  const random = () => 0.5;
  const first = fakeContext();
  drawArShow(first, { show: playing("rocket", 0), pose, sprites, width: W, height: H, time, state, random });
  assert.equal(state.launch.side, "right", "臉在左半邊：從右肩發射");
  const launch = { ...state.launch };
  const moved = facePose(makeFace({ cx: 900 }), W, H);
  for (time = 33; time <= 3000; time += 33) {
    drawArShow(fakeContext(), { show: playing("rocket", time), pose: moved, sprites, width: W, height: H, time, state, random });
    assert.ok(state.particles.length <= MAX_FLAME_PARTICLES);
  }
  assert.deepEqual(state.launch, launch, "發射點不跟著頭移動");
  const flying = fakeContext();
  drawArShow(flying, { show: playing("rocket", 2000), pose: moved, sprites, width: W, height: H, time: 2001, state, random });
  const rocket = flying.images.find((item) => item.source.name === "rocket");
  const translate = rocket.transforms.find((item) => item[0] === "translate");
  assert.ok(translate[2] < launch.y, "往上飛");
  assert.ok(flying.gradients > 0, "有火焰粒子");
});

// ===== ar-studio.js =====

class FakeElement {
  constructor(id) {
    this.id = id;
    this.textContent = "";
    this.hidden = false;
    this.disabled = false;
    this.value = "";
    this.attributes = {};
    this.listeners = [];
    this.parentElement = null;
  }

  setAttribute(name, value) {
    this.attributes[name] = value;
  }

  addEventListener(type, listener, capture) {
    this.listeners.push({ type, listener, capture });
  }

  click() {
    for (const { type, listener } of this.listeners) if (type === "click") listener({ target: this });
  }
}

class FakeSocket {
  constructor() {
    this.handlers = {};
    this.emitted = [];
    this.reply = { ok: true };
  }

  on(name, handler) {
    this.handlers[name] = handler;
  }

  emit(name, data, ack) {
    this.emitted.push({ name, data });
    ack?.(this.reply);
  }
}

class FakeWorker {
  constructor() {
    this.posted = [];
    this.onmessage = null;
    this.terminated = false;
  }

  postMessage(message) {
    this.posted.push(message);
  }

  terminate() {
    this.terminated = true;
  }
}

function makeStudio({ preference = null, sessionReason = null, live = "s1", usable = true, failWorker = false, failSprites = 0 } = {}) {
  const ids = new Map();
  for (const id of ["ar-toggle", "ar-status", "gift-preview", "ar-preview-options"]) ids.set(id, new FakeElement(id));
  const toolbar = new FakeElement("toolbar");
  ids.get("gift-preview").parentElement = toolbar;
  const store = new Map(preference === null ? [] : [[AR_PREFERENCE_KEY, preference]]);
  const sessionStore = new Map(sessionReason ? [[AR_SESSION_KEY, sessionReason]] : []);
  const storage = { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => store.set(key, value) };
  const session = {
    getItem: (key) => sessionStore.get(key) ?? null, setItem: (key, value) => sessionStore.set(key, value),
    removeItem: (key) => sessionStore.delete(key),
  };
  const socket = new FakeSocket();
  const workers = [];
  const syncs = [];
  const timers = [];
  const idle = [];
  const spriteLoads = { count: 0 };
  let failuresLeft = failSprites;
  let clock = 0;
  const env = { live, usable, track: { stats: { totalFrames: 0 } }, sessions: [] };
  const studio = new ArStudio({
    doc: { getElementById: (id) => ids.get(id) ?? null }, socket, storage, session,
    live: () => env.live, usable: () => env.usable, sync: () => syncs.push(clock), track: () => env.track,
    sessions: () => env.sessions, now: () => clock,
    createWorker: () => {
      if (failWorker) throw new Error("no module worker");
      const worker = new FakeWorker();
      workers.push(worker);
      return worker;
    },
    loadSprites: async () => {
      spriteLoads.count += 1;
      if (failuresLeft > 0) {
        failuresLeft -= 1;
        throw new Error("test-only sprite failure");
      }
      return fakeSprites();
    },
    scheduleIdle: (callback) => idle.push(callback),
    setInterval: (callback, ms) => timers.push({ callback, ms }) - 1,
    clearInterval: (id) => { if (timers[id]) timers[id].cleared = true; },
    setTimeout: (callback, ms) => { timers.push({ callback, ms, once: true }); return timers.length - 1; },
  });
  return {
    studio, ids, store, sessionStore, socket, workers, syncs, timers, env, idle, spriteLoads,
    setClock: (value) => { clock = value; }, advance: (ms) => { clock += ms; },
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

async function readyStudio(options) {
  const setup = makeStudio({ preference: "on", ...options });
  setup.workers[0].onmessage({ data: { type: "ready" } });
  await flush();
  await flush();
  return setup;
}

test("預設關：按鈕寫「AR 禮物：關」、不載入、不經過 canvas", () => {
  const { studio, ids, workers } = makeStudio();
  assert.equal(ids.get("ar-toggle").textContent, AR_LABELS.off);
  assert.equal(ids.get("ar-toggle").attributes["aria-pressed"], "false");
  assert.equal(workers.length, 0, "不預先載入");
  assert.equal(studio.layer(), null);
  assert.equal(ids.get("ar-preview-options").disabled, true, "AR 預覽要先開啟");
});

test("偏好是開：頁面載入就預先載入；好了才經 canvas，並告訴伺服器（arfx:state）", async () => {
  const { studio, ids, workers, socket, syncs } = makeStudio({ preference: "on" });
  assert.equal(ids.get("ar-toggle").textContent, AR_LABELS.loading);
  assert.deepEqual(workers[0].posted[0], { type: "init", minDetectionConfidence: 0.5 });
  assert.equal(studio.layer(), null, "載入完成前不畫");
  workers[0].onmessage({ data: { type: "ready" } });
  await flush();
  await flush();
  assert.equal(studio.state, "ready");
  assert.equal(ids.get("ar-toggle").textContent, AR_LABELS.on);
  assert.equal(studio.layer(), studio.augment);
  assert.equal(syncs.length, 1, "經同一套切換流程換到 canvas");
  assert.deepEqual(socket.emitted, [{ name: "arfx:state", data: { stream_id: "s1", enabled: true } }]);
  assert.equal(ids.get("ar-preview-options").disabled, false);
});

test("主播開關：開啟存偏好；手動關閉存「關」、停止偵測並換回原本的畫面", async () => {
  const setup = makeStudio();
  setup.ids.get("ar-toggle").click();
  assert.equal(setup.store.get(AR_PREFERENCE_KEY), "on");
  setup.workers[0].onmessage({ data: { type: "ready" } });
  await flush();
  await flush();
  assert.equal(setup.studio.effective, true);
  setup.ids.get("ar-toggle").click();
  assert.equal(setup.store.get(AR_PREFERENCE_KEY), "off");
  assert.equal(setup.workers[0].terminated, true);
  assert.equal(setup.studio.layer(), null);
  assert.equal(setup.syncs.length, 2);
  assert.deepEqual(setup.socket.emitted.at(-1).data, { stream_id: "s1", enabled: false });
});

test("載入失敗：自動關閉並顯示原因；偏好不變，這個分頁記住，重新整理先不開", async () => {
  const failing = makeStudio({ preference: "on" });
  failing.workers[0].onmessage({ data: { type: "error", code: "LOAD_FAILED" } });
  await flush();
  await flush();
  assert.equal(failing.studio.enabled, false);
  assert.equal(failing.studio.reason, "load");
  assert.match(failing.ids.get("ar-status").textContent, /自動關閉：AR 元件載入失敗/);
  assert.equal(failing.ids.get("ar-status").hidden, false);
  assert.equal(failing.store.get(AR_PREFERENCE_KEY), "on", "偏好不變");
  assert.equal(failing.sessionStore.get(AR_SESSION_KEY), "load");
  const reloaded = makeStudio({ preference: "on", sessionReason: "load" });
  assert.equal(reloaded.studio.enabled, false);
  assert.equal(reloaded.workers.length, 0);
  reloaded.ids.get("ar-toggle").click();
  assert.equal(reloaded.sessionStore.has(AR_SESSION_KEY), false, "主播再按一次就重新開啟");
  assert.equal(reloaded.workers.length, 1);
  const unsupported = makeStudio({ preference: "on", failWorker: true });
  await flush();
  await flush();
  assert.equal(unsupported.studio.reason, "load");
});

test("只在畫面來源是鏡頭、而且直播中才畫；分享螢幕時暫停並告訴觀眾", async () => {
  const setup = await readyStudio();
  assert.equal(setup.studio.effective, true);
  setup.env.usable = false;
  setup.studio.refresh();
  assert.equal(setup.studio.layer(), null);
  assert.deepEqual(setup.socket.emitted.at(-1).data, { stream_id: "s1", enabled: false });
  assert.match(setup.ids.get("ar-status").textContent, /分享螢幕時暫停/);
  setup.env.usable = true;
  setup.studio.refresh();
  assert.deepEqual(setup.socket.emitted.at(-1).data, { stream_id: "s1", enabled: true });
  const before = setup.socket.emitted.length;
  setup.studio.refresh();
  assert.equal(setup.socket.emitted.length, before, "沒變不重送");
  setup.env.live = null;
  setup.studio.refresh();
  assert.equal(setup.studio.effective, false, "沒在直播：不經 canvas");
  setup.env.live = "s2";
  setup.studio.refresh();
  assert.deepEqual(setup.socket.emitted.at(-1).data, { stream_id: "s2", enabled: true }, "新的一場重新告知");
});

test("arfx:state 被拒絕（限流）時，稍後送最新的狀態", async () => {
  const setup = makeStudio({ preference: "on" });
  setup.socket.reply = { ok: false, code: "RATE_LIMITED" };
  setup.workers[0].onmessage({ data: { type: "ready" } });
  await flush();
  await flush();
  const retry = setup.timers.find((timer) => timer.once);
  assert.equal(retry.ms, 6000);
  setup.socket.reply = { ok: true };
  retry.callback();
  assert.deepEqual(setup.socket.emitted.at(-1).data, { stream_id: "s1", enabled: true });
  assert.equal(setup.socket.emitted.length, 2);
});

test("觀眾送禮：只收這一場、AR 真的在畫時才排進 AR 演出", async () => {
  const setup = await readyStudio();
  const gift = { stream_id: "s1", sender: "小明", gift: { code: "rose", price: 10 } };
  assert.equal(setup.socket.handlers["gift:show"]({ ...gift, stream_id: "other" }), "skipped");
  assert.equal(setup.socket.handlers["gift:show"](gift), "shown");
  assert.equal(setup.socket.handlers["gift:show"](gift), "combo");
  setup.env.usable = false;
  setup.studio.refresh();
  assert.equal(setup.socket.handlers["gift:show"]({ ...gift, sender: "小華" }), "skipped");
});

test("AR 預覽：先於 gift-fx 處理、只在本機播放；沒開 AR 時提示", async () => {
  const off = makeStudio();
  const select = off.ids.get("gift-preview");
  const capture = off.ids.get("toolbar") ?? select.parentElement;
  const handler = capture.listeners.find((item) => item.type === "change");
  assert.equal(handler.capture, true, "capture：比 gift-fx 在選單上的處理先執行");
  let stopped = 0;
  select.value = `${PREVIEW_PREFIX}crown`;
  handler.listener({ target: select, stopImmediatePropagation: () => { stopped += 1; }, stopPropagation() {} });
  assert.equal(stopped, 1, "gift-fx 看不到 ar- 開頭的值");
  assert.equal(select.value, "");
  assert.match(off.ids.get("ar-status").textContent, /先開啟 AR 禮物/);
  select.value = "crown";
  handler.listener({ target: select, stopImmediatePropagation: () => { stopped += 1; } });
  assert.equal(select.value, "crown", "一般的 3D 預覽照常交給 gift-fx");

  const on = await readyStudio();
  const onSelect = on.ids.get("gift-preview");
  const onHandler = onSelect.parentElement.listeners.find((item) => item.type === "change");
  onSelect.value = `${PREVIEW_PREFIX}rocket`;
  onHandler.listener({ target: onSelect, stopImmediatePropagation() {}, stopPropagation() {} });
  assert.equal(on.studio.queue.playing.show.name, "rocket");
  assert.equal(on.studio.queue.playing.event.sender, "預覽");
  assert.equal(on.socket.emitted.filter((item) => item.name !== "arfx:state").length, 0, "不送任何事件");
});

test("每一格：送偵測縮圖、有臉而且有演出才畫；畫面不等偵測", async () => {
  const setup = await readyStudio();
  const { studio, workers } = setup;
  const video = { videoWidth: 1280, videoHeight: 720 };
  const ctx = fakeContext();
  studio.draw(ctx, W, H, { source: video });
  assert.equal(studio.client.stats.sent + (studio.client.inFlight ? 1 : 0) >= 1, true, "這一格送出偵測");
  assert.equal(ctx.images.length, 0, "沒有臉、沒有演出：不畫");
  studio.queue.preview("crown", 0);
  studio.tracker.observe([makeFace()], 1400);
  setup.setClock(1500);
  studio.draw(ctx, W, H, { source: video });
  assert.equal(ctx.images.length, 1, "有臉有演出：畫皇冠");
  setup.setClock(1500 + 1001);
  const later = fakeContext();
  studio.draw(later, W, H, { source: video });
  assert.equal(later.images.length, 0, "偵測太久沒回來：不畫");
  assert.ok(studio.stats().arDraw.frames >= 3);
  assert.equal(workers[0].terminated, false);
});

test("自動關閉：每格處理時間連續超過預算，或畫出的格數明顯少於鏡頭送來的", async () => {
  const slow = await readyStudio();
  slow.setClock(AR_SETTLE_MS + 1);
  let time = AR_SETTLE_MS + 1;
  for (let second = 0; second < 4 && slow.studio.enabled; second += 1) {
    for (let frame = 0; frame < 25; frame += 1) {
      time += 40;
      slow.setClock(time);
      slow.studio.measured(45);
    }
  }
  assert.equal(slow.studio.enabled, false);
  assert.equal(slow.studio.reason, "frame-time");
  assert.match(slow.ids.get("ar-status").textContent, /每幀處理時間連續超過預算/);
  assert.equal(slow.sessionStore.get(AR_SESSION_KEY), "frame-time");

  const lagging = await readyStudio();
  let clock = 0;
  const tick = async (sourceFrames, drawn) => {
    clock += 1000;
    lagging.setClock(clock);
    lagging.env.track.stats.totalFrames += sourceFrames;
    for (let index = 0; index < drawn; index += 1) lagging.studio.drawn += 1;
    return lagging.studio.sampleRate();
  };
  assert.equal(await tick(30, 30), null, "開啟後先等 2 秒");
  assert.equal(await tick(30, 30), null);
  assert.equal(await tick(30, 14), null);
  assert.equal(await tick(30, 14), "fps");
  assert.equal(lagging.studio.reason, "fps");

  const canvas = await readyStudio();
  canvas.studio.canvasFailed(new Error("no canvas"));
  assert.equal(canvas.studio.reason, "canvas");
});

test("AR 關著也在閒置時先準備禮物圖片（開播前）；之後開 AR 不再重做，失敗時開 AR 會重試", async () => {
  const setup = makeStudio();
  assert.equal(setup.idle.length, 1, "頁面載入後閒置時排一次");
  assert.equal(setup.spriteLoads.count, 0);
  setup.idle[0]();
  await flush();
  assert.equal(setup.spriteLoads.count, 1);
  assert.ok(setup.studio.sprites, "圖片準備好了");
  assert.equal(setup.workers.length, 0, "不載入 MediaPipe（不下載 wasm）");
  setup.ids.get("ar-toggle").click();
  setup.workers[0].onmessage({ data: { type: "ready" } });
  await flush();
  await flush();
  assert.equal(setup.studio.state, "ready");
  assert.equal(setup.spriteLoads.count, 1, "開 AR 時沿用");

  const flaky = makeStudio({ failSprites: 1 });
  flaky.idle[0]();
  await flush();
  assert.equal(flaky.studio.sprites, null);
  flaky.ids.get("ar-toggle").click();
  flaky.workers[0].onmessage({ data: { type: "ready" } });
  await flush();
  await flush();
  assert.equal(flaky.spriteLoads.count, 2, "閒置時失敗：開 AR 時重試");
  assert.equal(flaky.studio.state, "ready");

  const on = makeStudio({ preference: "on" });
  assert.equal(on.idle.length, 0, "偏好是開：直接載入全部，不另外排閒置");
  assert.equal(on.spriteLoads.count, 0);
  await flush();
  assert.equal(on.spriteLoads.count, 1);
});

test("繪製暖機：四級各畫幾格，每級讀一個像素並讓瀏覽器喘口氣", async () => {
  const contexts = [];
  const doc = {
    createElement: () => {
      const ctx = fakeContext();
      ctx.reads = 0;
      ctx.getImageData = () => { ctx.reads += 1; return { data: new Uint8ClampedArray(4) }; };
      contexts.push(ctx);
      return { width: 0, height: 0, getContext: () => ctx };
    },
  };
  let pauses = 0;
  const elapsed = await warmUpDrawing(doc, fakeSprites(), { pause: async () => { pauses += 1; }, now: () => 0 });
  assert.equal(elapsed, 0);
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].reads, 4, "每一級讀一次，讓 GPU 真的執行");
  assert.equal(pauses, 4);
  const names = new Set(contexts[0].images.map((item) => item.source.name ?? (item.source.yaw !== undefined ? "crown" : null)));
  for (const name of ["crown", "hat", "rose", "rocket"]) assert.ok(names.has(name), `暖機畫過 ${name}`);
  assert.ok(contexts[0].gradients > 0, "火箭的放射狀漸層也暖機");
});

test("鏡頭格數：用 MediaStreamTrack.stats.totalFrames；沒有時為 null", () => {
  assert.equal(sourceFrames({ stats: { totalFrames: 42 } }), 42);
  assert.equal(sourceFrames({}), null);
  assert.equal(sourceFrames(null), null);
  assert.equal(sourceFrames({ get stats() { throw new Error("x"); } }), null);
});
