/** 畫質與延遲（#80）：直播延遲模式、起始位元率、編碼器選擇與切換、觀眾端緩衝、畫質徽章、來回時間、濾鏡直接處理影格。
 * 只用假的 DOM、PeerConnection 與影格，不開瀏覽器。 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_LATENCY_MODE, LATENCY_MODES, LATENCY_MODE_KEY, LatencyModeHost, LatencyModeViewer, VIEWER_BUFFER_MS,
  bitrateFor, captureTarget, captureVideoConstraints, codecFor, effectDelayMs, loadLatencyChoice, microphoneLatencyMs,
  normalizeChoice, preferCodecs, readEncoder, scaleFor, startBitrateFor, storeLatencyChoice, withMicrophoneFormat, withStartBitrate,
} from "../static/js/latency-mode.js";
import { QualityBadge, formatBadge, readBadge } from "../static/js/quality-badge.js";
import { roundTripLabel, roundTripMs } from "../static/js/connection-type.js";
import { FilterPipeline, frameRelaySupported } from "../static/js/studio-effects.js";
import { PREFERRED_MEDIA_CONSTRAINTS, captureMedia } from "../static/js/webrtc-common.js";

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
  addEventListener(name, handler) { this.listeners.set(name, handler); }
  fire(name) { this.listeners.get(name)?.({}); }
}

// ===== 設定與記憶 =====

test("選擇：預設低延遲；格式錯誤或 localStorage 不能用時用預設；記住後讀回", () => {
  assert.equal(DEFAULT_LATENCY_MODE, "low");
  assert.deepEqual(normalizeChoice(null), { mode: "low", resolution: "auto", fps: "auto" });
  assert.deepEqual(normalizeChoice({ mode: "demo", resolution: "4k", fps: 120 }), { mode: "low", resolution: "auto", fps: "auto" });
  assert.deepEqual(loadLatencyChoice(blocked), normalizeChoice(null));
  assert.deepEqual(loadLatencyChoice(memoryStorage({ [LATENCY_MODE_KEY]: "{" })), normalizeChoice(null));
  const storage = memoryStorage();
  storeLatencyChoice({ mode: "ultra", resolution: "1080", fps: "30" }, storage);
  assert.deepEqual(loadLatencyChoice(storage), { mode: "ultra", resolution: "1080", fps: "30" });
  assert.doesNotThrow(() => storeLatencyChoice({ mode: "low" }, blocked));
});

test("擷取：依模式要 720p／1080p、30／60 fps，進階設定優先；resizeMode none；麥克風加 48 kHz 單聲道", () => {
  assert.deepEqual(captureTarget({ mode: "low" }), { width: 1280, height: 720, fps: 30 });
  assert.deepEqual(captureTarget({ mode: "ultra" }), { width: 1280, height: 720, fps: 60 });
  assert.deepEqual(captureTarget({ mode: "normal" }), { width: 1920, height: 1080, fps: 30 });
  assert.deepEqual(captureTarget({ mode: "normal", resolution: "720", fps: "60" }), { width: 1280, height: 720, fps: 60 });
  assert.deepEqual(captureVideoConstraints({ mode: "ultra" }), {
    width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 60, max: 60 }, resizeMode: "none",
  });
  const normal = withMicrophoneFormat(null);
  assert.deepEqual(normal.preferred, { ...PREFERRED_MEDIA_CONSTRAINTS.audio, sampleRate: { ideal: 48000 }, channelCount: { ideal: 1 } });
  assert.equal(normal.fallback, true);
  const performance = withMicrophoneFormat({ preferred: { echoCancellation: false }, fallback: { echoCancellation: false } });
  assert.deepEqual(performance, { preferred: { echoCancellation: false, sampleRate: { ideal: 48000 }, channelCount: { ideal: 1 } },
    fallback: { echoCancellation: false } });
});

test("captureMedia：給了影像條件就用，沒給時與原本完全相同", async () => {
  const requests = [];
  const devices = { getUserMedia: async (constraints) => { requests.push(constraints); return { constraints }; } };
  await captureMedia(devices);
  assert.deepEqual(requests[0], PREFERRED_MEDIA_CONSTRAINTS);
  await captureMedia(devices, { video: captureVideoConstraints({ mode: "ultra" }) });
  assert.equal(requests[1].video.frameRate.ideal, 60);
  assert.deepEqual(requests[1].audio, PREFERRED_MEDIA_CONSTRAINTS.audio);
});

test("位元率：H.264 與 1080p 用模式上限，VP8 720p 沿用原本 2.5 Mbps；觀眾多時平分 6 Mbps", () => {
  const table = (choice, codec) => [1, 2, 3, 4].map((count) => bitrateFor(choice, count, codec));
  assert.deepEqual(table({ mode: "low" }, "video/H264"), [4_000_000, 3_000_000, 2_000_000, 1_500_000]);
  assert.deepEqual(table({ mode: "low" }, "video/VP8"), [2_500_000, 2_500_000, 2_000_000, 1_500_000], "與原本相同");
  assert.deepEqual(table({ mode: "normal" }, "video/VP8"), [6_000_000, 3_000_000, 2_000_000, 1_500_000]);
  assert.equal(bitrateFor({ mode: "low" }, 20, "video/VP8"), 500_000, "最低 500 kbps");
  assert.equal(codecFor(1), "video/H264");
  assert.equal(codecFor(2), "video/H264");
  assert.equal(codecFor(3), "video/VP8", "3 位以上用 VP8");
  assert.equal(codecFor(1, { h264: false }), "video/VP8", "沒有硬體 H.264");
  assert.equal(startBitrateFor({ mode: "low" }, 1, "video/H264"), 2000);
  assert.equal(startBitrateFor({ mode: "normal" }, 1, "video/H264"), 4000);
  assert.equal(startBitrateFor({ mode: "low" }, 2, "video/H264"), 2000);
  assert.equal(startBitrateFor({ mode: "low" }, 3, "video/VP8"), null, "觀眾多時不改起始位元率");
});

test("觀眾 3 位以上時依每位的位元率縮小解析度：2 Mbps → 540p、1.5 Mbps → 360p；2 位以內不縮", () => {
  assert.equal(scaleFor({ mode: "low" }, 2, 720), null);
  assert.equal(scaleFor({ mode: "low" }, 3, 720), 1.33);
  assert.equal(scaleFor({ mode: "low" }, 4, 720), 2);
  assert.equal(scaleFor({ mode: "normal" }, 4, 1080), 3);
  assert.equal(scaleFor({ mode: "low" }, 4, 360), null, "來源已經夠小");
  assert.equal(scaleFor({ mode: "low" }, 4, 0), null);
});

test("起始位元率：只改影像編碼的 fmtp，VP8 沒有 fmtp 時補一行；不重複加；聲音與 rtx 不動", () => {
  const sdp = [
    "v=0", "m=audio 9 UDP/TLS/RTP/SAVPF 111", "a=rtpmap:111 opus/48000/2", "a=fmtp:111 minptime=10;useinbandfec=1",
    "m=video 9 UDP/TLS/RTP/SAVPF 96 97 102", "a=rtpmap:96 VP8/90000", "a=rtpmap:97 rtx/90000", "a=fmtp:97 apt=96",
    "a=rtpmap:102 H264/90000", "a=fmtp:102 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f", "",
  ].join("\r\n");
  const out = withStartBitrate({ type: "answer", sdp }, 2000);
  assert.equal(out.type, "answer");
  assert.match(out.sdp, /a=rtpmap:96 VP8\/90000\r\na=fmtp:96 x-google-start-bitrate=2000\r\n/);
  assert.match(out.sdp, /a=fmtp:102 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f;x-google-start-bitrate=2000/);
  assert.match(out.sdp, /a=fmtp:97 apt=96\r\n/, "rtx 不動");
  assert.match(out.sdp, /a=fmtp:111 minptime=10;useinbandfec=1\r\n/, "聲音不動");
  assert.equal(withStartBitrate(out, 2000).sdp, out.sdp, "已經有就不再加");
  const plain = { type: "answer", sdp };
  assert.equal(withStartBitrate(plain, null), plain, "觀眾多時不改");
  assert.equal(withStartBitrate(null, 2000), null);
});

test("編碼器順序、效果延遲、讀編碼器、麥克風延遲", () => {
  const codecs = [{ mimeType: "video/VP8" }, { mimeType: "video/rtx" }, { mimeType: "video/H264", sdpFmtpLine: "a" },
    { mimeType: "video/H264", sdpFmtpLine: "b" }];
  assert.deepEqual(preferCodecs(codecs, "video/H264").map((codec) => codec.mimeType), ["video/H264", "video/H264", "video/VP8", "video/rtx"]);
  assert.deepEqual(preferCodecs(codecs, "video/AV1"), codecs, "沒有時不動");
  assert.equal(effectDelayMs({ canvas: false }), 0);
  assert.equal(effectDelayMs({ canvas: true }), 10);
  assert.equal(effectDelayMs({ canvas: true }, { relay: false }), 30);
  assert.equal(effectDelayMs({ canvas: true }, { fps: 60 }), 30, "60 fps 時畫面合成比較吃力");
  const report = (impl, codec, efficient) => new Map([
    ["o", { type: "outbound-rtp", kind: "video", codecId: "c", encoderImplementation: impl, powerEfficientEncoder: efficient }],
    ["c", { type: "codec", mimeType: codec }],
  ]);
  assert.deepEqual(readEncoder(report("OpenH264", "video/H264", false)), { codec: "video/H264", name: "OpenH264", software: true });
  assert.equal(readEncoder(report("MediaFoundationVideoEncodeAccelerator", "video/H264", true)).software, false);
  assert.equal(readEncoder(report("libvpx", "video/VP8", false)).software, false, "VP8 不算");
  assert.equal(readEncoder(new Map()), null);
  assert.equal(microphoneLatencyMs({ stats: { averageLatency: 0.012 } }), 12);
  assert.equal(microphoneLatencyMs({}), null);
});

// ===== 主播後台 =====

function fakeSession(codec = "video/H264", { state = "connected", stats = null } = {}) {
  const codecs = [{ mimeType: "video/H264" }, { mimeType: "video/VP8" }];
  const sender = {
    track: { kind: "video" }, applied: [],
    params: { encodings: [{ maxBitrate: 1, codec: codecs.find((item) => item.mimeType === codec) }], codecs },
    getParameters() { return structuredClone(this.params); },
    async setParameters(parameters) { this.applied.push(parameters); this.params = parameters; },
  };
  const transceiver = { sender, preferences: null, setCodecPreferences(list) { this.preferences = list; } };
  return {
    sender, transceiver,
    pc: { connectionState: state, getSenders: () => [sender], getTransceivers: () => [transceiver] },
    enqueue: (operation) => Promise.resolve().then(operation),
    getStats: async () => stats,
  };
}

function hostSetup({ storage = memoryStorage(), live = "s1", sessions = [], effects = { canvas: false }, sendResult = { ok: true } } = {}) {
  const radios = ["normal", "low", "ultra"].map((value) => new FakeElement({ value }));
  const elements = { radios, resolution: new FakeElement({ value: "auto" }), fps: new FakeElement({ value: "auto" }),
    effects: new FakeElement(), status: new FakeElement(), mic: new FakeElement({ hidden: true }) };
  const sent = [];
  const timers = [];
  const camera = { constraints: [], async applyConstraints(value) { this.constraints.push(value); } };
  const log = { rebalance: 0, capture: 0 };
  const control = new LatencyModeHost(elements, {
    storage, relay: true,
    send: async (socket, event, payload) => {
      sent.push([event, payload]);
      if (sendResult instanceof Error) throw sendResult;
      return sendResult;
    },
    setTimer: (callback, delay) => { timers.push({ callback, delay }); return timers.length; },
    clearTimer: () => {},
  });
  let isLive = live;
  control.attach({
    socket: {}, live: () => isLive, busy: () => false, sessions: () => sessions, camera: () => camera,
    microphone: () => ({ stats: { averageLatency: 0.008 } }),
    rebalance: async () => { log.rebalance += 1; }, captureChanged: () => { log.capture += 1; }, effects: () => effects,
  });
  return { control, elements, radios, sent, timers, camera, log, setLive: (value) => { isLive = value; } };
}

test("主播：選項反映記住的模式；開播前改只記住、不送伺服器；開播時一起送出", async () => {
  const storage = memoryStorage({ [LATENCY_MODE_KEY]: JSON.stringify({ mode: "ultra" }) });
  const { control, radios, sent } = hostSetup({ storage, live: null });
  assert.deepEqual(radios.map((radio) => radio.checked), [false, false, true]);
  assert.deepEqual(control.startPayload(), { latency_mode: "ultra" });
  assert.equal(control.captureVideo().frameRate.ideal, 60);
  radios[0].checked = true;
  radios[0].fire("change");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(JSON.parse(storage.data.get(LATENCY_MODE_KEY)).mode, "normal");
  assert.deepEqual(sent, [], "開播前不送");
  assert.deepEqual(control.startPayload(), { latency_mode: "normal" });
});

test("主播：直播中切換改鏡頭格式、重新分配位元率與編碼器、通知伺服器；失敗時顯示原因", async () => {
  const { control, camera, log, sent, elements } = hostSetup();
  await control.change({ mode: "ultra" });
  assert.deepEqual(camera.constraints.at(-1), captureVideoConstraints({ mode: "ultra" }));
  assert.equal(log.rebalance, 1);
  assert.equal(log.capture, 1);
  assert.deepEqual(sent, [["broadcast:latency_mode", { stream_id: "s1", latency_mode: "ultra" }]]);
  assert.match(elements.status.textContent, /超低延遲.*不會斷線/);
  await control.change({ resolution: "1080" });
  assert.equal(camera.constraints.at(-1).width.ideal, 1920);
  assert.equal(sent.length, 1, "只改解析度時不必通知伺服器");

  const failing = hostSetup({ sendResult: new Error("直播延遲切換太頻繁") });
  await failing.control.change({ mode: "normal" });
  assert.match(failing.elements.status.textContent, /太頻繁/);
});

test("主播：新觀眾 offer 前把編碼器排第一；觀眾變多時直播中換成 VP8、變少時換回 H.264", async () => {
  const original = globalThis.RTCRtpSender;
  globalThis.RTCRtpSender = { getCapabilities: () => ({ codecs: [{ mimeType: "video/VP8" }, { mimeType: "video/H264" }] }) };
  try {
    const sessions = [fakeSession(), fakeSession()];
    const { control } = hostSetup({ sessions });
    assert.equal(control.prepare(sessions[0], 1), true);
    assert.equal(sessions[0].transceiver.preferences[0].mimeType, "video/H264");
    control.prepare(sessions[1], 3);
    assert.equal(sessions[1].transceiver.preferences[0].mimeType, "video/VP8");
    await control.rebalance();
    assert.deepEqual(sessions.map((session) => session.sender.applied.length), [0, 0], "2 位以內維持 H.264");
    sessions.push(fakeSession());
    await control.rebalance();
    assert.deepEqual(sessions.map((session) => session.sender.params.encodings[0].codec.mimeType), ["video/VP8", "video/VP8", "video/VP8"]);
    assert.equal(sessions[0].sender.params.encodings[0].maxBitrate, 1, "只換編碼器，位元率不動");
    sessions.pop();
    await control.rebalance();
    assert.deepEqual(sessions.map((session) => session.sender.params.encodings[0].codec.mimeType), ["video/H264", "video/H264"]);
    assert.equal(control.bitrate(1), 4_000_000);
    assert.equal(control.answer({ type: "answer", sdp: "m=video 9 X 96\r\na=rtpmap:96 VP8/90000\r\n" }, 1).sdp.includes("x-google-start-bitrate=2000"), true);
  } finally {
    globalThis.RTCRtpSender = original;
  }
});

test("主播：H.264 是軟體編碼時改用 VP8 並說明；硬體或還沒有資料時不動", async () => {
  const software = new Map([["o", { type: "outbound-rtp", kind: "video", codecId: "c", encoderImplementation: "OpenH264" }],
    ["c", { type: "codec", mimeType: "video/H264" }]]);
  const sessions = [fakeSession("video/H264", { stats: software })];
  const { control, log, elements, timers } = hostSetup({ sessions });
  assert.equal(timers.filter((timer) => timer.delay === 3000).length, 1, "直播中排定一次編碼器檢查");
  await control.checkEncoders();
  assert.equal(control.h264, false);
  assert.equal(control.codec(1), "video/VP8");
  assert.equal(control.bitrate(1), 2_500_000, "VP8 沿用原本上限");
  assert.equal(log.rebalance, 1);
  assert.match(elements.status.textContent, /沒有 H\.264 硬體編碼/);

  const unknown = hostSetup({ sessions: [fakeSession("video/H264", { stats: new Map() })] });
  await unknown.control.checkEncoders();
  assert.equal(unknown.control.h264, true);
});

test("主播：經畫面合成時提示增加的延遲；麥克風擷取延遲每 2 秒更新；停播時停止", () => {
  const { control, elements, timers, setLive } = hostSetup({ effects: { canvas: true } });
  assert.equal(elements.effects.hidden, false);
  assert.match(elements.effects.textContent, /約增加 10 ms/);
  assert.equal(elements.mic.hidden, false);
  assert.match(elements.mic.textContent, /約 8 ms/);
  assert.ok(timers.some((timer) => timer.delay === 2000));
  setLive(null);
  control.sync();
  assert.equal(elements.mic.hidden, true);
  const quiet = hostSetup({ effects: { canvas: false } });
  assert.equal(quiet.elements.effects.hidden, true);
});

// ===== 觀看頁 =====

test("觀眾：一般模式多留緩衝，低延遲與超低延遲是 0；直播中切換立刻套用到現有的 receiver", () => {
  const note = new FakeElement();
  const viewer = new LatencyModeViewer({ bufferNote: note });
  const video = { jitterBufferTarget: 0, track: { readyState: "live" } };
  const audio = { jitterBufferTarget: 0, track: { readyState: "live" } };
  viewer.state({ live: true, latency_mode: "normal" });
  viewer.receiver(video);
  viewer.receiver(audio);
  assert.deepEqual([video.jitterBufferTarget, audio.jitterBufferTarget], [VIEWER_BUFFER_MS, VIEWER_BUFFER_MS]);
  assert.match(note.textContent, /150 ms/);
  viewer.state({ live: true, latency_mode: "ultra" });
  assert.deepEqual([video.jitterBufferTarget, audio.jitterBufferTarget], [0, 0]);
  assert.equal(viewer.current, "ultra");
  viewer.state({ live: true });
  assert.equal(viewer.current, "low", "舊版伺服器沒給時當作低延遲");
  viewer.state({ live: false });
  assert.equal(viewer.current, null);
  video.track.readyState = "ended";
  viewer.state({ live: true, latency_mode: "normal" });
  assert.equal(video.jitterBufferTarget, 0, "已結束的不再套用");
  assert.equal(LATENCY_MODES.normal.viewerBufferMs, VIEWER_BUFFER_MS);
});

// ===== 畫質徽章 =====

function statsReport({ height = 720, fps = 30, rtt = 0.01, previous = false } = {}) {
  const scale = previous ? 1 : 2;
  return new Map([
    ["v", { type: "inbound-rtp", kind: "video", frameHeight: height, framesPerSecond: fps,
      jitterBufferDelay: 0.6 * scale, jitterBufferEmittedCount: 30 * scale, totalDecodeTime: 0.15 * scale, framesDecoded: 30 * scale }],
    ["a", { type: "inbound-rtp", kind: "audio", jitterBufferDelay: 20 * scale, jitterBufferEmittedCount: 1000 * scale }],
    ["t", { type: "transport", selectedCandidatePairId: "p" }],
    ["p", { type: "candidate-pair", currentRoundTripTime: rtt, localCandidateId: "l", remoteCandidateId: "r" }],
    ["l", { type: "local-candidate", candidateType: "host", protocol: "udp" }],
    ["r", { type: "remote-candidate", candidateType: "host", protocol: "udp" }],
  ]);
}

test("徽章：解析度・幀率・畫面延遲（單程＋緩衝＋解碼）・聲音延遲（單程＋緩衝）・延遲模式", () => {
  const first = readBadge(statsReport({ previous: true }));
  const { view } = readBadge(statsReport(), first.sample);
  assert.equal(view.height, 720);
  assert.equal(Math.round(view.videoMs), 5 + 20 + 5);
  assert.equal(Math.round(view.audioMs), 5 + 20);
  assert.equal(formatBadge(view, "ultra"), "720p · 30fps · 畫面 30 ms · 聲音 25 ms · 超低延遲");
  assert.equal(formatBadge({ height: 1080, fps: null, videoMs: null, audioMs: null }, null), "1080p");
  assert.equal(formatBadge({ height: null }), "", "還沒有畫面時不顯示");
});

test("徽章：齒輪選單可以關掉並記住；連線結束時隱藏；localStorage 不能用時照常顯示", () => {
  const storage = memoryStorage();
  const badge = new FakeElement();
  const toggle = new FakeElement({ checked: true });
  const view = new QualityBadge({ badge, toggle }, { storage, mode: () => "low" });
  view.update(statsReport({ previous: true }));
  view.update(statsReport());
  assert.equal(badge.hidden, false);
  assert.match(badge.textContent, /^720p · 30fps · .* · 低延遲$/);
  toggle.checked = false;
  toggle.fire("change");
  assert.equal(badge.hidden, true);
  assert.equal(storage.data.get("streamtogether.qualityBadge"), "off");
  const again = new QualityBadge({ badge: new FakeElement(), toggle: new FakeElement() }, { storage, mode: () => null });
  assert.equal(again.toggle.checked, false, "下次載入記得關掉");
  toggle.checked = true;
  toggle.fire("change");
  view.update(null);
  assert.equal(badge.hidden, true, "連線結束");
  const fallback = new QualityBadge({ badge: new FakeElement() }, { storage: blocked, mode: () => null });
  assert.equal(fallback.enabled, true);
});

test("來回時間：顯示目前連線的 RTT；經 TURN 走 TCP 時提醒", () => {
  assert.equal(Math.round(roundTripMs(statsReport({ rtt: 0.0234 })) * 10) / 10, 23.4);
  assert.equal(roundTripLabel(statsReport({ rtt: 0.0234 })), "23 ms");
  const relayed = statsReport({ rtt: 0.08 });
  relayed.set("l", { type: "local-candidate", candidateType: "relay", relayProtocol: "tcp" });
  assert.equal(roundTripLabel(relayed), "80 ms（經 TURN 的 TCP，掉封包時會變慢）");
  assert.equal(roundTripLabel(null), "—");
  assert.equal(roundTripLabel(new Map()), "—");
});

// ===== 濾鏡：直接處理影格 =====

function fakeCanvas() {
  const calls = [];
  const context = { filter: "none", globalAlpha: 1, globalCompositeOperation: "source-over", imageSmoothingEnabled: true,
    drawImage: (...args) => calls.push(["drawImage", args[0]]), fillRect: () => {}, save: () => {}, restore: () => {} };
  return { calls, canvas: { width: 0, height: 0, getContext: () => context, captureStream: () => { throw new Error("不該用 captureStream"); } } };
}

function fakeRelay({ desiredSize = 1 } = {}) {
  const written = [];
  const closed = [];
  const frames = [];
  let release = null;
  const relay = {
    written, closed, frames,
    push(frame) { frames.push(frame); release?.(); },
    Processor: class {
      constructor({ track }) {
        this.track = track;
        this.readable = { getReader: () => ({
          read: () => (frames.length ? Promise.resolve({ value: frames.shift(), done: false })
            : new Promise((resolve) => { release = () => { release = null; resolve({ value: frames.shift(), done: false }); }; })),
          cancel: () => { relay.cancelled = true; return Promise.resolve(); },
        }) };
      }
    },
    Generator: class {
      constructor({ kind }) {
        this.kind = kind;
        this.enabled = true;
        this.writable = { getWriter: () => ({ desiredSize, write: (frame) => { written.push(frame); return Promise.resolve(); },
          close: () => { relay.writerClosed = true; return Promise.resolve(); } }) };
      }
      stop() { relay.stopped = true; }
    },
    VideoFrame: class {
      constructor(source, { timestamp }) { this.source = source; this.timestamp = timestamp; }
      close() { closed.push(this); }
    },
  };
  return relay;
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("濾鏡：瀏覽器支援時直接讀來源軌道的影格、畫完立刻輸出；時間戳記遞增；用完的影格都關閉", async () => {
  assert.equal(frameRelaySupported({}), false);
  assert.equal(frameRelaySupported({ MediaStreamTrackProcessor() {}, MediaStreamTrackGenerator() {}, VideoFrame() {} }), true);
  const relay = fakeRelay();
  const { canvas, calls } = fakeCanvas();
  const video = { videoWidth: 1280, videoHeight: 720, paused: false };
  let now = 1000;
  const pipeline = new FilterPipeline(video, canvas, {
    sourceTrack: { readyState: "live" }, relay, now: () => now,
    createWorker: () => ({ worker: { postMessage() {}, terminate() {}, onmessage: null }, url: null }),
  });
  const track = await pipeline.start("grayscale");
  assert.ok(track instanceof relay.Generator, "輸出軌是 Generator");
  assert.equal(relay.written.length, 1, "第一格（從 <video>）就輸出");
  await tick();
  assert.equal(pipeline.relaying, true);
  const input = { displayWidth: 1280, displayHeight: 720, closed: false, close() { this.closed = true; } };
  now = 1000;
  relay.push(input);
  await tick();
  await tick();
  assert.equal(relay.written.length, 2);
  assert.ok(calls.some(([name, source]) => name === "drawImage" && source === input), "畫的是讀到的影格，不是 <video>");
  assert.equal(input.closed, true, "輸入影格用完就關閉");
  assert.ok(relay.written[1].timestamp > relay.written[0].timestamp, "時間戳記遞增");
  await tick();
  assert.equal(relay.closed.length, 2, "輸出影格送進軌道後關閉");
  pipeline.stop();
  assert.equal(relay.cancelled, true);
  assert.equal(relay.writerClosed, true);
});

test("濾鏡：輸出軌還沒消化上一格時丟掉這一格，不讓延遲越排越長；沒有 API 時照舊用 captureStream", async () => {
  const relay = fakeRelay({ desiredSize: 0 });
  const { canvas } = fakeCanvas();
  const pipeline = new FilterPipeline({ videoWidth: 640, videoHeight: 360, paused: false }, canvas, {
    sourceTrack: null, relay, createWorker: () => ({ worker: { postMessage() {}, terminate() {}, onmessage: null }, url: null }),
  });
  await pipeline.start("grayscale");
  assert.equal(relay.written.length, 0);
  pipeline.stop();

  const captures = [];
  const legacy = { width: 0, height: 0, getContext: () => fakeCanvas().canvas.getContext(),
    captureStream: (rate) => { captures.push(rate); return { getVideoTracks: () => [{ stop() {} }], getTracks: () => [] }; } };
  const old = new FilterPipeline({ videoWidth: 640, videoHeight: 360, paused: false }, legacy, {
    relay: null, createWorker: () => ({ worker: { postMessage() {}, terminate() {}, onmessage: null }, url: null }),
  });
  await old.start("grayscale");
  assert.deepEqual(captures, [30]);
  assert.equal(old.relaying, false);
  old.stop();
});
