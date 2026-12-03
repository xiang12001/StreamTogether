/** 延遲量測模式（#124）的前端：主播端效果的保存與還原、觀看頁的精簡顯示與還原（不改寫偏好），
 * 以及各模組新增的暫時開關。假的 DOM、socket 與計時器，不開瀏覽器。 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_IDLE_DELAY_MS, MEASURE_CAPTURE, MEASURE_IDLE_DELAY_MS, MeasureModeHost, MeasureModeViewer, captureText, pendingNotes,
  setChecked, setRange,
} from "../static/js/measure-mode.js";
import { LATENCY_MODE_KEY, LatencyModeHost, LatencyModeViewer, captureVideoConstraints, constraintsFor } from "../static/js/latency-mode.js";
import { GiftFx } from "../static/js/gift-fx.js";
import { CrowdController } from "../static/js/crowd-lightsticks.js";
import { AmbientLight } from "../static/js/ambient-light.js";
import { IdleControls } from "../static/js/watch-ui.js";
import { ArStudio, AR_SESSION_KEY, MEASURE_REASON } from "../static/js/ar-studio.js";
import { AR_PREFERENCE_KEY } from "../static/js/ar-gifts.js";

class El extends EventTarget {
  constructor(props = {}) {
    super();
    this.hidden = false;
    this.disabled = false;
    this.textContent = "";
    this.checked = false;
    this.value = "";
    this.dataset = {};
    this.attrs = {};
    this.children = [];
    Object.assign(this, props);
  }

  setAttribute(name, value) {
    this.attrs[name] = String(value);
  }

  getAttribute(name) {
    return this.attrs[name] ?? null;
  }

  click() {
    if (!this.disabled) this.dispatchEvent(new Event("click"));
  }

  replaceChildren(...items) {
    this.children = items;
  }
}

/** 記錄寫入的 storage：用來確認「不改寫偏好」。 */
function recordingStorage(initial = {}) {
  const store = new Map(Object.entries(initial));
  const writes = [];
  return {
    store, writes,
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => { writes.push([key, value]); store.set(key, String(value)); },
    removeItem: (key) => { writes.push([key, null]); store.delete(key); },
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));
const GLOBALS = ["StreamTogetherArGifts", "StreamTogetherPerformance", "StreamTogetherLatencyMode", "StreamTogetherAmbientLight",
  "StreamTogetherCrowd", "StreamTogetherGiftFx", "StreamTogetherIdleControls"];

function withGlobals(t, values) {
  const saved = Object.fromEntries(GLOBALS.map((name) => [name, globalThis[name]]));
  Object.assign(globalThis, values);
  t.after(() => {
    for (const name of GLOBALS) {
      if (saved[name] === undefined) delete globalThis[name];
      else globalThis[name] = saved[name];
    }
  });
}

// ===== 主播端 =====
function hostSetup(t, { live = "s1", filter = "grayscale", music = true, micVolume = "80", visualizer = true, screenPip = true,
  performance = { performance: false, echoCancellation: true }, ar = true, rejectState = false, rejectReconnect = false } = {}) {
  const calls = [];
  const env = { live, filter, music };
  const el = {
    toggle: new El(), status: new El(), capture: new El({ hidden: true }), notes: new El({ hidden: true }), reconnect: new El(),
    reconnectStatus: new El(), badge: new El({ hidden: true }),
  };
  const visualizerEl = new El({ checked: visualizer });
  visualizerEl.addEventListener("change", () => calls.push(["visualizer", visualizerEl.checked]));
  const pip = new El({ checked: screenPip });
  pip.addEventListener("change", () => calls.push(["screenPip", pip.checked]));
  const mic = new El({ value: micVolume });
  mic.addEventListener("input", () => calls.push(["micVolume", mic.value]));
  const doc = { getElementById: (id) => (id === "music-visualizer" ? visualizerEl : null), createElement: () => new El() };
  const perf = { ...performance, change: async (next) => { calls.push(["performance", { ...next }]); Object.assign(perf, next); } };
  const arGlobal = {
    enabled: ar,
    suspend() { calls.push(["ar", "suspend"]); const was = this.enabled; this.enabled = false; return was; },
    resume() { calls.push(["ar", "resume"]); this.enabled = true; },
  };
  const latency = { setMeasure: async (target) => { calls.push(["capture", target]); } };
  withGlobals(t, { StreamTogetherArGifts: arGlobal, StreamTogetherPerformance: perf, StreamTogetherLatencyMode: latency });
  const sent = [];
  const send = async (socket, event, payload) => {
    sent.push([event, payload]);
    if (event === "measure:state" && rejectState) throw Object.assign(new Error("延遲量測模式切換太頻繁，請稍候再試。"), { code: "RATE_LIMITED" });
    if (event === "measure:reconnect" && rejectReconnect) throw Object.assign(new Error("重新連線太頻繁，請稍候再試。"), { code: "RATE_LIMITED" });
    return event === "measure:reconnect" ? { ok: true, viewers: 2 } : { ok: true };
  };
  const host = new MeasureModeHost(el, { send, doc, setTimer: () => 1, clearTimer: () => {} });
  host.attach({
    socket: {}, live: () => env.live, busy: () => false, preview: null,
    camera: () => ({ getSettings: () => ({ width: 1280, height: 720, frameRate: 30 }) }),
    filter: {
      original: "original", current: () => env.filter,
      select: async (code) => { calls.push(["filter", code]); env.filter = code; },
      set: (code) => { calls.push(["filter-set", code]); env.filter = code; },
    },
    screenPip: pip, micVolume: mic,
    music: { playing: () => env.music, toggle: () => { env.music = !env.music; calls.push(["music", env.music]); } },
    cohost: () => false, sharing: () => false,
  });
  return { host, el, calls, sent, env, visualizerEl, pip, mic, perf, arGlobal };
}

test("開啟：通知伺服器，暫停需要畫面合成的效果、聲音不經混音器、改用最快的擷取，畫面顯示標示", async (t) => {
  const setup = hostSetup(t);
  assert.equal(setup.el.toggle.disabled, false);
  assert.equal(setup.el.toggle.textContent, "延遲量測模式：關");
  await setup.host.enable();
  assert.deepEqual(setup.sent, [["measure:state", { stream_id: "s1", enabled: true }]]);
  assert.deepEqual(setup.calls, [
    ["filter", "original"], ["ar", "suspend"], ["visualizer", false], ["screenPip", false], ["music", false], ["micVolume", "100"],
    ["performance", { performance: true, echoCancellation: true }], ["capture", MEASURE_CAPTURE],
  ]);
  assert.equal(setup.host.on, true);
  assert.equal(setup.el.badge.hidden, false, "預覽上顯示「延遲量測模式」");
  assert.equal(setup.el.toggle.textContent, "延遲量測模式：開");
  assert.equal(setup.el.toggle.getAttribute("aria-pressed"), "true");
  assert.match(setup.el.status.textContent, /已開啟/);
  assert.equal(setup.el.capture.hidden, false);
  assert.match(setup.el.capture.textContent, /1280×720，鏡頭設定 30 fps/);
});

test("關閉：通知伺服器後依相反順序還原，回到開啟前的濾鏡、AR、頻譜、小視窗、音樂、音量、演出模式與擷取", async (t) => {
  const setup = hostSetup(t);
  await setup.host.enable();
  setup.calls.length = 0;
  setup.sent.length = 0;
  await setup.host.disable();
  assert.deepEqual(setup.sent, [["measure:state", { stream_id: "s1", enabled: false }]]);
  assert.deepEqual(setup.calls, [
    ["capture", null], ["performance", { performance: false, echoCancellation: true }], ["micVolume", "80"], ["music", true],
    ["screenPip", true], ["visualizer", true], ["ar", "resume"], ["filter", "grayscale"],
  ]);
  assert.equal(setup.host.on, false);
  assert.equal(setup.el.badge.hidden, true);
  assert.equal(setup.el.toggle.textContent, "延遲量測模式：關");
  assert.match(setup.el.status.textContent, /已還原/);
});

test("原本就沒開的效果不會在關閉時被打開；演出模式原本就開著時不切換麥克風", async (t) => {
  const setup = hostSetup(t, { filter: "original", music: false, visualizer: false, screenPip: false, ar: false, micVolume: "100",
    performance: { performance: true, echoCancellation: true } });
  await setup.host.enable();
  assert.deepEqual(setup.calls, [["ar", "suspend"], ["capture", MEASURE_CAPTURE]]);
  setup.calls.length = 0;
  await setup.host.disable();
  assert.deepEqual(setup.calls, [["capture", null]]);
});

test("伺服器拒絕時不動任何效果，並顯示原因", async (t) => {
  const setup = hostSetup(t, { rejectState: true });
  await setup.host.enable();
  assert.deepEqual(setup.calls, []);
  assert.equal(setup.host.on, false);
  assert.equal(setup.el.badge.hidden, true);
  assert.match(setup.el.status.textContent, /太頻繁/);
});

test("沒開播時按鈕停用；開著時停播，自動還原（不必通知伺服器），濾鏡只記回選擇", async (t) => {
  const idle = hostSetup(t, { live: null });
  assert.equal(idle.el.toggle.disabled, true);
  assert.equal(idle.el.reconnect.disabled, true);
  await idle.host.enable();
  assert.deepEqual(idle.sent, []);

  const setup = hostSetup(t);
  await setup.host.enable();
  setup.calls.length = 0;
  setup.sent.length = 0;
  setup.env.live = null;
  setup.host.sync();
  await flush();
  await flush();
  assert.deepEqual(setup.sent, [], "停播時伺服器已清除狀態");
  assert.equal(setup.host.on, false);
  assert.ok(setup.calls.some(([name, value]) => name === "filter-set" && value === "grayscale"), "停播後只記回濾鏡");
  assert.ok(!setup.calls.some(([name]) => name === "music"), "停播後不自動播放音樂");
  assert.equal(setup.el.badge.hidden, true);
});

test("「讓觀眾重新連線以套用」：送 measure:reconnect，顯示人數與中斷約 1～2 秒；失敗時顯示原因", async (t) => {
  const setup = hostSetup(t);
  await setup.host.reconnectViewers();
  assert.deepEqual(setup.sent.at(-1), ["measure:reconnect", { stream_id: "s1" }]);
  assert.match(setup.el.reconnectStatus.textContent, /已請 2 位觀眾重新連線；觀眾畫面會中斷約 1～2 秒/);
  assert.equal(setup.el.reconnect.disabled, false);
  const failing = hostSetup(t, { rejectReconnect: true });
  await failing.host.reconnectViewers();
  assert.match(failing.el.reconnectStatus.textContent, /太頻繁/);
});

test("量測模式的擷取是實驗 1 的 720p／30 fps；不採用 playout-delay（網頁無法設定）", () => {
  assert.deepEqual({ ...MEASURE_CAPTURE }, { width: 1280, height: 720, fps: 30 });
  assert.ok(Object.isFrozen(MEASURE_CAPTURE));
  assert.deepEqual(constraintsFor(MEASURE_CAPTURE), {
    width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30, max: 30 }, resizeMode: "none",
  });
});

test("擷取說明：實際幀率、鏡頭不支援時的退路、光線不足的提醒", () => {
  assert.equal(captureText({ width: 1280, height: 720, frameRate: 30 }, 29.6), "擷取：1280×720，鏡頭設定 30 fps，實際約 30 fps。");
  assert.match(captureText({ width: 640, height: 480, frameRate: 15 }, 15), /鏡頭不支援 30 fps，已用最接近的 15 fps/);
  assert.match(captureText({ width: 1280, height: 720, frameRate: 30 }, 21), /光線不足/);
  assert.match(captureText({ width: 1280, height: 720, frameRate: 60 }, 60, { width: 1280, height: 720, fps: 60 }), /實際約 60 fps。$/);
  assert.equal(captureText({}, null), "");
  assert.deepEqual(pendingNotes({}), []);
  assert.equal(pendingNotes({ cohost: true, sharing: true, echoOff: true }).length, 3);
});

test("setChecked／setRange：只在值改變時觸發事件", () => {
  const box = new El({ checked: true });
  const range = new El({ value: "100" });
  const events = [];
  box.addEventListener("change", () => events.push("change"));
  range.addEventListener("input", () => events.push("input"));
  assert.equal(setChecked(box, true), false);
  assert.equal(setRange(range, "100"), false);
  assert.equal(setChecked(box, false), true);
  assert.equal(setRange(range, 80), true);
  assert.deepEqual(events, ["change", "input"]);
  assert.equal(range.value, "80");
  assert.equal(setChecked(null, true), false);
});

// ===== 觀看頁 =====
function viewerSetup(t) {
  const calls = [];
  const fake = (name) => (value) => calls.push([name, value]);
  withGlobals(t, {
    StreamTogetherAmbientLight: { setSuspended: fake("ambient") },
    StreamTogetherCrowd: { controller: { setMeasure: fake("crowd") } },
    StreamTogetherGiftFx: { setMeasure: fake("giftFx") },
    StreamTogetherIdleControls: { setDelay: fake("idle") },
    StreamTogetherLatencyMode: { setMeasure: fake("buffer") },
  });
  const badge = new El({ hidden: true });
  const retry = new El();
  let retries = 0;
  retry.addEventListener("click", () => { retries += 1; });
  const viewer = new MeasureModeViewer({ badge, retry });
  return { viewer, calls, badge, retry, retries: () => retries };
}

test("觀看頁：主播開啟時切到精簡顯示，關閉或停播時還原", (t) => {
  const setup = viewerSetup(t);
  setup.viewer.state({ live: true, stream_id: "s1", measure_mode: false });
  assert.deepEqual(setup.calls, [], "一開始是關的，不必動");
  setup.viewer.state({ live: true, stream_id: "s1", measure_mode: true });
  assert.deepEqual(setup.calls, [["ambient", true], ["crowd", true], ["giftFx", true], ["idle", MEASURE_IDLE_DELAY_MS], ["buffer", true]]);
  assert.equal(setup.badge.hidden, false);
  setup.calls.length = 0;
  setup.viewer.state({ live: true, stream_id: "s1", measure_mode: true });
  assert.deepEqual(setup.calls, [], "狀態沒變不重複套用");
  setup.viewer.state({ live: false, stream_id: null, measure_mode: false });
  assert.deepEqual(setup.calls, [["ambient", false], ["crowd", false], ["giftFx", false], ["idle", DEFAULT_IDLE_DELAY_MS], ["buffer", false]]);
  assert.equal(setup.badge.hidden, true);
});

test("觀看頁：只接受目前這一場的 measure:reconnect，按的是「重新連線」", (t) => {
  const setup = viewerSetup(t);
  const socket = { handlers: {}, on(name, handler) { this.handlers[name] = handler; } };
  setup.viewer.attach({ socket });
  setup.viewer.state({ live: true, stream_id: "s1", measure_mode: true });
  socket.handlers["measure:reconnect"]({ stream_id: "other" });
  assert.equal(setup.retries(), 0);
  socket.handlers["measure:reconnect"]({ stream_id: "s1" });
  assert.equal(setup.retries(), 1);
  setup.retry.disabled = true;
  assert.equal(setup.viewer.reconnect({ stream_id: "s1" }), false, "沒有可重連的直播時不動作");
  setup.viewer.state({ live: false, stream_id: null });
  setup.retry.disabled = false;
  assert.equal(setup.viewer.reconnect({ stream_id: "s1" }), false, "停播後不動作");
});

// ===== 各模組的暫時開關（不改寫偏好） =====
test("直播延遲：量測模式暫時改用最快的擷取（applyConstraints），不改記住的選擇；關閉後回到原本的格式", async () => {
  const storage = recordingStorage({ [LATENCY_MODE_KEY]: JSON.stringify({ mode: "low", resolution: "auto", fps: "auto" }) });
  const applied = [];
  const camera = { applyConstraints: async (constraints) => applied.push(constraints), getSettings: () => ({ width: 1280, height: 720, frameRate: 60 }) };
  const mode = new LatencyModeHost({ radios: [] }, { storage, send: async () => ({ ok: true }), setTimer: () => 1, clearTimer: () => {} });
  let rebalanced = 0;
  mode.attach({ live: () => "s1", camera: () => camera, sessions: () => [], rebalance: async () => { rebalanced += 1; }, captureChanged: () => {}, busy: () => false });
  assert.deepEqual(mode.captureVideo(), captureVideoConstraints({ mode: "low" }));
  const settings = await mode.setMeasure(MEASURE_CAPTURE);
  assert.deepEqual(applied.at(-1), constraintsFor(MEASURE_CAPTURE));
  assert.deepEqual(mode.captureVideo(), constraintsFor(MEASURE_CAPTURE), "量測中開播或重新取得鏡頭也用最快的擷取");
  assert.equal(settings.frameRate, 60);
  await mode.setMeasure(null);
  assert.deepEqual(applied.at(-1), captureVideoConstraints({ mode: "low" }));
  assert.equal(rebalanced, 2);
  assert.deepEqual(storage.writes, [], "沒有改寫記住的選擇");
});

test("直播延遲（觀看頁）：量測模式時播放緩衝一律 0，關閉後回到主播選的模式", () => {
  const viewer = new LatencyModeViewer();
  const receiver = { track: { readyState: "live" }, jitterBufferTarget: null };
  viewer.state({ live: true, latency_mode: "normal" });
  viewer.receiver(receiver);
  assert.equal(receiver.jitterBufferTarget, 150);
  viewer.setMeasure(true);
  assert.equal(receiver.jitterBufferTarget, 0);
  viewer.setMeasure(false);
  assert.equal(receiver.jitterBufferTarget, 150);
});

function giftSetup() {
  const storage = recordingStorage();
  const shown = [];
  const idle = [];
  const alerts = { setEnabled: () => {}, show: (data) => shown.push(data) };
  const win = { addEventListener: () => {}, requestIdleCallback: (callback) => idle.push(callback) };
  const doc = { readyState: "loading", addEventListener: () => {}, getElementById: () => null };
  const fx = new GiftFx({ page: "watch", alerts, doc, win, storage, session: recordingStorage(), webgl: () => true, reducedMotion: () => false });
  return { fx, storage, shown, idle };
}

test("禮物特效：量測模式時 3D 改用簡易特效、不排 3D 暖機，不改寫觀眾的偏好；關閉後照常暖機", () => {
  const { fx, storage, shown, idle } = giftSetup();
  assert.equal(fx.mode, "3d");
  fx.setMeasure(true);
  const gift = { stream_id: "s1", sender: "觀眾", gift: { code: "rocket", name: "火箭", emoji: "🚀", price: 500 } };
  assert.equal(fx.show(gift), "flat");
  assert.equal(shown.length, 1);
  fx.scheduleWarmUp();
  assert.equal(fx.warm.state, "idle", "量測中不排暖機");
  assert.equal(idle.length, 0);
  fx.setMeasure(false);
  assert.equal(fx.warm.state, "scheduled", "關閉後排暖機");
  assert.equal(fx.mode, "3d");
  assert.deepEqual(storage.writes, []);
});

test("禮物特效：暖機排好之後才開量測模式，執行時先不暖機，關閉後再排", () => {
  const { fx, idle } = giftSetup();
  fx.scheduleWarmUp();
  assert.equal(fx.warm.state, "scheduled");
  fx.setMeasure(true);
  idle.shift()();
  assert.equal(fx.warm.state, "idle");
  fx.setMeasure(false);
  assert.equal(fx.warm.state, "scheduled");
});

test("應援棒：量測模式時隱藏，不改觀眾自己的開關與偏好", () => {
  const storage = recordingStorage();
  const view = { visible: null, setColor() {}, setStats() {}, setSlot() {}, setVisible(on) { this.visible = on; } };
  const crowd = new CrowdController(view, { page: "watch", storage, setTimer: () => 1, clearTimer: () => {} });
  crowd.onState({ live: true, stream_id: "s1", crowd: { enabled: true, color: "purple" } });
  assert.equal(view.visible, true);
  const personal = crowd.personal;
  crowd.setMeasure(true);
  assert.equal(view.visible, false);
  assert.equal(crowd.personal, personal);
  crowd.setMeasure(false);
  assert.equal(view.visible, true);
  assert.deepEqual(storage.writes, []);
});

test("環境光：量測模式時暫停並隱藏，齒輪選單的勾選與偏好不變", () => {
  const storage = recordingStorage();
  const video = new El({ paused: false, ended: false, readyState: 4 });
  const canvas = { hidden: false, width: 0, height: 0, getContext: () => ({ drawImage: () => {} }) };
  const toggle = new El({ checked: false });
  const ambient = new AmbientLight({ video, canvas, toggle }, { doc: { addEventListener: () => {}, visibilityState: "visible" }, storage, reducedMotion: () => false });
  assert.equal(ambient.running(), true);
  assert.equal(canvas.hidden, false);
  ambient.setSuspended(true);
  assert.equal(ambient.running(), false);
  assert.equal(canvas.hidden, true);
  assert.equal(ambient.enabled, true);
  assert.equal(toggle.checked, true);
  ambient.setSuspended(false);
  assert.equal(ambient.running(), true);
  assert.equal(canvas.hidden, false);
  assert.deepEqual(storage.writes, []);
  ambient.stop();
});

test("控制列：量測模式改成較短的淡出時間，從下一次計時開始", () => {
  const root = new El();
  root.classList = { toggled: [], toggle(name, on) { this.toggled.push([name, on]); }, contains: () => false };
  const idle = new IdleControls(root);
  assert.equal(idle.delay, DEFAULT_IDLE_DELAY_MS);
  idle.setDelay(MEASURE_IDLE_DELAY_MS);
  assert.equal(idle.delay, MEASURE_IDLE_DELAY_MS);
  idle.setDelay(-1);
  idle.setDelay(Number.NaN);
  assert.equal(idle.delay, MEASURE_IDLE_DELAY_MS, "不合理的值不採用");
  clearTimeout(idle.timer);
});

function arSetup() {
  const ids = new Map(["ar-toggle", "ar-status", "gift-preview", "ar-preview-options"].map((id) => [id, new El()]));
  ids.get("gift-preview").parentElement = new El();
  const storage = recordingStorage({ [AR_PREFERENCE_KEY]: "on" });
  const session = recordingStorage();
  const workers = [];
  const studio = new ArStudio({
    doc: { getElementById: (id) => ids.get(id) ?? null }, socket: { on() {} }, storage, session,
    live: () => "s1", usable: () => true, sync: () => {}, track: () => null, sessions: () => [], now: () => 0,
    createWorker: () => {
      const worker = { posted: [], postMessage(message) { this.posted.push(message); }, terminate() { this.terminated = true; }, onmessage: null };
      workers.push(worker);
      return worker;
    },
    loadSprites: () => new Promise(() => {}), scheduleIdle: () => {},
    setInterval: () => 1, clearInterval: () => {}, setTimeout: () => 1,
  });
  storage.writes.length = 0;
  return { studio, storage, session, ids, workers };
}

test("AR 禮物：量測模式暫停時不改偏好、不記分頁紀錄，結束後開回來", () => {
  const { studio, storage, session, ids } = arSetup();
  assert.equal(studio.enabled, true);
  assert.equal(studio.suspend(), true);
  assert.equal(studio.enabled, false);
  assert.equal(studio.reason, MEASURE_REASON);
  assert.match(ids.get("ar-status").textContent, /延遲量測模式中，AR 禮物暫停/);
  assert.equal(storage.store.get(AR_PREFERENCE_KEY), "on");
  assert.equal(session.store.get(AR_SESSION_KEY), undefined);
  assert.deepEqual(storage.writes, []);
  assert.deepEqual(session.writes, []);
  assert.equal(studio.suspend(), false, "已經關著時回傳 false");
  studio.resume();
  assert.equal(studio.enabled, true);
  assert.equal(studio.reason, null);
  assert.equal(storage.store.get(AR_PREFERENCE_KEY), "on");
});
