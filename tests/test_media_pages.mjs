/** Step 03 controller 測試：只使用程式 mock，不開啟瀏覽器、不操作影音裝置。 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import nodeTest from "node:test";

const test = (name, body) => nodeTest(name, { timeout: 5000, concurrency: false }, body);
const commonSource = await readFile(new URL("../static/js/webrtc-common.js", import.meta.url), "utf8");
const commonUrl = `data:text/javascript;base64,${Buffer.from(commonSource).toString("base64")}`;
let moduleNumber = 0;

function deferred() {
  let resolve;
  const promise = new Promise((accept) => { resolve = accept; });
  return { promise, resolve };
}

// controller 內有 void 啟動的非同步工作；只清空 microtask，不推進假的網路計時器。
async function settle() {
  for (let index = 0; index < 30; index += 1) await Promise.resolve();
}

function makeStream() {
  const tracks = ["video", "audio"].map((kind) => ({
    kind, enabled: true, onended: null, stopCount: 0,
    stop() { this.stopCount += 1; },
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

async function withPage(page, options, body) {
  const saved = new Map();
  function install(name, value) {
    saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  const elements = new Map();
  const elementIds = page === "broadcast" ? [
    "local-video", "start-broadcast", "stop-broadcast", "toggle-camera", "toggle-mic",
    "broadcast-status", "broadcast-error", "broadcast-viewers",
  ] : ["remote-video", "watch-status", "watch-error", "media-state", "play-media", "retry-watch"];
  for (const id of elementIds) {
    elements.set(id, {
      id, textContent: "", disabled: false, hidden: false, muted: false, srcObject: null,
      attributes: new Map(), listeners: new Map(), playCount: 0,
      setAttribute(name, value) { this.attributes.set(name, value); },
      addEventListener(name, listener) {
        const listeners = this.listeners.get(name) || [];
        listeners.push(listener);
        this.listeners.set(name, listeners);
      },
      play() { this.playCount += 1; return options.play ? options.play(this) : Promise.resolve(); },
      click() {
        if (this.disabled) return [];
        return (this.listeners.get("click") || []).map((listener) => listener({ type: "click" }));
      },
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
    addTrack(track, stream) { this.tracks.push({ track, stream }); }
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
    install("document", { getElementById(id) { assert.ok(elements.has(id), `未知 DOM id: ${id}`); return elements.get(id); } });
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
    const pageSource = await readFile(new URL(`../static/js/${page}.js`, import.meta.url), "utf8");
    assert.ok(pageSource.includes('from "./webrtc-common.js";'), "必須使用實際 common module，不能略過 import");
    const source = pageSource.replace('from "./webrtc-common.js";', `from "${commonUrl}";`) + `\n// isolated-test-${++moduleNumber}`;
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
