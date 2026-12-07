import { writeSync } from "node:fs";
import { pathToFileURL } from "node:url";

const USAGE = "node deploy/smoke.mjs --url https://YOUR_CONFIRMED_DOMAIN [--timeout-ms 5000] [--require-turn] [--channel CHANNEL_SLUG]";
// 多房間（docs/MULTIROOM-MYSQL.md）的頻道網址規則，與 channel_identity.canonicalize_slug 相同（不含保留字檢查）。
const CHANNEL_SLUG = /^(?=.{3,48}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_BODY_BYTES = 256 * 1024;
const REDIRECT_CODES = [301, 302, 307, 308];

class CheckFailure extends Error {}

function requireCheck(condition, message) {
  if (!condition) throw new CheckFailure(message);
}

export function parseArgs(args) {
  let rawUrl;
  let timeoutMs = 5_000;
  let loopbackHttp = false;
  let requireTurn = false;
  let channel = null;
  const seen = new Set();
  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i];
    requireCheck(["--url", "--timeout-ms", "--allow-loopback-http", "--require-turn", "--channel"].includes(flag),
      "Unknown option");
    requireCheck(!seen.has(flag), "Duplicate option");
    seen.add(flag);
    if (flag === "--url") rawUrl = args[++i];
    if (flag === "--timeout-ms") {
      const rawTimeout = args[++i] ?? "";
      requireCheck(/^[0-9]+$/.test(rawTimeout), "--timeout-ms must be an integer from 100 to 30000");
      timeoutMs = Number(rawTimeout);
      requireCheck(timeoutMs >= 100 && timeoutMs <= 30_000, "--timeout-ms must be an integer from 100 to 30000");
    }
    if (flag === "--allow-loopback-http") loopbackHttp = true;
    if (flag === "--require-turn") requireTurn = true;
    if (flag === "--channel") {
      channel = args[++i] ?? "";
      requireCheck(CHANNEL_SLUG.test(channel), "--channel must be a lowercase channel slug (3-48 letters, digits and single hyphens)");
    }
  }
  requireCheck(/^https?:\/\/[^/?#@\s\\]+\/?$/.test(rawUrl ?? ""),
    "--url must be an explicit HTTP(S) origin without credentials, a path, a query, or a fragment");
  let base;
  try {
    base = new URL(rawUrl);
  } catch {
    throw new CheckFailure("Invalid target URL");
  }
  requireCheck(!base.username && !base.password, "Target credentials are not supported");
  if (base.protocol === "http:") {
    requireCheck(loopbackHttp && ["127.0.0.1", "[::1]"].includes(base.hostname),
      "HTTP requires a numeric loopback target and --allow-loopback-http");
  }
  return { base, timeoutMs, requireTurn, channel };
}

async function readBoundedBody(response) {
  const reader = response.body?.getReader();
  requireCheck(reader, "Response body is missing");
  const utf8 = new TextDecoder();
  let bytes = 0;
  let body = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return body + utf8.decode();
      bytes += value.byteLength;
      requireCheck(bytes <= MAX_BODY_BYTES, "Response exceeded the smoke test body limit");
      body += utf8.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function isIceConfiguration(value, requireTurn) {
  if (!Array.isArray(value?.iceServers) || !["all", "relay"].includes(value?.iceTransportPolicy)) return false;
  const turnUrls = [];
  for (const server of value.iceServers) {
    const urls = Array.isArray(server?.urls) ? server.urls : [server?.urls];
    if (!urls.length || urls.some((url) => typeof url !== "string" || !/^(?:stuns?|turns?):[^\s]+$/i.test(url))) {
      return false;
    }
    const relays = urls.filter((url) => /^turns?:/i.test(url));
    if (relays.length && (typeof server.username !== "string" || !server.username ||
        typeof server.credential !== "string" || !server.credential)) return false;
    turnUrls.push(...relays);
  }
  if (turnUrls.length && (!Number.isInteger(value.credentialTtl) || value.credentialTtl <= 0)) return false;
  if (value.iceTransportPolicy === "relay" && turnUrls.length === 0) return false;
  if (!requireTurn) return true;
  return turnUrls.some((url) => /^turn:.*\?transport=udp$/i.test(url))
    && turnUrls.some((url) => /^turn:.*\?transport=tcp$/i.test(url))
    && turnUrls.some((url) => /^turns:.*\?transport=tcp$/i.test(url));
}

function socketIoHandshake(base, timeoutMs, WebSocketImpl, channel = null) {
  const url = new URL("/socket.io/?EIO=4&transport=websocket", base);
  url.protocol = base.protocol === "https:" ? "wss:" : "ws:";
  return new Promise((resolve, reject) => {
    const ws = new WebSocketImpl(url, { headers: { Origin: base.origin } });
    let engineOpened = false;
    function finish(error) {
      clearTimeout(timer);
      if (ws.readyState < 2) ws.close();
      if (error) reject(error);
      else resolve();
    }
    const timer = setTimeout(() => finish(new CheckFailure("WebSocket handshake timed out")), timeoutMs);
    ws.addEventListener("error", () => finish(new CheckFailure("WebSocket upgrade or connection failed")), { once: true });
    ws.addEventListener("close", () => finish(new CheckFailure("WebSocket closed before the Socket.IO acknowledgment")), { once: true });
    ws.addEventListener("message", ({ data }) => {
      if (typeof data !== "string") return;
      try {
        if (!engineOpened) {
          requireCheck(data.startsWith("0"), "Expected an Engine.IO open packet");
          const packet = JSON.parse(data.slice(1));
          requireCheck(typeof packet?.sid === "string" && packet.sid.length > 0 &&
            Number.isFinite(packet.pingInterval) && Number.isFinite(packet.pingTimeout), "Invalid Engine.IO open packet");
          engineOpened = true;
          // 多房間：以 auth.channel 綁定頻道；不帶時由伺服器的 DEFAULT_CHANNEL_SLUG 決定。
          ws.send(channel ? "40/webrtc," + JSON.stringify({ channel }) : "40/webrtc,");
        } else if (data === "2") {
          ws.send("3");
        } else if (data.startsWith("40/webrtc,")) {
          const packet = JSON.parse(data.slice("40/webrtc,".length));
          requireCheck(typeof packet?.sid === "string" && packet.sid.length > 0, "Invalid Socket.IO connect acknowledgment");
          finish();
        } else if (data.startsWith("44/webrtc,")) {
          finish(new CheckFailure("Socket.IO rejected the WebRTC namespace connection"));
        }
      } catch (error) {
        finish(error instanceof CheckFailure ? error : new CheckFailure("Invalid WebSocket control packet"));
      }
    });
  });
}

function safeError(error) {
  if (error instanceof CheckFailure) return error.message;
  if (error?.name === "TimeoutError" || error?.name === "AbortError") return "Request timed out";
  const code = error?.cause?.code;
  if (typeof code === "string" && /^[A-Z][A-Z0-9_]{1,50}$/.test(code)) {
    return "Network or TLS error (" + code + ")";
  }
  return "Request or response processing failed";
}

export async function runChecks({ base, timeoutMs, requireTurn, channel = null }, {
  fetchImpl = globalThis.fetch, WebSocketImpl = globalThis.WebSocket, log = console.log,
} = {}) {
  let failed = 0;
  async function check(label, operation) {
    try {
      await operation();
      log("PASS " + label);
    } catch (error) {
      failed += 1;
      log("FAIL " + label + " - " + safeError(error));
    }
  }
  function get(url) {
    return fetchImpl(url, {
      method: "GET", redirect: "manual", credentials: "omit", signal: AbortSignal.timeout(timeoutMs),
    });
  }
  async function getBody(path, type) {
    const response = await get(new URL(path, base));
    try {
      requireCheck(response.status === 200, "Expected HTTP 200, got " + response.status);
      requireCheck(type.test(response.headers.get("content-type") ?? ""), "Unexpected response Content-Type");
    } catch (error) {
      await response.body?.cancel().catch(() => {});
      throw error;
    }
    const body = await readBoundedBody(response);
    requireCheck(body.trim(), "Response body is empty");
    return body;
  }
  async function html(path, expected) {
    const body = await getBody(path, /^text\/html(?:;|$)/i);
    requireCheck(/<title>[^<]*StreamTogether/i.test(body), "Expected the StreamTogether page title");
    if (expected) requireCheck(expected.test(body), "Expected page or form markup is missing");
  }
  async function json(path) {
    const body = await getBody(path, /^application\/json(?:;|$)/i);
    try {
      return JSON.parse(body);
    } catch {
      throw new CheckFailure("Invalid JSON");
    }
  }

  if (base.protocol === "https:") {
    await check("HTTP to same-origin HTTPS redirect", async () => {
      const response = await get(new URL("http://" + base.hostname + "/"));
      await response.body?.cancel().catch(() => {});
      requireCheck(REDIRECT_CODES.includes(response.status), "Expected HTTP to redirect to HTTPS");
      const location = response.headers.get("location");
      let target;
      try {
        target = new URL(location ?? "");
      } catch {
        throw new CheckFailure("Redirect is missing an absolute HTTPS location");
      }
      requireCheck(target.origin === base.origin && target.pathname === "/" && !target.username &&
        !target.password && !target.search && !target.hash, "Redirect does not point to the intended HTTPS origin");
    });
  } else {
    log("SKIP HTTPS certificate and HTTP redirect - explicitly allowed loopback HTTP");
  }

  await check(base.protocol === "https:" ? "HTTPS GET /" : "GET /", () => html("/"));
  await check("GET /login", () => html("/login", /<form\b[^>]*\baction=["']\/login["']/i));
  await check("GET /register", () => html("/register", /<form\b[^>]*\baction=["']\/register["']/i));
  await check("GET /watch", () => html("/watch"));
  await check("CSS /static/css/style.css", () => getBody("/static/css/style.css", /^text\/css(?:;|$)/i));
  await check("JavaScript /static/js/watch.js", () => getBody("/static/js/watch.js", /^(?:text|application)\/javascript(?:;|$)/i));
  await check("Socket.IO client /static/vendor/socket.io-4.8.4.min.js",
    () => getBody("/static/vendor/socket.io-4.8.4.min.js", /^(?:text|application)\/javascript(?:;|$)/i));
  await check("GET /health", async () => {
    const value = await json("/health");
    requireCheck(value?.service === "streamtogether" && value?.status === "ok", "Unexpected health response");
  });
  await check("GET /api/live", async () => {
    requireCheck(typeof (await json("/api/live"))?.live === "boolean", "Missing boolean live status");
  });
  await check(requireTurn ? "GET /api/ice (UDP, TCP, and TLS TURN URLs)" : "GET /api/ice", async () => {
    requireCheck(isIceConfiguration(await json("/api/ice"), requireTurn), "Unexpected ICE settings shape or missing required TURN transport");
  });
  await check("WebSocket and Socket.IO /webrtc", () => socketIoHandshake(base, timeoutMs, WebSocketImpl));
  if (channel) {
    // 多房間：指定頻道的固定網址、直播狀態、公開頻道目錄，以及綁定該頻道的 Socket.IO。
    const path = "/channels/" + channel;
    await check("GET " + path, () => html(path));
    await check("GET /api/live?channel=" + channel, async () => {
      requireCheck(typeof (await json("/api/live?channel=" + channel))?.live === "boolean", "Missing boolean live status");
    });
    await check("GET /api/channels?view=all", async () => {
      const value = await json("/api/channels?view=all");
      requireCheck(Array.isArray(value?.items), "Missing channel list");
      requireCheck(value.items.some((item) => item?.slug === channel), "The channel is not in the public channel list");
    });
    await check("WebSocket and Socket.IO /webrtc (channel)",
      () => socketIoHandshake(base, timeoutMs, WebSocketImpl, channel));
  }
  log(failed === 0 ? "PASS read-only smoke checks" : "FAIL " + failed + " check(s)");
  return failed === 0 ? 0 : 1;
}

function print(fd, message) {
  writeSync(fd, message + "\n");
}

async function main(args) {
  if (args.length === 1 && ["--help", "-h"].includes(args[0])) {
    print(1, USAGE);
    print(1, "For isolated local use, add --allow-loopback-http with http://127.0.0.1:PORT.");
    return 0;
  }
  let config;
  try {
    config = parseArgs(args);
    requireCheck(Number(process.versions.node.split(".")[0]) >= 24, "Node.js 24 or newer is required");
    requireCheck(config.base.protocol !== "https:" || process.env.NODE_TLS_REJECT_UNAUTHORIZED !== "0",
      "TLS certificate verification must be enabled");
  } catch (error) {
    print(2, "ERROR " + safeError(error));
    print(2, USAGE);
    return 2;
  }
  return runChecks(config, { log: (message) => print(1, message) });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // An unresponsive peer can ignore the WebSocket close frame. Exit the CLI
  // after the bounded checks and synchronous output have finished.
  process.exit(await main(process.argv.slice(2)));
}
