/** 鏡頭調整（#86 的 B2）：只顯示鏡頭支援的項目、拖曳時套用、恢復預設、停播改回原本的設定。只用假的 DOM 與軌道。 */
import assert from "node:assert/strict";
import test from "node:test";

import { CameraAdjust, NOTES, manualControls, outputLabel, restorable, snap } from "../static/js/camera-adjust.js";

class FakeElement {
  constructor(props = {}) {
    Object.assign(this, { textContent: "", hidden: false, value: "", dataset: {} }, props);
    this.listeners = new Map();
  }
  addEventListener(name, listener) { this.listeners.set(name, listener); }
  fire(name) { return this.listeners.get(name)?.({ type: name }); }
}

function fakeTrack(capabilities = {}, settings = {}) {
  const applied = [];
  return {
    applied, current: { ...settings },
    getCapabilities: () => capabilities,
    getSettings() { return { ...this.current }; },
    async applyConstraints(constraints) {
      applied.push(constraints.advanced[0]);
      Object.assign(this.current, constraints.advanced[0]);
    },
  };
}

function setup(track) {
  const sliders = ["brightness", "exposure", "white-balance"].map((setting) => {
    const output = new FakeElement();
    const row = new FakeElement();
    const input = new FakeElement({ dataset: { setting } });
    input.parentElement = { querySelector: () => output };
    input.closest = () => row;
    Object.assign(input, { output, row });
    return input;
  });
  const timers = [];
  const el = { adjust: new FakeElement({ hidden: true }), note: new FakeElement(), reset: new FakeElement(), sliders };
  const adjust = new CameraAdjust(el, { setTimer: (callback) => { timers.push(callback); return timers.length; } });
  const state = { live: "stream-one", camera: track };
  adjust.attach({ live: () => state.live, camera: () => state.camera });
  const flushTimers = () => { while (timers.length) timers.shift()(); };
  return { adjust, el, sliders, state, flushTimers };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const CAPS = {
  brightness: { min: 0, max: 255, step: 1 },
  colorTemperature: { min: 2800, max: 6500, step: 100 }, whiteBalanceMode: ["continuous", "manual"],
};

test("只顯示鏡頭支援的項目；曝光時間要能切到手動才顯示", () => {
  assert.deepEqual(manualControls(CAPS).map((c) => c.id), ["brightness", "white-balance"]);
  assert.deepEqual(manualControls({ exposureCompensation: { min: -2, max: 2, step: 0.5 } }).map((c) => c.key), ["exposureCompensation"]);
  assert.deepEqual(manualControls({ exposureTime: { min: 1, max: 1000 }, exposureMode: ["continuous"] }), []);
  assert.deepEqual(manualControls({ exposureTime: { min: 1, max: 1000 }, exposureMode: ["continuous", "manual"] })[0].mode,
    ["exposureMode", "manual"]);
  assert.deepEqual(manualControls({ colorTemperature: { min: 2800, max: 6500 } }), [], "白平衡要能切到手動");
  assert.deepEqual(manualControls({ brightness: { min: 5, max: 5 } }), [], "範圍無效");
  assert.deepEqual(manualControls(null), []);
  assert.equal(snap(103, { min: 0, max: 255, step: 10 }), 100);
  assert.equal(snap(300, { min: 0, max: 255, step: 1 }), 255);
  assert.equal(outputLabel({ key: "colorTemperature" }, 3200), "3200 K");
  assert.equal(outputLabel({ key: "exposureCompensation" }, 0.5), "+0.5");
  assert.deepEqual(restorable({ brightness: 1, width: 1280, whiteBalanceMode: "continuous" }), { brightness: 1, whiteBalanceMode: "continuous" });
});

test("開播後顯示滑桿與目前值；拖曳時合併成一次套用；恢復預設改回開播時的設定", async () => {
  const track = fakeTrack(CAPS, { brightness: 128, colorTemperature: 4600, whiteBalanceMode: "continuous" });
  const { el, sliders, flushTimers } = setup(track);
  assert.equal(el.adjust.hidden, false);
  assert.equal(el.note.hidden, true);
  assert.equal(sliders[0].row.hidden, false);
  assert.equal(sliders[1].row.hidden, true, "沒有曝光設定：隱藏");
  assert.equal(sliders[2].value, "4600");
  assert.equal(sliders[2].output.textContent, "4600 K");
  sliders[2].value = "3150";
  sliders[2].fire("input");
  sliders[0].value = "150";
  sliders[0].fire("input");
  assert.equal(track.applied.length, 0, "等 100 ms 再一起套用");
  flushTimers();
  await flush();
  assert.deepEqual(track.applied, [{ colorTemperature: 3200, whiteBalanceMode: "manual", brightness: 150 }]);
  el.reset.fire("click");
  await flush();
  assert.deepEqual(track.applied.at(-1), { brightness: 128, colorTemperature: 4600, whiteBalanceMode: "continuous" });
});

test("停播時改過的設定改回原本；沒改過不動；沒開播或不支援時說明", async () => {
  const track = fakeTrack(CAPS, { brightness: 128 });
  const { adjust, el, sliders, state, flushTimers } = setup(track);
  sliders[0].value = "200";
  sliders[0].fire("input");
  flushTimers();
  await flush();
  adjust.stop();
  await flush();
  assert.deepEqual(track.applied.at(-1), { brightness: 128, whiteBalanceMode: "continuous" }, "原本是自動白平衡：改回自動");
  state.live = null;
  adjust.sync();
  adjust.render();
  assert.equal(el.note.textContent, NOTES.idle);
  assert.equal(el.adjust.hidden, true);

  const untouched = fakeTrack(CAPS, { brightness: 128 });
  const second = setup(untouched);
  second.adjust.stop();
  await flush();
  assert.equal(untouched.applied.length, 0);

  const none = setup(fakeTrack({}, {}));
  assert.equal(none.el.note.textContent, NOTES.unsupported);
  const screen = setup(null);
  assert.equal(screen.el.note.textContent, NOTES.noCamera);
});

test("換鏡頭（例如切換前後鏡頭）時重新讀能力", () => {
  const first = fakeTrack(CAPS, { brightness: 128 });
  const { adjust, sliders, state } = setup(first);
  assert.equal(sliders[0].row.hidden, false);
  state.camera = fakeTrack({ exposureCompensation: { min: -2, max: 2, step: 0.5 } }, { exposureCompensation: 0 });
  adjust.sync();
  assert.equal(sliders[0].row.hidden, true);
  assert.equal(sliders[1].row.hidden, false);
  assert.equal(sliders[1].output.textContent, "0");
});
