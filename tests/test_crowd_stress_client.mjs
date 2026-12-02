// 應援棒人海的壓力測試控制台（crowd-stress.js，CROWD-LIGHTSTICKS.md，#114）：逐步增加、上限與自動停止、
// 憑證、應援與錯誤、伺服器移除、圖表。用假的 io() 與 socket，不連網路。
import assert from "node:assert/strict";
import test from "node:test";

import {
  ACK_TIMEOUT_MS, CHART, CHEER_MAX_MS, CHEER_MIN_MS, LatencyWindow, P95_LIMIT_MS, P95_STRIKES, STEP, STOP_CODES, SimPool,
  axisScale, percentile, renderChart,
} from "../static/js/crowd-stress.js";

const flush = () => new Promise((resolve) => { setImmediate(resolve); });

function makeIo({ reply = () => ({ ok: true, sims: 1 }), cheerReply = () => ({ ok: true }) } = {}) {
  const sockets = [];
  const io = (path, options) => {
    const handlers = new Map();
    const socket = {
      path, options, handlers, emitted: [], disconnected: false,
      on(event, handler) { handlers.set(event, handler); },
      fire(event, data) { handlers.get(event)?.(data); },
      disconnect() { this.disconnected = true; },
      timeout(ms) {
        return {
          emit: (event, payload, ack) => {
            socket.emitted.push([event, payload, ms]);
            socket.pending = () => ack(null, event === "crowd:sim_join" ? reply(socket, payload) : cheerReply(socket));
            if (!socket.manual) socket.pending();
          },
        };
      },
    };
    sockets.push(socket);
    return socket;
  };
  return { io, sockets };
}

function makePool({ max = 50, io = makeIo(), tokens = ["t1", "t2"] } = {}) {
  let now = 0;
  const timers = [];
  const fetched = [];
  const pool = new SimPool({
    io: io.io, max, auth: { channel: "demo" }, now: () => now, random: () => 0.5,
    setTimer: (callback, delay) => { timers.push({ callback, delay }); return timers.length; },
    clearTimer: () => {},
    fetchToken: async () => {
      fetched.push(now);
      return { token: tokens[Math.min(fetched.length - 1, tokens.length - 1)], expires_in: 600 };
    },
  });
  return { pool, io, timers, fetched, advance: (ms) => { now += ms; } };
}

async function connectAll(io) {
  for (const socket of io.sockets) if (!socket.connected) { socket.connected = true; socket.fire("connect"); }
  await flush();
  await flush();
}

test("百分位數與最近 5 秒的視窗", () => {
  assert.equal(percentile([5, 1, 3, 2, 4], 0.5), 3);
  assert.equal(percentile([1, 2, 3, 4, 100], 0.95), 100);
  assert.equal(percentile([], 0.5), null);
  const window = new LatencyWindow(5000);
  window.add(0, 10);
  window.add(4000, 30);
  window.add(6000, 20);
  assert.deepEqual(window.stats(6000), { count: 2, p50: 20, p95: 30 }, "超過 5 秒的樣本丟掉");
});

test("模擬連線：forceNew、只用 websocket、不自動重連、帶頻道；連上後帶憑證送 crowd:sim_join", async () => {
  const { pool, io, fetched } = makePool();
  pool.setTarget(3);
  pool.tick();
  assert.equal(io.sockets.length, 3);
  assert.deepEqual(io.sockets[0].options, { forceNew: true, transports: ["websocket"], reconnection: false, auth: { channel: "demo" } });
  assert.equal(io.sockets[0].path, "/webrtc");
  await connectAll(io);
  assert.equal(fetched.length, 1, "憑證共用一份");
  assert.deepEqual(io.sockets[0].emitted[0], ["crowd:sim_join", { token: "t1" }, ACK_TIMEOUT_MS]);
  assert.deepEqual(pool.counts(), { joined: 3, connecting: 0 });
});

test("人數：往目標每秒最多 +5；降低目標時斷開多的；全部移除", async () => {
  const { pool, io } = makePool();
  pool.setTarget(12);
  pool.tick();
  assert.equal(io.sockets.length, STEP);
  pool.tick();
  pool.tick();
  assert.equal(io.sockets.length, 12, "5、5、2");
  pool.tick();
  assert.equal(io.sockets.length, 12, "到了就不再加");
  await connectAll(io);
  pool.setTarget(4);
  pool.tick();
  assert.equal(pool.sims.size, 4);
  assert.equal(io.sockets.filter((socket) => socket.disconnected).length, 8);
  pool.setTarget(999);
  assert.equal(pool.target, 50, "不超過上限");
  pool.clear("已全部移除。");
  assert.deepEqual([pool.sims.size, pool.target, pool.notice], [0, 0, "已全部移除。"]);
});

test("逐步增加：目標每秒 +5 直到上限；伺服器說到了上限就停止並顯示原因", async () => {
  let accepted = 0;
  const io = makeIo({ reply: () => (accepted++ < 7 ? { ok: true } : { ok: false, code: "SOCKET_CAPACITY", sims: 7 }) });
  const { pool } = makePool({ io });
  pool.setRamping(true);
  pool.tick();
  assert.equal(pool.target, 5);
  await connectAll(io);
  pool.tick();
  assert.equal(pool.target, 10);
  await connectAll(io);
  assert.equal(pool.ramping, false, "拒絕後停止增加");
  assert.equal(pool.notice, STOP_CODES.SOCKET_CAPACITY);
  assert.equal(pool.rejected, 3);
  assert.equal(pool.target, 7, "目標固定在已加入的人數");
  assert.equal(pool.errors, 0, "到了上限不算錯誤");
  const limited = makePool({ io: makeIo({ reply: () => ({ ok: false, code: "SIM_LIMIT" }) }) });
  limited.pool.setTarget(1);
  limited.pool.tick();
  await connectAll(limited.io);
  assert.equal(limited.pool.notice, STOP_CODES.SIM_LIMIT);
});

test("自動停止：p95 連續 5 秒超過門檻時停止增加", async () => {
  const io = makeIo();
  const { pool, advance } = makePool({ io, max: 200 });
  pool.setRamping(true);
  for (let second = 0; second < P95_STRIKES - 1; second += 1) {
    pool.window.add(second * 1000, P95_LIMIT_MS + 50);
    advance(1000);
    pool.tick();
    assert.equal(pool.ramping, true, `第 ${second + 1} 秒還在增加`);
  }
  pool.window.add(5000, P95_LIMIT_MS + 50);
  advance(1000);
  pool.tick();
  assert.equal(pool.ramping, false);
  assert.match(pool.notice, new RegExp(`p95 連續 ${P95_STRIKES} 秒超過 ${P95_LIMIT_MS} ms`));
  // 每秒很多筆回覆、偶爾一筆慢的：p95 沒有超過，繼續增加。
  const calm = makePool();
  calm.pool.setRamping(true);
  for (let second = 0; second < 10; second += 1) {
    for (let sample = 0; sample < 30; sample += 1) calm.pool.window.add(second * 1000, 10);
    calm.pool.window.add(second * 1000, P95_LIMIT_MS + 50);
    calm.advance(1000);
    calm.pool.tick();
  }
  assert.equal(calm.pool.ramping, true, "偶爾一筆慢的不算");
});

test("憑證過期：重新取得一次再加入；取不到時停止並說明", async () => {
  const seen = [];
  const io = makeIo({ reply: (socket, payload) => { seen.push(payload.token); return payload.token === "t1" ? { ok: false, code: "SIM_TOKEN_INVALID" } : { ok: true }; } });
  const { pool, fetched } = makePool({ io });
  pool.setTarget(1);
  pool.tick();
  await connectAll(io);
  await flush();
  assert.deepEqual(seen, ["t1", "t2"]);
  assert.equal(fetched.length, 2);
  assert.equal(pool.counts().joined, 1);
  const broken = new SimPool({ io: makeIo().io, max: 5, fetchToken: async () => { throw new Error("403"); } });
  broken.setTarget(1);
  broken.tick();
  const socket = [...broken.sims][0].socket;
  socket.fire("connect");
  await flush();
  await flush();
  assert.equal(broken.sims.size, 0);
  assert.match(broken.notice, /無法取得模擬觀眾的憑證/);
});

test("應援：加入後每 2～6 秒隨機送一次，ack 算伺服器回應；限流不算錯誤，逾時與其他失敗算", async () => {
  let cheer = { ok: true };
  const io = makeIo({ cheerReply: () => cheer });
  const { pool, timers, advance } = makePool({ io });
  pool.setTarget(1);
  pool.tick();
  await connectAll(io);
  assert.equal(timers.length, 1);
  assert.ok(timers[0].delay >= CHEER_MIN_MS && timers[0].delay <= CHEER_MAX_MS);
  advance(3000);
  timers[0].callback();
  assert.equal(io.sockets[0].emitted.at(-1)[0], "crowd:cheer");
  assert.equal(timers.length, 2, "送完排下一次");
  cheer = { ok: false, code: "RATE_LIMITED" };
  timers[1].callback();
  assert.equal(pool.errors, 0);
  cheer = { ok: false, code: "SIM_REQUIRED" };
  timers[2].callback();
  assert.equal(pool.errors, 1);
  io.sockets[0].timeout = () => ({ emit: (event, payload, ack) => ack(new Error("timeout")) });
  timers[3].callback();
  assert.equal(pool.errors, 2);
  assert.ok(pool.window.samples.length >= 3, "sim_join 與成功回覆的應援都算進伺服器回應");
});

test("伺服器移除（主播關掉人海、停播）：全部斷開並說明；連線失敗算錯誤", async () => {
  const { pool, io } = makePool();
  pool.setTarget(3);
  pool.tick();
  await connectAll(io);
  io.sockets[1].fire("crowd:sim_end", { reason: "disabled" });
  assert.equal(pool.sims.size, 0);
  assert.equal(io.sockets.every((socket) => socket.disconnected), true);
  assert.match(pool.notice, /主播關掉了「應援棒人海」/);
  pool.setTarget(1);
  pool.tick();
  io.sockets.at(-1).fire("connect_error", new Error("refused"));
  assert.equal(pool.errors, 1);
  assert.equal(pool.sims.size, 0);
});

test("刻度：分成 4 格，每格是 1、2、2.5、5 乘以 10 的次方，不出現小數", () => {
  assert.deepEqual(axisScale(200), { max: 200, step: 50, ticks: [0, 50, 100, 150, 200] });
  assert.deepEqual([axisScale(60).max, axisScale(60).step], [80, 20]);
  assert.deepEqual([axisScale(300).max, axisScale(300).step], [400, 100]);
  assert.deepEqual([axisScale(1000).max, axisScale(1000).step], [1000, 250]);
  assert.deepEqual([axisScale(1).max, axisScale(1).step], [4, 1], "人數不會出現 0.25 人");
  assert.deepEqual([axisScale(0).max, axisScale(Number.NaN).max], [4, 4]);
});

test("圖表：左右兩個座標軸的刻度與單位（人數、ms）、時間、門檻虛線與「自動停止門檻 250 ms」、線與長條（只設定屬性與 textContent）", () => {
  const created = [];
  const doc = {
    createElementNS: (namespace, tag) => {
      const node = { namespace, tag, textContent: "", attributes: new Map(), setAttribute(name, value) { this.attributes.set(name, String(value)); } };
      created.push(node);
      return node;
    },
  };
  let children = [];
  const svg = { replaceChildren: (...nodes) => { children = nodes; } };
  renderChart(svg, [{ sims: 0, p95: null, errors: 0 }, { sims: 5, p95: 40, errors: 2 }, { sims: 10, p95: 80, errors: 0 }], { maxSims: 200, doc });
  const withClass = (name) => children.filter((node) => (node.attributes.get("class") ?? "").split(" ").includes(name));
  const ticks = (name) => withClass(name).filter((node) => !withClass("stress-unit").includes(node)).map((node) => node.textContent);
  assert.deepEqual(ticks("stress-tick-sims"), ["0", "50", "100", "150", "200"], "左邊：模擬人數");
  assert.deepEqual(ticks("stress-tick-p95"), ["0", "100", "200", "300", "400"], "右邊：ms（至少到門檻的 1.2 倍）");
  assert.deepEqual(withClass("stress-unit").map((node) => node.textContent), ["人數", "ms"]);
  assert.deepEqual(withClass("stress-grid").length, 5, "格線對齊兩邊的刻度");
  const times = children.filter((node) => node.tag === "text" && /秒|現在/.test(node.textContent)).map((node) => node.textContent);
  assert.deepEqual(times, ["−120 秒", "−90 秒", "−60 秒", "−30 秒", "現在"]);
  const [limit] = withClass("stress-limit");
  const limitY = Number(limit.attributes.get("y1"));
  assert.ok(Math.abs(limitY - (CHART.bottom - (P95_LIMIT_MS / 400) * (CHART.bottom - CHART.top))) < 0.06, "門檻畫在右邊刻度的 250 ms");
  assert.deepEqual(withClass("stress-limit-label").map((node) => node.textContent), ["自動停止門檻 250 ms"]);
  assert.equal(withClass("stress-errors").length, 1);
  assert.equal(withClass("stress-sims")[0].attributes.get("points").split(" ").length, 3);
  assert.equal(withClass("stress-p95")[0].tag, "polyline");
  assert.equal(withClass("stress-axis").length, 3);
  assert.ok(created.every((node) => node.namespace === "http://www.w3.org/2000/svg"));
  // p95 很高時右邊的刻度跟著放大，門檻線往下。
  renderChart(svg, [{ sims: 10, p95: 900, errors: 0 }], { maxSims: 60, doc });
  assert.deepEqual(ticks("stress-tick-p95"), ["0", "250", "500", "750", "1000"]);
  assert.deepEqual(ticks("stress-tick-sims"), ["0", "20", "40", "60", "80"]);
  assert.ok(Number(withClass("stress-limit")[0].attributes.get("y1")) > limitY);
  assert.doesNotThrow(() => renderChart(null, []));
});
