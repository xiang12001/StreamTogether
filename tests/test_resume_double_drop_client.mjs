// 「主播自己停播」的修正：恢復請求還沒回來又斷線時，主播頁繼續等（同一個寬限期限），不立即釋放裝置。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { BroadcastRecovery } from "../static/js/broadcast-resume.js";

function recoverySetup() {
  let now = 0;
  const timers = new Map();
  let next = 0;
  const recovery = new BroadcastRecovery({
    now: () => now,
    setTimer: (callback, delay) => { next += 1; timers.set(next, { callback, at: now + delay }); return next; },
    clearTimer: (id) => timers.delete(id),
  });
  recovery.started({ state: { stream_id: "s1" }, resume_token: "token-1", resume_grace_seconds: 20 });
  const advance = (ms) => {
    now += ms;
    for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id); timer.callback(); }
  };
  return { recovery, advance };
}

test("恢復請求還沒回來又斷線：繼續等、沿用原本的期限，連上後可以再送一次", () => {
  const { recovery, advance } = recoverySetup();
  const timeouts = [];
  assert.equal(recovery.disconnected("transport close", "s1", { onTimeout: () => timeouts.push("first") }), true);
  const deadline = recovery.recovering.deadline;
  advance(1500);
  assert.ok(recovery.resumePayload(["c1"]), "第一次連上送出恢復");
  assert.equal(recovery.resuming, true);
  advance(30);
  assert.equal(recovery.disconnected("transport close", "s1", { onTimeout: () => timeouts.push("second") }), true,
    "以前這裡回 false，頁面立即釋放");
  assert.equal(recovery.active, true);
  assert.equal(recovery.resuming, false, "等下一次連上再送");
  assert.equal(recovery.recovering.deadline, deadline, "寬限期限不延長");
  assert.deepEqual(recovery.resumePayload(["c1"]).resume_token, "token-1");
  advance(20_000);
  assert.deepEqual(timeouts, ["first"], "期限到時只結束一次，用原本的回呼");
  assert.equal(recovery.active, false);
});

test("恢復請求因斷線或沒回應失敗：期限內繼續等，期限過了才放棄；其他斷線原因照舊立即結束", () => {
  const { recovery, advance } = recoverySetup();
  assert.equal(recovery.keepWaiting(), false, "沒有在寬限中");
  recovery.disconnected("ping timeout", "s1", {});
  recovery.resumePayload([]);
  assert.equal(recovery.keepWaiting(), true);
  assert.equal(recovery.resuming, false);
  assert.equal(recovery.disconnected("io server disconnect", "s1", {}), false, "伺服器主動斷線不是網路問題");
  advance(25_000);
  assert.equal(recovery.keepWaiting(), false, "期限過了");
});

test("主播頁：恢復失敗時先判斷是不是又斷線或沒回應，是就不釋放", () => {
  const source = readFileSync(new URL("../static/js/broadcast.js", import.meta.url), "utf8");
  const handler = source.slice(source.indexOf("async function resumeBroadcast"), source.indexOf('socket.on("connect"'));
  assert.match(handler, /failure\?\.code === "ACK_TIMEOUT" \|\| !socket\.connected\) && recovery\.keepWaiting\(\)/);
  assert.ok(handler.indexOf("recovery.keepWaiting()") < handler.indexOf("recovery.failed()"), "先判斷能不能繼續等，才放棄");
});
