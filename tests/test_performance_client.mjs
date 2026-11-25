/** 演出模式（#39）前端測試：假的麥克風、Web Audio、PeerConnection 與 DOM，不開裝置、不連網路。 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { AudioBitrate, STATS_EVENT, initAudioStats, readInboundAudio } from "../static/js/audio-stats.js";
import {
  AUDIO_STATS_INTERVAL_MS, PERFORMANCE_AUDIO_BITRATE_BPS, PerformanceMode, audioProcessing, bitrateBetween,
  describeProcessing, deviceConstraint, exactConstraints, initPerformance, readOutboundAudio, settingsMatch, switchMicrophone,
} from "../static/js/performance.js";
import { AudioMixer } from "../static/js/studio-effects.js";
import { PeerSession, captureMedia } from "../static/js/webrtc-common.js";

const SPEECH = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
const MUSIC = { echoCancellation: true, noiseSuppression: false, autoGainControl: false };
const HEADPHONES = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };

async function settle() {
  for (let index = 0; index < 40; index += 1) await Promise.resolve();
}

function named(name) {
  return Object.assign(new Error(`test-only ${name}`), { name });
}

// 假的軌道：apply 決定 applyConstraints 的行為（"apply" 真的改、"ignore" 假裝成功、"reject" 拒絕）。
function makeTrack(kind, { settings = {}, apply = "reject", label = kind } = {}) {
  return {
    kind, label, enabled: true, onended: null, stopCount: 0, readyState: "live", settings: { ...settings }, applied: [],
    getSettings() { return { ...this.settings }; },
    stop() { this.stopCount += 1; this.readyState = "ended"; },
    async applyConstraints(constraints) {
      this.applied.push(constraints);
      if (apply === "reject") throw named("OverconstrainedError");
      if (apply === "apply") for (const [key, value] of Object.entries(constraints)) this.settings[key] = value.exact;
    },
  };
}

function makeStream(...tracks) {
  const list = [...tracks];
  return {
    list,
    getTracks: () => [...list],
    getAudioTracks: () => list.filter((track) => track.kind === "audio"),
    getVideoTracks: () => list.filter((track) => track.kind === "video"),
    addTrack(track) { list.push(track); },
    removeTrack(track) { list.splice(list.indexOf(track), 1); },
  };
}

const mic = (settings, options = {}) => makeTrack("audio", { settings: { deviceId: "mic-1", ...settings }, ...options });

// 依序回應每次 getUserMedia：Error 就丟出，函式就呼叫，其餘直接回傳。
function makeDevices(results) {
  const requests = [];
  return {
    requests,
    async getUserMedia(constraints) {
      requests.push(constraints);
      const result = results[Math.min(requests.length, results.length) - 1];
      if (result instanceof Error) throw result;
      return typeof result === "function" ? result(constraints) : result;
    },
  };
}

// ===== 設定 =====
test("一般模式三項都開；演出模式關降噪與自動增益，回音消除可選", () => {
  assert.deepEqual(audioProcessing(), SPEECH);
  assert.deepEqual(audioProcessing({ performance: true }), MUSIC, "預設保留回音消除");
  assert.deepEqual(audioProcessing({ performance: true, echoCancellation: false }), HEADPHONES);
  assert.deepEqual(audioProcessing({ performance: false, echoCancellation: false }), SPEECH, "一般模式不受回音消除選項影響");
  assert.deepEqual(exactConstraints(MUSIC), {
    echoCancellation: { exact: true }, noiseSuppression: { exact: false }, autoGainControl: { exact: false },
  });
});

test("以 getSettings 確認實際設定；沒有回報時視為無法確認", () => {
  assert.equal(settingsMatch(mic(MUSIC), MUSIC), true);
  assert.equal(settingsMatch(mic(SPEECH), MUSIC), false);
  assert.equal(settingsMatch(mic({ echoCancellation: "all", noiseSuppression: false }), MUSIC), true, "只看有回報的項目；字串視為開");
  assert.equal(settingsMatch(makeTrack("audio"), MUSIC), null);
  assert.equal(settingsMatch({}, MUSIC), null);
  assert.deepEqual(deviceConstraint(mic(SPEECH)), { deviceId: { exact: "mic-1" } });
  assert.deepEqual(deviceConstraint(makeTrack("audio")), {});
  assert.equal(describeProcessing(mic(MUSIC)), "實際設定：降噪 關・自動增益 關・回音消除 開。");
  assert.equal(describeProcessing(makeTrack("audio")), "瀏覽器沒有回報實際設定。");
});

test("captureMedia 帶演出模式的聲音設定時只換聲音；裝置不支援時退回非強制的設定", async () => {
  const audio = { preferred: exactConstraints(MUSIC), fallback: MUSIC };
  const stream = { id: "stream" };
  const direct = makeDevices([stream]);
  assert.deepEqual(await captureMedia(direct, { audio }), { stream, fallback: false });
  assert.deepEqual(direct.requests[0].audio, exactConstraints(MUSIC));
  assert.deepEqual(direct.requests[0].video, { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30, max: 30 } });
  const second = makeDevices([named("OverconstrainedError"), stream]);
  assert.deepEqual(await captureMedia(second, { audio }), { stream, fallback: true });
  assert.deepEqual(second.requests[1], { video: true, audio: MUSIC });
  const plain = makeDevices([stream]);
  await captureMedia(plain, { audio: null });
  assert.deepEqual(plain.requests[0].audio, SPEECH, "一般模式與原本相同");
});

// ===== 聲音位元率 =====
class FakePeerConnection {
  constructor() { this.localDescription = null; this.remoteDescription = null; this.connectionState = "new"; this.log = []; }
  getSenders() { return this.senders || []; }
  async createOffer() { this.log.push("createOffer"); return { type: "offer", sdp: "v=0" }; }
  async setLocalDescription(description) { this.log.push("setLocalDescription"); this.localDescription = description; }
  close() {}
}

function makeSender(kind, { reject = false, encodings = [{ active: true }] } = {}) {
  return {
    track: { kind }, applied: [], parameters: { encodings },
    getParameters() { return structuredClone(this.parameters); },
    async setParameters(parameters) {
      if (reject) throw new Error("test-only rejected");
      this.applied.push(structuredClone(parameters));
      this.parameters = structuredClone(parameters);
    },
  };
}

function sessionWith(...senders) {
  const session = new PeerSession({}, { PeerConnection: FakePeerConnection });
  session.pc.senders = senders;
  return session;
}

test("limitAudio 排在 SDP 之後，只設定聲音的 sender；null 拿掉上限", async () => {
  const audio = makeSender("audio");
  const video = makeSender("video");
  const session = sessionWith(video, audio);
  const offering = session.createOffer();
  const limiting = session.limitAudio(PERFORMANCE_AUDIO_BITRATE_BPS);
  assert.equal(audio.applied.length, 0, "還沒完成 SDP 前不設定");
  await offering;
  assert.equal(await limiting, true);
  assert.equal(audio.applied[0].encodings[0].maxBitrate, 128_000);
  assert.equal(video.applied.length, 0);
  assert.equal(await session.limitAudio(null), true);
  assert.equal("maxBitrate" in audio.applied[1].encodings[0], false);
  session.close();
});

test("limitAudio 被拒絕、沒有聲音 sender 或已關閉時回傳 false，不影響 session", async () => {
  const rejected = sessionWith(makeSender("audio", { reject: true }));
  assert.equal(await rejected.limitAudio(128_000), false);
  assert.deepEqual(await rejected.createOffer(), { type: "offer", sdp: "v=0" }, "佇列照常可用");
  assert.equal(await sessionWith(makeSender("video")).limitAudio(128_000), false);
  assert.equal(await sessionWith(makeSender("audio", { encodings: [] })).limitAudio(128_000), false);
  const closed = sessionWith(makeSender("audio"));
  closed.close();
  assert.equal(await closed.limitAudio(128_000), false);
});

test("送出的聲音位元率由兩次 getStats 計算；計數器重設或時間沒前進時不顯示", () => {
  const report = (bytesSent, timestamp) => new Map([
    ["V", { type: "outbound-rtp", kind: "video", bytesSent: 9_999_999, timestamp }],
    ["A", { type: "outbound-rtp", kind: "audio", bytesSent, timestamp }],
  ]);
  const first = readOutboundAudio(report(1000, 1000));
  const second = readOutboundAudio(report(33_000, 3000));
  assert.equal(bitrateBetween(first, second), 128_000);
  assert.equal(bitrateBetween(second, first), null);
  assert.equal(bitrateBetween(null, second), null);
  assert.equal(readOutboundAudio(new Map()), null);
  assert.equal(readOutboundAudio(null), null);
});

// ===== 切換麥克風 =====
test("applyConstraints 真的改到設定時直接使用，不重新取得麥克風", async () => {
  const track = mic(SPEECH, { apply: "apply" });
  const devices = makeDevices([]);
  assert.deepEqual(await switchMicrophone({ track, processing: MUSIC, previous: SPEECH, mediaDevices: devices }), { stream: null, verified: true });
  assert.deepEqual(track.applied, [exactConstraints(MUSIC)]);
  assert.equal(devices.requests.length, 0);
  assert.equal(track.stopCount, 0);
});

test("applyConstraints 假裝成功但設定沒變：重新取得同一支麥克風，先開新的、舊的不停", async () => {
  for (const apply of ["ignore", "reject"]) {
    const track = mic(SPEECH, { apply });
    const stream = makeStream(mic(HEADPHONES));
    const devices = makeDevices([stream]);
    assert.deepEqual(await switchMicrophone({ track, processing: HEADPHONES, previous: SPEECH, mediaDevices: devices }), { stream, verified: true });
    assert.deepEqual(devices.requests, [{ audio: { ...exactConstraints(HEADPHONES), deviceId: { exact: "mic-1" } } }]);
    assert.equal(track.stopCount, 0, "由頁面換上新的之後才停");
  }
});

test("同一支麥克風的設定不能並存：先停舊的再開；暫時拿到設定不符的軌道要停止", async () => {
  const track = mic(SPEECH);
  track.onended = () => assert.fail("自己停止舊軌道不能觸發停播");
  const wrong = mic(SPEECH);
  const right = makeStream(mic(MUSIC));
  const devices = makeDevices([makeStream(wrong), () => { assert.equal(track.stopCount, 1, "重開之前先停舊的"); return right; }]);
  assert.deepEqual(await switchMicrophone({ track, processing: MUSIC, previous: SPEECH, mediaDevices: devices }), { stream: right, verified: true });
  assert.equal(wrong.stopCount, 1);
  assert.equal(track.onended, null);

  const busy = mic(SPEECH);
  const opened = makeStream(mic(MUSIC));
  const retry = makeDevices([named("OverconstrainedError"), opened]);
  assert.equal((await switchMicrophone({ track: busy, processing: MUSIC, previous: SPEECH, mediaDevices: retry })).stream, opened);
  assert.equal(busy.stopCount, 1);
});

test("裝置做不到強制設定時用非強制的設定，並回報沒有完全套用", async () => {
  const track = mic(SPEECH);
  const loose = makeStream(mic({ ...SPEECH, noiseSuppression: false }));
  const devices = makeDevices([named("OverconstrainedError"), named("OverconstrainedError"), loose]);
  assert.deepEqual(await switchMicrophone({ track, processing: MUSIC, previous: SPEECH, mediaDevices: devices }), { stream: loose, verified: false });
  assert.deepEqual(devices.requests.at(-1), { audio: { ...MUSIC, deviceId: { exact: "mic-1" } } });
});

test("全部失敗時換回原設定；拒絕權限時不動原本的麥克風", async () => {
  const track = mic(SPEECH);
  const restored = makeStream(mic(SPEECH));
  const overconstrained = named("OverconstrainedError");
  const devices = makeDevices([overconstrained, overconstrained, overconstrained, restored]);
  await assert.rejects(switchMicrophone({ track, processing: MUSIC, previous: SPEECH, mediaDevices: devices }),
    (failure) => failure.lost === true && failure.restored === restored);
  assert.deepEqual(devices.requests.at(-1), { audio: { ...SPEECH, deviceId: { exact: "mic-1" } } });

  const gone = makeDevices([overconstrained]);
  await assert.rejects(switchMicrophone({ track: mic(SPEECH), processing: MUSIC, previous: SPEECH, mediaDevices: gone }),
    (failure) => failure.lost === true && failure.restored === null);

  const kept = mic(SPEECH);
  await assert.rejects(switchMicrophone({ track: kept, processing: MUSIC, previous: SPEECH, mediaDevices: makeDevices([named("NotAllowedError")]) }),
    (failure) => failure.name === "NotAllowedError");
  assert.equal(kept.stopCount, 0);
});

test("切換途中停播：不再開新的麥克風，也不停掉已經換場的軌道", async () => {
  let stopped = false;
  const track = mic(SPEECH);
  const devices = makeDevices([() => { stopped = true; throw named("OverconstrainedError"); }]);
  assert.deepEqual(await switchMicrophone({ track, processing: MUSIC, previous: SPEECH, mediaDevices: devices, cancelled: () => stopped }),
    { stream: null, verified: null });
  assert.equal(devices.requests.length, 1);
  assert.equal(track.stopCount, 0);
});

// ===== 混音器 =====
function audioContextFakes() {
  const contexts = [];
  const node = (kind, extra = {}) => ({
    kind, outputs: [], disconnected: 0,
    connect(target) { this.outputs.push(target); return target; },
    disconnect() { this.outputs = []; this.disconnected += 1; },
    ...extra,
  });
  class FakeAudioContext {
    constructor() { this.state = "running"; this.destination = node("speakers"); this.sources = []; this.fail = false; contexts.push(this); }
    createGain() { return node("gain", { gain: { value: 1 } }); }
    createMediaStreamDestination() { const track = makeTrack("audio", { label: "mix" }); return node("destination", { stream: makeStream(track) }); }
    createMediaStreamSource(stream) {
      if (this.fail) throw new Error("test-only");
      const source = node("microphone", { stream });
      this.sources.push(source);
      return source;
    }
    createMediaElementSource(element) { return node("music", { element }); }
    async resume() {}
    async close() {}
  }
  return { contexts, FakeAudioContext };
}

test("AudioMixer.setMicrophone 換輸入、混音軌不變；接不上時保留原本的", () => {
  const { contexts, FakeAudioContext } = audioContextFakes();
  const mixer = new AudioMixer(makeStream(mic(SPEECH)), { AudioContextClass: FakeAudioContext });
  const track = mixer.track;
  const next = makeStream(mic(MUSIC));
  assert.equal(mixer.setMicrophone(next), true);
  const [first, second] = contexts[0].sources;
  assert.equal(first.disconnected, 1);
  assert.deepEqual(second.outputs, [mixer.micGain]);
  assert.equal(mixer.track, track);
  contexts[0].fail = true;
  assert.equal(mixer.setMicrophone(makeStream(mic(SPEECH))), false);
  assert.deepEqual(second.outputs, [mixer.micGain], "保留原本的輸入");
  mixer.close();
  assert.equal(mixer.setMicrophone(next), false);
});

// ===== 後台的開關 =====
class FakeElement {
  constructor(id) { this.id = id; this.textContent = ""; this.disabled = false; this.checked = id === "performance-echo"; this.open = false; this.attributes = new Map(); this.listeners = new Map(); }
  setAttribute(name, value) { this.attributes.set(name, value); }
  addEventListener(name, handler) { this.listeners.set(name, handler); }
  fire(name) { if (!this.disabled) this.listeners.get(name)?.(); }
}

function makeMode({ devices = makeDevices([]), track = mic(SPEECH), phase = "live", sessions = [] } = {}) {
  const elements = Object.fromEntries(["toggle", "echo", "state", "status", "bitrate", "error", "group"].map((name) => [name, new FakeElement(`performance-${name}`)]));
  const timers = new Map();
  let nextTimer = 0;
  const mode = new PerformanceMode(elements, {
    mediaDevices: () => devices,
    setTimeout: (callback, delay) => { nextTimer += 1; timers.set(nextTimer, { callback, delay }); return nextTimer; },
    clearTimeout: (id) => { timers.delete(id); },
  });
  const host = {
    current: phase, generation: 1, track, replaced: [], changed: 0, list: sessions,
    phase() { return this.current; },
    token() { return this.generation; },
    microphone() { return this.track; },
    async replaceMicrophone(stream) { this.replaced.push(stream); this.track = stream.getAudioTracks()[0]; },
    captureChanged() { this.changed += 1; },
    sessions() { return this.list; },
  };
  mode.attach(host);
  return { mode, elements, timers, host, devices };
}

function fakeSession(reports = []) {
  let reads = 0;
  return { limits: [], async limitAudio(value) { this.limits.push(value); return true; }, async getStats() { return reports[Math.min(reads++, reports.length - 1)]; } };
}

test("沒開播時切換只記住設定；開播時使用強制的聲音設定，一般模式沿用原本的", async () => {
  const { mode, elements, devices } = makeMode({ phase: "idle", track: null });
  assert.equal(mode.captureAudio(), null);
  elements.toggle.fire("click");
  await settle();
  assert.equal(elements.toggle.textContent, "演出模式：開");
  assert.equal(elements.toggle.attributes.get("aria-pressed"), "true");
  assert.equal(elements.state.textContent, "開");
  assert.equal(elements.status.textContent, "下次開播時套用演出模式。");
  assert.deepEqual(mode.captureAudio(), { preferred: exactConstraints(MUSIC), fallback: MUSIC });
  elements.echo.checked = false;
  elements.echo.fire("change");
  await settle();
  assert.deepEqual(mode.captureAudio(), { preferred: exactConstraints(HEADPHONES), fallback: HEADPHONES });
  assert.equal(devices.requests.length, 0);
});

test("直播中開啟：換上新的麥克風、每位觀眾 128 kbps；關閉後換回並拿掉上限", async () => {
  const sessions = [fakeSession(), fakeSession()];
  const music = makeStream(mic(MUSIC));
  const speech = makeStream(mic(SPEECH));
  const { elements, host, mode } = makeMode({ devices: makeDevices([music, speech]), sessions });
  elements.toggle.fire("click");
  assert.equal(elements.toggle.disabled, true, "切換中鎖定");
  assert.equal(elements.echo.disabled, true);
  await settle();
  assert.deepEqual(host.replaced, [music]);
  assert.deepEqual(sessions.map((session) => session.limits), [[128_000], [128_000]]);
  assert.equal(elements.status.textContent, "實際設定：降噪 關・自動增益 關・回音消除 開。");
  const late = fakeSession();
  mode.sessionReady(late);
  mode.sessionReady(late);
  assert.deepEqual(late.limits, [128_000], "新觀眾也套用，同一條只設一次");
  elements.toggle.fire("click");
  await settle();
  assert.deepEqual(host.replaced, [music, speech]);
  assert.deepEqual(sessions.map((session) => session.limits), [[128_000, null], [128_000, null]]);
  const normal = fakeSession();
  mode.sessionReady(normal);
  assert.deepEqual(normal.limits, [], "一般模式不動 sender");
});

test("原軌道直接改好設定時不換軌道；一般模式勾選回音消除不碰麥克風", async () => {
  const { elements, host, devices } = makeMode({ track: mic(SPEECH, { apply: "apply" }) });
  elements.echo.checked = false;
  elements.echo.fire("change");
  await settle();
  assert.equal(host.track.applied.length, 0);
  elements.toggle.fire("click");
  await settle();
  assert.deepEqual(host.track.applied, [exactConstraints(HEADPHONES)]);
  assert.deepEqual([host.replaced.length, host.changed, devices.requests.length], [0, 1, 0]);
});

test("切換失敗：維持原本的模式並說明；麥克風被停掉時換回原設定", async () => {
  const overconstrained = named("OverconstrainedError");
  const restored = makeStream(mic(SPEECH));
  const failed = makeMode({ devices: makeDevices([overconstrained, overconstrained, overconstrained, restored]), sessions: [fakeSession()] });
  failed.elements.toggle.fire("click");
  await settle();
  assert.equal(failed.elements.toggle.textContent, "演出模式：關");
  assert.equal(failed.elements.error.textContent, "這支麥克風無法切換，維持原本的聲音。");
  assert.deepEqual(failed.host.replaced, [restored]);
  assert.deepEqual(failed.host.list[0].limits, []);

  const lost = makeMode({ devices: makeDevices([overconstrained]) });
  lost.elements.toggle.fire("click");
  await settle();
  assert.equal(lost.elements.error.textContent, "切換失敗，麥克風已停止。請停止直播後重新開播。");

  const denied = makeMode({ devices: makeDevices([named("NotAllowedError")]) });
  denied.elements.toggle.fire("click");
  await settle();
  assert.equal(denied.elements.error.textContent, "沒有麥克風權限，維持原本的聲音。");
  assert.equal(denied.elements.toggle.disabled, false);
});

test("沒有完全套用時照樣啟用並提醒看實際設定", async () => {
  const loose = makeStream(mic({ ...SPEECH, noiseSuppression: false }));
  const overconstrained = named("OverconstrainedError");
  const { elements } = makeMode({ devices: makeDevices([overconstrained, overconstrained, loose]) });
  elements.toggle.fire("click");
  await settle();
  assert.equal(elements.toggle.textContent, "演出模式：開");
  assert.match(elements.error.textContent, /沒有完全套用/);
  assert.equal(elements.status.textContent, "實際設定：降噪 關・自動增益 開・回音消除 開。");
});

test("切換途中停播或開播流程中：遲到的麥克風停止，不換上；開播流程中鎖定", async () => {
  const late = mic(MUSIC);
  const { elements, host, mode } = makeMode({ devices: makeDevices([() => { host.generation += 1; host.current = "idle"; return makeStream(late); }]) });
  elements.toggle.fire("click");
  await settle();
  assert.deepEqual(host.replaced, []);
  assert.equal(late.stopCount, 1);
  assert.equal(elements.toggle.textContent, "演出模式：關");
  host.current = "busy";
  mode.sync();
  assert.equal(elements.toggle.disabled, true);
  await mode.change({ performance: true });
  assert.equal(mode.performance, false);
});

test("直播中每 2 秒量一次送出的聲音，讀完才排下一次；停播後停止並清掉數字", async () => {
  const report = (bytesSent, timestamp) => new Map([["A", { type: "outbound-rtp", kind: "audio", bytesSent, timestamp }]]);
  const sessions = [fakeSession([report(0, 0), report(32_000, 2000)]), fakeSession([report(0, 0), report(30_000, 2000)])];
  const { mode, elements, timers, host } = makeMode({ sessions });
  mode.sync();
  assert.equal(timers.size, 0, "一般模式且分區收起時不量");
  elements.group.open = true;
  mode.sync();
  mode.sync();
  assert.deepEqual([...timers.values()].map((timer) => timer.delay), [AUDIO_STATS_INTERVAL_MS]);
  for (let round = 0; round < 2; round += 1) {
    const [[id, timer]] = [...timers];
    timers.delete(id);
    timer.callback();
    await settle();
    assert.equal(timers.size, 1);
  }
  assert.equal(elements.bitrate.textContent, "目前送出的聲音：平均 124 kbps（2 位觀眾）。");
  host.current = "idle";
  mode.sync();
  assert.equal(timers.size, 0);
  assert.equal(elements.bitrate.textContent, "");
});

// ===== 主播頁整合 =====
async function withStudio({ capture, audio = false }, body) {
  const saved = new Map();
  const install = (name, value) => {
    saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  };
  const elements = new Map();
  const element = (id) => {
    if (!elements.has(id)) {
      const listeners = new Map();
      elements.set(id, {
        id, textContent: "", value: { "music-volume": "50", "mic-volume": "100" }[id] ?? "", disabled: false, hidden: false, checked: false, files: [],
        dataset: {}, style: {}, children: [], attributes: new Map(), srcObject: null, videoWidth: 1280, videoHeight: 720,
        classList: { toggle() {} }, setAttribute(name, value) { this.attributes.set(name, value); },
        append() {}, replaceChildren() {}, remove() {}, play: async () => {},
        addEventListener(name, handler) { listeners.set(name, [...(listeners.get(name) || []), handler]); },
        fire(name) { return (listeners.get(name) || []).map((handler) => handler({ type: name, preventDefault() {} })); },
        click() { return this.disabled ? [] : this.fire("click"); },
      });
    }
    return elements.get(id);
  };
  const connections = [];
  class Connection extends FakePeerConnection {
    constructor() { super(); this.tracks = []; this.closeCount = 0; connections.push(this); }
    addTrack(track) {
      const sender = Object.assign(makeSender(track.kind), { track, replaced: [], async replaceTrack(next) { this.replaced.push(next); this.track = next; } });
      this.tracks.push(sender);
      return sender;
    }
    getSenders() { return this.tracks; }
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
  const context = audioContextFakes();
  const devices = makeDevices(capture);
  try {
    install("document", { body: { dataset: {} }, getElementById: element, createElement: () => element(`created-${elements.size}`) });
    install("window", { isSecureContext: true, addEventListener() {} });
    install("navigator", { mediaDevices: devices });
    install("fetch", async () => ({ ok: true, json: async () => ({ iceServers: [] }) }));
    install("io", () => socket);
    install("RTCPeerConnection", Connection);
    install("localStorage", undefined);
    install("AudioContext", audio ? context.FakeAudioContext : undefined);
    install("setTimeout", () => 0);
    install("clearTimeout", () => {});
    const mode = initPerformance(globalThis.document);
    install("StreamTogetherPerformance", mode);
    await import(`../static/js/broadcast.js?performance-test=${Math.random()}`);
    await settle();
    await body({ elements, element, socket, outgoing, connections, devices, mode, context });
  } finally {
    socket.disconnect();
    await settle();
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  }
}

const cameraTrack = () => makeTrack("video", { settings: { width: 1280, height: 720 } });

test("主播頁：直播中切換演出模式只換聲音軌，不重新協商、影像與連線不動，靜音狀態保留", async () => {
  const first = makeStream(cameraTrack(), mic(SPEECH));
  const music = makeStream(mic(MUSIC));
  await withStudio({ capture: [first, music] }, async ({ element, socket, outgoing, connections, devices }) => {
    const [camera, speechTrack] = first.getTracks();
    element("start-broadcast").click();
    await settle();
    assert.deepEqual(devices.requests[0].audio, SPEECH, "一般模式的擷取設定不變");
    for (const id of ["viewer-one", "viewer-two"]) socket.server("viewer:joined", { viewer_id: id, stream_id: "stream-one", connection_id: `${id}-c` });
    await settle();
    const offers = outgoing.filter((item) => item.event === "webrtc:offer").length;
    assert.equal(offers, 2);
    element("toggle-mic").click();
    element("performance-toggle").click();
    await settle();
    const [musicTrack] = music.getTracks();
    for (const connection of connections) {
      const [video, audio] = connection.tracks;
      assert.equal(video.track, camera);
      assert.deepEqual(video.replaced, []);
      assert.deepEqual(audio.replaced, [musicTrack]);
      assert.equal(audio.parameters.encodings[0].maxBitrate, 128_000);
      assert.equal(connection.closeCount, 0);
    }
    assert.equal(outgoing.filter((item) => item.event === "webrtc:offer").length, offers, "沒有重新協商");
    assert.equal(musicTrack.enabled, false, "切換前已靜音，換上後維持靜音");
    assert.equal(speechTrack.stopCount, 1);
    assert.equal(camera.stopCount, 0);
    assert.deepEqual(first.getAudioTracks(), [musicTrack], "預覽用的串流也換上新的麥克風");
    assert.match(element("broadcast-quality").textContent, /降噪 關/);
    socket.server("viewer:joined", { viewer_id: "viewer-three", stream_id: "stream-one", connection_id: "c3" });
    await settle();
    const late = connections.at(-1).tracks.find((sender) => sender.track.kind === "audio");
    assert.equal(late.track, musicTrack, "新觀眾拿到目前的麥克風");
    assert.equal(late.parameters.encodings[0].maxBitrate, 128_000);
    element("stop-broadcast").click();
    await settle();
    assert.equal(musicTrack.stopCount, 1, "停播時釋放新的麥克風");
  });
});

test("主播頁：正在混音時只換混音器的輸入，觀眾的聲音軌不變", async () => {
  const first = makeStream(cameraTrack(), mic(SPEECH));
  const music = makeStream(mic(MUSIC));
  await withStudio({ capture: [first, music], audio: true }, async ({ element, socket, connections, context }) => {
    element("start-broadcast").click();
    await settle();
    socket.server("viewer:joined", { viewer_id: "viewer-one", stream_id: "stream-one", connection_id: "c1" });
    await settle();
    element("mic-volume").fire("input");
    await settle();
    const audio = connections[0].tracks.find((sender) => sender.track.kind === "audio");
    const mixTrack = audio.track;
    assert.equal(mixTrack.label, "mix");
    element("performance-toggle").click();
    await settle();
    assert.equal(audio.track, mixTrack, "混音軌沒有換");
    assert.deepEqual(audio.replaced, [mixTrack]);
    const [before, after] = context.contexts[0].sources;
    assert.equal(before.disconnected, 1);
    assert.equal(after.stream, music);
    assert.equal(audio.parameters.encodings[0].maxBitrate, 128_000);
    assert.equal(first.getAudioTracks()[0], music.getAudioTracks()[0]);
  });
});

test("主播頁：先開演出模式再開播，直接以演出模式的設定擷取", async () => {
  const stream = makeStream(cameraTrack(), mic(MUSIC));
  await withStudio({ capture: [stream] }, async ({ element, socket, connections, devices }) => {
    element("performance-toggle").click();
    await settle();
    element("start-broadcast").click();
    await settle();
    assert.deepEqual(devices.requests[0].audio, exactConstraints(MUSIC));
    socket.server("viewer:joined", { viewer_id: "viewer-one", stream_id: "stream-one", connection_id: "c1" });
    await settle();
    assert.equal(connections[0].tracks.find((sender) => sender.track.kind === "audio").parameters.encodings[0].maxBitrate, 128_000);
  });
});

// ===== 觀看頁的聲音位元率 =====
test("觀看頁：聲音位元率取最近幾秒平均，換串流重新計算，沒有資料時顯示「—」", () => {
  const report = (bytesReceived, timestamp) => new Map([
    ["V", { type: "inbound-rtp", kind: "video", bytesReceived: 1e9, timestamp }],
    ["A", { type: "inbound-rtp", kind: "audio", bytesReceived, timestamp }],
  ]);
  assert.deepEqual(readInboundAudio(report(5, 6)), { bytes: 5, timestamp: 6 });
  assert.equal(readInboundAudio(null), null);
  const bitrate = new AudioBitrate({ window: 2 });
  assert.equal(bitrate.add(readInboundAudio(report(0, 0))), null);
  assert.equal(bitrate.add(readInboundAudio(report(16_000, 1000))), 128_000);
  assert.equal(bitrate.add(readInboundAudio(report(32_000, 2000))), 128_000);
  assert.equal(bitrate.add(readInboundAudio(report(32_000, 3000))), 64_000, "只看最近的取樣");
  assert.equal(bitrate.add(readInboundAudio(report(10, 4000))), null, "計數器變小代表新的串流");
  assert.equal(bitrate.add(null), null);

  const listeners = new Map();
  const element = { textContent: "—" };
  initAudioStats({ getElementById: () => element }, { addEventListener: (name, handler) => listeners.set(name, handler) });
  const send = (detail) => listeners.get(STATS_EVENT)({ detail });
  send(report(0, 0));
  assert.equal(element.textContent, "—");
  send(report(15_900, 1000));
  assert.equal(element.textContent, "127 kbps");
  send(null);
  assert.equal(element.textContent, "—");
  assert.equal(initAudioStats({ getElementById: () => null }), null);
});

test("用到的 id 都在 template；watch.js 送出的事件名稱與 audio-stats.js 相同", async () => {
  const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");
  const pages = { performance: await read("templates/broadcast.html"), "audio-stats": await read("templates/watch.html") };
  for (const [script, markup] of Object.entries(pages)) {
    const ids = [...(await read(`static/js/${script}.js`)).matchAll(/getElementById(?:\?\.)?\("([^"]+)"\)/g)].map((match) => match[1]);
    assert.ok(ids.length > 0, script);
    for (const id of ids) assert.ok(markup.includes(`id="${id}"`), `${script}.js 的 ${id}`);
  }
  assert.ok((await read("static/js/watch.js")).includes(`"${STATS_EVENT}"`));
});
