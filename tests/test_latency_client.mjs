/** 延遲測試元件測試：假的 canvas、影片與時鐘，不開啟瀏覽器、鏡頭或網路。 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  MARKER_COLUMNS, MAX_MARKER_CODE, markerLayout, markerBits, drawMarker, decodeMarkerImage,
  MarkerReader, MarkerDetector, DETECTION_CONFIRM_FRAMES, LatencySchedule, syncClock, CLOCK_SYNC_SAMPLES,
  LatencyResults, MAX_VALID_LATENCY_MS, formatLatencySample, formatLatencySummary, formatLatencyError,
} from "../static/js/latency-test.js";

// 記錄 fillRect 的假 2D context：之後可依主播端畫出的方塊判斷任一點的顏色。
function recordingContext() {
  return {
    fillStyle: "", rects: [],
    fillRect(x, y, width, height) { this.rects.push({ x, y, width, height, color: this.fillStyle }); },
  };
}

// 主播以 hostWidth×hostHeight 畫出標記，觀眾收到 viewerWidth×viewerHeight（等比縮放）的畫面；
// 假的讀取 canvas 依 drawImage 的來源範圍逐點取樣（含雜訊），模擬 MarkerReader 讀到的像素。
function viewerReader({ hostWidth, hostHeight, viewerWidth, viewerHeight, code, noise = 0, background = 110 }) {
  const host = recordingContext();
  // code 為 null 代表主播沒畫標記（一般畫面）。
  if (code !== null) drawMarker(host, hostWidth, hostHeight, code);
  const scale = viewerWidth / hostWidth;
  let seed = 7;
  const random = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  const colorAt = (x, y) => {
    const hostX = x / scale;
    const hostY = y / scale;
    const rect = host.rects.find((item) => hostX >= item.x && hostX < item.x + item.width && hostY >= item.y && hostY < item.y + item.height);
    const base = rect ? (rect.color === "#ffffff" ? 255 : 0) : background;
    return Math.max(0, Math.min(255, base + (random() * 2 - 1) * noise));
  };
  let source = null;
  const context = {
    drawImage(video, sx, sy, sw, sh, dx, dy, dw, dh) { source = { sx, sy, sw, sh, dw, dh }; },
    getImageData(x, y, width, height) {
      const data = new Uint8ClampedArray(width * height * 4);
      for (let row = 0; row < height; row += 1) {
        for (let column = 0; column < width; column += 1) {
          const value = colorAt(source.sx + ((column + 0.5) * source.sw) / source.dw, source.sy + ((row + 0.5) * source.sh) / source.dh);
          data.set([value, value, value, 255], (row * width + column) * 4);
        }
      }
      return { width, height, data };
    },
  };
  return new MarkerReader({ createCanvas: () => ({ getContext: (type, options) => (type === "2d" && options?.willReadFrequently ? context : null) }) });
}

// 直接產生標記區像素：top／bottom 為每欄上下兩格的亮度（0～255）。
function markerImage(columns, { size = 8 } = {}) {
  const width = MARKER_COLUMNS * size;
  const height = 2 * size;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let row = 0; row < height; row += 1) {
    for (let column = 0; column < width; column += 1) {
      const cell = columns[Math.floor(column / size)];
      const value = row < size ? cell.top : cell.bottom;
      data.set([value, value, value, 255], (row * width + column) * 4);
    }
  }
  return { width, height, data };
}

const bitsToColumns = (code) => markerBits(code).map((bit) => (bit ? { top: 255, bottom: 0 } : { top: 0, bottom: 255 }));

test("markerLayout 依畫面短邊等比縮放，放在左上角；太小的畫面保留最小格子", () => {
  assert.deepEqual(markerLayout(1280, 720), { x: 22, y: 22, cell: 36, width: 144, height: 72 });
  assert.deepEqual(markerLayout(640, 360), { x: 11, y: 11, cell: 18, width: 72, height: 36 });
  assert.deepEqual(markerLayout(1920, 1080), { x: 32, y: 32, cell: 54, width: 216, height: 108 });
  assert.deepEqual(markerLayout(720, 1280), markerLayout(1280, 720), "直立畫面（iPhone）以短邊計算");
  assert.equal(markerLayout(100, 100).cell, 8);
});

test("drawMarker 上排為編號的 4 個位元（最高位在左），下排反相；超出範圍的編號拒絕", () => {
  assert.equal(MAX_MARKER_CODE, 15);
  assert.deepEqual(markerBits(5), [0, 1, 0, 1]);
  assert.deepEqual(markerBits(0), [0, 0, 0, 0]);
  const context = recordingContext();
  drawMarker(context, 1280, 720, 5);
  assert.equal(context.rects.length, 8);
  const top = context.rects.filter((rect) => rect.y === 22).map((rect) => rect.color);
  const bottom = context.rects.filter((rect) => rect.y === 58).map((rect) => rect.color);
  assert.deepEqual(top, ["#000000", "#ffffff", "#000000", "#ffffff"]);
  assert.deepEqual(bottom, ["#ffffff", "#000000", "#ffffff", "#000000"]);
  assert.deepEqual(context.rects.map((rect) => rect.x).filter((_, index) => index % 2 === 0), [22, 58, 94, 130]);
  for (const invalid of [-1, 16, 1.5, "1", null]) assert.throws(() => markerBits(invalid), /標記編號/);
});

test("decodeMarkerImage 解出 0～15 全部編號；雜訊下仍正確；對比不足、上下同色或資料不足時回傳 null", () => {
  for (let code = 0; code <= MAX_MARKER_CODE; code += 1) {
    assert.equal(decodeMarkerImage(markerImage(bitsToColumns(code))).code, code, `code ${code}`);
  }
  // 編碼後的黑白不會是純 0／255：亮 200、暗 50 仍可讀。
  const soft = markerBits(9).map((bit) => (bit ? { top: 200, bottom: 50 } : { top: 50, bottom: 200 }));
  assert.equal(decodeMarkerImage(markerImage(soft)).code, 9);
  // 過渡中的模糊格：其中一欄上下只差 0.2，整格不算。
  const blurred = bitsToColumns(6);
  blurred[2] = { top: 150, bottom: 100 };
  assert.equal(decodeMarkerImage(markerImage(blurred)), null);
  // 一般畫面：上下同樣亮或同樣暗。
  assert.equal(decodeMarkerImage(markerImage(Array(4).fill({ top: 220, bottom: 230 }))), null);
  assert.equal(decodeMarkerImage(markerImage(Array(4).fill({ top: 128, bottom: 128 }))), null);
  for (const invalid of [null, {}, { width: 2, height: 2, data: new Uint8ClampedArray(16) }, { width: 32, height: 16, data: new Uint8ClampedArray(4) }]) {
    assert.equal(decodeMarkerImage(invalid), null);
  }
});

test("主播 1280×720 畫的標記，觀眾以不同解析度（含 iPhone 直立畫面）與雜訊讀取都解出同一個編號", () => {
  const cases = [
    [1280, 720, 1280, 720], [1280, 720, 960, 540], [1280, 720, 640, 360], [1280, 720, 480, 270],
    [720, 1280, 360, 640], [1920, 1080, 1280, 720],
  ];
  for (const [hostWidth, hostHeight, viewerWidth, viewerHeight] of cases) {
    for (const code of [0, 1, 7, 10, 15]) {
      const reader = viewerReader({ hostWidth, hostHeight, viewerWidth, viewerHeight, code, noise: 40 });
      assert.equal(reader.read({}, viewerWidth, viewerHeight)?.code, code, `${hostWidth}→${viewerWidth} code ${code}`);
    }
  }
  // 沒有標記的一般畫面（均勻背景加雜訊）讀不到。
  const plain = viewerReader({ hostWidth: 1280, hostHeight: 720, viewerWidth: 1280, viewerHeight: 720, code: null, noise: 40 });
  assert.equal(plain.read({}, 1280, 720), null);
  const reader = new MarkerReader({ createCanvas: () => ({ getContext: () => null }) });
  assert.equal(reader.read({}, 1280, 720), null, "沒有 2D context 時不讀");
  assert.equal(viewerReader({ hostWidth: 1280, hostHeight: 720, viewerWidth: 1280, viewerHeight: 720, code: 1 }).read({}, 0, 0), null);
});

// 假的影片：requestVideoFrameCallback 收下 callback，由測試以 present() 模擬顯示一格。
function fakeVideo({ rvfc = true } = {}) {
  const video = {
    videoWidth: 1280, videoHeight: 720, callbacks: new Map(), cancelled: [], nextHandle: 0,
    present(metadata, now = metadata.expectedDisplayTime - 5) {
      const pending = [...this.callbacks];
      this.callbacks.clear();
      for (const [, callback] of pending) callback(now, { width: 1280, height: 720, ...metadata });
    },
  };
  if (rvfc) {
    video.requestVideoFrameCallback = function request(callback) { const handle = ++this.nextHandle; this.callbacks.set(handle, callback); return handle; };
    video.cancelVideoFrameCallback = function cancel(handle) { this.cancelled.push(handle); this.callbacks.delete(handle); };
  }
  return video;
}

test("MarkerDetector 連續 2 格讀到同一編號才回報，時間取第一格的 expectedDisplayTime；讀不到的格子重新計算", () => {
  const video = fakeVideo();
  const codes = [];
  let current = null;
  const detected = [];
  const detector = new MarkerDetector(video, {
    reader: { read: (source, width, height) => { codes.push([width, height]); return current === null ? null : { code: current }; } },
    onCode: (code, time, info) => detected.push({ code, time, ...info }),
  });
  assert.equal(detector.start(), true, "有 requestVideoFrameCallback 時為精確模式");
  assert.equal(DETECTION_CONFIRM_FRAMES, 2);
  const frame = (code, time, presentedFrames) => { current = code; video.present({ expectedDisplayTime: time, presentedFrames }); };
  frame(null, 0, 1);
  frame(0, 67, 2);
  frame(0, 133, 3);
  frame(1, 200, 4);
  frame(1, 267, 5);
  frame(1, 333, 6);
  // 編號 2 的第一格之後出現一格模糊（讀不到），從下一格重新計算。
  frame(2, 400, 7);
  frame(null, 467, 8);
  frame(2, 533, 9);
  // presentedFrames 跳號：中間有沒讀到的影格，標示時間可能偏晚。
  frame(3, 733, 12);
  frame(3, 800, 13);
  assert.deepEqual(detected, [
    { code: 0, time: 67, skipped: false, precise: true },
    { code: 1, time: 200, skipped: false, precise: true },
    { code: 3, time: 733, skipped: true, precise: true },
  ]);
  frame(2, 867, 14);
  frame(2, 933, 15);
  assert.equal(detected.at(-1).code, 2, "偵測器只回報；是否接受舊編號由頁面決定");
  assert.deepEqual(codes[0], [1280, 720], "以 metadata 的解析度讀取");
  detector.stop();
  assert.equal(video.cancelled.length, 1, "停止時取消已排定的 callback");
  frame(5, 1000, 16);
  frame(5, 1067, 17);
  assert.equal(video.callbacks.size, 0);
  assert.equal(detected.length, 4, "停止後不再回報");
});

test("MarkerDetector 沒有 requestVideoFrameCallback 時改用 requestAnimationFrame，讀取失敗只略過該格", () => {
  const saved = ["requestAnimationFrame", "cancelAnimationFrame"].map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
  const frames = new Map();
  let handle = 0;
  const cancelled = [];
  Object.defineProperty(globalThis, "requestAnimationFrame", { configurable: true, writable: true, value: (callback) => { frames.set(++handle, callback); return handle; } });
  Object.defineProperty(globalThis, "cancelAnimationFrame", { configurable: true, writable: true, value: (id) => { cancelled.push(id); frames.delete(id); } });
  try {
    const video = fakeVideo({ rvfc: false });
    const results = [new Error("test-only not ready"), { code: 4 }, { code: 4 }];
    const detected = [];
    const detector = new MarkerDetector(video, {
      reader: { read: () => { const next = results.shift(); if (next instanceof Error) throw next; return next; } },
      onCode: (code, time, info) => detected.push({ code, time, ...info }),
    });
    assert.equal(detector.start(), false);
    for (const time of [16, 33, 50]) {
      const [[id, callback]] = frames;
      frames.delete(id);
      callback(time);
    }
    assert.deepEqual(detected, [{ code: 4, time: 33, skipped: false, precise: false }], "以 requestAnimationFrame 的時間估計");
    detector.stop();
    assert.equal(cancelled.length, 1);
  } finally {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  }
});

test("LatencySchedule：準備 1 秒（編號 0）→ 每秒換一個編號 → 最後一個停留 1 秒；只在第一次畫上新編號時回報", () => {
  const schedule = new LatencySchedule({ samples: 10, interval_ms: 1000, lead_in_ms: 1000, tail_ms: 1000 });
  assert.equal(schedule.durationMs, 12000);
  const at = (time) => schedule.frame(time);
  assert.deepEqual(at(5000), { code: 0, transition: false, done: false }, "從第一次畫標記起算");
  assert.deepEqual(at(5999), { code: 0, transition: false, done: false });
  assert.deepEqual(at(6000), { code: 1, transition: true, done: false });
  assert.deepEqual(at(6067), { code: 1, transition: false, done: false });
  // 畫面暫停超過一秒時直接跳到目前的編號（中間的編號不會送出）。
  assert.deepEqual(at(8500), { code: 3, transition: true, done: false });
  assert.deepEqual(at(15000), { code: 10, transition: true, done: false });
  assert.deepEqual(at(16999), { code: 10, transition: false, done: false });
  assert.deepEqual(at(17000), { code: 10, transition: false, done: true });
  for (const invalid of [
    { samples: 0, interval_ms: 1000, lead_in_ms: 0, tail_ms: 0 },
    { samples: 16, interval_ms: 1000, lead_in_ms: 0, tail_ms: 0 },
    { samples: 10, interval_ms: 50, lead_in_ms: 0, tail_ms: 0 },
    { samples: 10, interval_ms: "1000", lead_in_ms: 0, tail_ms: 0 },
    {},
  ]) {
    assert.throws(() => new LatencySchedule(invalid), /延遲測試設定/);
  }
});

test("syncClock 取 RTT 最小的一次：時差＝server_time −（送出＋收到）/2，誤差上限 ±RTT/2", async () => {
  // 真實時差 +5000 ms；每次 ping 的上行／下行延遲不同。
  const trips = [[30, 10], [6, 6], [2, 5], [15, 15], [3, 3], [40, 2], [8, 9], [5, 30]];
  let now = 1000;
  let index = 0;
  const ping = async () => {
    const [up, down] = trips[index++];
    now += up;
    const serverTime = now + 5000;
    now += down;
    return serverTime;
  };
  const clock = await syncClock(ping, { now: () => now });
  assert.equal(CLOCK_SYNC_SAMPLES, 8);
  assert.equal(index, 8, "依序送出 8 次");
  assert.deepEqual(clock, { offset: 5000, errorMs: 3, rttMs: 6, samples: 8 }, "RTT 6 ms 的那次（上下行各 3）");
  // 最小 RTT 的那次上下行不對稱（2／5）時，估計值偏 1.5 ms，仍在 ±RTT/2 的上限內。
  index = 0;
  trips[4] = [10, 10];
  const asymmetric = await syncClock(ping, { now: () => now });
  assert.equal(asymmetric.rttMs, 7);
  assert.equal(asymmetric.offset, 4998.5);
  assert.ok(Math.abs(asymmetric.offset - 5000) <= asymmetric.errorMs, "真實時差落在誤差範圍內");
});

test("syncClock 略過單次失敗與無效回應；被限流或逾時就停止；全部失敗時回報 CLOCK_FAILED", async () => {
  let now = 0;
  const responses = [new Error("test-only once"), Number.NaN, 105];
  const ping = async () => {
    now += 5;
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return next;
  };
  const clock = await syncClock(ping, { samples: 3, now: () => now });
  assert.deepEqual(clock, { offset: 92.5, errorMs: 2.5, rttMs: 5, samples: 1 });
  let calls = 0;
  const limited = async () => { calls += 1; throw Object.assign(new Error("test-only limited"), { code: "RATE_LIMITED" }); };
  await assert.rejects(syncClock(limited, { now: () => 0 }), (failure) => failure.code === "CLOCK_FAILED");
  assert.equal(calls, 1, "被限流後不再重送");
  calls = 0;
  const timeout = async () => { calls += 1; throw Object.assign(new Error("test-only timeout"), { code: "ACK_TIMEOUT" }); };
  await assert.rejects(syncClock(timeout, { now: () => 0 }), (failure) => failure.code === "CLOCK_FAILED");
  assert.equal(calls, 1);
});

test("LatencyResults 換算延遲、統計平均與最小最大；未偵測、未送出、無效與時鐘失敗分開標示", () => {
  const results = new LatencyResults({ samples: 5, hostClockErrorMs: 3 });
  assert.equal(results.errorMs, null, "還沒校正時鐘");
  assert.equal(results.addMark(1, 5000), true);
  assert.equal(results.addMark(1, 9999), false, "同一編號只記第一次");
  assert.equal(results.addDisplay(1, 4150), true);
  assert.deepEqual(results.sample(1), { seq: 1, status: "pending", latencyMs: null, skipped: false }, "校正前先等待");
  results.setClock({ offset: 1000, errorMs: 2 });
  assert.equal(results.errorMs, 5);
  // 觀眾顯示 4150（本機）＋ 時差 1000 − 送出 5000 ＝ 150 ms。
  assert.deepEqual(results.sample(1), { seq: 1, status: "measured", latencyMs: 150, skipped: false });
  results.addMark(2, 6000);
  results.addDisplay(2, 5210, { skipped: true });
  results.addMark(3, 7000);
  results.addDisplay(3, 5990); // −10 ms：比誤差上限（±5）還早，視為無效
  results.addMark(4, 8000);
  for (const invalid of [[0, 1], [6, 1], [1.5, 1], [2, Number.NaN]]) assert.equal(results.addDisplay(...invalid), false);
  assert.equal(results.lastDetected, 3);
  assert.equal(results.sample(4).status, "pending");
  results.finish();
  assert.deepEqual(results.all().map((item) => item.status), ["measured", "measured", "invalid", "missing", "not-sent"]);
  assert.deepEqual(results.summary(), { count: 2, samples: 5, averageMs: 180, minMs: 150, maxMs: 210 });
  // 超過 10 秒也視為無效。
  const slow = new LatencyResults({ samples: 1 });
  slow.setClock({ offset: 0, errorMs: 1 });
  slow.addMark(1, 0);
  slow.addDisplay(1, MAX_VALID_LATENCY_MS + 1);
  assert.equal(slow.sample(1).status, "invalid");
  assert.deepEqual(slow.summary(), { count: 0, samples: 1, averageMs: null, minMs: null, maxMs: null });
  // 結束前一直沒有校正時鐘：已偵測的樣本標示無法換算。
  const unsynced = new LatencyResults({ samples: 1, hostClockErrorMs: -1 });
  assert.equal(unsynced.hostClockErrorMs, 0, "不合理的主播誤差以 0 計");
  unsynced.addMark(1, 0);
  unsynced.addDisplay(1, 10);
  unsynced.finish();
  assert.equal(unsynced.sample(1).status, "no-clock");
});

test("結果文字：每次結果、平均與誤差說明（依實際影格率計算一格的時間）", () => {
  assert.equal(formatLatencySample({ seq: 1, status: "measured", latencyMs: 182.4, skipped: false }), "#1　182 ms");
  assert.equal(formatLatencySample({ seq: 2, status: "measured", latencyMs: 250.6, skipped: true }), "#2　251 ms（漏讀影格，可能偏高）");
  assert.equal(formatLatencySample({ seq: 3, status: "invalid", latencyMs: -42 }), "#3　無效（-42 ms，時鐘或標記偵測異常）");
  assert.equal(formatLatencySample({ seq: 4, status: "missing" }), "#4　未偵測到標記");
  assert.equal(formatLatencySample({ seq: 5, status: "not-sent" }), "#5　主播未送出");
  assert.equal(formatLatencySample({ seq: 6, status: "no-clock" }), "#6　無法換算（時鐘校正失敗）");
  assert.equal(formatLatencySample({ seq: 7, status: "pending" }), "#7　等待中…");
  assert.equal(formatLatencySummary({ count: 0, samples: 10 }), "—");
  assert.equal(formatLatencySummary({ count: 9, samples: 10, averageMs: 185.4, minMs: 170, maxMs: 201.2 }),
    "平均 185 ms（最小 170、最大 201；成功 9／10 次）");
  assert.equal(formatLatencyError({ hostClockErrorMs: 1.2, viewerClockErrorMs: 2.1, fps: 15, precise: true }),
    "時鐘校正誤差上限 ±3 ms（主播 ±1、本機 ±2）；每個樣本另有 0～1 格的影格時間差（目前 15 fps，一格約 67 ms）。");
  assert.match(formatLatencyError({ hostClockErrorMs: 0, viewerClockErrorMs: 1, fps: null, precise: false }),
    /0～1 格的影格時間差；這個瀏覽器沒有 requestVideoFrameCallback/);
});
