// 低延遲：濾鏡等經 canvas 的畫面跟著來源的新影格畫（requestVideoFrameCallback），計時器只在來源沒有新影格時補畫。
import test from "node:test";
import assert from "node:assert/strict";

import { FilterPipeline } from "../static/js/studio-effects.js";

function setup({ frames = true } = {}) {
  let now = 0;
  const draws = [];
  const context = {
    globalAlpha: 1, globalCompositeOperation: "source-over", filter: "none",
    drawImage: (source) => draws.push(source.name), fillRect() {}, save() {}, restore() {},
  };
  const canvas = { width: 0, height: 0, getContext: () => context,
    captureStream: () => ({ getVideoTracks: () => [{ stop() {} }], getTracks: () => [] }) };
  const video = (name) => {
    const element = { name, videoWidth: 1280, videoHeight: 720, callbacks: new Map(), cancelled: [], next: 0 };
    if (frames) {
      element.requestVideoFrameCallback = (callback) => { element.next += 1; element.callbacks.set(element.next, callback); return element.next; };
      element.cancelVideoFrameCallback = (id) => { element.cancelled.push(id); element.callbacks.delete(id); };
      // 模擬來源送來一格新畫面。
      element.present = () => { const pending = [...element.callbacks.values()]; element.callbacks.clear(); for (const callback of pending) callback(now, {}); };
    }
    return element;
  };
  const worker = { onmessage: null, interval: null, terminated: false, postMessage(ms) { this.interval = ms; }, terminate() { this.terminated = true; } };
  const camera = video("camera");
  const pipeline = new FilterPipeline(camera, canvas, { frameRate: 30, now: () => now, createWorker: () => ({ worker, url: null }) });
  return {
    pipeline, camera, video, draws, worker,
    advance(ms) { now += ms; },
    tick() { worker.onmessage?.(); },
  };
}

test("來源有新影格就馬上畫；計時器在同一段時間內不重複畫", async () => {
  const f = setup();
  await f.pipeline.start("grayscale");
  assert.deepEqual(f.draws, ["camera"], "第一格由計時器流程畫出");
  assert.equal(f.camera.callbacks.size, 1, "開始監看來源的影格");
  f.advance(10);
  f.camera.present();
  assert.equal(f.draws.length, 2, "新影格一到就畫");
  assert.equal(f.camera.callbacks.size, 1, "繼續等下一格");
  f.advance(20);
  f.tick();
  assert.equal(f.draws.length, 2, "剛畫過，計時器跳過");
  f.advance(10);
  f.camera.present();
  assert.equal(f.draws.length, 3);
  f.pipeline.stop();
});

test("來源沒有新影格（背景分頁、畫面靜止）時由計時器繼續畫", async () => {
  const f = setup();
  await f.pipeline.start("original");
  f.camera.present();
  const before = f.draws.length;
  f.advance(60);
  f.tick();
  assert.equal(f.draws.length, before + 1, "超過 1.5 格沒有新影格，計時器補畫");
  f.advance(34);
  f.tick();
  assert.equal(f.draws.length, before + 2);
  f.pipeline.stop();
});

test("換來源時改監看新的 <video>，舊來源的影格不再觸發；停止時取消監看", async () => {
  const f = setup();
  await f.pipeline.start("original");
  const screen = f.video("screen");
  const oldCallback = [...f.camera.callbacks.values()][0];
  f.pipeline.setSource(screen);
  assert.equal(f.camera.cancelled.length, 1, "取消舊來源的回呼");
  assert.equal(screen.callbacks.size, 1);
  const before = f.draws.length;
  oldCallback(0, {});
  assert.equal(f.draws.length, before, "舊來源遲到的回呼不畫");
  screen.present();
  assert.deepEqual(f.draws.slice(before), ["screen"]);
  f.pipeline.stop();
  assert.equal(screen.cancelled.length, 1, "停止時取消");
  assert.equal(f.worker.terminated, true);
});

test("來源不支援 requestVideoFrameCallback 時與原本相同：每次計時器都畫", async () => {
  const f = setup({ frames: false });
  await f.pipeline.start("original");
  const before = f.draws.length;
  for (let index = 0; index < 3; index += 1) {
    f.advance(33);
    f.tick();
  }
  assert.equal(f.draws.length, before + 3);
  f.pipeline.stop();
});
