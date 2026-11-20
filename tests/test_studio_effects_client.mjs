/** 直播效果元件測試：假的 canvas、Worker、Web Audio 與計時器，不開啟瀏覽器、鏡頭或麥克風。 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  FILTERS, ORIGINAL_FILTER, findFilter, frameIntervalMs, FrameTicker, FilterPipeline,
  supportsContextFilter, RESUME_RETRY_MS,
  AudioMixer, audioMixingSupported, clampVolume, DEFAULT_MUSIC_VOLUME,
  fitOutputSize, pipLayout, setContentHint, DEFAULT_PIP_RING_COLOR,
  screenShareSupported, screenCaptureOptions, captureScreen, screenShareErrorMessage, SCREEN_UNSUPPORTED_MESSAGE,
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

// 主畫面（5 個參數的 drawImage）記在 draws；鏡頭小視窗（9 個參數）記在 overlays，並記下當時是否已裁成圓形。
// ops 依序記錄繪製步驟，用來確認小視窗畫在主畫面之上。
function makeCanvas({ captureStream = true, filter = true, context = true } = {}) {
  const ctx = {
    filter: "none", globalCompositeOperation: "source-over", fillStyle: "", strokeStyle: "", lineWidth: 1,
    draws: [], fills: [], overlays: [], arcs: [], ops: [], strokes: [], clipped: 0, depth: 0,
    drawImage(source, ...args) {
      if (args.length === 8) {
        if (this.throwOnOverlay) throw new Error("test-only overlay failure");
        this.overlays.push({ source, args, filter: this.filter, clipped: this.clipped > 0 });
        this.ops.push("overlay");
        return;
      }
      if (this.throwOnDraw) throw new Error("test-only draw failure");
      const [x, y, width, height] = args;
      this.draws.push({ source, filter: this.filter, operation: this.globalCompositeOperation, x, y, width, height });
      this.ops.push("main");
    },
    fillRect(x, y, width, height) {
      this.fills.push({ filter: this.filter, operation: this.globalCompositeOperation, style: this.fillStyle, width, height });
    },
    save() { this.depth += 1; },
    restore() { this.depth -= 1; this.clipped = 0; },
    beginPath() {},
    closePath() {},
    arc(x, y, radius, start, end) { this.arcs.push({ x, y, radius, start, end }); },
    clip() { this.clipped += 1; },
    stroke() { this.strokes.push({ style: this.strokeStyle, width: this.lineWidth }); this.ops.push("ring"); },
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
  // 相容模式（沒有 ctx.filter）的步驟也不可被修改；原始、暖色、冷色沒有額外步驟。
  assert.ok(FILTERS.every((item) => Object.isFrozen(item.compat) && item.compat.every(Object.isFrozen)));
  assert.deepEqual(FILTERS.filter((item) => !item.compat.length).map((item) => item.code), ["original", "warm", "cool"]);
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

test("FilterPipeline 在不支援 captureStream 或 2D context 時回報 UNSUPPORTED（沒有 ctx.filter 不算）", async () => {
  await withFakeTimers(async ({ timers }) => {
    const source = { videoWidth: 1280, videoHeight: 720 };
    for (const options of [{ captureStream: false }, { context: false }]) {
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

test("沒有 ctx.filter（iPhone 的 WebKit）時改用混合模式近似，不設定 filter 屬性，同一條輸出軌", async () => {
  await withFakeTimers(async ({ tick }) => {
    const source = { videoWidth: 1280, videoHeight: 720 };
    const canvas = makeCanvas({ filter: false });
    assert.equal(supportsContextFilter(canvas.ctx), false);
    assert.equal(supportsContextFilter(makeCanvas().ctx), true);
    assert.equal(supportsContextFilter(null), false);
    const pipeline = new FilterPipeline(source, canvas, { createWorker: noWorker });
    const track = await pipeline.start("grayscale");
    assert.equal(track, canvas.captures[0].track, "照常交出 canvas 輸出軌");
    assert.equal(pipeline.compatibilityMode, true);
    const recent = () => {
      const result = { draws: canvas.ctx.draws.map((item) => item.operation), fills: canvas.ctx.fills.map((item) => [item.operation, item.style]) };
      canvas.ctx.draws = [];
      canvas.ctx.fills = [];
      return result;
    };
    // 黑白：先畫原圖，再以 saturation 疊灰色。
    assert.deepEqual(recent(), { draws: ["source-over"], fills: [["saturation", "#808080"]] });
    pipeline.setFilter("vintage");
    tick();
    assert.deepEqual(recent(), {
      draws: ["source-over"], fills: [["color", "rgba(172, 153, 119, 0.55)"], ["source-over", "rgba(0, 0, 0, 0.05)"]],
    });
    // 高對比：同一格畫面以 overlay、45% 不透明度再畫一次。
    pipeline.setFilter("contrast");
    const alphas = [];
    const drawImage = canvas.ctx.drawImage;
    canvas.ctx.drawImage = function recordAlpha(...args) { alphas.push(this.globalAlpha); return drawImage.apply(this, args); };
    tick();
    assert.deepEqual(recent(), { draws: ["source-over", "overlay"], fills: [] });
    assert.deepEqual(alphas, [1, 0.45]);
    canvas.ctx.drawImage = drawImage;
    // 暖色、冷色只有 soft-light 色調。
    pipeline.setFilter("warm");
    tick();
    assert.deepEqual(recent(), { draws: ["source-over"], fills: [["soft-light", findFilter("warm").tint]] });
    pipeline.setFilter(ORIGINAL_FILTER);
    tick();
    assert.deepEqual(recent(), { draws: ["source-over"], fills: [] });
    assert.equal(canvas.ctx.globalCompositeOperation, "source-over", "每格結束回到一般合成");
    assert.equal(canvas.ctx.globalAlpha, 1);
    assert.equal("filter" in canvas.ctx, false, "相容模式不在 context 上留下 filter 屬性");
    assert.equal(canvas.captures.length, 1, "切換濾鏡沿用同一條輸出軌");
    pipeline.stop();

    // 有 ctx.filter 時維持原本做法，不另外疊相容步驟。
    const native = makeCanvas();
    const nativePipeline = new FilterPipeline(source, native, { createWorker: noWorker });
    await nativePipeline.start("grayscale");
    assert.equal(nativePipeline.compatibilityMode, false);
    assert.deepEqual(native.ctx.draws.map((item) => item.filter), ["grayscale(1)"]);
    assert.equal(native.ctx.fills.length, 0);
    nativePipeline.stop();
  });
});

test("相容模式遇到不支援的混合模式時跳過該步驟，不會把整個畫面蓋成灰色", async () => {
  await withFakeTimers(async () => {
    const canvas = makeCanvas({ filter: false });
    // 模擬瀏覽器忽略不支援的 globalCompositeOperation 設定（保留原值）。
    let operation = "source-over";
    Object.defineProperty(canvas.ctx, "globalCompositeOperation", {
      get: () => operation,
      set: (value) => { if (value !== "saturation") operation = value; },
    });
    const pipeline = new FilterPipeline({ videoWidth: 1280, videoHeight: 720 }, canvas, { createWorker: noWorker });
    await pipeline.start("grayscale");
    assert.equal(canvas.ctx.draws.length, 1, "原圖照常畫出");
    assert.equal(canvas.ctx.fills.length, 0, "不支援 saturation 時不疊灰色");
    assert.equal(operation, "source-over");
    pipeline.stop();
  });
});

test("來源影片被暫停（iOS 捲出畫面）時請它繼續播放，同一元素最多每秒一次，失敗不影響繪製", async () => {
  await withFakeTimers(async ({ tick }) => {
    let now = 0;
    const makeVideo = (paused) => ({
      videoWidth: 1280, videoHeight: 720, paused, plays: 0,
      play() { this.plays += 1; return Promise.reject(new Error("test-only play rejected")); },
    });
    const source = makeVideo(true);
    const overlay = makeVideo(true);
    const canvas = makeCanvas();
    const pipeline = new FilterPipeline(source, canvas, { createWorker: noWorker, overlay, now: () => now });
    await pipeline.start("grayscale");
    assert.equal(source.plays, 1, "第一格就請暫停的鏡頭繼續播放");
    assert.equal(overlay.plays, 1, "小視窗來源也一樣");
    assert.equal(canvas.ctx.draws.length, 1, "play 被拒絕仍照常畫出這一格");
    now = RESUME_RETRY_MS - 1;
    tick();
    assert.equal(source.plays, 1, "一秒內不重複呼叫");
    now = RESUME_RETRY_MS;
    tick();
    assert.equal(source.plays, 2);
    source.paused = false;
    now = RESUME_RETRY_MS * 3;
    tick();
    assert.equal(source.plays, 2, "正在播放時不呼叫");
    // 沒有 paused 屬性（例如測試替身或非影片來源）或 play 直接丟錯時不影響繪製。
    pipeline.setSource({ videoWidth: 1280, videoHeight: 720, paused: true, play() { throw new Error("test-only sync failure"); } });
    tick();
    pipeline.setSource({ videoWidth: 1280, videoHeight: 720 });
    tick();
    assert.equal(canvas.ctx.draws.length, 6, "每一格都照常畫出");
    pipeline.stop();
  });
});

test("FilterPipeline.setMarker：延遲測試標記畫在濾鏡、色調與小視窗之後，不受濾鏡影響；失敗只略過標記", async () => {
  await withFakeTimers(async ({ tick }) => {
    for (const filter of [true, false]) {
      const canvas = makeCanvas({ filter });
      const camera = { videoWidth: 640, videoHeight: 480 };
      const pipeline = new FilterPipeline({ videoWidth: 1280, videoHeight: 720 }, canvas, { createWorker: noWorker, overlay: camera });
      const calls = [];
      pipeline.setMarker((context, width, height) => {
        calls.push({
          width, height, filter: context.filter, operation: context.globalCompositeOperation, alpha: context.globalAlpha,
          after: [...context.ops], fills: context.fills.length,
        });
        context.ops.push("marker");
      });
      await pipeline.start("warm");
      assert.equal(calls.length, 1, "第一格就畫標記");
      assert.deepEqual(calls[0].after, ["main", "overlay", "ring"], "畫在主畫面與小視窗之後");
      assert.equal(calls[0].fills, 1, "在暖色色調之後");
      assert.equal(calls[0].operation, "source-over");
      assert.equal(calls[0].alpha, 1);
      assert.equal(calls[0].filter, filter ? "none" : undefined, "標記不套濾鏡；相容模式不設定 filter");
      assert.deepEqual([calls[0].width, calls[0].height], [1280, 720]);
      pipeline.setMarker(() => { throw new Error("test-only marker failure"); });
      assert.equal(pipeline.draw(), true, "標記失敗時這一格照常送出");
      pipeline.setMarker("not a function");
      tick();
      pipeline.setMarker(null);
      tick();
      assert.equal(calls.length, 1, "移除後不再呼叫");
      assert.equal(canvas.captures.length, 1, "加上或移除標記都沿用同一條輸出軌");
      pipeline.stop();
    }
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

// ===== 螢幕分享 =====
test("fitOutputSize 超過 1920×1080 時等比縮小，範圍內不變；pipLayout 把圓形小視窗放在右下角", () => {
  assert.deepEqual(fitOutputSize(1280, 720), { width: 1280, height: 720 }, "鏡頭 720p 不受影響");
  assert.deepEqual(fitOutputSize(1920, 1080), { width: 1920, height: 1080 });
  assert.deepEqual(fitOutputSize(2560, 1440), { width: 1920, height: 1080 });
  assert.deepEqual(fitOutputSize(3840, 1600), { width: 1920, height: 800 }, "超寬螢幕依寬度縮");
  assert.deepEqual(fitOutputSize(1080, 1920), { width: 608, height: 1080 }, "直立螢幕依高度縮");
  // 直徑為短邊 26%，邊距 3.5%，四捨五入到整數像素。
  assert.deepEqual(pipLayout(1920, 1080), { x: 1741.5, y: 901.5, radius: 140.5, diameter: 281, ringWidth: 8 });
  assert.deepEqual(pipLayout(1280, 720), { x: 1161.5, y: 601.5, radius: 93.5, diameter: 187, ringWidth: 6 });
});

test("FilterPipeline 合成螢幕與圓形鏡頭小視窗：先畫螢幕再把鏡頭中央裁成圓形疊在右下，外圈描邊", async () => {
  await withFakeTimers(async ({ tick }) => {
    const screen = { videoWidth: 2560, videoHeight: 1440 };
    const camera = { videoWidth: 1280, videoHeight: 720 };
    const canvas = makeCanvas();
    const pipeline = new FilterPipeline(screen, canvas, { createWorker: noWorker, overlay: camera, ringColor: "#7c3aed" });
    const track = await pipeline.start(ORIGINAL_FILTER);
    assert.equal(track, canvas.captures[0].track);
    assert.deepEqual([canvas.width, canvas.height], [1920, 1080], "螢幕超過 1080p 時等比縮小");
    assert.deepEqual(canvas.ctx.draws, [{ source: screen, filter: "none", operation: "source-over", x: 0, y: 0, width: 1920, height: 1080 }]);
    assert.deepEqual(canvas.ctx.ops, ["main", "overlay", "ring"], "小視窗畫在螢幕之上");
    const [overlay] = canvas.ctx.overlays;
    assert.equal(overlay.source, camera);
    assert.equal(overlay.clipped, true, "先裁成圓形再畫");
    assert.equal(overlay.filter, "none", "小視窗不套濾鏡");
    // 取鏡頭中央 720×720 的正方形，畫到圓心 (1741.5, 901.5)、直徑 281 的範圍。
    assert.deepEqual(overlay.args, [280, 0, 720, 720, 1601, 761, 281, 281]);
    assert.deepEqual(canvas.ctx.arcs.map(({ x, y, radius }) => ({ x, y, radius })), [
      { x: 1741.5, y: 901.5, radius: 140.5 }, { x: 1741.5, y: 901.5, radius: 140.5 },
    ]);
    assert.deepEqual(canvas.ctx.strokes, [{ style: "#7c3aed", width: 8 }]);
    assert.equal(canvas.ctx.depth, 0, "save／restore 成對，裁切不影響下一格");

    // 主播關閉攝影機：只隱藏小視窗，螢幕照常。
    pipeline.setOverlay(null);
    tick();
    assert.equal(canvas.ctx.draws.length, 2);
    assert.equal(canvas.ctx.overlays.length, 1);
    // 鏡頭還沒有畫面時不畫小視窗。
    pipeline.setOverlay({ videoWidth: 0, videoHeight: 0 });
    tick();
    assert.equal(canvas.ctx.overlays.length, 1);
    // 小視窗畫失敗只略過小視窗，主畫面這一格照常。
    pipeline.setOverlay(camera);
    canvas.ctx.throwOnOverlay = true;
    assert.equal(pipeline.draw(), true);
    assert.equal(canvas.ctx.depth, 0, "失敗時也會 restore");
    canvas.ctx.throwOnOverlay = false;

    // 切回鏡頭並套濾鏡：同一條輸出軌，canvas 跟著鏡頭尺寸。
    pipeline.setSource(camera);
    pipeline.setOverlay(null);
    pipeline.setFilter("grayscale");
    tick();
    assert.equal(canvas.captures.length, 1, "沒有建立新的輸出軌");
    assert.deepEqual([canvas.width, canvas.height], [1280, 720]);
    assert.equal(canvas.ctx.draws.at(-1).source, camera);
    assert.equal(canvas.ctx.draws.at(-1).filter, "grayscale(1)");
    pipeline.stop();
  });
});

test("FilterPipeline 沒指定外圈顏色時用白色；setContentHint 在不支援時略過", async () => {
  await withFakeTimers(async () => {
    const canvas = makeCanvas();
    const camera = { videoWidth: 640, videoHeight: 480 };
    const pipeline = new FilterPipeline({ videoWidth: 1280, videoHeight: 720 }, canvas, { createWorker: noWorker, overlay: camera });
    const track = await pipeline.start(ORIGINAL_FILTER);
    assert.equal(canvas.ctx.strokes[0].style, DEFAULT_PIP_RING_COLOR);
    assert.equal(track.contentHint, "motion", "預設和鏡頭一樣偏好流暢");
    assert.equal(setContentHint(track, "detail"), true);
    assert.equal(track.contentHint, "detail");
    pipeline.stop();
  });
  const readOnly = Object.defineProperty({}, "contentHint", { set() { throw new TypeError("test-only read-only"); } });
  assert.equal(setContentHint(readOnly, "detail"), false);
  assert.equal(setContentHint(null, "detail"), false);
});

test("AudioMixer.setTabAudio 把分頁聲音接到混音軌、不進本機監聽；可替換與中斷，close 時釋放", async () => {
  const fakes = audioFakes();
  const mixer = new AudioMixer({}, { ...fakes });
  const [context] = fakes.contexts;
  const { mix, musicGain, monitorGain } = graph(context);
  const created = context.created.length;
  const tab = { id: "test-only-tab" };
  assert.equal(mixer.hasTabAudio, false);
  assert.equal(mixer.setTabAudio(tab), true);
  const [tabGain, tabSource] = context.created.slice(created);
  assert.equal(tabGain.kind, "gain");
  assert.equal(tabSource.stream, tab);
  assert.deepEqual(tabSource.outputs, [tabGain]);
  assert.deepEqual(tabGain.outputs, [mix], "分頁聲音進混音軌");
  assert.deepEqual(monitorGain.outputs, [context.destination], "不進本機監聽");
  assert.deepEqual(musicGain.outputs, [mix, monitorGain], "音樂路徑不變");
  assert.equal(mixer.hasTabAudio, true);

  // 換一個分頁：舊來源中斷，沿用同一個 tabGain。
  const other = { id: "test-only-other-tab" };
  assert.equal(mixer.setTabAudio(other), true);
  assert.equal(tabSource.disconnectCount, 1);
  const next = context.created.at(-1);
  assert.equal(next.stream, other);
  assert.equal(context.created.filter((item) => item.kind === "gain").length, 4, "只建立一個 tabGain");
  mixer.clearTabAudio();
  assert.equal(next.disconnectCount, 1);
  assert.equal(mixer.hasTabAudio, false);
  assert.equal(mixer.setTabAudio(null), false);

  // 接不上（例如沒有聲音軌）時回報失敗，不影響混音器。
  context.createMediaStreamSource = () => { throw Object.assign(new Error("test-only no audio"), { name: "InvalidStateError" }); };
  assert.equal(mixer.setTabAudio(tab), false);
  assert.equal(mixer.hasTabAudio, false);

  // AudioContext 被暫停時恢復；已在執行時不重複。
  await mixer.resume();
  assert.equal(context.resumeCount, 1);
  await mixer.resume();
  assert.equal(context.resumeCount, 1);

  mixer.close();
  assert.ok(tabGain.disconnectCount >= 1);
  assert.equal(mixer.setTabAudio(tab), false, "關閉後不再接上");
});

test("螢幕分享 helper：支援判斷、擷取設定上限 1080p 且只收分頁聲音、在呼叫當下就向瀏覽器要求", async () => {
  const devices = { getDisplayMedia() {} };
  assert.equal(screenShareSupported(devices), true);
  assert.equal(screenShareSupported(devices, false), false, "非安全來源不能用");
  for (const missing of [undefined, null, {}, { getDisplayMedia: "no" }]) assert.equal(screenShareSupported(missing), false);
  assert.match(SCREEN_UNSUPPORTED_MESSAGE, /手機瀏覽器/);

  const expected = {
    video: { width: { max: 1920 }, height: { max: 1080 }, frameRate: { ideal: 30, max: 30 } },
    audio: false, selfBrowserSurface: "exclude", systemAudio: "exclude",
  };
  assert.deepEqual(screenCaptureOptions(), expected);
  assert.deepEqual(screenCaptureOptions({ audio: true }), { ...expected, audio: true });

  const calls = [];
  const result = Promise.resolve("test-only-stream");
  const returned = captureScreen({ getDisplayMedia(options) { calls.push(options); return result; } }, { audio: true });
  assert.equal(calls.length, 1, "同步呼叫，保留使用者手勢");
  assert.equal(calls[0].audio, true);
  assert.equal(returned, result);
  assert.equal(await returned, "test-only-stream");
});

test("螢幕分享錯誤訊息：取消、裝置占用、不支援都有中文說明，未知或原型鍵使用通用訊息", () => {
  const named = (name) => Object.assign(new Error("test-only"), { name });
  assert.match(screenShareErrorMessage(named("NotAllowedError")), /已取消分享螢幕/);
  assert.match(screenShareErrorMessage(named("NotReadableError")), /其他正在錄影/);
  assert.match(screenShareErrorMessage(named("NotSupportedError")), /電腦版 Chrome 或 Edge/);
  assert.match(screenShareErrorMessage(new TypeError("test-only")), /電腦版 Chrome 或 Edge/);
  assert.match(screenShareErrorMessage(named("InvalidStateError")), /直接點「分享螢幕」/);
  const generic = "無法開始分享螢幕，畫面維持鏡頭，請再試一次。";
  for (const value of [named("__proto__"), named("constructor"), named("Other"), null, undefined, {}]) {
    assert.equal(screenShareErrorMessage(value), generic);
  }
});
