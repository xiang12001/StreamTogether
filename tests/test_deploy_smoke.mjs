import assert from "node:assert/strict";
import test from "node:test";

import { isIceConfiguration, parseArgs, runChecks } from "../deploy/smoke.mjs";

const local = ["--url", "http://127.0.0.1:5004", "--allow-loopback-http"];
const fixtureSecret = "fixture-secret-not-for-output";
const stunOnly = { iceServers: [{ urls: "stun:example.test:3478" }], iceTransportPolicy: "all" };
const withTurn = {
  iceServers: [
    ...stunOnly.iceServers,
    {
      urls: ["turn:example.test:3478?transport=udp", "turn:example.test:3478?transport=tcp",
        "turns:example.test:5349?transport=tcp"],
      username: "fixture-username", credential: fixtureSecret,
    },
  ],
  iceTransportPolicy: "relay",
  credentialTtl: 900,
};

function response(body, type, status = 200, headers = {}) {
  return new Response(body, { status, headers: { "content-type": type, ...headers } });
}

function fakeFetcher(calls, overrides = {}) {
  return async (url, options) => {
    calls.push([url.href, options]);
    if (Object.hasOwn(overrides, url.href)) return overrides[url.href]();
    if (Object.hasOwn(overrides, url.pathname)) return overrides[url.pathname]();
    if (url.protocol === "http:" && url.hostname === "example.test") {
      return response(null, "text/plain", 308, { location: "https://example.test/" });
    }
    if (url.pathname.endsWith(".css")) return response(".a{color:red}", "text/css; charset=utf-8");
    if (url.pathname.endsWith(".js")) return response("/* fixture */", "text/javascript");
    const objects = {
      "/health": { service: "streamtogether", status: "ok" },
      "/api/live": { live: false },
      "/api/ice": withTurn,
    };
    if (objects[url.pathname]) return response(JSON.stringify(objects[url.pathname]), "application/json");
    return response("<title>StreamTogether</title><form action='" + url.pathname + "'></form>", "text/html");
  };
}

function fakeWebSocket(state, mode = "pass") {
  return class extends EventTarget {
    readyState = 0;
    constructor(url, options) {
      super();
      state.url = url.href;
      state.origin = options.headers.Origin;
      state.sends = [];
      queueMicrotask(() => {
        this.readyState = 1;
        if (mode !== "timeout") this.reply('0{"sid":"private-engine-id","pingInterval":25000,"pingTimeout":20000}');
      });
    }
    reply(data) {
      this.dispatchEvent(new MessageEvent("message", { data }));
    }
    send(packet) {
      state.sends.push(packet);
      // 單房間送 "40/webrtc,"；多房間的 --channel 另外帶 {"channel": slug}。
      if (!packet.startsWith("40/webrtc,")) return;
      if (mode === "reject") {
        this.reply('44/webrtc,{"message":"' + fixtureSecret + '"}');
      } else {
        this.reply("2");
        this.reply('40/webrtc,{"sid":"private-socketio-id"}');
      }
    }
    close() {
      this.readyState = 3;
      state.closed = true;
    }
  };
}

test("requires a target origin; HTTP is restricted to explicit loopback", () => {
  assert.equal(parseArgs(local).base.origin, "http://127.0.0.1:5004");
  assert.equal(parseArgs(["--url", "https://example.test/", "--timeout-ms", "100"]).timeoutMs, 100);
  for (const args of [
    [], ["--url", "http://127.0.0.1:5004"], ["--url", "http://example.test", "--allow-loopback-http"],
    ["--url", "https://user:password@example.test"], ["--url", "https://example.test/?secret=1"],
    ["--url", "https://example.test/#"], ["--url", "https://example.test/health"],
    [...local, "--url", "https://example.test"], [...local, "--timeout-ms", "0"],
    [...local, "--timeout-ms", "30001"], [...local, "--timeout-ms"], [...local, "--unexpected"],
  ]) assert.throws(() => parseArgs(args));
});

test("ICE validates response shape and optional three TURN transports", () => {
  assert.equal(isIceConfiguration(stunOnly, false), true);
  assert.equal(isIceConfiguration(stunOnly, true), false);
  assert.equal(isIceConfiguration(withTurn, true), true);
  assert.equal(isIceConfiguration({ ...stunOnly, iceTransportPolicy: "relay" }, false), false);
  assert.equal(isIceConfiguration({ ...withTurn, credentialTtl: "900" }, false), false);
  assert.equal(isIceConfiguration({ ...withTurn, iceServers: [{ urls: "turn:example.test" }] }, false), false);
  assert.equal(isIceConfiguration({ ...stunOnly, iceServers: [{ urls: [] }] }, false), false);
});

test("HTTPS checks use GET, no credential reuse, and an actual WebSocket transport decision", async () => {
  const calls = [];
  const state = {};
  const logs = [];
  const status = await runChecks(parseArgs(["--url", "https://example.test", "--require-turn"]), {
    fetchImpl: fakeFetcher(calls), WebSocketImpl: fakeWebSocket(state), log: (line) => logs.push(line),
  });
  assert.equal(status, 0);
  assert.equal(calls[0][0], "http://example.test/");
  assert.equal(calls.length, 11);
  assert.ok(calls.every(([, options]) => options.method === "GET" && options.credentials === "omit" &&
    options.redirect === "manual" && options.signal instanceof AbortSignal));
  assert.equal(state.url, "wss://example.test/socket.io/?EIO=4&transport=websocket");
  assert.equal(state.origin, "https://example.test");
  assert.deepEqual(state.sends, ["40/webrtc,", "3"]);
  assert.equal(state.closed, true);
  assert.ok(logs.includes("PASS WebSocket and Socket.IO /webrtc"));
  assert.ok(logs.every((line) => !line.includes(fixtureSecret) && !line.includes("private-")));
});

test("invalid redirects, missing static assets, malformed APIs and Socket.IO refusal fail without exposing payloads", async () => {
  const calls = [];
  const logs = [];
  const status = await runChecks(parseArgs(["--url", "https://example.test", "--require-turn"]), {
    fetchImpl: fakeFetcher(calls, {
      "http://example.test/": () => response(null, "text/plain", 308, { location: "https://other.example.test/" }),
      "/login": () => response("<title>StreamTogether</title>", "text/html"),
      "/static/js/watch.js": () => response(fixtureSecret, "text/plain", 404),
      "/api/live": () => response(JSON.stringify({ live: "yes" }), "application/json"),
      "/api/ice": () => response(fixtureSecret, "application/json"),
    }),
    WebSocketImpl: fakeWebSocket({}, "reject"), log: (line) => logs.push(line),
  });
  assert.equal(status, 1);
  assert.equal(logs.filter((line) => /^FAIL [^0-9]/.test(line)).length, 6);
  assert.ok(calls.every(([url]) => new URL(url).hostname === "example.test"));
  assert.ok(logs.every((line) => !line.includes(fixtureSecret) && !line.includes("other.example.test")));
});

test("loopback HTTP reports skipped TLS and closes a timed-out WebSocket", async () => {
  const state = {};
  const logs = [];
  const status = await runChecks(parseArgs([...local, "--timeout-ms", "100"]), {
    fetchImpl: fakeFetcher([]), WebSocketImpl: fakeWebSocket(state, "timeout"), log: (line) => logs.push(line),
  });
  assert.equal(status, 1);
  assert.equal(state.closed, true);
  assert.ok(logs.some((line) => line.startsWith("SKIP HTTPS")));
  assert.ok(logs.some((line) => line.includes("WebSocket handshake timed out")));
});

test("--channel accepts only a lowercase channel slug", () => {
  assert.equal(parseArgs(local).channel, null);
  assert.equal(parseArgs([...local, "--channel", "demo-host"]).channel, "demo-host");
  assert.equal(parseArgs([...local, "--channel", "ch-0123456789abcdef"]).channel, "ch-0123456789abcdef");
  for (const bad of ["Demo-Host", "-demo", "demo-", "de", "demo--host", "demo host", "demo/../x", "a".repeat(49), ""]) {
    assert.throws(() => parseArgs([...local, "--channel", bad]), /--channel must be/, bad);
  }
  assert.throws(() => parseArgs([...local, "--channel"]), /--channel must be/);
  assert.throws(() => parseArgs([...local, "--channel", "demo-host", "--channel", "other-host"]), /Duplicate option/);
});

test("--channel checks the fixed channel page, its live status, the public list and a bound Socket.IO connection", async () => {
  const calls = [];
  const state = {};
  const logs = [];
  const status = await runChecks(parseArgs([...local, "--channel", "demo-host"]), {
    fetchImpl: fakeFetcher(calls, {
      "/api/channels": () => response(JSON.stringify({ items: [{ slug: "other" }, { slug: "demo-host" }] }), "application/json"),
    }),
    WebSocketImpl: fakeWebSocket(state), log: (line) => logs.push(line),
  });
  assert.equal(status, 0, logs.join(" | "));
  for (const label of ["GET /watch", "GET /api/live", "GET /channels/demo-host", "GET /api/live?channel=demo-host",
    "GET /api/channels?view=all", "WebSocket and Socket.IO /webrtc", "WebSocket and Socket.IO /webrtc (channel)"]) {
    assert.ok(logs.includes("PASS " + label), label);
  }
  // 最後一次握手是綁定頻道的那一次。
  assert.deepEqual(state.sends, ['40/webrtc,{"channel":"demo-host"}', "3"]);
  assert.ok(calls.some(([url]) => url === "http://127.0.0.1:5004/api/live?channel=demo-host"));
  assert.ok(calls.some(([url]) => url === "http://127.0.0.1:5004/api/channels?view=all"));
});

test("--channel fails when the channel is not public or Socket.IO refuses it, without exposing payloads", async () => {
  const logs = [];
  const status = await runChecks(parseArgs([...local, "--channel", "demo-host"]), {
    fetchImpl: fakeFetcher([], {
      "/channels/demo-host": () => response(fixtureSecret, "text/html", 404),
      "/api/channels": () => response(JSON.stringify({ items: [{ slug: fixtureSecret }] }), "application/json"),
    }),
    WebSocketImpl: fakeWebSocket({}, "reject"), log: (line) => logs.push(line),
  });
  assert.equal(status, 1);
  assert.ok(logs.includes("FAIL GET /channels/demo-host - Expected HTTP 200, got 404"));
  assert.ok(logs.includes("FAIL GET /api/channels?view=all - The channel is not in the public channel list"));
  assert.ok(logs.some((line) => line.startsWith("FAIL WebSocket and Socket.IO /webrtc (channel)")));
  assert.ok(logs.every((line) => !line.includes(fixtureSecret)));
});
