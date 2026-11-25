/** TURN 與連線類型（#32）前端測試：假的 getStats、fetch 與計時器，不連網路。 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { STATS_EVENT, connectionLabel, connectionType, initConnectionType, isPrivateAddress } from "../static/js/connection-type.js";
import { hasTurn, loadIce, selectedCandidatePair } from "../static/js/webrtc-common.js";

function report(local, remote, pair = {}) {
  return new Map([
    ["T", { id: "T", type: "transport", selectedCandidatePairId: "CP" }],
    ["OLD", { id: "OLD", type: "candidate-pair", localCandidateId: "X", remoteCandidateId: "R", state: "failed" }],
    ["CP", { id: "CP", type: "candidate-pair", localCandidateId: "L", remoteCandidateId: "R", nominated: true, state: "succeeded", ...pair }],
    ["X", { id: "X", type: "local-candidate", candidateType: "relay", protocol: "udp" }],
    ["L", { id: "L", type: "local-candidate", protocol: "udp", ...local }],
    ["R", { id: "R", type: "remote-candidate", protocol: "udp", ...remote }],
  ]);
}

const host = (address = "192.168.1.5") => ({ candidateType: "host", address });

test("連線類型依實際選用的 candidate：直連、穿透 NAT、經 TURN 中繼", () => {
  const cases = [
    [host(), host("10.0.0.8"), "直連（host↔host，UDP）"],
    [host(), { candidateType: "srflx", address: "203.0.113.9" }, "穿透 NAT（host↔srflx，UDP）"],
    [{ candidateType: "srflx", address: "198.51.100.4" }, host(""), "穿透 NAT（srflx↔host，UDP）"],
    [host(), { candidateType: "prflx", address: "203.0.113.9" }, "穿透 NAT（host↔prflx，UDP）"],
    // 同一個區域網路、位址被瀏覽器隱藏時也會是 prflx：不是穿透 NAT。
    [host(), { candidateType: "prflx", address: "192.168.1.9" }, "直連（host↔prflx，UDP）"],
    [host(), { candidateType: "prflx" }, "直連（host↔prflx，UDP）"],
    [host("abcd.local"), { candidateType: "prflx", address: "fe80::1" }, "直連（host↔prflx，UDP）"],
    [{ candidateType: "relay", relayProtocol: "tls" }, host(), "經 TURN 中繼（relay↔host，TLS）"],
    [{ candidateType: "relay", relayProtocol: "tcp" }, { candidateType: "relay" }, "經 TURN 中繼（relay↔relay，TCP）"],
    [host(), { candidateType: "relay" }, "經 TURN 中繼（host↔relay，UDP）"],
    [{ candidateType: "host", protocol: "tcp" }, host(), "直連（host↔host，TCP）"],
  ];
  for (const [local, remote, expected] of cases) assert.equal(connectionLabel(connectionType(report(local, remote))), expected);
});

test("還沒選定連線、報告不完整時顯示「—」；Firefox 以 selected 標示", () => {
  assert.equal(connectionType(null), null);
  assert.equal(connectionType(new Map()), null);
  assert.equal(connectionLabel(null), "—");
  const missing = report(host(), host());
  missing.delete("L");
  missing.delete("R");
  assert.equal(connectionType(missing), null);
  const firefox = report(host(), { candidateType: "srflx" }, { nominated: false, state: "in-progress", selected: true });
  firefox.delete("T");
  assert.equal(selectedCandidatePair(firefox).id, "CP");
  assert.equal(connectionType(firefox).kind, "nat");
});

test("私有位址：區域網路、回送、鏈路本機與隱藏的 .local", () => {
  for (const address of ["10.1.2.3", "127.0.0.1", "169.254.1.1", "172.16.0.1", "172.31.255.1", "192.168.0.1", "::1", "fe80::1", "fd00::1", "fc00::1", "a-b.local"]) {
    assert.equal(isPrivateAddress(address), true, address);
  }
  for (const address of ["172.15.0.1", "172.32.0.1", "8.8.8.8", "203.0.113.1", "2001:db8::1", "", null, undefined]) assert.equal(isPrivateAddress(address), false, String(address));
});

test("觀看頁：收到報告就更新連線類型，連線結束時清掉；沒有欄位的頁面不動作", () => {
  const listeners = new Map();
  let writes = 0;
  let text = "—";
  const element = { get textContent() { return text; }, set textContent(value) { text = value; writes += 1; } };
  assert.equal(initConnectionType({ getElementById: (id) => (id === "stat-route" ? element : null) }, { addEventListener: (name, handler) => listeners.set(name, handler) }), true);
  const send = (detail) => listeners.get(STATS_EVENT)({ detail });
  send(report(host(), { candidateType: "relay" }));
  send(report(host(), { candidateType: "relay" }));
  assert.equal(text, "經 TURN 中繼（host↔relay，UDP）");
  assert.equal(writes, 1, "內容沒變不重寫");
  send(null);
  assert.equal(text, "—");
  assert.equal(initConnectionType({ getElementById: () => null }), false);
  assert.equal(initConnectionType(undefined), false);
});

// ===== /api/ice =====
async function withIce(responses, body, { search = "" } = {}) {
  const saved = new Map();
  const install = (name, value) => {
    saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  };
  const requests = [];
  const timers = [];
  try {
    install("fetch", async (url, options) => {
      requests.push([url, options.cache]);
      const result = responses[Math.min(requests.length, responses.length) - 1];
      if (result instanceof Error) throw result;
      return { ok: true, json: async () => structuredClone(result) };
    });
    install("setTimeout", (callback, delay) => { timers.push({ callback, delay }); return timers.length; });
    install("location", { search });
    await body({ requests, timers });
  } finally {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  }
}

const STUN = { urls: ["stun:stun.example.test:19302"] };
const turn = (username) => ({ urls: ["turn:turn.example.test:3478?transport=udp", "turns:turn.example.test:5349?transport=tcp"], username, credential: "test-only" });

test("只有 STUN 時與原本相同：不排更新、不改政策", async () => {
  await withIce([{ iceServers: [STUN], iceTransportPolicy: "all" }], async ({ requests, timers }) => {
    assert.deepEqual(await loadIce(), { iceServers: [STUN], iceTransportPolicy: "all" });
    assert.deepEqual(requests, [["/api/ice", "no-store"]]);
    assert.equal(timers.length, 0);
  });
  assert.equal(hasTurn({ iceServers: [STUN] }), false);
  assert.equal(hasTurn({ iceServers: [STUN, turn("a")] }), true);
  assert.equal(hasTurn({ iceServers: [{ urls: "turn:x.example.test" }] }), true);
  assert.equal(hasTurn(null), false);
});

test("TURN 帳密過一半就換新的：更新同一個物件，之後的連線用新帳密；失敗時保留舊的並稍後再試", async () => {
  const answer = (username) => ({ iceServers: [STUN, turn(username)], iceTransportPolicy: "all", credentialTtl: 14400 });
  await withIce([answer("first"), answer("second"), new Error("test-only offline"), answer("third")], async ({ timers }) => {
    const configuration = await loadIce();
    assert.equal(configuration.iceServers[1].username, "first");
    assert.deepEqual(timers.map((timer) => timer.delay), [7_200_000]);
    await timers[0].callback();
    assert.equal(configuration.iceServers[1].username, "second");
    assert.equal(timers[1].delay, 7_200_000);
    await timers[1].callback();
    assert.equal(configuration.iceServers[1].username, "second", "讀不到就用舊的");
    assert.equal(timers[2].delay, 60_000);
    await timers[2].callback();
    assert.equal(configuration.iceServers[1].username, "third");
  });
});

test("測試用 ?relay=1 只在有 TURN 時讓這一頁走中繼；更新帳密後政策不變", async () => {
  const answer = { iceServers: [STUN, turn("a")], iceTransportPolicy: "all", credentialTtl: 600 };
  await withIce([answer], async ({ timers }) => {
    const configuration = await loadIce();
    assert.equal(configuration.iceTransportPolicy, "relay");
    await timers[0].callback();
    assert.equal(configuration.iceTransportPolicy, "relay");
  }, { search: "?channel=x&relay=1" });
  await withIce([{ iceServers: [STUN], iceTransportPolicy: "all" }], async () => {
    assert.equal((await loadIce()).iceTransportPolicy, "all", "沒有 TURN 時忽略，避免完全連不上");
  }, { search: "?relay=1" });
  for (const search of ["", "?relay=0", "?relay=yes"]) {
    await withIce([answer], async () => { assert.equal((await loadIce()).iceTransportPolicy, "all", search); }, { search });
  }
});

test("觀看頁載入連線類型模組；事件名稱與 watch.js 相同", async () => {
  const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");
  const markup = await read("templates/watch.html");
  assert.ok(markup.includes("js/connection-type.js"));
  assert.ok(markup.includes('id="stat-route"'));
  assert.ok((await read("static/js/watch.js")).includes(`"${STATS_EVENT}"`));
});
