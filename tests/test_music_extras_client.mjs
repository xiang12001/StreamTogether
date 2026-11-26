// #63 音樂視覺化與背景音樂自動避讓：混音器的分析節點與避讓、頻譜繪製、講話判斷、頁面模組。全部用假物件。
import test from "node:test";
import assert from "node:assert/strict";

import { AudioMixer, DUCK_RATIO, FilterPipeline } from "../static/js/studio-effects.js";
import {
  BAR_COUNT, DUCK_ATTACK_MS, DUCK_INTERVAL_MS, DUCK_RELEASE_MS, DuckingController, MusicExtras, drawSpectrum,
} from "../static/js/music-extras.js";

function audioNode(kind, extra = {}) {
  return {
    kind, outputs: [],
    connect(target) { this.outputs.push(target); return target; },
    disconnect(target) { this.outputs = target === undefined ? [] : this.outputs.filter((item) => item !== target); },
    ...extra,
  };
}

function contextClass(contexts, level = 0) {
  return class {
    constructor() { this.currentTime = 0; this.state = "running"; this.destination = audioNode("speakers"); this.created = []; contexts.push(this); }
    add(value) { this.created.push(value); return value; }
    createGain() { return this.add(audioNode("gain", { gain: { value: 1 } })); }
    createMediaStreamDestination() { const track = { kind: "audio", stop() {} }; return this.add(audioNode("mix", { stream: { getAudioTracks: () => [track] } })); }
    createMediaStreamSource(stream) { return this.add(audioNode("source", { stream })); }
    createMediaElementSource(item) { return this.add(audioNode("music", { item })); }
    createAnalyser() {
      return this.add(audioNode("analyser", {
        fftSize: 2048, smoothingTimeConstant: 0, frequencyBinCount: 64,
        getByteFrequencyData(array) { array.fill(128); },
        getFloatTimeDomainData(array) { array.fill(level); },
      }));
    }
    async resume() {}
    async close() {}
  };
}

test("混音器：頻譜與音量分析節點用到才建立；避讓壓到 30%，手動調音量時照樣套用", () => {
  const contexts = [];
  const mixer = new AudioMixer({}, { AudioContextClass: contextClass(contexts, 0.2), createAudio: () => ({}) });
  const [context] = contexts;
  const before = context.created.length;
  assert.equal(context.created.some((node) => node.kind === "analyser"), false, "沒用時混音圖不變");
  const analyser = mixer.analyser();
  assert.equal(mixer.analyser(), analyser, "只建立一次");
  assert.equal(analyser.fftSize, 128);
  assert.ok(mixer.micGain.outputs.includes(analyser) && mixer.musicGain.outputs.includes(analyser));
  mixer.setTabAudio({ id: "tab" });
  assert.ok(mixer.tabGain.outputs.includes(analyser), "後來的分頁聲音也一起分析");
  assert.ok(Math.abs(mixer.micLevel() - 0.2) < 1e-6, "RMS");
  assert.ok(context.created.length > before);
  mixer.setMusicVolume(0.8);
  mixer.setDucked(true);
  assert.ok(Math.abs(mixer.musicGain.gain.value - 0.8 * DUCK_RATIO) < 1e-9);
  mixer.setMusicVolume(0.5);
  assert.ok(Math.abs(mixer.musicGain.gain.value - 0.5 * DUCK_RATIO) < 1e-9, "避讓中調音量也維持比例");
  mixer.setDucked(false);
  assert.equal(mixer.musicGain.gain.value, 0.5);
  mixer.close();
  assert.deepEqual(analyser.outputs, []);
});

test("頻譜：32 條畫在畫面底部約 18% 的範圍內", () => {
  const fills = [];
  const context = { fillStyle: "", fillRect: (...args) => fills.push(args) };
  drawSpectrum(context, 1280, 720, new Uint8Array(64).fill(255));
  assert.equal(fills.length, BAR_COUNT);
  for (const [x, y, w, h] of fills) {
    assert.ok(x >= 0 && x + w <= 1280);
    assert.ok(y + h <= 720 && h <= Math.round(720 * 0.18));
  }
  fills.length = 0;
  drawSpectrum(context, 1280, 720, new Uint8Array(64));
  assert.ok(fills.every(([, , , h]) => h === 2), "沒有聲音時是貼底的細線");
});

test("講話判斷：大聲持續一下才壓低，安靜一段時間才恢復，中間音量不變", () => {
  const duck = new DuckingController();
  assert.equal(duck.update(0.2, 0), false);
  assert.equal(duck.update(0.2, DUCK_ATTACK_MS), true);
  assert.equal(duck.update(0.04, DUCK_ATTACK_MS + 500), true, "門檻之間維持");
  assert.equal(duck.update(0.0, DUCK_ATTACK_MS + 600), true);
  assert.equal(duck.update(0.0, DUCK_ATTACK_MS + 600 + DUCK_RELEASE_MS), false);
  assert.equal(duck.update(0.2, 5000), false, "短暫的聲音不壓低");
  assert.equal(duck.update(0.0, 5030), false);
});

test("FilterPipeline 在來賓之上畫頻譜，失敗只略過頻譜", async () => {
  const calls = [];
  const context = { globalAlpha: 1, globalCompositeOperation: "source-over", filter: "none", drawImage: () => calls.push("frame"),
    fillRect() {}, save() {}, restore() {} };
  const canvas = { width: 0, height: 0, getContext: () => context,
    captureStream: () => ({ getVideoTracks: () => [{ stop() {} }], getTracks: () => [] }) };
  const pipeline = new FilterPipeline({ videoWidth: 1280, videoHeight: 720 }, canvas, { createWorker: () => null });
  pipeline.setVisualizer((ctx, width, height) => calls.push(`spectrum ${width}x${height}`));
  await pipeline.start("original");
  assert.deepEqual(calls, ["frame", "spectrum 1280x720"]);
  pipeline.setVisualizer(() => { throw new Error("test-only"); });
  assert.equal(pipeline.draw(), true);
  pipeline.setVisualizer(null);
  calls.length = 0;
  pipeline.draw();
  assert.deepEqual(calls, ["frame"]);
  pipeline.stop();
});

function setupModule({ performance = false } = {}) {
  const box = (checked) => ({ checked, disabled: false, listeners: {}, addEventListener(name, cb) { this.listeners[name] = cb; } });
  const el = { visualizer: box(false), ducking: box(true), note: { textContent: "" } };
  const timers = new Map();
  let next = 1;
  let now = 0;
  let perf = performance;
  const log = [];
  const mixer = {
    playing: true, level: 0, ducked: false,
    micLevel() { return this.level; },
    setDucked(value) { this.ducked = value; log.push(`ducked:${value}`); },
    analyser: () => ({ frequencyBinCount: 64, getByteFrequencyData(array) { array.fill(200); } }),
  };
  let live = null;
  const music = new MusicExtras(el, {
    now: () => now, performanceMode: () => perf,
    setInterval: (callback, delay) => { const id = next++; timers.set(id, { callback, delay }); return id; },
    clearInterval: (id) => timers.delete(id),
  });
  music.attach({
    ensureMixer: () => { log.push("ensureMixer"); return mixer; }, mixer: () => mixer,
    syncVideo: async () => { log.push(`syncVideo:${music.visualizer() ? "on" : "off"}`); },
    live: () => live, mixingSupported: () => true,
  });
  return {
    music, el, mixer, log, timers,
    setLive(value) { live = value; music.sync(); },
    setPerformance(value) { perf = value; music.sync(); },
    tick(ms) { now += ms; for (const timer of timers.values()) timer.callback(); },
  };
}

test("頁面模組：開頻譜時建立混音器並改經 canvas；沒開播或關閉時不畫", () => {
  const f = setupModule();
  assert.equal(f.music.visualizer(), null);
  f.setLive("s1");
  f.el.visualizer.checked = true;
  f.el.visualizer.listeners.change();
  assert.deepEqual(f.log.slice(0, 2), ["ensureMixer", "syncVideo:on"]);
  const draw = f.music.visualizer();
  const fills = [];
  draw({ fillRect: (...args) => fills.push(args) }, 1280, 720);
  assert.equal(fills.length, BAR_COUNT);
  f.el.visualizer.checked = false;
  f.el.visualizer.listeners.change();
  assert.equal(f.log.at(-1), "syncVideo:off");
});

test("頁面模組：直播中每 50 ms 判斷講話並壓低或恢復音樂；沒放音樂時不壓低", () => {
  const f = setupModule();
  assert.equal(f.timers.size, 0, "沒開播不跑");
  f.setLive("s1");
  assert.equal([...f.timers.values()][0].delay, DUCK_INTERVAL_MS);
  f.mixer.level = 0.2;
  f.tick(0);
  f.tick(DUCK_ATTACK_MS);
  assert.equal(f.mixer.ducked, true);
  f.mixer.level = 0;
  f.tick(100);
  f.tick(DUCK_RELEASE_MS);
  assert.equal(f.mixer.ducked, false);
  f.mixer.level = 0.2;
  f.mixer.playing = false;
  f.tick(DUCK_ATTACK_MS);
  f.tick(DUCK_ATTACK_MS);
  assert.equal(f.mixer.ducked, false, "沒放音樂不壓低");
  f.setLive(null);
  assert.equal(f.timers.size, 0, "停播停止");
});

test("頁面模組：演出模式由別的模組切換時，不必等頁面更新，下一個 tick 就更新勾選", () => {
  const f = setupModule();
  f.setLive("s1");
  const timer = [...f.timers.values()][0];
  f.music.performanceMode = () => true;
  timer.callback();
  assert.equal(f.el.ducking.checked, false);
  assert.match(f.el.note.textContent, /演出模式開啟中/);
});

test("頁面模組：演出模式時避讓預設關閉並說明；手動勾選後以手動為準；切換演出模式下一個 tick 就反映", () => {
  const f = setupModule({ performance: true });
  f.setLive("s1");
  assert.equal(f.el.ducking.checked, false);
  assert.match(f.el.note.textContent, /演出模式開啟中/);
  f.mixer.level = 0.3;
  f.tick(0);
  f.tick(DUCK_ATTACK_MS * 2);
  assert.equal(f.mixer.ducked, false, "演出模式不壓低伴奏");
  f.el.ducking.checked = true;
  f.el.ducking.listeners.change();
  assert.equal(f.el.note.textContent, "");
  f.tick(0);
  f.tick(DUCK_ATTACK_MS);
  assert.equal(f.mixer.ducked, true, "手動開啟後會壓低");
  f.el.ducking.checked = false;
  f.el.ducking.listeners.change();
  assert.equal(f.mixer.ducked, false, "手動關閉時立即恢復音量");

  const normal = setupModule();
  normal.setLive("s1");
  assert.equal(normal.el.ducking.checked, true, "一般模式預設開啟");
  normal.mixer.level = 0.3;
  normal.tick(0);
  normal.tick(DUCK_ATTACK_MS);
  assert.equal(normal.mixer.ducked, true);
  normal.setPerformance(true);
  assert.equal(normal.el.ducking.checked, false, "切到演出模式就關閉");
  assert.equal(normal.mixer.ducked, false, "並恢復音量");
});
