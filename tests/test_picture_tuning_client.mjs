/** 自動畫面加強與鏡頭調整（#86）：亮度統計、判斷與遲滯、鏡頭設定的閉迴路、畫面處理、負載暫停、滑桿。
 * 只用假的 DOM、軌道與 PipeLine，不開瀏覽器。 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  DENOISE_GAIN, DIM_MEAN, ENHANCE_KEY, LOAD_SECONDS, PictureTuning, SHARPEN_FILTER_ID, START_SAMPLES, STATUS, STOP_SAMPLES,
  enhanceSettings, hardwareControls, hardwareTargets, loadEnhance, lumaStats, manualControls, needsEnhance, plan, smooth,
  stepHardware, storeEnhance,
} from "../static/js/picture-tuning.js";
import { FilterPipeline } from "../static/js/studio-effects.js";

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return { getItem: (key) => data.get(key) ?? null, setItem: (key, value) => { data.set(key, value); }, data };
}
const blocked = { getItem() { throw new Error("blocked"); }, setItem() { throw new Error("blocked"); } };

function pixels(values) {
  const data = new Uint8ClampedArray(values.length * 4);
  values.forEach((value, index) => { data.set([value, value, value, 255], index * 4); });
  return data;
}
const flat = (value, count = 100) => pixels(Array(count).fill(value));

class FakeElement {
  constructor(props = {}) {
    Object.assign(this, { textContent: "", hidden: false, checked: false, value: "", dataset: {} }, props);
    this.listeners = new Map();
  }
  addEventListener(name, listener) { this.listeners.set(name, listener); }
  fire(name) { this.listeners.get(name)?.({ type: name }); }
}

function fakeTrack(capabilities = {}, settings = {}) {
  const applied = [];
  return {
    applied, current: { ...settings },
    getCapabilities: () => capabilities,
    getSettings() { return { ...this.current }; },
    async applyConstraints(constraints) {
      applied.push(constraints);
      Object.assign(this.current, constraints.advanced?.[0] ?? constraints);
    },
  };
}

function setup({ track = fakeTrack(), stats = { mean: 120, p5: 20, p95: 230, spread: 210 }, fps = 30, canProcess = true,
  storage = memoryStorage(), elements } = {}) {
  const timers = [];
  const calls = [];
  const state = { live: "stream-one", camera: track, cameraSource: true, fps, stats, pipelineStats: { drawn: 0, dropped: 0 } };
  const toggle = new FakeElement({ checked: true });
  const el = elements ?? { toggle, status: new FakeElement(), adjust: new FakeElement({ hidden: true }), adjustNote: new FakeElement() };
  const picture = new PictureTuning(el, {
    storage: () => storage,
    sampler: () => state.stats,
    setTimer: (callback, ms) => { timers.push({ callback, ms }); return timers.length; },
    clearTimer: (id) => { timers[id - 1].cleared = true; },
    pressure: null,
    sharpenAvailable: true,
    canProcess,
  });
  picture.attach({
    live: () => state.live,
    camera: () => state.camera,
    preview: () => ({ videoWidth: 1280 }),
    cameraSource: () => state.cameraSource,
    fps: () => state.fps,
    syncVideo: async () => { calls.push(["syncVideo", picture.softwareFilter()]); },
    setEnhance: (filter) => { calls.push(["setEnhance", filter]); },
    pipelineStats: () => state.pipelineStats,
  });
  const tick = (times = 1) => { for (let i = 0; i < times; i += 1) picture.tick(); };
  return { picture, state, calls, timers, tick, el, storage };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

test("開關記在瀏覽器：預設開；讀寫失敗時照常（預設開）", () => {
  assert.equal(loadEnhance(() => memoryStorage()), true);
  assert.equal(loadEnhance(() => memoryStorage({ [ENHANCE_KEY]: "off" })), false);
  assert.equal(loadEnhance(() => blocked), true);
  assert.doesNotThrow(() => storeEnhance(false, () => blocked));
  const storage = memoryStorage();
  const { picture, el } = setup({ storage });
  el.toggle.checked = false;
  el.toggle.fire("change");
  assert.equal(picture.enabled, false);
  assert.equal(storage.data.get(ENHANCE_KEY), "off");
  assert.equal(el.status.textContent, STATUS.off);
});

test("亮度統計：平均、百分位與對比", () => {
  const stats = lumaStats(pixels([...Array(50).fill(20), ...Array(50).fill(220)]));
  assert.equal(Math.round(stats.mean), 120);
  assert.equal(stats.p5, 20);
  assert.equal(stats.p95, 220);
  assert.equal(stats.spread, 200);
  assert.equal(lumaStats(new Uint8ClampedArray(0)), null);
  // 彩色：Y = 0.299R + 0.587G + 0.114B
  assert.equal(Math.round(lumaStats(new Uint8ClampedArray([255, 0, 0, 255])).mean), 76);
});

test("判斷：正常不動；偏暗調亮（很暗改降噪）；平淡加對比；上限", () => {
  assert.equal(needsEnhance(plan({ mean: 120, p5: 20, p95: 230, spread: 210 })), false);
  const dim = plan({ mean: 80, p5: 20, p95: 200, spread: 180 });
  assert.ok(dim.brightness > 1.4 && dim.brightness <= 1.6);
  assert.equal(dim.denoise, true, `調亮 ${dim.brightness} 倍 ≥ ${DENOISE_GAIN}：降噪`);
  assert.equal(dim.sharpen, false);
  const slightlyDim = plan({ mean: 88, p5: 20, p95: 200, spread: 180 });
  assert.ok(slightlyDim.brightness > 1.04 && slightlyDim.brightness < DENOISE_GAIN);
  assert.equal(slightlyDim.sharpen, true, "稍暗時略為銳利化");
  const flatPlan = plan({ mean: 120, p5: 80, p95: 160, spread: 80 });
  assert.equal(flatPlan.brightness, 1);
  assert.equal(flatPlan.contrast, 1.3, "對比上限 1.3");
  assert.equal(plan({ mean: 5, p5: 0, p95: 10, spread: 10 }).brightness, 1.6, "亮度上限 1.6");
  assert.equal(plan(null).brightness, 1);
  assert.deepEqual(smooth({ brightness: 1, contrast: 1 }, { brightness: 1.5, contrast: 1.2, sharpen: true, denoise: false }, 0.4),
    { brightness: 1.2, contrast: 1.08, sharpen: true, denoise: false });
});

test("畫面處理的參數：銳利化在前、亮度對比在後；降噪另外做（不用 blur）；不需要時 null", () => {
  assert.equal(enhanceSettings({ brightness: 1, contrast: 1 }), null);
  assert.deepEqual(enhanceSettings({ brightness: 1.5, contrast: 1, denoise: true }), { filter: "brightness(1.5)", denoise: true });
  assert.deepEqual(enhanceSettings({ brightness: 1.1, contrast: 1.2, sharpen: true }, { sharpenAvailable: true }),
    { filter: `url(#${SHARPEN_FILTER_ID}) brightness(1.1) contrast(1.2)`, denoise: false });
  assert.deepEqual(enhanceSettings({ brightness: 1.1, contrast: 1, sharpen: true }, { sharpenAvailable: false }),
    { filter: "brightness(1.1)", denoise: false }, "沒有 SVG 濾鏡時只調亮度與對比");
  assert.ok(!JSON.stringify(enhanceSettings({ brightness: 1.6, contrast: 1.3, denoise: true })).includes("blur"));
});

test("FilterPipeline：加強加在濾鏡之前，下一格就套用；統計送出與丟掉的格數", () => {
  const filters = [];
  const context = {
    filter: "none", globalCompositeOperation: "source-over", globalAlpha: 1,
    drawImage() { filters.push(this.filter); }, fillRect() {}, save() {}, restore() {},
  };
  const pipeline = new FilterPipeline({ videoWidth: 1280, videoHeight: 720 }, { width: 0, height: 0 });
  Object.assign(pipeline, { context, contextFilter: true });
  pipeline.setFilter("grayscale");
  pipeline.setEnhance("brightness(1.3)");
  pipeline.draw();
  assert.equal(filters.at(-1), "brightness(1.3) grayscale(1)");
  // 降噪：主畫面畫完後，把畫面縮成一半再疊回（drawImage 多兩次），不用 blur。
  const draws = filters.length;
  const scratch = { width: 0, height: 0, getContext: () => ({ drawImage() {}, clearRect() {} }) };
  pipeline.createScratch = () => scratch;
  pipeline.setEnhance({ filter: "brightness(1.5)", denoise: true });
  pipeline.draw();
  assert.equal(filters[draws], "brightness(1.5) grayscale(1)");
  assert.ok(filters.length >= draws + 2, "降噪多畫一次");
  assert.ok(!filters.some((value) => /blur/.test(value)));
  pipeline.setFilter("original");
  pipeline.setEnhance("brightness(1.3)");
  pipeline.draw();
  assert.equal(filters.at(-1), "brightness(1.3)");
  pipeline.setEnhance(null);
  pipeline.draw();
  assert.equal(filters.at(-1), "none");
  // 輸出佇列滿了就丟格並計數。
  pipeline.writer = { desiredSize: 0, write: async () => {} };
  pipeline.relay = { VideoFrame: class {} };
  pipeline.emit();
  pipeline.writer.desiredSize = 1;
  pipeline.emit();
  assert.deepEqual(pipeline.stats, { drawn: 2, dropped: 1 });
});

test("鏡頭不支援設定時：偏暗連續 3 次才開始畫面處理、正常連續 6 次才停止", async () => {
  const { picture, state, calls, tick, el, timers } = setup();
  assert.equal(timers[0].ms, 1000, "每秒檢查一次");
  tick(2);
  assert.equal(picture.softwareFilter(), null);
  assert.equal(el.status.textContent, STATUS.fine);
  state.stats = { mean: 80, p5: 10, p95: 200, spread: 190 };
  tick(START_SAMPLES - 1);
  assert.equal(picture.software, false, "還沒連續夠多次");
  tick(1);
  assert.equal(picture.software, true);
  assert.deepEqual(calls[0][0], "syncVideo", "開始處理時重新決定送出的影像（改經畫面處理）");
  assert.match(calls[0][1].filter, /^brightness\(1\.\d+\)$/);
  assert.equal(calls[0][1].denoise, true);
  assert.equal(el.status.textContent, STATUS.softwareDenoise);
  tick(1);
  assert.equal(calls.at(-1)[0], "setEnhance", "之後只改參數，不換軌");
  state.stats = { mean: 120, p5: 20, p95: 230, spread: 210 };
  tick(STOP_SAMPLES - 1);
  assert.equal(picture.software, true);
  tick(1);
  assert.equal(picture.software, false);
  assert.deepEqual(calls.at(-1), ["syncVideo", null], "停止時換回原始鏡頭");
  assert.equal(el.status.textContent, STATUS.fine);
});

test("超低延遲（60 fps）、瀏覽器不支援 ctx.filter、送螢幕時：不做畫面處理並說明", () => {
  const dim = { mean: 70, p5: 10, p95: 180, spread: 170 };
  const ultra = setup({ fps: 60, stats: dim });
  ultra.tick(START_SAMPLES + 2);
  assert.equal(ultra.picture.software, false);
  assert.equal(ultra.el.status.textContent, STATUS.ultra);
  const noFilter = setup({ canProcess: false, stats: dim });
  noFilter.tick(START_SAMPLES + 2);
  assert.equal(noFilter.picture.software, false);
  assert.equal(noFilter.el.status.textContent, STATUS.unsupported);
  const screen = setup({ stats: dim });
  screen.state.cameraSource = false;
  screen.tick(START_SAMPLES + 2);
  assert.equal(screen.picture.software, false);
  assert.equal(screen.el.status.textContent, STATUS.screen);
  // 處理中切到超低延遲：立刻停止。
  const switching = setup({ stats: dim });
  switching.tick(START_SAMPLES);
  assert.equal(switching.picture.software, true);
  switching.state.fps = 60;
  switching.tick(1);
  assert.equal(switching.picture.software, false);
});

test("負載太高（掉格超過 20% 連續 5 秒）：暫停畫面處理、說明，這一場不再自動開啟", () => {
  const { picture, state, tick, el } = setup({ stats: { mean: 70, p5: 10, p95: 180, spread: 170 } });
  tick(START_SAMPLES);
  assert.equal(picture.software, true);
  for (let second = 0; second < LOAD_SECONDS; second += 1) {
    state.pipelineStats = { drawn: state.pipelineStats.drawn + 30, dropped: state.pipelineStats.dropped + 10 };
    tick(1);
  }
  assert.equal(picture.software, false);
  assert.equal(picture.loadPaused, true);
  assert.equal(el.status.textContent, STATUS.load);
  tick(START_SAMPLES + 2);
  assert.equal(picture.software, false, "這一場不再自動開啟");
});

test("CPU 壓力 serious 連續 5 秒也會暫停", () => {
  const { picture, tick } = setup({ stats: { mean: 70, p5: 10, p95: 180, spread: 170 } });
  tick(START_SAMPLES);
  picture.pressureState = "serious";
  tick(LOAD_SECONDS);
  assert.equal(picture.loadPaused, true);
});

test("鏡頭支援亮度：直接調鏡頭（不經畫面處理），一小步一小步調；停播時改回原本的值", async () => {
  const track = fakeTrack(
    { brightness: { min: 0, max: 255, step: 1 }, contrast: { min: 0, max: 100, step: 1 }, sharpness: { min: 0, max: 10, step: 1 } },
    { brightness: 128, contrast: 50, sharpness: 3 },
  );
  const { picture, state, tick, el, calls } = setup({ track, stats: { mean: 70, p5: 10, p95: 180, spread: 170 } });
  tick(1);
  await flush();
  assert.equal(picture.softwareFilter(), null, "鏡頭能調時不經畫面處理");
  assert.equal(calls.length, 0);
  const first = track.applied.at(-1).advanced[0];
  assert.ok(first.brightness > 128 && first.brightness <= 128 + 0.08 * 255 + 1, `一小步：${first.brightness}`);
  assert.equal(el.status.textContent, STATUS.hardware);
  tick(5);
  await flush();
  assert.ok(track.applied.at(-1).advanced[0].brightness > first.brightness, "還是暗就繼續調亮");
  // 調到亮度正常就不再改。
  state.stats = { mean: 115, p5: 20, p95: 220, spread: 200 };
  const count = track.applied.length;
  tick(2);
  assert.equal(track.applied.length, count);
  picture.stop();
  await flush();
  assert.deepEqual(track.applied.at(-1).advanced[0], { brightness: 128, contrast: 50, sharpness: 3 }, "停播時改回開播時的值");
});

test("鏡頭設定的計算：沒有亮度改用曝光補償；不超出範圍、對齊 step", () => {
  assert.equal(hardwareControls({ contrast: { min: 0, max: 10 } }), null, "只有對比不算（不能調亮）");
  const controls = hardwareControls({ exposureCompensation: { min: -2, max: 2, step: 0.5 } });
  assert.deepEqual(Object.keys(controls), ["exposureCompensation"]);
  assert.deepEqual(hardwareTargets(controls, { exposureCompensation: 0 }, { light: 0.2, contrast: 0 }), { exposureCompensation: 1 });
  const capped = hardwareTargets({ brightness: { min: 0, max: 100, step: 10 } }, { brightness: 90 }, { light: 0.4, contrast: 0 });
  assert.deepEqual(capped, { brightness: 100 });
  assert.deepEqual(stepHardware({ light: 0.4, contrast: 0.25 }, { mean: 20, spread: 20 }), { light: 0.4, contrast: 0.25 }, "偏移量有上限");
  assert.deepEqual(stepHardware({ light: 0.1, contrast: 0 }, { mean: 200, spread: 200 }).light, 0.02, "太亮時往回調");
  assert.ok(DIM_MEAN < 118);
});

test("鏡頭調整滑桿：只顯示支援的項目；拖曳時套用並暫停自動調鏡頭；恢復預設", async () => {
  const sliders = ["brightness", "exposure", "white-balance"].map((setting) => {
    const output = new FakeElement();
    const row = new FakeElement();
    const input = new FakeElement({ dataset: { setting } });
    input.parentElement = { querySelector: () => output };
    input.closest = () => row;
    input.output = output;
    input.row = row;
    return input;
  });
  const elements = { toggle: new FakeElement({ checked: true }), status: new FakeElement(), adjust: new FakeElement({ hidden: true }),
    adjustNote: new FakeElement(), reset: new FakeElement(), sliders };
  const track = fakeTrack(
    { brightness: { min: 0, max: 255, step: 1 }, colorTemperature: { min: 2800, max: 6500, step: 100 },
      whiteBalanceMode: ["continuous", "manual"] },
    { brightness: 128, colorTemperature: 4600, whiteBalanceMode: "continuous" },
  );
  const { picture, tick } = setup({ track, elements, stats: { mean: 70, p5: 10, p95: 180, spread: 170 } });
  picture.sync();
  assert.equal(elements.adjust.hidden, false);
  assert.equal(sliders[0].row.hidden, false);
  assert.equal(sliders[1].row.hidden, true, "沒有曝光設定：隱藏");
  assert.equal(sliders[2].row.hidden, false);
  assert.equal(sliders[2].min, "2800");
  assert.equal(sliders[2].value, "4600");
  assert.equal(sliders[2].output.textContent, "4600 K");

  sliders[2].value = "3200";
  sliders[2].fire("input");
  await new Promise((resolve) => setTimeout(resolve, 130));
  assert.deepEqual(track.applied.at(-1).advanced[0], { colorTemperature: 3200, whiteBalanceMode: "manual" });
  assert.equal(picture.manual, true);
  assert.equal(elements.status.textContent, STATUS.hardwareManual);
  const count = track.applied.length;
  tick(3);
  await flush();
  assert.equal(track.applied.length, count, "手動之後自動加強不再改鏡頭");

  elements.reset.fire("click");
  await flush();
  assert.deepEqual(track.applied.at(-1).advanced[0], { brightness: 128, colorTemperature: 4600, whiteBalanceMode: "continuous" });
  assert.equal(picture.manual, false);
});

test("鏡頭沒有任何可調項目：說明；沒開播時提示開播後可以調整", () => {
  const { picture, el, state } = setup({ track: fakeTrack({}, {}) });
  picture.sync();
  assert.equal(el.adjust.hidden, true);
  assert.match(el.adjustNote.textContent, /沒有提供亮度、曝光、白平衡/);
  state.live = null;
  picture.stop();
  picture.sync();
  assert.match(el.adjustNote.textContent, /開播後可以調整/);
  assert.deepEqual(manualControls({ exposureTime: { min: 1, max: 1000 }, exposureMode: ["continuous"] }), [],
    "曝光時間要能切到手動才顯示");
});
