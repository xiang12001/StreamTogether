// #24 連麥：混音器的 mix-minus 與來賓輸入、FilterPipeline 的來賓圖層、主播端與來賓端的流程與清理。
// 全部用假物件，不開真的鏡頭、麥克風或連線。
import test from "node:test";
import assert from "node:assert/strict";

import {
  AudioMixer, DEFAULT_GUEST_PIP, DEFAULT_PIP, FilterPipeline, normalizePip, pipLayout,
} from "../static/js/studio-effects.js";
import { PipControls } from "../static/js/pip.js";
import { CohostLayout } from "../static/js/cohost-layout.js";
import { CohostHost, GUEST_PIP_STORAGE_KEY, endMessage } from "../static/js/cohost-host.js";
import {
  CohostGuest, GUEST_AUDIO_BITRATE_BPS, GUEST_MEDIA_CONSTRAINTS, GUEST_VIDEO_BITRATE_BPS, guestEndMessage,
} from "../static/js/cohost-guest.js";

const flush = async (rounds = 6) => { for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

// ===== 共用假物件 =====
function track(kind, id = kind) {
  return { kind, id, enabled: true, stopped: false, stop() { this.stopped = true; }, onended: null };
}

class FakeMediaStream {
  constructor(tracks = []) { this.tracks = [...tracks]; }
  getTracks() { return [...this.tracks]; }
  getAudioTracks() { return this.tracks.filter((item) => item.kind === "audio"); }
  getVideoTracks() { return this.tracks.filter((item) => item.kind === "video"); }
  addTrack(item) { this.tracks.push(item); }
}
globalThis.MediaStream = FakeMediaStream;

function element(tag = "div") {
  return {
    tagName: tag, hidden: false, disabled: false, textContent: "", value: "", className: "", children: [],
    listeners: {}, attributes: {}, style: {}, dataset: {}, removed: false, srcObject: null,
    videoWidth: tag === "video" ? 640 : 0, videoHeight: tag === "video" ? 360 : 0,
    classList: { toggle() {} },
    addEventListener(name, callback) { (this.listeners[name] ||= []).push(callback); },
    click() { for (const callback of this.listeners.click || []) callback({}); },
    setAttribute(name, value) { this.attributes[name] = String(value); },
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
    remove() { this.removed = true; },
    play() { return Promise.resolve(); },
  };
}

function fakeDocument() {
  const created = [];
  return { created, body: element("body"), createElement(tag) { const item = element(tag); created.push(item); return item; } };
}

function fakeSocket(replies = {}) {
  const handlers = new Map();
  const sent = [];
  return {
    connected: true, sent, replies,
    on(event, callback) { if (!handlers.has(event)) handlers.set(event, []); handlers.get(event).push(callback); },
    timeout() {
      return {
        emit: (event, payload, callback) => {
          sent.push([event, payload]);
          const reply = replies[event];
          const response = typeof reply === "function" ? reply(payload) : (reply ?? { ok: true });
          queueMicrotask(() => callback(null, response));
        },
      };
    },
    fire(event, data) { for (const callback of handlers.get(event) || []) callback(data); },
    events(name) { return sent.filter(([event]) => event === name).map(([, payload]) => payload); },
  };
}

function sessionFactory(log) {
  const sessions = [];
  const create = (configuration, handlers) => {
    const session = {
      configuration, handlers, closed: false, candidates: [],
      async answerOffer() { log.push("answerOffer"); return { type: "answer", sdp: "test-only-answer" }; },
      async addCandidate(candidate) { this.candidates.push(candidate); },
      async applyAnswer(description) { this.answer = description; },
      addLocalStream(stream) { this.local = stream; },
      async createOffer() { return { type: "offer", sdp: "test-only-offer" }; },
      async limitSenders(options) { this.videoLimit = options.maxBitrate; return true; },
      async limitAudio(bitrate) { this.audioLimit = bitrate; return true; },
      close() { this.closed = true; log.push("peer.close"); },
    };
    sessions.push(session);
    return session;
  };
  return { sessions, create };
}

// ===== 混音器 =====
function audioNode(kind, extra = {}) {
  return {
    kind, outputs: [],
    connect(target) { this.outputs.push(target); return target; },
    // 與 Web Audio 相同：有參數時只中斷那一個輸出。
    disconnect(target) { this.outputs = target === undefined ? [] : this.outputs.filter((item) => item !== target); },
    ...extra,
  };
}

function audioContextClass(contexts) {
  return class FakeAudioContext {
    constructor() {
      this.state = "running";
      this.currentTime = 0;
      this.destination = audioNode("speakers");
      this.created = [];
      contexts.push(this);
    }
    add(value) { this.created.push(value); return value; }
    createGain() { return this.add(audioNode("gain", { gain: { value: 1 } })); }
    createMediaStreamDestination() {
      const output = track("audio", `mix-${this.created.length}`);
      return this.add(audioNode("mix", { stream: { getAudioTracks: () => [output] }, track: output }));
    }
    createMediaStreamSource(stream) { return this.add(audioNode("source", { stream })); }
    createMediaElementSource(item) { return this.add(audioNode("music", { item })); }
    async resume() { this.state = "running"; }
    async close() { this.state = "closed"; }
  };
}

test("沒有連麥時混音圖不變；mix-minus 只含麥克風、音樂與分頁聲音，來賓只進完整混音與主播喇叭", () => {
  const contexts = [];
  const mixer = new AudioMixer({ id: "mic" }, { AudioContextClass: audioContextClass(contexts), createAudio: () => ({}) });
  const [context] = contexts;
  const [mix, micGain, musicGain, monitorGain] = context.created;
  const before = context.created.length;
  assert.equal(mixer.hasGuest, false);
  assert.equal(mixer.minusTrack, null);
  assert.equal(context.created.length, before, "建立混音器時不建立連麥用的節點");

  const minus = mixer.enableMixMinus();
  const minusNode = context.created.find((item) => item.track === minus);
  assert.ok(minusNode && minusNode !== mix);
  assert.equal(mixer.enableMixMinus(), minus, "重複呼叫回傳同一條");
  assert.deepEqual(micGain.outputs, [mix, minusNode]);
  assert.deepEqual(musicGain.outputs, [mix, monitorGain, minusNode]);

  const guestStream = { id: "guest" };
  assert.equal(mixer.setGuest(guestStream), true);
  const guestGain = mixer.guestGain;
  assert.deepEqual(guestGain.outputs, [mix, context.destination], "來賓進完整混音與主播喇叭，不進 mix-minus");
  assert.equal(mixer.guestSource.stream, guestStream);
  mixer.setGuestVolume(0.3);
  assert.equal(guestGain.gain.value, 0.3);
  mixer.setGuestVolume(5);
  assert.equal(guestGain.gain.value, 1);

  // 連麥中才開始分享分頁聲音：也要送給來賓。
  assert.equal(mixer.setTabAudio({ id: "tab" }), true);
  assert.deepEqual(mixer.tabGain.outputs, [mix, minusNode]);

  mixer.clearGuest();
  assert.equal(mixer.hasGuest, false);
  mixer.disableMixMinus();
  assert.equal(minus.stopped, true);
  assert.deepEqual(micGain.outputs, [mix]);
  assert.deepEqual(musicGain.outputs, [mix, monitorGain]);
  assert.deepEqual(mixer.tabGain.outputs, [mix]);
  mixer.close();
  assert.equal(mixer.setGuest(guestStream), false, "關閉後不再接上");
  assert.equal(mixer.enableMixMinus(), null);
});

test("close() 一併停止 mix-minus 與來賓輸入", () => {
  const contexts = [];
  const mixer = new AudioMixer({}, { AudioContextClass: audioContextClass(contexts), createAudio: () => ({}) });
  const minus = mixer.enableMixMinus();
  mixer.setGuest({ id: "guest" });
  const source = mixer.guestSource;
  mixer.close();
  assert.equal(minus.stopped, true);
  assert.deepEqual(source.outputs, []);
  assert.deepEqual(mixer.guestGain.outputs, []);
});

// ===== 畫面 =====
function fakeCanvas() {
  const draws = [];
  const fills = [];
  const clips = [];
  const saved = [];
  let offset = [0, 0];
  let pathRect = null;
  let clipRect = null;
  const destination = ([x, y, width, height]) => [offset[0] + x, offset[1] + y, width, height];
  const context = {
    filter: "none", globalAlpha: 1, globalCompositeOperation: "source-over", fillStyle: "",
    drawImage(source, ...args) {
      draws.push({ source, args, destination: destination(args.slice(-4)), clip: clipRect });
    },
    fillRect(...rect) { fills.push(destination(rect)); },
    fillText() {},
    save() { saved.push({ offset, clipRect }); },
    restore() { ({ offset, clipRect } = saved.pop()); },
    translate(x, y) { offset = [offset[0] + x, offset[1] + y]; },
    beginPath() { pathRect = null; },
    rect(...rect) { pathRect = destination(rect); },
    arc() {},
    closePath() {},
    clip() { clipRect = pathRect; clips.push(clipRect); },
  };
  return {
    width: 0, height: 0, draws, fills, clips,
    getContext: () => context,
    captureStream: () => ({ getVideoTracks: () => [track("video", "canvas")], getTracks: () => [] }),
  };
}

test("FilterPipeline 在我的鏡頭之上畫來賓：預設左下角、大小中、長方形、不裁切", async () => {
  const canvas = fakeCanvas();
  const camera = { videoWidth: 1280, videoHeight: 720 };
  const guest = { videoWidth: 640, videoHeight: 360 };
  const pipeline = new FilterPipeline(camera, canvas, { createWorker: () => null });
  pipeline.setGuest(guest);
  await pipeline.start("original");
  const drawn = canvas.draws.filter((item) => item.source === guest);
  assert.equal(drawn.length, 1);
  const box = pipLayout(1280, 720, { ...DEFAULT_GUEST_PIP, aspect: 640 / 360 });
  assert.deepEqual(drawn[0].args, [0, 0, 640, 360, box.x, box.y, box.width, box.height]);
  assert.equal(box.x, Math.round(Math.min(1280, 720) * 0.035), "左邊");
  assert.ok(box.y > 720 / 2, "下方");
  assert.equal(canvas.clips.length, 0, "長方形不裁切");
  // 改成圓形、清掉來賓。
  pipeline.setGuest(guest, { shape: "circle" });
  pipeline.draw();
  assert.equal(canvas.clips.length, 1);
  canvas.draws.length = 0;
  pipeline.setGuest(null);
  pipeline.draw();
  assert.equal(canvas.draws.some((item) => item.source === guest), false);
  pipeline.stop();
});

test("來賓還沒有畫面時只略過來賓，主畫面照常", async () => {
  const canvas = fakeCanvas();
  const camera = { videoWidth: 1280, videoHeight: 720 };
  const pipeline = new FilterPipeline(camera, canvas, { createWorker: () => null });
  pipeline.setGuest({ videoWidth: 0, videoHeight: 0 });
  await pipeline.start("original");
  assert.equal(canvas.draws.filter((item) => item.source === camera).length, 1);
  assert.equal(pipeline.drawGuest(1280, 720), false);
  pipeline.stop();
});

test("送出的左右並排皆保留完整畫面，直式來賓維持比例置中", async (t) => {
  const canvas = fakeCanvas();
  const camera = { videoWidth: 1280, videoHeight: 720 };
  const guest = { videoWidth: 360, videoHeight: 640 };
  const pipeline = new FilterPipeline(camera, canvas, { createWorker: () => null });
  t.after(() => pipeline.stop());
  pipeline.setGuest(guest, null, { split: true });

  await pipeline.start("original");

  assert.deepEqual([canvas.width, canvas.height], [1280, 720]);
  assert.deepEqual(canvas.draws.map(({ source, destination }) => [source, destination]), [
    [camera, [0, 180, 640, 360]],
    [guest, [858.75, 180, 202.5, 360]],
  ]);
  assert.equal(canvas.draws[1].args.length, 4, "完整模式不裁切直式來賓");
});

test("同台 AR 禮物只疊在主播格，來賓及全畫面標記的繪製不受裁切", async (t) => {
  const canvas = fakeCanvas();
  const camera = { videoWidth: 1280, videoHeight: 720 };
  const guest = { videoWidth: 640, videoHeight: 360 };
  const gift = {};
  const marker = {};
  const info = [];
  const measurements = [];
  const pipeline = new FilterPipeline(camera, canvas, { createWorker: () => null, now: () => 10 });
  t.after(() => pipeline.stop());
  pipeline.setGuest(guest, null, { split: true });
  pipeline.setAugment({
    draw(context, width, height, sourceInfo) {
      info.push(sourceInfo);
      context.drawImage(gift, 0, 0, width, height);
    },
    measured(ms) { measurements.push(ms); },
  });
  pipeline.setMarker((context, width, height) => context.drawImage(marker, 0, 0, width, height));

  await pipeline.start("original");

  assert.deepEqual(canvas.draws.map(({ source, destination, clip }) => [source, destination, clip]), [
    [camera, [0, 180, 640, 360], [0, 180, 640, 360]],
    [gift, [0, 180, 640, 360], [0, 180, 640, 360]],
    [guest, [640, 180, 640, 360], null],
    [marker, [0, 0, 1280, 720], null],
  ]);
  assert.deepEqual(info, [{ source: camera, frame: null, sourceWidth: 1280, sourceHeight: 720 }]);
  assert.deepEqual(measurements, [0], "每格只回報一次處理時間");
});

test("來賓關鏡頭時保留右側，離開後主播恢復滿版", async (t) => {
  const canvas = fakeCanvas();
  const camera = { videoWidth: 1280, videoHeight: 720 };
  const pipeline = new FilterPipeline(camera, canvas, { createWorker: () => null });
  t.after(() => pipeline.stop());
  pipeline.setGuest(null, null, { split: true });

  await pipeline.start("original");

  assert.deepEqual(canvas.draws.map(({ source, destination }) => [source, destination]), [
    [camera, [0, 180, 640, 360]],
  ]);
  assert.ok(canvas.fills.some((rect) => rect.join(",") === "640,180,640,360"), "右側應有來賓佔位");

  canvas.draws.length = 0;
  pipeline.setGuest(null);
  pipeline.draw();

  assert.deepEqual(canvas.draws.map(({ source, destination }) => [source, destination]), [
    [camera, [0, 0, 1280, 720]],
  ]);
});

test("觀眾預設填滿、可切換完整畫面，並分開保存各自偏好", (t) => {
  const savedStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  t.after(() => {
    if (savedStorage) Object.defineProperty(globalThis, "localStorage", savedStorage);
    else delete globalThis.localStorage;
  });
  const choiceKey = "streamtogether.cohost.fill";

  function viewer(saved = new Map()) {
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
      getItem: (key) => saved.get(key) ?? null,
      setItem: (key, value) => saved.set(key, value),
    } });
    const video = Object.assign(element("video"), {
      srcObject: {}, videoWidth: 1280, videoHeight: 720, paused: true, readyState: 2,
    });
    const classes = new Set();
    video.classList = {
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
      toggle: (name, active) => { if (active) classes.add(name); else classes.delete(name); },
    };
    const button = element("button");
    const canvas = fakeCanvas();
    const layout = new CohostLayout({ video, canvas, button });
    return { layout, button, canvas, video, saved, classes };
  }

  const first = viewer();
  assert.equal(first.button.hidden, true);
  first.layout.setAvailable(true);
  assert.equal(first.button.hidden, false);
  assert.equal(first.canvas.hidden, false);
  assert.equal(first.classes.has("cohost-fill-video"), true);
  assert.deepEqual(first.canvas.draws.map(({ args }) => args), [
    [160, 180, 320, 360, 0, 0, 640, 720],
    [800, 180, 320, 360, 640, 0, 640, 720],
  ]);

  const stream = first.video.srcObject;
  first.button.click();
  assert.equal(first.canvas.hidden, true, "完整畫面直接使用原始影片");
  assert.equal(first.classes.has("cohost-fill-video"), false);
  assert.equal(first.video.srcObject, stream);
  assert.equal(first.saved.get(choiceKey), "off");

  const reloaded = viewer(first.saved);
  reloaded.layout.setAvailable(true);
  assert.equal(reloaded.canvas.hidden, true, "重新開頁保留完整畫面");

  const second = viewer();
  second.layout.setAvailable(true);
  assert.equal(second.canvas.hidden, false, "另一位觀眾仍從填滿開始");
  assert.equal(first.canvas.hidden, true);
  second.layout.setAvailable(false);
  assert.equal(second.canvas.hidden, true);
  assert.equal(second.button.hidden, true);
});

test("小視窗設定支援第二份：來賓用自己的預設值與儲存位置", () => {
  assert.deepEqual(normalizePip(null), { ...DEFAULT_PIP });
  assert.deepEqual(normalizePip(null, DEFAULT_GUEST_PIP), { ...DEFAULT_GUEST_PIP });
  assert.deepEqual(normalizePip({ size: "huge", x: 0.5 }, DEFAULT_GUEST_PIP), { ...DEFAULT_GUEST_PIP, x: 0.5 });
  const saved = new Map([["streamtogether.pip", JSON.stringify({ size: "large", x: 1, y: 0 })]]);
  const storage = () => ({ getItem: (key) => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, value) });
  const guest = new PipControls({}, { storage, storageKey: GUEST_PIP_STORAGE_KEY, defaults: DEFAULT_GUEST_PIP });
  assert.deepEqual(guest.options(), { ...DEFAULT_GUEST_PIP }, "不讀我的鏡頭的設定");
  guest.update({ size: "small" });
  assert.deepEqual(JSON.parse(saved.get(GUEST_PIP_STORAGE_KEY)), { ...DEFAULT_GUEST_PIP, size: "small" });
  assert.deepEqual(JSON.parse(saved.get("streamtogether.pip")), { size: "large", x: 1, y: 0 }, "我的鏡頭的設定不變");
});

// ===== 主播端 =====
function hostElements() {
  const names = ["status", "count", "requests", "requestsEmpty", "refresh", "online", "onlineEmpty", "onlineSection",
    "controls", "end", "mute", "volume", "volumeValue", "headphones"];
  return Object.fromEntries(names.map((name) => [name, element(name === "volume" ? "input" : "div")]));
}

function setupHost({ replaceResult = true, mixer: mixerOverride = {}, replies = {} } = {}) {
  const log = [];
  const socket = fakeSocket({
    "cohost:sync": { ok: true, requests: [], online: [] },
    "cohost:invite": (payload) => ({ ok: true, expires_in: 30, session: { invite_id: `invite-${payload.guest}` } }),
    ...replies,
  });
  const doc = fakeDocument();
  const factory = sessionFactory(log);
  const timers = new Map();
  let nextTimer = 1;
  const minus = track("audio", "minus");
  const full = track("audio", "full");
  const mixer = {
    enableMixMinus() { log.push("enableMixMinus"); return minus; },
    disableMixMinus() { log.push("disableMixMinus"); },
    setGuest() { log.push("setGuest"); return true; },
    clearGuest() { log.push("clearGuest"); },
    setGuestVolume(value) { log.push(`volume:${value}`); },
    resume: async () => {},
    ...mixerOverride,
  };
  const elements = hostElements();
  const cohost = new CohostHost(elements, {
    doc, storage: () => null, createSession: factory.create,
    setTimer: (callback, delay) => { const id = nextTimer++; timers.set(id, { callback, delay }); return id; },
    clearTimer: (id) => { timers.delete(id); },
    performanceMode: () => false,
  });
  const host = {
    socket, configuration: () => ({ iceServers: [] }), live: () => "stream-1", token: () => 1,
    mixingSupported: () => true,
    ensureMixer: () => { log.push("ensureMixer"); return mixer; },
    mixer: () => mixer,
    replaceAudio: async (viewerId, item) => { log.push(`replace:${viewerId}:${item.id}`); return replaceResult; },
    fullAudio: () => full,
    syncVideo: async () => { log.push(`syncVideo:${cohost.layer() ? "guest" : "none"}`); },
    canvasSize: () => ({ width: 1280, height: 720 }),
    canvasActive: () => true,
    cameraEnabled: () => true,
    applyGuestPip: () => log.push("applyGuestPip"),
  };
  cohost.attach(host);
  return { cohost, host, socket, doc, factory, log, timers, elements, minus, full, mixer };
}

async function hostLive(setup, name = "<b>來賓</b>") {
  const { cohost, socket, factory } = setup;
  cohost.sync();
  await flush();
  socket.fire("cohost:requests", { stream_id: "stream-1", requests: [{ guest: "key-a", name }] });
  await cohost.invite({ guest: "key-a", name });
  socket.fire("cohost:accepted", {
    stream_id: "stream-1", invite_id: "invite-key-a", connection_id: "conn-1", viewer_id: "viewer-a", name, guest: "key-a",
  });
  await flush();
  const session = factory.sessions[0];
  socket.fire("cohost:offer", { connection_id: "conn-1", description: { type: "offer", sdp: "test-only" } });
  await flush();
  const audio = track("audio", "guest-audio");
  const video = track("video", "guest-video");
  const stream = new FakeMediaStream([audio, video]);
  session.handlers.onTrack({ track: audio, streams: [stream] });
  session.handlers.onTrack({ track: video, streams: [stream] });
  await flush(12);
  return session;
}

test("主播端：開播後讀取申請，名稱只當文字顯示，同意即送出邀請並倒數", async () => {
  const setup = setupHost();
  const { cohost, socket, elements } = setup;
  cohost.sync();
  await flush();
  assert.deepEqual(socket.events("cohost:sync"), [{ stream_id: "stream-1" }]);
  socket.fire("cohost:requests", { stream_id: "stream-1", requests: [{ guest: "key-a", name: "<img src=x>" }, { bad: 1 }] });
  assert.equal(elements.requests.children.length, 1);
  assert.equal(elements.requests.children[0].children[0].textContent, "<img src=x>");
  assert.equal(elements.count.textContent, "1");
  socket.fire("cohost:requests", { stream_id: "其他場次", requests: [] });
  assert.equal(elements.requests.children.length, 1, "其他場次的列表不採用");
  const [approve] = elements.requests.children[0].children.slice(1);
  approve.click();
  await flush();
  assert.deepEqual(socket.events("cohost:invite"), [{ stream_id: "stream-1", guest: "key-a" }]);
  assert.match(elements.status.textContent, /已邀請「<img src=x>」.*剩 30 秒/);
  assert.equal(elements.controls.hidden, false);
  assert.equal(elements.end.textContent, "取消邀請");
});

test("主播端：開始順序是先換 mix-minus、再接來賓聲音、再加畫面，最後 ready", async () => {
  const setup = setupHost();
  const { cohost, socket, log, minus } = setup;
  const session = await hostLive(setup);
  assert.deepEqual(socket.events("cohost:answer"), [{ stream_id: "stream-1", connection_id: "conn-1",
    description: { type: "answer", sdp: "test-only-answer" } }]);
  const order = log.filter((item) => !item.startsWith("volume") && item !== "answerOffer");
  assert.deepEqual(order, ["ensureMixer", "enableMixMinus", "replace:viewer-a:minus", "setGuest", "syncVideo:guest"]);
  assert.deepEqual(socket.events("cohost:ready"), [{ stream_id: "stream-1", connection_id: "conn-1", split_layout: true }]);
  assert.equal(cohost.session.phase, "live");
  assert.equal(cohost.audioFor("viewer-a"), minus, "來賓重新連線時也拿不含自己的混音");
  assert.equal(cohost.audioFor("viewer-b"), null);
  assert.equal(cohost.layer().element, cohost.session.video);
  assert.equal(cohost.session.video.muted, true, "來賓的 <video> 靜音，聲音只經混音器");
  assert.equal(session.closed, false);
  // 來賓關鏡頭：仍經 canvas，但不畫來賓。
  socket.fire("cohost:media", { connection_id: "conn-1", camera_enabled: false, mic_enabled: true });
  assert.equal(cohost.layer().element, null);
  assert.match(setup.elements.status.textContent, /關閉了鏡頭/);
});

test("主播端：結束順序是拿掉來賓、關上行、換回完整混音、重畫畫面，最後關 mix-minus", async () => {
  const setup = setupHost();
  const { cohost, socket, log, doc } = setup;
  const session = await hostLive(setup);
  log.length = 0;
  setup.elements.end.click();
  await flush();
  assert.deepEqual(socket.events("cohost:end"), [{ connection_id: "conn-1", reason: "ended" }]);
  assert.deepEqual(log, ["clearGuest", "peer.close", "replace:viewer-a:full", "syncVideo:none", "disableMixMinus"]);
  assert.equal(session.closed, true);
  assert.equal(doc.created.find((item) => item.tagName === "video").removed, true);
  assert.equal(cohost.session, null);
  assert.equal(cohost.audioFor("viewer-a"), null);
  assert.equal(setup.elements.status.textContent, "已結束連麥。");
});

test("主播端：換 mix-minus 失敗時不接來賓聲音，直接結束並復原", async () => {
  const setup = setupHost({ replaceResult: false });
  const { cohost, socket, log } = setup;
  await hostLive(setup);
  assert.equal(log.includes("setGuest"), false, "來賓聲音不會進入任何混音");
  assert.equal(socket.events("cohost:ready").length, 0);
  assert.deepEqual(socket.events("cohost:end"), [{ connection_id: "conn-1", reason: "failed" }]);
  assert.equal(log.at(-1), "disableMixMinus");
  assert.equal(cohost.session, null);
});

test("主播端：伺服器通知結束、canvas 失敗、混音器失敗與停播都會清理", async () => {
  {
    const setup = setupHost();
    const session = await hostLive(setup);
    setup.socket.fire("cohost:ended", { connection_id: "conn-1", reason: "disconnected", by: "guest" });
    await flush();
    assert.equal(session.closed, true);
    assert.equal(setup.socket.events("cohost:end").length, 0, "伺服器已結束時不再送 end");
    assert.equal(setup.elements.status.textContent, endMessage("disconnected", "guest"));
  }
  {
    const setup = setupHost();
    await hostLive(setup);
    setup.cohost.canvasFailed(new Error("test-only"));
    assert.equal(setup.cohost.layer(), null, "同步移除圖層，避免 broadcast.js 再要求 canvas");
    await flush();
    assert.equal(setup.cohost.session, null);
  }
  {
    const setup = setupHost();
    await hostLive(setup);
    setup.log.length = 0;
    setup.cohost.mixerLost();
    await flush();
    assert.equal(setup.log.includes("replace:viewer-a:full"), false, "混音器失敗時由 broadcast.js 改送麥克風");
    assert.equal(setup.cohost.session, null);
  }
  {
    const setup = setupHost();
    const session = await hostLive(setup);
    setup.log.length = 0;
    setup.cohost.reset();
    assert.equal(session.closed, true);
    assert.equal(setup.log.some((item) => item.startsWith("syncVideo")), false, "停播時不再換軌");
    assert.equal(setup.cohost.session, null);
  }
});

test("主播端：邀請逾時送出 end（帶 invite_id）；上行中斷 5 秒才結束", async () => {
  const setup = setupHost();
  const { cohost, socket, timers } = setup;
  cohost.sync();
  await flush();
  await cohost.invite({ guest: "key-a", name: "甲" });
  const timeout = [...timers.values()].find((item) => item.delay === 30_000);
  timeout.callback();
  await flush();
  assert.deepEqual(socket.events("cohost:end"), [{ invite_id: "invite-key-a", reason: "timeout" }]);
  assert.equal(cohost.session, null);

  const live = setupHost();
  const session = await hostLive(live);
  session.handlers.onState("disconnected");
  assert.ok(live.cohost.session, "暫時中斷不立即結束");
  const grace = [...live.timers.values()].find((item) => item.delay === 5000);
  session.handlers.onState("connected");
  grace.callback();
  assert.ok(live.cohost.session, "恢復連線後不結束");
  session.handlers.onState("failed");
  await flush();
  assert.equal(live.cohost.session, null);
});

test("主播端：混音不支援時不能邀請；已有來賓時邀請按鈕停用", async () => {
  const setup = setupHost();
  setup.host.mixingSupported = () => false;
  setup.cohost.sync();
  await flush();
  assert.match(setup.elements.status.textContent, /不支援混音/);
  await setup.cohost.invite({ guest: "key-a", name: "甲" });
  assert.equal(setup.socket.events("cohost:invite").length, 0);

  const busy = setupHost();
  await hostLive(busy);
  busy.socket.fire("cohost:requests", { stream_id: "stream-1", requests: [{ guest: "key-b", name: "乙" }] });
  const [approve] = busy.elements.requests.children[0].children.slice(1);
  assert.equal(approve.disabled, true);
});

// ===== 來賓端 =====
function guestElements() {
  const names = ["root", "request", "login", "status", "error", "invite", "inviteText", "inviteTimer", "preview", "accept",
    "decline", "stage", "camera", "mic", "leave", "badge"];
  const elements = Object.fromEntries(names.map((name) => [name, element()]));
  elements.self = element("video");
  return elements;
}

function setupGuest({ loggedIn = true, replies = {}, live = true } = {}) {
  const log = [];
  const socket = fakeSocket({
    "cohost:hello": { ok: true, logged_in: loggedIn, active: null, stream_id: "stream-1", requested: false },
    "cohost:accept": { ok: true, connection_id: "conn-1", stream_id: "stream-1", host_id: "host" },
    ...replies,
  });
  const factory = sessionFactory(log);
  const captured = [];
  const mediaDevices = {
    async getUserMedia(constraints) {
      const stream = new FakeMediaStream([track("video", "cam"), track("audio", "mic")]);
      captured.push({ constraints, stream });
      return stream;
    },
  };
  let now = 0;
  const elements = guestElements();
  const guest = new CohostGuest(elements, {
    mediaDevices: () => mediaDevices, secure: () => true, createSession: factory.create,
    setTimer: () => 0, clearTimer: () => {}, now: () => now,
  });
  let state = { live, stream_id: live ? "stream-1" : null };
  const splitLayouts = [];
  guest.attach({
    socket, configuration: () => ({ iceServers: [] }), state: () => state,
    setSplitLayout: (stream) => splitLayouts.push(stream),
  });
  return {
    guest, socket, factory, captured, elements, log, splitLayouts,
    setState(next) { state = next; socket.fire("stream:state", next); },
    advance(ms) { now += ms; },
  };
}

test("來賓端：登入觀眾可以申請與取消；訪客看到登入連結", async () => {
  const setup = setupGuest();
  await setup.guest.joined();
  assert.equal(setup.elements.request.hidden, false);
  assert.equal(setup.elements.request.disabled, false);
  setup.elements.request.click();
  await flush();
  assert.deepEqual(setup.socket.events("cohost:request"), [{ stream_id: "stream-1" }]);
  assert.equal(setup.elements.request.textContent, "取消申請");
  setup.elements.request.click();
  await flush();
  assert.deepEqual(setup.socket.events("cohost:cancel"), [{ stream_id: "stream-1" }]);

  const anon = setupGuest({ loggedIn: false });
  await anon.guest.joined();
  assert.equal(anon.elements.request.hidden, true);
  assert.equal(anon.elements.login.hidden, false);
  assert.match(anon.elements.status.textContent, /登入後/);
});

test("來賓端：收到邀請後按「上台」才開鏡頭，送出 offer 並限制位元率", async () => {
  const setup = setupGuest();
  await setup.guest.joined();
  setup.socket.fire("cohost:invited", { stream_id: "stream-1", invite_id: "invite-1", host_name: "<b>主播</b>", expires_in: 30 });
  assert.equal(setup.elements.invite.hidden, false);
  assert.match(setup.elements.inviteText.textContent, /^<b>主播<\/b> 邀請你上台/);
  assert.equal(setup.elements.inviteTimer.textContent, "剩 30 秒");
  assert.equal(setup.captured.length, 0, "還沒按之前不開鏡頭");
  setup.elements.accept.click();
  await flush();
  assert.deepEqual(setup.captured[0].constraints, GUEST_MEDIA_CONSTRAINTS);
  assert.deepEqual(setup.socket.events("cohost:accept"), [{ invite_id: "invite-1" }]);
  const session = setup.factory.sessions[0];
  assert.equal(session.local, setup.captured[0].stream);
  assert.equal(session.videoLimit, GUEST_VIDEO_BITRATE_BPS);
  assert.equal(session.audioLimit, GUEST_AUDIO_BITRATE_BPS);
  assert.deepEqual(setup.socket.events("cohost:offer"), [{ stream_id: "stream-1", connection_id: "conn-1",
    description: { type: "offer", sdp: "test-only-offer" } }]);
  assert.equal(setup.elements.stage.hidden, false);
  assert.equal(setup.elements.invite.hidden, true);
  setup.socket.fire("cohost:answer", { connection_id: "conn-1", description: { type: "answer", sdp: "x" } });
  setup.socket.fire("cohost:ice", { connection_id: "conn-1", candidate: null });
  await flush();
  assert.deepEqual(session.answer, { type: "answer", sdp: "x" });
  assert.deepEqual(session.candidates, [null]);
  setup.elements.camera.click();
  await flush();
  assert.deepEqual(setup.socket.events("cohost:media").at(-1), { stream_id: "stream-1", connection_id: "conn-1",
    camera_enabled: false, mic_enabled: true });
  assert.equal(setup.elements.camera.textContent, "開啟鏡頭");
});

test("來賓端：下台、主播結束、停播、斷線都會停止鏡頭與麥克風", async () => {
  const start = async () => {
    const setup = setupGuest();
    await setup.guest.joined();
    setup.socket.fire("cohost:invited", { stream_id: "stream-1", invite_id: "invite-1", host_name: "主播", expires_in: 30 });
    setup.elements.accept.click();
    await flush();
    return { ...setup, media: setup.captured[0].stream, session: setup.factory.sessions[0] };
  };
  const stopped = (setup) => setup.media.getTracks().every((item) => item.stopped) && setup.session.closed;

  const leave = await start();
  leave.elements.leave.click();
  await flush();
  assert.ok(stopped(leave));
  assert.deepEqual(leave.socket.events("cohost:end"), [{ connection_id: "conn-1", reason: "ended" }]);
  assert.equal(leave.elements.status.textContent, "你已下台。");

  const ended = await start();
  ended.socket.fire("cohost:ended", { connection_id: "conn-1", reason: "ended", by: "host" });
  assert.ok(stopped(ended));
  assert.equal(ended.elements.status.textContent, guestEndMessage("ended", "host"));

  const offline = await start();
  offline.setState({ live: false, stream_id: null });
  assert.ok(stopped(offline));

  const dropped = await start();
  dropped.socket.fire("disconnect");
  assert.ok(stopped(dropped));
  assert.equal(dropped.elements.stage.hidden, true);
});

test("來賓端：預覽後拒絕會停止裝置；邀請過期自動關閉", async () => {
  const setup = setupGuest();
  await setup.guest.joined();
  setup.socket.fire("cohost:invited", { stream_id: "stream-1", invite_id: "invite-1", host_name: "主播", expires_in: 30, via: "request" });
  assert.match(setup.elements.inviteText.textContent, /同意了你的申請/);
  setup.elements.preview.click();
  await flush();
  const media = setup.captured[0].stream;
  assert.equal(setup.elements.self.srcObject, media);
  setup.elements.decline.click();
  await flush();
  assert.ok(media.getTracks().every((item) => item.stopped));
  assert.deepEqual(setup.socket.events("cohost:decline"), [{ invite_id: "invite-1" }]);

  const expired = setupGuest();
  await expired.guest.joined();
  expired.socket.fire("cohost:invited", { stream_id: "stream-1", invite_id: "invite-2", host_name: "主播", expires_in: 30 });
  expired.advance(31_000);
  expired.guest.tick();
  assert.equal(expired.elements.invite.hidden, true);
  assert.equal(expired.socket.events("cohost:accept").length, 0);
});

test("來賓端：其他場次的邀請不採用；所有人看到「與某某連麥中」", async () => {
  const setup = setupGuest();
  await setup.guest.joined();
  setup.socket.fire("cohost:invited", { stream_id: "舊場次", invite_id: "invite-x", host_name: "主播", expires_in: 30 });
  assert.equal(setup.elements.invite.hidden, true);
  setup.socket.fire("cohost:state", { stream_id: "stream-1", active: true, name: "<i>甲</i>", guest: "key" });
  assert.equal(setup.elements.badge.hidden, false);
  assert.equal(setup.elements.badge.textContent, "與 <i>甲</i> 連麥中");
  setup.socket.fire("cohost:state", { stream_id: "stream-1", active: false, name: "", guest: null });
  assert.equal(setup.elements.badge.hidden, true);
});

test("觀眾中途加入可取得同台版面，換場或收到舊主播狀態時清除", async () => {
  const setup = setupGuest({
    replies: {
      "cohost:hello": {
        ok: true, logged_in: true, requested: false, stream_id: "stream-1",
        active: { phase: "live", name: "來賓", split_layout: true },
      },
    },
  });
  await setup.guest.joined();
  assert.equal(setup.splitLayouts.at(-1), "stream-1");

  setup.socket.fire("cohost:state", { stream_id: "stream-1", active: true, name: "舊版來賓" });
  assert.equal(setup.splitLayouts.at(-1), null);
  setup.socket.fire("cohost:state", { stream_id: "stream-1", active: true, name: "來賓", split_layout: true });
  assert.equal(setup.splitLayouts.at(-1), "stream-1");

  setup.setState({ live: true, stream_id: "stream-2" });
  assert.equal(setup.splitLayouts.at(-1), null);
  setup.socket.fire("cohost:state", { stream_id: "stream-1", active: true, name: "來賓", split_layout: true });
  assert.equal(setup.splitLayouts.at(-1), null);
});

test("來賓端：上行 failed 時自動下台並通知伺服器", async () => {
  const setup = setupGuest();
  await setup.guest.joined();
  setup.socket.fire("cohost:invited", { stream_id: "stream-1", invite_id: "invite-1", host_name: "主播", expires_in: 30 });
  setup.elements.accept.click();
  await flush();
  setup.factory.sessions[0].handlers.onState("failed");
  await flush();
  assert.deepEqual(setup.socket.events("cohost:end"), [{ connection_id: "conn-1", reason: "failed" }]);
  assert.equal(setup.captured[0].stream.getTracks().every((item) => item.stopped), true);
});
