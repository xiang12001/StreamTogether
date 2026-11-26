// #22 主播短暫斷線無感恢復（前端）：斷線原因白名單、寬限倒數與逾時、恢復資料、配對比對、PeerSession.restartIce。
import test from "node:test";
import assert from "node:assert/strict";

import {
  BroadcastRecovery, DEFAULT_GRACE_SECONDS, GRACE_REASONS, isGraceReason, planResume, recoveryText,
} from "../static/js/broadcast-resume.js";
import { PeerSession } from "../static/js/webrtc-common.js";

function fakeTimers() {
  let now = 1_000_000;
  const timers = new Map();
  let next = 1;
  return {
    now: () => now,
    setTimer: (callback, delay) => { const id = next++; timers.set(id, { callback, at: now + delay }); return id; },
    clearTimer: (id) => { timers.delete(id); },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].callback();
      }
      now = target;
    },
    pending: () => timers.size,
  };
}

const START = { ok: true, state: { stream_id: "s1" }, resume_token: "token-1", resume_grace_seconds: 20 };

test("只有網路層的斷線原因進入寬限；其他原因（含未知）照舊立即釋放", () => {
  assert.deepEqual([...GRACE_REASONS], ["transport close", "transport error", "ping timeout"]);
  for (const reason of GRACE_REASONS) assert.equal(isGraceReason(reason), true, reason);
  for (const reason of ["io client disconnect", "io server disconnect", "parse error", "test-only transport close", "", null, undefined]) {
    assert.equal(isGraceReason(reason), false, String(reason));
  }
  assert.equal(DEFAULT_GRACE_SECONDS, 20);
});

test("寬限：每秒倒數，逾時才通知頁面釋放並記下要補送的停播", () => {
  const timers = fakeTimers();
  const recovery = new BroadcastRecovery(timers);
  const texts = [];
  let timedOut = 0;
  assert.equal(recovery.disconnected("transport close", "s1", {}), false, "沒有開播紀錄時不寬限");
  recovery.started(START);
  assert.equal(recovery.disconnected("io client disconnect", "s1"), false);
  assert.equal(recovery.disconnected("transport close", "其他場"), false);
  const entered = recovery.disconnected("transport close", "s1", {
    onTick: (text) => texts.push(text), onTimeout: () => { timedOut += 1; },
  });
  assert.equal(entered, true);
  assert.equal(recovery.active, true);
  // 已在寬限中又斷線（例如恢復請求還沒回來）：繼續等、不釋放。原本回 false 會讓頁面立即釋放（「主播自己停播」）。
  assert.equal(recovery.disconnected("ping timeout", "s1"), true, "已在寬限中，繼續等");
  assert.equal(texts[0], recoveryText(20_000));
  assert.match(texts[0], /剩 20 秒/);
  timers.advance(5_000);
  assert.match(texts.at(-1), /剩 15 秒/);
  assert.equal(timedOut, 0);
  timers.advance(15_000);
  assert.equal(timedOut, 1);
  assert.equal(recovery.active, false);
  assert.deepEqual(recovery.takePendingStop(), { stream_id: "s1", resume_token: "token-1" });
  assert.equal(recovery.takePendingStop(), null, "只送一次");
  assert.equal(timers.pending(), 0);
});

test("恢復：送出仍持有的配對，換新 token，依快照決定關閉、保留與 ICE restart", () => {
  const timers = fakeTimers();
  const recovery = new BroadcastRecovery(timers);
  recovery.started(START);
  assert.equal(recovery.resumePayload(["c1"]), null, "不在寬限中時不送");
  recovery.disconnected("transport error", "s1");
  assert.deepEqual(recovery.resumePayload(["c1", "c2", 3]), {
    stream_id: "s1", resume_token: "token-1", active_connection_ids: ["c1", "c2"],
  });
  const peers = [
    { viewerId: "v1", connectionId: "c1", state: "connected" },
    { viewerId: "v2", connectionId: "c2", state: "failed" },
    { viewerId: "v3", connectionId: "c3", state: "connected" },
  ];
  const plan = recovery.resumed({
    ok: true, resume_token: "token-2",
    pairs: [{ viewer_id: "v1", connection_id: "c1", quality: "low" }, { viewer_id: "v2", connection_id: "c2", quality: "auto" },
      { viewer_id: "v3", connection_id: "重新配對" }],
  }, peers);
  assert.deepEqual(plan, {
    close: ["v3"], keep: [{ viewerId: "v1", quality: "low" }, { viewerId: "v2", quality: "auto" }], restart: ["v2"],
  });
  assert.equal(recovery.active, false);
  assert.equal(timers.pending(), 0, "倒數停止");
  // 下次斷線用新的 token。
  recovery.disconnected("transport close", "s1");
  assert.equal(recovery.resumePayload([]).resume_token, "token-2");
});

test("寬限中按停止或恢復失敗：結束寬限；同一場的狀態在寬限中不當成換場", () => {
  const recovery = new BroadcastRecovery(fakeTimers());
  recovery.started(START);
  recovery.disconnected("transport close", "s1");
  assert.equal(recovery.ignoresState({ live: true, stream_id: "s1", reconnecting: true, broadcaster_id: "舊" }, "s1"), true);
  assert.equal(recovery.ignoresState({ live: true, stream_id: "s1", reconnecting: false, broadcaster_id: "舊" }, "s1"), true,
    "伺服器還沒發現斷線（搶先恢復）時也不是換場");
  assert.equal(recovery.ignoresState({ live: false }, "s1"), false, "停播照常處理");
  assert.equal(recovery.ignoresState({ live: true, stream_id: "s2" }, "s1"), false, "換場照常處理");
  recovery.stopWhileRecovering();
  assert.equal(recovery.active, false);
  assert.deepEqual(recovery.takePendingStop(), { stream_id: "s1", resume_token: "token-1" });
  assert.equal(recovery.ignoresState({ live: true, stream_id: "s1" }, "s1"), false);

  recovery.started({ ...START, resume_token: "token-3" });
  recovery.disconnected("transport close", "s1");
  recovery.failed();
  assert.equal(recovery.active, false);
  assert.equal(recovery.disconnected("transport close", "s1"), false, "失敗後忘記這一場");
  recovery.started({ ok: true, state: { stream_id: "s9" } });
  assert.equal(recovery.disconnected("transport close", "s9"), false, "舊版伺服器沒有 token 時不寬限");
});

test("planResume 忽略格式不對的快照項目", () => {
  assert.deepEqual(planResume([{ viewerId: "v1", connectionId: "c1", state: "new" }], [{ viewer_id: 1 }, null]),
    { close: ["v1"], keep: [], restart: [] });
  assert.deepEqual(planResume([], null), { close: [], keep: [], restart: [] });
});

test("PeerSession.restartIce 排在 SDP 佇列中，先 restartIce 再 iceRestart offer；已關閉時回傳 null", async () => {
  const calls = [];
  class FakePeerConnection {
    constructor() { this.localDescription = null; this.remoteDescription = null; }
    restartIce() { calls.push("restartIce"); }
    async createOffer(options) { calls.push(["createOffer", options]); return { type: "offer", sdp: "test-only-restart" }; }
    async setLocalDescription(description) { calls.push("setLocal"); this.localDescription = description; }
    async setRemoteDescription(description) { calls.push("setRemote"); this.remoteDescription = description; }
    close() {}
  }
  const session = new PeerSession({}, { PeerConnection: FakePeerConnection });
  const applying = session.applyAnswer({ type: "answer", sdp: "x" });
  const restart = session.restartIce();
  await applying;
  assert.deepEqual(await restart, { type: "offer", sdp: "test-only-restart" });
  assert.deepEqual(calls, ["setRemote", "restartIce", ["createOffer", { iceRestart: true }], "setLocal"]);
  const closed = new PeerSession({}, { PeerConnection: FakePeerConnection });
  closed.close();
  assert.equal(await closed.restartIce(), null);
});
