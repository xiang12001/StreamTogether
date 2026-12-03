// 連線路徑（#124）：candidate pair 的分類、觀看頁「連線路徑」、觀眾回報的 path、主播「連線數據」的清單與 TURN 提示。全部用假物件。
import test from "node:test";
import assert from "node:assert/strict";

import { PATH_LABELS, isRelayPath, pathCode, pathText, privateAddress, readPath } from "../static/js/webrtc-common.js";
import { PathView, StatsReporter, REPORT_EVERY } from "../static/js/stats-report.js";
import { ConnectionDashboard, formatRow } from "../static/js/connection-dashboard.js";

const candidate = (candidateType, extra = {}) => ({ candidateType, protocol: "udp", ...extra });

function report({ local = candidate("host"), remote = candidate("host"), rtt = 0.012, selected = true } = {}) {
  return new Map([
    ["V", { id: "V", type: "inbound-rtp", kind: "video", timestamp: 1000, bytesReceived: 1000, framesPerSecond: 30, frameWidth: 1280, frameHeight: 720, packetsLost: 0, packetsReceived: 100 }],
    ["T", { id: "T", type: "transport", selectedCandidatePairId: selected ? "P" : null }],
    ["P", { id: "P", type: "candidate-pair", localCandidateId: "L", remoteCandidateId: "R", currentRoundTripTime: rtt }],
    ["L", { id: "L", type: "local-candidate", ...local }],
    ["R", { id: "R", type: "remote-candidate", ...remote }],
  ]);
}

test("位址分類：區網、本機、mDNS、IPv6 link-local／ULA 算本機；其他是公開；看不出來時是 null", () => {
  for (const address of ["10.0.0.8", "127.0.0.1", "169.254.3.1", "172.16.0.1", "172.31.255.1", "192.168.1.9", "abcd-1234.local", "fe80::1", "fd12::1", "::1"]) {
    assert.equal(privateAddress(address), true, address);
  }
  for (const address of ["8.8.8.8", "172.32.0.1", "140.112.1.1", "2001:db8::1"]) assert.equal(privateAddress(address), false, address);
  for (const address of [undefined, "", "not-an-address", 3]) assert.equal(privateAddress(address), null, String(address));
});

test("路徑分類：直連的本機／公開位址、TURN 的 UDP／TCP／TLS", () => {
  const cases = [
    [candidate("host"), candidate("host"), "local"],
    [candidate("host"), candidate("srflx"), "public"],
    [candidate("srflx"), candidate("host"), "public"],
    [candidate("host"), candidate("prflx", { address: "192.168.1.9" }), "local"],
    [candidate("host"), candidate("prflx", { address: "abcd.local" }), "local"],
    [candidate("host"), candidate("prflx", { address: "203.0.113.5" }), "public"],
    [candidate("host"), candidate("prflx"), "direct"],
    [candidate("relay", { relayProtocol: "udp" }), candidate("host"), "relay-udp"],
    [candidate("relay", { relayProtocol: "tcp" }), candidate("srflx"), "relay-tcp"],
    [candidate("relay", { relayProtocol: "TLS" }), candidate("relay"), "relay-tls"],
    [candidate("relay"), candidate("host"), "relay"],
    [candidate("host"), candidate("relay"), "relay"],
    [null, candidate("host"), "unknown"],
    [candidate("host"), {}, "unknown"],
  ];
  for (const [local, remote, expected] of cases) {
    assert.equal(pathCode(local, remote), expected, JSON.stringify([local, remote]));
  }
  assert.equal(isRelayPath("relay-tcp"), true);
  assert.equal(isRelayPath("relay"), true);
  assert.equal(isRelayPath("public"), false);
  assert.equal(isRelayPath(undefined), false);
});

test("readPath 讀目前選到的 candidate pair 與來回時間；文字加上「來回 N ms」", () => {
  assert.deepEqual(readPath(report({ remote: candidate("srflx"), rtt: 0.0123 })), { code: "public", rttMs: 12.3 });
  assert.deepEqual(readPath(report({ selected: false })), { code: "unknown", rttMs: null });
  assert.deepEqual(readPath(null), { code: "unknown", rttMs: null });
  assert.equal(pathText("public", 12.3), "直連（公開位址）・來回 12 ms");
  assert.equal(pathText("relay-tcp", 48.6), "TURN 中繼（TCP）・來回 49 ms");
  assert.equal(pathText("local"), "直連（本機位址）");
  assert.equal(pathText("unknown", 10), "—");
  assert.equal(pathText("<b>x</b>"), "—");
  assert.deepEqual(Object.keys(PATH_LABELS).sort(), ["direct", "local", "public", "relay", "relay-tcp", "relay-tls", "relay-udp"]);
});

test("觀看頁「連線路徑」跟著每秒的統計更新；連線結束（null）時是「—」", () => {
  const target = new EventTarget();
  const element = { textContent: "—" };
  new PathView(element, { target });
  const fire = (detail) => target.dispatchEvent(Object.assign(new Event("streamtogether:playback-stats"), { detail }));
  fire(report({ local: candidate("relay", { relayProtocol: "udp" }), rtt: 0.031 }));
  assert.equal(element.textContent, "TURN 中繼（UDP）・來回 31 ms");
  fire(null);
  assert.equal(element.textContent, "—");
});

test("觀眾回報多帶 path（較細的路徑）；route 照原本", () => {
  const target = new EventTarget();
  const sent = [];
  const socket = { connected: true, emit: (event, payload) => sent.push([event, payload]) };
  const reporter = new StatsReporter({ target });
  reporter.attach({ socket, peer: () => ({ streamId: "s1", connectionId: "c1" }) });
  for (let index = 0; index < REPORT_EVERY; index += 1) {
    target.dispatchEvent(Object.assign(new Event("streamtogether:playback-stats"), {
      detail: report({ local: candidate("relay", { relayProtocol: "tls" }) }),
    }));
  }
  assert.equal(sent.length, 1);
  assert.equal(sent[0][1].route, "relay");
  assert.equal(sent[0][1].path, "relay-tls");
});

test("主播的連線品質表：有 path 時顯示細分的路徑，沒有時照原本", () => {
  assert.equal(formatRow({ route: "relay", path: "relay-tcp" }).route, "TURN 中繼（TCP）");
  assert.equal(formatRow({ route: "direct", path: "public" }).route, "直連（公開位址）");
  assert.equal(formatRow({ route: "direct", path: "unknown" }).route, "直連");
  assert.equal(formatRow({ route: "relay" }).route, "TURN 中繼");
  assert.equal(formatRow({ route: "direct", path: "<b>x</b>" }).route, "直連", "不認得的值不顯示");
});

function element(tag = "div") {
  return {
    tagName: tag, textContent: "", hidden: false, className: "", attributes: {}, children: [], dataset: {},
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
    setAttribute(name, value) { this.attributes[name] = String(value); },
  };
}

test("主播「連線數據」：每位觀眾的路徑與來回時間；有人經 TURN 時顯示黃色提示，沒有就收起", () => {
  const doc = { createElement: (tag) => element(tag), createElementNS: (ns, tag) => element(tag) };
  const handlers = new Map();
  const socket = { id: "host-sid", on: (event, callback) => handlers.set(event, callback) };
  const elements = {
    summary: element(), rows: element("tbody"), empty: element(), chart: element("svg"), chartNote: element(),
    paths: element("ul"), relayChip: element("span"), relayNote: element("p"),
  };
  const dashboard = new ConnectionDashboard(elements, { doc, now: () => 1000, setInterval: () => 1, clearInterval: () => {} });
  dashboard.attach({ socket });
  const fire = (event, data) => handlers.get(event)?.(data);
  const row = (viewer, extra) => ({ viewer_id: viewer, stream_id: "s1", connection_id: `c-${viewer}`, route: "direct", rtt_ms: 12, ...extra });
  assert.match(elements.paths.children[0].textContent, /開播後顯示每位觀眾的連線路徑/);
  assert.equal(elements.relayChip.hidden, true);
  fire("stream:state", { live: true, broadcaster_id: "host-sid", stream_id: "s1" });
  assert.match(elements.paths.children[0].textContent, /還沒有觀眾回報/);
  fire("stats:viewer", row("v1", { path: "public" }));
  assert.deepEqual(elements.paths.children.map((item) => item.textContent), ["觀眾 1：直連（公開位址）・來回 12 ms"]);
  assert.equal(elements.relayChip.hidden, true);
  assert.equal(elements.relayNote.hidden, true);
  fire("stats:viewer", row("v2", { route: "relay", path: "relay-tcp", rtt_ms: 48 }));
  assert.deepEqual(elements.paths.children.map((item) => item.textContent),
    ["觀眾 1：直連（公開位址）・來回 12 ms", "觀眾 2：TURN 中繼（TCP）・來回 48 ms"]);
  assert.equal(elements.relayChip.hidden, false, "「連線數據」分頁標籤的黃色提示");
  assert.equal(elements.relayNote.hidden, false);
  assert.match(elements.relayNote.textContent, /^1 位觀眾經 TURN 中繼：.*延遲會比直連高/);
  // 舊版觀眾頁（沒有 path）只回報 route=relay 時也算。
  fire("stats:viewer", row("v1", { route: "relay" }));
  assert.match(elements.relayNote.textContent, /^2 位觀眾經 TURN 中繼/);
  assert.equal(elements.paths.children[0].textContent, "觀眾 1：TURN 中繼・來回 12 ms");
  fire("viewer:left", { viewer_id: "v2", connection_id: "c-v2" });
  fire("viewer:left", { viewer_id: "v1", connection_id: "c-v1" });
  assert.equal(elements.relayChip.hidden, true, "沒有人經 TURN 時收起");
  assert.equal(elements.relayNote.hidden, true);
  fire("stream:state", { live: false });
  assert.match(elements.paths.children[0].textContent, /開播後顯示/);
});
