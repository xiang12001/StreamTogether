/** #21：單一 ICE candidate 失敗不應讓整次協商失敗。PeerSession 的防禦性修正，使用 Node 內建測試工具。 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import nodeTest from "node:test";

// 未完成的非同步流程應明確失敗，不讓測試無限等待（與 test_webrtc_client.mjs 相同）。
const test = (name, body) => nodeTest(name, { timeout: 5000 }, body);

// 與 test_webrtc_client.mjs 相同：以 data: URL 載入原生瀏覽器 ES module，不引入 package.json 或打包工具。
const moduleSource = await readFile(new URL("../static/js/webrtc-common.js", import.meta.url), "utf8");
const { PeerSession } = await import(`data:text/javascript;base64,${Buffer.from(moduleSource).toString("base64")}`);

const offer = { type: "offer", sdp: "v=0\r\ntest offer" };
const answer = { type: "answer", sdp: "v=0\r\ntest answer" };
const iceConfiguration = { iceServers: [] };
const candidate = (name) => ({ candidate: `candidate:${name}`, sdpMid: "0", sdpMLineIndex: 0 });

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((accept, fail) => { resolve = accept; reject = fail; });
  return { promise, resolve, reject };
}

// 與 test_webrtc_client.mjs 的 FakePeerConnection 同一種寫法；另記錄每次嘗試，
// 名稱列在 rejected 裡的 candidate 會被 addIceCandidate 拒絕。
class FakePeerConnection {
  constructor(configuration) {
    this.configuration = configuration;
    this.remoteDescription = null;
    this.localDescription = null;
    this.connectionState = "new";
    this.calls = [];
    this.attempted = [];
    this.acceptedCandidates = [];
    this.rejected = new Set();
    this.closeCount = 0;
    this.onicecandidate = null;
    this.onconnectionstatechange = null;
    this.ontrack = null;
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
    this.attempted.push(value);
    if (value && this.rejected.has(value.candidate)) throw new Error(`test-only rejected ${value.candidate}`);
    this.acceptedCandidates.push(value);
  }

  close() {
    this.closeCount += 1;
    this.connectionState = "closed";
  }
}

function makeSession(PeerConnection = FakePeerConnection) {
  return new PeerSession(iceConfiguration, { PeerConnection });
}

function rejecting(session, ...names) {
  for (const name of names) session.pc.rejected.add(`candidate:${name}`);
}

test("觀眾端：暫存的第 2 個 candidate 加入失敗，answerOffer 仍回傳 answer，第 1、3 個照常加入並計數", async () => {
  const session = makeSession();
  rejecting(session, "second");
  try {
    for (const name of ["first", "second", "third"]) await session.addCandidate(candidate(name));
    assert.deepEqual(session.pc.attempted, [], "remote description 之前只暫存");
    assert.deepEqual(await session.answerOffer(offer), answer);
    assert.deepEqual(session.pc.attempted, [candidate("first"), candidate("second"), candidate("third")]);
    assert.deepEqual(session.pc.acceptedCandidates, [candidate("first"), candidate("third")]);
    assert.equal(session.candidateFailures, 1);
    assert.deepEqual(session.pc.calls, [
      "setRemoteDescription", "addIceCandidate", "addIceCandidate", "addIceCandidate",
      "createAnswer", "setLocalDescription",
    ]);
  } finally {
    session.close();
  }
});

test("主播端：applyAnswer 補加暫存 candidate 時第 2 個失敗，協商照常完成並計數", async () => {
  const session = makeSession();
  rejecting(session, "second");
  try {
    assert.deepEqual(await session.createOffer(), offer);
    for (const name of ["first", "second", "third"]) await session.addCandidate(candidate(name));
    await session.applyAnswer(answer);
    assert.deepEqual(session.pc.remoteDescription, answer);
    assert.deepEqual(session.pc.acceptedCandidates, [candidate("first"), candidate("third")]);
    assert.equal(session.candidateFailures, 1);
  } finally {
    session.close();
  }
});

test("remote description 已設定後，單一 addCandidate 失敗不拋錯、計數加 1，之後的 candidate 照常加入", async () => {
  const session = makeSession();
  rejecting(session, "late-bad");
  try {
    assert.deepEqual(await session.answerOffer(offer), answer);
    await session.addCandidate(candidate("late-good-1"));
    await session.addCandidate(candidate("late-bad"));
    assert.equal(session.candidateFailures, 1);
    await session.addCandidate(candidate("late-good-2"));
    await session.addCandidate(null);
    assert.deepEqual(session.pc.acceptedCandidates, [candidate("late-good-1"), candidate("late-good-2"), null]);
    assert.equal(session.candidateFailures, 1);
  } finally {
    session.close();
  }
});

test("setRemoteDescription 或 createAnswer 本身失敗時照舊拋錯，且不算 candidate 失敗", async () => {
  class InvalidRemote extends FakePeerConnection {
    async setRemoteDescription() {
      this.calls.push("setRemoteDescription");
      throw new Error("test-only invalid remote SDP");
    }
  }
  class InvalidAnswer extends FakePeerConnection {
    async createAnswer() {
      this.calls.push("createAnswer");
      throw new Error("test-only createAnswer failed");
    }
  }
  const viewerRemote = makeSession(InvalidRemote);
  const viewerAnswer = makeSession(InvalidAnswer);
  const hostRemote = makeSession(InvalidRemote);
  try {
    await viewerRemote.addCandidate(candidate("pending"));
    await assert.rejects(viewerRemote.answerOffer(offer), /test-only invalid remote SDP/);
    assert.deepEqual(viewerRemote.pc.attempted, [], "SDP 失敗時不加入暫存的 candidate");
    assert.equal(viewerRemote.pc.localDescription, null);
    await assert.rejects(viewerAnswer.answerOffer(offer), /test-only createAnswer failed/);
    assert.equal(viewerAnswer.pc.localDescription, null);
    await hostRemote.createOffer();
    await assert.rejects(hostRemote.applyAnswer(answer), /test-only invalid remote SDP/);
    // 修改前沒有這個欄位，視為 0；SDP 錯誤不計入 candidate 失敗。
    for (const session of [viewerRemote, viewerAnswer, hostRemote]) assert.equal(session.candidateFailures ?? 0, 0);
  } finally {
    viewerRemote.close();
    viewerAnswer.close();
    hostRemote.close();
  }
});

test("PeerSession close 之後不再加入 candidate", async () => {
  const pending = makeSession();
  await pending.addCandidate(candidate("pending-before-close"));
  pending.close();
  await pending.addCandidate(candidate("after-close"));
  assert.equal(await pending.answerOffer(offer), null);
  assert.deepEqual(pending.pc.attempted, []);

  const connected = makeSession();
  assert.deepEqual(await connected.answerOffer(offer), answer);
  connected.close();
  await connected.addCandidate(candidate("late-after-close"));
  assert.deepEqual(connected.pc.attempted, []);
});

test("補加暫存 candidate 途中被 close：不再加入其餘 candidate、不拋錯，關閉造成的失敗不計數", async () => {
  const started = deferred();
  const gate = deferred();
  class SlowRejecting extends FakePeerConnection {
    async addIceCandidate(value) {
      this.calls.push("addIceCandidate");
      this.attempted.push(value);
      if (value?.candidate === "candidate:slow") {
        started.resolve();
        await gate.promise;
        throw new Error("test-only closed while adding");
      }
      this.acceptedCandidates.push(value);
    }
  }
  const session = makeSession(SlowRejecting);
  await session.addCandidate(candidate("slow"));
  await session.addCandidate(candidate("never"));
  const answering = session.answerOffer(offer);
  await started.promise;
  session.close();
  gate.resolve();
  assert.equal(await answering, null);
  assert.deepEqual(session.pc.attempted, [candidate("slow")]);
  assert.equal(session.candidateFailures ?? 0, 0);
  assert.equal(session.pc.calls.includes("createAnswer"), false);
});
