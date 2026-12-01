// AR 禮物特效（AR-GIFTS.md，#108）的純邏輯與偵測工作執行緒：node:test，不需要瀏覽器、MediaPipe 或網路。
import test from "node:test";
import assert from "node:assert/strict";

import {
  AR_PREFERENCE_KEY, AR_SHOWS, ArShowQueue, DETECTION_STALE_MS, DETECT_INTERVAL_MS, DETECT_RESULT_TIMEOUT_MS,
  FACE_LOST_MS, FaceDetectionClient, FaceTracker, FrameTimeGuard, HEAD_TOP_RATIO, MAX_YAW, PREVIEW_SENDER, RateGuard,
  SHOULDER_DOWN_RATIO, SHOULDER_SIDE_RATIO, SMOOTH_POSITION_MS, arGiftEvent, arShowFor, detectMessage, earPoint, facePose,
  headTop, loadArPreference, outboundLimitation, parseWorkerMessage, pickFace, shoulderPoint, showEnvelope,
  storeArPreference,
} from "../static/js/ar-gifts.js";
import { createDetectorHost, installSameOriginGuard, normalizeDetections } from "../static/js/ar-worker.js";

const W = 1280;
const H = 720;
const DEG = Math.PI / 180;

// 依像素座標造一張臉（傾斜 roll 度、鼻尖沿雙眼方向偏移 noseShift 個眼距），回傳工作執行緒格式（0～1）。
function makeFace({ cx = 640, cy = 360, w = 200, h = 220, roll = 0, noseShift = 0, width = W, height = H } = {}) {
  const angle = roll * DEG;
  const rotate = (dx, dy) => ({ x: cx + dx * Math.cos(angle) - dy * Math.sin(angle), y: cy + dx * Math.sin(angle) + dy * Math.cos(angle) });
  const eyeDistance = 0.4 * w;
  const pixels = [
    rotate(-0.2 * w, -0.1 * h), // 本人的右眼（畫面左邊）
    rotate(0.2 * w, -0.1 * h), // 本人的左眼
    rotate(noseShift * eyeDistance, 0.05 * h), // 鼻尖
    rotate(0, 0.25 * h), // 嘴
    rotate(-0.45 * w, 0), // 右耳（畫面左邊）
    rotate(0.45 * w, 0), // 左耳
  ];
  return {
    box: { x: (cx - w / 2) / width, y: (cy - h / 2) / height, w: w / width, h: h / height },
    keypoints: pixels.map(({ x, y }) => ({ x: x / width, y: y / height })),
    score: 0.93,
  };
}

function near(actual, expected, tolerance, message) {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${message ?? ""} ${actual} ≉ ${expected}（±${tolerance}）`);
}

function gift(sender, code, price) {
  return { sender, stream_id: "s1", gift: { code, name: code, emoji: "🎁", price } };
}

// ===== 座標換算與傾斜角 =====

test("臉框換成像素：中心、大小、傾斜角都在送出畫面的座標", () => {
  const pose = facePose(makeFace({ cx: 400, cy: 300, w: 180, h: 200, roll: 20 }), W, H);
  near(pose.center.x, 400, 0.01);
  near(pose.center.y, 300, 0.01);
  near(pose.width, 180, 0.01);
  near(pose.height, 200, 0.01);
  near(pose.roll, 20 * DEG, 1e-6, "雙眼連線的角度（16:9 畫面也要用像素算）");
  near(facePose(makeFace({ roll: -35 }), W, H).roll, -35 * DEG, 1e-6);
  assert.equal(facePose(null, W, H), null);
  assert.equal(facePose(makeFace(), 0, H), null);
});

test("頭頂：沿臉的上方走 HEAD_TOP_RATIO 個臉高，歪頭時跟著傾斜", () => {
  const upright = headTop(facePose(makeFace({ cx: 640, cy: 400, h: 200 }), W, H));
  near(upright.x, 640, 1e-6);
  near(upright.y, 400 - HEAD_TOP_RATIO * 200, 1e-6);
  near(upright.angle, 0, 1e-9);
  const tilted = headTop(facePose(makeFace({ cx: 640, cy: 400, h: 200, roll: 30 }), W, H));
  near(tilted.x, 640 + Math.sin(30 * DEG) * HEAD_TOP_RATIO * 200, 1e-6, "往順時針歪頭，頭頂往畫面右邊");
  near(tilted.y, 400 - Math.cos(30 * DEG) * HEAD_TOP_RATIO * 200, 1e-6);
  near(tilted.angle, 30 * DEG, 1e-6);
});

test("肩膀：臉框往下、往旁邊推算，選畫面中間那一側，超出畫面時拉回", () => {
  const left = facePose(makeFace({ cx: 400, cy: 300, w: 160, h: 180 }), W, H);
  const fromLeft = shoulderPoint(left, W, H);
  assert.equal(fromLeft.side, "right", "臉在左半邊，用右側肩膀");
  near(fromLeft.x, 400 + SHOULDER_SIDE_RATIO * 160, 1e-6);
  near(fromLeft.y, 300 + SHOULDER_DOWN_RATIO * 180, 1e-6);
  const right = shoulderPoint(facePose(makeFace({ cx: 1000, cy: 300, w: 160, h: 180 }), W, H), W, H);
  assert.equal(right.side, "left");
  near(right.x, 1000 - SHOULDER_SIDE_RATIO * 160, 1e-6);
  const low = shoulderPoint(facePose(makeFace({ cx: 1220, cy: 650, w: 300, h: 320 }), W, H), W, H);
  assert.ok(low.y <= H, "肩膀在畫面下方外面：拉回畫面內");
  assert.ok(low.x >= 0 && low.x <= W);
});

test("轉頭：鼻尖偏移估計 yaw；玫瑰選看得到的那隻耳朵、跟著歪頭", () => {
  const front = facePose(makeFace(), W, H);
  near(front.yaw, 0, 1e-9);
  const turned = facePose(makeFace({ noseShift: 0.3 }), W, H);
  near(turned.yaw, (0.3 / 0.45) * MAX_YAW, 1e-6, "臉轉向畫面右邊為正");
  near(facePose(makeFace({ noseShift: 2 }), W, H).yaw, MAX_YAW, 1e-9, "最多 MAX_YAW");
  near(facePose(makeFace({ noseShift: -2 }), W, H).yaw, -MAX_YAW, 1e-9);
  const ear = earPoint(turned);
  assert.equal(ear.side, "left", "臉轉向右邊時，畫面左邊那隻耳朵（本人的右耳）比較看得到");
  assert.ok(ear.x < turned.center.x && ear.y < turned.rightEar.y, "在耳朵外上方");
  const other = earPoint(facePose(makeFace({ noseShift: -0.3, roll: 15 }), W, H));
  assert.equal(other.side, "right");
  near(other.angle, 15 * DEG, 1e-6);
});

// ===== 平滑、偵測延遲、偵測不到 =====

test("第一次偵測到臉直接用該位置，之後依時間常數平滑", () => {
  const tracker = new FaceTracker();
  const first = makeFace({ cx: 400 });
  tracker.observe([first], 0);
  assert.deepEqual(tracker.current(0).box, first.box, "第一次不從別處滑過來");
  const moved = makeFace({ cx: 600 });
  tracker.observe([moved], 10);
  const smoothed = tracker.current(10 + SMOOTH_POSITION_MS);
  const center = (smoothed.box.x + smoothed.box.w / 2) * W;
  near(center, 400 + (600 - 400) * (1 - Math.exp(-(SMOOTH_POSITION_MS + 10) / SMOOTH_POSITION_MS)), 0.5,
    "經過一個時間常數約移動 63%");
  tracker.observe([moved], 900);
  const later = tracker.current(900);
  assert.ok(Math.abs((later.box.x + later.box.w / 2) * W - 600) < 0.5, "最後追上目標");
});

test("偵測還沒回來時用上一次的位置；太久沒有結果（工作執行緒卡住）才不畫", () => {
  const tracker = new FaceTracker();
  tracker.observe([makeFace({ cx: 500 })], 100);
  const kept = tracker.current(100 + DETECTION_STALE_MS - 1);
  assert.ok(kept, "還在等偵測：照畫");
  near((kept.box.x + kept.box.w / 2) * W, 500, 1e-6);
  assert.equal(tracker.current(100 + DETECTION_STALE_MS + 1), null);
  tracker.observe([makeFace({ cx: 700 })], 1500);
  assert.ok(tracker.current(1500), "結果恢復後繼續畫");
});

test("偵測不到臉：短暫漏抓照畫，持續 FACE_LOST_MS 就不畫；臉回來時直接跳到新位置", () => {
  const tracker = new FaceTracker();
  tracker.observe([makeFace({ cx: 300 })], 0);
  tracker.current(0);
  tracker.observe([], 66);
  assert.ok(tracker.current(66 + FACE_LOST_MS - 1), "一次漏抓不閃");
  tracker.observe([], 132);
  assert.equal(tracker.current(66 + FACE_LOST_MS), null, "持續沒有臉：不畫");
  assert.equal(tracker.visible(66 + FACE_LOST_MS + 50), false);
  const back = makeFace({ cx: 900 });
  tracker.observe([back], 600);
  assert.deepEqual(tracker.current(600).box, back.box, "回來時不從舊位置滑過去");
});

test("多張臉只用面積最大的一張；格式錯誤的忽略", () => {
  const small = makeFace({ w: 80, h: 90 });
  const big = makeFace({ cx: 900, w: 260, h: 280 });
  assert.deepEqual(pickFace([small, { box: { x: 0, y: 0, w: -1, h: 1 } }, big]).box, big.box);
  assert.equal(pickFace([{ box: { x: 0, y: 0, w: 1, h: 1 }, keypoints: [] }]), null, "關鍵點不足");
  assert.equal(pickFace("x"), null);
});

// ===== 四級、排隊與連送 =====

test("四級沿用 3D 禮物特效的價格分級", () => {
  assert.deepEqual(Object.keys(AR_SHOWS), ["crown", "rocket", "cake", "rose"]);
  const cases = [[500, "crown"], [1000, "crown"], [499, "rocket"], [200, "rocket"], [199, "cake"], [50, "cake"],
    [49, "rose"], [0, "rose"], [Number.NaN, "rose"], [undefined, "rose"]];
  for (const [price, name] of cases) assert.equal(arShowFor(price).name, name, `NT$${price}`);
  assert.equal(AR_SHOWS.crown.anchor, "head");
  assert.equal(AR_SHOWS.rocket.anchor, "shoulder");
  assert.equal(AR_SHOWS.cake.anchor, "head");
  assert.equal(AR_SHOWS.rose.anchor, "ear");
});

test("一次一個演出；同一人同一禮物只加 ×N，不延長、不重複堆疊", () => {
  const queue = new ArShowQueue();
  assert.equal(queue.push(gift("小明", "rose", 10), 0), "shown");
  assert.equal(queue.push(gift("小明", "rose", 10), 100), "combo");
  const playing = queue.current(200);
  assert.equal(playing.count, 2);
  assert.equal(playing.duration, 2500, "連送不延長");
  assert.equal(playing.show.name, "rose");
  assert.equal(queue.push(gift("小華", "crown", 520), 300), "queued");
  assert.equal(queue.push(gift("小華", "crown", 520), 400), "combo", "和排隊中的最後一則合併");
  assert.equal(queue.queue.length, 1);
  assert.equal(queue.current(2499).show.name, "rose");
  const next = queue.current(2500);
  assert.equal(next.show.name, "crown");
  assert.equal(next.count, 2);
  assert.equal(next.duration, 5000, "皇冠 5 秒");
  assert.equal(queue.current(7500), null);
});

test("排隊時縮短、最多 10 則、超過 20 秒過期；格式錯誤的禮物丟掉", () => {
  const queue = new ArShowQueue();
  queue.push(gift("a", "rose", 10), 0);
  for (let index = 0; index < 10; index += 1) assert.equal(queue.push(gift(`p${index}`, "cake", 60), 10), "queued");
  assert.equal(queue.push(gift("x", "cake", 60), 20), "dropped", "最多排 10 則");
  assert.equal(queue.current(2500).duration, 1500, "後面還有人排隊：縮短成 1.5 秒");
  const stale = new ArShowQueue();
  stale.push(gift("a", "crown", 600), 0);
  stale.push(gift("b", "rose", 10), 1000);
  assert.equal(stale.current(22_000), null, "排隊超過 20 秒的過期");
  assert.equal(stale.push({ sender: "a" }, 0), "dropped");
  assert.equal(arGiftEvent({ sender: 3, gift: { code: "c", price: "x" } }).price, 0);
});

test("預覽只在本機：寄件人是「預覽」，四級都能播", () => {
  const queue = new ArShowQueue();
  assert.equal(queue.preview("crown", 0), "shown");
  const playing = queue.current(10);
  assert.equal(playing.event.sender, PREVIEW_SENDER);
  assert.equal(playing.event.code, "preview-crown");
  assert.equal(playing.show.name, "crown");
  assert.equal(queue.preview("dragon", 20), "dropped");
});

test("出現、停留、消失的階段", () => {
  assert.deepEqual(showEnvelope(0, 5000), { phase: "enter", progress: 0, opacity: 0 });
  assert.equal(showEnvelope(225, 5000).progress, 0.5);
  assert.equal(showEnvelope(2000, 5000).phase, "hold");
  const leaving = showEnvelope(4800, 5000);
  assert.equal(leaving.phase, "exit");
  near(leaving.opacity, 0.5, 1e-9);
  assert.equal(showEnvelope(5000, 5000).phase, "done");
  assert.equal(showEnvelope(100, 1000).phase, "enter", "短演出按比例縮短");
  assert.equal(showEnvelope(400, 1000).phase, "hold");
});

// ===== 開關偏好 =====

test("偏好預設關，存在 localStorage；storage 不能用時不丟錯", () => {
  const store = new Map();
  const storage = { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => store.set(key, value) };
  assert.equal(loadArPreference(storage), false, "預設關");
  assert.equal(storeArPreference(true, storage), true);
  assert.equal(store.get(AR_PREFERENCE_KEY), "on");
  assert.equal(loadArPreference(storage), true);
  storeArPreference(false, storage);
  assert.equal(loadArPreference(storage), false);
  store.set(AR_PREFERENCE_KEY, "yes");
  assert.equal(loadArPreference(storage), false, "只有 on 才算開");
  const broken = { getItem() { throw new Error("denied"); }, setItem() { throw new Error("full"); } };
  assert.equal(loadArPreference(broken), false);
  assert.equal(storeArPreference(true, broken), false);
  assert.equal(loadArPreference(null), false);
});

// ===== 自動關閉的門檻 =====

test("每幀處理時間：每秒平均連續 3 秒超過預算才關閉；中間有一秒正常就重算", () => {
  const guard = new FrameTimeGuard({ budgetMs: 20, seconds: 3 });
  // 每 40 ms 一格（25 fps，整數毫秒，沒有浮點誤差），最後一格剛好滿一秒。
  const second = (start, ms) => {
    let verdict = null;
    for (let frame = 1; frame <= 25; frame += 1) verdict = guard.record(ms, start + frame * 40) ?? verdict;
    return verdict;
  };
  guard.record(25, 0);
  assert.equal(second(0, 25), null);
  assert.equal(second(1000, 25), null);
  assert.equal(second(2000, 10), null, "正常的一秒：重算");
  assert.equal(second(3000, 25), null);
  assert.equal(second(4000, 25), null);
  assert.equal(second(5000, 25), "frame-time");
  assert.ok(guard.stats.worst >= 25);
  assert.ok(guard.averageMs > 10 && guard.averageMs < 25);
  assert.equal(guard.record(Number.NaN, 7000), null, "無效的時間不計");
});

test("送出 fps 以鏡頭的格數為基準；鏡頭自己變慢不算；受 CPU 限制連續兩次也關閉", () => {
  const guard = new RateGuard({ ratio: 0.6, samples: 2, minSource: 10, cpuSamples: 2 });
  assert.equal(guard.update({ source: 30, drawn: 29 }), null);
  assert.equal(guard.update({ source: 30, drawn: 15 }), null, "一次不算");
  assert.equal(guard.update({ source: 30, drawn: 29 }), null);
  assert.equal(guard.update({ source: 30, drawn: 15 }), null);
  assert.equal(guard.update({ source: 30, drawn: 16 }), "fps");
  const dark = new RateGuard();
  assert.equal(dark.update({ source: 15, drawn: 15 }), null);
  assert.equal(dark.update({ source: 8, drawn: 2 }), null, "鏡頭本身太少格：不判斷");
  assert.equal(dark.update({ source: 8, drawn: 2 }), null);
  const cpu = new RateGuard();
  assert.equal(cpu.update({ source: 30, drawn: 30, reason: "cpu" }), null, "開 AR 時已經是 cpu：不算");
  assert.equal(cpu.update({ source: 30, drawn: 30, reason: "cpu" }), null);
  assert.equal(cpu.update({ source: 30, drawn: 30, reason: "none" }), null);
  assert.equal(cpu.update({ source: 30, drawn: 30, reason: "cpu" }), null);
  assert.equal(cpu.update({ source: 30, drawn: 30, reason: "cpu" }), "cpu");
  assert.equal(cpu.stats.samples, 5);
});

test("outbound-rtp：取 framesEncoded 最多的影像那一筆的限制原因", () => {
  const report = new Map([
    ["a", { type: "outbound-rtp", kind: "video", framesEncoded: 10, qualityLimitationReason: "bandwidth" }],
    ["b", { type: "outbound-rtp", kind: "video", framesEncoded: 90, qualityLimitationReason: "cpu" }],
    ["c", { type: "outbound-rtp", kind: "audio" }],
  ]);
  assert.equal(outboundLimitation(report), "cpu");
  assert.equal(outboundLimitation(new Map()), null);
  assert.equal(outboundLimitation(null), null);
});

// ===== 和工作執行緒的訊息 =====

test("工作執行緒的訊息格式：結果裡格式錯誤的臉過濾掉，最多兩張", () => {
  const face = makeFace();
  const parsed = parseWorkerMessage({ type: "result", id: 3, faces: [face, { box: null }, face, face], elapsed: 4.2 });
  assert.equal(parsed.id, 3);
  assert.equal(parsed.faces.length, 1, "先取前兩張再過濾");
  assert.equal(parsed.elapsed, 4.2);
  assert.equal(parseWorkerMessage({ type: "result", id: "3", faces: [] }), null, "id 一定是整數");
  assert.deepEqual(parseWorkerMessage({ type: "ready" }), { type: "ready" });
  assert.deepEqual(parseWorkerMessage({ type: "error" }), { type: "error", code: "UNKNOWN" });
  assert.equal(parseWorkerMessage({ type: "unknown" }), null);
  const frame = { close() {} };
  assert.deepEqual(detectMessage(7, frame, 320, 180, 1234), { type: "detect", id: 7, frame, width: 320, height: 180, timestamp: 1234 });
});

class FakeWorker {
  constructor() {
    this.posted = [];
    this.terminated = false;
    this.onmessage = null;
    this.onerror = null;
  }

  postMessage(message, transfer) {
    this.posted.push({ message, transfer });
  }

  reply(data) {
    this.onmessage?.({ data });
  }

  terminate() {
    this.terminated = true;
  }
}

function makeClient(options = {}) {
  const worker = new FakeWorker();
  const bitmaps = [];
  const results = [];
  const timers = [];
  let now = 0;
  const client = new FaceDetectionClient({
    createWorker: () => worker,
    createBitmap: (source, width, height) => {
      const bitmap = { source, width, height, closed: false, close() { this.closed = true; } };
      bitmaps.push(bitmap);
      return Promise.resolve(bitmap);
    },
    now: () => now,
    onResult: (faces, time) => results.push({ faces, time }),
    setTimer: (callback, ms) => timers.push({ callback, ms }) - 1,
    clearTimer: (id) => { if (timers[id]) timers[id].cleared = true; },
    ...options,
  });
  return { client, worker, bitmaps, results, timers, setNow: (value) => { now = value; } };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test("偵測：載入完成才送；縮成寬 320；ImageBitmap 放進 transfer；上一張還沒回來就不送", async () => {
  const { client, worker, bitmaps, results } = makeClient();
  const video = { id: "local-video" };
  assert.equal(client.offer(video, 1280, 720, 0), false, "還沒載入");
  const started = client.start();
  assert.deepEqual(worker.posted[0].message, { type: "init", minDetectionConfidence: 0.5 });
  worker.reply({ type: "ready" });
  await started;
  assert.equal(client.offer(video, 1280, 720, 100), true);
  await flush();
  assert.equal(bitmaps.length, 1);
  assert.equal(bitmaps[0].width, 320);
  assert.equal(bitmaps[0].height, 180);
  const sent = worker.posted.at(-1);
  assert.equal(sent.message.type, "detect");
  assert.equal(sent.message.frame, bitmaps[0]);
  assert.deepEqual(sent.transfer, [bitmaps[0]], "像素不複製");
  assert.equal(client.offer(video, 1280, 720, 100 + DETECT_INTERVAL_MS + 1), false, "還在偵測：這一格不送");
  assert.equal(client.stats.skippedBusy, 1);
  worker.reply({ type: "result", id: sent.message.id, faces: [makeFace()], elapsed: 3.5 });
  assert.equal(results.length, 1);
  assert.equal(results[0].faces.length, 1);
  assert.equal(client.offer(video, 1280, 720, 110), false, "不到 66 ms");
  assert.equal(client.offer(video, 1280, 720, 100 + DETECT_INTERVAL_MS), true);
  assert.equal(client.stats.maxElapsed, 3.5);
});

test("偵測：結果遲遲沒回來時不再等；舊結果晚到時忽略", async () => {
  const { client, worker } = makeClient();
  const started = client.start();
  worker.reply({ type: "ready" });
  await started;
  client.offer({}, 640, 480, 0);
  await flush();
  const first = worker.posted.at(-1).message.id;
  assert.equal(client.offer({}, 640, 480, DETECT_RESULT_TIMEOUT_MS - 1), false);
  assert.equal(client.offer({}, 640, 480, DETECT_RESULT_TIMEOUT_MS), true, "超過 1 秒：照常送下一張");
  await flush();
  const results = [];
  client.onResult = (faces) => results.push(faces);
  worker.reply({ type: "result", id: first, faces: [] });
  assert.equal(results.length, 0, "舊的那張晚到：不用");
});

test("偵測：載入失敗或逾時就 reject（交給頁面自動關閉 AR）；停止後晚到的縮圖直接關閉", async () => {
  const failing = makeClient();
  const loading = failing.client.start();
  failing.worker.reply({ type: "error", code: "LOAD_FAILED" });
  await assert.rejects(loading, { code: "LOAD_FAILED" });
  assert.equal(failing.worker.terminated, true);

  const slow = makeClient();
  const pending = slow.client.start();
  assert.equal(slow.timers[0].ms, 30_000);
  slow.timers[0].callback();
  await assert.rejects(pending, { code: "LOAD_TIMEOUT" });

  const unsupported = makeClient({ createWorker: () => { throw new Error("no module worker"); } });
  await assert.rejects(unsupported.client.start(), { code: "WORKER_UNSUPPORTED" });

  const { client, worker, bitmaps } = makeClient();
  const started = client.start();
  worker.reply({ type: "ready" });
  await started;
  client.offer({}, 640, 480, 0);
  client.stop();
  await flush();
  assert.equal(bitmaps[0].closed, true, "停止後不傳給工作執行緒");
  assert.equal(worker.posted.at(-1).message.type, "close");
  assert.equal(worker.terminated, true);
  assert.equal(client.offer({}, 640, 480, 500), false);
});

// ===== 工作執行緒（ar-worker.js）=====

test("工作執行緒只允許同源請求：MediaPipe 的使用統計送不出去", async () => {
  const calls = [];
  const opened = [];
  class FakeXhr {
    open(method, url) {
      opened.push(url);
    }
  }
  const scope = {
    location: { href: "https://live.example/static/js/ar-worker.js", origin: "https://live.example" },
    fetch: (input) => {
      calls.push(String(input?.url ?? input));
      return Promise.resolve("ok");
    },
    XMLHttpRequest: FakeXhr,
  };
  const allowed = installSameOriginGuard(scope);
  assert.equal(await scope.fetch("/static/js/vendor/mediapipe/blaze_face_short_range.tflite"), "ok");
  assert.equal(await scope.fetch(new URL("https://live.example/static/js/vendor/mediapipe/wasm/x.wasm")), "ok");
  await assert.rejects(scope.fetch("https://odml.pa.googleapis.com/v1/log", { method: "POST" }), TypeError);
  await assert.rejects(scope.fetch({ url: "https://cdn.example/vision.wasm" }), TypeError);
  assert.equal(calls.length, 2, "外部網址沒有真的送出");
  new FakeXhr().open("GET", "/static/js/vendor/mediapipe/LICENSE.txt");
  assert.throws(() => new FakeXhr().open("POST", "https://odml.pa.googleapis.com/v1/log"), TypeError);
  assert.deepEqual(opened, ["/static/js/vendor/mediapipe/LICENSE.txt"]);
  assert.equal(allowed("javascript:alert(1)"), false);
});

function makeHost({ detections = [], failLoad = false, failDetect = false } = {}) {
  const posted = [];
  const listeners = [];
  const calls = { forVisionTasks: [], createFromOptions: [], detect: [], closed: 0 };
  const detector = {
    detectForVideo(frame, timestamp) {
      calls.detect.push({ frame, timestamp });
      if (failDetect) throw new Error("boom");
      return { detections };
    },
    close() { calls.closed += 1; },
  };
  const vision = {
    FilesetResolver: { forVisionTasks: async (...args) => { calls.forVisionTasks.push(args); return { wasm: true }; } },
    FaceDetector: {
      createFromOptions: async (fileset, options) => {
        calls.createFromOptions.push({ fileset, options });
        if (failLoad) throw new Error("load");
        return detector;
      },
    },
  };
  const scope = { addEventListener: (type, listener) => listeners.push(listener), postMessage: (message) => posted.push(message) };
  const host = createDetectorHost({
    scope, base: new URL("https://live.example/static/js/vendor/mediapipe/"), loadVision: async () => vision, now: () => 0,
  });
  const send = (data) => listeners.forEach((listener) => listener({ data }));
  return { host, posted, calls, send };
}

test("工作執行緒：模組版 wasm、CPU、VIDEO 模式；偵測後回傳 0～1 的臉並關閉影格", async () => {
  const detection = (x, w) => ({
    boundingBox: { originX: x, originY: 40, width: w, height: w * 1.1 },
    keypoints: Array.from({ length: 6 }, (_, index) => ({ x: 0.3 + index * 0.05, y: 0.4 })),
    categories: [{ score: 0.91 }],
  });
  const { posted, calls, send } = makeHost({ detections: [detection(10, 40), detection(100, 120), detection(200, 60)] });
  send({ type: "init", minDetectionConfidence: 0.6 });
  await flush();
  assert.deepEqual(calls.forVisionTasks[0], ["https://live.example/static/js/vendor/mediapipe/wasm", true]);
  assert.deepEqual(calls.createFromOptions[0].options, {
    baseOptions: { modelAssetPath: "https://live.example/static/js/vendor/mediapipe/blaze_face_short_range.tflite", delegate: "CPU" },
    runningMode: "VIDEO", minDetectionConfidence: 0.6,
  });
  assert.deepEqual(posted.at(-1), { type: "ready" });
  const frame = { closed: false, close() { this.closed = true; } };
  send({ type: "detect", id: 5, frame, width: 320, height: 180, timestamp: 1000 });
  const result = posted.at(-1);
  assert.equal(result.type, "result");
  assert.equal(result.id, 5);
  assert.equal(result.faces.length, 2, "最多兩張，面積大的在前");
  assert.deepEqual(result.faces[0].box, { x: 0.3125, y: 0.2222, w: 0.375, h: 0.7333 });
  assert.equal(result.faces[0].score, 0.91);
  assert.equal(frame.closed, true, "偵測完就關閉影格");
  const second = { close() {} };
  send({ type: "detect", id: 6, frame: second, width: 320, height: 180, timestamp: 1000 });
  assert.equal(calls.detect[1].timestamp, 1001, "時間戳記一定遞增");
  send({ type: "close" });
  assert.equal(calls.closed, 1);
});

test("工作執行緒：還沒載入、偵測失敗、載入失敗都會回覆，影格一定關閉", async () => {
  const early = makeHost();
  const frame = { closed: false, close() { this.closed = true; } };
  early.send({ type: "detect", id: 1, frame, width: 320, height: 180, timestamp: 1 });
  assert.deepEqual(early.posted.at(-1), { type: "result", id: 1, faces: [], error: "NOT_READY" });
  assert.equal(frame.closed, true);

  const broken = makeHost({ failDetect: true });
  broken.send({ type: "init" });
  await flush();
  const other = { closed: false, close() { this.closed = true; } };
  broken.send({ type: "detect", id: 2, frame: other, width: 320, height: 180, timestamp: 2 });
  assert.deepEqual(broken.posted.at(-1), { type: "result", id: 2, faces: [], error: "DETECT_FAILED" });
  assert.equal(other.closed, true);

  const failing = makeHost({ failLoad: true });
  failing.send({ type: "init" });
  await flush();
  assert.deepEqual(failing.posted.at(-1), { type: "error", code: "LOAD_FAILED" });
});

test("工作執行緒：MediaPipe 的格式轉換忽略不完整的偵測", () => {
  assert.deepEqual(normalizeDetections([{ boundingBox: { originX: 0, originY: 0, width: 10, height: 10 }, keypoints: [] }], 320, 180), []);
  assert.deepEqual(normalizeDetections(null, 320, 180), []);
  assert.deepEqual(normalizeDetections([], 0, 0), []);
});
