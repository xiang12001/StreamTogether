/** Step 03 controller 測試：只使用程式 mock，不開啟瀏覽器、不操作影音裝置。 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import nodeTest from "node:test";

const test = (name, body) => nodeTest(name, { timeout: 5000, concurrency: false }, body);
const commonSource = await readFile(new URL("../static/js/webrtc-common.js", import.meta.url), "utf8");
const commonUrl = `data:text/javascript;base64,${Buffer.from(commonSource).toString("base64")}`;
const giftsSource = await readFile(new URL("../static/js/gifts.js", import.meta.url), "utf8");
const giftsUrl = `data:text/javascript;base64,${Buffer.from(giftsSource).toString("base64")}`;
const danmakuSource = await readFile(new URL("../static/js/danmaku.js", import.meta.url), "utf8");
const danmakuUrl = `data:text/javascript;base64,${Buffer.from(danmakuSource).toString("base64")}`;
const cohostLayoutUrl = new URL("../static/js/cohost-layout.js", import.meta.url).href;
const effectsSource = await readFile(new URL("../static/js/studio-effects.js", import.meta.url), "utf8");
const effectsUrl = `data:text/javascript;base64,${Buffer.from(effectsSource).toString("base64")}`;
const speechSource = await readFile(new URL("../static/js/speech.js", import.meta.url), "utf8");
const speechUrl = `data:text/javascript;base64,${Buffer.from(speechSource).toString("base64")}`;
const latencySource = await readFile(new URL("../static/js/latency-test.js", import.meta.url), "utf8");
const latencyUrl = `data:text/javascript;base64,${Buffer.from(latencySource).toString("base64")}`;
const qualitySource = await readFile(new URL("../static/js/viewer-quality.js", import.meta.url), "utf8");
const qualityUrl = `data:text/javascript;base64,${Buffer.from(qualitySource).toString("base64")}`;
const theaterSource = await readFile(new URL("../static/js/theater.js", import.meta.url), "utf8");
const theaterUrl = `data:text/javascript;base64,${Buffer.from(theaterSource).toString("base64")}`;
const liveInfoSource = await readFile(new URL("../static/js/live-info.js", import.meta.url), "utf8");
const liveInfoUrl = `data:text/javascript;base64,${Buffer.from(liveInfoSource).toString("base64")}`;
const thumbnailSource = await readFile(new URL("../static/js/thumbnail.js", import.meta.url), "utf8");
const thumbnailUrl = `data:text/javascript;base64,${Buffer.from(thumbnailSource).toString("base64")}`;
let moduleNumber = 0;

// 觀眾端讀標記用的假 canvas：getImageData 依 currentCode() 產生標記區的像素（上排位元、下排反相；null 為中灰）。
function makeMarkerCanvas(currentCode) {
  const context = {
    reads: [],
    drawImage(source, ...args) { this.reads.push({ source, args }); },
    getImageData(x, y, width, height) {
      const code = currentCode();
      const data = new Uint8ClampedArray(width * height * 4);
      for (let row = 0; row < height; row += 1) {
        for (let column = 0; column < width; column += 1) {
          const bit = code === null ? null : (code >> (3 - Math.floor((column * 4) / width))) & 1;
          const top = row < height / 2;
          const value = bit === null ? 128 : (bit ^ (top ? 0 : 1)) * 255;
          data.set([value, value, value, 255], (row * width + column) * 4);
        }
      }
      return { width, height, data };
    },
  };
  return { width: 0, height: 0, context, getContext: (type) => (type === "2d" ? context : null) };
}

function makeTrack(kind, label = kind) {
  return {
    kind, label, enabled: true, onended: null, stopCount: 0,
    stop() { this.stopCount += 1; },
  };
}

// 假的 canvas：記錄每次繪製時的 filter、尺寸與色調疊加；captureStream 回傳一條假的影像軌。
// 主畫面（5 個參數的 drawImage）記在 draws，鏡頭小視窗（9 個參數、裁成圓形）記在 overlays。
function makeCanvas({ captureStream = true, filter = true } = {}) {
  const context = {
    filter: "none", globalCompositeOperation: "source-over", fillStyle: "", strokeStyle: "", lineWidth: 1,
    draws: [], fills: [], overlays: [], arcs: [], strokes: 0, clipped: 0, saved: 0,
    drawImage(source, ...args) {
      if (args.length === 8) {
        this.overlays.push({ source, args, clipped: this.clipped > 0 });
        return;
      }
      const [x, y, width, height] = args;
      this.draws.push({ source, filter: this.filter, x, y, width, height });
    },
    fillRect() { this.fills.push({ operation: this.globalCompositeOperation, style: this.fillStyle }); },
    save() { this.saved += 1; },
    restore() { this.saved -= 1; this.clipped = 0; },
    beginPath() {},
    closePath() {},
    arc(x, y, radius) { this.arcs.push({ x, y, radius }); },
    clip() { this.clipped += 1; },
    stroke() { this.strokes += 1; },
  };
  if (!filter) delete context.filter;
  const canvas = {
    width: 300, height: 150, context, captures: [],
    getContext(type) { return type === "2d" ? context : null; },
  };
  if (captureStream) {
    canvas.captureStream = function captureStreamFake(frameRate) {
      const track = makeTrack("video", "canvas");
      this.captures.push({ frameRate, track });
      return { getVideoTracks: () => [track], getTracks: () => [track] };
    };
  }
  return canvas;
}

// 假的 Web Audio：節點記錄 connect，destination 產生一條混音軌。
function fakeAudioNode(kind, extra = {}) {
  return {
    kind, outputs: [], disconnected: false,
    connect(node) { this.outputs.push(node); return node; },
    disconnect() { this.outputs = []; this.disconnected = true; },
    ...extra,
  };
}

function audioFakes() {
  const contexts = [];
  const elements = [];
  class FakeAudioContext {
    constructor() {
      this.state = "suspended";
      this.resumeCount = 0;
      this.closeCount = 0;
      this.destination = fakeAudioNode("speakers");
      this.nodes = [];
      contexts.push(this);
    }
    track(node) { this.nodes.push(node); return node; }
    createGain() { return this.track(fakeAudioNode("gain", { gain: { value: 1 } })); }
    createMediaStreamDestination() {
      const track = makeTrack("audio", "mix");
      return this.track(fakeAudioNode("mix-destination", { stream: { getAudioTracks: () => [track] } }));
    }
    createMediaStreamSource(stream) { return this.track(fakeAudioNode("microphone", { stream })); }
    createMediaElementSource(element) { return this.track(fakeAudioNode("music", { element })); }
    async resume() { this.resumeCount += 1; this.state = "running"; }
    async close() { this.closeCount += 1; this.state = "closed"; }
  }
  class FakeAudio {
    constructor() {
      this.paused = true;
      this.src = "";
      this.loop = false;
      this.playCount = 0;
      elements.push(this);
    }
    async play() { this.playCount += 1; this.paused = false; this.onplay?.(); }
    pause() { this.paused = true; this.onpause?.(); }
    removeAttribute(name) { if (name === "src") this.src = ""; }
    load() {}
  }
  return { contexts, elements, AudioContext: FakeAudioContext, Audio: FakeAudio };
}

// 假的 localStorage：記錄寫入內容；throwing 模擬瀏覽器封鎖網站資料。
function fakeStorage(initial = {}, { throwing = false } = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem(key) { if (throwing) throw new Error("test-only storage blocked"); return values.has(key) ? values.get(key) : null; },
    setItem(key, value) { if (throwing) throw new Error("test-only storage blocked"); values.set(key, String(value)); },
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((accept) => { resolve = accept; });
  return { promise, resolve };
}

// controller 內有 void 啟動的非同步工作；只清空 microtask，不推進假的網路計時器。
async function settle() {
  for (let index = 0; index < 30; index += 1) await Promise.resolve();
}

function makeStream(settings = {}) {
  const tracks = ["video", "audio"].map((kind) => Object.assign(makeTrack(kind),
    settings[kind] ? { getSettings: () => ({ ...settings[kind] }) } : {}));
  return {
    getTracks: () => tracks,
    getVideoTracks: () => tracks.filter((track) => track.kind === "video"),
    getAudioTracks: () => tracks.filter((track) => track.kind === "audio"),
  };
}

function liveState(host = "host", stream = "stream-one") {
  return { live: true, broadcaster_id: host, stream_id: stream, camera_enabled: true, mic_enabled: true };
}

const waitingState = { live: false, broadcaster_id: null, stream_id: null, camera_enabled: false, mic_enabled: false };

// 假的 RTCRtpSender：記錄每次 setParameters，getParameters 每次回傳新副本（模擬 transactionId）。
function makeSender(track) {
  return {
    track, applied: [], replaced: [], parameters: { transactionId: "test-0", encodings: [{ active: true }] },
    getParameters() { return structuredClone(this.parameters); },
    async setParameters(parameters) {
      this.applied.push(structuredClone(parameters));
      this.parameters = { ...structuredClone(parameters), transactionId: `test-${this.applied.length}` };
    },
    // 記錄 replaceTrack；encodings（位元率上限）不受影響，與瀏覽器相同。
    async replaceTrack(next) {
      this.replaced.push(next);
      this.track = next;
    },
  };
}

const videoSender = (connection) => connection.tracks.find((item) => item.track.kind === "video").sender;
const audioSender = (connection) => connection.tracks.find((item) => item.track.kind === "audio").sender;

// 觀眾端 getStats 的固定回報：主機直連、1280×720、RTT 與 jitter buffer 都有值。
function playbackReport({ timestamp, videoBytes, audioBytes, videoDelay, videoEmitted, audioDelay, audioEmitted, rtt }) {
  return new Map([
    ["IV", { id: "IV", type: "inbound-rtp", kind: "video", timestamp, bytesReceived: videoBytes, framesPerSecond: 30,
      frameWidth: 1280, frameHeight: 720, jitterBufferDelay: videoDelay, jitterBufferEmittedCount: videoEmitted }],
    ["IA", { id: "IA", type: "inbound-rtp", kind: "audio", timestamp, bytesReceived: audioBytes,
      jitterBufferDelay: audioDelay, jitterBufferEmittedCount: audioEmitted }],
    ["T", { id: "T", type: "transport", selectedCandidatePairId: "CP" }],
    ["CP", { id: "CP", type: "candidate-pair", localCandidateId: "L", remoteCandidateId: "R",
      nominated: true, state: "succeeded", currentRoundTripTime: rtt }],
    ["L", { id: "L", type: "local-candidate", candidateType: "host", protocol: "udp" }],
    ["R", { id: "R", type: "remote-candidate", candidateType: "srflx", protocol: "udp" }],
  ]);
}

async function withPage(page, options, body) {
  const saved = new Map();
  function install(name, value) {
    saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  const elements = new Map();
  const giftIds = ["gift-layer", "gift-leaderboard", "gift-leaderboard-empty", "tts-toggle", "tts-unlock", "gift-fx-toggle"];
  const elementIds = page === "broadcast" ? [
    "local-video", "broadcast-quality", "start-broadcast", "stop-broadcast", "toggle-camera", "toggle-mic",
    "broadcast-status", "studio-uptime", "broadcast-error", "broadcast-viewers", "broadcast-audience", "reaction-layer",
    "danmaku-layer", "danmaku-toggle", "stream-title", "stream-title-count", "update-title", "stream-title-status",
    ...giftIds,
    "filter-canvas", "filter-bar", "effects-error", "music-file", "music-name", "music-toggle",
    "music-volume", "music-volume-value", "mic-volume", "mic-volume-value", "music-monitor", "music-note",
    "filter-note", "screen-video", "toggle-screen", "screen-pip", "screen-audio", "screen-note",
    "superchat-stage", "superchat-empty", "superchat-queue", "latency-test", "latency-test-status",
    "thumbnail-auto", "thumbnail-fix", "thumbnail-upload", "thumbnail-file", "thumbnail-note", "thumbnail-status",
    "thumbnail-preview", "thumbnail-empty",
  ] : [
    "remote-video", "watch-status", "watch-error", "media-state", "play-media", "retry-watch",
    "stat-latency", "stat-resolution", "stat-fps", "stat-bitrate", "stat-route", "stat-buffer-target",
    "reaction-heart", "reaction-laugh", "reaction-clap", "reaction-wow", "reaction-layer",
    "gift-bar", "gift-balance", "gift-hint", "gift-error", "streamer-heading", "viewer-count",
    "danmaku-layer", "danmaku-toggle", "screen-badge", ...giftIds,
    "gift-message", "gift-message-count", "daily-claim",
    "latency-status", "latency-summary", "latency-results", "latency-error",
    "quality-select", "quality-note", "watch-page", "theater-toggle",
    "stream-host", "stream-uptime", "host-avatar", "channel-offline", "cohost-layout-canvas", "cohost-layout-toggle",
  ];
  // 表情／禮物圖層與按鈕需要的最小 DOM：子節點、append、remove、事件與屬性。
  const nodeMethods = {
    append(...children) {
      for (const child of children) { child.parent = this; this.children.push(child); }
    },
    replaceChildren(...children) {
      for (const child of this.children) child.parent = null;
      this.children = [];
      this.append(...children);
    },
    remove() {
      if (!this.parent) return;
      this.parent.children.splice(this.parent.children.indexOf(this), 1);
      this.parent = null;
    },
    setAttribute(name, value) { this.attributes.set(name, value); },
    // 模擬使用者輸入：改 value 後觸發 input 事件。
    type(value) {
      this.value = value;
      for (const listener of this.listeners.get("input") || []) listener({ type: "input" });
    },
    // 觸發任意事件（file input／checkbox 的 change）；回傳 listener 的結果以便等待 async handler。
    fire(name) {
      if (this.disabled) return [];
      return (this.listeners.get(name) || []).map((listener) => listener({ type: name }));
    },
    addEventListener(name, listener) {
      const listeners = this.listeners.get(name) || [];
      listeners.push(listener);
      this.listeners.set(name, listeners);
    },
    click() {
      if (this.disabled) return [];
      return (this.listeners.get("click") || []).map((listener) => listener({ type: "click" }));
    },
  };
  const markerCanvases = [];
  const createElement = (tag) => {
    const element = {
      tagName: tag.toUpperCase(), className: "", textContent: "", style: {}, children: [], parent: null,
      dataset: {}, disabled: false, hidden: false, attributes: new Map(), listeners: new Map(), ...nodeMethods,
    };
    // 觀眾頁延遲測試讀標記用的小 canvas；沒指定 markerCode 時沒有 2D context（讀不到標記）。
    if (tag === "canvas" && options.markerCode) {
      Object.assign(element, makeMarkerCanvas(options.markerCode));
      markerCanvases.push(element);
    }
    // 主播頁首頁縮圖用的 canvas：指定 thumbnailCanvas 的測試才能輸出 JPEG，其餘等同不支援。
    if (tag === "canvas" && options.thumbnailCanvas) return options.thumbnailCanvas();
    return element;
  };
  // 與 template 相同的初始值：滑桿預設音樂 50%、麥克風 100%；鏡頭小視窗預設勾選；標籤與預覽預設隱藏。
  const initialValues = { "music-volume": "50", "mic-volume": "100" };
  const initiallyChecked = new Set(["screen-pip"]);
  const initiallyHidden = new Set([
    "screen-video", "filter-note", "screen-badge", "filter-canvas", "tts-unlock", "superchat-queue", "daily-claim",
    "latency-error", "thumbnail-preview", "cohost-layout-canvas", "cohost-layout-toggle",
  ]);
  for (const id of elementIds) {
    const classes = new Set();
    elements.set(id, {
      id, textContent: "", value: initialValues[id] ?? "", disabled: false, hidden: initiallyHidden.has(id), muted: false,
      srcObject: null, dataset: {}, checked: initiallyChecked.has(id), files: [], videoWidth: 1280, videoHeight: 720,
      attributes: new Map(), listeners: new Map(), playCount: 0, className: "", style: {}, children: [], parent: null,
      classes, classList: { toggle: (name, active) => (active ? classes.add(name) : classes.delete(name), active) },
      ...nodeMethods,
      play() { this.playCount += 1; return options.play ? options.play(this) : Promise.resolve(); },
    });
  }
  if (page === "broadcast") Object.assign(elements.get("filter-canvas"), makeCanvas(options.canvas));
  if (options.attachCohost) Object.assign(elements.get("cohost-layout-canvas"), makeCanvas({ captureStream: false }));
  const audio = audioFakes();
  const timers = new Map();
  let timerId = 0;
  const windowListeners = new Map();
  const connections = [];
  const outgoing = [];
  const handlers = new Map(Object.entries(options.handlers || {}));

  class FakePeerConnection {
    constructor(configuration) {
      this.configuration = configuration;
      this.localDescription = null;
      this.remoteDescription = null;
      this.connectionState = "new";
      this.closeCount = 0;
      this.tracks = [];
      this.candidates = [];
      connections.push(this);
    }
    addTrack(track, stream) {
      const sender = makeSender(track);
      this.tracks.push({ track, stream, sender });
      return sender;
    }
    getSenders() { return this.tracks.map((item) => item.sender); }
    async createOffer() { return { type: "offer", sdp: `v=0\r\noffer-${connections.indexOf(this)}` }; }
    async createAnswer() { return { type: "answer", sdp: "v=0\r\nanswer" }; }
    async setLocalDescription(description) { this.localDescription = description; }
    async setRemoteDescription(description) {
      if (options.beforeRemoteDescription) await options.beforeRemoteDescription(this, description);
      this.remoteDescription = description;
    }
    async addIceCandidate(candidate) {
      assert.ok(this.remoteDescription, "mock 也不允許在 remote SDP 前加入 candidate");
      this.candidates.push(candidate);
    }
    close() { this.closeCount += 1; this.connectionState = "closed"; }
  }
  // 只有測試指定時才提供 getStats，其餘測試沿用「瀏覽器不支援」的路徑。
  if (options.getStats) FakePeerConnection.prototype.getStats = function getStats() { return options.getStats(this); };

  const socket = {
    connected: false, id: undefined, connectCount: 0, listeners: new Map(),
    state: options.state || waitingState,
    on(event, listener) {
      const listeners = this.listeners.get(event) || [];
      listeners.push(listener);
      this.listeners.set(event, listeners);
      return this;
    },
    server(event, payload) {
      if (event === "stream:state") this.state = payload;
      return (this.listeners.get(event) || []).map((listener) => listener(payload));
    },
    connect() {
      if (this.connected) return this;
      this.connected = true;
      this.id = `${options.clientId || "client"}-${++this.connectCount}`;
      // 模擬後端 connect：先送現況，再完成 namespace connect。
      this.server("stream:state", this.state);
      this.server("connect");
      return this;
    },
    disconnect() {
      if (!this.connected) return this;
      this.connected = false;
      this.id = undefined;
      this.server("disconnect", "test-only transport close");
      return this;
    },
    timeout(milliseconds) {
      assert.equal(milliseconds, 7000);
      return { emit: (event, payload, ack) => this.emit(event, payload, ack) };
    },
    emit(event, payload, ack) {
      outgoing.push({ event, payload, ack });
      if (handlers.has(event)) handlers.get(event)(payload, ack, this);
      else if (ack) {
        if (event === "broadcast:stop") this.server("stream:state", waitingState);
        ack(null, { ok: true });
      }
      return this;
    },
  };

  try {
    install("document", {
      body: { dataset: { channel: options.channel } },
      getElementById(id) { assert.ok(elements.has(id), `未知 DOM id: ${id}`); return elements.get(id); },
      createElement,
    });
    install("window", {
      isSecureContext: true,
      addEventListener(name, listener) { windowListeners.set(name, listener); },
    });
    // getDisplayMedia 只有測試指定 display 時才提供，其餘測試等同不支援螢幕分享的瀏覽器（如手機）。
    install("navigator", { mediaDevices: {
      getUserMedia: options.capture || (() => Promise.resolve(makeStream())),
      ...(options.display ? { getDisplayMedia: options.display } : {}),
    } });
    install("fetch", async (url) => {
      assert.equal(url, "/api/ice");
      return { ok: true, json: async () => ({ iceServers: [{ urls: ["stun:example.test:19302"] }], iceTransportPolicy: "all" }) };
    });
    install("io", (namespace, settings) => {
      assert.equal(namespace, "/webrtc");
      assert.equal(settings.autoConnect, false);
      assert.deepEqual(settings.auth, options.channel ? { channel: options.channel } : undefined);
      return socket;
    });
    install("RTCPeerConnection", FakePeerConnection);
    install("MediaStream", class {
      constructor() { this.tracks = []; }
      getTracks() { return this.tracks; }
      addTrack(track) { this.tracks.push(track); }
    });
    install("setTimeout", (callback, delay) => { const id = ++timerId; timers.set(id, { callback, delay }); return id; });
    install("clearTimeout", (id) => timers.delete(id));
    // 預設沒有 localStorage（如封鎖網站資料）；Node 內建的 Web Storage 也一併替換，避免測試互相影響。
    install("localStorage", options.localStorage);
    if (options.attachCohost) install("StreamTogetherCohostGuest", { attach: options.attachCohost, joined() {} });
    // 預設沒有 Web Audio（Node 本來就沒有），只有指定 audio: true 的測試才提供假的 AudioContext／Audio。
    install("AudioContext", options.audio ? audio.AudioContext : undefined);
    install("Audio", options.audio ? audio.Audio : undefined);
    // 預設沒有語音合成（Node 本來就沒有）；指定 speech 的測試才提供假的 speechSynthesis。
    install("speechSynthesis", options.speech?.synth);
    install("SpeechSynthesisUtterance", options.speech?.Utterance);
    // 延遲測試的時間：指定 now 的測試以假的 performance.now() 控制，其餘沿用 Node 內建。
    if (options.now) install("performance", { now: options.now });
    // 主播上傳首頁縮圖：指定 createImageBitmap 的測試才能解碼圖片檔（Node 本來就沒有）。
    install("createImageBitmap", options.createImageBitmap);
    const pageSource = await readFile(new URL(`../static/js/${page}.js`, import.meta.url), "utf8");
    assert.ok(pageSource.includes('from "./webrtc-common.js";'), "必須使用實際 common module，不能略過 import");
    assert.ok(pageSource.includes('from "./gifts.js";'), "必須使用實際 gifts module，不能略過 import");
    assert.ok(pageSource.includes('from "./danmaku.js";'), "必須使用實際 danmaku module，不能略過 import");
    assert.ok(pageSource.includes('from "./speech.js";'), "必須使用實際 speech module，不能略過 import");
    assert.ok(pageSource.includes('from "./latency-test.js";'), "必須使用實際 latency-test module，不能略過 import");
    assert.ok(pageSource.includes('from "./viewer-quality.js";'), "必須使用實際 viewer-quality module，不能略過 import");
    if (page === "broadcast") {
      assert.ok(pageSource.includes('from "./studio-effects.js";'), "必須使用實際 studio-effects module，不能略過 import");
      assert.ok(pageSource.includes('from "./thumbnail.js";'), "必須使用實際 thumbnail module，不能略過 import");
    } else {
      assert.ok(pageSource.includes('from "./theater.js";'), "必須使用實際 theater module，不能略過 import");
      assert.ok(pageSource.includes('from "./live-info.js";'), "必須使用實際 live-info module，不能略過 import");
    }
    const source = pageSource.replace('from "./webrtc-common.js";', `from "${commonUrl}";`)
      .replace('from "./gifts.js";', `from "${giftsUrl}";`)
      .replace('from "./danmaku.js";', `from "${danmakuUrl}";`)
      .replace('from "./cohost-layout.js";', `from "${cohostLayoutUrl}";`)
      .replace('from "./speech.js";', `from "${speechUrl}";`)
      .replace('from "./latency-test.js";', `from "${latencyUrl}";`)
      .replace('from "./viewer-quality.js";', `from "${qualityUrl}";`)
      .replace('from "./theater.js";', `from "${theaterUrl}";`)
      .replace('from "./live-info.js";', `from "${liveInfoUrl}";`)
      .replace('from "./thumbnail.js";', `from "${thumbnailUrl}";`)
      .replace('from "./studio-effects.js";', `from "${effectsUrl}";`) + `\n// isolated-test-${++moduleNumber}`;
    await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
    await settle();
    // 多分頁交錯時切換目前頁面自己的 DOM／timer／PeerConnection fake；不把不同頁面的 globals 混在一起。
    // 各頁仍執行實際 production module；run 內的非同步工作須完成後才切換到另一頁。
    const pageGlobals = new Map([...saved.keys()].map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
    const run = async (operation) => {
      const previous = new Map([...saved.keys()].map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
      for (const [name, descriptor] of pageGlobals) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else delete globalThis[name];
      }
      try { return await operation(); }
      finally {
        for (const [name, descriptor] of previous) {
          if (descriptor) Object.defineProperty(globalThis, name, descriptor);
          else delete globalThis[name];
        }
      }
    };
    await body({ elements, socket, handlers, outgoing, connections, timers, windowListeners, audio, markerCanvases, run });
  } finally {
    socket.disconnect();
    await settle();
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  }
}

async function startHost(context, stream) {
  context.handlers.set("broadcast:start", (_payload, ack, socket) => {
    const state = liveState(socket.id);
    socket.server("stream:state", state);
    ack(null, { ok: true, state });
  });
  context.elements.get("start-broadcast").click();
  await settle();
  assert.equal(context.elements.get("local-video").srcObject, stream);
}

// 模擬不同分頁的獨立 controller，以明確的事件交錯驗證資源所有權；不代表真實瀏覽器／影音已驗收。
async function withMediaPages(specifications, body, pages = []) {
  if (!specifications.length) return body(pages);
  const [specification, ...remaining] = specifications;
  return withPage(specification.page, specification.options, async (context) => {
    await withMediaPages(remaining, body, [...pages, context]);
  });
}

test("PR20 雙主播各兩觀眾的實際影音 controller：獨立配對、停止 A 不影響 B、清除各自資源", async () => {
  const streamA = makeStream();
  const streamB = makeStream();
  await withMediaPages([
    { page: "broadcast", options: { channel: "ch-room-a", clientId: "host-a", capture: async () => streamA } },
    { page: "broadcast", options: { channel: "ch-room-b", clientId: "host-b", capture: async () => streamB } },
    ...["a1", "a2", "b1", "b2"].map((viewer) => ({
      page: "watch", options: { channel: viewer.startsWith("a") ? "ch-room-a" : "ch-room-b", clientId: viewer },
    })),
  ], async ([a, b, a1, a2, b1, b2]) => {
    const rooms = [
      { host: a, viewers: [a1, a2], stream: streamA, streamId: "room-a-stream" },
      { host: b, viewers: [b1, b2], stream: streamB, streamId: "room-b-stream" },
    ];
    for (const room of rooms) {
      room.state = liveState(room.host.socket.id, room.streamId);
      room.host.handlers.set("broadcast:start", (_payload, ack, socket) => {
        socket.server("stream:state", room.state);
        ack(null, { ok: true, state: room.state });
      });
      await room.host.run(async () => { room.host.elements.get("start-broadcast").click(); await settle(); });
      for (const [index, viewer] of room.viewers.entries()) {
        const connectionId = `${room.streamId}-viewer-${index}`;
        await viewer.run(async () => {
          viewer.socket.server("stream:state", room.state);
          viewer.socket.server("peer:prepare", { peer_id: room.host.socket.id, stream_id: room.streamId, connection_id: connectionId });
          await settle();
        });
        await room.host.run(async () => {
          room.host.socket.server("viewer:joined", { viewer_id: viewer.socket.id, stream_id: room.streamId, connection_id: connectionId });
          await settle();
        });
        const offer = room.host.outgoing.find((entry) => entry.event === "webrtc:offer" && entry.payload.target_id === viewer.socket.id);
        assert.ok(offer, "每位觀眾都有自己的 offer");
        assert.equal(offer.payload.stream_id, room.streamId);
        await viewer.run(async () => {
          viewer.socket.server("webrtc:offer", { ...offer.payload, sender_id: room.host.socket.id });
          await settle();
          viewer.connections[0].ontrack({ streams: [room.stream], track: room.stream.getVideoTracks()[0] });
          await settle();
        });
        const answer = viewer.outgoing.find((entry) => entry.event === "webrtc:answer");
        assert.equal(answer.payload.target_id, room.host.socket.id);
        assert.equal(answer.payload.connection_id, connectionId);
        await room.host.run(async () => {
          room.host.socket.server("webrtc:answer", { ...answer.payload, sender_id: viewer.socket.id });
          await settle();
        });
        assert.equal(viewer.elements.get("remote-video").srcObject, room.stream);
      }
      assert.equal(room.host.connections.length, 2);
      const expectedTracks = room.stream.getTracks();
      assert.ok(expectedTracks.length > 0, "測試來源必須包含實際 mock tracks");
      for (const peer of room.host.connections) {
        assert.ok(peer.tracks.length > 0, "每位觀眾的 peer 必須呼叫 addTrack，不能只靠測試注入 ontrack");
        assert.equal(peer.tracks.length, expectedTracks.length);
        assert.deepEqual(new Set(peer.tracks.map((entry) => entry.track)), new Set(expectedTracks));
        assert.ok(peer.tracks.every((entry) => entry.stream === room.stream));
      }
      assert.ok(room.host.connections.every((peer) => peer.remoteDescription?.type === "answer"));
    }
    assert.notEqual(a.connections[0], b.connections[0]);
    // A 下播的伺服器事件只送到 A 的分頁；B 的 controller 與 peer 必須保持原狀。
    await a.run(async () => { a.elements.get("stop-broadcast").click(); await settle(); });
    for (const viewer of [a1, a2]) {
      await viewer.run(async () => { viewer.socket.server("stream:state", waitingState); await settle(); });
      assert.equal(viewer.connections[0].closeCount, 1);
      assert.equal(viewer.elements.get("remote-video").srcObject, null);
      assert.equal(viewer.elements.get("channel-offline").hidden, false);
      assert.equal(viewer.timers.size, 0);
    }
    assert.ok(a.connections.every((peer) => peer.closeCount === 1));
    assert.ok(streamA.getTracks().every((track) => track.stopCount === 1));
    assert.equal(a.timers.size, 0);
    assert.ok(b.connections.every((peer) => peer.closeCount === 0));
    assert.ok(streamB.getTracks().every((track) => track.stopCount === 0));
    for (const viewer of [b1, b2]) {
      assert.equal(viewer.connections[0].closeCount, 0);
      assert.equal(viewer.elements.get("remote-video").srcObject, streamB);
      assert.equal(viewer.elements.get("channel-offline").hidden, true);
      assert.equal(viewer.socket.connectCount, 1);
    }
    // B 最後獨立離頁，不能再次釋放已停播 A 的 tracks。
    await b.run(async () => { b.windowListeners.get("pagehide")({ persisted: true }); await settle(); });
    assert.ok(b.connections.every((peer) => peer.closeCount === 1));
    assert.ok(streamB.getTracks().every((track) => track.stopCount === 1));
    assert.ok(streamA.getTracks().every((track) => track.stopCount === 1));
    assert.equal(b.timers.size, 0);
  });
});

test("PR20 配對替換及 BFCache 交錯：舊 track、ICE、連線回呼不能復活舊影音或排入重試", async () => {
  await withPage("watch", { channel: "ch-room-a", state: liveState("host-a", "stream-a") }, async (page) => {
    const { socket, connections, elements, outgoing, timers, windowListeners } = page;
    const oldInfo = { peer_id: "host-a", stream_id: "stream-a", connection_id: "old-pair" };
    socket.server("peer:prepare", oldInfo);
    const oldPeer = connections[0];
    const staleTrack = oldPeer.ontrack;
    const staleState = oldPeer.onconnectionstatechange;
    const staleIce = oldPeer.onicecandidate;
    const oldTimers = [...timers.values()].map((timer) => timer.callback);
    const oldStream = makeStream();
    oldPeer.ontrack({ streams: [oldStream], track: oldStream.getVideoTracks()[0] });
    await settle();
    assert.equal(elements.get("remote-video").srcObject, oldStream);
    windowListeners.get("pagehide")({ persisted: true });
    await settle();
    assert.equal(oldPeer.closeCount, 1);
    assert.equal(oldPeer.ontrack, null);
    assert.equal(oldPeer.onicecandidate, null);
    assert.equal(elements.get("remote-video").srcObject, null);
    assert.equal(timers.size, 0);
    windowListeners.get("pageshow")({ persisted: true });
    windowListeners.get("pageshow")({ persisted: true });
    await settle();
    assert.equal(socket.connectCount, 2, "重複 pageshow 不重複連線");
    socket.server("peer:prepare", { ...oldInfo, connection_id: "current-pair" });
    const currentPeer = connections[1];
    const currentStream = makeStream();
    currentPeer.ontrack({ streams: [currentStream], track: currentStream.getVideoTracks()[0] });
    await settle();
    const pendingTimerCount = timers.size;
    const previousOutgoing = outgoing.length;
    staleTrack({ streams: [oldStream], track: oldStream.getVideoTracks()[0] });
    oldPeer.connectionState = "failed";
    staleState();
    staleIce({ candidate: { candidate: "candidate:old", toJSON() { return { candidate: this.candidate }; } } });
    for (const callback of oldTimers) callback();
    socket.server("webrtc:offer", { sender_id: "host-a", stream_id: "stream-a", connection_id: "old-pair",
      description: { type: "offer", sdp: "v=0\r\nstale" } });
    socket.server("webrtc:ice", { sender_id: "host-a", stream_id: "stream-a", connection_id: "old-pair",
      candidate: { candidate: "candidate:old" } });
    await settle();
    assert.equal(outgoing.length, previousOutgoing, "舊回呼不能送訊號或要求重連");
    assert.equal(timers.size, pendingTimerCount, "舊 timeout 不能替新配對排入重試");
    assert.equal(elements.get("remote-video").srcObject, currentStream);
    assert.equal(currentPeer.remoteDescription, null);
    assert.equal(currentPeer.candidates.length, 0);
    assert.equal(currentPeer.closeCount, 0);
    assert.equal(elements.get("watch-error").textContent, "");
    windowListeners.get("pagehide")({ persisted: true });
    assert.equal(currentPeer.closeCount, 1);
    assert.equal(oldPeer.closeCount, 1);
    assert.equal(timers.size, 0);
  });
});

test("PR20 主播只接受當前觀眾配對的 answer 與 ICE，重配後遲到的離開事件不關閉新 peer", async () => {
  const stream = makeStream();
  await withPage("broadcast", { channel: "ch-room-a", capture: async () => stream }, async (page) => {
    await startHost(page, stream);
    const { socket, connections, outgoing } = page;
    const pair = { viewer_id: "viewer-a1", stream_id: "stream-one", connection_id: "pair-old" };
    socket.server("viewer:joined", pair);
    await settle();
    socket.server("viewer:joined", { ...pair, connection_id: "pair-current" });
    await settle();
    assert.equal(connections.length, 2);
    assert.equal(connections[0].closeCount, 1);
    const peer = connections[1];
    const signal = { sender_id: pair.viewer_id, stream_id: pair.stream_id, connection_id: "pair-current" };
    for (const invalid of [
      { sender_id: "viewer-b1" }, { stream_id: "room-b-stream" }, { connection_id: "pair-old" },
    ]) {
      socket.server("webrtc:answer", { ...signal, ...invalid, description: { type: "answer", sdp: "v=0\r\nwrong" } });
      socket.server("webrtc:ice", { ...signal, ...invalid, candidate: { candidate: "candidate:wrong" } });
    }
    socket.server("viewer:left", pair);
    await settle();
    assert.equal(peer.remoteDescription, null);
    assert.equal(peer.candidates.length, 0);
    assert.equal(peer.closeCount, 0);
    socket.server("webrtc:answer", { ...signal, description: { type: "answer", sdp: "v=0\r\ncurrent" } });
    socket.server("webrtc:ice", { ...signal, candidate: { candidate: "candidate:current" } });
    await settle();
    assert.equal(peer.remoteDescription.sdp, "v=0\r\ncurrent");
    assert.deepEqual(peer.candidates, [{ candidate: "candidate:current" }]);
    assert.equal(outgoing.filter((entry) => entry.event === "webrtc:offer").length, 2);
    socket.server("viewer:left", { ...pair, connection_id: "pair-current" });
    await settle();
    assert.equal(peer.closeCount, 1);
    assert.ok(stream.getTracks().every((track) => track.stopCount === 0), "單位觀眾離開不停止主播擷取");
  });
});

test("PR20 觀眾等待 SDP 時離頁，遲到的完成不送 answer；BFCache 新配對仍可完成", async () => {
  const paused = deferred();
  let shouldPause = true;
  await withPage("watch", {
    channel: "ch-room-a", state: liveState("host-a", "stream-a"),
    beforeRemoteDescription: async () => { if (shouldPause) await paused.promise; },
  }, async ({ socket, connections, outgoing, windowListeners, elements }) => {
    const info = { peer_id: "host-a", stream_id: "stream-a", connection_id: "pair-old" };
    socket.server("peer:prepare", info);
    socket.server("webrtc:offer", { sender_id: info.peer_id, stream_id: info.stream_id, connection_id: info.connection_id,
      description: { type: "offer", sdp: "v=0\r\nold" } });
    await settle();
    windowListeners.get("pagehide")({ persisted: true });
    assert.equal(connections[0].closeCount, 1);
    shouldPause = false;
    windowListeners.get("pageshow")({ persisted: true });
    await settle();
    socket.server("peer:prepare", { ...info, connection_id: "pair-current" });
    socket.server("webrtc:offer", { sender_id: info.peer_id, stream_id: info.stream_id, connection_id: "pair-current",
      description: { type: "offer", sdp: "v=0\r\ncurrent" } });
    await settle();
    paused.resolve();
    await settle();
    const answers = outgoing.filter((entry) => entry.event === "webrtc:answer");
    assert.equal(answers.length, 1);
    assert.equal(answers[0].payload.connection_id, "pair-current");
    assert.equal(connections[1].closeCount, 0);
    assert.equal(elements.get("watch-error").textContent, "");
  });
});

test("主播與觀眾的影音 Socket 綁定各自模板頻道，離頁斷線釋放", async () => {
  for (const page of ["broadcast", "watch"]) {
    await withPage(page, { channel: `ch-${page}-room` }, async ({ socket, windowListeners }) => {
      assert.equal(socket.connectCount, 1);
      windowListeners.get("pagehide")();
      assert.equal(socket.connected, false);
    });
  }
});

test("主播取消未完成 getUserMedia，遲到的 tracks 被停止且不會註冊直播", async () => {
  const capture = deferred();
  const stream = makeStream();
  await withPage("broadcast", { capture: () => capture.promise }, async ({ elements, outgoing }) => {
    elements.get("start-broadcast").click();
    assert.equal(elements.get("stop-broadcast").disabled, false);
    elements.get("stop-broadcast").click();
    await settle();
    capture.resolve(stream);
    await settle();
    assert.ok(stream.getTracks().every((track) => track.stopCount === 1));
    assert.equal(elements.get("local-video").srcObject, null);
    assert.equal(outgoing.some((item) => item.event === "broadcast:start"), false);
    assert.equal(elements.get("start-broadcast").disabled, false);
  });
});

test("start ACK 前抵達的兩位觀眾各收到獨立 offer，停止直播釋放所有資源", async () => {
  const stream = makeStream();
  let startAck;
  await withPage("broadcast", {
    capture: async () => stream,
    handlers: { "broadcast:start": (_payload, ack) => { startAck = ack; } },
  }, async ({ elements, socket, connections, outgoing, timers }) => {
    elements.get("start-broadcast").click();
    await settle();
    assert.equal(typeof startAck, "function");
    const state = liveState(socket.id);
    socket.server("stream:state", state);
    for (const viewer of ["viewer-one", "viewer-two"]) {
      socket.server("viewer:joined", { viewer_id: viewer, stream_id: state.stream_id, connection_id: `${viewer}-connection` });
    }
    assert.equal(connections.length, 0, "主播尚未取得開播 ACK，不應提前送 offer");
    startAck(null, { ok: true, state });
    await settle();
    assert.equal(connections.length, 2);
    assert.notEqual(connections[0], connections[1]);
    const offers = outgoing.filter((item) => item.event === "webrtc:offer");
    assert.deepEqual(offers.map((item) => item.payload.target_id).sort(), ["viewer-one", "viewer-two"]);
    assert.equal(new Set(offers.map((item) => item.payload.connection_id)).size, 2);
    assert.ok(connections.every((connection) => connection.tracks.length === 2));
    elements.get("stop-broadcast").click();
    await settle();
    assert.ok(connections.every((connection) => connection.closeCount === 1));
    assert.ok(stream.getTracks().every((track) => track.stopCount === 1 && track.onended === null));
    assert.equal(elements.get("local-video").srcObject, null);
    assert.equal(timers.size, 0);
    assert.equal(elements.get("start-broadcast").disabled, false);
  });
});

test("主播 signaling 斷線即停止 tracks 與 peer，重新連線不會偷偷重開裝置", async () => {
  const stream = makeStream();
  await withPage("broadcast", { capture: async () => stream }, async (context) => {
    await startHost(context, stream);
    const { elements, socket, connections, timers, outgoing } = context;
    socket.server("viewer:joined", { viewer_id: "viewer", stream_id: "stream-one", connection_id: "connection-one" });
    await settle();
    assert.equal(connections.length, 1);
    socket.disconnect();
    assert.equal(connections[0].closeCount, 1);
    assert.ok(stream.getTracks().every((track) => track.stopCount === 1));
    assert.equal(elements.get("local-video").srcObject, null);
    assert.equal(timers.size, 0);
    socket.state = waitingState;
    socket.connect();
    await settle();
    assert.equal(outgoing.filter((item) => item.event === "broadcast:start").length, 1);
    assert.equal(elements.get("start-broadcast").disabled, false);
  });
});

test("觀眾自動播放被拒絕時顯示按鈕，點擊後明確解除靜音並播放", async () => {
  let blocked = true;
  await withPage("watch", {
    state: liveState(),
    play: () => blocked ? Promise.reject(new Error("test-only autoplay blocked")) : Promise.resolve(),
  }, async ({ elements, socket, connections }) => {
    socket.server("peer:prepare", { peer_id: "host", stream_id: "stream-one", connection_id: "connection-one" });
    const video = elements.get("remote-video");
    const stream = makeStream();
    video.muted = true;
    connections[0].ontrack({ streams: [stream], track: stream.getVideoTracks()[0] });
    await settle();
    assert.equal(video.srcObject, stream);
    assert.equal(elements.get("play-media").hidden, false);
    blocked = false;
    elements.get("play-media").click();
    await settle();
    assert.equal(video.muted, false);
    assert.equal(elements.get("play-media").hidden, true);
    assert.equal(video.playCount, 2);
    assert.match(elements.get("watch-status").textContent, /正在播放/);
  });
});

test("重連後舊 join/retry ACK 失敗，不覆寫新連線錯誤與 retry 狀態", async () => {
  const joins = [];
  const retries = [];
  await withPage("watch", {
    state: liveState(),
    handlers: {
      "viewer:join": (_payload, ack) => joins.push(ack),
      "viewer:retry": (_payload, ack) => retries.push(ack),
    },
  }, async ({ elements, socket }) => {
    assert.equal(joins.length, 1);
    elements.get("retry-watch").click();
    await settle();
    assert.equal(retries.length, 1);
    socket.disconnect();
    socket.connect();
    await settle();
    assert.equal(joins.length, 2);
    joins[1](null, { ok: true });
    await settle();
    elements.get("retry-watch").click();
    await settle();
    assert.equal(retries.length, 2);
    assert.equal(elements.get("retry-watch").disabled, true);
    joins[0](new Error("test-only old join timeout"));
    retries[0](new Error("test-only old retry timeout"));
    await settle();
    assert.equal(elements.get("watch-error").textContent, "");
    assert.equal(elements.get("retry-watch").disabled, true, "舊 finally 不能清除新 retry 中狀態");
    retries[1](null, { ok: true });
    await settle();
    assert.equal(elements.get("retry-watch").disabled, false);
  });
});

test("直播 stream 換代清理舊 peer，忽略舊 offer 並接受新配對", async () => {
  await withPage("watch", { state: liveState() }, async ({ socket, connections, elements, outgoing }) => {
    socket.server("peer:prepare", { peer_id: "host", stream_id: "stream-one", connection_id: "old-connection" });
    assert.equal(connections.length, 1);
    socket.server("stream:state", liveState("new-host", "stream-two"));
    assert.equal(connections[0].closeCount, 1);
    assert.equal(elements.get("remote-video").srcObject, null);
    socket.server("webrtc:offer", {
      sender_id: "host", stream_id: "stream-one", connection_id: "old-connection",
      description: { type: "offer", sdp: "v=0\r\nold" },
    });
    await settle();
    assert.equal(outgoing.some((item) => item.event === "webrtc:answer"), false);
    socket.server("peer:prepare", { peer_id: "new-host", stream_id: "stream-two", connection_id: "new-connection" });
    socket.server("webrtc:offer", {
      sender_id: "new-host", stream_id: "stream-two", connection_id: "new-connection",
      description: { type: "offer", sdp: "v=0\r\nnew" },
    });
    await settle();
    assert.equal(connections.length, 2);
    assert.equal(connections[1].closeCount, 0);
    const answers = outgoing.filter((item) => item.event === "webrtc:answer");
    assert.equal(answers.length, 1);
    assert.equal(answers[0].payload.target_id, "new-host");
    assert.equal(answers[0].payload.connection_id, "new-connection");
    assert.equal(answers[0].payload.stream_id, "stream-two");
  });
});

test("主播先要求 720p／30fps 與回音消除；鏡頭不支援時改用瀏覽器預設仍可開播", async () => {
  const stream = makeStream();
  const requests = [];
  await withPage("broadcast", {
    capture: async (constraints) => {
      requests.push(constraints);
      if (requests.length === 1) throw Object.assign(new Error("test-only overconstrained"), { name: "OverconstrainedError" });
      return stream;
    },
  }, async (context) => {
    await startHost(context, stream);
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[0].video, { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30, max: 30 } });
    assert.equal(requests[0].audio.echoCancellation, true);
    assert.equal(requests[0].audio.noiseSuppression, true);
    assert.deepEqual(requests[1], { video: true, audio: true });
    assert.equal(context.outgoing.filter((item) => item.event === "broadcast:start").length, 1);
    assert.match(context.elements.get("broadcast-status").textContent, /直播中.*已改用瀏覽器預設/);
    assert.equal(context.elements.get("broadcast-error").textContent, "");
  });
});

test("主播拒絕鏡頭權限時不重試，顯示原本的權限錯誤", async () => {
  const requests = [];
  await withPage("broadcast", {
    capture: async (constraints) => {
      requests.push(constraints);
      throw Object.assign(new Error("test-only denied"), { name: "NotAllowedError" });
    },
  }, async ({ elements, outgoing }) => {
    elements.get("start-broadcast").click();
    await settle();
    assert.equal(requests.length, 1);
    assert.match(elements.get("broadcast-error").textContent, /權限被拒絕/);
    assert.equal(outgoing.some((item) => item.event === "broadcast:start"), false);
    assert.equal(elements.get("start-broadcast").disabled, false);
  });
});

test("每位觀眾的影像 sender 依觀眾數平分位元率並保持影格率，觀眾離開後重新分配", async () => {
  const stream = makeStream({
    video: { width: 1280, height: 720, frameRate: 30 },
    audio: { echoCancellation: true, noiseSuppression: true },
  });
  await withPage("broadcast", { capture: async () => stream }, async (context) => {
    await startHost(context, stream);
    const { elements, socket, connections } = context;
    const quality = elements.get("broadcast-quality");
    assert.equal(quality.textContent, "擷取：1280×720・30 fps・回音消除 開・降噪 開；每位觀眾影像上限 2.50 Mbps");
    for (const viewer of ["viewer-one", "viewer-two", "viewer-three"]) {
      socket.server("viewer:joined", { viewer_id: viewer, stream_id: "stream-one", connection_id: `${viewer}-connection` });
    }
    await settle();
    assert.equal(connections.length, 3);
    for (const connection of connections) {
      const latest = videoSender(connection).applied.at(-1);
      assert.equal(latest.encodings[0].maxBitrate, 2_000_000, "三位觀眾平分 6 Mbps 預算");
      assert.equal(latest.degradationPreference, "maintain-framerate");
      assert.equal(audioSender(connection).applied.length, 0, "聲音 sender 不設定上限");
    }
    assert.match(quality.textContent, /每位觀眾影像上限 2\.00 Mbps$/);
    socket.server("viewer:left", { viewer_id: "viewer-three", connection_id: "viewer-three-connection" });
    await settle();
    assert.equal(connections[2].closeCount, 1);
    for (const connection of connections.slice(0, 2)) {
      assert.equal(videoSender(connection).applied.at(-1).encodings[0].maxBitrate, 2_500_000);
    }
    assert.match(quality.textContent, /每位觀眾影像上限 2\.50 Mbps$/);
    elements.get("stop-broadcast").click();
    await settle();
    assert.match(quality.textContent, /^尚未擷取影音/);
  });
});

test("瀏覽器拒絕位元率設定時，主播頁顯示未套用且仍正常送出 offer", async () => {
  const stream = makeStream();
  await withPage("broadcast", { capture: async () => stream }, async (context) => {
    await startHost(context, stream);
    const { elements, socket, connections, outgoing } = context;
    socket.server("viewer:joined", { viewer_id: "viewer", stream_id: "stream-one", connection_id: "connection-one" });
    // 在佇列中的 setParameters 執行前，讓這個 sender 拒絕所有設定。
    videoSender(connections[0]).setParameters = async () => { throw new Error("test-only rejected parameters"); };
    await settle();
    assert.equal(outgoing.filter((item) => item.event === "webrtc:offer").length, 1);
    assert.match(elements.get("broadcast-quality").textContent, /位元率上限未套用/);
    assert.equal(elements.get("broadcast-error").textContent, "");
  });
});

test("觀眾每秒以 getStats 顯示估計延遲等數據，設定 jitterBufferTarget，停播後重設", async () => {
  const reports = [
    playbackReport({ timestamp: 1000, videoBytes: 100_000, audioBytes: 4_000, videoDelay: 1.5, videoEmitted: 30,
      audioDelay: 1920, audioEmitted: 48_000, rtt: 0.04 }),
    playbackReport({ timestamp: 2000, videoBytes: 350_000, audioBytes: 10_000, videoDelay: 3.3, videoEmitted: 60,
      audioDelay: 3360, audioEmitted: 96_000, rtt: 0.03 }),
  ];
  let reads = 0;
  await withPage("watch", {
    state: liveState(),
    getStats: async () => reports[Math.min(reads++, reports.length - 1)],
  }, async ({ elements, socket, connections, timers }) => {
    const text = (id) => elements.get(id).textContent;
    const statsTimers = () => [...timers].filter(([, timer]) => timer.delay === 1000);
    async function tick() {
      const [[id, timer]] = statsTimers();
      timers.delete(id);
      await timer.callback();
      await settle();
    }
    socket.server("peer:prepare", { peer_id: "host", stream_id: "stream-one", connection_id: "connection-one" });
    assert.equal(statsTimers().length, 1);
    const stream = makeStream();
    const receiver = { jitterBufferTarget: null };
    connections[0].ontrack({ streams: [stream], track: stream.getVideoTracks()[0], receiver });
    await settle();
    assert.equal(receiver.jitterBufferTarget, 0);
    assert.match(text("stat-buffer-target"), /已設為 0 ms/);

    await tick();
    assert.equal(text("stat-latency"), "約 70 ms（RTT/2 20＋緩衝 50）");
    assert.equal(text("stat-resolution"), "1280×720");
    assert.equal(text("stat-fps"), "30 fps");
    assert.equal(text("stat-bitrate"), "—", "第一筆沒有前一筆可比較");
    assert.equal(text("stat-route"), "直連（host↔srflx，UDP）");
    assert.equal(statsTimers().length, 1, "讀完後才排下一次");

    await tick();
    assert.equal(text("stat-latency"), "約 75 ms（RTT/2 15＋緩衝 60）");
    assert.equal(text("stat-bitrate"), "2.05 Mbps");

    socket.server("stream:state", waitingState);
    for (const id of ["stat-latency", "stat-resolution", "stat-fps", "stat-bitrate", "stat-route"]) {
      assert.equal(text(id), "—", `${id} 停播後要重設`);
    }
    assert.match(text("stat-buffer-target"), /等待影音軌道/);
    assert.equal(statsTimers().length, 0);
  });
});

test("觀眾瀏覽器不支援 jitterBufferTarget 時照常播放並顯示使用預設", async () => {
  await withPage("watch", { state: liveState() }, async ({ elements, socket, connections }) => {
    socket.server("peer:prepare", { peer_id: "host", stream_id: "stream-one", connection_id: "connection-one" });
    const stream = makeStream();
    connections[0].ontrack({ streams: [stream], track: stream.getVideoTracks()[0], receiver: {} });
    await settle();
    assert.equal(elements.get("remote-video").srcObject, stream);
    assert.match(elements.get("stat-buffer-target").textContent, /不支援，使用預設緩衝/);
  });
});

const reactionTimers = (timers) => [...timers].filter(([, timer]) => timer.delay === 2000);

test("觀眾表情按鈕只在直播中啟用，按下只送代號且不等 ACK", async () => {
  await withPage("watch", {}, async ({ elements, socket, outgoing }) => {
    const buttons = ["heart", "laugh", "clap", "wow"].map((code) => elements.get(`reaction-${code}`));
    const sent = () => outgoing.filter((item) => item.event === "reaction:send");
    assert.ok(buttons.every((button) => button.disabled), "未開播時停用");
    buttons[0].click();
    assert.equal(sent().length, 0);
    socket.server("stream:state", liveState());
    assert.ok(buttons.every((button) => !button.disabled), "開播後啟用");
    for (const button of buttons) button.click();
    assert.deepEqual(sent().map((item) => item.payload), [
      { reaction: "heart" }, { reaction: "laugh" }, { reaction: "clap" }, { reaction: "wow" },
    ]);
    assert.ok(sent().every((item) => item.ack === undefined), "表情不使用 ACK，避免 7 秒逾時與錯誤提示");
    assert.equal(elements.get("reaction-layer").children.length, 0, "自己的表情等伺服器廣播回來才顯示");
    socket.server("stream:state", waitingState);
    assert.ok(buttons.every((button) => button.disabled), "停播後停用");
    socket.server("stream:state", liveState());
    socket.disconnect();
    assert.ok(buttons.every((button) => button.disabled), "斷線時停用");
  });
});

test("觀眾頁收到 reaction:show 在影片上顯示，數量有上限，停播立即清除", async () => {
  await withPage("watch", { state: liveState() }, async ({ elements, socket, timers }) => {
    const layer = elements.get("reaction-layer");
    socket.server("reaction:show", { reaction: "clap" });
    socket.server("reaction:show", { reaction: "not-a-reaction" });
    socket.server("reaction:show", null);
    assert.deepEqual(layer.children.map((node) => node.textContent), ["👏"]);
    assert.equal(layer.children[0].className, "reaction");
    assert.equal(reactionTimers(timers).length, 1);
    for (let index = 0; index < 30; index += 1) socket.server("reaction:show", { reaction: "heart" });
    assert.equal(layer.children.length, 20, "同時最多顯示 20 個");
    assert.equal(reactionTimers(timers).length, 20);
    socket.server("stream:state", waitingState);
    assert.equal(layer.children.length, 0);
    assert.equal(reactionTimers(timers).length, 0);
    socket.server("reaction:show", { reaction: "heart" });
    assert.equal(layer.children.length, 0, "沒在直播時忽略遲到的表情");
  });
});

test("主播預覽只在自己直播時顯示表情，到期移除，停播時清除且不留計時器", async () => {
  const stream = makeStream();
  await withPage("broadcast", { capture: async () => stream }, async (context) => {
    const { elements, socket, timers } = context;
    const layer = elements.get("reaction-layer");
    socket.server("reaction:show", { reaction: "heart" });
    assert.equal(layer.children.length, 0, "尚未開播不顯示");
    await startHost(context, stream);
    socket.server("reaction:show", { reaction: "heart" });
    socket.server("reaction:show", { reaction: "wow" });
    assert.deepEqual(layer.children.map((node) => node.textContent), ["❤️", "😮"]);
    const [[id, timer]] = reactionTimers(timers);
    timers.delete(id);
    timer.callback();
    assert.deepEqual(layer.children.map((node) => node.textContent), ["😮"]);
    elements.get("stop-broadcast").click();
    await settle();
    assert.equal(layer.children.length, 0);
    assert.equal(timers.size, 0);
  });
});

// ===== 禮物斗內 =====
const giftCatalog = [
  { code: "rose", name: "玫瑰", emoji: "🌹", price: 10 },
  { code: "cake", name: "蛋糕", emoji: "🍰", price: 50 },
  { code: "rocket", name: "火箭", emoji: "🚀", price: 200 },
  { code: "crown", name: "皇冠", emoji: "👑", price: 500 },
];
const emptyBoard = (streamId = null) => ({ stream_id: streamId, version: 0, entries: [] });
function giftSync({ balance = 1000, leaderboard = emptyBoard(), calls } = {}) {
  return (_payload, ack) => {
    if (calls) calls.push(_payload);
    ack(null, { ok: true, catalog: giftCatalog, balance, leaderboard });
  };
}
const giftButtons = (elements) => Object.fromEntries(
  elements.get("gift-bar").children.map((button) => [button.dataset.gift, button]),
);
// 禮物特效的計時器：giftShow 是火箭（200 點），沒人排隊時停留 3.5 秒。
const giftTimers = (timers) => [...timers].filter(([, timer]) => timer.delay === 3500);
// 特效的結構：[emoji, body[送禮者, 動作, 次數]]。
const alertText = (layer) => layer.children.map((alert) => {
  const [emoji, body] = alert.children;
  return [emoji.textContent, ...body.children.slice(0, 2).map((part) => part.textContent)].join("|");
});
const giftShow = (streamId, sender = "觀眾甲") => ({
  id: 1, stream_id: streamId, sender, gift: giftCatalog[2], created_at: "2026-11-11T00:00:00.000+00:00",
});

test("觀眾頁依伺服器目錄產生禮物按鈕；訪客與未開播停用，直播中依餘額啟用", async () => {
  await withPage("watch", { handlers: { "gift:sync": giftSync({ balance: null }) } }, async ({ elements, socket }) => {
    const buttons = giftButtons(elements);
    assert.deepEqual(Object.keys(buttons), ["rose", "cake", "rocket", "crown"]);
    assert.deepEqual(buttons.rocket.children.map((part) => part.textContent), ["🚀", "火箭・NT$200"]);
    assert.equal(buttons.rocket.attributes.get("aria-label"), "送出火箭（NT$200）");
    socket.server("stream:state", liveState());
    assert.ok(Object.values(buttons).every((button) => button.disabled), "訪客不能送禮");
    assert.equal(elements.get("gift-balance").textContent, "—");
    assert.match(elements.get("gift-hint").textContent, /登入後才能送禮/);
  });
  await withPage("watch", { handlers: { "gift:sync": giftSync({ balance: 300 }) } }, async ({ elements, socket }) => {
    const buttons = giftButtons(elements);
    assert.ok(Object.values(buttons).every((button) => button.disabled), "未開播停用");
    assert.match(elements.get("gift-hint").textContent, /直播開始後/);
    socket.server("stream:state", liveState());
    assert.equal(elements.get("gift-balance").textContent, "NT$300");
    assert.deepEqual(Object.values(buttons).map((button) => button.disabled), [false, false, false, true]);
    socket.disconnect();
    assert.ok(Object.values(buttons).every((button) => button.disabled), "斷線停用");
  });
});

test("送禮只送禮物代號，送出中停用所有按鈕避免重複扣點，ACK 後以伺服器餘額更新", async () => {
  const acks = [];
  await withPage("watch", {
    state: liveState(),
    handlers: { "gift:sync": giftSync(), "gift:send": (_payload, ack) => acks.push(ack) },
  }, async ({ elements, outgoing }) => {
    const buttons = giftButtons(elements);
    buttons.rocket.click();
    buttons.rose.click();
    const sent = outgoing.filter((item) => item.event === "gift:send");
    assert.equal(sent.length, 1);
    assert.deepEqual({ ...sent[0].payload }, { gift: "rocket" }, "不送價格或數量");
    assert.ok(Object.values(buttons).every((button) => button.disabled));
    assert.match(elements.get("gift-hint").textContent, /正在送出/);
    acks[0](null, { ok: true, balance: 800, gift: giftShow("stream-one") });
    await settle();
    assert.equal(elements.get("gift-balance").textContent, "NT$800");
    assert.deepEqual(Object.values(buttons).map((button) => button.disabled), [false, false, false, false]);
    assert.equal(elements.get("gift-error").textContent, "");
  });
});

test("伺服器拒絕送禮時顯示原因並採用伺服器回報的餘額；登入失效改回訪客", async () => {
  await withPage("watch", {
    state: liveState(),
    handlers: {
      "gift:sync": giftSync(),
      "gift:send": (_payload, ack) => ack(null, {
        ok: false, code: "INSUFFICIENT_POINTS", error: "點數不足，無法送出這個禮物。", balance: 5,
      }),
    },
  }, async ({ elements }) => {
    giftButtons(elements).crown.click();
    await settle();
    assert.equal(elements.get("gift-error").textContent, "點數不足，無法送出這個禮物。");
    assert.equal(elements.get("gift-balance").textContent, "NT$5");
    assert.ok(Object.values(giftButtons(elements)).every((button) => button.disabled));
  });
  await withPage("watch", {
    state: liveState(),
    handlers: {
      "gift:sync": giftSync(),
      "gift:send": (_payload, ack) => ack(null, { ok: false, code: "AUTH_REQUIRED", error: "登入已失效，請重新登入後送禮。" }),
    },
  }, async ({ elements }) => {
    giftButtons(elements).rose.click();
    await settle();
    assert.equal(elements.get("gift-error").textContent, "登入已失效，請重新登入後送禮。");
    assert.equal(elements.get("gift-balance").textContent, "—");
    assert.match(elements.get("gift-hint").textContent, /登入後才能送禮/);
  });
});

test("送禮 ACK 逾時提示可能已扣點，並重新向伺服器讀取餘額", async () => {
  const syncs = [];
  let balance = 1000;
  await withPage("watch", {
    state: liveState(),
    handlers: {
      "gift:sync": (payload, ack) => giftSync({ balance, calls: syncs })(payload, ack),
      "gift:send": (_payload, ack) => { balance = 800; ack(new Error("test-only timeout")); },
    },
  }, async ({ elements }) => {
    assert.equal(syncs.length, 1);
    giftButtons(elements).rocket.click();
    await settle();
    assert.match(elements.get("gift-error").textContent, /款項可能已扣除/);
    assert.equal(syncs.length, 2);
    assert.equal(elements.get("gift-balance").textContent, "NT$800");
  });
});

test("觀眾頁只顯示本場禮物動畫與排行榜，舊版排行榜不覆蓋，換場或停播時清除", async () => {
  const board = {
    stream_id: "stream-one", version: 3, entries: [{ rank: 1, username: "甲", total: 200 }],
  };
  await withPage("watch", {
    state: liveState(), handlers: { "gift:sync": giftSync({ leaderboard: board }) },
  }, async ({ elements, socket, timers }) => {
    const layer = elements.get("gift-layer");
    const list = elements.get("gift-leaderboard");
    const names = () => list.children.map((item) => item.children[0].textContent);
    assert.deepEqual(names(), ["甲"]);
    socket.server("gift:show", giftShow("stream-two"));
    assert.equal(layer.children.length, 0, "其他場次的禮物不顯示");
    socket.server("gift:show", { ...giftShow("stream-one", "<b>乙</b>"), color: "#4ade80" });
    assert.deepEqual(alertText(layer), ["🚀|<b>乙</b>|送了 火箭"]);
    assert.equal(layer.children[0].children[1].children[0].style.color, "#4ade80", "送禮者名字用帳號顏色");
    assert.equal(giftTimers(timers).length, 1);
    socket.server("gift:leaderboard", { stream_id: "stream-one", version: 2, entries: [] });
    assert.deepEqual(names(), ["甲"], "較舊的排行榜被略過");
    socket.server("gift:leaderboard", { stream_id: "stream-one", version: 4, entries: [
      { rank: 1, username: "<b>乙</b>", total: 400 }, { rank: 2, username: "甲", total: 200 },
    ] });
    assert.deepEqual(names(), ["<b>乙</b>", "甲"]);
    socket.server("stream:state", liveState("host", "stream-two"));
    assert.equal(layer.children.length, 0);
    assert.equal(giftTimers(timers).length, 0);
    assert.equal(list.children.length, 0);
    assert.match(elements.get("gift-leaderboard-empty").textContent, /本場還沒有人送禮/);
    socket.server("stream:state", waitingState);
    assert.equal(elements.get("gift-leaderboard-empty").textContent, "開播後顯示本場排行榜。");
    socket.server("gift:show", giftShow("stream-two"));
    assert.equal(layer.children.length, 0, "停播後忽略遲到的禮物");
  });
});

test("主播預覽只顯示送給自己這一場的禮物與排行榜，停播時清除且不留計時器", async () => {
  const stream = makeStream();
  await withPage("broadcast", { capture: async () => stream }, async (context) => {
    const { elements, socket, timers } = context;
    const layer = elements.get("gift-layer");
    const list = elements.get("gift-leaderboard");
    socket.server("gift:show", giftShow("stream-one"));
    assert.equal(layer.children.length, 0, "尚未開播不顯示");
    await startHost(context, stream);
    assert.match(elements.get("gift-leaderboard-empty").textContent, /本場還沒有人送禮/);
    socket.server("gift:show", giftShow("stream-other"));
    socket.server("gift:show", giftShow("stream-one"));
    assert.equal(layer.children.length, 1);
    socket.server("gift:leaderboard", { stream_id: "stream-one", version: 1, entries: [{ rank: 1, username: "觀眾甲", total: 200 }] });
    assert.equal(list.children.length, 1);
    elements.get("stop-broadcast").click();
    await settle();
    assert.equal(layer.children.length, 0);
    assert.equal(list.children.length, 0);
    assert.equal(elements.get("gift-leaderboard-empty").textContent, "開播後顯示本場排行榜。");
    assert.equal(timers.size, 0);
  });
});

// ===== 每日領點、斗內留言、語音與主播大卡片 =====
const dailyState = (claimed, extra = {}) => ({ date: "2026-11-11", amount: 500, claimed, reset_in: 3600, ...extra });
function pointsSync({ balance = 1000, daily = dailyState(false), calls } = {}) {
  return (payload, ack) => {
    calls?.push(payload);
    ack(null, { ok: true, catalog: giftCatalog, balance, leaderboard: emptyBoard(), daily: balance === null ? null : daily });
  };
}

class FakeUtterance {
  constructor(text) { this.text = text; this.lang = ""; this.onend = null; this.onerror = null; }
}

function fakeSynth() {
  return {
    spoken: [], cancelCount: 0,
    speak(utterance) { this.spoken.push(utterance); },
    cancel() { this.cancelCount += 1; },
    getVoices() { return []; },
    finish() { this.spoken.at(-1).onend?.({}); },
    fail(error) { this.spoken.at(-1).onerror?.({ error }); },
  };
}

const cardParts = (stage) => {
  const [card] = stage.children;
  return [card.children[0].textContent, ...card.children[1].children.map((part) => part.textContent)];
};

test("每日領點：訪客隱藏；可領時只送事件，成功後採用伺服器餘額並停用為「明天再來」，台灣午夜重新同步", async () => {
  await withPage("watch", { handlers: { "gift:sync": pointsSync({ balance: null }) } }, async ({ elements }) => {
    assert.equal(elements.get("daily-claim").hidden, true, "訪客看不到領點按鈕");
  });
  const acks = [];
  const syncs = [];
  let daily = dailyState(false);
  let balance = 1000;
  await withPage("watch", {
    handlers: {
      "gift:sync": (payload, ack) => pointsSync({ balance, daily, calls: syncs })(payload, ack),
      "points:claim": (_payload, ack) => acks.push(ack),
    },
  }, async ({ elements, outgoing, timers }) => {
    const claim = elements.get("daily-claim");
    // 不需要直播中也能領。
    assert.equal(claim.hidden, false);
    assert.equal(claim.disabled, false);
    assert.equal(claim.textContent, "每日領 NT$500");
    claim.click();
    claim.click();
    const sent = outgoing.filter((item) => item.event === "points:claim");
    assert.equal(sent.length, 1, "送出中不重複送");
    assert.deepEqual({ ...sent[0].payload }, {}, "不送點數或日期");
    assert.equal(claim.textContent, "領取中…");
    assert.equal(claim.disabled, true);
    balance = 1500;
    daily = dailyState(true, { reset_in: 120 });
    acks[0](null, { ok: true, balance: 1500, amount: 500, daily });
    await settle();
    assert.equal(elements.get("gift-balance").textContent, "NT$1,500");
    assert.equal(claim.textContent, "明天再來");
    assert.equal(claim.disabled, true);
    const reset = [...timers].find(([, timer]) => timer.delay === 121000);
    assert.ok(reset, "排程到台灣午夜後 1 秒重新同步");
    // 過了午夜：伺服器回報今天還沒領，按鈕恢復。
    daily = dailyState(false);
    timers.delete(reset[0]);
    reset[1].callback();
    await settle();
    assert.equal(syncs.length, 2);
    assert.equal(claim.textContent, "每日領 NT$500");
    assert.equal(claim.disabled, false);
  });
});

test("每日領點：伺服器回報已領時直接停用；另一分頁先領時顯示原因並採用伺服器餘額", async () => {
  await withPage("watch", { handlers: { "gift:sync": pointsSync({ daily: dailyState(true) }) } }, async ({ elements }) => {
    const claim = elements.get("daily-claim");
    assert.equal(claim.hidden, false);
    assert.equal(claim.disabled, true);
    assert.equal(claim.textContent, "明天再來");
  });
  await withPage("watch", {
    handlers: {
      "gift:sync": pointsSync(),
      "points:claim": (_payload, ack) => ack(null, {
        ok: false, code: "ALREADY_CLAIMED", error: "今天已經領過點數，明天再來。", balance: 1500, daily: dailyState(true),
      }),
    },
  }, async ({ elements }) => {
    const claim = elements.get("daily-claim");
    claim.click();
    await settle();
    assert.equal(elements.get("gift-error").textContent, "今天已經領過點數，明天再來。");
    assert.equal(elements.get("gift-balance").textContent, "NT$1,500");
    assert.equal(claim.textContent, "明天再來");
    assert.equal(claim.disabled, true);
  });
});

test("斗內留言隨禮物送出；超過 50 字停用禮物並提示；成功後清空，失敗時保留", async () => {
  const acks = [];
  await withPage("watch", {
    state: liveState(), handlers: { "gift:sync": giftSync(), "gift:send": (_payload, ack) => acks.push(ack) },
  }, async ({ elements, outgoing }) => {
    const input = elements.get("gift-message");
    const count = elements.get("gift-message-count");
    const buttons = giftButtons(elements);
    assert.equal(input.disabled, false);
    input.type("字".repeat(51));
    assert.equal(count.textContent, "51 / 50 字");
    assert.ok(count.classes.has("over-limit"));
    assert.ok(Object.values(buttons).every((button) => button.disabled));
    assert.match(elements.get("gift-error").textContent, /最多 50 字/);
    assert.match(elements.get("gift-hint").textContent, /最多 50 字/);
    input.type("  加油😀  ");
    assert.equal(count.textContent, "3 / 50 字");
    assert.ok(!count.classes.has("over-limit"));
    assert.equal(elements.get("gift-error").textContent, "");
    buttons.rose.click();
    const sent = () => outgoing.filter((item) => item.event === "gift:send");
    assert.deepEqual({ ...sent()[0].payload }, { gift: "rose", message: "加油😀" });
    assert.equal(input.disabled, true, "送出中鎖住留言");
    acks[0](null, { ok: true, balance: 990, gift: { ...giftShow("stream-one"), message: "加油😀" } });
    await settle();
    assert.equal(input.value, "");
    assert.equal(count.textContent, "0 / 50 字");
    assert.equal(input.disabled, false);
    buttons.rose.click();
    assert.deepEqual({ ...sent()[1].payload }, { gift: "rose" }, "沒有留言時不送 message");
  });
  await withPage("watch", { handlers: { "gift:sync": giftSync({ balance: null }) } }, async ({ elements }) => {
    assert.equal(elements.get("gift-message").disabled, true, "訪客不能輸入留言");
  });
  await withPage("watch", {
    state: liveState(),
    handlers: {
      "gift:sync": giftSync(),
      "gift:send": (_payload, ack) => ack(null, { ok: false, code: "INVALID_MESSAGE", error: "斗內留言不可包含空字元。" }),
    },
  }, async ({ elements }) => {
    elements.get("gift-message").type("保留這段");
    giftButtons(elements).rose.click();
    await settle();
    assert.equal(elements.get("gift-message").value, "保留這段");
    assert.equal(elements.get("gift-error").textContent, "斗內留言不可包含空字元。");
  });
});

test("觀眾頁以 zh-TW 語音念出本場禮物與留言；被瀏覽器擋下時顯示提示，點一下後開始念；開關偏好存在 localStorage", async () => {
  const synth = fakeSynth();
  const storage = fakeStorage();
  await withPage("watch", {
    state: liveState(), speech: { synth, Utterance: FakeUtterance }, localStorage: storage,
  }, async ({ elements, socket, windowListeners }) => {
    const toggle = elements.get("tts-toggle");
    const unlock = elements.get("tts-unlock");
    assert.equal(toggle.textContent, "語音：開");
    assert.equal(toggle.attributes.get("aria-pressed"), "true");
    assert.equal(unlock.hidden, true);
    socket.server("gift:show", { ...giftShow("stream-two"), message: "別場" });
    assert.equal(synth.spoken.length, 0, "其他場次不念");
    socket.server("gift:show", { ...giftShow("stream-one", "<b>乙</b>"), message: "加油" });
    assert.equal(synth.spoken[0].text, "<b>乙</b>送了火箭，新台幣 200 元：加油");
    assert.equal(synth.spoken[0].lang, "zh-TW");
    synth.fail("not-allowed");
    assert.equal(unlock.hidden, false, "顯示「點一下啟用語音」");
    windowListeners.get("click")({ type: "click" });
    assert.equal(unlock.hidden, true);
    assert.equal(synth.spoken.length, 2);
    assert.equal(synth.spoken[1].text, "<b>乙</b>送了火箭，新台幣 200 元：加油");
    synth.finish();
    const cancels = synth.cancelCount;
    toggle.click();
    assert.equal(toggle.textContent, "語音：關");
    assert.equal(toggle.attributes.get("aria-pressed"), "false");
    assert.equal(storage.values.get("streamtogether.tts"), "off");
    assert.equal(synth.cancelCount, cancels + 1, "關閉時停止正在念的語音");
    socket.server("gift:show", giftShow("stream-one"));
    assert.equal(synth.spoken.length, 2, "關閉後不念");
  });
  // 重新整理後沿用關閉的偏好；不支援語音的瀏覽器停用開關並說明。
  await withPage("watch", {
    state: liveState(), speech: { synth: fakeSynth(), Utterance: FakeUtterance }, localStorage: storage,
  }, async ({ elements }) => {
    assert.equal(elements.get("tts-toggle").textContent, "語音：關");
  });
  await withPage("watch", { state: liveState() }, async ({ elements }) => {
    assert.equal(elements.get("tts-toggle").textContent, "語音：不支援");
    assert.equal(elements.get("tts-toggle").disabled, true);
  });
});

test("主播頁把本場禮物放大成卡片並念出；越貴停留越久，多則排隊，停播清除且不留計時器", async () => {
  const stream = makeStream();
  const synth = fakeSynth();
  const storage = fakeStorage();
  await withPage("broadcast", {
    capture: async () => stream, speech: { synth, Utterance: FakeUtterance }, localStorage: storage,
  }, async (context) => {
    const { elements, socket, timers } = context;
    const stage = elements.get("superchat-stage");
    const empty = elements.get("superchat-empty");
    const queueNote = elements.get("superchat-queue");
    socket.server("gift:show", { ...giftShow("stream-one"), message: "太早" });
    assert.equal(stage.children.length, 0, "尚未開播不顯示");
    assert.equal(synth.spoken.length, 0);
    await startHost(context, stream);
    socket.server("gift:show", { ...giftShow("stream-one", "觀眾甲"), gift: giftCatalog[0], message: "<b>第一則</b>" });
    socket.server("gift:show", { ...giftShow("stream-one", "觀眾乙"), gift: giftCatalog[3], message: null });
    socket.server("gift:show", { ...giftShow("stream-other"), message: "別場" });
    assert.deepEqual(cardParts(stage), ["🌹", "觀眾甲", "送了 玫瑰・NT$10", "<b>第一則</b>"]);
    assert.equal(empty.hidden, true);
    assert.equal(queueNote.hidden, false);
    assert.equal(queueNote.textContent, "還有 1 則排隊");
    assert.equal(synth.spoken[0].text, "觀眾甲送了玫瑰，新台幣 10 元：<b>第一則</b>");
    synth.finish();
    assert.equal(synth.spoken[1].text, "觀眾乙送了皇冠，新台幣 500 元");
    const [[roseId, rose]] = [...timers].filter(([, timer]) => timer.delay === 5000);
    timers.delete(roseId);
    rose.callback();
    assert.deepEqual(cardParts(stage), ["👑", "觀眾乙", "送了 皇冠・NT$500"]);
    assert.equal([...timers].filter(([, timer]) => timer.delay === 20000).length, 1, "皇冠停留 20 秒");
    assert.equal(queueNote.hidden, true);
    // 主播頁語音偏好與觀眾頁分開記住。
    elements.get("tts-toggle").click();
    assert.equal(storage.values.get("streamtogether.tts.studio"), "off");
    assert.equal(storage.values.has("streamtogether.tts"), false);
    elements.get("stop-broadcast").click();
    await settle();
    assert.equal(stage.children.length, 0);
    assert.equal(empty.hidden, false);
    assert.equal(timers.size, 0);
  });
});

// ===== 禮物特效開關與劇場模式 =====
test("觀眾頁禮物特效一次播一則；關閉後立即清除、之後只更新排行榜與語音，偏好存在 localStorage", async () => {
  const storage = fakeStorage();
  const synth = fakeSynth();
  await withPage("watch", {
    state: liveState(), handlers: { "gift:sync": giftSync() }, localStorage: storage,
    speech: { synth, Utterance: FakeUtterance },
  }, async ({ elements, socket, timers }) => {
    const layer = elements.get("gift-layer");
    const toggle = elements.get("gift-fx-toggle");
    assert.equal(toggle.textContent, "禮物特效：開");
    assert.equal(toggle.attributes.get("aria-pressed"), "true");
    socket.server("gift:show", giftShow("stream-one", "甲"));
    socket.server("gift:show", giftShow("stream-one", "乙"));
    assert.deepEqual(alertText(layer), ["🚀|甲|送了 火箭"], "一次只播一則，乙排隊");
    // 播完甲才輪到乙；乙後面沒人排隊，用完整時間。
    const [[id, timer]] = giftTimers(timers);
    timers.delete(id);
    timer.callback();
    assert.deepEqual(alertText(layer), ["🚀|乙|送了 火箭"]);
    toggle.click();
    assert.equal(layer.children.length, 0, "關閉時立即清掉");
    assert.equal(giftTimers(timers).length, 0);
    assert.equal(toggle.textContent, "禮物特效：關");
    assert.equal(toggle.attributes.get("aria-pressed"), "false");
    assert.equal(storage.values.get("streamtogether.giftfx"), "off");
    socket.server("gift:show", giftShow("stream-one", "丙"));
    assert.equal(layer.children.length, 0, "關閉後不顯示特效");
    // 語音一次念一則：念完甲、乙之後輪到丙，不受特效開關影響。
    synth.finish();
    synth.finish();
    assert.equal(synth.spoken.at(-1).text, "丙送了火箭，新台幣 200 元", "語音照常");
    socket.server("gift:leaderboard", { stream_id: "stream-one", version: 9, entries: [{ rank: 1, username: "丙", total: 200 }] });
    assert.equal(elements.get("gift-leaderboard").children.length, 1, "排行榜照常");
    toggle.click();
    assert.equal(storage.values.get("streamtogether.giftfx"), "on");
    socket.server("gift:show", giftShow("stream-one", "丁"));
    assert.deepEqual(alertText(layer), ["🚀|丁|送了 火箭"]);
  });
  await withPage("watch", {
    state: liveState(), localStorage: fakeStorage({ "streamtogether.giftfx": "off" }),
  }, async ({ elements, socket }) => {
    assert.equal(elements.get("gift-fx-toggle").textContent, "禮物特效：關", "重新整理後沿用");
    socket.server("gift:show", giftShow("stream-one"));
    assert.equal(elements.get("gift-layer").children.length, 0);
  });
  for (const localStorage of [undefined, fakeStorage({}, { throwing: true })]) {
    await withPage("watch", { state: liveState(), localStorage }, async ({ elements }) => {
      const toggle = elements.get("gift-fx-toggle");
      assert.equal(toggle.textContent, "禮物特效：開", "無法讀取時預設開啟");
      toggle.click();
      assert.equal(toggle.textContent, "禮物特效：關");
    });
  }
});

test("主播預覽的禮物特效開關另存 key；關閉後右側大卡片照常", async () => {
  const stream = makeStream();
  const storage = fakeStorage({ "streamtogether.giftfx": "off" });
  await withPage("broadcast", { capture: async () => stream, localStorage: storage }, async (context) => {
    const { elements, socket } = context;
    const toggle = elements.get("gift-fx-toggle");
    assert.equal(toggle.textContent, "禮物特效：開", "觀眾頁的偏好不影響主播頁");
    await startHost(context, stream);
    socket.server("gift:show", giftShow("stream-one", "觀眾甲"));
    assert.deepEqual(alertText(elements.get("gift-layer")), ["🚀|觀眾甲|送了 火箭"]);
    toggle.click();
    assert.equal(elements.get("gift-layer").children.length, 0);
    assert.equal(storage.values.get("streamtogether.giftfx.studio"), "off");
    assert.equal(storage.values.get("streamtogether.giftfx"), "off", "觀眾頁的偏好不變");
    socket.server("gift:show", giftShow("stream-one", "觀眾乙"));
    assert.equal(elements.get("gift-layer").children.length, 0);
    assert.ok(elements.get("superchat-stage").children.length > 0, "大卡片不受特效開關影響");
  });
});

test("劇場模式一鍵切換版面 class、Esc 離開，不影響影音連線；偏好存在 localStorage", async () => {
  const storage = fakeStorage();
  await withPage("watch", { state: liveState(), localStorage: storage }, async ({ elements, socket, outgoing, windowListeners }) => {
    const root = elements.get("watch-page");
    const toggle = elements.get("theater-toggle");
    assert.equal(toggle.textContent, "劇場模式：關");
    assert.equal(toggle.attributes.get("aria-pressed"), "false");
    assert.equal(root.classes.has("theater-mode"), false);
    socket.server("peer:prepare", { peer_id: "host", stream_id: "stream-one", connection_id: "connection-one" });
    const sent = outgoing.length;
    toggle.click();
    assert.equal(root.classes.has("theater-mode"), true);
    assert.equal(toggle.textContent, "劇場模式：開");
    assert.equal(toggle.attributes.get("aria-pressed"), "true");
    assert.equal(storage.values.get("streamtogether.theater"), "on");
    // 其他按鍵不動作；Esc 回到一般版面。
    windowListeners.get("keydown")({ type: "keydown", key: "Enter" });
    assert.equal(root.classes.has("theater-mode"), true);
    windowListeners.get("keydown")({ type: "keydown", key: "Escape" });
    assert.equal(root.classes.has("theater-mode"), false);
    assert.equal(storage.values.get("streamtogether.theater"), "off");
    assert.equal(outgoing.length, sent, "切換版面不送任何 Socket.IO 事件、不重新連線");
    assert.equal(socket.connectCount, 1);
  });
  await withPage("watch", { localStorage: fakeStorage({ "streamtogether.theater": "on" }) }, async ({ elements }) => {
    assert.equal(elements.get("watch-page").classes.has("theater-mode"), true, "重新整理後沿用");
    assert.equal(elements.get("theater-toggle").textContent, "劇場模式：開");
  });
  for (const localStorage of [undefined, fakeStorage({}, { throwing: true })]) {
    await withPage("watch", { localStorage }, async ({ elements }) => {
      assert.equal(elements.get("watch-page").classes.has("theater-mode"), false, "無法讀取時預設關閉");
      elements.get("theater-toggle").click();
      assert.equal(elements.get("watch-page").classes.has("theater-mode"), true);
    });
  }
});

// ===== 彈幕、觀看人數、直播標題 =====
const danmakuTimers = (timers) => [...timers].filter(([, timer]) => timer.delay === 8000);
const danmakuShow = (content, id = 1) => ({ id, nickname: "觀眾甲", content });
const texts = (layer) => layer.children.map((item) => item.textContent);

test("觀眾頁只在直播中顯示彈幕；關閉後立即清除並忽略新彈幕，偏好存在 localStorage", async () => {
  const storage = fakeStorage();
  await withPage("watch", { localStorage: storage }, async ({ elements, socket, timers }) => {
    const layer = elements.get("danmaku-layer");
    const toggle = elements.get("danmaku-toggle");
    assert.equal(toggle.textContent, "彈幕：開");
    assert.equal(toggle.attributes.get("aria-pressed"), "true");
    socket.server("danmaku:show", danmakuShow("未開播的訊息"));
    assert.equal(layer.children.length, 0, "未開播不顯示");
    socket.server("stream:state", liveState());
    socket.server("danmaku:show", danmakuShow("<b>大家好</b>"));
    assert.deepEqual(texts(layer), ["<b>大家好</b>"]);
    assert.equal(danmakuTimers(timers).length, 1);
    toggle.click();
    assert.equal(layer.children.length, 0, "關閉時立即清掉畫面上的彈幕");
    assert.equal(danmakuTimers(timers).length, 0);
    assert.equal(toggle.textContent, "彈幕：關");
    assert.equal(toggle.attributes.get("aria-pressed"), "false");
    assert.equal(storage.values.get("streamtogether.danmaku"), "off");
    socket.server("danmaku:show", danmakuShow("關閉後的訊息"));
    assert.equal(layer.children.length, 0);
    toggle.click();
    assert.equal(storage.values.get("streamtogether.danmaku"), "on");
    socket.server("danmaku:show", danmakuShow("重新開啟"));
    assert.deepEqual(texts(layer), ["重新開啟"]);
    socket.server("stream:state", waitingState);
    assert.equal(layer.children.length, 0, "停播立即清除");
    assert.equal(danmakuTimers(timers).length, 0);
  });
});

test("觀眾頁沿用已關閉的彈幕偏好；localStorage 不存在或被封鎖時預設開啟且仍可切換", async () => {
  await withPage("watch", {
    state: liveState(), localStorage: fakeStorage({ "streamtogether.danmaku": "off" }),
  }, async ({ elements, socket }) => {
    assert.equal(elements.get("danmaku-toggle").textContent, "彈幕：關");
    socket.server("danmaku:show", danmakuShow("不顯示"));
    assert.equal(elements.get("danmaku-layer").children.length, 0);
  });
  for (const localStorage of [undefined, fakeStorage({}, { throwing: true })]) {
    await withPage("watch", { state: liveState(), localStorage }, async ({ elements, socket }) => {
      const toggle = elements.get("danmaku-toggle");
      assert.equal(toggle.textContent, "彈幕：開");
      socket.server("danmaku:show", danmakuShow("顯示"));
      assert.equal(elements.get("danmaku-layer").children.length, 1);
      toggle.click();
      assert.equal(toggle.textContent, "彈幕：關");
      assert.equal(elements.get("danmaku-layer").children.length, 0);
    });
  }
});

test("觀眾頁顯示觀看人數與直播標題（textContent），停播回到預設名稱，斷線重設人數", async () => {
  await withPage("watch", {}, async ({ elements, socket }) => {
    const heading = elements.get("streamer-heading");
    const count = elements.get("viewer-count");
    assert.equal(heading.textContent, "StreamTogether 直播間");
    socket.server("viewers:count", { count: 1234 });
    assert.equal(count.textContent, "1,234");
    for (const invalid of [{ count: -1 }, { count: "3" }, null]) {
      socket.server("viewers:count", invalid);
      assert.equal(count.textContent, "—");
    }
    socket.server("viewers:count", { count: 3 });
    socket.server("stream:state", { ...liveState(), title: "<b>期末</b> Demo" });
    assert.equal(heading.textContent, "<b>期末</b> Demo");
    socket.server("stream:state", { ...liveState(), title: "" });
    assert.equal(heading.textContent, "StreamTogether 直播間", "沒有標題時顯示預設名稱");
    socket.server("stream:state", { ...liveState(), title: "第二個標題" });
    socket.server("stream:state", { ...waitingState, title: "不該顯示" });
    assert.equal(heading.textContent, "StreamTogether 直播間");
    assert.equal(count.textContent, "3", "停播不改變人數");
    socket.disconnect();
    assert.equal(count.textContent, "—");
  });
});

test("直播資訊列：主播名稱與頭像只當文字；已直播時間依伺服器時差校正、每秒更新只有一個計時器；停播與斷線重設", async () => {
  let clock = 50_000;
  const startedAt = Date.now() - 65_000;
  const live = { ...liveState(), title: "期末", host_name: "<b>alice</b>", started_at: startedAt };
  await withPage("watch", {
    now: () => clock,
    state: live,
    // 伺服器時鐘與裝置相同（時差約 0）。
    handlers: { "viewer:join": (_payload, ack) => ack(null, { ok: true, server_time: Date.now() }) },
  }, async ({ elements, socket, timers }) => {
    const uptime = elements.get("stream-uptime");
    assert.equal(elements.get("streamer-heading").textContent, "期末");
    assert.equal(elements.get("stream-host").textContent, "<b>alice</b>", "主播名稱只當作文字");
    assert.equal(elements.get("host-avatar").textContent, "<");
    assert.equal(uptime.textContent, "1:05");
    assert.equal(timers.size, 1, "只有已直播時間的計時器");
    const [[id, timer]] = [...timers];
    assert.ok(timer.delay > 0 && timer.delay <= 1020, "對齊到下一個整秒");
    clock += 1000;
    timers.delete(id);
    timer.callback();
    assert.equal(uptime.textContent, "1:06");
    assert.equal(timers.size, 1);
    // 同一場更新鏡頭狀態：重新校正，仍然只有一個計時器。
    socket.server("stream:state", { ...live, camera_enabled: false });
    assert.equal(timers.size, 1);
    assert.match(uptime.textContent, /^1:0[56]$/);
    socket.server("stream:state", waitingState);
    assert.equal(uptime.textContent, "—");
    assert.equal(elements.get("stream-host").textContent, "—");
    assert.equal(elements.get("host-avatar").textContent, "ST");
    assert.equal(timers.size, 0, "停播後沒有計時器");
    socket.server("stream:state", { ...live, stream_id: "stream-two", host_name: "小明" });
    assert.equal(elements.get("host-avatar").textContent, "小");
    assert.equal(timers.size, 1);
    socket.disconnect();
    assert.equal(uptime.textContent, "—");
    assert.equal(timers.size, 0, "斷線後沒有計時器");
  });
  // 裝置時鐘比伺服器慢 1 小時：以 viewer:join 的 server_time 校正。
  await withPage("watch", {
    now: () => clock,
    state: live,
    handlers: { "viewer:join": (_payload, ack) => ack(null, { ok: true, server_time: Date.now() + 3_600_000 }) },
  }, async ({ elements }) => {
    assert.equal(elements.get("stream-uptime").textContent, "1:01:05");
  });
  // 舊版伺服器沒有開播時間與 server_time：顯示「—」，不啟動計時器。
  await withPage("watch", { state: liveState() }, async ({ elements, timers }) => {
    assert.equal(elements.get("stream-uptime").textContent, "—");
    assert.equal(elements.get("stream-host").textContent, "—");
    assert.equal(timers.size, 0);
  });
});

test("主播標題以伺服器規則計數，超過 40 字停用開始；開播送出正規化標題，直播中仍可編輯", async () => {
  const stream = makeStream();
  await withPage("broadcast", { capture: async () => stream }, async (context) => {
    const { elements, outgoing } = context;
    const input = elements.get("stream-title");
    const counter = elements.get("stream-title-count");
    const start = elements.get("start-broadcast");
    assert.equal(counter.textContent, "0 / 40 字");
    assert.equal(input.disabled, false);
    input.type("😀".repeat(41));
    assert.equal(counter.textContent, "41 / 40 字");
    assert.ok(counter.classes.has("over-limit"));
    assert.equal(start.disabled, true);
    assert.match(elements.get("broadcast-error").textContent, /最多 40 字/);
    start.click();
    assert.equal(outgoing.some((item) => item.event === "broadcast:start"), false);
    input.type("  期末\n Demo  ");
    assert.equal(counter.textContent, "7 / 40 字");
    assert.ok(!counter.classes.has("over-limit"));
    assert.equal(start.disabled, false);
    assert.equal(elements.get("broadcast-error").textContent, "");
    assert.equal(elements.get("update-title").disabled, true, "開播前標題跟著「開始直播」送出，不用更新按鈕");
    await startHost(context, stream);
    const sent = outgoing.find((item) => item.event === "broadcast:start");
    assert.deepEqual({ ...sent.payload }, { camera_enabled: true, mic_enabled: true, title: "期末 Demo" });
    assert.equal(input.disabled, false, "直播中可以修改標題");
    elements.get("stop-broadcast").click();
    await settle();
    assert.equal(input.disabled, false);
    assert.equal(input.value, "  期末\n Demo  ", "停播後保留本頁草稿，方便再次開播");
  });
});

// 開播時伺服器回傳的狀態帶著目前標題；直播中改標題的測試用。
async function startHostWithTitle(context, stream, title) {
  context.handlers.set("broadcast:start", (_payload, ack, socket) => {
    const state = { ...liveState(socket.id), title };
    socket.server("stream:state", state);
    ack(null, { ok: true, state });
  });
  context.elements.get("start-broadcast").click();
  await settle();
  assert.equal(context.elements.get("local-video").srcObject, stream);
}

test("直播中改標題：內容與伺服器不同才能按「更新標題」，送出 stream_id 與正規化標題，成功後顯示結果", async () => {
  const stream = makeStream();
  await withPage("broadcast", { capture: async () => stream }, async (context) => {
    const { elements, outgoing, handlers, socket } = context;
    const input = elements.get("stream-title");
    const button = elements.get("update-title");
    const note = elements.get("stream-title-status");
    input.type("第一個標題");
    await startHostWithTitle(context, stream, "第一個標題");
    assert.equal(button.disabled, true, "和伺服器目前的標題相同時停用");
    assert.equal(button.textContent, "更新標題");
    let titleAck;
    handlers.set("broadcast:title", (_payload, ack) => { titleAck = ack; });
    input.type("  <b>新</b>\n標題  ");
    assert.equal(button.disabled, false);
    button.click();
    await settle();
    const request = outgoing.filter((item) => item.event === "broadcast:title");
    assert.equal(request.length, 1);
    assert.deepEqual({ ...request[0].payload }, { stream_id: "stream-one", title: "<b>新</b> 標題" });
    assert.equal(button.disabled, true, "送出中停用，避免重複送出");
    assert.equal(button.textContent, "更新中…");
    assert.equal(input.disabled, true);
    // 伺服器先廣播新狀態，再回 ACK。
    socket.server("stream:state", { ...liveState(socket.id), title: "<b>新</b> 標題" });
    titleAck(null, { ok: true, title: "<b>新</b> 標題", changed: true });
    await settle();
    assert.equal(note.textContent, "標題已更新為「<b>新</b> 標題」。", "標題只當作文字顯示");
    assert.equal(button.disabled, true, "已和伺服器一致");
    assert.equal(input.disabled, false);
    // 清空標題：觀眾頁改顯示預設名稱。
    handlers.set("broadcast:title", (_payload, ack) => ack(null, { ok: true, title: "", changed: true }));
    input.type("   ");
    assert.equal(button.disabled, false);
    button.click();
    await settle();
    assert.equal(note.textContent, "已清除標題，觀眾頁顯示預設名稱。");
    // 停播：結果說明清除，按鈕停用。
    elements.get("stop-broadcast").click();
    await settle();
    assert.equal(note.textContent, "");
    input.type("停播後");
    assert.equal(button.disabled, true, "停播後只能跟著下一次開播送出");
  });
});

test("直播中改標題被限流或拒絕時保留輸入並顯示原因；Enter 只在直播中送出，超過 40 字不能送", async () => {
  const stream = makeStream();
  await withPage("broadcast", { capture: async () => stream }, async (context) => {
    const { elements, outgoing, handlers } = context;
    const input = elements.get("stream-title");
    const button = elements.get("update-title");
    const note = elements.get("stream-title-status");
    const enter = () => (input.listeners.get("keydown") || []).forEach((listener) => listener({ key: "Enter", preventDefault() {} }));
    input.type("開播前");
    enter();
    assert.equal(outgoing.some((item) => item.event === "broadcast:title"), false, "開播前按 Enter 不送出");
    await startHostWithTitle(context, stream, "開播前");
    handlers.set("broadcast:title", (_payload, ack) => ack(null, {
      ok: false, code: "RATE_LIMITED", error: "標題更新太頻繁，請稍候再試（每 30 秒最多 5 次）。",
    }));
    input.type("太快的標題");
    enter();
    await settle();
    assert.equal(outgoing.filter((item) => item.event === "broadcast:title").length, 1);
    assert.match(note.textContent, /太頻繁/);
    assert.equal(input.value, "太快的標題", "保留輸入，稍後可再送");
    assert.equal(button.disabled, false);
    input.type("😀".repeat(41));
    assert.equal(button.disabled, true, "超過 40 字不能送");
    enter();
    await settle();
    assert.equal(outgoing.filter((item) => item.event === "broadcast:title").length, 1);
  });
});

test("主播預覽只在自己直播時顯示彈幕並於停播清除；觀看人數依伺服器推送，斷線重設", async () => {
  const stream = makeStream();
  await withPage("broadcast", { capture: async () => stream }, async (context) => {
    const { elements, socket, timers } = context;
    const layer = elements.get("danmaku-layer");
    const audience = elements.get("broadcast-audience");
    socket.server("viewers:count", { count: 2 });
    assert.equal(audience.textContent, "2");
    socket.server("danmaku:show", danmakuShow("尚未開播"));
    assert.equal(layer.children.length, 0, "尚未開播不顯示");
    await startHost(context, stream);
    socket.server("danmaku:show", danmakuShow("主播加油"));
    socket.server("danmaku:show", { content: 5 });
    assert.deepEqual(texts(layer), ["主播加油"]);
    assert.equal(elements.get("broadcast-viewers").textContent, "0", "影音連線數仍由本頁的 peer 計算");
    elements.get("stop-broadcast").click();
    await settle();
    assert.equal(layer.children.length, 0);
    assert.equal(timers.size, 0);
    socket.disconnect();
    assert.equal(audience.textContent, "—");
  });
});

test("頁面程式使用的 DOM id 都存在於實際 template", async () => {
  for (const page of ["watch", "broadcast"]) {
    const script = await readFile(new URL(`../static/js/${page}.js`, import.meta.url), "utf8");
    const template = await readFile(new URL(`../templates/${page}.html`, import.meta.url), "utf8");
    const ids = [...script.matchAll(/getElementById\("([^"]+)"\)/g)].map((match) => match[1]);
    assert.ok(ids.length > 0);
    for (const id of ids) assert.ok(template.includes(`id="${id}"`), `${page}.html 缺少 id="${id}"`);
  }
});

test("聊天室與首頁程式使用的 DOM id、class 都存在於實際 template", async () => {
  const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");
  for (const [script, templates] of [
    ["static/js/chat.js", ["templates/_chat_panel.html", "templates/broadcast.html"]],
    ["static/js/home.js", ["templates/index.html"]],
  ]) {
    const source = await read(script);
    const markup = (await Promise.all(templates.map(read))).join("\n");
    const ids = [...source.matchAll(/getElementById\("([^"]+)"\)/g)].map((match) => match[1]);
    assert.ok(ids.length > 0);
    for (const id of ids) assert.ok(markup.includes(`id="${id}"`), `${templates} 缺少 id="${id}"`);
    // chat.js 以 querySelector 找捲動容器，改版時 class 也要保留。
    for (const [, name] of source.matchAll(/querySelector\("\.([\w-]+)"\)/g)) {
      assert.match(markup, new RegExp(`class="[^"]*\\b${name}\\b`), `${templates} 缺少 class="${name}"`);
    }
  }
});

test("樣式與 template 不載入外部 CDN、字型或 @import", async () => {
  const { readdir } = await import("node:fs/promises");
  for (const [directory, extension] of [["static/css", ".css"], ["templates", ".html"]]) {
    const folder = new URL(`../${directory}/`, import.meta.url);
    for (const name of (await readdir(folder)).filter((file) => file.endsWith(extension))) {
      const source = await readFile(new URL(name, folder), "utf8");
      assert.doesNotMatch(source, /@import/, `${directory}/${name} 不應使用 @import`);
      assert.doesNotMatch(source, /url\(\s*["']?(?:https?:)?\/\//, `${directory}/${name} 不應載入外部 url()`);
      assert.doesNotMatch(source, /<(?:script|link)\b[^>]*(?:src|href)="(?:https?:)?\/\//, `${directory}/${name} 不應載入外部 script／stylesheet`);
    }
  }
});

// ===== 直播效果：濾鏡、背景音樂、主播頁彈幕開關 =====
const filterButton = (elements, code) => elements.get("filter-bar").children.find((button) => button.dataset.filter === code);
const pressedFilters = (elements) => elements.get("filter-bar").children
  .filter((button) => button.attributes.get("aria-pressed") === "true").map((button) => button.dataset.filter);
const frameTimers = (timers) => [...timers].filter(([, timer]) => timer.delay === 33);
const countEvents = (outgoing, event) => outgoing.filter((item) => item.event === event).length;
const hdStream = () => makeStream({
  video: { width: 1280, height: 720, frameRate: 30 },
  audio: { echoCancellation: true, noiseSuppression: true },
});

async function startWithViewers(context, stream, viewers) {
  await startHost(context, stream);
  for (const viewer of viewers) {
    context.socket.server("viewer:joined", { viewer_id: viewer, stream_id: "stream-one", connection_id: `${viewer}-connection` });
  }
  await settle();
}

// 模擬經過一個影格：觸發濾鏡的繪製計時器。
function nextFrame(timers) {
  const [[id, timer]] = frameTimers(timers);
  timers.delete(id);
  timer.callback();
}

test("濾鏡按鈕只在直播中啟用；切換黑白以 replaceTrack 換成 canvas 軌，不建立新連線也不重新協商", async () => {
  const stream = hdStream();
  await withPage("broadcast", { capture: async () => stream }, async (context) => {
    const { elements, socket, connections, outgoing, timers } = context;
    const bar = elements.get("filter-bar");
    const canvas = elements.get("filter-canvas");
    assert.deepEqual(bar.children.map((button) => button.textContent), ["原始", "黑白", "復古", "暖色", "冷色", "高對比"]);
    assert.ok(bar.children.every((button) => button.disabled), "開播前停用");
    assert.deepEqual(pressedFilters(elements), ["original"]);
    await startWithViewers(context, stream, ["viewer-one", "viewer-two"]);
    assert.ok(bar.children.every((button) => !button.disabled), "直播中啟用");
    assert.equal(canvas.hidden, true, "原始畫面時不顯示 canvas");
    const offers = countEvents(outgoing, "webrtc:offer");
    const connectCount = socket.connectCount;

    filterButton(elements, "grayscale").click();
    await settle();
    assert.equal(canvas.captures.length, 1);
    const [{ track: filtered, frameRate }] = canvas.captures;
    assert.equal(frameRate, 30, "輸出影格率跟著鏡頭");
    assert.equal(canvas.width, 1280, "canvas 尺寸跟著鏡頭，不是預設 300×150");
    assert.equal(canvas.height, 720);
    assert.equal(canvas.context.draws.at(-1).filter, "grayscale(1)");
    for (const connection of connections) {
      assert.deepEqual(videoSender(connection).replaced, [filtered], "每位觀眾的影像 sender 都換成 canvas 軌");
      assert.equal(audioSender(connection).replaced.length, 0, "聲音 sender 不動");
      assert.equal(videoSender(connection).applied.at(-1).encodings[0].maxBitrate, 2_500_000, "位元率上限保留");
    }
    assert.equal(connections.length, 2, "沒有建立新的 RTCPeerConnection");
    assert.ok(connections.every((connection) => connection.closeCount === 0), "沒有關閉既有連線");
    assert.equal(countEvents(outgoing, "webrtc:offer"), offers, "沒有重新送 offer");
    assert.equal(countEvents(outgoing, "broadcast:start"), 1);
    assert.equal(socket.connectCount, connectCount, "signaling 沒有重新連線");
    assert.equal(canvas.hidden, false, "預覽改顯示處理後的畫面");
    assert.deepEqual(pressedFilters(elements), ["grayscale"]);
    assert.equal(elements.get("broadcast-quality").textContent,
      "擷取：1280×720・30 fps・回音消除 開・降噪 開；濾鏡 黑白（輸出 1280×720）；每位觀眾影像上限 2.50 Mbps");
    assert.equal(frameTimers(timers).length, 1, "依鏡頭影格率持續繪製");
    assert.equal(elements.get("effects-error").textContent, "");
  });
});

test("濾鏡之間切換只改繪製參數，同一條 canvas 軌；新觀眾直接收到濾鏡畫面；回到原始換回鏡頭並釋放 canvas", async () => {
  const stream = hdStream();
  await withPage("broadcast", { capture: async () => stream }, async (context) => {
    const { elements, socket, connections, timers } = context;
    const canvas = elements.get("filter-canvas");
    await startWithViewers(context, stream, ["viewer-one"]);
    filterButton(elements, "grayscale").click();
    await settle();
    const filtered = canvas.captures[0].track;
    for (const [code, expected] of [
      ["vintage", "sepia(0.55) contrast(1.05) brightness(0.95) saturate(0.9)"],
      ["warm", "saturate(1.15)"],
      ["cool", "saturate(1.05)"],
      ["contrast", "contrast(1.45) saturate(1.15)"],
    ]) {
      filterButton(elements, code).click();
      await settle();
      nextFrame(timers);
      assert.equal(canvas.context.draws.at(-1).filter, expected, code);
      assert.deepEqual(pressedFilters(elements), [code]);
    }
    assert.deepEqual(canvas.context.fills.map((fill) => fill.operation), ["soft-light", "soft-light"], "暖色與冷色疊色");
    assert.equal(canvas.captures.length, 1, "沒有建立新的 canvas 軌");
    assert.equal(videoSender(connections[0]).replaced.length, 1, "濾鏡之間切換不再 replaceTrack");
    assert.match(elements.get("broadcast-quality").textContent, /；濾鏡 高對比（輸出 1280×720）；/);

    socket.server("viewer:joined", { viewer_id: "viewer-two", stream_id: "stream-one", connection_id: "viewer-two-connection" });
    await settle();
    const joined = connections[1].tracks;
    assert.equal(joined.find((item) => item.track.kind === "video").track, filtered, "新觀眾一進來就是濾鏡畫面");
    assert.equal(joined.find((item) => item.track.kind === "audio").track, stream.getAudioTracks()[0]);
    assert.ok(joined.every((item) => item.stream === stream));

    filterButton(elements, "original").click();
    await settle();
    const cameraTrack = stream.getVideoTracks()[0];
    for (const connection of connections) assert.equal(videoSender(connection).track, cameraTrack, "換回原始鏡頭");
    assert.equal(filtered.stopCount, 1, "canvas 軌已停止");
    assert.equal(cameraTrack.stopCount, 0, "鏡頭照常");
    assert.equal(frameTimers(timers).length, 0, "停止繪製");
    assert.equal(canvas.hidden, true);
    assert.deepEqual(pressedFilters(elements), ["original"]);
    assert.doesNotMatch(elements.get("broadcast-quality").textContent, /濾鏡/);
    assert.equal(connections.length, 2);
    assert.ok(connections.every((connection) => connection.closeCount === 0));

    // 再開一次會建立新的 canvas 軌。
    filterButton(elements, "cool").click();
    await settle();
    assert.equal(canvas.captures.length, 2);
    assert.equal(videoSender(connections[0]).track, canvas.captures[1].track);
  });
});

test("連續快速切換濾鏡時只有最後一次生效", async () => {
  const stream = hdStream();
  await withPage("broadcast", { capture: async () => stream }, async (context) => {
    const { elements, connections, timers } = context;
    await startWithViewers(context, stream, ["viewer-one"]);
    filterButton(elements, "grayscale").click();
    filterButton(elements, "original").click();
    await settle();
    const canvas = elements.get("filter-canvas");
    assert.equal(videoSender(connections[0]).track, stream.getVideoTracks()[0]);
    assert.equal(videoSender(connections[0]).replaced.length, 0, "被取消的濾鏡不會送給觀眾");
    assert.equal(canvas.captures[0].track.stopCount, 1);
    assert.equal(frameTimers(timers).length, 0);
    filterButton(elements, "grayscale").click();
    filterButton(elements, "vintage").click();
    await settle();
    nextFrame(timers);
    assert.equal(videoSender(connections[0]).track, canvas.captures[1].track);
    assert.equal(videoSender(connections[0]).replaced.length, 1);
    assert.equal(canvas.context.draws.at(-1).filter, "sepia(0.55) contrast(1.05) brightness(0.95) saturate(0.9)");
    assert.deepEqual(pressedFilters(elements), ["vintage"]);
  });
});

test("濾鏡中關閉攝影機時鏡頭與 canvas 軌一起停用；靜音不影響畫面；停播釋放全部軌道並回到原始", async () => {
  const stream = hdStream();
  await withPage("broadcast", { capture: async () => stream }, async (context) => {
    const { elements, connections, outgoing, timers } = context;
    await startWithViewers(context, stream, ["viewer-one"]);
    filterButton(elements, "grayscale").click();
    await settle();
    const canvas = elements.get("filter-canvas");
    const filtered = canvas.captures[0].track;
    const [cameraTrack, micTrack] = stream.getTracks();
    elements.get("toggle-camera").click();
    await settle();
    assert.equal(cameraTrack.enabled, false);
    assert.equal(filtered.enabled, false, "觀眾看到黑畫面，與沒開濾鏡時相同");
    assert.equal(elements.get("toggle-camera").textContent, "開啟攝影機");
    const media = outgoing.filter((item) => item.event === "broadcast:media");
    assert.deepEqual({ ...media.at(-1).payload }, { stream_id: "stream-one", camera_enabled: false, mic_enabled: true, screen_sharing: false });
    elements.get("toggle-mic").click();
    await settle();
    assert.equal(micTrack.enabled, false);
    assert.equal(filtered.enabled, false);
    elements.get("toggle-camera").click();
    await settle();
    assert.equal(cameraTrack.enabled, true);
    assert.equal(filtered.enabled, true, "開回攝影機後仍是濾鏡畫面");
    assert.equal(videoSender(connections[0]).track, filtered);
    assert.equal(countEvents(outgoing, "webrtc:offer"), 1, "開關鏡頭與靜音都不重新協商");

    // 關閉攝影機時切換濾鏡，新的輸出也維持停用。
    elements.get("toggle-camera").click();
    filterButton(elements, "original").click();
    await settle();
    filterButton(elements, "warm").click();
    await settle();
    assert.equal(canvas.captures[1].track.enabled, false);

    elements.get("stop-broadcast").click();
    await settle();
    assert.ok(stream.getTracks().every((track) => track.stopCount === 1));
    assert.ok(canvas.captures.every((capture) => capture.track.stopCount === 1));
    assert.equal(timers.size, 0, "沒有殘留的繪製計時器");
    assert.equal(canvas.hidden, true);
    assert.deepEqual(pressedFilters(elements), ["original"]);
    assert.ok(elements.get("filter-bar").children.every((button) => button.disabled));
    assert.match(elements.get("broadcast-quality").textContent, /^尚未擷取影音/);
  });
});

test("瀏覽器不支援 canvas 輸出（captureStream）時維持原始畫面並說明，觀眾不受影響", async () => {
  const stream = hdStream();
  await withPage("broadcast", { capture: async () => stream, canvas: { captureStream: false } }, async (context) => {
    const { elements, connections, timers } = context;
    await startWithViewers(context, stream, ["viewer-one"]);
    filterButton(elements, "grayscale").click();
    await settle();
    assert.equal(elements.get("effects-error").textContent, "這個瀏覽器不支援濾鏡，已改用原始畫面。");
    assert.deepEqual(pressedFilters(elements), ["original"]);
    assert.equal(videoSender(connections[0]).track, stream.getVideoTracks()[0]);
    assert.equal(videoSender(connections[0]).replaced.length, 0);
    assert.equal(elements.get("filter-canvas").hidden, true);
    assert.equal(frameTimers(timers).length, 0);
    assert.equal(connections[0].closeCount, 0);
    assert.doesNotMatch(elements.get("broadcast-quality").textContent, /濾鏡/);
  });
});

test("沒有 ctx.filter（iPhone）時濾鏡改用相容模式：照常換成 canvas 軌、不重新連線，連線數據標示相容模式", async () => {
  const stream = hdStream();
  await withPage("broadcast", { capture: async () => stream, canvas: { filter: false } }, async (context) => {
    const { elements, connections, outgoing, timers } = context;
    await startWithViewers(context, stream, ["viewer-one", "viewer-two"]);
    const offers = countEvents(outgoing, "webrtc:offer");
    filterButton(elements, "grayscale").click();
    await settle();
    const canvas = elements.get("filter-canvas");
    const filtered = canvas.captures[0].track;
    for (const connection of connections) assert.deepEqual(videoSender(connection).replaced, [filtered]);
    assert.equal(connections.length, 2, "沒有建立新的 RTCPeerConnection");
    assert.equal(countEvents(outgoing, "webrtc:offer"), offers, "沒有重新送 offer");
    assert.deepEqual(canvas.context.fills.map((fill) => fill.operation), ["saturation"], "以混合模式做黑白");
    assert.equal("filter" in canvas.context, false);
    assert.equal(elements.get("effects-error").textContent, "");
    assert.deepEqual(pressedFilters(elements), ["grayscale"]);
    assert.equal(elements.get("broadcast-quality").textContent,
      "擷取：1280×720・30 fps・回音消除 開・降噪 開；濾鏡 黑白（輸出 1280×720，相容模式）；每位觀眾影像上限 2.50 Mbps");
    filterButton(elements, "contrast").click();
    await settle();
    nextFrame(timers);
    assert.equal(canvas.context.draws.at(-1).source, elements.get("local-video"), "高對比把同一格鏡頭畫面再疊一次");
    assert.equal(canvas.captures.length, 1, "濾鏡之間切換沿用同一條軌道");
    filterButton(elements, "original").click();
    await settle();
    for (const connection of connections) assert.equal(videoSender(connection).track, stream.getVideoTracks()[0]);
    assert.equal(filtered.stopCount, 1);
    assert.ok(connections.every((connection) => connection.closeCount === 0));
  });
});

test("有觀眾的 replaceTrack 失敗時全部改回原始畫面，且不中斷任何觀眾", async () => {
  const stream = hdStream();
  await withPage("broadcast", { capture: async () => stream }, async (context) => {
    const { elements, connections, timers } = context;
    await startWithViewers(context, stream, ["viewer-one", "viewer-two"]);
    videoSender(connections[1]).replaceTrack = async () => { throw new Error("test-only replace rejected"); };
    filterButton(elements, "grayscale").click();
    await settle();
    const cameraTrack = stream.getVideoTracks()[0];
    const filtered = elements.get("filter-canvas").captures[0].track;
    assert.deepEqual(videoSender(connections[0]).replaced, [filtered, cameraTrack], "已換成功的觀眾也換回原始");
    assert.equal(videoSender(connections[1]).track, cameraTrack);
    assert.equal(filtered.stopCount, 1);
    assert.equal(frameTimers(timers).length, 0);
    assert.equal(elements.get("effects-error").textContent, "濾鏡切換失敗，已改回原始畫面。");
    assert.deepEqual(pressedFilters(elements), ["original"]);
    assert.ok(connections.every((connection) => connection.closeCount === 0));
    assert.equal(elements.get("broadcast-error").textContent, "");

    // sender 沒有 replaceTrack 視為瀏覽器不支援。
    delete videoSender(connections[1]).replaceTrack;
    filterButton(elements, "cool").click();
    await settle();
    assert.equal(elements.get("effects-error").textContent, "這個瀏覽器不支援濾鏡，已改用原始畫面。");
    assert.ok(connections.every((connection) => connection.closeCount === 0));
  });
});

const mixerGraph = (context) => {
  const nodes = context.nodes;
  const [micGain, musicGain, monitorGain] = nodes.filter((node) => node.kind === "gain");
  const destination = nodes.find((node) => node.kind === "mix-destination");
  return {
    micGain, musicGain, monitorGain, destination,
    track: destination.stream.getAudioTracks()[0],
    microphone: nodes.find((node) => node.kind === "microphone"),
    music: nodes.filter((node) => node.kind === "music"),
  };
};

function chooseMusic(elements, name = "<b>歌</b>.mp3", type = "audio/mpeg") {
  const input = elements.get("music-file");
  input.files = [new File(["test-only audio bytes"], name, { type })];
  input.fire("change");
}

test("背景音樂：開播前可選檔但不能播放；直播中播放時才建立混音器並以 replaceTrack 送出混音軌", async () => {
  const stream = hdStream();
  await withPage("broadcast", { capture: async () => stream, audio: true }, async (context) => {
    const { elements, connections, outgoing, audio } = context;
    const toggle = elements.get("music-toggle");
    assert.equal(toggle.disabled, true);
    for (const id of ["music-volume", "mic-volume", "music-monitor"]) assert.equal(elements.get(id).disabled, true, id);
    assert.equal(elements.get("music-file").disabled, false, "開播前就能選檔");
    chooseMusic(elements);
    assert.equal(elements.get("music-name").textContent, "<b>歌</b>.mp3", "檔名以 textContent 顯示");
    assert.equal(toggle.disabled, true, "未開播不能播放");
    assert.equal(audio.contexts.length, 0);

    await startWithViewers(context, stream, ["viewer-one"]);
    assert.equal(audio.contexts.length, 0, "沒用音樂的直播不建立混音器");
    assert.equal(audioSender(connections[0]).track, stream.getAudioTracks()[0], "仍送原始麥克風");
    assert.equal(toggle.disabled, false);
    assert.equal(elements.get("music-volume-value").textContent, "50%");
    assert.equal(elements.get("mic-volume-value").textContent, "100%");

    await Promise.all(toggle.click());
    await settle();
    const [mixContext] = audio.contexts;
    const graph = mixerGraph(mixContext);
    const [music] = audio.elements;
    assert.equal(mixContext.resumeCount, 1, "按播放時恢復 AudioContext");
    assert.equal(music.paused, false);
    assert.equal(music.loop, true, "循環播放");
    assert.match(music.src, /^blob:/, "只在本機以 object URL 讀取");
    assert.equal(graph.microphone.stream, stream);
    assert.deepEqual(graph.microphone.outputs, [graph.micGain]);
    assert.deepEqual(graph.micGain.outputs, [graph.destination]);
    assert.deepEqual(graph.music[0].outputs, [graph.musicGain]);
    assert.deepEqual(graph.musicGain.outputs, [graph.destination, graph.monitorGain]);
    assert.equal(graph.musicGain.gain.value, 0.5);
    assert.equal(graph.micGain.gain.value, 1);
    assert.equal(graph.monitorGain.gain.value, 0, "本機監聽預設關閉");
    assert.deepEqual(audioSender(connections[0]).replaced, [graph.track]);
    assert.equal(videoSender(connections[0]).replaced.length, 0, "影像不動");
    assert.equal(toggle.textContent, "暫停音樂");
    assert.equal(countEvents(outgoing, "webrtc:offer"), 1, "沒有重新協商");
    assert.ok(connections.every((connection) => connection.closeCount === 0));
  });
});

test("背景音樂：麥克風靜音時只關原始麥克風，音樂照常送出；滑桿與監聽即時生效；停播釋放混音器", async () => {
  const stream = hdStream();
  await withPage("broadcast", { capture: async () => stream, audio: true }, async (context) => {
    const { elements, socket, connections, outgoing, audio, timers } = context;
    chooseMusic(elements);
    await startWithViewers(context, stream, ["viewer-one"]);
    const toggle = elements.get("music-toggle");
    await Promise.all(toggle.click());
    await settle();
    const [mixContext] = audio.contexts;
    const graph = mixerGraph(mixContext);
    const [music] = audio.elements;
    const micTrack = stream.getAudioTracks()[0];

    elements.get("toggle-mic").click();
    await settle();
    assert.equal(micTrack.enabled, false, "麥克風已靜音");
    assert.equal(graph.track.enabled, true, "混音軌保持啟用");
    assert.equal(music.paused, false, "音樂照常播放");
    assert.equal(audioSender(connections[0]).track, graph.track);
    assert.equal(elements.get("toggle-mic").textContent, "取消靜音");
    const media = outgoing.filter((item) => item.event === "broadcast:media");
    assert.deepEqual({ ...media.at(-1).payload }, { stream_id: "stream-one", camera_enabled: true, mic_enabled: false, screen_sharing: false });

    elements.get("music-volume").type("20");
    elements.get("mic-volume").type("75");
    assert.equal(graph.musicGain.gain.value, 0.2);
    assert.equal(graph.micGain.gain.value, 0.75);
    assert.equal(elements.get("music-volume-value").textContent, "20%");
    assert.equal(elements.get("mic-volume-value").textContent, "75%");
    elements.get("music-monitor").checked = true;
    elements.get("music-monitor").fire("change");
    assert.equal(graph.monitorGain.gain.value, 1);
    assert.equal(audio.contexts.length, 1, "沿用同一個混音器");

    toggle.click();
    assert.equal(music.paused, true);
    assert.equal(toggle.textContent, "播放音樂");

    // 混音器啟動後加入的觀眾直接收到混音軌。
    socket.server("viewer:joined", { viewer_id: "viewer-two", stream_id: "stream-one", connection_id: "viewer-two-connection" });
    await settle();
    assert.equal(connections[1].tracks.find((item) => item.track.kind === "audio").track, graph.track);

    // 直播中換檔：舊音樂停止並中斷，等主播再按播放。
    await Promise.all(toggle.click());
    await settle();
    chooseMusic(elements, "second.ogg", "audio/ogg");
    assert.equal(music.paused, true);
    assert.equal(graph.music[0].disconnected, true);
    assert.equal(elements.get("music-name").textContent, "second.ogg");
    assert.equal(audio.elements.length, 2);
    assert.equal(audio.elements[1].paused, true);
    assert.equal(toggle.textContent, "播放音樂");

    elements.get("stop-broadcast").click();
    await settle();
    assert.equal(mixContext.closeCount, 1, "停播關閉 AudioContext");
    assert.equal(graph.track.stopCount, 1);
    assert.equal(micTrack.stopCount, 1);
    assert.ok(audio.elements.every((element) => element.paused));
    assert.equal(elements.get("music-name").textContent, "second.ogg", "停播後保留已選的檔案");
    assert.equal(toggle.disabled, true);
    assert.equal(timers.size, 0);
  });
});

test("沒播音樂時調整麥克風音量也會啟用混音；下一場開播沿用滑桿上的音量", async () => {
  const stream = hdStream();
  await withPage("broadcast", { capture: async () => stream, audio: true }, async (context) => {
    const { elements, connections, audio } = context;
    await startWithViewers(context, stream, ["viewer-one"]);
    elements.get("music-volume").type("30");
    assert.equal(audio.contexts.length, 0, "只調音樂音量不需要混音器");
    elements.get("mic-volume").type("60");
    await settle();
    assert.equal(audio.contexts.length, 1);
    const first = mixerGraph(audio.contexts[0]);
    assert.equal(first.micGain.gain.value, 0.6);
    assert.equal(first.musicGain.gain.value, 0.3, "建立時讀取目前的音樂音量");
    assert.equal(audioSender(connections[0]).track, first.track);
    elements.get("stop-broadcast").click();
    await settle();
    assert.equal(audio.contexts[0].closeCount, 1);

    await startHost(context, stream);
    assert.equal(audio.contexts.length, 2, "麥克風音量不是 100% 時開播即套用");
    assert.equal(mixerGraph(audio.contexts[1]).micGain.gain.value, 0.6);
    context.socket.server("viewer:joined", { viewer_id: "viewer-new", stream_id: "stream-one", connection_id: "viewer-new-connection" });
    await settle();
    assert.equal(connections.at(-1).tracks.find((item) => item.track.kind === "audio").track, mixerGraph(audio.contexts[1]).track);
  });
});

test("背景音樂無法播放或混音軌換不上去時，顯示原因並改回麥克風原音", async () => {
  const stream = hdStream();
  await withPage("broadcast", { capture: async () => stream, audio: true }, async (context) => {
    const { elements, connections, audio } = context;
    chooseMusic(elements);
    await startWithViewers(context, stream, ["viewer-one"]);
    audio.Audio.prototype.play = async function rejectPlay() { throw Object.assign(new Error("test-only format"), { name: "NotSupportedError" }); };
    await Promise.all(elements.get("music-toggle").click());
    await settle();
    assert.equal(elements.get("effects-error").textContent, "無法播放這個音樂檔，請換一個 mp3、m4a 或 wav 檔。");
    assert.equal(elements.get("music-toggle").textContent, "播放音樂");
    assert.equal(elements.get("music-toggle").disabled, false, "可以換檔或再試");
  });
  await withPage("broadcast", { capture: async () => stream, audio: true }, async (context) => {
    const { elements, connections, audio } = context;
    chooseMusic(elements);
    await startWithViewers(context, stream, ["viewer-one"]);
    audioSender(connections[0]).replaceTrack = async () => { throw new Error("test-only replace rejected"); };
    await Promise.all(elements.get("music-toggle").click());
    await settle();
    assert.equal(elements.get("effects-error").textContent, "背景音樂無法混入，已改回麥克風原音。");
    assert.equal(audioSender(connections[0]).track, stream.getAudioTracks()[0]);
    assert.equal(audio.contexts[0].closeCount, 1);
    assert.ok(audio.elements.every((element) => element.paused));
    assert.equal(connections[0].closeCount, 0, "觀眾連線不中斷");
  });
});

test("不支援 Web Audio 時停用背景音樂並說明，麥克風與靜音照常", async () => {
  const stream = hdStream();
  await withPage("broadcast", { capture: async () => stream }, async (context) => {
    const { elements, connections } = context;
    assert.match(elements.get("music-note").textContent, /不支援背景音樂混音/);
    assert.equal(elements.get("music-file").disabled, true);
    await startWithViewers(context, stream, ["viewer-one"]);
    for (const id of ["music-toggle", "music-volume", "mic-volume", "music-monitor"]) assert.equal(elements.get(id).disabled, true, id);
    elements.get("toggle-mic").click();
    await settle();
    assert.equal(stream.getAudioTracks()[0].enabled, false);
    assert.equal(audioSender(connections[0]).track, stream.getAudioTracks()[0]);
    assert.equal(audioSender(connections[0]).replaced.length, 0);
  });
});

test("選到非音樂檔時提示並忽略", async () => {
  await withPage("broadcast", { audio: true }, async ({ elements }) => {
    chooseMusic(elements, "notes.txt", "text/plain");
    assert.match(elements.get("effects-error").textContent, /請選擇音樂檔/);
    assert.equal(elements.get("music-name").textContent, "");
  });
});

test("主播預覽的彈幕開關：關閉立即清除並忽略新彈幕，偏好存在主播專用的 localStorage key", async () => {
  const stream = makeStream();
  // 觀眾頁的偏好是關閉，主播頁不受影響。
  const storage = fakeStorage({ "streamtogether.danmaku": "off" });
  await withPage("broadcast", { capture: async () => stream, localStorage: storage }, async (context) => {
    const { elements, socket, timers } = context;
    const toggle = elements.get("danmaku-toggle");
    const layer = elements.get("danmaku-layer");
    assert.equal(toggle.textContent, "彈幕：開");
    assert.equal(toggle.attributes.get("aria-pressed"), "true");
    await startHost(context, stream);
    socket.server("danmaku:show", danmakuShow("主播看得到"));
    assert.deepEqual(texts(layer), ["主播看得到"]);
    toggle.click();
    assert.equal(layer.children.length, 0, "關閉時立即清除");
    assert.equal(danmakuTimers(timers).length, 0);
    assert.equal(toggle.textContent, "彈幕：關");
    assert.equal(toggle.attributes.get("aria-pressed"), "false");
    assert.equal(storage.values.get("streamtogether.danmaku.studio"), "off");
    assert.equal(storage.values.get("streamtogether.danmaku"), "off", "觀眾頁的偏好不變");
    socket.server("danmaku:show", danmakuShow("關閉後"));
    assert.equal(layer.children.length, 0);
    toggle.click();
    assert.equal(storage.values.get("streamtogether.danmaku.studio"), "on");
    socket.server("danmaku:show", danmakuShow("重新開啟"));
    assert.deepEqual(texts(layer), ["重新開啟"]);
  });
  await withPage("broadcast", {
    capture: async () => stream, localStorage: fakeStorage({ "streamtogether.danmaku.studio": "off" }),
  }, async (context) => {
    assert.equal(context.elements.get("danmaku-toggle").textContent, "彈幕：關", "重新整理後沿用");
    await startHost(context, stream);
    context.socket.server("danmaku:show", danmakuShow("不顯示"));
    assert.equal(context.elements.get("danmaku-layer").children.length, 0);
  });
  for (const localStorage of [undefined, fakeStorage({}, { throwing: true })]) {
    await withPage("broadcast", { capture: async () => stream, localStorage }, async (context) => {
      const toggle = context.elements.get("danmaku-toggle");
      assert.equal(toggle.textContent, "彈幕：開", "無法讀取時預設開啟");
      toggle.click();
      assert.equal(toggle.textContent, "彈幕：關");
    });
  }
});

// ===== 螢幕分享 =====
const SCREEN_OPTIONS = {
  video: { width: { max: 1920 }, height: { max: 1080 }, frameRate: { ideal: 30, max: 30 } },
  audio: false, selfBrowserSurface: "exclude", systemAudio: "exclude",
};

// 假的螢幕擷取：一條 1920×1080 影像軌，可選一條分頁聲音軌。
function makeDisplayStream({ audio = false, width = 1920, height = 1080 } = {}) {
  const video = Object.assign(makeTrack("video", "screen"), { getSettings: () => ({ width, height, frameRate: 30 }) });
  const tracks = [video, ...(audio ? [makeTrack("audio", "tab-audio")] : [])];
  return {
    getTracks: () => tracks,
    getVideoTracks: () => tracks.filter((track) => track.kind === "video"),
    getAudioTracks: () => tracks.filter((track) => track.kind === "audio"),
  };
}

// 依序回傳指定結果的 getDisplayMedia；Error 代表瀏覽器拒絕，其餘直接 resolve（可傳 promise）。
function displayMedia(...results) {
  const calls = [];
  const display = (options) => {
    calls.push(options);
    const next = results.shift();
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  };
  return { calls, display };
}

const lastMedia = (outgoing) => ({ ...outgoing.filter((item) => item.event === "broadcast:media").at(-1)?.payload });
const screenPreview = (elements) => {
  const preview = elements.get("screen-video");
  preview.videoWidth = 1920;
  preview.videoHeight = 1080;
  return preview;
};

test("螢幕分享按鈕只在直播中啟用；不支援的瀏覽器（例如手機）停用並說明原因，濾鏡照常", async () => {
  const stream = hdStream();
  await withPage("broadcast", { capture: async () => stream }, async (context) => {
    const { elements } = context;
    await startWithViewers(context, stream, ["viewer-one"]);
    assert.equal(elements.get("toggle-screen").disabled, true);
    assert.equal(elements.get("screen-note").textContent,
      "這個瀏覽器不支援螢幕分享（手機瀏覽器目前無法分享螢幕），請改用電腦版 Chrome 或 Edge。");
    assert.equal(elements.get("screen-pip").disabled, true);
    assert.equal(elements.get("screen-audio").disabled, true);
    assert.equal(filterButton(elements, "grayscale").disabled, false, "濾鏡不受影響");
  });
  const second = hdStream();
  const { display } = displayMedia(makeDisplayStream());
  await withPage("broadcast", { capture: async () => second, display, audio: true }, async (context) => {
    const { elements } = context;
    const toggle = elements.get("toggle-screen");
    assert.equal(toggle.disabled, true, "開播前停用");
    assert.equal(toggle.textContent, "分享螢幕");
    assert.equal(toggle.attributes.get("aria-pressed"), "false");
    assert.equal(elements.get("screen-pip").checked, true, "鏡頭小視窗預設開啟");
    assert.equal(elements.get("screen-audio").checked, false, "分頁聲音預設不勾");
    assert.equal(elements.get("screen-pip").disabled, false);
    assert.equal(elements.get("screen-audio").disabled, false);
    await startWithViewers(context, second, ["viewer-one"]);
    assert.equal(toggle.disabled, false);
    assert.match(elements.get("screen-note").textContent, /^直播中可隨時分享螢幕或切回鏡頭/);
  });
});

test("分享螢幕（關閉小視窗）：每位觀眾以 replaceTrack 換成螢幕軌並優先清晰度，不重新連線；切回鏡頭恢復低延遲設定", async () => {
  const stream = hdStream();
  const display = makeDisplayStream();
  const { calls, display: getDisplayMedia } = displayMedia(display);
  await withPage("broadcast", { capture: async () => stream, display: getDisplayMedia }, async (context) => {
    const { elements, socket, connections, outgoing } = context;
    await startWithViewers(context, stream, ["viewer-one", "viewer-two"]);
    const offers = countEvents(outgoing, "webrtc:offer");
    const connectCount = socket.connectCount;
    for (const connection of connections) assert.equal(videoSender(connection).applied.at(-1).degradationPreference, "maintain-framerate");
    elements.get("screen-pip").checked = false;
    elements.get("screen-pip").fire("change");
    const toggle = elements.get("toggle-screen");
    toggle.click();
    assert.deepEqual(calls, [SCREEN_OPTIONS], "點擊當下就呼叫 getDisplayMedia，上限 1080p");
    assert.equal(toggle.disabled, true, "選擇畫面時停用");
    assert.equal(toggle.textContent, "選擇分享畫面中…");
    await settle();

    const [screenTrack] = display.getVideoTracks();
    assert.equal(screenTrack.contentHint, "detail", "螢幕優先清晰");
    for (const connection of connections) {
      assert.deepEqual(videoSender(connection).replaced, [screenTrack]);
      assert.equal(audioSender(connection).replaced.length, 0, "聲音不動");
      assert.equal(videoSender(connection).applied.at(-1).degradationPreference, "maintain-resolution");
      assert.equal(videoSender(connection).applied.at(-1).encodings[0].maxBitrate, 2_500_000, "位元率上限保留");
    }
    assert.equal(connections.length, 2, "沒有建立新的 RTCPeerConnection");
    assert.ok(connections.every((connection) => connection.closeCount === 0));
    assert.equal(countEvents(outgoing, "webrtc:offer"), offers, "沒有重新送 offer");
    assert.equal(countEvents(outgoing, "broadcast:start"), 1);
    assert.equal(socket.connectCount, connectCount, "signaling 沒有重新連線");
    assert.equal(elements.get("screen-video").srcObject, display);
    assert.equal(elements.get("screen-video").hidden, false, "預覽顯示螢幕");
    assert.equal(elements.get("filter-canvas").hidden, true);
    assert.equal(toggle.textContent, "切回鏡頭");
    assert.equal(toggle.attributes.get("aria-pressed"), "true");
    assert.deepEqual(lastMedia(outgoing), { stream_id: "stream-one", camera_enabled: true, mic_enabled: true, screen_sharing: true });
    assert.equal(elements.get("broadcast-quality").textContent,
      "擷取：1280×720・30 fps・回音消除 開・降噪 開；螢幕分享（輸出 1920×1080，優先清晰度）；每位觀眾影像上限 2.50 Mbps");
    assert.ok(elements.get("filter-bar").children.every((button) => button.disabled), "分享中濾鏡停用");
    assert.ok(stream.getTracks().every((track) => track.stopCount === 0 && track.enabled), "鏡頭與麥克風照常");

    toggle.click();
    await settle();
    const cameraTrack = stream.getVideoTracks()[0];
    for (const connection of connections) {
      assert.deepEqual(videoSender(connection).replaced, [screenTrack, cameraTrack]);
      assert.equal(videoSender(connection).applied.at(-1).degradationPreference, "maintain-framerate", "恢復低延遲設定");
    }
    assert.equal(screenTrack.stopCount, 1, "螢幕擷取已停止");
    assert.equal(screenTrack.onended, null);
    assert.equal(elements.get("screen-video").srcObject, null);
    assert.equal(elements.get("screen-video").hidden, true);
    assert.equal(toggle.textContent, "分享螢幕");
    assert.equal(toggle.attributes.get("aria-pressed"), "false");
    assert.equal(lastMedia(outgoing).screen_sharing, false);
    assert.doesNotMatch(elements.get("broadcast-quality").textContent, /螢幕分享/);
    assert.ok(connections.every((connection) => connection.closeCount === 0));
    assert.equal(countEvents(outgoing, "webrtc:offer"), offers);
    assert.ok(elements.get("filter-bar").children.every((button) => !button.disabled), "切回後濾鏡可用");
  });
});

test("分享螢幕預設疊上圓形鏡頭小視窗：送出 canvas 合成軌；分享中可即時開關小視窗，新觀眾直接拿到目前畫面", async () => {
  const stream = hdStream();
  const display = makeDisplayStream();
  const { display: getDisplayMedia } = displayMedia(display);
  await withPage("broadcast", { capture: async () => stream, display: getDisplayMedia }, async (context) => {
    const { elements, socket, connections, outgoing, timers } = context;
    const preview = screenPreview(elements);
    await startWithViewers(context, stream, ["viewer-one", "viewer-two"]);
    const offers = countEvents(outgoing, "webrtc:offer");
    elements.get("toggle-screen").click();
    await settle();
    const canvas = elements.get("filter-canvas");
    assert.equal(canvas.captures.length, 1);
    const composite = canvas.captures[0].track;
    assert.equal(composite.contentHint, "detail");
    assert.deepEqual([canvas.width, canvas.height], [1920, 1080]);
    assert.equal(canvas.context.draws.at(-1).source, preview, "主畫面是螢幕");
    assert.equal(canvas.context.draws.at(-1).filter, "none");
    const overlay = canvas.context.overlays.at(-1);
    assert.equal(overlay.source, elements.get("local-video"), "小視窗是鏡頭");
    assert.equal(overlay.clipped, true, "裁成圓形");
    assert.deepEqual(overlay.args, [280, 0, 720, 720, 1601, 761, 281, 281], "右下角");
    for (const connection of connections) {
      assert.deepEqual(videoSender(connection).replaced, [composite]);
      assert.equal(videoSender(connection).applied.at(-1).degradationPreference, "maintain-resolution");
    }
    assert.equal(canvas.hidden, false, "預覽顯示合成後的畫面");
    assert.equal(frameTimers(timers).length, 1);
    assert.match(elements.get("broadcast-quality").textContent, /；螢幕分享（輸出 1920×1080，優先清晰度，含鏡頭小視窗）；/);

    const [screenTrack] = display.getVideoTracks();
    const pip = elements.get("screen-pip");
    pip.checked = false;
    pip.fire("change");
    await settle();
    for (const connection of connections) assert.deepEqual(videoSender(connection).replaced, [composite, screenTrack]);
    assert.equal(composite.stopCount, 1, "canvas 軌已停止");
    assert.equal(frameTimers(timers).length, 0);
    assert.equal(canvas.hidden, true);
    assert.doesNotMatch(elements.get("broadcast-quality").textContent, /含鏡頭小視窗/);

    pip.checked = true;
    pip.fire("change");
    await settle();
    assert.equal(canvas.captures.length, 2, "重新開啟小視窗時建立新的 canvas 軌");
    for (const connection of connections) assert.equal(videoSender(connection).track, canvas.captures[1].track);
    assert.ok(connections.every((connection) => connection.closeCount === 0), "開關小視窗都不斷線");
    assert.equal(countEvents(outgoing, "webrtc:offer"), offers);
    assert.equal(screenTrack.stopCount, 0, "螢幕擷取持續");

    socket.server("viewer:joined", { viewer_id: "viewer-three", stream_id: "stream-one", connection_id: "viewer-three-connection" });
    await settle();
    const joined = connections[2];
    assert.equal(joined.tracks.find((item) => item.track.kind === "video").track, canvas.captures[1].track, "新觀眾直接看到螢幕");
    assert.equal(videoSender(joined).applied.at(-1).degradationPreference, "maintain-resolution");
  });
});

test("先選濾鏡再分享螢幕：濾鏡暫停但保留選取、螢幕不套濾鏡且沿用同一條 canvas 軌；切回鏡頭恢復原本的濾鏡", async () => {
  const stream = hdStream();
  const display = makeDisplayStream();
  const { display: getDisplayMedia } = displayMedia(display);
  await withPage("broadcast", { capture: async () => stream, display: getDisplayMedia }, async (context) => {
    const { elements, connections, timers } = context;
    const preview = screenPreview(elements);
    await startWithViewers(context, stream, ["viewer-one"]);
    filterButton(elements, "grayscale").click();
    await settle();
    const canvas = elements.get("filter-canvas");
    const filtered = canvas.captures[0].track;

    elements.get("toggle-screen").click();
    await settle();
    nextFrame(timers);
    assert.equal(canvas.captures.length, 1, "沿用同一條 canvas 軌");
    assert.deepEqual(videoSender(connections[0]).replaced, [filtered], "不需要再 replaceTrack");
    assert.equal(canvas.context.draws.at(-1).source, preview);
    assert.equal(canvas.context.draws.at(-1).filter, "none", "螢幕畫面不套濾鏡");
    assert.equal(filtered.contentHint, "detail");
    assert.equal(videoSender(connections[0]).applied.at(-1).degradationPreference, "maintain-resolution");
    assert.ok(elements.get("filter-bar").children.every((button) => button.disabled));
    assert.deepEqual(pressedFilters(elements), ["grayscale"], "保留原本的選取");
    assert.equal(elements.get("filter-note").hidden, false);
    assert.equal(elements.get("filter-note").textContent, "分享螢幕時濾鏡暫停；切回鏡頭後恢復「黑白」。");
    filterButton(elements, "vintage").click();
    assert.deepEqual(pressedFilters(elements), ["grayscale"], "停用中點擊無效");

    elements.get("toggle-screen").click();
    await settle();
    nextFrame(timers);
    const overlays = canvas.context.overlays.length;
    nextFrame(timers);
    assert.equal(canvas.context.overlays.length, overlays, "切回後不再畫小視窗");
    assert.equal(canvas.context.draws.at(-1).source, elements.get("local-video"));
    assert.equal(canvas.context.draws.at(-1).filter, "grayscale(1)", "恢復黑白");
    assert.deepEqual([canvas.width, canvas.height], [1280, 720]);
    assert.equal(videoSender(connections[0]).track, filtered);
    assert.equal(filtered.contentHint, "motion");
    assert.equal(videoSender(connections[0]).applied.at(-1).degradationPreference, "maintain-framerate");
    assert.equal(elements.get("filter-note").hidden, true);
    assert.ok(elements.get("filter-bar").children.every((button) => !button.disabled));
    assert.match(elements.get("broadcast-quality").textContent, /；濾鏡 黑白（輸出 1280×720）；/);
    assert.ok(display.getTracks().every((track) => track.stopCount === 1));
    assert.equal(connections[0].closeCount, 0);
  });
});

test("主播按瀏覽器的「停止共用」時自動切回鏡頭，直播與觀眾連線不中斷，之後可以再分享", async () => {
  const stream = hdStream();
  const first = makeDisplayStream();
  const { calls, display: getDisplayMedia } = displayMedia(first, makeDisplayStream());
  await withPage("broadcast", { capture: async () => stream, display: getDisplayMedia }, async (context) => {
    const { elements, connections, outgoing, timers } = context;
    screenPreview(elements);
    await startWithViewers(context, stream, ["viewer-one"]);
    elements.get("toggle-screen").click();
    await settle();
    const [screenTrack] = first.getVideoTracks();
    // 瀏覽器停止擷取時觸發 ended。
    screenTrack.onended();
    await settle();
    const cameraTrack = stream.getVideoTracks()[0];
    assert.equal(videoSender(connections[0]).track, cameraTrack, "自動切回鏡頭");
    assert.equal(countEvents(outgoing, "broadcast:stop"), 0, "沒有結束直播");
    assert.ok(stream.getTracks().every((track) => track.stopCount === 0), "鏡頭與麥克風照常");
    assert.equal(elements.get("stop-broadcast").disabled, false);
    assert.equal(elements.get("toggle-camera").disabled, false);
    assert.equal(connections[0].closeCount, 0);
    assert.equal(frameTimers(timers).length, 0, "合成計時器已停止");
    assert.equal(elements.get("screen-note").textContent, "你已在瀏覽器停止共用，已切回鏡頭；直播持續中。");
    assert.equal(lastMedia(outgoing).screen_sharing, false);
    assert.equal(elements.get("toggle-screen").textContent, "分享螢幕");

    elements.get("toggle-screen").click();
    await settle();
    assert.equal(calls.length, 2);
    assert.equal(lastMedia(outgoing).screen_sharing, true);
    assert.match(elements.get("screen-note").textContent, /^分享中/, "舊提示已清除");
  });
});

test("勾選一併分享分頁聲音：與麥克風、背景音樂混音送出；麥克風靜音時照常；切回鏡頭後中斷，沒有聲音時說明", async () => {
  const stream = hdStream();
  const withAudio = makeDisplayStream({ audio: true });
  const { calls, display: getDisplayMedia } = displayMedia(withAudio, makeDisplayStream());
  await withPage("broadcast", { capture: async () => stream, display: getDisplayMedia, audio: true }, async (context) => {
    const { elements, connections, outgoing, audio } = context;
    chooseMusic(elements);
    await startWithViewers(context, stream, ["viewer-one"]);
    assert.equal(audio.contexts.length, 0);
    elements.get("screen-audio").checked = true;
    elements.get("toggle-screen").click();
    assert.equal(calls[0].audio, true, "勾選後才要求分頁聲音");
    await settle();

    const [mixContext] = audio.contexts;
    const graph = mixerGraph(mixContext);
    const tabSource = mixContext.nodes.find((node) => node.kind === "microphone" && node.stream === withAudio);
    const tabGain = mixContext.nodes.filter((node) => node.kind === "gain")[3];
    assert.deepEqual(tabSource.outputs, [tabGain]);
    assert.deepEqual(tabGain.outputs, [graph.destination], "分頁聲音進混音軌");
    assert.deepEqual(graph.monitorGain.outputs, [mixContext.destination], "不進本機監聽");
    assert.deepEqual(audioSender(connections[0]).replaced, [graph.track]);
    assert.ok(mixContext.resumeCount >= 1, "恢復被暫停的 AudioContext");
    assert.equal(elements.get("screen-note").textContent, "分享中：分頁聲音已和麥克風、背景音樂一起混音送出。");
    assert.equal(elements.get("screen-audio").disabled, true, "分享中鎖定");

    await Promise.all(elements.get("music-toggle").click());
    await settle();
    assert.equal(audio.elements[0].paused, false, "背景音樂同時播放");
    assert.equal(audio.contexts.length, 1, "同一個混音器");
    const micTrack = stream.getAudioTracks()[0];
    elements.get("toggle-mic").click();
    await settle();
    assert.equal(micTrack.enabled, false);
    assert.equal(graph.track.enabled, true, "混音軌保持啟用");
    assert.equal(tabSource.disconnected, false, "分頁聲音照常");
    assert.deepEqual(lastMedia(outgoing), { stream_id: "stream-one", camera_enabled: true, mic_enabled: false, screen_sharing: true });

    elements.get("toggle-screen").click();
    await settle();
    assert.equal(tabSource.disconnected, true, "切回鏡頭後中斷分頁聲音");
    assert.equal(audioSender(connections[0]).track, graph.track, "混音器保留到停播");
    assert.equal(audio.elements[0].paused, false, "背景音樂不受影響");
    assert.ok(withAudio.getTracks().every((track) => track.stopCount === 1));

    elements.get("toggle-screen").click();
    await settle();
    assert.equal(calls[1].audio, true);
    assert.equal(elements.get("screen-note").textContent,
      "這次分享沒有聲音：只有分享 Chrome／Edge 分頁，並在選擇視窗開啟分頁音訊時，才能一併分享聲音。");
    assert.equal(connections[0].closeCount, 0);
  });
});

test("在選擇視窗按取消時維持鏡頭並說明；其他擷取錯誤顯示原因", async () => {
  const stream = hdStream();
  const cancelled = Object.assign(new Error("test-only cancelled"), { name: "NotAllowedError" });
  const busy = Object.assign(new Error("test-only busy"), { name: "NotReadableError" });
  const { calls, display: getDisplayMedia } = displayMedia(cancelled, busy);
  await withPage("broadcast", { capture: async () => stream, display: getDisplayMedia }, async (context) => {
    const { elements, connections, outgoing } = context;
    await startWithViewers(context, stream, ["viewer-one"]);
    const toggle = elements.get("toggle-screen");
    toggle.click();
    await settle();
    assert.equal(calls.length, 1);
    assert.equal(videoSender(connections[0]).replaced.length, 0, "畫面維持鏡頭");
    assert.equal(elements.get("screen-note").textContent, "已取消分享螢幕（或系統未允許瀏覽器錄製螢幕），畫面維持鏡頭。");
    assert.equal(elements.get("effects-error").textContent, "", "取消不算錯誤");
    assert.equal(toggle.disabled, false);
    assert.equal(toggle.textContent, "分享螢幕");
    assert.equal(countEvents(outgoing, "broadcast:media"), 0);
    assert.ok(elements.get("filter-bar").children.every((button) => !button.disabled));

    toggle.click();
    await settle();
    assert.equal(elements.get("effects-error").textContent, "無法擷取螢幕畫面，請關閉其他正在錄影或分享螢幕的軟體後再試。");
    assert.equal(videoSender(connections[0]).replaced.length, 0);
    assert.equal(connections[0].closeCount, 0);
  });
});

test("分享中關閉攝影機只隱藏小視窗、螢幕照常送出；停播釋放螢幕擷取，下次開播從鏡頭開始", async () => {
  const stream = hdStream();
  const display = makeDisplayStream();
  const { display: getDisplayMedia } = displayMedia(display);
  await withPage("broadcast", { capture: async () => stream, display: getDisplayMedia }, async (context) => {
    const { elements, socket, connections, outgoing, timers } = context;
    screenPreview(elements);
    await startWithViewers(context, stream, ["viewer-one"]);
    elements.get("toggle-screen").click();
    await settle();
    const canvas = elements.get("filter-canvas");
    const composite = canvas.captures[0].track;
    const cameraTrack = stream.getVideoTracks()[0];

    elements.get("toggle-camera").click();
    await settle();
    assert.equal(cameraTrack.enabled, false);
    assert.equal(composite.enabled, true, "螢幕照常送出");
    const overlays = canvas.context.overlays.length;
    const draws = canvas.context.draws.length;
    nextFrame(timers);
    assert.equal(canvas.context.draws.length, draws + 1, "螢幕持續繪製");
    assert.equal(canvas.context.overlays.length, overlays, "小視窗隱藏");
    assert.deepEqual(lastMedia(outgoing), { stream_id: "stream-one", camera_enabled: false, mic_enabled: true, screen_sharing: true });
    elements.get("toggle-camera").click();
    await settle();
    nextFrame(timers);
    assert.equal(canvas.context.overlays.length, overlays + 1, "開回攝影機後小視窗恢復");

    elements.get("stop-broadcast").click();
    await settle();
    assert.ok(display.getTracks().every((track) => track.stopCount === 1 && track.onended === null), "螢幕擷取已停止");
    assert.ok(stream.getTracks().every((track) => track.stopCount === 1));
    assert.equal(composite.stopCount, 1);
    assert.equal(timers.size, 0, "沒有殘留的計時器");
    assert.equal(elements.get("screen-video").srcObject, null);
    assert.equal(elements.get("screen-video").hidden, true);
    assert.equal(elements.get("toggle-screen").disabled, true);
    assert.equal(elements.get("toggle-screen").textContent, "分享螢幕");
    assert.equal(elements.get("screen-pip").checked, true, "勾選保留");
    assert.equal(countEvents(outgoing, "broadcast:stop"), 1);

    await startHost(context, stream);
    socket.server("viewer:joined", { viewer_id: "viewer-new", stream_id: "stream-one", connection_id: "viewer-new-connection" });
    await settle();
    const joined = connections.at(-1);
    assert.equal(joined.tracks.find((item) => item.track.kind === "video").track, cameraTrack, "新的一場從鏡頭開始");
    assert.equal(videoSender(joined).applied.at(-1).degradationPreference, "maintain-framerate");
    assert.equal(elements.get("toggle-screen").attributes.get("aria-pressed"), "false");
  });
});

test("選擇畫面期間停播或斷線時，遲到的螢幕擷取直接停止，不會送給觀眾", async () => {
  const stream = hdStream();
  for (const end of ["stop", "disconnect"]) {
    const display = makeDisplayStream({ audio: true });
    const picker = deferred();
    const { display: getDisplayMedia } = displayMedia(picker.promise);
    await withPage("broadcast", { capture: async () => stream, display: getDisplayMedia }, async (context) => {
      const { elements, socket, connections, outgoing } = context;
      await startWithViewers(context, stream, ["viewer-one"]);
      elements.get("toggle-screen").click();
      await settle();
      if (end === "stop") elements.get("stop-broadcast").click();
      else socket.disconnect();
      await settle();
      picker.resolve(display);
      await settle();
      assert.ok(display.getTracks().every((track) => track.stopCount === 1), end);
      assert.equal(elements.get("screen-video").srcObject, null);
      assert.equal(videoSender(connections[0]).replaced.length, 0);
      assert.ok(!outgoing.some((item) => item.event === "broadcast:media" && item.payload.screen_sharing), "沒有回報分享");
      assert.equal(elements.get("toggle-screen").textContent, "分享螢幕");
      assert.equal(elements.get("toggle-screen").disabled, true);
    });
  }
});

test("觀眾頁依 stream:state 顯示「螢幕分享中」標籤，切換時不重新建立影音連線", async () => {
  await withPage("watch", { state: liveState() }, async ({ elements, socket, connections, outgoing }) => {
    const badge = elements.get("screen-badge");
    assert.equal(badge.hidden, true);
    socket.server("peer:prepare", { peer_id: "host", stream_id: "stream-one", connection_id: "connection-one" });
    assert.equal(connections.length, 1);
    socket.server("stream:state", { ...liveState(), screen_sharing: true });
    assert.equal(badge.hidden, false);
    assert.equal(connections[0].closeCount, 0, "同一場只更新標籤");
    assert.equal(countEvents(outgoing, "viewer:retry"), 0);
    assert.equal(elements.get("media-state").textContent, "攝影機：開啟｜麥克風：開啟");
    socket.server("stream:state", { ...liveState(), screen_sharing: false });
    assert.equal(badge.hidden, true);
    socket.server("stream:state", { ...liveState(), screen_sharing: true });
    socket.server("stream:state", waitingState);
    assert.equal(badge.hidden, true, "停播時隱藏");
    socket.server("stream:state", { ...liveState("host", "stream-two"), screen_sharing: true });
    assert.equal(badge.hidden, false);
    socket.disconnect();
    assert.equal(badge.hidden, true, "斷線時隱藏");
  });
});

test("觀眾只在當前同台鏡頭可切換版面，分享螢幕或換場恢復原始播放", async () => {
  let cohost;
  await withPage("watch", { state: liveState(), attachCohost: (page) => { cohost = page; } },
    async ({ elements, socket, connections, outgoing }) => {
      const button = elements.get("cohost-layout-toggle");
      const video = elements.get("remote-video");
      const canvas = elements.get("cohost-layout-canvas");
      assert.equal(button.hidden, true);
      socket.server("peer:prepare", { peer_id: "host", stream_id: "stream-one", connection_id: "connection-one" });
      Object.assign(video, { paused: true, readyState: 2 });
      const stream = makeStream();
      connections[0].ontrack({ streams: [stream], track: stream.getVideoTracks()[0] });
      cohost.setSplitLayout("stream-one");
      assert.equal(button.hidden, false);
      assert.equal(canvas.hidden, false);

      button.click();
      assert.equal(canvas.hidden, true);
      assert.equal(video.srcObject, stream);
      assert.equal(connections[0].closeCount, 0);
      assert.equal(countEvents(outgoing, "viewer:retry"), 0);
      button.click();
      socket.server("stream:state", { ...liveState(), screen_sharing: true });
      assert.equal(button.hidden, true);
      assert.equal(canvas.hidden, true);
      socket.server("stream:state", liveState());
      assert.equal(button.hidden, false);
      assert.equal(canvas.hidden, false);

      socket.server("stream:state", liveState("host", "stream-two"));
      assert.equal(button.hidden, true);
      assert.equal(canvas.hidden, true);
      cohost.setSplitLayout("stream-one");
      assert.equal(button.hidden, true, "舊場次的通知不影響目前的畫面");
    });
});

// ===== 延遲測試 =====
const LATENCY_START = {
  ok: true, test_id: "test-one", stream_id: "stream-one", samples: 10, interval_ms: 1000, lead_in_ms: 1000, tail_ms: 1000,
};
// 延遲測試的時鐘校正是 8 次依序的 ACK，比一般操作多幾輪 microtask。
async function settleLong() {
  for (let round = 0; round < 6; round += 1) await settle();
}
const markerFills = (canvas) => canvas.context.fills.filter((fill) => fill.style === "#000000" || fill.style === "#ffffff");
// 主播頁的假伺服器：伺服器時間比主播的 performance.now() 快 5000 ms。
function latencyHost(clock, { start = (_payload, ack) => ack(null, LATENCY_START), ping } = {}) {
  return {
    now: () => clock.now,
    handlers: {
      "latency:clock": ping || ((_payload, ack) => ack(null, { ok: true, server_time: clock.now + 5000 })),
      "latency:start": start,
    },
  };
}

test("延遲測試：直播中才能按；校正時鐘並通知伺服器，原始畫面暫時改送帶標記的 canvas 軌，每個編號送一次時間，約 12 秒後自動換回鏡頭軌", async () => {
  const stream = hdStream();
  const clock = { now: 50_000 };
  await withPage("broadcast", { capture: async () => stream, ...latencyHost(clock) }, async (context) => {
    const { elements, socket, connections, outgoing, timers } = context;
    const button = elements.get("latency-test");
    const status = elements.get("latency-test-status");
    assert.equal(button.disabled, true, "開播前停用");
    assert.match(status.textContent, /^開播後可測量「畫面送出到觀眾顯示」/);
    await startWithViewers(context, stream, ["viewer-one", "viewer-two"]);
    assert.equal(button.disabled, false);
    const offers = countEvents(outgoing, "webrtc:offer");
    const connectCount = socket.connectCount;
    button.click();
    await settleLong();
    assert.equal(countEvents(outgoing, "latency:clock"), 8, "依序校正時鐘 8 次");
    assert.deepEqual({ ...outgoing.find((item) => item.event === "latency:start").payload },
      { stream_id: "stream-one", clock_error_ms: 0 });
    const canvas = elements.get("filter-canvas");
    const marked = canvas.captures[0].track;
    for (const connection of connections) {
      assert.deepEqual(videoSender(connection).replaced, [marked], "每位觀眾換成帶標記的 canvas 軌");
      assert.equal(audioSender(connection).replaced.length, 0, "聲音不動");
    }
    assert.equal(connections.length, 2, "沒有建立新的 RTCPeerConnection");
    assert.ok(connections.every((connection) => connection.closeCount === 0));
    assert.equal(countEvents(outgoing, "webrtc:offer"), offers, "沒有重新送 offer");
    assert.equal(socket.connectCount, connectCount, "signaling 沒有重新連線");
    assert.equal(canvas.context.draws.at(-1).filter, "none", "原始畫面不套濾鏡");
    assert.deepEqual(markerFills(canvas).map((fill) => fill.style), Array(4).fill(["#000000", "#ffffff"]).flat(), "第一格就畫準備標記（編號 0）");
    assert.equal(button.disabled, true, "測試中不能重複按");
    assert.equal(button.textContent, "延遲測試中…");
    assert.equal(status.textContent, "延遲測試進行中：已送出 0／10 個標記（畫面左上角的黑白方塊）。");
    assert.equal(countEvents(outgoing, "latency:mark"), 0, "準備標記不送時間");
    assert.deepEqual(pressedFilters(elements), ["original"], "濾鏡選擇不變");

    for (let seq = 1; seq <= 10; seq += 1) {
      clock.now = 50_000 + seq * 1000;
      nextFrame(timers);
      clock.now += 67;
      nextFrame(timers);
    }
    const marks = outgoing.filter((item) => item.event === "latency:mark").map((item) => ({ ...item.payload }));
    assert.deepEqual(marks.map((mark) => mark.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], "每個編號只送一次");
    assert.deepEqual(marks[0], { test_id: "test-one", seq: 1, sent_at: 56_000 }, "送出時間換算成伺服器時間");
    assert.equal(status.textContent, "延遲測試進行中：已送出 10／10 個標記（畫面左上角的黑白方塊）。");
    assert.equal(countEvents(outgoing, "latency:stop"), 0);

    clock.now = 62_000;
    nextFrame(timers);
    await settleLong();
    assert.deepEqual({ ...outgoing.find((item) => item.event === "latency:stop").payload }, { test_id: "test-one", reason: "done" });
    const cameraTrack = stream.getVideoTracks()[0];
    for (const connection of connections) assert.equal(videoSender(connection).track, cameraTrack, "測完換回鏡頭軌");
    assert.equal(marked.stopCount, 1, "canvas 軌已停止");
    assert.equal(cameraTrack.stopCount, 0);
    assert.equal(frameTimers(timers).length, 0, "停止繪製");
    assert.ok(![...timers.values()].some((timer) => timer.delay === 17_000), "保險計時器已清除");
    assert.equal(canvas.hidden, true);
    assert.equal(status.textContent, "延遲測試完成：已送出 10 個標記，結果顯示在各觀眾頁。");
    assert.equal(button.disabled, false, "可以再測一次");
    assert.equal(button.textContent, "延遲測試");
    assert.ok(connections.every((connection) => connection.closeCount === 0));
  });
});

test("延遲測試中開著濾鏡沿用同一條 canvas 軌且濾鏡照常，測完保留濾鏡；中途關閉攝影機時取消並通知伺服器；停播時取消且不殘留計時器", async () => {
  const stream = hdStream();
  const clock = { now: 10_000 };
  await withPage("broadcast", { capture: async () => stream, ...latencyHost(clock) }, async (context) => {
    const { elements, connections, outgoing, timers } = context;
    const button = elements.get("latency-test");
    const status = elements.get("latency-test-status");
    await startWithViewers(context, stream, ["viewer-one"]);
    filterButton(elements, "grayscale").click();
    await settle();
    const canvas = elements.get("filter-canvas");
    const filtered = canvas.captures[0].track;
    button.click();
    await settleLong();
    assert.equal(canvas.captures.length, 1, "沿用濾鏡的 canvas 軌");
    assert.deepEqual(videoSender(connections[0]).replaced, [filtered], "不再 replaceTrack");
    const fillsBefore = markerFills(canvas).length;
    nextFrame(timers);
    assert.equal(canvas.context.draws.at(-1).filter, "grayscale(1)", "濾鏡照常");
    assert.equal(markerFills(canvas).length, fillsBefore + 8, "每格都畫標記");
    clock.now += 12_000;
    nextFrame(timers);
    await settleLong();
    assert.equal(countEvents(outgoing, "latency:stop"), 1);
    assert.equal(videoSender(connections[0]).track, filtered, "測完仍送濾鏡畫面");
    assert.equal(filtered.stopCount, 0);
    assert.deepEqual(pressedFilters(elements), ["grayscale"]);
    const fillsAfter = canvas.context.fills.length;
    nextFrame(timers);
    assert.equal(canvas.context.fills.length, fillsAfter, "測完不再畫標記");

    // 測試中關閉攝影機：觀眾看不到標記，直接取消並通知伺服器。
    button.click();
    await settleLong();
    elements.get("toggle-camera").click();
    await settleLong();
    assert.deepEqual({ ...outgoing.filter((item) => item.event === "latency:stop").at(-1).payload },
      { test_id: "test-one", reason: "cancelled" });
    assert.equal(status.textContent, "測試期間關閉了攝影機，延遲測試已取消。");
    assert.equal(button.disabled, true, "攝影機關閉時不能測");
    assert.equal(videoSender(connections[0]).track, filtered, "濾鏡畫面照舊（黑畫面）");
    elements.get("toggle-camera").click();
    await settle();
    assert.equal(button.disabled, false);

    // 測試中停播：伺服器停播時已清除測試，不另外送 stop；所有計時器（含保險計時器）清除。
    button.click();
    await settleLong();
    const stops = countEvents(outgoing, "latency:stop");
    elements.get("stop-broadcast").click();
    await settleLong();
    assert.equal(countEvents(outgoing, "latency:stop"), stops);
    assert.equal(timers.size, 0);
    assert.equal(status.textContent, "直播已結束，延遲測試已取消。");
    assert.equal(button.disabled, true);
  });
});

test("螢幕分享（不開小視窗）時延遲測試改送 canvas：只有螢幕畫面加標記、不畫鏡頭小視窗，關鏡頭不影響；測完換回螢幕軌", async () => {
  const stream = hdStream();
  const display = makeDisplayStream();
  const { display: getDisplayMedia } = displayMedia(display);
  const clock = { now: 0 };
  await withPage("broadcast", { capture: async () => stream, display: getDisplayMedia, ...latencyHost(clock) }, async (context) => {
    const { elements, connections, outgoing, timers } = context;
    await startWithViewers(context, stream, ["viewer-one"]);
    elements.get("screen-pip").checked = false;
    elements.get("screen-pip").fire("change");
    elements.get("toggle-screen").click();
    await settle();
    const [screenTrack] = display.getVideoTracks();
    assert.equal(videoSender(connections[0]).track, screenTrack);
    elements.get("latency-test").click();
    await settleLong();
    const canvas = elements.get("filter-canvas");
    const marked = canvas.captures[0].track;
    assert.equal(videoSender(connections[0]).track, marked, "改送帶標記的 canvas 軌");
    assert.equal(canvas.context.draws.at(-1).source, elements.get("screen-video"), "畫的是分享的螢幕");
    assert.equal(canvas.context.overlays.length, 0, "沒勾小視窗就不畫鏡頭");
    assert.equal(markerFills(canvas).length, 8);
    elements.get("toggle-camera").click();
    await settle();
    nextFrame(timers);
    assert.equal(canvas.context.overlays.length, 0);
    assert.equal(countEvents(outgoing, "latency:stop"), 0, "分享螢幕時關鏡頭不影響測試");
    clock.now = 12_000;
    nextFrame(timers);
    await settleLong();
    assert.equal(videoSender(connections[0]).track, screenTrack, "測完換回螢幕軌");
    assert.equal(marked.stopCount, 1);
    assert.equal(screenTrack.stopCount, 0, "螢幕分享持續");
    assert.equal(lastMedia(outgoing).screen_sharing, true);
    assert.ok(connections.every((connection) => connection.closeCount === 0));
  });
});

test("伺服器拒絕延遲測試（例如限流）或無法校正時鐘時顯示原因，畫面與觀眾不受影響", async () => {
  const limited = (_payload, ack) => ack(null, {
    ok: false, code: "RATE_LIMITED", error: "延遲測試太頻繁，請稍候再試（每 60 秒最多 3 次）。",
  });
  for (const [options, expected] of [
    [{ start: limited }, "延遲測試未開始：延遲測試太頻繁，請稍候再試（每 60 秒最多 3 次）。"],
    [{ ping: limited }, "無法與伺服器校正時鐘，延遲測試未開始；請稍後再試。"],
  ]) {
    const stream = hdStream();
    await withPage("broadcast", { capture: async () => stream, ...latencyHost({ now: 0 }, options) }, async (context) => {
      const { elements, connections, outgoing } = context;
      await startWithViewers(context, stream, ["viewer-one"]);
      elements.get("latency-test").click();
      await settleLong();
      assert.equal(elements.get("latency-test-status").textContent, expected);
      assert.equal(elements.get("filter-canvas").captures.length, 0, "沒有改用 canvas");
      assert.equal(videoSender(connections[0]).replaced.length, 0);
      assert.equal(countEvents(outgoing, "latency:stop"), 0, "沒有開始就不用通知結束");
      assert.equal(elements.get("latency-test").disabled, false, "可以稍後再試");
    });
  }
});

test("觀眾頁收到延遲測試：校正時鐘、逐格偵測標記，顯示每次結果與平均，和估計延遲分開；結束後停止讀畫面，換場時中斷", async () => {
  const clock = { now: 20_000 };
  let screenCode = null;
  const startEvent = (overrides = {}) => ({
    phase: "start", test_id: "test-one", stream_id: "stream-one", samples: 3,
    interval_ms: 1000, lead_in_ms: 1000, tail_ms: 1000, host_clock_error_ms: 1.5, ...overrides,
  });
  await withPage("watch", {
    state: liveState(), now: () => clock.now, markerCode: () => screenCode,
    // 伺服器時間比觀眾的 performance.now() 慢 2000 ms。
    handlers: { "latency:clock": (_payload, ack) => ack(null, { ok: true, server_time: clock.now - 2000 }) },
  }, async ({ elements, socket, outgoing, timers, markerCanvases }) => {
    const video = elements.get("remote-video");
    const frames = new Map();
    const cancelled = [];
    let handle = 0;
    let presented = 0;
    video.requestVideoFrameCallback = (callback) => { frames.set(++handle, callback); return handle; };
    video.cancelVideoFrameCallback = (id) => { cancelled.push(id); frames.delete(id); };
    // 模擬顯示一格：畫面上的標記為 code，預計顯示時間為 displayTime（觀眾本機時間）。
    const present = (code, displayTime) => {
      screenCode = code;
      const pending = [...frames.values()];
      frames.clear();
      presented += 1;
      for (const callback of pending) {
        callback(displayTime - 5, { expectedDisplayTime: displayTime, width: 1280, height: 720, presentedFrames: presented });
      }
    };
    const status = elements.get("latency-status");
    socket.server("latency:test", startEvent({ test_id: "other", stream_id: "stream-two" }));
    socket.server("latency:test", startEvent({ test_id: "bad", samples: 99 }));
    socket.server("latency:test", startEvent({ test_id: "bad", host_clock_error_ms: -1 }));
    assert.equal(frames.size, 0, "別場或格式不正確的測試不理會");
    socket.server("latency:test", startEvent());
    await settleLong();
    assert.equal(countEvents(outgoing, "latency:clock"), 8, "觀眾也校正時鐘");
    assert.equal(frames.size, 1, "開始逐格偵測");
    assert.equal(status.textContent, "延遲測試中：已量到 0／3 次…");

    present(0, 20_100);
    present(0, 20_167);
    present(1, 21_180);
    present(1, 21_247);
    // 送出時間（伺服器時間）19000；觀眾顯示 21180 − 2000 ＝ 19180，延遲 180 ms。
    socket.server("latency:mark", { test_id: "test-one", stream_id: "stream-one", seq: 1, sent_at: 19_000 });
    // 標記的送出時間也可能比畫面晚到。
    present(2, 22_200);
    present(2, 22_267);
    socket.server("latency:mark", { test_id: "test-one", stream_id: "stream-one", seq: 2, sent_at: 20_000 });
    socket.server("latency:mark", { test_id: "test-one", stream_id: "stream-one", seq: 3, sent_at: 21_000 });
    socket.server("latency:mark", { test_id: "other", stream_id: "stream-one", seq: 3, sent_at: 0 });
    // 舊編號再次出現不覆蓋已量到的結果。
    present(1, 22_400);
    present(1, 22_467);
    assert.equal(status.textContent, "延遲測試中：已量到 2／3 次…");
    const [reader] = markerCanvases;
    assert.equal(reader.context.reads[0].source, video, "從播放中的影片讀標記");
    assert.deepEqual(reader.context.reads[0].args, [22, 22, 144, 72, 0, 0, 32, 16], "只讀左上角的標記區");

    socket.server("latency:test", { phase: "end", test_id: "test-one", stream_id: "stream-one", reason: "done" });
    assert.equal(status.textContent, "延遲測試完成：成功 2／3 次。");
    assert.equal(elements.get("latency-summary").textContent, "平均 190 ms（最小 180、最大 200；成功 2／3 次）");
    assert.deepEqual(elements.get("latency-results").children.map((item) => item.textContent),
      ["#1　180 ms", "#2　200 ms", "#3　未偵測到標記"]);
    assert.equal(elements.get("latency-error").hidden, false);
    assert.equal(elements.get("latency-error").textContent,
      "時鐘校正誤差上限 ±2 ms（主播 ±2、本機 ±0）；每個樣本另有 0～1 格的影格時間差。");
    assert.equal(elements.get("stat-latency").textContent, "—", "估計延遲另外顯示，不受影響");
    assert.equal(cancelled.length, 1, "結束時停止偵測");
    assert.equal(frames.size, 0);
    assert.ok(![...timers.values()].some((timer) => timer.delay === 10_000), "本機結束計時器已清除");
    const reads = reader.context.reads.length;
    present(3, 23_000);
    assert.equal(reader.context.reads.length, reads, "測試結束後不再讀畫面");

    // 下一次測試進行中換場：中斷並停止偵測，已量到的次數保留在說明中。
    socket.server("latency:test", startEvent({ test_id: "test-two" }));
    await settleLong();
    assert.equal(frames.size, 1);
    socket.server("stream:state", waitingState);
    assert.equal(status.textContent, "直播已結束或重新開播，延遲測試中斷（已量到 0／3 次）。");
    assert.equal(frames.size, 0);
  });
});

// ===== 觀眾自選畫質 =====
const QUALITY_KEY = "streamtogether.quality";
const qualityReports = (outgoing) => outgoing.filter((item) => item.event === "quality:report").map((item) => item.payload);
const qualitySets = (outgoing) => outgoing.filter((item) => item.event === "quality:set").map((item) => item.payload);
const joinedWith = (viewer, quality, stream = "stream-one") => ({
  viewer_id: viewer, stream_id: stream, connection_id: `${viewer}-connection`, ...(quality ? { quality } : {}),
});
const qualityChange = (viewer, quality, overrides = {}) => ({
  viewer_id: viewer, stream_id: "stream-one", connection_id: `${viewer}-connection`, quality, ...overrides,
});
const latestEncoding = (connection) => videoSender(connection).applied.at(-1).encodings[0];

test("觀眾自選畫質：主播只調整那位觀眾的 sender、其他觀眾不變；套用後回報給該觀眾，改回自動時還原", async () => {
  const stream = hdStream();
  await withPage("broadcast", { capture: async () => stream }, async (context) => {
    const { elements, socket, connections, outgoing } = context;
    const text = () => elements.get("broadcast-quality").textContent;
    await startHost(context, stream);
    socket.server("viewer:joined", joinedWith("viewer-low", "low"));
    socket.server("viewer:joined", joinedWith("viewer-auto", "auto"));
    await settle();
    const [low, auto] = connections;
    assert.equal(latestEncoding(low).maxBitrate, 400_000);
    assert.equal(latestEncoding(low).scaleResolutionDownBy, 2, "720p 縮到 360p");
    assert.equal(latestEncoding(auto).maxBitrate, 2_500_000, "其他觀眾維持平分的上限");
    assert.equal("scaleResolutionDownBy" in latestEncoding(auto), false, "沒選過的觀眾完全不寫縮小倍率，與原本相同");
    assert.deepEqual(qualityReports(outgoing), [{
      target_id: "viewer-low", stream_id: "stream-one", connection_id: "viewer-low-connection", quality: "low", applied: true,
    }]);
    assert.match(text(), /每位觀眾影像上限 2\.50 Mbps（其中 1 位觀眾自選較低畫質）$/);

    // 觀眾數變動重新平分：自選的觀眾仍取較小值，不重複回報；舊版伺服器沒附 quality 時視為自動。
    socket.server("viewer:joined", joinedWith("viewer-three"));
    await settle();
    assert.equal(latestEncoding(low).maxBitrate, 400_000);
    assert.equal(latestEncoding(auto).maxBitrate, 2_000_000);
    assert.equal(latestEncoding(connections[2]).maxBitrate, 2_000_000);
    assert.equal(qualityReports(outgoing).length, 1);

    // 改選中：只重新設定這位觀眾。
    const untouched = videoSender(auto).applied.length;
    socket.server("viewer:quality", qualityChange("viewer-low", "medium"));
    await settle();
    assert.equal(latestEncoding(low).maxBitrate, 800_000);
    assert.equal(latestEncoding(low).scaleResolutionDownBy, 1.5, "720p 縮到 480p");
    assert.equal(videoSender(auto).applied.length, untouched, "其他觀眾的 sender 完全不動");
    assert.equal(qualityReports(outgoing).at(-1).quality, "medium");

    // 過期的配對、別場直播或未知代號都不處理。
    const applied = videoSender(low).applied.length;
    socket.server("viewer:quality", qualityChange("viewer-low", "low", { connection_id: "old-connection" }));
    socket.server("viewer:quality", qualityChange("viewer-low", "ultra"));
    socket.server("viewer:quality", qualityChange("viewer-auto", "low", { stream_id: "stream-two" }));
    socket.server("viewer:quality", null);
    await settle();
    assert.equal(videoSender(low).applied.length, applied);
    assert.equal(videoSender(auto).applied.length, untouched);

    // 改回自動：倍率還原成 1、回到平分的上限；「自動」不需要回報。
    const reports = qualityReports(outgoing).length;
    socket.server("viewer:quality", qualityChange("viewer-low", "auto"));
    await settle();
    assert.equal(latestEncoding(low).scaleResolutionDownBy, 1);
    assert.equal(latestEncoding(low).maxBitrate, 2_000_000);
    assert.equal(qualityReports(outgoing).length, reports);
    assert.match(text(), /每位觀眾影像上限 2\.00 Mbps$/);

    // 再選一次低：重新回報。
    socket.server("viewer:quality", qualityChange("viewer-low", "low"));
    await settle();
    assert.equal(qualityReports(outgoing).at(-1).quality, "low");
    assert.equal(qualityReports(outgoing).length, reports + 1);
  });
});

test("主播的瀏覽器不支援縮小解析度：那位觀眾改回自動並回報失敗，其他觀眾與主播頁不受影響", async () => {
  const stream = hdStream();
  await withPage("broadcast", { capture: async () => stream }, async (context) => {
    const { elements, socket, connections, outgoing } = context;
    await startHost(context, stream);
    socket.server("viewer:joined", joinedWith("viewer-low", "low"));
    socket.server("viewer:joined", joinedWith("viewer-auto", "auto"));
    // 在佇列中的 setParameters 執行前，讓第一位觀眾的 sender 拒絕縮小倍率（像不支援的瀏覽器）。
    const sender = videoSender(connections[0]);
    const original = sender.setParameters.bind(sender);
    sender.setParameters = async (parameters) => {
      if (parameters.encodings.some((encoding) => encoding.scaleResolutionDownBy > 1)) throw new Error("test-only unsupported");
      return original(parameters);
    };
    await settle();
    assert.deepEqual(qualityReports(outgoing), [{
      target_id: "viewer-low", stream_id: "stream-one", connection_id: "viewer-low-connection", quality: "low", applied: false,
    }]);
    assert.equal(latestEncoding(connections[0]).maxBitrate, 2_500_000, "改用自動的上限");
    assert.equal("scaleResolutionDownBy" in latestEncoding(connections[0]), false);
    assert.equal(latestEncoding(connections[1]).maxBitrate, 2_500_000);
    assert.doesNotMatch(elements.get("broadcast-quality").textContent, /自選較低畫質|未套用/);
    assert.equal(elements.get("broadcast-error").textContent, "");
    assert.equal(outgoing.filter((item) => item.event === "webrtc:offer").length, 2, "連線照常建立");
  });
});

test("開播 ACK 前抵達的觀眾改選畫質，建立連線時直接套用；過期的配對不採用", async () => {
  const stream = hdStream();
  let startAck;
  await withPage("broadcast", {
    capture: async () => stream,
    handlers: { "broadcast:start": (_payload, ack) => { startAck = ack; } },
  }, async ({ elements, socket, connections, outgoing }) => {
    elements.get("start-broadcast").click();
    await settle();
    const state = liveState(socket.id);
    socket.server("stream:state", state);
    socket.server("viewer:joined", joinedWith("viewer-one", "auto"));
    socket.server("viewer:quality", qualityChange("viewer-one", "medium"));
    socket.server("viewer:quality", qualityChange("viewer-one", "low", { connection_id: "stale-connection" }));
    assert.equal(connections.length, 0);
    startAck(null, { ok: true, state });
    await settle();
    assert.equal(latestEncoding(connections[0]).scaleResolutionDownBy, 1.5);
    assert.equal(latestEncoding(connections[0]).maxBitrate, 800_000);
    assert.equal(qualityReports(outgoing).at(-1).quality, "medium");
  });
});

test("分享螢幕或切回鏡頭時，自選中畫質的觀眾依送出影像的短邊重算縮小倍率", async () => {
  const stream = hdStream();
  const display = makeDisplayStream();
  const { display: getDisplayMedia } = displayMedia(display);
  await withPage("broadcast", { capture: async () => stream, display: getDisplayMedia }, async (context) => {
    const { elements, socket, connections } = context;
    await startHost(context, stream);
    socket.server("viewer:joined", joinedWith("viewer-medium", "medium"));
    socket.server("viewer:joined", joinedWith("viewer-auto", "auto"));
    await settle();
    const [medium, auto] = connections;
    assert.equal(latestEncoding(medium).scaleResolutionDownBy, 1.5);
    elements.get("screen-pip").checked = false;
    elements.get("toggle-screen").click();
    await settle();
    assert.equal(videoSender(medium).track, display.getVideoTracks()[0]);
    assert.equal(latestEncoding(medium).scaleResolutionDownBy, 2.25, "1080p 螢幕也縮到 480p");
    assert.equal(videoSender(medium).applied.at(-1).degradationPreference, "maintain-resolution");
    assert.equal("scaleResolutionDownBy" in latestEncoding(auto), false, "自動的觀眾不受影響");
    elements.get("toggle-screen").click();
    await settle();
    assert.equal(videoSender(medium).track, stream.getVideoTracks()[0]);
    assert.equal(latestEncoding(medium).scaleResolutionDownBy, 1.5, "切回 720p 鏡頭");
  });
});

test("觀眾頁畫質選單：預設自動不送事件；改選後送出並等待主播回報，只採用目前連線與目前選擇的回報", async () => {
  const storage = fakeStorage();
  await withPage("watch", { state: liveState(), localStorage: storage }, async ({ elements, socket, outgoing }) => {
    const select = elements.get("quality-select");
    const note = () => elements.get("quality-note").textContent;
    const choose = async (value) => { select.value = value; select.fire("change"); await settle(); };
    const status = (quality, applied, connection = "connection-one") => {
      socket.server("quality:status", { stream_id: "stream-one", connection_id: connection, quality, applied });
    };
    assert.deepEqual(select.children.map((option) => option.value), ["auto", "high", "medium", "low"]);
    assert.deepEqual(select.children.map((option) => option.textContent), [
      "自動（預設）", "高：原解析度，最高 1.5 Mbps", "中：約 480p，最高 800 kbps", "低：約 360p，最高 400 kbps",
    ]);
    assert.equal(select.value, "auto");
    assert.deepEqual(qualitySets(outgoing), [], "預設自動，與原本相同不送任何事件");
    assert.match(note(), /^自動：與其他觀眾相同/);
    socket.server("peer:prepare", { peer_id: "host", stream_id: "stream-one", connection_id: "connection-one" });

    await choose("low");
    assert.deepEqual(qualitySets(outgoing), [{ quality: "low" }]);
    assert.equal(storage.values.get(QUALITY_KEY), "low", "選擇記在這個瀏覽器");
    assert.equal(note(), "等待主播端套用「低」…");
    status("low", true, "other-connection");
    status("medium", true);
    status("auto", true);
    socket.server("quality:status", null);
    await settle();
    assert.equal(note(), "等待主播端套用「低」…", "其他連線或不是目前選擇的回報不採用");
    status("low", true);
    await settle();
    assert.match(note(), /^已套用「低」：主播只為你降低畫質，其他觀眾不受影響/);

    socket.server("peer:prepare", { peer_id: "host", stream_id: "stream-one", connection_id: "connection-two" });
    assert.equal(note(), "等待主播端套用「低」…", "新的影音連線要等新的回報");
    socket.server("stream:state", waitingState);
    assert.equal(note(), "已記住「低」，開播後由主播端套用。");

    await choose("auto");
    assert.deepEqual(qualitySets(outgoing).at(-1), { quality: "auto" });
    assert.equal(storage.values.get(QUALITY_KEY), "auto");
    assert.match(note(), /^自動：/);
    await choose("__proto__");
    assert.equal(select.value, "auto", "未知代號當作自動");
    assert.equal(qualitySets(outgoing).length, 2, "沒有改變時不送");
  });
});

test("觀眾頁記住的畫質在加入觀眾後才送出；送出中再改選只送最新的；重新連線後再送一次", async () => {
  const storage = fakeStorage({ [QUALITY_KEY]: "medium" });
  const joins = [];
  const sets = [];
  await withPage("watch", {
    state: liveState(), localStorage: storage,
    handlers: {
      "viewer:join": (_payload, ack) => joins.push(ack),
      "quality:set": (payload, ack) => sets.push({ payload, ack }),
    },
  }, async ({ elements, socket }) => {
    const select = elements.get("quality-select");
    const note = () => elements.get("quality-note").textContent;
    assert.equal(select.value, "medium");
    assert.equal(sets.length, 0, "伺服器只接受已加入的觀眾");
    assert.equal(note(), "連線後套用「中」。");
    joins[0](null, { ok: true });
    await settle();
    assert.deepEqual(sets.map((item) => item.payload), [{ quality: "medium" }]);
    assert.equal(note(), "正在送出「中」…");
    select.value = "high";
    select.fire("change");
    select.value = "low";
    select.fire("change");
    await settle();
    assert.equal(sets.length, 1, "等上一次 ACK");
    sets[0].ack(null, { ok: true, quality: "medium", forwarded: true });
    await settle();
    assert.deepEqual(sets.map((item) => item.payload), [{ quality: "medium" }, { quality: "low" }], "只送最新的選擇");

    // 「低」還沒收到 ACK 就斷線：重新連線並加入後，在新連線再送一次。
    socket.disconnect();
    assert.equal(note(), "連線後套用「低」。");
    socket.connect();
    await settle();
    assert.equal(sets.length, 2, "加入前不送");
    // 等待加入 ACK 期間主播重新開播（換場）：這條連線仍已加入，照樣送出。
    socket.server("stream:state", liveState("host", "stream-two"));
    joins[1](null, { ok: true });
    await settle();
    assert.equal(sets.length, 3);
    assert.deepEqual(sets[2].payload, { quality: "low" }, "新連線在伺服器端從自動開始，重新送出");
    // 舊連線遲到的失敗 ACK 不影響新連線。
    sets[1].ack(new Error("test-only late ack"));
    await settle();
    assert.equal(select.value, "low");
    assert.equal(note(), "正在送出「低」…");
    sets[2].ack(null, { ok: true, quality: "low", forwarded: true });
    await settle();
    assert.equal(sets.length, 3);
    assert.equal(note(), "等待主播端套用「低」…");
  });
});

test("觀眾頁被限流時選單改回伺服器記住的值；主播端不支援時改回自動、記住並提示", async () => {
  const storage = fakeStorage();
  let reply = (payload, ack) => ack(null, { ok: true, quality: payload.quality, forwarded: true });
  await withPage("watch", {
    state: liveState(), localStorage: storage,
    handlers: { "quality:set": (payload, ack) => reply(payload, ack) },
  }, async ({ elements, socket, outgoing }) => {
    const select = elements.get("quality-select");
    const note = () => elements.get("quality-note").textContent;
    const choose = async (value) => { select.value = value; select.fire("change"); await settle(); };
    const status = (quality, applied) => {
      socket.server("quality:status", { stream_id: "stream-one", connection_id: "connection-one", quality, applied });
    };
    socket.server("peer:prepare", { peer_id: "host", stream_id: "stream-one", connection_id: "connection-one" });
    await choose("medium");
    status("medium", true);
    await settle();
    assert.match(note(), /^已套用「中」/);

    reply = (_payload, ack) => ack(null, { ok: false, code: "RATE_LIMITED", error: "畫質切換太頻繁，請稍候再試。" });
    await choose("low");
    assert.equal(select.value, "medium", "改回伺服器記住的值");
    assert.equal(storage.values.get(QUALITY_KEY), "medium");
    assert.match(note(), /^畫質切換太頻繁，請稍候再試。已套用「中」/);

    reply = (payload, ack) => ack(null, { ok: true, quality: payload.quality, forwarded: true });
    await choose("low");
    assert.equal(note(), "等待主播端套用「低」…", "成功後清除限流提示");
    status("low", false);
    await settle();
    assert.equal(select.value, "auto");
    assert.equal(storage.values.get(QUALITY_KEY), "auto", "下次開頁面不再嘗試");
    assert.match(note(), /^主播端的瀏覽器不支援調整畫質，已改回「自動」。自動：/);
    assert.equal(qualitySets(outgoing).length, 3, "伺服器已改回自動，不必再送");
    status("low", true);
    await settle();
    assert.match(note(), /^主播端的瀏覽器不支援/, "改回後遲到的回報不採用");

    await choose("high");
    assert.equal(note(), "等待主播端套用「高」…", "重新選擇時清除提示");
  });
});

// ===== 首頁縮圖（主播後台） =====
// 假的縮圖 canvas：記錄繪製來源；toBlob 回傳小於上限的假 JPEG。
function thumbnailCanvases() {
  const created = [];
  const factory = () => {
    const draws = [];
    const canvas = {
      width: 300, height: 150, draws,
      getContext: (type) => (type === "2d" ? {
        fillStyle: "", fillRect() {}, drawImage: (source, ...args) => draws.push({ source, args }),
      } : null),
      toBlob: (callback) => callback({
        type: "image/jpeg", size: 5, arrayBuffer: async () => new Uint8Array([0xff, 0xd8, 0x00, 0xff, 0xd9]).buffer,
      }),
    };
    created.push(canvas);
    return canvas;
  };
  return { created, factory };
}

const thumbnailUploads = (outgoing) => outgoing.filter((item) => item.event === "broadcast:thumbnail");
const thumbnailTimers = (timers, delay) => [...timers].filter(([, timer]) => timer.delay === delay);
async function fireThumbnailTimer(timers, delay) {
  const [[id, timer]] = thumbnailTimers(timers, delay);
  timers.delete(id);
  timer.callback();
  await settle();
}
const pressedThumbnail = (elements) => ["thumbnail-auto", "thumbnail-fix", "thumbnail-upload"]
  .filter((id) => elements.get(id).attributes.get("aria-pressed") === "true");

test("首頁縮圖：開播後才能設定；自動每 30 秒抓送給觀眾的畫面（含濾鏡），固定畫面停止自動，停播後重設且不留計時器", async () => {
  const stream = hdStream();
  const canvases = thumbnailCanvases();
  await withPage("broadcast", { capture: async () => stream, thumbnailCanvas: canvases.factory }, async (context) => {
    const { elements, outgoing, timers, handlers } = context;
    const ids = ["thumbnail-auto", "thumbnail-fix", "thumbnail-upload"];
    assert.ok(ids.every((id) => elements.get(id).disabled), "開播前停用");
    assert.match(elements.get("thumbnail-note").textContent, /開播後可設定/);
    await startHost(context, stream);
    assert.ok(ids.every((id) => !elements.get(id).disabled));
    assert.deepEqual(pressedThumbnail(elements), ["thumbnail-auto"], "預設自動");
    assert.equal(thumbnailTimers(timers, 1500).length, 1, "約 1.5 秒後抓第一張");
    assert.equal(thumbnailUploads(outgoing).length, 0);

    await fireThumbnailTimer(timers, 1500);
    const [first] = thumbnailUploads(outgoing);
    assert.equal(first.payload.stream_id, "stream-one");
    assert.ok(first.payload.image instanceof ArrayBuffer, "以二進位送出 JPEG");
    assert.equal(canvases.created[0].draws[0].source, elements.get("local-video"), "沒開濾鏡時抓鏡頭畫面");
    assert.deepEqual(canvases.created[0].draws[0].args, [0, 0, 640, 360]);
    assert.equal(elements.get("thumbnail-preview").hidden, false, "預覽顯示伺服器接受的縮圖");
    assert.match(elements.get("thumbnail-preview").src, /^blob:/);
    assert.equal(elements.get("thumbnail-empty").hidden, true);
    assert.equal(elements.get("thumbnail-status").textContent, "首頁縮圖已更新。");
    assert.equal(thumbnailTimers(timers, 30000).length, 1, "之後每 30 秒一次");

    // 開濾鏡後，自動抓的是濾鏡 canvas（和觀眾看到的一樣）。
    filterButton(elements, "grayscale").click();
    await settle();
    await fireThumbnailTimer(timers, 30000);
    assert.equal(canvases.created.at(-1).draws[0].source, elements.get("filter-canvas"));
    assert.equal(thumbnailUploads(outgoing).length, 2);

    // 固定目前畫面：立即上傳、停止自動。
    elements.get("thumbnail-fix").click();
    await settle();
    assert.equal(thumbnailUploads(outgoing).length, 3);
    assert.deepEqual(pressedThumbnail(elements), ["thumbnail-fix"]);
    assert.equal(thumbnailTimers(timers, 30000).length, 0);
    assert.equal(elements.get("thumbnail-status").textContent, "已固定成目前的直播畫面。");

    // 伺服器拒絕（例如限流）時顯示原因，模式不變。
    handlers.set("broadcast:thumbnail", (_payload, ack) => ack(null, {
      ok: false, code: "RATE_LIMITED", error: "縮圖更新太頻繁，請稍候再試（每 60 秒最多 10 次）。",
    }));
    elements.get("thumbnail-fix").click();
    await settle();
    assert.equal(elements.get("thumbnail-status").textContent, "縮圖更新太頻繁，請稍候再試（每 60 秒最多 10 次）。");
    handlers.delete("broadcast:thumbnail");

    // 改回自動：立即抓一張並恢復計時器；已經是自動時再按不多抓。
    elements.get("thumbnail-auto").click();
    await settle();
    assert.equal(thumbnailUploads(outgoing).length, 5);
    assert.deepEqual(pressedThumbnail(elements), ["thumbnail-auto"]);
    elements.get("thumbnail-auto").click();
    await settle();
    assert.equal(thumbnailUploads(outgoing).length, 5);
    assert.equal(thumbnailTimers(timers, 30000).length, 1);

    elements.get("stop-broadcast").click();
    await settle();
    assert.equal(timers.size, 0, "停播後沒有縮圖計時器");
    assert.ok(ids.every((id) => elements.get(id).disabled));
    assert.deepEqual(pressedThumbnail(elements), []);
    assert.equal(elements.get("thumbnail-preview").hidden, true);
    assert.equal(elements.get("thumbnail-empty").hidden, false);
    assert.equal(elements.get("thumbnail-status").textContent, "");
    assert.match(elements.get("thumbnail-note").textContent, /開播後可設定/);
  });
});

test("首頁縮圖：分享螢幕時抓螢幕畫面；上傳圖片在瀏覽器解碼、縮小後重新壓成 JPEG", async () => {
  const stream = hdStream();
  const canvases = thumbnailCanvases();
  const display = makeStream({ video: { width: 1920, height: 1080 } });
  const bitmap = { width: 4032, height: 3024, closed: 0, close() { this.closed += 1; } };
  const decoded = [];
  await withPage("broadcast", {
    capture: async () => stream, display: async () => display, thumbnailCanvas: canvases.factory,
    createImageBitmap: async (file, options) => { decoded.push({ file, options }); return bitmap; },
  }, async (context) => {
    const { elements, outgoing } = context;
    screenPreview(elements);
    elements.get("screen-pip").checked = false;
    await startHost(context, stream);
    elements.get("toggle-screen").click();
    await settle();
    elements.get("thumbnail-fix").click();
    await settle();
    assert.equal(canvases.created.at(-1).draws[0].source, elements.get("screen-video"), "分享螢幕時抓螢幕畫面");
    assert.deepEqual(canvases.created.at(-1).draws[0].args, [0, 0, 640, 360]);

    // 上傳圖片：按鈕打開檔案選擇；選好後解碼（依照片方向轉正）、縮小並重新壓縮，再上傳。
    let opened = 0;
    elements.get("thumbnail-file").addEventListener("click", () => { opened += 1; });
    elements.get("thumbnail-upload").click();
    assert.equal(opened, 1);
    const file = { name: "cover.jpg", type: "image/jpeg", size: 3_000_000 };
    elements.get("thumbnail-file").files = [file];
    elements.get("thumbnail-file").value = "C:\\fakepath\\cover.jpg";
    elements.get("thumbnail-file").fire("change");
    await settle();
    assert.equal(elements.get("thumbnail-file").value, "", "清掉選擇，同一個檔案可以再選");
    assert.deepEqual(decoded, [{ file, options: { imageOrientation: "from-image" } }]);
    assert.equal(canvases.created.at(-1).draws[0].source, bitmap);
    assert.deepEqual(canvases.created.at(-1).draws[0].args, [0, 0, 480, 360], "4:3 照片縮到 360 高、不裁切");
    assert.equal(bitmap.closed, 1, "解碼後的圖片已釋放");
    assert.equal(thumbnailUploads(outgoing).length, 2);
    assert.deepEqual(pressedThumbnail(elements), ["thumbnail-upload"]);
    assert.equal(elements.get("thumbnail-status").textContent, "已換成你上傳的圖片。");

    // 不是圖片的檔案：說明原因、不上傳、維持上傳圖片模式。
    elements.get("thumbnail-file").files = [{ name: "notes.txt", type: "text/plain", size: 10 }];
    elements.get("thumbnail-file").fire("change");
    await settle();
    assert.equal(thumbnailUploads(outgoing).length, 2);
    assert.match(elements.get("thumbnail-status").textContent, /請選擇圖片檔/);
  });
});
