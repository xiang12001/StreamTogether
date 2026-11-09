/** Step 03：不操作鏡頭的 WebRTC 生命週期測試，使用 Node 內建測試工具。 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import nodeTest from "node:test";

// 未完成的非同步流程應明確失敗，不讓測試無限等待。
const test = (name, body) => nodeTest(name, { timeout: 5000 }, body);

// 專案保持原生瀏覽器 ES module；不因測試引入 package.json 或打包工具。
const moduleSource = await readFile(new URL("../static/js/webrtc-common.js", import.meta.url), "utf8");
const { PeerSession } = await import(`data:text/javascript;base64,${Buffer.from(moduleSource).toString("base64")}`);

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
