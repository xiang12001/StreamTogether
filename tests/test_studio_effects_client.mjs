/** 直播效果元件測試：假的 canvas、Worker、Web Audio 與計時器，不開啟瀏覽器、鏡頭或麥克風。 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  FILTERS, ORIGINAL_FILTER, findFilter, frameIntervalMs, FrameTicker, FilterPipeline,
  AudioMixer, audioMixingSupported, clampVolume, DEFAULT_MUSIC_VOLUME,
} from "../static/js/studio-effects.js";

// 替換全域計時器，結束後還原；本體可為 async。
async function withFakeTimers(body) {
  const timers = new Map();
  let timerId = 0;
  const saved = ["setTimeout", "clearTimeout"].map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
  const install = (name, value) => Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  install("setTimeout", (callback, delay) => { timers.set(++timerId, { callback, delay }); return timerId; });
  install("clearTimeout", (id) => timers.delete(id));
  // 依序觸發目前排定的計時器一次（模擬經過一個影格）。
  const tick = () => {
    for (const [id, timer] of [...timers]) {
      timers.delete(id);
      timer.callback();
    }
  };
  try {
    return await body({ timers, tick });
  } finally {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  }
}

function makeTrack(kind) {
  return { kind, enabled: true, stopCount: 0, stop() { this.stopCount += 1; } };
}

function makeCanvas({ captureStream = true, filter = true, context = true } = {}) {
  const ctx = {
    filter: "none", globalCompositeOperation: "source-over", fillStyle: "", draws: [], fills: [],
    drawImage(source, x, y, width, height) {
      if (this.throwOnDraw) throw new Error("test-only draw failure");
      this.draws.push({ source, filter: this.filter, operation: this.globalCompositeOperation, x, y, width, height });
    },
    fillRect(x, y, width, height) {
      this.fills.push({ filter: this.filter, operation: this.globalCompositeOperation, style: this.fillStyle, width, height });
    },
  };
  if (!filter) delete ctx.filter;
  const canvas = { width: 300, height: 150, ctx, captures: [], getContext: (type) => (context && type === "2d" ? ctx : null) };
  if (captureStream) {
    canvas.captureStream = (frameRate) => {
      const track = makeTrack("video");
      canvas.captures.push({ frameRate, track });
      return { getVideoTracks: () => [track], getTracks: () => [track] };
    };
  }
  return canvas;
}

const noWorker = () => null;

test("FILTERS 依序提供六種濾鏡，未知代號（含原型鍵）一律拒絕", () => {
  assert.deepEqual(FILTERS.map((item) => item.code), ["original", "grayscale", "vintage", "warm", "cool", "contrast"]);
  assert.deepEqual(FILTERS.map((item) => item.label), ["原始", "黑白", "復古", "暖色", "冷色", "高對比"]);
  assert.equal(ORIGINAL_FILTER, "original");
  assert.equal(findFilter("original").filter, null, "原始不經過 canvas");
  assert.equal(findFilter("grayscale").filter, "grayscale(1)");
  assert.ok(findFilter("warm").tint && findFilter("cool").tint, "冷暖色調以疊色處理");
  for (const invalid of ["sepia", "__proto__", "constructor", "", null, undefined, 1]) assert.equal(findFilter(invalid), null);
  assert.ok(Object.isFrozen(FILTERS) && FILTERS.every(Object.isFrozen), "定義不可被頁面修改");
});

test("frameIntervalMs 依鏡頭影格率計算，缺值或不合理時用 30 fps，最高 60 fps", () => {
  assert.equal(frameIntervalMs(30), 33);
  assert.equal(frameIntervalMs(24), 42);
  assert.equal(frameIntervalMs(120), 17);
  for (const invalid of [undefined, null, 0, -5, "abc", Number.NaN]) assert.equal(frameIntervalMs(invalid), 33);
});

test("FrameTicker 有 Worker 時由 Worker 定時通知，停止時 terminate；沒有 Worker 時改用串接 setTimeout", async () => {
  const messages = [];
  const worker = {
    onmessage: null, terminated: 0,
    postMessage(value) { messages.push(value); },
    terminate() { this.terminated += 1; },
  };
  let calls = 0;
  const ticker = new FrameTicker(() => { calls += 1; }, 33, { createWorker: () => ({ worker, url: null }) });
  ticker.start();
  assert.deepEqual(messages, [33], "把間隔交給 Worker");
  worker.onmessage();
  worker.onmessage();
  assert.equal(calls, 2);
  ticker.stop();
  assert.equal(worker.terminated, 1);
  assert.equal(worker.onmessage, null);

  await withFakeTimers(({ timers, tick }) => {
    let fallbackCalls = 0;
    const fallback = new FrameTicker(() => { fallbackCalls += 1; }, 40, { createWorker: noWorker });
    fallback.start();
    fallback.start();
    assert.equal(timers.size, 1, "重複 start 不會多排計時器");
    assert.equal([...timers.values()][0].delay, 40);
    tick();
    tick();
    assert.equal(fallbackCalls, 2);
    assert.equal(timers.size, 1, "每次只排下一格");
    fallback.stop();
    assert.equal(timers.size, 0);
  });
});

test("FilterPipeline 讓 canvas 尺寸等於鏡頭（不是預設 300×150），第一格畫好才交出輸出軌", async () => {
  await withFakeTimers(async ({ timers, tick }) => {
    const source = { videoWidth: 1280, videoHeight: 720 };
    const canvas = makeCanvas();
    const resizes = [];
    const pipeline = new FilterPipeline(source, canvas, {
      frameRate: 30, createWorker: noWorker, onResize: (size) => resizes.push(size),
    });
    const track = await pipeline.start("grayscale");
    assert.equal(track, canvas.captures[0].track);
    assert.equal(canvas.captures[0].frameRate, 30);
    assert.equal(track.contentHint, "motion");
    assert.equal(canvas.width, 1280);
    assert.equal(canvas.height, 720);
    assert.deepEqual(resizes, [{ width: 1280, height: 720 }]);
    assert.deepEqual(canvas.ctx.draws.map(({ filter, width, height }) => ({ filter, width, height })), [
      { filter: "grayscale(1)", width: 1280, height: 720 },
    ]);
    assert.equal(canvas.ctx.draws[0].source, source, "從原始鏡頭畫面繪製");
    assert.equal(timers.size, 1);
    assert.equal([...timers.values()][0].delay, 33);

    // 切換濾鏡只改繪製參數，沿用同一條輸出軌。
    pipeline.setFilter("warm");
    tick();
    assert.equal(canvas.captures.length, 1);
    assert.equal(canvas.ctx.draws.at(-1).filter, "saturate(1.15)");
    assert.deepEqual(canvas.ctx.fills.at(-1), {
      filter: "none", operation: "soft-light", style: findFilter("warm").tint, width: 1280, height: 720,
    });
    assert.equal(canvas.ctx.globalCompositeOperation, "source-over", "疊色後恢復一般合成");
    pipeline.setFilter("contrast");
    tick();
    assert.equal(canvas.ctx.draws.at(-1).filter, "contrast(1.45) saturate(1.15)");
    assert.equal(canvas.ctx.fills.length, 1, "沒有色調的濾鏡不疊色");
    assert.throws(() => pipeline.setFilter("__proto__"), /未知的濾鏡/);

    // 鏡頭解析度改變（例如裝置重新協商）時 canvas 跟著改。
    source.videoWidth = 640;
    source.videoHeight = 480;
    tick();
    assert.equal(canvas.width, 640);
    assert.equal(canvas.height, 480);
    assert.deepEqual(resizes.at(-1), { width: 640, height: 480 });

    pipeline.stop();
    assert.equal(track.stopCount, 1);
    assert.equal(timers.size, 0);
    const draws = canvas.ctx.draws.length;
    assert.equal(pipeline.draw(), false, "停止後不再繪製");
    assert.equal(canvas.ctx.draws.length, draws);
  });
});

test("FilterPipeline 等鏡頭出現畫面再交出軌道；等太久或被停止時回報失敗並清除計時器", async () => {
  await withFakeTimers(async ({ timers, tick }) => {
    const source = { videoWidth: 0, videoHeight: 0 };
    const canvas = makeCanvas();
    const pipeline = new FilterPipeline(source, canvas, { createWorker: noWorker });
    let resolved = null;
    const starting = pipeline.start("vintage").then((track) => { resolved = track; });
    tick();
    await Promise.resolve();
    assert.equal(resolved, null, "還沒有畫面時不交出軌道");
    assert.equal(canvas.ctx.draws.length, 0);
    source.videoWidth = 1280;
    source.videoHeight = 720;
    tick();
    await starting;
    assert.equal(resolved, canvas.captures[0].track);
    pipeline.stop();

    const never = new FilterPipeline({ videoWidth: 0, videoHeight: 0 }, makeCanvas(), { createWorker: noWorker });
    const waiting = never.start("grayscale", { firstFrameTimeoutMs: 99 });
    tick();
    tick();
    await assert.rejects(waiting, (failure) => failure.code === "NO_FRAME");
    assert.equal(timers.size, 0);
    assert.equal(never.track.stopCount, 1);

    const cancelled = new FilterPipeline({ videoWidth: 0, videoHeight: 0 }, makeCanvas(), { createWorker: noWorker });
    const pending = cancelled.start("grayscale");
    cancelled.stop();
    await assert.rejects(pending, (failure) => failure.code === "CANCELLED");
    assert.equal(timers.size, 0);
  });
});

test("FilterPipeline 在不支援 captureStream、2D context 或 ctx.filter 時回報 UNSUPPORTED", async () => {
  await withFakeTimers(async ({ timers }) => {
    const source = { videoWidth: 1280, videoHeight: 720 };
    for (const options of [{ captureStream: false }, { context: false }, { filter: false }]) {
      const canvas = makeCanvas(options);
      const pipeline = new FilterPipeline(source, canvas, { createWorker: noWorker });
      await assert.rejects(pipeline.start("grayscale"), (failure) => failure.code === "UNSUPPORTED", JSON.stringify(options));
      assert.equal(canvas.ctx.draws.length, 0);
    }
    const noTrack = makeCanvas();
    noTrack.captureStream = () => ({ getVideoTracks: () => [], getTracks: () => [] });
    await assert.rejects(new FilterPipeline(source, noTrack, { createWorker: noWorker }).start("grayscale"),
      (failure) => failure.code === "UNSUPPORTED");
    await assert.rejects(new FilterPipeline(source, makeCanvas(), { createWorker: noWorker }).start("unknown"),
      (failure) => failure.code === "INVALID_FILTER");
    assert.equal(timers.size, 0);
  });
});

test("FilterPipeline 單一格繪製失敗只略過，下一格照常", async () => {
  await withFakeTimers(async ({ tick }) => {
    const canvas = makeCanvas();
    const pipeline = new FilterPipeline({ videoWidth: 1280, videoHeight: 720 }, canvas, { createWorker: noWorker });
    await pipeline.start("grayscale");
    canvas.ctx.throwOnDraw = true;
    tick();
    canvas.ctx.throwOnDraw = false;
    tick();
    assert.equal(canvas.ctx.draws.length, 2);
    pipeline.stop();
  });
});

// ===== 背景音樂 =====
function node(kind, extra = {}) {
  return {
    kind, outputs: [], disconnectCount: 0,
    connect(target) { this.outputs.push(target); return target; },
    disconnect() { this.outputs = []; this.disconnectCount += 1; },
    ...extra,
  };
}

function audioFakes({ failSource = false } = {}) {
  const contexts = [];
  const elements = [];
  class FakeAudioContext {
    constructor() {
      this.state = "suspended";
      this.currentTime = 0;
      this.resumeCount = 0;
      this.closeCount = 0;
      this.destination = node("speakers");
      this.created = [];
      contexts.push(this);
    }
    add(value) { this.created.push(value); return value; }
    createGain() { return this.add(node("gain", { gain: { value: 1 } })); }
    createMediaStreamDestination() {
      const track = makeTrack("audio");
      return this.add(node("mix", { stream: { getAudioTracks: () => [track] }, track }));
    }
    createMediaStreamSource(stream) {
      if (failSource) throw Object.assign(new Error("test-only no audio track"), { name: "InvalidStateError" });
      return this.add(node("microphone", { stream }));
    }
    createMediaElementSource(element) { return this.add(node("music", { element })); }
    async resume() { this.resumeCount += 1; this.state = "running"; }
    async close() { this.closeCount += 1; this.state = "closed"; }
  }
  const createAudio = () => {
    const element = {
      paused: true, src: "", loop: false, playCount: 0, loadCount: 0, rejectPlay: null,
      async play() {
        this.playCount += 1;
        if (this.rejectPlay) throw this.rejectPlay;
        this.paused = false;
        this.onplay?.();
      },
      pause() { this.paused = true; this.onpause?.(); },
      removeAttribute(name) { if (name === "src") this.src = ""; },
      load() { this.loadCount += 1; },
    };
    elements.push(element);
    return element;
  };
  return { contexts, elements, AudioContextClass: FakeAudioContext, createAudio };
}

function graph(context) {
  const [mix, micGain, musicGain, monitorGain, microphone] = context.created;
  return { mix, micGain, musicGain, monitorGain, microphone };
}

test("AudioMixer 把麥克風與音樂接到同一條混音軌，本機監聽只接音樂且預設關閉", () => {
  const fakes = audioFakes();
  const micStream = { id: "test-only-mic" };
  const mixer = new AudioMixer(micStream, { ...fakes });
  const [context] = fakes.contexts;
  const { mix, micGain, musicGain, monitorGain, microphone } = graph(context);
  assert.equal(microphone.stream, micStream);
  assert.deepEqual(microphone.outputs, [micGain]);
  assert.deepEqual(micGain.outputs, [mix]);
  assert.deepEqual(musicGain.outputs, [mix, monitorGain]);
  assert.deepEqual(monitorGain.outputs, [context.destination], "監聽只接本機喇叭");
  assert.equal(mixer.track, mix.track);
  assert.equal(micGain.gain.value, 1);
  assert.equal(musicGain.gain.value, DEFAULT_MUSIC_VOLUME);
  assert.equal(monitorGain.gain.value, 0, "預設不在本機播放");
  mixer.setMonitor(true);
  assert.equal(monitorGain.gain.value, 1);
  mixer.setMicVolume(0.25);
  mixer.setMusicVolume(2);
  assert.equal(micGain.gain.value, 0.25);
  assert.equal(musicGain.gain.value, 1, "音量限制在 0～1");
  mixer.setMusicVolume(-1);
  assert.equal(musicGain.gain.value, 0);
  mixer.close();
});

test("AudioMixer 播放前恢復 AudioContext，循環播放；換檔時停止並中斷舊音樂", async () => {
  const fakes = audioFakes();
  const states = [];
  const mixer = new AudioMixer({}, { ...fakes, onMusicState: () => states.push(mixer.playing) });
  const [context] = fakes.contexts;
  assert.equal(await mixer.play(), false, "沒有音樂時不播放");
  mixer.setMusic("blob:test-only-one");
  const [first] = fakes.elements;
  assert.equal(first.src, "blob:test-only-one");
  assert.equal(first.loop, true);
  const firstSource = context.created.find((item) => item.kind === "music");
  assert.deepEqual(firstSource.outputs, [graph(context).musicGain]);
  assert.equal(await mixer.play(), true);
  assert.equal(context.resumeCount, 1);
  assert.equal(mixer.playing, true);
  mixer.pause();
  assert.equal(mixer.playing, false);
  assert.deepEqual(states, [true, false], "播放狀態變化通知頁面");
  await mixer.play();
  assert.equal(context.resumeCount, 1, "已在執行時不重複 resume");
  mixer.setMusic("blob:test-only-two");
  assert.equal(first.paused, true);
  assert.equal(first.src, "", "釋放舊音檔");
  assert.equal(firstSource.disconnectCount, 1);
  assert.equal(mixer.playing, false, "換檔後等主播再按播放");
  assert.equal(first.onplay, null, "舊元素的事件不再通知");
  assert.deepEqual(states, [true, false, true], "換檔時的暫停不觸發通知");
  const second = fakes.elements[1];
  second.rejectPlay = Object.assign(new Error("test-only unsupported format"), { name: "NotSupportedError" });
  await assert.rejects(mixer.play(), /unsupported format/);
  mixer.close();
});

test("AudioMixer close 停止音樂與混音軌並關閉 AudioContext；重複 close 無副作用", async () => {
  const fakes = audioFakes();
  const mixer = new AudioMixer({}, { ...fakes });
  mixer.setMusic("blob:test-only");
  await mixer.play();
  const [context] = fakes.contexts;
  const [element] = fakes.elements;
  const { micGain, musicGain, monitorGain, microphone } = graph(context);
  mixer.close();
  mixer.close();
  assert.equal(element.paused, true);
  assert.equal(mixer.track.stopCount, 1);
  assert.equal(context.closeCount, 1);
  for (const item of [micGain, musicGain, monitorGain, microphone]) assert.ok(item.disconnectCount >= 1);
  assert.equal(await mixer.play(), false, "關閉後不再播放");
  mixer.setMusic("blob:test-only-after-close");
  assert.equal(fakes.elements.length, 1);
});

test("沒有 Web Audio 或無法接上麥克風時回報 UNSUPPORTED，並釋放已建立的 AudioContext", () => {
  assert.equal(audioMixingSupported(undefined), false);
  assert.equal(audioMixingSupported(class Partial { createGain() {} }), false);
  assert.equal(audioMixingSupported(audioFakes().AudioContextClass), true);
  assert.throws(() => new AudioMixer({}, { AudioContextClass: undefined }), (failure) => failure.code === "UNSUPPORTED");
  const fakes = audioFakes({ failSource: true });
  assert.throws(() => new AudioMixer({}, { ...fakes }), (failure) => failure.code === "UNSUPPORTED");
  assert.equal(fakes.contexts[0].closeCount, 1);
});

test("clampVolume 限制在 0～1，非數字時使用預設值", () => {
  assert.equal(clampVolume(0.4), 0.4);
  assert.equal(clampVolume(3), 1);
  assert.equal(clampVolume(-2), 0);
  assert.equal(clampVolume("abc", 0.5), 0.5);
});
