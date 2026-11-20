/** Step 03：不操作鏡頭的 WebRTC 生命週期測試，使用 Node 內建測試工具。 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import nodeTest from "node:test";

// 未完成的非同步流程應明確失敗，不讓測試無限等待。
const test = (name, body) => nodeTest(name, { timeout: 5000 }, body);

// 專案保持原生瀏覽器 ES module；不因測試引入 package.json 或打包工具。
const moduleSource = await readFile(new URL("../static/js/webrtc-common.js", import.meta.url), "utf8");
const {
  PeerSession, captureMedia, videoBitrateForViewers, preferLowLatencyPlayback,
  readPlaybackStats, formatPlaybackStats, formatBitrate,
  ReactionLayer, REACTIONS, REACTION_DURATION_MS, MAX_ACTIVE_REACTIONS,
} = await import(`data:text/javascript;base64,${Buffer.from(moduleSource).toString("base64")}`);

const offer = { type: "offer", sdp: "v=0\r\ntest offer" };
const answer = { type: "answer", sdp: "v=0\r\ntest answer" };
const iceConfiguration = { iceServers: [{ urls: ["stun:example.test:19302"] }] };
const candidate = (name) => ({ candidate: `candidate:${name}`, sdpMid: "0", sdpMLineIndex: 0 });

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((accept, fail) => { resolve = accept; reject = fail; });
  return { promise, resolve, reject };
}

class FakePeerConnection {
  constructor(configuration) {
    this.configuration = configuration;
    this.remoteDescription = null;
    this.localDescription = null;
    this.connectionState = "new";
    this.iceConnectionState = "new";
    this.calls = [];
    this.acceptedCandidates = [];
    this.tracks = [];
    this.closeCount = 0;
    this.onicecandidate = null;
    this.onconnectionstatechange = null;
    this.oniceconnectionstatechange = null;
    this.ontrack = null;
  }

  addTrack(track, stream) {
    this.tracks.push({ track, stream });
  }

  async createOffer() {
    this.calls.push("createOffer");
    return { ...offer };
  }

  async createAnswer() {
    this.calls.push("createAnswer");
    return { ...answer };
  }

  async setLocalDescription(description) {
    this.calls.push("setLocalDescription");
    this.localDescription = description;
  }

  async setRemoteDescription(description) {
    this.calls.push("setRemoteDescription");
    this.remoteDescription = description;
  }

  async addIceCandidate(value) {
    assert.ok(this.remoteDescription, "remoteDescription 尚未就緒時不可傳入 ICE");
    this.calls.push("addIceCandidate");
    this.acceptedCandidates.push(value);
  }

  close() {
    this.closeCount += 1;
    this.connectionState = "closed";
  }
}

function makeSession(PeerConnection = FakePeerConnection, callbacks = {}) {
  return new PeerSession(iceConfiguration, { ...callbacks, PeerConnection });
}

test("ICE 在 SDP 前及 setRemoteDescription 等待期間依序排隊", async () => {
  const remoteGate = deferred();
  class DelayedRemote extends FakePeerConnection {
    async setRemoteDescription(description) {
      this.calls.push("setRemoteDescription");
      await remoteGate.promise;
      this.remoteDescription = description;
    }
  }
  const session = makeSession(DelayedRemote);
  const first = candidate("first");
  const second = candidate("second");
  const third = candidate("during-sdp");
  try {
    await session.addCandidate(first);
    await session.addCandidate(second);
    assert.deepEqual(session.pc.acceptedCandidates, []);
    const pendingAnswer = session.answerOffer(offer);
    await Promise.resolve();
    await session.addCandidate(third);
    assert.deepEqual(session.pc.acceptedCandidates, []);
    remoteGate.resolve();
    assert.deepEqual(await pendingAnswer, answer);
    assert.deepEqual(session.pc.acceptedCandidates, [first, second, third]);
    await session.addCandidate(null);
    assert.deepEqual(session.pc.acceptedCandidates, [first, second, third, null]);
  } finally {
    remoteGate.resolve();
    session.close();
  }
});

test("主播套用 answer 後才加入先收到的 ICE", async () => {
  const session = makeSession();
  try {
    const early = candidate("early-answer");
    assert.deepEqual(await session.createOffer(), offer);
    await session.addCandidate(early);
    assert.deepEqual(session.pc.acceptedCandidates, []);
    await session.applyAnswer(answer);
    assert.deepEqual(session.pc.remoteDescription, answer);
    assert.deepEqual(session.pc.acceptedCandidates, [early]);
  } finally {
    session.close();
  }
});

test("排隊 ICE 尚在加入時，新到 ICE 不會超越舊候選", async () => {
  const firstStarted = deferred();
  const firstGate = deferred();
  class DelayedFirstCandidate extends FakePeerConnection {
    async addIceCandidate(value) {
      assert.ok(this.remoteDescription);
      if (value?.candidate === "candidate:first") {
        firstStarted.resolve();
        await firstGate.promise;
      }
      this.acceptedCandidates.push(value);
    }
  }
  const session = makeSession(DelayedFirstCandidate);
  try {
    await session.addCandidate(candidate("first"));
    await session.addCandidate(candidate("second"));
    const applying = session.applyAnswer(answer);
    await firstStarted.promise;
    const lateCandidate = session.addCandidate(candidate("third"));
    await Promise.resolve();
    firstGate.resolve();
    await Promise.all([applying, lateCandidate]);
    assert.deepEqual(session.pc.acceptedCandidates, [candidate("first"), candidate("second"), candidate("third")]);
  } finally {
    firstGate.resolve();
    session.close();
  }
});

test("兩位觀眾的 peer、ICE 與關閉狀態彼此獨立", async () => {
  const first = makeSession();
  const second = makeSession();
  try {
    assert.notEqual(first.pc, second.pc);
    await first.addCandidate(candidate("viewer-one"));
    await second.addCandidate(candidate("viewer-two"));
    await first.applyAnswer(answer);
    assert.deepEqual(first.pc.acceptedCandidates, [candidate("viewer-one")]);
    assert.deepEqual(second.pc.acceptedCandidates, []);
    first.close();
    assert.equal(second.closed, false);
    assert.equal(second.pc.closeCount, 0);
    await second.applyAnswer(answer);
    assert.deepEqual(second.pc.acceptedCandidates, [candidate("viewer-two")]);
  } finally {
    first.close();
    second.close();
  }
});

test("等待 createOffer 時關閉，不會再設定本機 SDP 或回傳過期 offer", async () => {
  const offerGate = deferred();
  class DelayedOffer extends FakePeerConnection {
    async createOffer() {
      this.calls.push("createOffer");
      return offerGate.promise;
    }
  }
  const session = makeSession(DelayedOffer);
  const pendingOffer = session.createOffer();
  await Promise.resolve();
  session.close();
  offerGate.resolve(offer);
  assert.equal(await pendingOffer, null);
  assert.equal(session.pc.localDescription, null);
  assert.equal(session.pc.closeCount, 1);
});

test("等待 remote SDP 時關閉，不會再建立 answer 或加入待處理 ICE", async () => {
  const remoteGate = deferred();
  class DelayedRemote extends FakePeerConnection {
    async setRemoteDescription(description) {
      this.calls.push("setRemoteDescription");
      await remoteGate.promise;
      this.remoteDescription = description;
    }
  }
  const session = makeSession(DelayedRemote);
  await session.addCandidate(candidate("must-not-flush"));
  const pendingAnswer = session.answerOffer(offer);
  await Promise.resolve();
  session.close();
  remoteGate.resolve();
  assert.equal(await pendingAnswer, null);
  assert.deepEqual(session.pc.acceptedCandidates, []);
  assert.equal(session.pc.calls.includes("createAnswer"), false);
  assert.equal(session.pc.calls.includes("setLocalDescription"), false);
});

test("等待本機 SDP 時關閉，不會把已過期的 offer 回傳給 signaling", async () => {
  const localStarted = deferred();
  const localGate = deferred();
  class DelayedLocal extends FakePeerConnection {
    async setLocalDescription(description) {
      this.calls.push("setLocalDescription");
      localStarted.resolve();
      await localGate.promise;
      this.localDescription = description;
    }
  }
  const session = makeSession(DelayedLocal);
  const pendingOffer = session.createOffer();
  await localStarted.promise;
  session.close();
  localGate.resolve();
  assert.equal(await pendingOffer, null);
  assert.equal(session.pc.closeCount, 1);
});

test("加入全部本機 tracks，並在 close 清除 handler 與 pending ICE", async () => {
  const session = makeSession();
  const audio = { kind: "audio" };
  const video = { kind: "video" };
  const stream = { getTracks: () => [audio, video] };
  session.addLocalStream(stream);
  assert.deepEqual(session.pc.configuration, iceConfiguration);
  assert.deepEqual(session.pc.tracks, [{ track: audio, stream }, { track: video, stream }]);
  await session.addCandidate(candidate("discard-on-close"));
  session.close();
  session.close();
  await session.addCandidate(candidate("after-close"));
  assert.equal(session.closed, true);
  assert.equal(session.pc.closeCount, 1);
  assert.deepEqual(session.pc.acceptedCandidates, []);
  for (const handler of ["onicecandidate", "onconnectionstatechange", "ontrack"]) {
    assert.equal(session.pc[handler], null, `${handler} 必須清除`);
  }
});

// addTrack 回傳可 replaceTrack 的假 sender；replaceTrack 只換送出的軌道，不碰 SDP。
class SenderPeerConnection extends FakePeerConnection {
  addTrack(track, stream) {
    super.addTrack(track, stream);
    const sender = {
      track, replaced: [],
      async replaceTrack(next) { this.replaced.push(next); this.track = next; },
    };
    this.tracks.at(-1).sender = sender;
    return sender;
  }
}

test("addLocalStream 可指定實際送出的 tracks，replaceTrack 依 kind 換掉對應 sender 且不重新協商", async () => {
  const session = makeSession(SenderPeerConnection);
  const camera = { kind: "video" };
  const microphone = { kind: "audio" };
  const filtered = { kind: "video" };
  const mixed = { kind: "audio" };
  const stream = { getTracks: () => [camera, microphone] };
  session.addLocalStream(stream, [filtered, microphone]);
  assert.deepEqual(session.pc.tracks.map((item) => item.track), [filtered, microphone]);
  assert.ok(session.pc.tracks.every((item) => item.stream === stream), "仍以原本的 stream 關聯，觀眾端收到同一個 MediaStream");
  const [videoSender, audioSender] = session.pc.tracks.map((item) => item.sender);
  assert.equal(await session.replaceTrack("video", camera), true);
  assert.deepEqual(videoSender.replaced, [camera]);
  assert.equal(audioSender.replaced.length, 0, "只換同一類型的 sender");
  assert.equal(await session.replaceTrack("audio", mixed), true);
  assert.deepEqual(audioSender.replaced, [mixed]);
  assert.equal(await session.replaceTrack("audio", mixed), true, "已在送同一條軌道時直接成功");
  assert.equal(audioSender.replaced.length, 1);
  assert.deepEqual(session.pc.calls, [], "沒有 createOffer／setLocalDescription");
});

test("replaceTrack 在沒有 sender、瀏覽器不支援、被拒絕或已關閉時回傳 false，不拋錯", async () => {
  const session = makeSession(SenderPeerConnection);
  const video = { kind: "video" };
  session.addLocalStream({ getTracks: () => [video] });
  assert.equal(await session.replaceTrack("audio", { kind: "audio" }), false, "沒有聲音 sender");
  const sender = session.pc.tracks[0].sender;
  sender.replaceTrack = async () => { throw new Error("test-only replace rejected"); };
  assert.equal(await session.replaceTrack("video", { kind: "video" }), false);
  delete sender.replaceTrack;
  assert.equal(await session.replaceTrack("video", { kind: "video" }), false, "不支援 replaceTrack");
  const pending = deferred();
  const other = makeSession(SenderPeerConnection);
  other.addLocalStream({ getTracks: () => [video] });
  other.pc.tracks[0].sender.replaceTrack = () => pending.promise;
  const replacing = other.replaceTrack("video", { kind: "video" });
  other.close();
  pending.resolve();
  assert.equal(await replacing, false, "替換途中關閉視為未完成");
  assert.equal(await other.replaceTrack("video", { kind: "video" }), false);
});

test("SDP 錯誤傳回呼叫端，其他觀眾不受影響", async () => {
  class InvalidRemote extends FakePeerConnection {
    async setRemoteDescription() {
      throw new Error("test-only invalid remote SDP");
    }
  }
  const broken = makeSession(InvalidRemote);
  const healthy = makeSession();
  try {
    await assert.rejects(broken.answerOffer(offer), /test-only invalid remote SDP/);
    assert.equal(broken.pc.localDescription, null);
    assert.deepEqual(await healthy.answerOffer(offer), answer);
    assert.equal(healthy.closed, false);
  } finally {
    broken.close();
    healthy.close();
  }
});

// ===== 擷取設定 =====
function namedError(name) {
  return Object.assign(new Error(`test-only ${name}`), { name });
}

function fakeDevices(results) {
  const requests = [];
  return {
    requests,
    async getUserMedia(constraints) {
      requests.push(constraints);
      const result = results[requests.length - 1];
      if (result instanceof Error) throw result;
      return result;
    },
  };
}

test("captureMedia 先要求 720p／30fps 與回音消除、降噪", async () => {
  const stream = { id: "preferred" };
  const devices = fakeDevices([stream]);
  assert.deepEqual(await captureMedia(devices), { stream, fallback: false });
  assert.equal(devices.requests.length, 1);
  assert.deepEqual(devices.requests[0], {
    video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30, max: 30 } },
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
});

test("captureMedia 遇到裝置不支援設定時退回瀏覽器預設", async () => {
  for (const name of ["OverconstrainedError", "NotReadableError"]) {
    const stream = { id: `fallback-${name}` };
    const devices = fakeDevices([namedError(name), stream]);
    assert.deepEqual(await captureMedia(devices), { stream, fallback: true });
    assert.deepEqual(devices.requests[1], { video: true, audio: true });
  }
});

test("captureMedia 拒絕權限、找不到裝置或已取消時不重試", async () => {
  for (const name of ["NotAllowedError", "NotFoundError"]) {
    const devices = fakeDevices([namedError(name)]);
    await assert.rejects(captureMedia(devices), (failure) => failure.name === name);
    assert.equal(devices.requests.length, 1);
  }
  const devices = fakeDevices([namedError("OverconstrainedError"), { id: "late" }]);
  await assert.rejects(captureMedia(devices, { isCancelled: () => true }), (failure) => failure.name === "OverconstrainedError");
  assert.equal(devices.requests.length, 1);
});

// ===== 位元率上限 =====
test("videoBitrateForViewers 以 6 Mbps 預算平分並限制在 500 kbps～2.5 Mbps", () => {
  const expected = [[0, 2_500_000], [1, 2_500_000], [2, 2_500_000], [3, 2_000_000], [4, 1_500_000],
    [6, 1_000_000], [12, 500_000], [50, 500_000], ["not-a-number", 2_500_000]];
  for (const [count, bitrate] of expected) assert.equal(videoBitrateForViewers(count), bitrate, `觀眾數 ${count}`);
});

class FakeSender {
  constructor(kind, { encodings = [{ active: true }], reject = () => false, log = [] } = {}) {
    this.track = { kind };
    this.parameters = { transactionId: "t-0", encodings };
    this.applied = [];
    this.reject = reject;
    this.log = log;
  }
  getParameters() { return structuredClone(this.parameters); }
  async setParameters(parameters) {
    this.log.push(`setParameters:${this.track.kind}`);
    if (this.reject(parameters)) throw new Error("test-only rejected parameters");
    this.applied.push(structuredClone(parameters));
  }
}

function sessionWithSenders(senders) {
  class WithSenders extends FakePeerConnection {
    getSenders() { return senders; }
  }
  return makeSession(WithSenders);
}

test("limitSenders 排在 SDP 之後，只設定影像 sender 的上限與 degradationPreference", async () => {
  const log = [];
  const video = new FakeSender("video", { log });
  const audio = new FakeSender("audio", { log });
  const session = sessionWithSenders([audio, video]);
  try {
    const offering = session.createOffer();
    const limiting = session.limitSenders({ maxBitrate: 1_500_000 });
    await offering;
    assert.equal(await limiting, true);
    assert.deepEqual([...session.pc.calls, ...log], ["createOffer", "setLocalDescription", "setParameters:video"]);
    assert.equal(video.applied.length, 1);
    assert.equal(video.applied[0].encodings[0].maxBitrate, 1_500_000);
    assert.equal(video.applied[0].degradationPreference, "maintain-framerate");
    assert.equal(video.applied[0].transactionId, "t-0");
    assert.equal(audio.applied.length, 0);
  } finally {
    session.close();
  }
});

test("limitSenders 不接受 degradationPreference 時仍套用位元率上限", async () => {
  const video = new FakeSender("video", { reject: (parameters) => "degradationPreference" in parameters });
  const session = sessionWithSenders([video]);
  try {
    assert.equal(await session.limitSenders({ maxBitrate: 800_000 }), true);
    assert.equal(video.applied.length, 1);
    assert.equal(video.applied[0].encodings[0].maxBitrate, 800_000);
    assert.equal("degradationPreference" in video.applied[0], false);
  } finally {
    session.close();
  }
});

test("limitSenders 無法設定時回傳 false，不拋錯也不影響 session", async () => {
  const rejected = sessionWithSenders([new FakeSender("video", { reject: () => true })]);
  const noEncodings = sessionWithSenders([new FakeSender("video", { encodings: [] })]);
  const noSenders = makeSession();
  const closedSender = new FakeSender("video");
  const closed = sessionWithSenders([closedSender]);
  closed.close();
  try {
    assert.equal(await rejected.limitSenders({ maxBitrate: 1_000_000 }), false);
    assert.equal(rejected.closed, false);
    assert.equal(await noEncodings.limitSenders({ maxBitrate: 1_000_000 }), false);
    assert.equal(await noSenders.limitSenders({ maxBitrate: 1_000_000 }), false);
    assert.equal(await closed.limitSenders({ maxBitrate: 1_000_000 }), false);
    assert.equal(closedSender.applied.length, 0);
    assert.deepEqual(await rejected.answerOffer(offer), answer, "失敗後 SDP 佇列仍可使用");
  } finally {
    rejected.close();
    noEncodings.close();
    noSenders.close();
  }
});

// 會記住 setParameters 結果的 sender：getParameters 讀回上一次套用的值（與瀏覽器相同），可模擬忽略縮小倍率。
class RememberingSender extends FakeSender {
  constructor(kind, { ignoreScale = false, ...options } = {}) {
    super(kind, options);
    this.ignoreScale = ignoreScale;
  }
  async setParameters(parameters) {
    await super.setParameters(parameters);
    const next = structuredClone(parameters);
    if (this.ignoreScale) for (const encoding of next.encodings) delete encoding.scaleResolutionDownBy;
    this.parameters = next;
  }
}

test("limitSenders 帶 scaleResolutionDownBy 時同時設定並讀回確認", async () => {
  const video = new RememberingSender("video");
  const session = sessionWithSenders([video]);
  try {
    assert.equal(await session.limitSenders({ maxBitrate: 400_000, scaleResolutionDownBy: 2 }), true);
    assert.equal(video.applied.at(-1).encodings[0].maxBitrate, 400_000);
    assert.equal(video.applied.at(-1).encodings[0].scaleResolutionDownBy, 2);
    assert.equal(video.applied.at(-1).degradationPreference, "maintain-framerate");
    // 改回自動（不帶倍率）：先前縮小過的 encoding 還原成 1。
    assert.equal(await session.limitSenders({ maxBitrate: 2_500_000 }), true);
    assert.equal(video.applied.at(-1).encodings[0].scaleResolutionDownBy, 1);
    assert.equal(video.applied.at(-1).encodings[0].maxBitrate, 2_500_000);
    // 倍率 ≤ 1 或不是數字時視為不縮小。
    assert.equal(await session.limitSenders({ maxBitrate: 1_000_000, scaleResolutionDownBy: 0.5 }), true);
    assert.equal(video.applied.at(-1).encodings[0].scaleResolutionDownBy, 1);
  } finally {
    session.close();
  }
});

test("limitSenders 沒帶倍率、也從沒縮小過時不寫 scaleResolutionDownBy（與原本相同）", async () => {
  const video = new RememberingSender("video", { encodings: [{ active: true, scaleResolutionDownBy: 1 }] });
  const plain = new FakeSender("video");
  const session = sessionWithSenders([video]);
  const plainSession = sessionWithSenders([plain]);
  try {
    assert.equal(await session.limitSenders({ maxBitrate: 1_500_000 }), true);
    assert.equal(video.applied[0].encodings[0].scaleResolutionDownBy, 1, "原值 1 保留，不另外改寫");
    assert.equal(await plainSession.limitSenders({ maxBitrate: 1_500_000 }), true);
    assert.equal("scaleResolutionDownBy" in plain.applied[0].encodings[0], false);
  } finally {
    session.close();
    plainSession.close();
  }
});

test("瀏覽器拒絕或忽略縮小倍率時 limitSenders 回傳 false", async () => {
  const rejecting = new RememberingSender("video", {
    reject: (parameters) => parameters.encodings.some((encoding) => "scaleResolutionDownBy" in encoding),
  });
  const ignoring = new RememberingSender("video", { ignoreScale: true });
  const preferenceOnly = new RememberingSender("video", { reject: (parameters) => "degradationPreference" in parameters });
  const sessions = [sessionWithSenders([rejecting]), sessionWithSenders([ignoring]), sessionWithSenders([preferenceOnly])];
  try {
    assert.equal(await sessions[0].limitSenders({ maxBitrate: 400_000, scaleResolutionDownBy: 2 }), false);
    assert.equal(rejecting.applied.length, 0);
    assert.equal(await sessions[0].limitSenders({ maxBitrate: 2_500_000 }), true, "改回自動仍可套用位元率");
    assert.equal(await sessions[1].limitSenders({ maxBitrate: 400_000, scaleResolutionDownBy: 2 }), false, "讀回不是 2");
    assert.equal(await sessions[2].limitSenders({ maxBitrate: 400_000, scaleResolutionDownBy: 2 }), true,
      "只拒絕 degradationPreference 時第二輪仍帶倍率");
    assert.equal(preferenceOnly.applied.at(-1).encodings[0].scaleResolutionDownBy, 2);
  } finally {
    for (const session of sessions) session.close();
  }
});

// ===== 播放緩衝 =====
test("preferLowLatencyPlayback 只在支援時把 jitterBufferTarget 設為 0", () => {
  const supported = { jitterBufferTarget: null };
  assert.equal(preferLowLatencyPlayback(supported), true);
  assert.equal(supported.jitterBufferTarget, 0);
  assert.equal(preferLowLatencyPlayback({}), false);
  assert.equal(preferLowLatencyPlayback(undefined), false);
  const throwing = { get jitterBufferTarget() { return null; }, set jitterBufferTarget(_value) { throw new RangeError("test-only"); } };
  assert.equal(preferLowLatencyPlayback(throwing), false);
});

// ===== 連線數據 =====
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-6, `${actual} ≠ ${expected}`);

function statsReport(entries) {
  return new Map(entries.map((entry) => [entry.id, entry]));
}

function directReport({ timestamp, videoBytes, audioBytes, videoDelay, videoEmitted, audioDelay, audioEmitted, rtt, framesPerSecond = 30, framesDecoded }) {
  return statsReport([
    { id: "IV", type: "inbound-rtp", kind: "video", timestamp, bytesReceived: videoBytes, framesPerSecond, framesDecoded,
      frameWidth: 1280, frameHeight: 720, jitterBufferDelay: videoDelay, jitterBufferEmittedCount: videoEmitted },
    { id: "IA", type: "inbound-rtp", kind: "audio", timestamp, bytesReceived: audioBytes,
      jitterBufferDelay: audioDelay, jitterBufferEmittedCount: audioEmitted },
    { id: "T", type: "transport", selectedCandidatePairId: "CP" },
    { id: "CP-old", type: "candidate-pair", localCandidateId: "L2", remoteCandidateId: "R", state: "failed", currentRoundTripTime: 9 },
    { id: "CP", type: "candidate-pair", localCandidateId: "L", remoteCandidateId: "R", nominated: true, state: "succeeded", currentRoundTripTime: rtt },
    { id: "L", type: "local-candidate", candidateType: "host", protocol: "udp" },
    { id: "L2", type: "local-candidate", candidateType: "relay", protocol: "udp" },
    { id: "R", type: "remote-candidate", candidateType: "srflx", protocol: "udp" },
  ]);
}

test("readPlaybackStats 第一筆用累計緩衝，第二筆計算位元率與本期緩衝", () => {
  const first = readPlaybackStats(directReport({ timestamp: 1000, videoBytes: 100_000, audioBytes: 4_000,
    videoDelay: 1.5, videoEmitted: 30, audioDelay: 1920, audioEmitted: 48_000, rtt: 0.04 }));
  near(first.view.bufferMs, 50);
  near(first.view.rttMs, 40);
  near(first.view.latencyMs, 70);
  assert.equal(first.view.bitrateBps, null);
  assert.equal(first.view.width, 1280);
  assert.equal(first.view.height, 720);
  assert.equal(first.view.fps, 30);
  assert.deepEqual(first.view.route, { relay: false, local: "host", remote: "srflx", protocol: "udp" });

  const second = readPlaybackStats(directReport({ timestamp: 2000, videoBytes: 350_000, audioBytes: 10_000,
    videoDelay: 3.3, videoEmitted: 60, audioDelay: 3360, audioEmitted: 96_000, rtt: 0.03 }), first.sample);
  near(second.view.bitrateBps, 2_048_000);
  near(second.view.bufferMs, 60);
  near(second.view.latencyMs, 75);
  assert.deepEqual(formatPlaybackStats(second.view), {
    latency: "約 75 ms（RTT/2 15＋緩衝 60）",
    resolution: "1280×720",
    fps: "30 fps",
    bitrate: "2.05 Mbps",
    route: "直連（host↔srflx，UDP）",
  });
});

test("readPlaybackStats 缺 framesPerSecond 時以 framesDecoded 計算，計數器重設時不顯示位元率", () => {
  const base = { videoBytes: 500_000, audioBytes: 0, videoDelay: 1, videoEmitted: 10, audioDelay: 0, audioEmitted: 0, rtt: 0.01, framesPerSecond: null };
  const first = readPlaybackStats(directReport({ ...base, timestamp: 1000, framesDecoded: 100 }));
  assert.equal(first.view.fps, null);
  const second = readPlaybackStats(directReport({ ...base, timestamp: 1500, framesDecoded: 112, videoBytes: 1_000 }), first.sample);
  near(second.view.fps, 24);
  assert.equal(second.view.bitrateBps, null, "bytesReceived 變小代表新串流，不計算負的位元率");
});

test("readPlaybackStats 判定 TURN relay，並支援 Firefox 的 selected candidate-pair", () => {
  const report = statsReport([
    { id: "P1", type: "candidate-pair", localCandidateId: "L1", remoteCandidateId: "R1", nominated: false, state: "succeeded", currentRoundTripTime: 0.2 },
    { id: "P2", type: "candidate-pair", localCandidateId: "L2", remoteCandidateId: "R1", selected: true, state: "succeeded", currentRoundTripTime: 0.08 },
    { id: "L1", type: "local-candidate", candidateType: "host", protocol: "udp" },
    { id: "L2", type: "local-candidate", candidateType: "relay", protocol: "udp" },
    { id: "R1", type: "remote-candidate", candidateType: "host", protocol: "udp" },
  ]);
  const { view } = readPlaybackStats(report);
  near(view.rttMs, 80);
  assert.equal(view.route.relay, true);
  const text = formatPlaybackStats(view);
  assert.equal(text.route, "TURN 中繼（relay↔host，UDP）");
  assert.equal(text.latency, "—（RTT/2 40 ms，尚無緩衝資料）");
});

test("沒有數據時所有欄位顯示佔位符號", () => {
  const empty = { latency: "—", resolution: "—", fps: "—", bitrate: "—", route: "—" };
  assert.deepEqual(formatPlaybackStats(null), empty);
  const { view } = readPlaybackStats(new Map());
  assert.deepEqual(view, { latencyMs: null, rttMs: null, bufferMs: null, width: null, height: null, fps: null, bitrateBps: null, route: null });
  assert.deepEqual(formatPlaybackStats(view), empty);
  assert.deepEqual(readPlaybackStats(null).view, view);
});

test("formatBitrate 以 kbps／Mbps 顯示", () => {
  assert.equal(formatBitrate(850_000), "850 kbps");
  assert.equal(formatBitrate(1_000_000), "1.00 Mbps");
  assert.equal(formatBitrate(2_500_000), "2.50 Mbps");
  assert.equal(formatBitrate(null), "—");
  assert.equal(formatBitrate(Number.NaN), "—");
});

test("PeerSession.getStats 在關閉或不支援時回傳 null", async () => {
  const report = new Map();
  class WithStats extends FakePeerConnection {
    async getStats() { return report; }
  }
  const supported = makeSession(WithStats);
  const unsupported = makeSession();
  assert.equal(await supported.getStats(), report);
  assert.equal(await unsupported.getStats(), null);
  supported.close();
  unsupported.close();
  assert.equal(await supported.getStats(), null);
});

// ===== 表情反應圖層 =====
// 假的 DOM 節點與計時器：只模擬 ReactionLayer 用到的 createElement／append／remove。
function makeNode(tag) {
  return {
    tagName: tag.toUpperCase(), className: "", textContent: "", style: {}, children: [], parent: null,
    append(child) { child.parent = this; this.children.push(child); },
    remove() {
      if (!this.parent) return;
      this.parent.children.splice(this.parent.children.indexOf(this), 1);
      this.parent = null;
    },
  };
}

function withFakeDom(body) {
  const timers = new Map();
  let timerId = 0;
  const fakes = {
    document: { createElement: (tag) => makeNode(tag) },
    setTimeout: (callback, delay) => { const id = ++timerId; timers.set(id, { callback, delay }); return id; },
    clearTimeout: (id) => { timers.delete(id); },
  };
  const saved = new Map();
  for (const [name, value] of Object.entries(fakes)) {
    saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  function fireNext() {
    const [[id, timer]] = timers;
    timers.delete(id);
    timer.callback();
  }
  try {
    body({ container: makeNode("div"), timers, fireNext });
  } finally {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  }
}

test("表情圖層只接受四種代號，以 textContent 顯示，2 秒後自動移除", () => {
  assert.deepEqual(REACTIONS, { heart: "❤️", laugh: "😂", clap: "👏", wow: "😮" });
  assert.ok(Object.isFrozen(REACTIONS));
  assert.equal(REACTION_DURATION_MS, 2000);
  withFakeDom(({ container, timers, fireNext }) => {
    const layer = new ReactionLayer(container, { random: () => 0.5 });
    assert.equal(layer.show("heart"), true);
    assert.equal(container.children.length, 1);
    const [node] = container.children;
    assert.equal(node.tagName, "SPAN");
    assert.equal(node.className, "reaction");
    assert.equal(node.textContent, "❤️");
    assert.equal(node.style.left, "50.0%");
    assert.deepEqual([...timers.values()].map((timer) => timer.delay), [REACTION_DURATION_MS]);
    // 原型鍵與非字串都不能被當成表情。
    for (const code of ["fire", "HEART", "", "__proto__", "toString", "constructor", "hasOwnProperty", null, undefined, 1, {}]) {
      assert.equal(layer.show(code), false, `不應顯示 ${String(code)}`);
    }
    assert.equal(container.children.length, 1);
    assert.equal(timers.size, 1);
    fireNext();
    assert.equal(container.children.length, 0);
    assert.equal(layer.active.size, 0);
  });
});

test("表情水平位置落在 10%～90%", () => {
  withFakeDom(({ container }) => {
    for (const [random, left] of [[0, "10.0%"], [0.999, "89.9%"]]) {
      new ReactionLayer(container, { random: () => random }).show("wow");
      assert.equal(container.children.at(-1).style.left, left);
    }
  });
});

test("同時顯示達上限時丟掉新的表情，移除後可再顯示，clear 取消所有計時器", () => {
  assert.equal(MAX_ACTIVE_REACTIONS, 20);
  withFakeDom(({ container, timers, fireNext }) => {
    const layer = new ReactionLayer(container);
    const codes = Object.keys(REACTIONS);
    const results = Array.from({ length: 25 }, (_, index) => layer.show(codes[index % codes.length]));
    assert.deepEqual(results, [...Array(20).fill(true), ...Array(5).fill(false)]);
    assert.equal(container.children.length, MAX_ACTIVE_REACTIONS);
    assert.equal(timers.size, MAX_ACTIVE_REACTIONS, "被丟掉的表情不建立計時器");
    const first = container.children[0];
    fireNext();
    assert.ok(!container.children.includes(first), "最早的表情先到期移除");
    assert.equal(container.children.length, MAX_ACTIVE_REACTIONS - 1);
    assert.equal(layer.show("clap"), true);
    assert.equal(container.children.length, MAX_ACTIVE_REACTIONS);
    layer.clear();
    assert.equal(container.children.length, 0);
    assert.equal(timers.size, 0);
    assert.equal(layer.active.size, 0);
    // 沒有圖層容器時（例如頁面缺少元素）安全略過。
    assert.equal(new ReactionLayer(null).show("heart"), false);
  });
});