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
let moduleNumber = 0;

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
  const tracks = ["video", "audio"].map((kind) => ({
    kind, enabled: true, onended: null, stopCount: 0,
    stop() { this.stopCount += 1; },
    ...(settings[kind] ? { getSettings: () => ({ ...settings[kind] }) } : {}),
  }));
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
    track, applied: [], parameters: { transactionId: "test-0", encodings: [{ active: true }] },
    getParameters() { return structuredClone(this.parameters); },
    async setParameters(parameters) {
      this.applied.push(structuredClone(parameters));
      this.parameters = { ...structuredClone(parameters), transactionId: `test-${this.applied.length}` };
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
  const giftIds = ["gift-layer", "gift-leaderboard", "gift-leaderboard-empty"];
  const elementIds = page === "broadcast" ? [
    "local-video", "broadcast-quality", "start-broadcast", "stop-broadcast", "toggle-camera", "toggle-mic",
    "broadcast-status", "broadcast-error", "broadcast-viewers", "broadcast-audience", "reaction-layer",
    "danmaku-layer", "stream-title", "stream-title-count", ...giftIds,
  ] : [
    "remote-video", "watch-status", "watch-error", "media-state", "play-media", "retry-watch",
    "stat-latency", "stat-resolution", "stat-fps", "stat-bitrate", "stat-route", "stat-buffer-target",
    "reaction-heart", "reaction-laugh", "reaction-clap", "reaction-wow", "reaction-layer",
    "gift-bar", "gift-balance", "gift-hint", "gift-error", "streamer-heading", "viewer-count",
    "danmaku-layer", "danmaku-toggle", ...giftIds,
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
  const createElement = (tag) => ({
    tagName: tag.toUpperCase(), className: "", textContent: "", style: {}, children: [], parent: null,
    dataset: {}, disabled: false, hidden: false, attributes: new Map(), listeners: new Map(), ...nodeMethods,
  });
  for (const id of elementIds) {
    const classes = new Set();
    elements.set(id, {
      id, textContent: "", value: "", disabled: false, hidden: false, muted: false, srcObject: null, dataset: {},
      attributes: new Map(), listeners: new Map(), playCount: 0, className: "", style: {}, children: [], parent: null,
      classes, classList: { toggle: (name, active) => (active ? classes.add(name) : classes.delete(name), active) },
      ...nodeMethods,
      play() { this.playCount += 1; return options.play ? options.play(this) : Promise.resolve(); },
    });
  }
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
    async setRemoteDescription(description) { this.remoteDescription = description; }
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
      this.id = `client-${++this.connectCount}`;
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
      getElementById(id) { assert.ok(elements.has(id), `未知 DOM id: ${id}`); return elements.get(id); },
      createElement,
    });
    install("window", {
      isSecureContext: true,
      addEventListener(name, listener) { windowListeners.set(name, listener); },
    });
    install("navigator", { mediaDevices: { getUserMedia: options.capture || (() => Promise.resolve(makeStream())) } });
    install("fetch", async (url) => {
      assert.equal(url, "/api/ice");
      return { ok: true, json: async () => ({ iceServers: [{ urls: ["stun:example.test:19302"] }], iceTransportPolicy: "all" }) };
    });
    install("io", (namespace, settings) => {
      assert.equal(namespace, "/webrtc");
      assert.equal(settings.autoConnect, false);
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
    const pageSource = await readFile(new URL(`../static/js/${page}.js`, import.meta.url), "utf8");
    assert.ok(pageSource.includes('from "./webrtc-common.js";'), "必須使用實際 common module，不能略過 import");
    assert.ok(pageSource.includes('from "./gifts.js";'), "必須使用實際 gifts module，不能略過 import");
    assert.ok(pageSource.includes('from "./danmaku.js";'), "必須使用實際 danmaku module，不能略過 import");
    const source = pageSource.replace('from "./webrtc-common.js";', `from "${commonUrl}";`)
      .replace('from "./gifts.js";', `from "${giftsUrl}";`)
      .replace('from "./danmaku.js";', `from "${danmakuUrl}";`) + `\n// isolated-test-${++moduleNumber}`;
    await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
    await settle();
    await body({ elements, socket, handlers, outgoing, connections, timers, windowListeners });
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
const giftTimers = (timers) => [...timers].filter(([, timer]) => timer.delay === 3000);
const giftShow = (streamId, sender = "觀眾甲") => ({
  id: 1, stream_id: streamId, sender, gift: giftCatalog[2], created_at: "2026-11-11T00:00:00.000+00:00",
});

test("觀眾頁依伺服器目錄產生禮物按鈕；訪客與未開播停用，直播中依餘額啟用", async () => {
  await withPage("watch", { handlers: { "gift:sync": giftSync({ balance: null }) } }, async ({ elements, socket }) => {
    const buttons = giftButtons(elements);
    assert.deepEqual(Object.keys(buttons), ["rose", "cake", "rocket", "crown"]);
    assert.deepEqual(buttons.rocket.children.map((part) => part.textContent), ["🚀", "火箭・200 點"]);
    assert.equal(buttons.rocket.attributes.get("aria-label"), "送出火箭（200 點）");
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
    assert.equal(elements.get("gift-balance").textContent, "300 點");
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
    assert.equal(elements.get("gift-balance").textContent, "800 點");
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
    assert.equal(elements.get("gift-balance").textContent, "5 點");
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
    assert.match(elements.get("gift-error").textContent, /點數可能已扣除/);
    assert.equal(syncs.length, 2);
    assert.equal(elements.get("gift-balance").textContent, "800 點");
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
    socket.server("gift:show", giftShow("stream-one", "<b>乙</b>"));
    assert.equal(layer.children.length, 1);
    assert.equal(layer.children[0].children[1].textContent, "<b>乙</b> 送了 火箭");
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

test("主播標題以伺服器規則計數，超過 40 字停用開始；開播送出正規化標題並鎖定輸入框", async () => {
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
    await startHost(context, stream);
    const sent = outgoing.find((item) => item.event === "broadcast:start");
    assert.deepEqual({ ...sent.payload }, { camera_enabled: true, mic_enabled: true, title: "期末 Demo" });
    assert.equal(input.disabled, true, "直播中不能修改標題");
    elements.get("stop-broadcast").click();
    await settle();
    assert.equal(input.disabled, false);
    assert.equal(input.value, "  期末\n Demo  ", "停播後保留本頁草稿，方便再次開播");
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
    ["static/js/chat.js", ["templates/_chat_panel.html"]],
    ["static/js/app.js", ["templates/index.html"]],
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
