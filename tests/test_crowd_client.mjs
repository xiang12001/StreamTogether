// 應援棒人海（CROWD-LIGHTSTICKS.md，#114）觀看頁：位置與前後排、動作動畫、節拍偵測與沒聲音時的退路、
// 300 根上限與 +N、三個開關、背景暫停、減少動態效果、字幕讓位、伺服器回應與影像延遲。只用假的 DOM／音訊。
import assert from "node:assert/strict";
import test from "node:test";

import {
  BeatDetector, COLOR_MODES, CROWD_PREFERENCE_KEY, CrowdAudio, CrowdController, CrowdEffects, CrowdHostControls, CrowdView,
  FLASH_MS, FRAME_MS, GOLD_MS, IDLE_SWAY_HZ, JUMP_MS, MAX_STICKS, ROWS, ROW_STYLES, STUDIO_PREFERENCE_KEY, SYNC_INTERVAL_MS,
  Sway, crowdMembers, crowdVisible, flashBoost, isGold, jumpLift, layoutCrowd, loadCrowdEnabled, loadHostPreference, median,
  stickColor, storeCrowdEnabled, storeHostPreference,
} from "../static/js/crowd-lightsticks.js";

// ===== 假的 DOM =====

class FakeNode {
  constructor() {
    this.hidden = false;
    this.textContent = "";
    this.attributes = new Map();
    this.listeners = new Map();
    this.style = {};
    this.checked = false;
  }

  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  removeAttribute(name) { this.attributes.delete(name); }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  addEventListener(type, listener) { this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]); }
  dispatch(type, event = {}) { for (const listener of this.listeners.get(type) ?? []) listener({ type, ...event }); }
}

function makeStorage(values = {}) {
  const data = new Map(Object.entries(values));
  return { data, getItem: (key) => (data.has(key) ? data.get(key) : null), setItem: (key, value) => data.set(key, String(value)) };
}

function makeView({ hidden = false, reducedMotion = false, audio = null, canvasSize = { clientWidth: 800, clientHeight: 120 } } = {}) {
  const doc = new FakeNode();
  doc.hidden = hidden;
  const frames = [];
  const elements = {
    root: new FakeNode(), canvas: Object.assign(new FakeNode(), canvasSize), counter: new FakeNode(), overflow: new FakeNode(),
    selfLabel: new FakeNode(), videoMetric: new FakeNode(), serverMetric: new FakeNode(), stage: new FakeNode(),
  };
  let time = 0;
  const view = new CrowdView(elements, {
    doc, reducedMotion, audio, now: () => time, random: () => 0.5, pixelRatio: () => 1,
    requestFrame: (callback) => { frames.push(callback); return frames.length; },
    cancelFrame: (id) => { frames[id - 1] = null; },
  });
  return { view, elements, doc, frames, setTime: (value) => { time = value; } };
}

function runFrame(frames, time) {
  const index = frames.findLastIndex((callback) => callback);
  if (index < 0) return false;
  const callback = frames[index];
  frames[index] = null;
  callback(time);
  return true;
}

const STATS = { stream_id: "s1", seq: 1, color: "purple", real: [0, 2, 5], real_count: 3, sim: 2, jump: [2], gold: [5], flash: [0], sim_cheer: 1 };

// ===== 位置與前後排 =====

test("成員：真人在自己的位置，模擬觀眾依序填進沒有真人的位置；自己的那根標出來", () => {
  const { members, realCount, simCount, total, overflow } = crowdMembers(STATS, 5);
  assert.deepEqual(members.map((member) => [member.slot, member.sim, member.self]),
    [[0, false, false], [1, true, false], [2, false, false], [3, true, false], [5, false, true]]);
  assert.deepEqual([realCount, simCount, total, overflow], [3, 2, 5, 0]);
  assert.deepEqual(crowdMembers(null), { members: [], realCount: 0, simCount: 0, total: 0, overflow: 0 });
  assert.deepEqual(crowdMembers({ real: [1, "x", -1, 1.5, 1], sim: -3 }).members.map((member) => member.slot), [1], "格式不對的略過");
});

test("300 根上限：只畫最前面的 300 個位置，其餘算進 +N（含伺服器沒列出的真人）", () => {
  assert.equal(MAX_STICKS, 300);
  const crowd = crowdMembers({ real: Array.from({ length: 300 }, (_, slot) => slot), real_count: 420, sim: 80 });
  assert.equal(crowd.members.length, 300);
  assert.equal(crowd.overflow, 200);
  const mixed = crowdMembers({ real: [0, 10], real_count: 2, sim: 400 });
  assert.equal(mixed.members.length, 300);
  assert.equal(mixed.members.filter((member) => !member.sim).length, 2, "真人一定畫出來");
  assert.equal(mixed.overflow, 102);
  const { view, elements } = makeView();
  view.setStats({ stream_id: "s1", real: [0], real_count: 1, sim: 350 });
  assert.equal(elements.counter.textContent, "真人 1＋模擬 350");
  assert.deepEqual([elements.overflow.textContent, elements.overflow.hidden], ["+51", false]);
  view.setStats({ stream_id: "s1", real: [0], real_count: 1, sim: 3 });
  assert.deepEqual([elements.overflow.textContent, elements.overflow.hidden], ["", true]);
});

test("位置配置：編號輪流放到前後五排，前排大、亮、在下面；後排先畫；有人離開時其他人的位置不變", () => {
  assert.equal(ROWS, 5);
  assert.equal(ROW_STYLES.length, ROWS);
  for (let row = 1; row < ROWS; row += 1) {
    assert.ok(ROW_STYLES[row].scale < ROW_STYLES[row - 1].scale, "後排小");
    assert.ok(ROW_STYLES[row].alpha < ROW_STYLES[row - 1].alpha, "後排暗");
    assert.ok(ROW_STYLES[row].base < ROW_STYLES[row - 1].base, "後排在上面");
  }
  const members = crowdMembers({ real: Array.from({ length: 12 }, (_, slot) => slot), real_count: 12 }).members;
  const placed = layoutCrowd(members, 1000, 100);
  assert.equal(placed.length, 12);
  assert.deepEqual([...new Set(placed.map((member) => member.row))], [4, 3, 2, 1, 0], "後排先畫");
  const bySlot = new Map(placed.map((member) => [member.slot, member]));
  assert.equal(bySlot.get(0).row, 0);
  assert.equal(bySlot.get(5).row, 0);
  assert.equal(bySlot.get(4).row, 4);
  assert.ok(bySlot.get(0).y > bySlot.get(4).y && bySlot.get(0).scale > bySlot.get(4).scale);
  assert.ok(bySlot.get(5).x > bySlot.get(0).x, "同一排由左到右");
  for (const member of placed) assert.ok(member.x > 0 && member.x < 1000 && member.y > 0 && member.y <= 100);
  // 位置 3 的人離開：最大編號不變，其他人的座標一樣。
  const after = new Map(layoutCrowd(members.filter((member) => member.slot !== 3), 1000, 100).map((member) => [member.slot, member]));
  for (const slot of [0, 1, 2, 4, 11]) assert.equal(after.get(slot).x, bySlot.get(slot).x);
  // 人少時整群置中：兩個人在中間，不擠在左邊。
  const pair = layoutCrowd(crowdMembers({ real: [0, 1], real_count: 2 }).members, 600, 80);
  const middle = pair.reduce((sum, member) => sum + member.x, 0) / pair.length;
  assert.ok(middle > 200 && middle < 400, `兩個人的中心在 ${middle}`);
  const sims = layoutCrowd(crowdMembers({ real: [0], sim: 1 }).members, 500, 80);
  assert.ok(sims.find((member) => member.sim).alpha < ROW_STYLES[1].alpha, "模擬觀眾較暗");
  assert.deepEqual(layoutCrowd([], 500, 80), []);
  assert.deepEqual(layoutCrowd(members, 0, 80), []);
});

// ===== 動作 =====

test("動作的曲線：跳起再落下、金色幾秒、閃一下後變暗", () => {
  assert.equal(jumpLift(-1), 0);
  assert.equal(jumpLift(0), 0);
  assert.ok(Math.abs(jumpLift(JUMP_MS / 2) - 1) < 1e-9, "中間最高");
  assert.equal(jumpLift(JUMP_MS), 0);
  assert.equal(isGold(0), true);
  assert.equal(isGold(GOLD_MS - 1), true);
  assert.equal(isGold(GOLD_MS), false);
  assert.equal(flashBoost(0), 1);
  assert.ok(flashBoost(FLASH_MS / 2) > 0.4 && flashBoost(FLASH_MS / 2) < 0.6);
  assert.equal(flashBoost(FLASH_MS), 0);
  assert.equal(flashBoost(Number.NaN), 0);
});

test("動作：留言的那根跳、送禮的變金色、表情的閃；模擬應援隨機閃幾根；減少動態效果時跳改成閃", () => {
  const effects = new CrowdEffects({ random: () => 0 });
  const members = crowdMembers(STATS).members;
  effects.apply(STATS, members, 1000);
  const jumping = effects.style(2, 1000 + JUMP_MS / 2);
  assert.ok(jumping.lift > 0.9 && !jumping.gold);
  assert.equal(effects.style(5, 1000 + GOLD_MS - 10).gold, true);
  assert.equal(effects.style(5, 1000 + GOLD_MS + 10).gold, false, "幾秒後恢復");
  assert.equal(effects.style(0, 1000).flash, 1);
  assert.equal(effects.style(1, 1000).flash, 1, "模擬應援：random 0 挑到第一根模擬觀眾");
  assert.equal(effects.style(3, 1000).flash, 0, "應援 1 次只閃 1 根");
  const calm = effects.style(2, 1000 + JUMP_MS / 2, true);
  assert.equal(calm.lift, 0);
  assert.ok(calm.flash > 0.9);
  effects.prune(1000 + GOLD_MS + 2000);
  assert.equal(effects.golds.size + effects.jumps.size, 0);
  effects.apply({ sim_cheer: 50 }, members, 2000);
  assert.ok(effects.flashes.size <= 2, "應援次數超過模擬人數時，最多閃畫出來的那幾根");
});

// ===== 節拍與搖擺 =====

function fakeAnalyser(levels) {
  let index = 0;
  return {
    frequencyBinCount: 512, context: { sampleRate: 48000 },
    getByteFrequencyData(array) {
      array.fill(levels[Math.min(index, levels.length - 1)]);
      index += 1;
    },
  };
}

test("節拍偵測：低頻能量比最近的平均高出一截才算一拍；有冷卻時間；太小聲不算", () => {
  const steady = Array(40).fill(60);
  const detector = new BeatDetector(fakeAnalyser([...steady, 200, 200, 60, 60, 200, ...Array(10).fill(60), 200]));
  assert.equal(detector.bins, 3, "48 kHz、512 個頻帶：150 Hz 以下約 3 個");
  let time = 0;
  const beats = [];
  for (let frame = 0; frame < 56; frame += 1, time += 33) if (detector.update(time)) beats.push(frame);
  assert.deepEqual(beats, [40, 55], "穩定的聲音不算；冷卻期間（280 ms 內）的第二下不算");
  assert.equal(detector.active(time), true);
  assert.equal(detector.active(time + 3000), false, "超過 2.5 秒沒有節拍");
  assert.ok(detector.interval < 500, "依兩拍的間隔估計節奏");
  const quiet = new BeatDetector(fakeAnalyser([...Array(30).fill(1), 15]));
  let quietBeat = false;
  for (let frame = 0; frame < 31; frame += 1) quietBeat ||= quiet.update(frame * 33);
  assert.equal(quietBeat, false, "太小聲（能量低於門檻）不算");
});

test("搖擺：有節拍時每一拍擺半個來回，沒有時固定速度輕輕搖；每一拍換一個色相；減少動態效果時不搖", () => {
  const idle = new Sway();
  idle.advance(0);
  idle.advance(1000);
  assert.ok(Math.abs(idle.phase - 0.1 * 2 * Math.PI * IDLE_SWAY_HZ) < 1e-9, "一格最多算 0.1 秒（分頁停過也不會暴衝）");
  const beat = new Sway();
  beat.advance(0, { beatActive: true, interval: 500 });
  beat.advance(50, { beatActive: true, interval: 500, beat: true });
  assert.ok(Math.abs(beat.phase - (Math.PI / 0.5) * 0.05) < 1e-9);
  assert.equal(beat.hue, 47);
  assert.notEqual(beat.angle(3), 0);
  const calm = new Sway({ reducedMotion: true });
  calm.advance(0);
  calm.advance(50, { beatActive: true });
  assert.equal(calm.amplitude, 0);
  assert.equal(calm.angle(3), 0);
});

test("顏色模式：紫色、彩虹依水平位置、跟著節拍換色；金色優先", () => {
  assert.deepEqual(COLOR_MODES, ["purple", "rainbow", "beat"]);
  assert.equal(stickColor("purple").h, 270);
  assert.ok(stickColor("rainbow", { x: 0, width: 100 }).h < stickColor("rainbow", { x: 90, width: 100 }).h);
  assert.equal(stickColor("beat", { hue: 47 }).h, 317);
  assert.equal(stickColor("rainbow", { gold: true }).h, 45);
});

test("聽到的聲音：靜音、音量 0、沒有聲音軌、沒有 AudioContext、還沒啟用時改用固定速度；啟用後接上分析", () => {
  const track = { readyState: "live" };
  const stream = { getAudioTracks: () => [track] };
  const video = { muted: false, volume: 1, srcObject: stream };
  const doc = new FakeNode();
  let state = "suspended";
  let resumed = 0;
  const connected = [];
  class FakeContext {
    constructor() { this.sampleRate = 48000; }
    get state() { return state; }
    resume() { resumed += 1; state = "running"; return Promise.resolve(); }
    createAnalyser() { return { frequencyBinCount: 512, fftSize: 0, smoothingTimeConstant: 0, context: this, getByteFrequencyData() {} }; }
    createMediaStreamSource(source) { return { connect: (node) => connected.push([source, node]), disconnect() {} }; }
  }
  const audio = new CrowdAudio(video, { AudioContextClass: FakeContext, doc });
  assert.equal(audio.detectorFor(), null, "AudioContext 還沒啟用");
  assert.equal(doc.listeners.get("pointerdown").length, 1, "等使用者操作再啟用");
  doc.dispatch("pointerdown");
  assert.equal(resumed, 1);
  const detector = audio.detectorFor();
  assert.ok(detector instanceof BeatDetector);
  assert.equal(connected.length, 1, "收到的聲音接到分析（不接喇叭）");
  assert.equal(audio.detectorFor(), detector, "同一個串流不重接");
  video.muted = true;
  assert.equal(audio.detectorFor(), null, "觀眾自己靜音：聽不到就不跟拍");
  video.muted = false;
  video.volume = 0;
  assert.equal(audio.detectorFor(), null);
  video.volume = 1;
  track.readyState = "ended";
  assert.equal(audio.detectorFor(), null, "沒有聲音軌");
  assert.equal(new CrowdAudio(video, { AudioContextClass: null }).detectorFor(), null, "瀏覽器沒有 Web Audio");
  assert.equal(new CrowdAudio(null).detectorFor(), null);
});

test("畫面：沒有聲音時用固定速度搖（不會停住）", () => {
  const { view, frames } = makeView({ audio: { detectorFor: () => null } });
  view.setStats(STATS);
  view.setVisible(true);
  runFrame(frames, 0);
  runFrame(frames, 40);
  runFrame(frames, 80);
  assert.ok(view.sway.phase > 0, "固定速度往前");
  assert.ok(view.sway.amplitude > 0);
});

// ===== 開關、背景、上限 =====

test("三個開關：直播中、主播開著，而且觀眾沒關才顯示；主播預覽沒有個人開關", () => {
  assert.equal(crowdVisible({ live: true, master: true, personal: true }), true);
  assert.equal(crowdVisible({ live: true, master: false, personal: true }), false, "主播關：完全不畫");
  assert.equal(crowdVisible({ live: true, master: true, personal: false }), false, "觀眾關");
  assert.equal(crowdVisible({ live: false, master: true, personal: true }), false);
  assert.equal(crowdVisible({ live: true, master: true, personal: false, page: "studio" }), true);
  assert.equal(loadCrowdEnabled(makeStorage()), true, "預設開");
  assert.equal(loadCrowdEnabled(makeStorage({ [CROWD_PREFERENCE_KEY]: "off" })), false);
  assert.equal(loadCrowdEnabled({ getItem() { throw new Error("blocked"); } }), true, "讀不到時照常顯示");
  assert.doesNotThrow(() => storeCrowdEnabled(false, { setItem() { throw new Error("blocked"); } }));
});

function makeSocket() {
  const handlers = new Map();
  const sent = [];
  let reply = { ok: true, stream_id: "s1", enabled: true, color: "purple", slot: 4 };
  return {
    connected: true, handlers, sent,
    setReply(value) { reply = value; },
    on(event, handler) { handlers.set(event, handler); },
    fire(event, data) { handlers.get(event)?.(data); },
    timeout(ms) { return { emit: (event, payload, ack) => { sent.push([event, payload, ms]); ack(null, reply); } }; },
  };
}

function makeController({ page = "watch", storage = makeStorage() } = {}) {
  const parts = makeView();
  const toggle = new FakeNode();
  const timers = [];
  let now = 0;
  const win = new FakeNode();
  const controller = new CrowdController(parts.view, {
    page, toggle, storage, win, now: () => now,
    setTimer: (callback, delay) => { timers.push({ callback, delay, active: true }); return timers.length; },
    clearTimer: (id) => { timers[id - 1].active = false; },
  });
  const socket = makeSocket();
  controller.attach({ socket });
  return { ...parts, controller, toggle, timers, socket, win, storage, advance: (ms) => { now += ms; } };
}

const LIVE = { live: true, stream_id: "s1", crowd: { enabled: true, color: "rainbow" } };

test("主播總開關：stream:state 關閉時完全不畫、停止同步；打開時顯示並每秒同步", () => {
  const { controller, socket, elements, timers, view } = makeController();
  socket.fire("stream:state", { ...LIVE, crowd: { enabled: false, color: "purple" } });
  assert.equal(elements.root.hidden, true);
  assert.equal(timers.length, 0, "沒開就不同步");
  socket.fire("stream:state", LIVE);
  assert.equal(elements.root.hidden, false);
  assert.equal(view.color, "rainbow");
  assert.equal(timers[0].delay, SYNC_INTERVAL_MS);
  assert.deepEqual(socket.sent[0].slice(0, 2), ["crowd:sync", {}]);
  socket.fire("crowd:stats", { ...STATS, stream_id: "s1" });
  assert.equal(view.crowd.realCount, 3);
  socket.fire("crowd:stats", { ...STATS, stream_id: "other", real_count: 99 });
  assert.equal(view.crowd.realCount, 3, "別場的統計不採用");
  socket.fire("stream:state", { ...LIVE, crowd: { enabled: false, color: "rainbow" } });
  assert.equal(elements.root.hidden, true);
  assert.equal(timers[0].active, false, "停止同步");
  assert.equal(view.crowd.realCount, 0, "清空");
  socket.fire("crowd:stats", { ...STATS, stream_id: "s1" });
  assert.equal(view.crowd.realCount, 0, "關閉時收到的統計也不畫");
  socket.fire("stream:state", { live: false, stream_id: null, crowd: { enabled: false, color: "purple" } });
  assert.equal(controller.live, false);
});

test("觀眾個人開關：預設開；關掉時不畫、不同步，記在這個瀏覽器", () => {
  const storage = makeStorage();
  const { controller, socket, elements, toggle, timers } = makeController({ storage });
  assert.equal(toggle.checked, true);
  socket.fire("stream:state", LIVE);
  toggle.checked = false;
  toggle.dispatch("change");
  assert.equal(storage.data.get(CROWD_PREFERENCE_KEY), "off");
  assert.equal(elements.root.hidden, true);
  assert.equal(timers[0].active, false);
  assert.equal(controller.personal, false);
  const restored = makeController({ storage });
  assert.equal(restored.toggle.checked, false, "重新整理後保留");
});

test("伺服器回應：每秒 crowd:sync 的往返時間（最近 5 次的中位數）；自己的位置來自 ack", () => {
  const { controller, socket, elements, view, timers, advance } = makeController();
  socket.timeout = (ms) => ({ emit: (event, payload, ack) => { advance(12); ack(null, { ok: true, stream_id: "s1", slot: 4 }); } });
  socket.fire("stream:state", LIVE);
  assert.equal(view.slot, 4);
  assert.equal(elements.serverMetric.textContent, "伺服器回應 12 ms");
  socket.timeout = () => ({ emit: (event, payload, ack) => { advance(40); ack(null, { ok: true, stream_id: "s1", slot: 4 }); } });
  timers[0].callback();
  timers[0].callback();
  assert.equal(elements.serverMetric.textContent, "伺服器回應 40 ms", "中位數");
  socket.timeout = () => ({ emit: (event, payload, ack) => ack(new Error("timeout")) });
  timers[0].callback();
  assert.equal(elements.serverMetric.textContent, "伺服器回應 —");
  socket.connected = false;
  socket.timeout = () => assert.fail("離線時不送");
  timers[0].callback();
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
  assert.equal(median([]), null);
  controller.stopSync();
});

test("影像延遲：沿用畫質徽章的估計值（同一個每秒的 getStats 報告）", () => {
  const { win, elements } = makeController();
  const report = (time, emitted, delay) => new Map([
    ["v", { type: "inbound-rtp", kind: "video", frameHeight: 720, framesPerSecond: 30, jitterBufferDelay: delay, jitterBufferEmittedCount: emitted,
      totalDecodeTime: 0.1, framesDecoded: emitted }],
    ["t", { type: "transport", selectedCandidatePairId: "p" }],
    ["p", { type: "candidate-pair", currentRoundTripTime: 0.02 }],
  ]);
  win.dispatch("streamtogether:playback-stats", { detail: report(0, 100, 2) });
  assert.match(elements.videoMetric.textContent, /^影像延遲 \d+ ms$/);
  win.dispatch("streamtogether:playback-stats", { detail: null });
  assert.match(elements.videoMetric.textContent, /^影像延遲 \d+ ms$/, "壞報告保留上一次的數字");
});

test("效能：最多每秒 30 格；分頁在背景時停止，回到前景繼續", () => {
  const { view, frames, doc } = makeView();
  view.setStats(STATS);
  view.setVisible(true);
  for (let time = 0; time <= 1000; time += 1000 / 120) runFrame(frames, time);
  assert.ok(view.frames >= 29 && view.frames <= 31, `120 Hz 螢幕上每秒約 30 格（${view.frames}）`);
  assert.ok(FRAME_MS > 33 && FRAME_MS < 34);
  doc.hidden = true;
  doc.dispatch("visibilitychange");
  assert.equal(frames.filter(Boolean).length, 0, "背景分頁不排下一格");
  const before = view.frames;
  runFrame(frames, 2000);
  assert.equal(view.frames, before);
  doc.hidden = false;
  doc.dispatch("visibilitychange");
  assert.equal(frames.filter(Boolean).length, 1, "回到前景繼續");
});

test("字幕讓位：人海顯示時播放器標上 data-crowd，字幕與彈幕往上；關掉時拿掉、停止畫、藏起「你」", () => {
  const { view, elements, frames } = makeView();
  view.setVisible(true);
  assert.equal(elements.stage.getAttribute("data-crowd"), "on");
  assert.equal(frames.filter(Boolean).length, 1);
  view.setVisible(false);
  assert.equal(elements.stage.getAttribute("data-crowd"), null);
  assert.equal(elements.root.hidden, true);
  assert.equal(elements.selfLabel.hidden, true);
  assert.equal(frames.filter(Boolean).length, 0);
});

test("「你」：標在自己那根上方，位置改變時才更新；不是成員時藏起來", () => {
  const { view, elements, frames } = makeView();
  view.setSlot(5);
  view.setStats(STATS);
  view.setVisible(true);
  runFrame(frames, 0);
  assert.equal(elements.selfLabel.hidden, false);
  assert.match(elements.selfLabel.style.left, /^\d+(\.\d+)?%$/);
  view.setSlot(null);
  runFrame(frames, 40);
  assert.equal(elements.selfLabel.hidden, true);
});

test("減少動態效果：不搖擺、不跳", () => {
  const { view, frames } = makeView({ reducedMotion: true });
  view.setStats({ ...STATS, jump: [0] });
  view.setVisible(true);
  runFrame(frames, 0);
  runFrame(frames, 300);
  assert.equal(view.sway.angle(0), 0);
  assert.equal(view.effects.style(0, 0, true).lift, 0);
});

// ===== 主播後台（第 3 階段） =====

function makeHost({ storage = makeStorage() } = {}) {
  const elements = { button: new FakeNode(), color: new FakeNode(), status: new FakeNode(), chip: new FakeNode() };
  elements.color.value = "purple";
  elements.button.classList = undefined;
  const chipClasses = new Set();
  elements.chip.classList = { toggle: (name, on) => (on ? chipClasses.add(name) : chipClasses.delete(name)) };
  const host = new CrowdHostControls(elements, { storage });
  const socket = makeSocket();
  socket.id = "host-sid";
  const sent = [];
  let reply = { ok: true };
  socket.emit = (event, payload, ack) => { sent.push([event, payload]); ack?.(reply); };
  host.attach({ socket });
  const hostState = (crowd, extra = {}) => socket.fire("stream:state", {
    live: true, stream_id: "s1", broadcaster_id: "host-sid", crowd, ...extra,
  });
  return { host, elements, socket, sent, storage, chipClasses, hostState, setReply: (value) => { reply = value; } };
}

test("主播偏好：預設關、紫色；格式不對或讀不到時用預設；存起來", () => {
  assert.deepEqual(loadHostPreference(makeStorage()), { enabled: false, color: "purple" });
  assert.deepEqual(loadHostPreference(makeStorage({ [STUDIO_PREFERENCE_KEY]: '{"enabled":true,"color":"beat"}' })),
    { enabled: true, color: "beat" });
  assert.deepEqual(loadHostPreference(makeStorage({ [STUDIO_PREFERENCE_KEY]: '{"enabled":"yes","color":"red"}' })),
    { enabled: false, color: "purple" });
  assert.deepEqual(loadHostPreference(makeStorage({ [STUDIO_PREFERENCE_KEY]: "{" })), { enabled: false, color: "purple" });
  assert.deepEqual(loadHostPreference({ getItem() { throw new Error("blocked"); } }), { enabled: false, color: "purple" });
  const storage = makeStorage();
  storeHostPreference({ enabled: true, color: "rainbow" }, storage);
  assert.equal(storage.data.get(STUDIO_PREFERENCE_KEY), '{"enabled":true,"color":"rainbow"}');
  assert.doesNotThrow(() => storeHostPreference({ enabled: true, color: "purple" }, { setItem() { throw new Error("x"); } }));
});

test("總開關：沒開播時只記偏好；開播後替新的一場送出 crowd:state；按鈕以伺服器的狀態為準", () => {
  const { host, elements, sent, storage, hostState, chipClasses } = makeHost();
  assert.equal(elements.button.textContent, "應援棒人海：關");
  assert.equal(elements.button.getAttribute("aria-pressed"), "false");
  assert.equal(elements.status.textContent, "開播後可以打開。");
  elements.button.dispatch("click");
  assert.deepEqual(sent, [], "沒開播不送");
  assert.equal(elements.button.textContent, "應援棒人海：開");
  assert.equal(elements.status.textContent, "開播後自動打開。");
  assert.equal(JSON.parse(storage.data.get(STUDIO_PREFERENCE_KEY)).enabled, true);
  // 開播：每一場在伺服器從關閉開始，偏好是開著就送出。
  hostState({ enabled: false, color: "purple" });
  assert.deepEqual(sent, [["crowd:state", { stream_id: "s1", enabled: true, color: "purple" }]]);
  assert.equal(elements.button.textContent, "應援棒人海：關", "伺服器還沒廣播前以伺服器為準");
  hostState({ enabled: true, color: "purple" });
  assert.equal(elements.button.textContent, "應援棒人海：開");
  assert.equal(elements.chip.textContent, "開");
  assert.equal(chipClasses.has("is-on"), true);
  assert.match(elements.status.textContent, /觀眾的播放器底部正在顯示應援棒（紫色）/);
  hostState({ enabled: true, color: "purple" });
  assert.equal(sent.length, 1, "同一場不重送");
  // 直播中關掉。
  elements.button.dispatch("click");
  assert.deepEqual(sent.at(-1), ["crowd:state", { stream_id: "s1", enabled: false, color: "purple" }]);
  assert.equal(host.preference.enabled, false);
});

test("顏色模式：開著時立即送出；伺服器拒絕（例如限流）時顯示原因；別人的直播不算", () => {
  const { elements, sent, hostState, setReply, socket } = makeHost({
    storage: makeStorage({ [STUDIO_PREFERENCE_KEY]: '{"enabled":true,"color":"purple"}' }),
  });
  hostState({ enabled: true, color: "purple" });
  assert.equal(sent.length, 0, "伺服器已經是開的：不重送");
  elements.color.value = "rainbow";
  elements.color.dispatch("change");
  assert.deepEqual(sent.at(-1), ["crowd:state", { stream_id: "s1", enabled: true, color: "rainbow" }]);
  setReply({ ok: false, code: "RATE_LIMITED", error: "應援棒人海切換太頻繁，請稍候再試（每 30 秒最多 5 次）。" });
  elements.button.dispatch("click");
  assert.equal(elements.status.textContent, "應援棒人海切換太頻繁，請稍候再試（每 30 秒最多 5 次）。");
  assert.equal(elements.button.disabled, false, "回覆後可以再按");
  elements.color.value = "neon";
  elements.color.dispatch("change");
  assert.equal(sent.length, 2, "不認得的顏色不送");
  socket.fire("stream:state", { live: true, stream_id: "s2", broadcaster_id: "someone-else", crowd: { enabled: true, color: "beat" } });
  assert.equal(elements.chip.hidden, true, "不是這一頁在直播");
  assert.equal(elements.status.textContent, "開播後自動打開。");
});

test("主播預覽：沒有個人開關，開播而且打開時就顯示同一片人海；不聽播放統計", () => {
  const parts = makeView();
  const win = new FakeNode();
  const controller = new CrowdController(parts.view, { page: "studio", storage: makeStorage({ [CROWD_PREFERENCE_KEY]: "off" }), win,
    setTimer: () => 1, clearTimer: () => {} });
  const socket = makeSocket();
  controller.attach({ socket });
  socket.fire("stream:state", LIVE);
  assert.equal(parts.elements.root.hidden, false, "觀看頁的個人開關不影響主播預覽");
  assert.equal(win.listeners.size, 0);
});
