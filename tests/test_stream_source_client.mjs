/** 畫面來源（不露臉直播，#84）：鏡頭／螢幕／螢幕＋我的鏡頭。只用假的 DOM、裝置與軌道，不開瀏覽器。 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  CAMERA, DEFAULT_SOURCE, MESSAGES, SCREEN, SCREEN_CAMERA, SOURCE_KEY, StreamSource, WAITING_HINTS, WAITING_TITLE,
  WaitingFrame, drawWaiting, loadSource, normalizeSource, storeSource, usesScreen,
} from "../static/js/stream-source.js";
import { PREFERRED_MEDIA_CONSTRAINTS } from "../static/js/webrtc-common.js";
import { SCREEN_UNSUPPORTED_MESSAGE } from "../static/js/studio-effects.js";

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return { getItem: (key) => data.get(key) ?? null, setItem: (key, value) => { data.set(key, value); }, data };
}
const blocked = { getItem() { throw new Error("blocked"); }, setItem() { throw new Error("blocked"); } };

class FakeElement {
  constructor(props = {}) {
    Object.assign(this, { textContent: "", hidden: false, disabled: false, checked: false, value: "" }, props);
    this.listeners = new Map();
  }
  addEventListener(name, listener) { this.listeners.set(name, listener); }
  select() {
    this.checked = true;
    this.listeners.get("change")?.({ type: "change" });
  }
}

let trackId = 0;
function makeTrack(kind, label = kind) {
  return { id: `${label}-${++trackId}`, kind, label, enabled: true, readyState: "live", contentHint: "", stopped: false,
    stop() { this.stopped = true; this.readyState = "ended"; } };
}
function makeStream(tracks) {
  return { tracks, getTracks: () => tracks, getVideoTracks: () => tracks.filter((t) => t.kind === "video"),
    getAudioTracks: () => tracks.filter((t) => t.kind === "audio") };
}
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

function fakeDevices({ display = true, devices = [{ kind: "videoinput" }, { kind: "audioinput" }], userMedia } = {}) {
  const calls = { user: [], display: [] };
  const pendingDisplays = [];
  const mediaDevices = {
    calls,
    pendingDisplays,
    async enumerateDevices() { return devices; },
    addEventListener() {},
    getUserMedia(constraints) {
      calls.user.push(constraints);
      if (userMedia) return userMedia(constraints, calls.user.length);
      const tracks = [];
      if (constraints.video) tracks.push(makeTrack("video", "camera"));
      if (constraints.audio) tracks.push(makeTrack("audio", "mic"));
      return Promise.resolve(makeStream(tracks));
    },
  };
  if (display) {
    mediaDevices.getDisplayMedia = (options) => {
      calls.display.push(options);
      const waiter = deferred();
      pendingDisplays.push(waiter);
      return waiter.promise;
    };
  }
  return mediaDevices;
}

function fakeWaitingFactory() {
  const made = [];
  const factory = (options) => {
    const frame = new WaitingFrame({
      ...options,
      createCanvas: () => ({
        width: 0, height: 0, painted: 0,
        getContext() { return null; },
        captureStream(fps) { this.fps = fps; return makeStream([makeTrack("video", "waiting")]); },
      }),
      // start() 時才建立；記在 frame.recorded（stop() 會把 frame.ticker 清掉）。
      createTicker: () => {
        const ticker = { started: false, stopped: false, start() { this.started = true; }, stop() { this.stopped = true; } };
        frame.recorded = ticker;
        return ticker;
      },
    });
    made.push(frame);
    return frame;
  };
  factory.made = made;
  return factory;
}

function fakeHost(overrides = {}) {
  const calls = [];
  const state = { live: "stream-one", sharing: false, pending: false, cameraEnabled: true, camera: null };
  const host = {
    calls, state,
    live: () => state.live,
    busy: () => false,
    sharing: () => state.sharing,
    pending: () => state.pending,
    startScreen: (pending) => { calls.push(["startScreen", pending ?? null]); state.pending = true; },
    endScreen: async (message) => { calls.push(["endScreen", message]); state.sharing = false; },
    replaceCamera: async (stream) => {
      calls.push(["replaceCamera", stream]);
      const next = stream.getVideoTracks()[0];
      if (state.camera) { next.enabled = state.camera.enabled; state.camera.stop(); }
      state.camera = next;
      return true;
    },
    setPip: (checked) => { calls.push(["setPip", checked]); },
    cameraEnabled: () => state.cameraEnabled,
    captureVideo: () => ({ height: { ideal: 720 } }),
    syncVideo: async () => { calls.push(["syncVideo"]); },
    reportMedia: () => { calls.push(["reportMedia"]); },
    update: () => { calls.push(["update"]); },
    hostName: () => "主播小晴",
    ...overrides,
  };
  return host;
}

function setup({ storage = memoryStorage(), devices = fakeDevices(), live = false, secure = true } = {}) {
  const radios = [CAMERA, SCREEN, SCREEN_CAMERA].map((value) => new FakeElement({ value }));
  const elements = {
    radios, note: new FakeElement(), cameraButton: new FakeElement(), pipField: new FakeElement(),
    pipOptions: new FakeElement(), placeholderText: new FakeElement(), thumbnailNote: new FakeElement(),
  };
  const waiting = fakeWaitingFactory();
  const source = new StreamSource(elements, {
    storage: () => storage, mediaDevices: () => devices, secureContext: () => secure,
    createStream: (tracks) => makeStream(tracks), createWaiting: waiting, hostName: "主播小晴",
  });
  const host = fakeHost();
  host.state.live = live ? "stream-one" : null;
  source.attach(host);
  return { source, host, elements, radios, devices, storage, waiting };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

test("選擇記在瀏覽器：預設鏡頭、不認得的值與讀寫失敗都回到鏡頭", () => {
  assert.equal(DEFAULT_SOURCE, CAMERA);
  assert.equal(loadSource(() => memoryStorage()), CAMERA);
  assert.equal(loadSource(() => memoryStorage({ [SOURCE_KEY]: "screen" })), SCREEN);
  assert.equal(loadSource(() => memoryStorage({ [SOURCE_KEY]: "__proto__" })), CAMERA);
  assert.equal(loadSource(() => blocked), CAMERA);
  assert.doesNotThrow(() => storeSource(SCREEN, () => blocked));
  const storage = memoryStorage();
  storeSource("weird", () => storage);
  assert.equal(storage.data.get(SOURCE_KEY), CAMERA);
  assert.equal(normalizeSource(SCREEN_CAMERA), SCREEN_CAMERA);
  assert.equal(usesScreen(SCREEN), true);
  assert.equal(usesScreen(CAMERA), false);
});

test("開播前選擇：記住並更新說明；只分享螢幕時隱藏鏡頭開關與小視窗設定", () => {
  const { source, radios, elements, storage } = setup();
  assert.equal(radios[0].checked, true);
  radios[1].select();
  assert.equal(source.choice, SCREEN);
  assert.equal(storage.data.get(SOURCE_KEY), SCREEN);
  assert.equal(elements.note.textContent, MESSAGES.screenOnly);
  assert.equal(elements.cameraButton.hidden, true);
  assert.equal(elements.pipField.hidden, true);
  assert.equal(elements.pipOptions.hidden, true);
  assert.match(elements.placeholderText.textContent, /不會開鏡頭/);
  radios[2].select();
  assert.equal(elements.cameraButton.hidden, false);
  assert.equal(elements.pipOptions.hidden, false);
  assert.match(elements.placeholderText.textContent, /選擇要分享的畫面/);
});

test("不支援分享螢幕（手機）：「螢幕」兩項停用並說明；記住的螢幕選擇退回鏡頭", () => {
  const devices = fakeDevices({ display: false });
  const { source, radios, elements } = setup({ devices, storage: memoryStorage({ [SOURCE_KEY]: SCREEN }) });
  assert.equal(source.choice, CAMERA);
  assert.equal(radios[0].disabled, false);
  assert.equal(radios[1].disabled, true);
  assert.equal(radios[2].disabled, true);
  assert.equal(elements.note.textContent, `「螢幕」不能用：${SCREEN_UNSUPPORTED_MESSAGE}`);
  radios[1].select();
  assert.equal(source.choice, CAMERA, "停用的選項選不到");
  // 非安全來源同樣不能分享螢幕。
  const insecure = setup({ secure: false });
  assert.equal(insecure.radios[1].disabled, true);
});

test("選「鏡頭」：不接手開播，照原本擷取；找不到鏡頭時建議改選「螢幕」", async () => {
  const { source } = setup({ devices: fakeDevices({ devices: [{ kind: "audioinput" }] }) });
  await flush();
  assert.equal(source.capture({ mediaDevices: fakeDevices() }), null);
  assert.equal(source.startingText(), null);
  const missing = Object.assign(new Error("not found"), { name: "NotFoundError" });
  assert.equal(source.errorMessage(missing), MESSAGES.noCamera);
  assert.equal(source.errorMessage(Object.assign(new Error("x"), { name: "NotAllowedError" })), null, "其他錯誤照原本");
  // 不知道有沒有鏡頭（列不出裝置）時仍提示可以選螢幕。
  const unknown = setup({ devices: { ...fakeDevices(), enumerateDevices: undefined } });
  assert.equal(unknown.source.errorMessage(missing), MESSAGES.noDevice);
  // 沒有鏡頭時開播前就提示。
  assert.equal(source.el.note.textContent, MESSAGES.noCameraHint);
});

test("選「螢幕」開播：點擊當下開啟選擇視窗、只要求麥克風（鏡頭燈不亮），影像先送等待畫面", async () => {
  const { source, host, devices, radios, waiting } = setup();
  radios[1].select();
  const pending = source.capture({ mediaDevices: devices, screenAudio: true });
  assert.equal(devices.calls.display.length, 1, "任何 await 之前就呼叫 getDisplayMedia");
  assert.equal(devices.calls.display[0].audio, true, "勾了分頁聲音");
  assert.equal(source.startingText(), MESSAGES.startingScreen);
  const { stream, fallback } = await pending;
  assert.deepEqual(devices.calls.user, [{ audio: PREFERRED_MEDIA_CONSTRAINTS.audio }], "沒有要求影像");
  assert.equal(fallback, false);
  const [video] = stream.getVideoTracks();
  assert.equal(video.label, "waiting");
  assert.equal(stream.getAudioTracks()[0].label, "mic");
  assert.equal(waiting.made[0].state, "picking");
  assert.equal(waiting.made[0].canvas.fps, 15);
  assert.equal(waiting.made[0].recorded.started, true, "背景分頁也持續重畫");

  host.state.live = "stream-one";
  video.contentHint = "motion";
  source.started();
  assert.equal(source.active, SCREEN);
  assert.equal(source.cameraless(), true);
  assert.equal(video.contentHint, "detail", "等待畫面是文字");
  assert.deepEqual(host.calls.slice(0, 2), [["setPip", false], ["startScreen", source.pendingDisplay ?? host.calls[1][1]]]);
  assert.equal(host.calls[1][1], devices.pendingDisplays[0].promise, "交出開播時開啟的選擇視窗");
  assert.equal(source.screenLabel({ sharing: false, pending: true }), "選擇分享畫面中…");
  assert.equal(source.screenLabel({ sharing: true, pending: false }), "停止分享螢幕");
  assert.equal(source.screenLabel({ sharing: false, pending: false }), "分享螢幕");
});

test("只分享螢幕：取消選擇維持等待畫面並說明；選好後停止共用改送等待畫面，直播不中斷", async () => {
  const { source, host, devices, radios, waiting } = setup();
  radios[1].select();
  await source.capture({ mediaDevices: devices });
  host.state.live = "stream-one";
  source.started();
  const frame = waiting.made[0];
  assert.equal(source.picked(false), false, "只分享螢幕時不必換軌");
  source.afterSync();
  assert.equal(frame.recorded.stopped, false, "等待畫面就是鏡頭軌，保留");
  assert.equal(frame.state, "paused");
  assert.equal(source.screenNote({ sharing: false, supported: true }), MESSAGES.pickCancelledScreen);
  assert.equal(source.screenError("無法擷取螢幕畫面，畫面維持鏡頭，請再試一次。"), "無法擷取螢幕畫面，觀眾看到「畫面暫停中」，請再試一次。");

  host.state.sharing = true;
  source.picked(true);
  assert.equal(source.screenNote({ sharing: true, supported: true }), MESSAGES.screenNoteSharing);
  assert.equal(source.screenStopped(), true, "由畫面來源處理，不切回鏡頭");
  await flush();
  assert.deepEqual(host.calls.at(-1), ["endScreen", MESSAGES.stoppedScreen]);
  assert.equal(source.screenNote({ sharing: false, supported: true }), MESSAGES.stoppedScreen);
  assert.equal(source.active, SCREEN);
});

test("選「螢幕＋我的鏡頭」開播：照常開鏡頭，選好螢幕前送等待畫面；取消時改送鏡頭", async () => {
  const { source, host, devices, radios, waiting } = setup();
  radios[2].select();
  const pending = source.capture({ mediaDevices: devices, video: { height: { ideal: 720 } } });
  assert.equal(devices.calls.display.length, 1);
  const { stream } = await pending;
  assert.equal(stream.getVideoTracks()[0].label, "camera");
  assert.equal(devices.calls.user[0].video.height.ideal, 720, "沿用直播延遲模式的鏡頭條件");
  host.state.live = "stream-one";
  source.started();
  assert.deepEqual(host.calls.map((call) => call[0]), ["setPip", "startScreen", "syncVideo"]);
  assert.equal(host.calls[0][1], true, "開鏡頭小視窗");
  const placeholder = source.placeholder();
  assert.equal(placeholder, waiting.made[0].track, "選擇中送等待畫面");
  assert.equal(source.cameraless(), false);
  assert.equal(source.thumbnailSource({ sharing: false, auto: true }), waiting.made[0].canvas, "選擇中的自動縮圖也用等待畫面");

  host.state.pending = false;
  assert.equal(source.picked(false), true, "要換回鏡頭");
  assert.equal(source.placeholder(), null);
  assert.equal(waiting.made[0].recorded.stopped, false, "換軌前不停");
  source.afterSync();
  assert.equal(waiting.made[0].recorded.stopped, true, "換好後停掉等待畫面");
  assert.equal(source.active, CAMERA);
  assert.equal(source.screenNote({ sharing: false, supported: true }), MESSAGES.pickCancelledCamera);
  assert.equal(radios[0].checked, true, "選項跟著實際來源");
});

test("「螢幕＋我的鏡頭」選好後：停止共用時鏡頭開著就照原本切回；鏡頭關著改成只分享螢幕", async () => {
  const { source, host, devices, radios, waiting } = setup();
  radios[2].select();
  await source.capture({ mediaDevices: devices });
  host.state.live = "stream-one";
  source.started();
  host.state.pending = false;
  host.state.sharing = true;
  assert.equal(source.picked(true), true);
  source.afterSync();
  assert.equal(source.screenStopped(), false, "鏡頭開著：broadcast.js 照原本切回鏡頭");
  host.state.sharing = false;
  source.render();
  assert.equal(source.active, CAMERA, "切回後來源跟著變成鏡頭");

  // 再分享一次（舊的分享按鈕）→ 來源跟著變成螢幕＋我的鏡頭。
  host.state.sharing = true;
  source.render();
  assert.equal(source.active, SCREEN_CAMERA);
  host.state.cameraEnabled = false;
  host.state.camera = makeTrack("video", "camera");
  host.state.camera.enabled = false;
  host.calls.length = 0;
  assert.equal(source.screenStopped(), true);
  await flush();
  await flush();
  const names = host.calls.map((call) => call[0]);
  assert.deepEqual(names.slice(0, 3), ["setPip", "replaceCamera", "reportMedia"]);
  const replaced = host.calls[1][1].getVideoTracks()[0];
  assert.equal(replaced, waiting.made.at(-1).track);
  assert.equal(replaced.enabled, true, "鏡頭關著也送等待畫面，不是黑畫面");
  assert.deepEqual(host.calls.find((call) => call[0] === "endScreen"), ["endScreen", MESSAGES.stoppedCameraOff]);
  assert.equal(source.active, SCREEN);
  assert.equal(radios[1].checked, true);
});

test("直播中從鏡頭切到螢幕：先開選擇視窗（點擊當下），再換成等待畫面並停掉鏡頭", async () => {
  const { source, host, radios, storage } = setup({ live: true });
  source.started();
  host.state.camera = makeTrack("video", "camera");
  const camera = host.state.camera;
  host.calls.length = 0;
  radios[1].select();
  assert.deepEqual(host.calls[0], ["startScreen", null], "同步開啟選擇視窗");
  await flush();
  await flush();
  const names = host.calls.map((call) => call[0]);
  assert.ok(names.indexOf("setPip") < names.indexOf("replaceCamera"), "先關小視窗再換軌");
  assert.equal(camera.stopped, true, "鏡頭停掉（燈熄）");
  assert.equal(source.active, SCREEN);
  assert.equal(storage.data.get(SOURCE_KEY), SCREEN);
  assert.equal(source.busy, false);
});

test("直播中從螢幕切回鏡頭或螢幕＋我的鏡頭：只要求影像、換軌後停等待畫面", async () => {
  const devices = fakeDevices();
  const { source, host, radios, waiting } = setup({ devices, live: true });
  radios[1].select();
  host.state.live = null;
  await source.capture({ mediaDevices: devices });
  host.state.live = "stream-one";
  source.started();
  host.state.pending = false;
  host.state.sharing = true;
  source.picked(true);
  host.calls.length = 0;
  devices.calls.user.length = 0;

  radios[0].select();
  await flush();
  await flush();
  assert.deepEqual(devices.calls.user, [{ video: { height: { ideal: 720 } } }], "只要求鏡頭，麥克風不變");
  assert.equal(host.calls.find((call) => call[0] === "replaceCamera")[1].getVideoTracks()[0].label, "camera");
  assert.equal(waiting.made[0].recorded.stopped, true);
  assert.deepEqual(host.calls.find((call) => call[0] === "endScreen"), ["endScreen", MESSAGES.switchedCamera]);
  assert.equal(source.active, CAMERA);

  // 鏡頭 → 螢幕（沒在分享）→ 螢幕＋我的鏡頭：選好鏡頭後才開小視窗。
  host.state.sharing = false;
  radios[1].select();
  await flush();
  await flush();
  host.calls.length = 0;
  host.state.pending = false;
  radios[2].select();
  assert.deepEqual(host.calls[0], ["startScreen", null]);
  await flush();
  await flush();
  const names = host.calls.map((call) => call[0]);
  assert.ok(names.indexOf("replaceCamera") < names.indexOf("setPip"), "鏡頭換上後才開小視窗（不會把等待畫面當小視窗）");
  assert.deepEqual(host.calls.find((call) => call[0] === "setPip"), ["setPip", true]);
  assert.equal(source.active, SCREEN_CAMERA);
});

test("切換失敗（鏡頭權限被拒）：維持原本的來源並說明；切換中不接受其他選擇", async () => {
  const gate = deferred();
  const devices = fakeDevices({
    userMedia: (constraints) => (constraints.video ? gate.promise : Promise.resolve(makeStream([makeTrack("audio", "mic")]))),
  });
  const { source, host, radios } = setup({ devices });
  radios[1].select();
  await source.capture({ mediaDevices: devices });
  host.state.live = "stream-one";
  source.started();
  host.state.pending = false;
  radios[0].select();
  assert.equal(source.busy, true);
  assert.equal(radios[2].disabled, true, "切換中鎖定");
  radios[2].select();
  gate.reject(Object.assign(new Error("denied"), { name: "NotAllowedError" }));
  await flush();
  await flush();
  assert.equal(source.active, SCREEN);
  assert.equal(radios[1].checked, true, "選項回到目前的來源");
  assert.match(source.screenNote({ sharing: false, supported: true }), /權限被拒絕/);
  assert.equal(source.busy, false);
});

test("首頁縮圖：分享螢幕時「自動」用等待畫面；固定畫面與沒有分享時照原本", () => {
  const { source, host, elements } = setup({ live: true });
  source.started();
  assert.equal(source.thumbnailSource({ sharing: false, auto: true }), null);
  assert.equal(source.thumbnailSource({ sharing: true, auto: false }), null, "「固定目前畫面」照常抓目前畫面");
  const canvas = source.thumbnailSource({ sharing: true, auto: true });
  assert.ok(canvas, "鏡頭模式分享螢幕時另外畫一張等待畫面");
  host.state.sharing = true;
  source.render();
  assert.equal(elements.thumbnailNote.textContent, MESSAGES.thumbnail);
  assert.equal(elements.thumbnailNote.hidden, false);
  host.state.sharing = false;
  source.render();
  assert.equal(elements.thumbnailNote.hidden, true);
});

test("停播或開播失敗：之後才選好的螢幕直接停掉，等待畫面一併停止", async () => {
  const { source, devices, radios, waiting } = setup();
  radios[1].select();
  await source.capture({ mediaDevices: devices });
  source.reset();
  assert.equal(waiting.made[0].recorded.stopped, true);
  const late = makeStream([makeTrack("video", "screen")]);
  devices.pendingDisplays[0].resolve(late);
  await flush();
  assert.equal(late.tracks[0].stopped, true);
  assert.equal(source.active, null);
  assert.equal(source.placeholder(), null);
});

test("只分享螢幕但沒有麥克風：說明需要麥克風；瀏覽器做不出等待畫面時說明並釋放麥克風", async () => {
  const missing = Object.assign(new Error("none"), { name: "NotFoundError" });
  const devices = fakeDevices({ userMedia: () => Promise.reject(missing) });
  const { source, radios } = setup({ devices });
  radios[1].select();
  await assert.rejects(source.capture({ mediaDevices: devices }), missing);
  assert.equal(source.errorMessage(missing), MESSAGES.noMicrophone);

  const ok = fakeDevices();
  const radiosB = setup({ devices: ok });
  const sourceB = new StreamSource({ radios: radiosB.radios }, {
    storage: () => memoryStorage({ [SOURCE_KEY]: SCREEN }), mediaDevices: () => ok, createStream: makeStream,
    createWaiting: (options) => new WaitingFrame({ ...options, createCanvas: () => ({ getContext: () => null }) }),
  });
  const failure = await sourceB.capture({ mediaDevices: ok }).catch((error) => error);
  assert.equal(failure.name, "WaitingUnsupported");
  assert.equal(sourceB.errorMessage(failure), MESSAGES.waitingUnsupported);
});

test("等待畫面：畫主播名稱、「畫面暫停中」與說明；不支援 captureStream 時回傳 null", () => {
  const drawn = [];
  const context = {
    fillRect() {}, beginPath() {}, arc() {}, fill() {},
    createLinearGradient: () => ({ addColorStop() {} }),
    fillText(text, x, y) { drawn.push({ text, font: this.font }); },
  };
  drawWaiting(context, { hostName: "主播小晴", state: "picking" });
  const texts = drawn.map((item) => item.text);
  assert.ok(texts.includes("主播小晴"));
  assert.ok(texts.includes(WAITING_TITLE));
  assert.ok(texts.includes(WAITING_HINTS.picking));
  drawn.length = 0;
  drawWaiting(context, { hostName: "", state: "paused" });
  assert.ok(!drawn.some((item) => item.text === ""), "沒有名稱時不畫空字");
  assert.ok(drawn.some((item) => item.text === WAITING_HINTS.paused));
  assert.doesNotThrow(() => drawWaiting(null));

  const frame = new WaitingFrame({ createCanvas: () => ({ getContext: () => context }) });
  assert.equal(frame.start(), null);
  const ticker = { start() { this.on = true; }, stop() { this.on = false; } };
  const tracks = [makeTrack("video", "waiting")];
  const working = new WaitingFrame({
    createCanvas: () => ({ getContext: () => context, captureStream: () => makeStream(tracks) }),
    createTicker: () => ticker,
  });
  assert.equal(working.start(), tracks[0]);
  assert.equal(working.start(), tracks[0], "重複開始沿用同一條軌道");
  assert.equal(tracks[0].contentHint, "detail");
  assert.equal(working.live, true);
  working.stop();
  assert.equal(ticker.on, false);
  assert.equal(tracks[0].stopped, true);
  assert.equal(working.live, false);
});
