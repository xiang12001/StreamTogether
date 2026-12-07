/** 連線自我檢查（/check，第 2 段 C6）：各項判斷與整體結論。只用假的資料，不開瀏覽器。 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  ConnectionCheck, FAIL, ITEMS, OK, WARN, channelFromLocation, checkDevice, clockOffset, detectBrowser, judgeBandwidth, judgeBrowser, judgeCandidates, judgeRtt, judgeSecure,
  judgeServer, judgeTransport, parseCandidate, summary,
} from "../static/js/check.js";

test("播放與網路測試失敗時停止合成影音並恢復檢查按鈕", async () => {
  let stopped = 0;
  const canvas = {
    getContext: () => ({}),
    captureStream: () => ({ getTracks: () => [{ stop() { stopped += 1; } }] }),
  };
  const video = { async play() { throw new Error("play unavailable"); } };
  const start = {};
  const requests = [];
  const check = new ConnectionCheck({ start }, {
    doc: { createElement: (tag) => tag === "canvas" ? canvas : video },
    fetcher: async (url, { signal }) => {
      requests.push({ url, signal });
      throw new Error("unavailable");
    },
  });
  await check.run();
  assert.equal(stopped, 1);
  assert.equal(requests.length, 8);
  assert.ok(requests.every(({ signal }) => signal instanceof AbortSignal));
  assert.equal(start.disabled, false);
});

test("鏡頭與麥克風分開請求，取得的軌道全數關閉", async () => {
  for (const kind of ["video", "audio"]) {
    const stopped = [];
    const tracks = ["video", "audio"].map((type) => ({
      kind: type, readyState: "live", stop() { stopped.push(type); },
    }));
    const mediaDevices = {
      async getUserMedia(constraints) {
        assert.deepEqual(constraints, { video: kind === "video", audio: kind === "audio" });
        return { getTracks: () => tracks };
      },
    };
    assert.equal((await checkDevice(kind, mediaDevices)).level, OK);
    assert.deepEqual(stopped, ["video", "audio"]);
  }
});

test("裝置檢查處理權限、找不到裝置和不支援的環境", async () => {
  for (const [name, message] of [
    ["NotAllowedError", /未取得鏡頭權限/],
    ["NotFoundError", /找不到可用的鏡頭/],
    ["NotReadableError", /無法開啟鏡頭/],
  ]) {
    const value = await checkDevice("video", { async getUserMedia() { throw { name }; } });
    assert.equal(value.level, FAIL);
    assert.match(value.text, message);
  }
  assert.match((await checkDevice("audio", {})).text, /無法使用裝置檢查/);
  const endedTrack = { kind: "audio", readyState: "ended", stop() {} };
  const device = { async getUserMedia() { return { getTracks: () => [endedTrack] }; } };
  assert.equal((await checkDevice("audio", device)).level, FAIL);
});

test("檢查項目涵蓋規格的 11 項", () => {
  assert.deepEqual(ITEMS.map(([id]) => id),
    ["https", "browser", "playback", "h264", "server", "websocket", "ice", "relay", "transport", "rtt", "bandwidth"]);
});

test("瀏覽器：Chrome／Edge 新版綠燈；Firefox、Safari、舊版與其他黃燈並說明能做什麼", () => {
  const chrome = detectBrowser("Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36");
  assert.deepEqual(chrome, { name: "Chrome", version: 148 });
  const edge = detectBrowser("Mozilla/5.0 Chrome/148.0.0.0 Safari/537.36 Edg/148.0.0.0");
  assert.equal(edge.name, "Edge");
  assert.equal(judgeBrowser(chrome).level, OK);
  assert.match(judgeBrowser(chrome, { mobile: true }).text, /手機不能分享螢幕/);
  assert.equal(judgeBrowser({ name: "Chrome", version: 100 }).level, WARN);
  const firefox = judgeBrowser(detectBrowser("Mozilla/5.0 (Windows NT 10.0; rv:140.0) Gecko/20100101 Firefox/140.0"));
  assert.equal(firefox.level, WARN);
  assert.match(firefox.text, /可以觀看、聊天、送禮/);
  assert.equal(detectBrowser("Mozilla/5.0 (iPhone) Version/18.0 Mobile/15E148 Safari/604.1").name, "Safari");
  assert.equal(judgeBrowser(detectBrowser("curl/8")).level, WARN);
});

test("安全連線：HTTPS 與本機綠燈，其他紅燈", () => {
  assert.equal(judgeSecure({ secure: true, protocol: "https:", hostname: "example.test" }).level, OK);
  assert.match(judgeSecure({ secure: true, protocol: "http:", hostname: "127.0.0.1" }).text, /本機測試/);
  assert.equal(judgeSecure({ secure: false, protocol: "http:", hostname: "10.0.0.5" }).level, FAIL);
});

test("伺服器時差：用來回時間的中點；超過 2 秒黃燈", () => {
  const measured = clockOffset([
    { sent: 1000, received: 1040, serverTime: 1520 },
    { sent: 2000, received: 2020, serverTime: 2510 },
    { sent: 3000, received: 3100, serverTime: 3550 },
  ]);
  assert.equal(measured.rtt, 40);
  assert.equal(measured.offset, 500);
  assert.equal(judgeServer(measured).level, OK);
  assert.equal(judgeServer({ offset: 3000, rtt: 20 }).level, WARN);
  assert.equal(judgeServer({ offset: null, rtt: null }).level, FAIL);
});

test("來回時間：80 ms 以內綠、200 以內黃、更高紅", () => {
  assert.equal(judgeRtt(30).level, OK);
  assert.equal(judgeRtt(150).level, WARN);
  assert.equal(judgeRtt(400).level, FAIL);
  assert.equal(judgeRtt(null).level, FAIL);
});

test("ICE 位址：有公開位址綠燈；只有本機位址時依有沒有設定 STUN／TURN 說明", () => {
  assert.deepEqual(parseCandidate("candidate:1 1 udp 2122260223 192.168.1.5 54400 typ host generation 0"), { protocol: "udp", type: "host" });
  assert.deepEqual(parseCandidate("candidate:2 1 UDP 1686052607 203.0.113.9 54400 typ srflx raddr 0.0.0.0 rport 0"), { protocol: "udp", type: "srflx" });
  const host = [{ type: "host", protocol: "udp" }];
  assert.equal(judgeCandidates([...host, { type: "srflx", protocol: "udp" }], { stun: true, turn: false }).level, OK);
  assert.match(judgeCandidates(host, { stun: false, turn: false }).text, /沒有設定 STUN／TURN/);
  assert.match(judgeCandidates(host, { stun: true, turn: false }).text, /STUN 可能被網路擋住/);
});

test("UDP 或 TCP：TURN 走 TCP 時黃燈；只有 TCP 黃燈", () => {
  assert.equal(judgeTransport([], "udp").level, OK);
  assert.equal(judgeTransport([], "tcp").level, WARN);
  assert.equal(judgeTransport([{ type: "srflx", protocol: "udp" }], "").level, OK);
  assert.equal(judgeTransport([{ type: "host", protocol: "tcp" }], "").level, WARN);
});

test("頻寬：上傳下載都 5 Mbps 以上綠燈；只夠觀看黃燈；太低紅燈；量不到黃燈", () => {
  assert.equal(judgeBandwidth({ downloadMbps: 50, uploadMbps: 20 }).level, OK);
  assert.match(judgeBandwidth({ downloadMbps: 50, uploadMbps: 2 }).text, /觀看夠用/);
  assert.equal(judgeBandwidth({ downloadMbps: 1, uploadMbps: 1 }).level, FAIL);
  assert.equal(judgeBandwidth({ downloadMbps: null, uploadMbps: 3 }).level, WARN);
});

test("整體結論：有紅燈先處理；只有黃燈說明；全綠可以開始", () => {
  assert.equal(summary([{ level: OK }, { level: OK }]).text, "全部綠燈，可以開始直播或觀看。");
  assert.equal(summary([{ level: OK }, { level: WARN }]).level, WARN);
  const failed = summary([{ level: FAIL }, { level: WARN }, { level: OK }]);
  assert.equal(failed.level, FAIL);
  assert.match(failed.text, /1 項不通過、1 項要注意/);
});

test("多房間：網址的 ?channel= 讓即時連線檢查綁定那個頻道；沒有時交給伺服器的預設頻道", async () => {
  assert.equal(channelFromLocation({ search: "?channel=demo-host" }), "demo-host");
  assert.equal(channelFromLocation({ search: "?x=1&channel=ch-0123456789abcdef" }), "ch-0123456789abcdef");
  for (const search of ["", "?channel=", "?channel=Demo", "?channel=-demo", "?channel=de", "?channel=a%2Fb",
    "?channel=" + "a".repeat(49)]) {
    assert.equal(channelFromLocation({ search }), null, search);
  }
  assert.equal(channelFromLocation(undefined), null);
  const calls = [];
  const io = (path, options) => {
    calls.push({ path, options });
    const handlers = {};
    queueMicrotask(() => handlers.connect_error?.());
    return { on: (event, handler) => { handlers[event] = handler; }, disconnect() {} };
  };
  const canvas = { getContext: () => ({}), captureStream: () => ({ getTracks: () => [] }) };
  const video = { async play() { throw new Error("play unavailable"); } };
  const doc = { createElement: (tag) => tag === "canvas" ? canvas : video };
  for (const [search, auth] of [["?channel=demo-host", { channel: "demo-host" }], ["", undefined]]) {
    calls.length = 0;
    const check = new ConnectionCheck({}, {
      doc, io, fetcher: async () => { throw new Error("unavailable"); },
      location: { protocol: "https:", hostname: "example.test", search },
    });
    await check.run();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].path, "/webrtc");
    assert.deepEqual(calls[0].options.auth, auth);
    assert.equal(check.results.get("websocket").level, FAIL);
    assert.match(check.results.get("websocket").text, auth ? /這個頻道/ : /\?channel=/);
  }
});
