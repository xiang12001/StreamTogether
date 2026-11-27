// #23 連線品質儀表板：觀看頁的掉包率與回報、主播端的表格與折線圖。全部用假物件。
import test from "node:test";
import assert from "node:assert/strict";

import { REPORT_EVERY, StatsReporter, lossPercent, lossSample, reportPayload } from "../static/js/stats-report.js";
import {
  CHART_WARMUP_MS, ConnectionDashboard, MAX_POINTS, SAMPLE_MS, STALE_MS, chartPoints, formatRow, poor,
} from "../static/js/connection-dashboard.js";

function stats(entries) {
  return new Map(entries.map((entry, index) => [entry.id || `S${index}`, entry]));
}

function report({ timestamp = 1000, videoLost = 0, videoReceived = 0, audioLost = 0, audioReceived = 0, relay = false, rtt = 0.05 } = {}) {
  return stats([
    { id: "V", type: "inbound-rtp", kind: "video", timestamp, bytesReceived: timestamp * 100, framesPerSecond: 30,
      frameWidth: 1280, frameHeight: 720, packetsLost: videoLost, packetsReceived: videoReceived },
    { id: "A", type: "inbound-rtp", kind: "audio", timestamp, bytesReceived: timestamp * 4, packetsLost: audioLost, packetsReceived: audioReceived },
    { id: "T", type: "transport", selectedCandidatePairId: "P" },
    { id: "P", type: "candidate-pair", localCandidateId: "L", remoteCandidateId: "R", currentRoundTripTime: rtt },
    { id: "L", type: "local-candidate", candidateType: relay ? "relay" : "host", protocol: "udp" },
    { id: "R", type: "remote-candidate", candidateType: "host", protocol: "udp" },
  ]);
}

test("掉包率以兩次取樣之間的增量計算，影像與聲音合計", () => {
  const first = lossSample(report({ videoLost: 10, videoReceived: 990, audioLost: 0, audioReceived: 500 }));
  assert.deepEqual(first, { lost: 10, received: 1490 });
  const second = lossSample(report({ videoLost: 30, videoReceived: 1970, audioLost: 0, audioReceived: 1000 }));
  // 這段時間：掉 20、收 1480 → 20 / 1500。
  assert.ok(Math.abs(lossPercent(second, first) - (20 / 1500) * 100) < 1e-9);
  assert.equal(lossPercent(second, null), null, "沒有前一筆");
  assert.equal(lossPercent(first, second), null, "計數器變小代表新串流");
  assert.equal(lossPercent(first, first), null, "這段時間沒有封包");
  assert.equal(lossSample(stats([{ type: "inbound-rtp", kind: "video" }])), null, "瀏覽器沒有提供時不算");
});

test("回報欄位：四捨五入、限制範圍、TURN 判定", () => {
  assert.deepEqual(reportPayload({ rttMs: 42.456, bitrateBps: 1_834_567, fps: 29.97, width: 1280, height: 720,
    route: { relay: true } }, 1.234), {
    rtt_ms: 42.5, loss_pct: 1.2, bitrate_kbps: 1834.6, fps: 30, width: 1280, height: 720, route: "relay",
  });
  assert.deepEqual(reportPayload(null, null), {
    rtt_ms: null, loss_pct: null, bitrate_kbps: null, fps: null, width: null, height: null, route: "unknown",
  });
  assert.equal(reportPayload({ rttMs: 999_999 }, null).rtt_ms, 60_000);
  assert.equal(reportPayload({ width: 1.5 }, null).width, null);
});

test("觀看頁每 5 次統計回報一次；換配對或沒有配對時重新計算", () => {
  const target = new EventTarget();
  const sent = [];
  const socket = { connected: true, emit: (event, payload) => sent.push([event, payload]) };
  let peer = { streamId: "s1", connectionId: "c1" };
  const reporter = new StatsReporter({ target });
  reporter.attach({ socket, peer: () => peer });
  const fire = (detail) => target.dispatchEvent(Object.assign(new Event("streamtogether:playback-stats"), { detail }));
  for (let index = 1; index <= REPORT_EVERY; index += 1) {
    fire(report({ timestamp: index * 1000, videoLost: index * 2, videoReceived: index * 98 }));
  }
  assert.equal(sent.length, 1);
  const [event, payload] = sent[0];
  assert.equal(event, "stats:report");
  assert.equal(payload.stream_id, "s1");
  assert.equal(payload.connection_id, "c1");
  assert.equal(payload.route, "direct");
  assert.equal(payload.rtt_ms, 50);
  assert.equal(payload.loss_pct, 2, "第 1 次到第 5 次之間：掉 8、收 392");
  assert.equal(payload.width, 1280);
  peer = { streamId: "s1", connectionId: "c2" };
  fire(report({ timestamp: 6000 }));
  assert.equal(reporter.count, 1, "換配對重新計數");
  peer = null;
  fire(report({ timestamp: 7000 }));
  assert.equal(reporter.count, 0);
  fire(null);
  socket.connected = false;
  peer = { streamId: "s1", connectionId: "c3" };
  for (let index = 0; index < REPORT_EVERY; index += 1) fire(report({ timestamp: 8000 + index }));
  assert.equal(sent.length, 1, "離線時不送");
});

// ===== 主播端 =====
function element(tag = "div") {
  return {
    tagName: tag, textContent: "", hidden: false, className: "", scope: "", attributes: {}, children: [],
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
    setAttribute(name, value) { this.attributes[name] = String(value); },
  };
}

function setupDashboard() {
  const doc = { createElement: (tag) => element(tag), createElementNS: (ns, tag) => Object.assign(element(tag), { ns }) };
  const handlers = new Map();
  const socket = { id: "host-sid", on: (event, callback) => handlers.set(event, callback) };
  let now = 1_000_000;
  const timers = [];
  const elements = { summary: element(), rows: element("tbody"), empty: element(), chart: element("svg"), chartNote: element() };
  const dashboard = new ConnectionDashboard(elements, {
    doc, now: () => now,
    setInterval: (callback, delay) => { timers.push({ callback, delay, active: true }); return timers.length - 1; },
    clearInterval: (id) => { if (timers[id]) timers[id].active = false; },
  });
  dashboard.attach({ socket });
  const fire = (event, data) => handlers.get(event)?.(data);
  return { dashboard, elements, fire, timers, advance: (ms) => { now += ms; } };
}

const row = (viewer, extra = {}) => ({
  viewer_id: viewer, stream_id: "s1", connection_id: `c-${viewer}`, route: "direct",
  rtt_ms: 40, loss_pct: 0.5, bitrate_kbps: 2048, fps: 30, width: 1280, height: 720, ...extra,
});

test("儀表板只在自己開播時記錄；每位觀眾一列、離開移除、停播清除", () => {
  const { dashboard, elements, fire } = setupDashboard();
  fire("stats:viewer", row("v1"));
  assert.equal(elements.rows.children.length, 0, "還沒開播時不記錄");
  fire("stream:state", { live: true, broadcaster_id: "別人", stream_id: "s0" });
  assert.equal(dashboard.stream, null, "別人的直播不算");
  fire("stream:state", { live: true, broadcaster_id: "host-sid", stream_id: "s1" });
  fire("stats:viewer", row("v1"));
  fire("stats:viewer", row("v2", { route: "relay", rtt_ms: 420 }));
  fire("stats:viewer", row("v1", { rtt_ms: 60 }));
  fire("stats:viewer", { ...row("v3"), stream_id: "舊場" });
  const rows = elements.rows.children;
  assert.equal(rows.length, 2);
  assert.equal(rows[0].children[0].textContent, "觀眾 1");
  assert.deepEqual(rows[0].children.slice(1).map((cell) => cell.textContent), ["60 ms", "0.5%", "2.05 Mbps", "1280×720", "30 fps", "直連"]);
  assert.equal(rows[1].children[0].textContent, "觀眾 2");
  assert.equal(rows[1].className, "is-poor");
  assert.equal(rows[1].children.at(-1).textContent, "TURN 中繼");
  assert.equal(elements.empty.hidden, true);
  fire("viewer:left", { viewer_id: "v1", connection_id: "其他配對" });
  assert.equal(elements.rows.children.length, 2, "connection_id 不同（已重新連線）時不移除");
  fire("viewer:left", { viewer_id: "v1", connection_id: "c-v1" });
  assert.equal(elements.rows.children.length, 1);
  fire("stream:state", { live: false });
  assert.equal(elements.rows.children.length, 0);
  assert.equal(elements.empty.hidden, false);
  assert.match(elements.summary.textContent, /開播後/);
});

test("沒有回報超過 15 秒標成等待；人數峰值與留言數；折線圖每 15 秒一點", () => {
  const { dashboard, elements, fire, timers, advance } = setupDashboard();
  fire("viewers:count", { count: 2 });
  fire("stream:state", { live: true, broadcaster_id: "host-sid", stream_id: "s1" });
  assert.equal(timers[0].delay, SAMPLE_MS);
  fire("stats:viewer", row("v1"));
  fire("viewers:count", { count: 5 });
  fire("viewers:count", { count: 3 });
  fire("danmaku:show", {});
  fire("danmaku:show", {});
  advance(STALE_MS + 1);
  timers[0].callback();
  assert.equal(elements.rows.children[0].children[0].textContent, "觀眾 1（等待回報）");
  assert.equal(elements.rows.children[0].className, "is-stale");
  assert.match(elements.summary.textContent, /目前 3 人・本場峰值 5 人・本場留言 2 則/);
  assert.deepEqual(dashboard.points.map((point) => [point.viewers, point.chat]), [[2, 0], [3, 2]]);
  // #78：資料不到 1 分鐘只寫「資料累積中」，不畫線。
  assert.equal(elements.chart.children.some((node) => node.tagName === "polyline"), false);
  assert.ok(elements.chart.children.some((node) => node.tagName === "text" && node.textContent === "資料累積中"));
  assert.match(elements.chart.attributes["aria-label"], /資料累積中/);
  advance(CHART_WARMUP_MS);
  timers[0].callback();
  const svg = elements.chart.children;
  assert.ok(svg.some((node) => node.tagName === "polyline"));
  assert.equal(svg.filter((node) => node.tagName === "rect").length, 1, "只有有留言的點畫長條");
  assert.match(elements.chart.attributes["aria-label"], /最多 3 人/);
  for (let index = 0; index < MAX_POINTS + 5; index += 1) timers[0].callback();
  assert.equal(dashboard.points.length, MAX_POINTS);
  fire("disconnect");
  assert.equal(timers[0].active, false, "斷線時停止記錄");
  assert.equal(dashboard.points.length, 0);
});

test("格式與座標", () => {
  assert.deepEqual(formatRow({ route: "unknown" }), { rtt: "—", loss: "—", bitrate: "—", resolution: "—", fps: "—", route: "—" });
  assert.equal(poor({ loss_pct: 5.1 }), true);
  assert.equal(poor({ rtt_ms: 300, loss_pct: 5 }), false);
  // #78：圖表高度 160 → 108。
  assert.deepEqual(chartPoints([0, 10], 10), [[36, 94], [564, 14]]);
  assert.deepEqual(chartPoints([4], 0), [[36, 94 - 4 * 80]], "最大值至少 1");
});

test("名稱只當文字顯示：觀眾欄位不放任何回報內容", () => {
  const { elements, fire } = setupDashboard();
  fire("stream:state", { live: true, broadcaster_id: "host-sid", stream_id: "s1" });
  fire("stats:viewer", row("<img src=x>", { route: "<b>x</b>" }));
  const cells = elements.rows.children[0].children.map((cell) => cell.textContent);
  assert.equal(cells[0], "觀眾 1");
  assert.equal(cells.at(-1), "—", "未知的連線類型顯示佔位符號");
});
