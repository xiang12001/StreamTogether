// 端到端延遲量測（docs/reports/latency-report.md 第 2.2、10.1、11.1 節的同一套方法，重新實作；
// 結果與說明見 docs/reports/latency-final-report.md）。只對本機的網站使用：開兩個 Chrome、註冊兩個測試帳號、開播與觀看。
// - 主播與觀眾各用一個獨立的無頭 Chrome（CDP），同一台電腦、同一個時鐘。
// - 主播的 getUserMedia 換成合成鏡頭與合成麥克風：
//   - 鏡頭：canvas（captureStream(0)＋requestFrame），依要求的解析度與幀率出格；「接近真實」的畫面＝慢慢平移的細紋理、
//     左右晃動的人形、每格變動的文字、每格換位置的感光雜訊；最上方 24 個黑白方塊編碼當下時間（ms mod 2^24）。
//     applyConstraints 會改合成鏡頭的解析度與幀率（直播中切換模式時用）。
//   - 麥克風：AudioWorklet 每秒產生一聲 30 ms、2.5 kHz 的嗶聲，產生的當下記 Date.now()。
// - 觀眾：requestVideoFrameCallback 逐格讀時間碼，影像延遲 ＝ expectedDisplayTime − 方塊時間；
//   收到的聲音軌接 AudioWorklet（Goertzel 2.5 kHz），偵測到的當下記 Date.now()，聲音延遲 ＝ 偵測 − 產生；
//   主播頁用同一個偵測器直接聽合成的嗶聲，得到量測本身的延遲（約 20 ms），報告用「扣除量測」的數字。
// 用法（網站用隔離的暫存 SQLite 先啟動）：
//   node tools/latency_probe.mjs <chrome.exe> http://127.0.0.1:<port> <結果資料夾> <plan> [--warm=20] [--measure=15] [--test=1] [--name=x]
//   plan：逗號分隔的回合，例如 low,ultra,low,ultra（直播延遲模式）；每回合可用 @ 加設定，多個用 + 連接：
//     @540p60（合成鏡頭改用這個解析度與幀率）、@read=4（觀眾端每 4 格讀一次方塊，其餘只記 captureTime）、
//     @fakecam（改用 Chrome 假鏡頭，只看內建延遲測試）、@noise=0.035（感光雜訊強度）、
//     @view=compact／element／native（觀眾端精簡顯示、播放器全螢幕、影片原生全螢幕；要有畫面的 Chrome）、
//     @vp8（觀眾連上前讓主播改用 VP8）、@measure（觀眾連上前開延遲量測模式）、
//     @start=500（實驗用：把網站寫進 answer 的 x-google-start-bitrate 改成這個 kbps）、
//     @degrade=resolution／framerate／balanced（實驗用：網站設定影像 sender 的 degradationPreference 時改成這個值）、
//     @relay=keep／restamp（實驗用：主播送出的影像改經 MediaStreamTrackProcessor → Generator 中轉；restamp 時用交付當下重蓋時間戳記）、
//     @maxkbps=6000（實驗用：網站設定影像 encodings 的 maxBitrate 時改成這個 kbps）、
//     @mcap=720p60（實驗用，要和 @measure 一起用：量測模式開啟後，經網站的 setMeasure 把量測模式的擷取改成這個解析度與幀率，
//     等於 measure-mode.js 的 MEASURE_CAPTURE 換成這個值）。
//   主播端每回合另外在 worker 讀一份複製的影像軌，記錄每格的時間戳記與實際交付時間（結果的 timing）。
//   每回合從觀眾連線開始，兩邊每 250 ms 記一次 getStats（關鍵幀、解析度、位元率、接收緩衝），算出幾秒到 720p、
//   位元率幾秒穩定、各關鍵幀的估計大小與每秒的接收緩衝目標，寫在結果的 timeline。
//   其他：--headed=1（有畫面的 Chrome）、--viewer=1920x1080（觀看頁大小）、--host-real=1（主播用真的鏡頭，回合加 @fakecam）、
//   --viewer-flags="…"（觀眾端 Chrome 的額外啟動旗標，例如實驗 2 的 --force-fieldtrials）。
//   結果寫在 <結果資料夾>/<name>.json；用 tools/latency_summary.mjs 依回合分組列出中位數。
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const [, , chrome, base, outDir, planText, ...flags] = process.argv;
const option = (name, fallback) => flags.find((flag) => flag.startsWith(`--${name}=`))?.split("=").slice(1).join("=") ?? fallback;
const WARM = Number(option("warm", 20)) * 1000;
const MEASURE = Number(option("measure", 12)) * 1000;
const RUN_TEST = option("test", "1") === "1";
const NAME = option("name", "run");
const HEADED = option("headed", "0") === "1";
const VIEWER_SIZE = option("viewer", "1920x1080").split("x").map(Number);
// --host-real=1：主播的 Chrome 用真的鏡頭與麥克風（不加假裝置旗標；回合要加 @fakecam，不換成合成鏡頭）。
const HOST_REAL = option("host-real", "0") === "1";
mkdirSync(outDir, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ===== Chrome 與 CDP =====
async function launch(role, port) {
  const profile = mkdtempSync(join(outDir, `profile-${role}-`));
  const args = [
    ...(HEADED ? [] : ["--headless=new"]), `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "--no-first-run",
    "--no-default-browser-check", "--disable-extensions", "--disable-sync", "--use-fake-ui-for-media-stream",
    ...(role === "host" && HOST_REAL ? [] : ["--use-fake-device-for-media-stream"]), "--autoplay-policy=no-user-gesture-required",
    "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows",
    `--window-size=${role === "viewer" ? VIEWER_SIZE.join(",") : "1600,900"}`, ...(option(`${role}-flags`, "") ? option(`${role}-flags`).split(" ") : []),
    "about:blank",
  ];
  const proc = spawn(chrome, args, { stdio: "ignore" });
  let version;
  for (let attempt = 0; attempt < 120 && !version; attempt += 1) {
    try { version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json(); } catch { await sleep(250); }
  }
  const ws = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let nextId = 0;
  const pending = new Map();
  const listeners = new Set();
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id) { pending.get(message.id)?.(message); pending.delete(message.id); } else for (const listener of listeners) listener(message);
  };
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    nextId += 1;
    pending.set(nextId, (message) => (message.error ? reject(new Error(`${method}: ${message.error.message}`)) : resolve(message.result)));
    ws.send(JSON.stringify({ id: nextId, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  return { role, proc, send, listeners, version: version.Browser };
}

async function openPage(browser, name, scripts, size) {
  const { browserContextId } = await browser.send("Target.createBrowserContext");
  const { targetId } = await browser.send("Target.createTarget", { url: "about:blank", browserContextId });
  const { sessionId } = await browser.send("Target.attachToTarget", { targetId, flatten: true });
  const page = { name, browser, sessionId, targetId, contextId: browserContextId, console: [], send: (method, params) => browser.send(method, params, sessionId) };
  browser.listeners.add((message) => {
    if (message.sessionId !== sessionId) return;
    if (message.method === "Runtime.exceptionThrown") page.console.push(["exception", message.params.exceptionDetails.exception?.description?.slice(0, 300)]);
    if (message.method === "Runtime.consoleAPICalled" && ["error", "warning"].includes(message.params.type)) {
      page.console.push([message.params.type, message.params.args.map((arg) => arg.value ?? arg.description).join(" ").slice(0, 300)]);
    }
  });
  await page.send("Page.enable");
  await page.send("Runtime.enable");
  if (!HEADED) await page.send("Emulation.setDeviceMetricsOverride", { width: size[0], height: size[1], deviceScaleFactor: 1, mobile: false });
  await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  for (const source of scripts) await page.send("Page.addScriptToEvaluateOnNewDocument", { source });
  return page;
}

async function evaluate(page, expression) {
  const reply = await page.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true });
  if (reply.exceptionDetails) throw new Error(`${page.name}: ${reply.exceptionDetails.text} ${reply.exceptionDetails.exception?.description ?? ""}`);
  return reply.result.value;
}

async function waitFor(page, expression, timeout = 20000, interval = 150) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { last = await evaluate(page, expression); if (last) return last; } catch (error) { last = String(error); }
    await sleep(interval);
  }
  throw new Error(`${page.name}: timeout ${expression.slice(0, 160)} (${JSON.stringify(last)?.slice(0, 200)})`);
}

async function navigate(page, path) {
  await page.send("Page.navigate", { url: base + path });
  await sleep(300);
  await waitFor(page, "document.readyState === 'complete'", 30000);
}

async function register(page, username) {
  await navigate(page, "/register");
  await evaluate(page, `(() => { const f = document.querySelector('form'); f.querySelector('[name="username"]').value = ${JSON.stringify(username)};
    for (const n of ['password', 'password_confirm']) f.querySelector('[name="' + n + '"]').value = 'measure-only-password-123'; f.submit(); })()`);
  await sleep(600);
  await waitFor(page, "document.readyState === 'complete' && location.pathname !== '/register'", 15000);
}

// ===== 注入的程式 =====
// 合成鏡頭與麥克風（主播頁）。window.__probeConfig 可在載入前由 localStorage 'probe.config' 指定：
// { width, height, fps }（覆寫 getUserMedia 要求的格式）。
const HOST_INJECT = String.raw`(() => {
  const config = (() => { try { return JSON.parse(localStorage.getItem('probe.config') || '{}'); } catch { return {}; } })();
  const BITS = 24, SQUARE = 36, GAP = 4, LEFT = 260, TOP = 6;
  const state = { width: 1280, height: 720, fps: 30, frames: 0, drawMs: 0, started: false, emits: [], selfDetects: [] };
  window.__probe = state;
  let canvas, ctx, track, texture, noise, timer = null, next = 0;
  function makeTexture(w, h) {
    const c = new OffscreenCanvas(w, h), g = c.getContext('2d');
    const img = g.createImageData(w, h);
    let seed = 7;
    const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let y = 0; y < h; y += 1) for (let x = 0; x < w; x += 1) {
      const p = (y * w + x) * 4;
      const v = 90 + 50 * Math.sin(x / 7 + Math.sin(y / 23) * 3) + 40 * Math.sin(y / 5 + x / 31) + 30 * (rand() - 0.5);
      img.data[p] = v * 0.8; img.data[p + 1] = v * 0.9; img.data[p + 2] = v; img.data[p + 3] = 255;
    }
    g.putImageData(img, 0, 0);
    return c;
  }
  function makeNoise(w, h) {
    const c = new OffscreenCanvas(w, h), g = c.getContext('2d');
    const img = g.createImageData(w, h);
    for (let i = 0; i < img.data.length; i += 4) { const v = Math.random() * 255; img.data[i] = img.data[i + 1] = img.data[i + 2] = v; img.data[i + 3] = 255; }
    g.putImageData(img, 0, 0);
    return c;
  }
  function setup(width, height, fps) {
    state.width = width; state.height = height; state.fps = fps;
    if (!canvas) {
      canvas = document.createElement('canvas');
      ctx = canvas.getContext('2d');
      texture = makeTexture(1024, 1024);
      noise = makeNoise(512, 512);
    }
    canvas.width = width; canvas.height = height;
    if (!track) {
      const stream = canvas.captureStream(0);
      track = stream.getVideoTracks()[0];
      const nativeSettings = track.getSettings.bind(track);
      track.getSettings = () => ({ ...nativeSettings(), width: state.width, height: state.height, frameRate: state.fps, resizeMode: 'none' });
      track.getCapabilities = () => ({ width: { min: 320, max: 1920 }, height: { min: 180, max: 1080 }, frameRate: { min: 1, max: 60 } });
      track.applyConstraints = async (c = {}) => {
        (state.applied ||= []).push(JSON.stringify(c).slice(0, 200));
        const pick = (v, d) => (typeof v === 'number' ? v : (v?.exact ?? v?.ideal ?? v?.max ?? d));
        const w = config.width ?? pick(c.width, state.width), h = config.height ?? pick(c.height, state.height);
        let f = config.fps ?? pick(c.frameRate, state.fps);
        if (typeof c.frameRate === 'object' && c.frameRate?.max) f = Math.min(f, c.frameRate.max);
        setup(Math.round(w), Math.round(h), Math.min(60, Math.max(1, Math.round(f))));
      };
    }
    next = performance.now();
  }
  function draw() {
    const begin = performance.now();
    const t = begin / 1000;
    const W = state.width, H = state.height, s = H / 720;
    // 慢慢平移的細紋理
    const ox = (t * 18) % 512, oy = (t * 7) % 256;
    ctx.drawImage(texture, ox, oy, 512, 288, 0, 0, W, H);
    // 左右晃動的人形（頭、身體、手臂）
    const cx = W / 2 + Math.sin(t / 1.3) * 140 * s, cy = H * 0.62;
    ctx.fillStyle = '#c99a7d';
    ctx.beginPath(); ctx.ellipse(cx, cy - 170 * s, 62 * s, 78 * s, Math.sin(t / 1.9) * 0.15, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#3b5f8f';
    ctx.beginPath(); ctx.roundRect(cx - 120 * s, cy - 85 * s, 240 * s, 330 * s, 60 * s); ctx.fill();
    ctx.strokeStyle = '#2f4d75'; ctx.lineWidth = 34 * s; ctx.lineCap = 'round';
    ctx.beginPath(); ctx.moveTo(cx - 105 * s, cy - 50 * s); ctx.lineTo(cx - 190 * s, cy + 60 * s + Math.sin(t * 2.1) * 40 * s); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(cx + 105 * s, cy - 50 * s); ctx.lineTo(cx + 190 * s, cy + 60 * s + Math.cos(t * 1.7) * 40 * s); ctx.stroke();
    // 每格變動的文字
    ctx.fillStyle = 'rgba(255,255,255,0.85)';
    ctx.font = (22 * s) + 'px sans-serif';
    for (let i = 0; i < 4; i += 1) ctx.fillText('LIVE ' + Math.floor(Math.random() * 1e9).toString(36) + ' ' + state.frames, 30 * s, H - (30 + i * 30) * s);
    // 每格換位置的感光雜訊
    ctx.globalAlpha = Number(config.noise ?? 0.035);
    const nx = Math.random() * 256, ny = Math.random() * 256;
    for (let y = -ny; y < H; y += 512) for (let x = -nx; x < W; x += 512) ctx.drawImage(noise, x, y);
    ctx.globalAlpha = 1;
    // 時間碼：位置與大小跟著畫面寬度縮放（以 1280 寬為準），觀眾端讀取時也以 1280 寬為準。
    const time = Math.round(performance.timeOrigin + performance.now());
    const k = W / 1280;
    ctx.fillStyle = '#000';
    ctx.fillRect((LEFT - 12) * k, 0, (BITS * (SQUARE + GAP) + 16) * k, (TOP + SQUARE + 8) * k);
    for (let bit = 0; bit < BITS; bit += 1) {
      ctx.fillStyle = (time >> bit) & 1 ? '#fff' : '#000';
      ctx.fillRect((LEFT + bit * (SQUARE + GAP)) * k, TOP * k, SQUARE * k, SQUARE * k);
    }
    track.requestFrame();
    state.frames += 1;
    state.drawMs += performance.now() - begin;
  }
  // 跟著畫面更新（requestAnimationFrame）出格：間隔規則，和真鏡頭一樣；setTimeout 在 Windows 可能只有 15.6 ms 的精度。
  function loop(now) {
    if (now >= next - 2) {
      draw();
      next += 1000 / state.fps;
      if (next < now) next = now + 1000 / state.fps;
    }
    timer = requestAnimationFrame(loop);
  }
  // 合成麥克風：每秒一聲 30 ms、2.5 kHz；產生時記 Date.now()。同一個偵測器直接聽，得到量測本身的延遲。
  const WORKLET = 'registerProcessor("probe-beeper", class extends AudioWorkletProcessor {' +
    ' constructor() { super(); this.n = 0; this.period = sampleRate; this.len = Math.round(sampleRate * 0.03); }' +
    ' process(inputs, outputs) { const out = outputs[0][0]; for (let i = 0; i < out.length; i += 1) { const k = this.n % this.period;' +
    ' if (k === 0) this.port.postMessage(Date.now());' +
    ' if (k < this.len) { const env = Math.min(1, k / 48, (this.len - k) / 48); out[i] = 0.5 * env * Math.sin(2 * Math.PI * 2500 * k / sampleRate); } else out[i] = 0;' +
    ' this.n += 1; } for (let c = 1; c < outputs[0].length; c += 1) outputs[0][c].set(out); return true; } });' +
    'registerProcessor("probe-detector", class extends AudioWorkletProcessor {' +
    ' constructor() { super(); this.quiet = 1e9; const w = 2 * Math.PI * 2500 / sampleRate; this.coeff = 2 * Math.cos(w); }' +
    ' process(inputs) { const input = inputs[0]?.[0]; if (!input) return true; let s1 = 0, s2 = 0, energy = 0;' +
    ' for (let i = 0; i < input.length; i += 1) { const s0 = input[i] + this.coeff * s1 - s2; s2 = s1; s1 = s0; energy += input[i] * input[i]; }' +
    ' const power = (s1 * s1 + s2 * s2 - this.coeff * s1 * s2) / (input.length * input.length / 4);' +
    ' if (power > 0.004 && this.quiet > sampleRate * 0.3) { this.port.postMessage(Date.now()); this.quiet = 0; }' +
    ' if (power < 0.0005) this.quiet += input.length; else if (this.quiet < sampleRate * 0.3) this.quiet = 0; return true; } });';
  let audio = null;
  async function makeAudio() {
    if (audio) return audio;
    const context = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
    await context.audioWorklet.addModule('data:text/javascript,' + encodeURIComponent(WORKLET));
    const beeper = new AudioWorkletNode(context, 'probe-beeper', { outputChannelCount: [1] });
    beeper.port.onmessage = (event) => { if (state.started) state.emits.push(event.data); };
    const destination = context.createMediaStreamDestination();
    destination.channelCount = 1;
    beeper.connect(destination);
    const audioTrack = destination.stream.getAudioTracks()[0];
    // 量測本身：主播頁用同一個偵測器聽送出的這條軌道。
    const probe = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
    await probe.audioWorklet.addModule('data:text/javascript,' + encodeURIComponent(WORKLET));
    const detector = new AudioWorkletNode(probe, 'probe-detector');
    detector.port.onmessage = (event) => { if (state.started) state.selfDetects.push(event.data); };
    probe.createMediaStreamSource(new MediaStream([audioTrack.clone()])).connect(detector);
    detector.connect(probe.destination);
    await context.resume(); await probe.resume();
    const nativeSettings = audioTrack.getSettings.bind(audioTrack);
    audioTrack.getSettings = () => ({ ...nativeSettings(), sampleRate: 48000, channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false });
    audioTrack.applyConstraints = async () => {};
    audio = { context, track: audioTrack };
    return audio;
  }
  function cloneAudio(source) {
    const track = source.clone();
    track.getSettings = source.getSettings;
    track.applyConstraints = source.applyConstraints;
    return track;
  }
  const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  // 保持一條真的（假裝置）擷取：瀏覽器才會在 getStats 回報編碼器名稱（只在擷取中的頁面公開）。
  let exposure = null;
  navigator.mediaDevices.getUserMedia = async (constraints = {}) => {
    if (config.fakecam) return original(constraints);
    if (!exposure) exposure = original({ video: { width: 160, height: 120, frameRate: 5 } }).catch(() => null);
    const out = new MediaStream();
    if (constraints.video) {
      const v = typeof constraints.video === 'object' ? constraints.video : {};
      (state.gum ||= []).push(JSON.stringify(v).slice(0, 200));
      const pick = (c, d) => (typeof c === 'number' ? c : (c?.exact ?? c?.ideal ?? c?.max ?? d));
      let fps = pick(v.frameRate, 30);
      if (typeof v.frameRate === 'object' && v.frameRate?.max) fps = Math.min(fps, v.frameRate.max);
      setup(config.width ?? Math.round(pick(v.width, 1280)), config.height ?? Math.round(pick(v.height, 720)), config.fps ?? Math.min(60, Math.round(fps)));
      if (timer === null) timer = requestAnimationFrame(loop);
      out.addTrack(track);
    }
    // 每次給一條複製的軌道：演出模式等會重新取得麥克風、再停掉舊的，真的麥克風每次也是新軌道。
    if (constraints.audio) out.addTrack(cloneAudio((await makeAudio()).track));
    return out;
  };
  navigator.mediaDevices.enumerateDevices = async () => [
    { kind: 'videoinput', deviceId: 'probe-camera', label: 'probe camera', groupId: 'probe' },
    { kind: 'audioinput', deviceId: 'probe-mic', label: 'probe microphone', groupId: 'probe' },
  ];
})();`;

// 主播頁的影格時間與中轉（裝在 HOST_INJECT 之後，真鏡頭與合成鏡頭都適用）：
// - 診斷：每條影像軌另外複製一份，在 worker 用 MediaStreamTrackProcessor 讀，記下每格的時間戳記（鏡頭的時鐘，µs）
//   與實際交付的時間（ms）。主執行緒忙的時候不影響記錄。
// - @relay=keep／restamp（probe.config.relay）：送出的影像軌換成 MediaStreamTrackProcessor（maxBufferSize 1）→
//   MediaStreamTrackGenerator 的中轉。keep 原樣轉送；restamp 用 new VideoFrame(frame, { timestamp: 交付當下 }) 重蓋時間戳記。
//   輸出來不及時丟掉這一格，不排隊。applyConstraints、getSettings 等轉給原本的鏡頭軌。
const HOST_RELAY = String.raw`(() => {
  const config = (() => { try { return JSON.parse(localStorage.getItem('probe.config') || '{}'); } catch { return {}; } })();
  const WORKER = 'const rows = []; onmessage = async ({ data }) => { if (data.readable) { const reader = data.readable.getReader();' +
    ' for (;;) { const { value, done } = await reader.read(); if (done) break; rows.push([value.timestamp, performance.timeOrigin + performance.now()]);' +
    ' value.close(); if (rows.length > 6000) rows.splice(0, rows.length - 6000); } } else if (data.take) { postMessage(rows.splice(0)); } };';
  function watchTiming(track) {
    try {
      const clone = track.clone();
      const readable = new MediaStreamTrackProcessor({ track: clone }).readable;
      const worker = new Worker(URL.createObjectURL(new Blob([WORKER], { type: 'text/javascript' })));
      worker.postMessage({ readable }, [readable]);
      const stop = track.stop.bind(track);
      track.stop = () => { clone.stop(); stop(); };
      window.__probeTiming = { take: () => new Promise((resolve) => { worker.onmessage = (event) => resolve(event.data); worker.postMessage({ take: true }); }) };
    } catch (error) {
      window.__probeTiming = { error: String(error).slice(0, 200) };
    }
  }
  function relay(source, restamp) {
    const reader = new MediaStreamTrackProcessor({ track: source, maxBufferSize: 1 }).readable.getReader();
    const generator = new MediaStreamTrackGenerator({ kind: 'video' });
    const writer = generator.writable.getWriter();
    const stats = { mode: restamp ? 'restamp' : 'keep', frames: 0, dropped: 0, error: null };
    window.__probeRelay = stats;
    let last = 0;
    (async () => {
      try {
        for (;;) {
          const { value: frame, done } = await reader.read();
          if (done) break;
          let out = frame;
          if (restamp) {
            const timestamp = Math.max(last + 1, Math.round(performance.now() * 1000));
            last = timestamp;
            try { out = new VideoFrame(frame, { timestamp }); } finally { frame.close(); }
          }
          if (writer.desiredSize !== null && writer.desiredSize <= 0) { out.close(); stats.dropped += 1; continue; }
          stats.frames += 1;
          writer.write(out).then(() => out.close(), () => out.close());
        }
      } catch (error) { stats.error = String(error).slice(0, 200); }
    })();
    for (const name of ['getSettings', 'getCapabilities', 'getConstraints', 'applyConstraints']) {
      if (typeof source[name] === 'function') generator[name] = source[name].bind(source);
    }
    const stopGenerator = generator.stop.bind(generator);
    generator.stop = () => { source.stop(); stopGenerator(); };
    return generator;
  }
  const previous = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = async (constraints = {}) => {
    const stream = await previous(constraints);
    const video = stream.getVideoTracks()[0];
    if (!video) return stream;
    watchTiming(video);
    if (config.relay !== 'keep' && config.relay !== 'restamp') return stream;
    const out = new MediaStream([relay(video, config.relay === 'restamp'), ...stream.getAudioTracks()]);
    return out;
  };
})();`;

// 觀眾頁：逐格讀時間碼；收到的聲音接偵測器。
const VIEWER_INJECT = String.raw`(() => {
  const M = 2 ** 24;
  const state = { video: [], bad: 0, frames: 0, skipped: 0, detects: [], started: false, presentationLag: [], capture: [], readEvery: Number(localStorage.getItem('probe.readEvery') || 1), tick: 0 };
  window.__probe = state;
  const WORKLET = 'registerProcessor("probe-detector", class extends AudioWorkletProcessor {' +
    ' constructor() { super(); this.quiet = 1e9; const w = 2 * Math.PI * 2500 / sampleRate; this.coeff = 2 * Math.cos(w); }' +
    ' process(inputs) { const input = inputs[0]?.[0]; if (!input) return true; let s1 = 0, s2 = 0;' +
    ' for (let i = 0; i < input.length; i += 1) { const s0 = input[i] + this.coeff * s1 - s2; s2 = s1; s1 = s0; }' +
    ' const power = (s1 * s1 + s2 * s2 - this.coeff * s1 * s2) / (input.length * input.length / 4);' +
    ' if (power > 0.004 && this.quiet > sampleRate * 0.3) { this.port.postMessage(Date.now()); this.quiet = 0; }' +
    ' if (power < 0.0005) this.quiet += input.length; else if (this.quiet < sampleRate * 0.3) this.quiet = 0; return true; } });';
  let tappedTrack = null, audioContext = null;
  async function tap(track) {
    if (!track || tappedTrack === track) return;
    tappedTrack = track;
    try {
      audioContext ||= new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
      if (!audioContext.__ready) { await audioContext.audioWorklet.addModule('data:text/javascript,' + encodeURIComponent(WORKLET)); audioContext.__ready = true; }
      const detector = new AudioWorkletNode(audioContext, 'probe-detector');
      detector.port.onmessage = (event) => { if (state.started) state.detects.push(event.data); };
      audioContext.createMediaStreamSource(new MediaStream([track])).connect(detector);
      detector.connect(audioContext.destination);
      await audioContext.resume();
    } catch (error) { state.audioError = String(error); }
  }
  const strip = new OffscreenCanvas(1280, 48);
  const ctx = strip.getContext('2d', { willReadFrequently: true });
  let lastFrames = null;
  const start = () => {
    const video = document.getElementById('remote-video');
    if (!video?.requestVideoFrameCallback) { setTimeout(start, 200); return; }
    const onFrame = (now, meta) => {
      try {
        const w = video.videoWidth, h = video.videoHeight;
        const audioTrack = video.srcObject?.getAudioTracks?.()[0];
        if (audioTrack) void tap(audioTrack);
        if (state.started && Number.isFinite(meta.captureTime) && meta.captureTime > 0) state.capture.push(meta.expectedDisplayTime - meta.captureTime);
        state.tick += 1;
        if (w && h && state.tick % state.readEvery === 0) {
          ctx.drawImage(video, 0, 0, w, 48 * w / 1280, 0, 0, 1280, 48);
          const data = ctx.getImageData(0, 0, 1280, 48).data;
          let value = 0;
          for (let bit = 0; bit < 24; bit += 1) {
            const x = 260 + bit * 40 + 18, y = 24, p = (y * 1280 + x) * 4;
            if ((data[p] + data[p + 1] + data[p + 2]) / 3 > 128) value += 2 ** bit;
          }
          const shown = performance.timeOrigin + meta.expectedDisplayTime;
          let sent = Math.floor(shown / M) * M + value;
          if (sent > shown + 1000) sent -= M;
          const latency = shown - sent;
          if (state.started) {
            state.frames += 1;
            if (lastFrames !== null && meta.presentedFrames > lastFrames + 1) state.skipped += meta.presentedFrames - lastFrames - 1;
            if (latency > 0 && latency < 3000) {
              state.video.push(latency);
              state.presentationLag.push(meta.expectedDisplayTime - meta.presentationTime);
            } else state.bad += 1;
          }
          lastFrames = meta.presentedFrames;
        }
      } catch { if (state.started) state.bad += 1; }
      video.requestVideoFrameCallback(onFrame);
    };
    video.requestVideoFrameCallback(onFrame);
  };
  addEventListener('load', start);
})();`;

const RTC_HOOK = String.raw`(() => {
  const Native = window.RTCPeerConnection;
  window.__pcs = [];
  window.RTCPeerConnection = function (...args) { const pc = new Native(...args); window.__pcs.push(pc); return pc; };
  window.RTCPeerConnection.prototype = Native.prototype;
  Object.setPrototypeOf(window.RTCPeerConnection, Native);
})();`;

// @degrade（主播頁）：網站設定影像 sender 的 degradationPreference 時改成 window.__probeDegradation。
// 只改網站本來就有帶的欄位，不額外加上；網站在瀏覽器拒絕時改成只設位元率的那一輪不受影響。
const HOST_OVERRIDES = String.raw`(() => {
  const native = RTCRtpSender.prototype.setParameters;
  window.__probeDegradation = null;
  window.__probeDegradationApplied = 0;
  // @maxkbps：網站設定影像 encodings 的 maxBitrate 時改成 window.__probeMaxBitrate（bps）；同樣只改網站有帶的欄位。
  window.__probeMaxBitrate = null;
  window.__probeMaxBitrateApplied = 0;
  RTCRtpSender.prototype.setParameters = function (parameters, ...rest) {
    const want = window.__probeDegradation;
    if (want && this.track?.kind === 'video' && parameters && typeof parameters === 'object' && 'degradationPreference' in parameters) {
      parameters.degradationPreference = want;
      window.__probeDegradationApplied += 1;
    }
    const cap = window.__probeMaxBitrate;
    if (cap && this.track?.kind === 'video' && Array.isArray(parameters?.encodings)) {
      for (const encoding of parameters.encodings) if ('maxBitrate' in encoding) { encoding.maxBitrate = cap; window.__probeMaxBitrateApplied += 1; }
    }
    return native.call(this, parameters, ...rest);
  };
})();`;

// 時間線（兩邊）：每隔一段時間記一次影像的 outbound／inbound getStats；Date.now() 是同一台電腦的時鐘。
const SAMPLER = String.raw`(() => {
  const OUT = ['frameWidth', 'frameHeight', 'framesEncoded', 'keyFramesEncoded', 'hugeFramesSent', 'bytesSent', 'targetBitrate',
    'qualityLimitationReason', 'qualityLimitationResolutionChanges', 'pliCount', 'firCount'];
  const IN = ['frameWidth', 'frameHeight', 'framesReceived', 'framesDecoded', 'keyFramesDecoded', 'bytesReceived', 'jitterBufferDelay',
    'jitterBufferTargetDelay', 'jitterBufferEmittedCount', 'framesDropped', 'freezeCount'];
  const pick = (stat, keys) => Object.fromEntries(keys.filter((key) => stat[key] !== undefined).map((key) => [key, stat[key]]));
  const state = { timer: null, busy: false, samples: [] };
  async function tick() {
    if (state.busy) return;
    state.busy = true;
    try {
      const pc = (window.__pcs || []).filter((item) => item.connectionState !== 'closed').pop();
      if (pc) {
        const report = await pc.getStats();
        const sample = { t: Date.now() };
        report.forEach((stat) => {
          if (stat.kind !== 'video') return;
          if (stat.type === 'outbound-rtp') sample.out = pick(stat, OUT);
          if (stat.type === 'inbound-rtp') sample.in = pick(stat, IN);
        });
        if (sample.out || sample.in) state.samples.push(sample);
      }
    } catch { /* 下一次再記 */ } finally { state.busy = false; }
  }
  window.__probeSampler = {
    start(ms) { this.stop(); state.samples = []; state.timer = setInterval(tick, ms); void tick(); return true; },
    stop() { if (state.timer) clearInterval(state.timer); state.timer = null; return state.samples.length; },
    take() { const samples = state.samples; state.samples = []; return samples; },
  };
})();`;

// getStats 摘要（在頁面內執行）。
const STATS = String.raw`(async () => {
  const out = [];
  for (const pc of window.__pcs || []) {
    if (pc.connectionState === 'closed') continue;
    const report = await pc.getStats();
    const item = { state: pc.connectionState, stats: {} };
    report.forEach((s) => {
      if (s.type === 'outbound-rtp' && s.kind === 'video') item.stats.outVideo = { frameWidth: s.frameWidth, frameHeight: s.frameHeight, framesPerSecond: s.framesPerSecond, framesEncoded: s.framesEncoded, totalEncodeTime: s.totalEncodeTime, encoderImplementation: s.encoderImplementation, qualityLimitationReason: s.qualityLimitationReason, codec: s.codecId && report.get(s.codecId)?.mimeType, bytesSent: s.bytesSent, totalPacketSendDelay: s.totalPacketSendDelay, packetsSent: s.packetsSent,
        keyFramesEncoded: s.keyFramesEncoded, hugeFramesSent: s.hugeFramesSent, qualityLimitationResolutionChanges: s.qualityLimitationResolutionChanges, qualityLimitationDurations: s.qualityLimitationDurations, pliCount: s.pliCount, firCount: s.firCount, nackCount: s.nackCount, qpSum: s.qpSum };
      if (s.type === 'outbound-rtp' && s.kind === 'audio') item.stats.outAudio = { packetsSent: s.packetsSent, codec: s.codecId && report.get(s.codecId)?.sdpFmtpLine, bytesSent: s.bytesSent };
      if (s.type === 'inbound-rtp' && s.kind === 'video') item.stats.inVideo = { frameWidth: s.frameWidth, frameHeight: s.frameHeight, framesPerSecond: s.framesPerSecond, framesDecoded: s.framesDecoded, framesDropped: s.framesDropped, freezeCount: s.freezeCount, totalFreezesDuration: s.totalFreezesDuration, jitterBufferDelay: s.jitterBufferDelay, jitterBufferTargetDelay: s.jitterBufferTargetDelay, jitterBufferMinimumDelay: s.jitterBufferMinimumDelay, jitterBufferEmittedCount: s.jitterBufferEmittedCount, totalDecodeTime: s.totalDecodeTime, totalProcessingDelay: s.totalProcessingDelay, totalAssemblyTime: s.totalAssemblyTime, decoderImplementation: s.decoderImplementation, codec: s.codecId && report.get(s.codecId)?.mimeType, framesReceived: s.framesReceived,
        keyFramesDecoded: s.keyFramesDecoded, bytesReceived: s.bytesReceived, totalInterFrameDelay: s.totalInterFrameDelay, totalSquaredInterFrameDelay: s.totalSquaredInterFrameDelay, pliCount: s.pliCount, firCount: s.firCount, nackCount: s.nackCount };
      if (s.type === 'inbound-rtp' && s.kind === 'audio') item.stats.inAudio = { jitterBufferDelay: s.jitterBufferDelay, jitterBufferTargetDelay: s.jitterBufferTargetDelay, jitterBufferEmittedCount: s.jitterBufferEmittedCount, concealedSamples: s.concealedSamples, totalSamplesReceived: s.totalSamplesReceived, packetsReceived: s.packetsReceived };
      if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') { item.stats.rtt = s.currentRoundTripTime; item.stats.bwe = s.availableOutgoingBitrate; }
      if (s.type === 'outbound-rtp' && s.kind === 'video') item.stats.targetBitrate = s.targetBitrate;
    });
    out.push(item);
  }
  return out;
})()`;

// ===== 統計 =====
const median = (values) => { if (!values.length) return null; const s = [...values].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const mean = (values) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : null);
const pct = (values, p) => { if (!values.length) return null; const s = [...values].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
const round = (value, digits = 1) => (value === null || value === undefined || !Number.isFinite(value) ? null : Math.round(value * 10 ** digits) / 10 ** digits);

function pairAudio(emits, detects) {
  const out = [];
  for (const detect of detects) {
    const emit = emits.filter((value) => value <= detect && detect - value < 900).pop();
    if (emit !== undefined) out.push(detect - emit);
  }
  return out;
}

function delta(after, before, key) {
  const a = after?.[key], b = before?.[key];
  return Number.isFinite(a) && Number.isFinite(b) ? a - b : null;
}

// 時間線：時間都從這條連線編出第一格起算（秒）。measure 是量測期間 [開始, 結束]（Date.now()）。
// 關鍵幀大小是估計值：關鍵幀所在的 250 ms 加上下一個 250 ms 送出的位元組，扣掉其他幀 × 附近一般幀大小的中位數
// （送出端的 pacer 會把大的一格分散在兩個區間送）。
function analyzeTimeline(hostSamples, viewerSamples, navigatedAt, measure) {
  const host = hostSamples.filter((s) => s.out && Number.isFinite(s.out.framesEncoded));
  const first = host.find((s) => s.out.framesEncoded > 0);
  if (!first) return null;
  // 第一次有 outbound 統計時可能已經編好第一格（含第一個關鍵幀）：前面補一個全為 0 的起點，才算得到它。
  if (host[0].out.framesEncoded > 0) host.unshift({ t: host[0].t - 250, out: { ...host[0].out, framesEncoded: 0, keyFramesEncoded: 0, bytesSent: 0, pliCount: 0, firCount: 0 } });
  const at = (t) => round((t - first.t) / 1000, 2);
  const path = [];
  for (const s of host) {
    const size = s.out.frameWidth ? `${s.out.frameWidth}x${s.out.frameHeight}` : null;
    if (size && path.at(-1)?.size !== size) path.push({ size, at: at(s.t) });
  }
  const rates = [];
  const deltaFrames = [];
  for (let i = 1; i < host.length; i += 1) {
    const dt = (host[i].t - host[i - 1].t) / 1000;
    const bytes = host[i].out.bytesSent - host[i - 1].out.bytesSent;
    const frames = host[i].out.framesEncoded - host[i - 1].out.framesEncoded;
    const keys = host[i].out.keyFramesEncoded - host[i - 1].out.keyFramesEncoded;
    if (dt > 0 && Number.isFinite(bytes)) rates.push({ t: host[i].t, kbps: (8 * bytes) / dt / 1000 });
    if (frames > 0 && keys === 0) deltaFrames.push({ i, t: host[i].t, bytes: bytes / frames });
  }
  const measureKbps = mean(rates.filter((r) => r.t > measure[0] && r.t <= measure[1]).map((r) => r.kbps));
  const rolling = rates.map((r) => ({ t: r.t, kbps: mean(rates.filter((x) => x.t > r.t - 1000 && x.t <= r.t).map((x) => x.kbps)) }));
  const stable = measureKbps ? rolling.find((r) => r.t - first.t >= 1000 && r.kbps >= 0.9 * measureKbps) : null;
  const reached720 = host.find((s) => s.out.frameWidth === 1280 && s.out.frameHeight === 720);
  const keyframes = [];
  for (let i = 1; i < host.length; i += 1) {
    const added = host[i].out.keyFramesEncoded - host[i - 1].out.keyFramesEncoded;
    if (!(added > 0)) continue;
    const j = Math.min(host.length - 1, i + 1);
    const frames = host[j].out.framesEncoded - host[i - 1].out.framesEncoded;
    const keys = host[j].out.keyFramesEncoded - host[i - 1].out.keyFramesEncoded;
    const bytes = host[j].out.bytesSent - host[i - 1].out.bytesSent;
    const typical = median(deltaFrames.filter((d) => Math.abs(d.t - host[i].t) <= 3000 && Math.abs(d.i - i) > 1).map((d) => d.bytes)) ?? 0;
    const resized = host[i].out.frameWidth !== host[i - 1].out.frameWidth || host[i].out.frameHeight !== host[i - 1].out.frameHeight;
    const requested = (host[i].out.pliCount ?? 0) + (host[i].out.firCount ?? 0) > (host[i - 1].out.pliCount ?? 0) + (host[i - 1].out.firCount ?? 0);
    keyframes.push({ at: at(host[i].t), count: added, kb: keys === 1 ? round((bytes - (frames - 1) * typical) / 1024, 1) : null,
      typicalKb: round(typical / 1024, 1), size: `${host[i].out.frameWidth}x${host[i].out.frameHeight}`, resized, requested });
  }
  // 觀眾端每秒的接收緩衝（實際與目標，ms／格）。
  const view = viewerSamples.filter((s) => s.in && Number.isFinite(s.in.jitterBufferEmittedCount));
  const perSecond = [];
  let start = view.find((s) => s.in.jitterBufferEmittedCount > 0);
  for (const s of view) {
    if (!start || s.t - start.t < 1000) continue;
    const emitted = s.in.jitterBufferEmittedCount - start.in.jitterBufferEmittedCount;
    if (emitted > 0) {
      perSecond.push({ at: at(s.t), delay: round(1000 * (s.in.jitterBufferDelay - start.in.jitterBufferDelay) / emitted),
        target: round(1000 * (s.in.jitterBufferTargetDelay - start.in.jitterBufferTargetDelay) / emitted) });
    }
    start = s;
  }
  const last = host.at(-1).out;
  const sized = keyframes.filter((k) => k.kb !== null);
  // 解析度變化：依主播端送出的大小（每 250 ms 一筆）；量測期間另外計數。
  let sizeChangesInMeasure = 0;
  for (let i = 1; i < host.length; i += 1) {
    const a = host[i - 1].out, b = host[i].out;
    if (a.frameWidth && b.frameWidth && (a.frameWidth !== b.frameWidth || a.frameHeight !== b.frameHeight)
      && host[i].t > measure[0] && host[i].t <= measure[1]) sizeChangesInMeasure += 1;
  }
  return {
    firstFrameAfterNavigate: round((first.t - navigatedAt) / 1000, 2), startSize: path[0]?.size ?? null, path,
    sizeChanges: Math.max(0, path.length - 1), sizeChangesInMeasure,
    t720: reached720 ? at(reached720.t) : null, tStableBitrate: stable ? at(stable.t) : null, measureKbps: round(measureKbps, 0),
    keyFrames: last.keyFramesEncoded ?? null, hugeFrames: last.hugeFramesSent ?? null, resolutionChanges: last.qualityLimitationResolutionChanges ?? null,
    keyframeRequests: (last.pliCount ?? 0) + (last.firCount ?? 0), keyframes,
    firstKeyframeKb: sized[0]?.kb ?? null, maxKeyframeKb: sized.length ? Math.max(...sized.map((k) => k.kb)) : null, jitterPerSecond: perSecond,
  };
}

// 主播端的影格時間（HOST_RELAY 的診斷）：rows 是 [時間戳記 µs, 交付時間 ms]，只取量測期間。
// 交付延遲 ＝ 交付時間 − 時間戳記；先扣掉線性趨勢（鏡頭時鐘與系統時鐘的漂移），標準差就是交付的抖動。
// 多出的延遲 ＝ 每格交付延遲 − 下緣（1 百分位）：WebRTC 對齊鏡頭時間戳記時大致貼著下緣，
// 所以改用交付時間戳記（@relay=restamp）時，觀眾端算的 captureTime 延遲會少算這一段的平均。
function deliveryStats(rows, window) {
  if (!Array.isArray(rows)) return rows ? { error: String(rows) } : null;
  const list = rows.filter(([, at]) => at >= window[0] && at <= window[1]);
  if (list.length < 30) return { n: list.length };
  const stamp = list.map(([us]) => us / 1000), at = list.map(([, ms]) => ms);
  const intervals = (values) => values.slice(1).map((value, i) => value - values[i]);
  const sd = (values) => { const m = mean(values); return Math.sqrt(mean(values.map((x) => (x - m) ** 2))); };
  const delay = at.map((ms, i) => ms - stamp[i]);
  const mx = mean(stamp), my = mean(delay);
  const slope = stamp.reduce((s, x, i) => s + (x - mx) * (delay[i] - my), 0) / stamp.reduce((s, x) => s + (x - mx) ** 2, 0);
  const residual = delay.map((d, i) => d - (my + slope * (stamp[i] - mx)));
  const floor = pct(residual, 0.01);
  const excess = residual.map((r) => r - floor);
  const stampIntervals = intervals(stamp), deliveryIntervals = intervals(at);
  return {
    n: list.length, stampIntervalMs: round(mean(stampIntervals), 2), stampIntervalSd: round(sd(stampIntervals), 2),
    deliveryIntervalMs: round(mean(deliveryIntervals), 2), deliveryIntervalSd: round(sd(deliveryIntervals), 2),
    delaySd: round(sd(residual), 2), excessMean: round(mean(excess), 2), excessP95: round(pct(excess, 0.95), 2), driftPpm: round(slope * 1e6, 0),
  };
}

// ===== 回合 =====
// plan 項目：<mode>[@選項,...]，例如 ultra、low@540p60、ultra@capture=720p30。
function parseRound(text) {
  const [mode, ...rest] = text.split("@");
  // 模式寫錯時網站會默默用預設的「低延遲」，所以這裡就擋下（例如把 ultra@read=4 寫成 ultra+read=4）。
  if (!["normal", "low", "ultra"].includes(mode)) throw new Error(`回合「${text}」的直播延遲模式不正確：設定要寫在 @ 後面，多個用 + 連接。`);
  const spec = { label: text, mode, capture: null, viewer: {} };
  for (const part of rest.join("@").split("+").filter(Boolean)) {
    const match = part.match(/^(\d+)p(\d+)$/);
    if (match) spec.capture = { height: Number(match[1]), fps: Number(match[2]) };
    else { const [key, value] = part.split("="); spec.viewer[key] = value ?? true; }
  }
  if (spec.viewer.mcap !== undefined && (!spec.viewer.measure || !/^(1080|720|540|360)p\d+$/.test(String(spec.viewer.mcap)))) {
    throw new Error(`回合「${text}」的 @mcap 要寫成例如 mcap=720p60，並和 @measure 一起用。`);
  }
  return spec;
}

const plan = planText.split(",").map(parseRound);
const results = { started: new Date().toISOString(), base, warm: WARM, measure: MEASURE, rounds: [] };
const hostBrowser = await launch("host", 9411);
const viewerBrowser = await launch("viewer", 9412);
results.chrome = hostBrowser.version;
const host = await openPage(hostBrowser, "host", [RTC_HOOK, HOST_OVERRIDES, SAMPLER, HOST_INJECT, HOST_RELAY], [1600, 900]);
const viewer = await openPage(viewerBrowser, "viewer", [RTC_HOOK, SAMPLER, VIEWER_INJECT], VIEWER_SIZE);
const stamp = Date.now().toString(36).slice(-5);
await register(host, `lf_h_${stamp}`);
await register(viewer, `lf_v_${stamp}`);

async function startBroadcast(spec) {
  const sizes = { 1080: [1920, 1080], 720: [1280, 720], 540: [960, 540], 360: [640, 360] };
  const capture = spec.capture ? { width: sizes[spec.capture.height][0], height: sizes[spec.capture.height][1], fps: spec.capture.fps } : {};
  if (spec.viewer.fakecam) capture.fakecam = true;
  if (spec.viewer.noise) capture.noise = Number(spec.viewer.noise);
  if (spec.viewer.relay) capture.relay = spec.viewer.relay;
  await navigate(host, "/broadcast");
  await evaluate(host, `(() => { localStorage.setItem('streamtogether.latencyMode', JSON.stringify({ mode: ${JSON.stringify(spec.mode)}, resolution: 'auto', fps: 'auto' }));
    localStorage.setItem('probe.config', ${JSON.stringify(JSON.stringify(capture))}); return true; })()`);
  await navigate(host, "/broadcast");
  await waitFor(host, "!!document.getElementById('start-broadcast') && !document.getElementById('start-broadcast').disabled", 30000);
  await evaluate(host, `(() => { const t = document.getElementById('stream-title'); if (t) { t.value = '延遲量測'; t.dispatchEvent(new Event('input', { bubbles: true })); }
    const s = document.getElementById('stream-category'); if (s && !s.value && s.options.length > 1) { s.value = s.options[1].value; s.dispatchEvent(new Event('change', { bubbles: true })); } return true; })()`);
  await evaluate(host, "document.getElementById('start-broadcast').click(), true");
  await waitFor(host, "!document.getElementById('stop-broadcast').disabled", 30000);
  // @vp8：觀眾連上前讓主播改用 VP8（latency-mode.js 原本只在偵測到軟體 H.264 時這樣做）。
  // @measure：觀眾連上前開延遲量測模式（主播頁的按鈕）；之後連上的觀眾直接套用（Opus 每包 10 ms、精簡顯示）。
  if (spec.viewer.measure) {
    await waitFor(host, "!!document.getElementById('measure-toggle') && !document.getElementById('measure-toggle').disabled", 15000);
    await evaluate(host, "document.getElementById('measure-toggle').click(), true");
    await waitFor(host, "document.getElementById('measure-toggle').textContent === '延遲量測模式：開'", 20000);
    await sleep(1500);
  }
  // @mcap：觀眾連上前，用網站自己的 setMeasure（鏡頭 applyConstraints、重新套用每位觀眾的 sender 參數）改量測模式的擷取。
  if (spec.viewer.mcap) {
    const [, height, fps] = String(spec.viewer.mcap).match(/^(\d+)p(\d+)$/);
    const [width] = sizes[height];
    await evaluate(host, `globalThis.StreamTogetherLatencyMode.setMeasure({ width: ${width}, height: ${Number(height)}, fps: ${Number(fps)} }).then(() => true)`);
    await sleep(500);
  }
  // 要等主播頁真的進入直播（live() 有值）才設定；開播中呼叫的 sync() 會把它重設回 H.264。
  if (spec.viewer.vp8) {
    await waitFor(host, "!!globalThis.StreamTogetherLatencyMode?.host?.live?.()", 15000);
    await evaluate(host, "(() => { const m = globalThis.StreamTogetherLatencyMode; if (m) m.h264 = false; return !!m; })()");
  }
  // 每回合都記下 answer 實際帶的 x-google-start-bitrate；有 @start 時才改成指定的 kbps。
  const startKbps = spec.viewer.start ? Number(spec.viewer.start) : null;
  await evaluate(host, `(() => { const m = globalThis.StreamTogetherLatencyMode; if (!m || typeof m.answer !== 'function') return false;
    const original = m.answer.bind(m); const kbps = ${JSON.stringify(startKbps)}; window.__probeStartSeen = [];
    m.answer = (description, count) => { const out = original(description, count); if (!out?.sdp) return out;
      const sdp = kbps ? out.sdp.replace(/x-google-start-bitrate=\\d+/g, 'x-google-start-bitrate=' + kbps) : out.sdp;
      window.__probeStartSeen.push([...sdp.matchAll(/x-google-start-bitrate=(\\d+)/g)].map((m) => Number(m[1])));
      return sdp === out.sdp ? out : { type: out.type, sdp }; };
    return true; })()`);
  const DEGRADE = { resolution: "maintain-resolution", framerate: "maintain-framerate", balanced: "balanced" };
  if (spec.viewer.degrade) await evaluate(host, `window.__probeDegradation = ${JSON.stringify(DEGRADE[spec.viewer.degrade] ?? spec.viewer.degrade)}, true`);
  if (spec.viewer.maxkbps) await evaluate(host, `window.__probeMaxBitrate = ${Math.round(Number(spec.viewer.maxkbps) * 1000)}, true`);
}

async function stopBroadcast() {
  try {
    await evaluate(host, "(() => { const b = document.getElementById('stop-broadcast'); if (b && !b.disabled) b.click(); return true; })()");
    await waitFor(host, "document.getElementById('stop-broadcast').disabled", 15000);
  } catch { /* 下一回合重新整理 */ }
}

async function runLatencyTest() {
  await waitFor(host, "!document.getElementById('latency-test').disabled", 20000);
  await evaluate(host, "document.getElementById('latency-test').click(), true");
  await sleep(3000);
  await waitFor(viewer, "(() => { const items = [...document.querySelectorAll('#latency-results li')]; const status = document.getElementById('latency-status')?.textContent || ''; return (items.length >= 10 && !items.some((li) => /等待中/.test(li.textContent))) || /中斷|取消|逾時/.test(status); })()", 60000, 500);
  await sleep(1500);
  const hostStatus = await evaluate(host, "document.getElementById('latency-test-status')?.textContent");
  return evaluate(viewer, "({ summary: document.getElementById('latency-summary')?.textContent, audio: document.getElementById('latency-audio-summary')?.textContent, status: document.getElementById('latency-status')?.textContent, items: [...document.querySelectorAll('#latency-results li')].map((li) => li.textContent.trim()) })").then((v) => ({ ...v, hostStatus }));
}

for (const [index, spec] of plan.entries()) {
  const record = { index, ...spec, at: new Date().toISOString() };
  console.log(`round ${index + 1}/${plan.length}: ${spec.label}`);
  try {
    await startBroadcast(spec);
    await evaluate(viewer, `localStorage.setItem('probe.readEvery', ${JSON.stringify(String(spec.viewer.read ?? 1))}), true`);
    await evaluate(host, "window.__probeSampler.start(250)");
    const navigatedAt = Date.now();
    await navigate(viewer, "/watch");
    await evaluate(viewer, "window.__probeSampler.start(250)");
    for (const [key, value] of Object.entries(spec.viewer)) {
      if (key === "eval") await evaluate(viewer, decodeURIComponent(value));
    }
    await waitFor(viewer, "(() => { const v = document.getElementById('remote-video'); return v && v.readyState >= 2 && !v.paused && v.videoWidth > 0; })()", 40000);
    if (spec.viewer.after) await evaluate(viewer, decodeURIComponent(spec.viewer.after));
    // @view=compact／element／native：觀眾端的顯示方式（實驗 4）。全螢幕要使用者手勢，CDP 的 userGesture 會帶上。
    const VIEW_ACTIONS = {
      compact: "(() => { globalThis.StreamTogetherMeasure?.apply?.(true); return !!globalThis.StreamTogetherMeasure; })()",
      element: "document.getElementById('watch-player').requestFullscreen().then(() => !!document.fullscreenElement)",
      native: "document.getElementById('remote-video').requestFullscreen().then(() => !!document.fullscreenElement)",
    };
    if (spec.viewer.view && VIEW_ACTIONS[spec.viewer.view]) record.view = await evaluate(viewer, VIEW_ACTIONS[spec.viewer.view]).catch((error) => String(error));
    await sleep(WARM);
    const before = { host: await evaluate(host, STATS), viewer: await evaluate(viewer, STATS) };
    await evaluate(host, "window.__probe.started = true, window.__probe.emits = [], window.__probe.selfDetects = [], true");
    await evaluate(viewer, "(() => { const p = window.__probe; p.started = true; p.video = []; p.bad = 0; p.frames = 0; p.skipped = 0; p.detects = []; p.presentationLag = []; p.capture = []; return true; })()");
    const hostFramesBefore = await evaluate(host, "({ frames: window.__probe.frames, drawMs: window.__probe.drawMs })");
    const measureStart = Date.now();
    await sleep(MEASURE);
    const measureEnd = Date.now();
    await evaluate(viewer, "window.__probe.started = false, true");
    await evaluate(host, "window.__probe.started = false, true");
    const hostProbe = await evaluate(host, "({ gum: window.__probe.gum, applied: window.__probe.applied, emits: window.__probe.emits, self: window.__probe.selfDetects, frames: window.__probe.frames, drawMs: window.__probe.drawMs, width: window.__probe.width, height: window.__probe.height, fps: window.__probe.fps })");
    const viewerProbe = await evaluate(viewer, "({ video: window.__probe.video, bad: window.__probe.bad, frames: window.__probe.frames, skipped: window.__probe.skipped, detects: window.__probe.detects, lag: window.__probe.presentationLag, capture: window.__probe.capture, audioError: window.__probe.audioError || null })");
    const after = { host: await evaluate(host, STATS), viewer: await evaluate(viewer, STATS) };
    const samples = {
      host: await evaluate(host, "(window.__probeSampler.stop(), window.__probeSampler.take())"),
      viewer: await evaluate(viewer, "(window.__probeSampler.stop(), window.__probeSampler.take())"),
    };
    const senderSettings = await evaluate(host, `(() => ({
      degradationPreference: (window.__pcs || []).filter((pc) => pc.connectionState !== 'closed').flatMap((pc) => pc.getSenders())
        .filter((s) => s.track?.kind === 'video').map((s) => s.getParameters().degradationPreference ?? null),
      maxBitrate: (window.__pcs || []).filter((pc) => pc.connectionState !== 'closed').flatMap((pc) => pc.getSenders())
        .filter((s) => s.track?.kind === 'video').flatMap((s) => (s.getParameters().encodings || []).map((e) => e.maxBitrate ?? null)),
      overridesApplied: window.__probeDegradationApplied ?? 0, maxBitrateOverrides: window.__probeMaxBitrateApplied ?? 0, startBitrateInAnswer: window.__probeStartSeen ?? null,
      h264: globalThis.StreamTogetherLatencyMode?.h264 ?? null }))()`);
    const timeline = analyzeTimeline(samples.host, samples.viewer, navigatedAt, [measureStart, measureEnd]);
    const timingRows = await evaluate(host, "window.__probeTiming?.take ? window.__probeTiming.take() : (window.__probeTiming?.error ?? null)").catch((error) => String(error));
    const timing = deliveryStats(timingRows, [measureStart, measureEnd]);
    const relayStats = await evaluate(host, "window.__probeRelay ?? null").catch(() => null);
    const v = viewerProbe.video;
    const audioRaw = pairAudio(hostProbe.emits, viewerProbe.detects);
    const selfRaw = pairAudio(hostProbe.emits, hostProbe.self);
    const inV0 = before.viewer[0]?.stats.inVideo, inV1 = after.viewer.find((p) => p.stats.inVideo)?.stats.inVideo;
    const inA0 = before.viewer[0]?.stats.inAudio, inA1 = after.viewer.find((p) => p.stats.inAudio)?.stats.inAudio;
    const out0 = before.host[0]?.stats.outVideo, out1 = after.host.find((p) => p.stats.outVideo)?.stats.outVideo;
    const emitted = delta(inV1, inV0, "jitterBufferEmittedCount");
    const audioEmitted = delta(inA1, inA0, "jitterBufferEmittedCount");
    const encoded = delta(out1, out0, "framesEncoded");
    record.result = {
      video: { n: v.length, mean: round(mean(v)), median: round(median(v)), p95: round(pct(v, 0.95)), min: round(Math.min(...v)), bad: viewerProbe.bad, skipped: viewerProbe.skipped, displayLag: round(median(viewerProbe.lag)), captureN: viewerProbe.capture.length, captureMedian: round(median(viewerProbe.capture)) },
      audio: { n: audioRaw.length, rawMedian: round(median(audioRaw)), rawMean: round(mean(audioRaw)), selfMedian: round(median(selfRaw)), median: round(median(audioRaw) - median(selfRaw)), error: viewerProbe.audioError },
      viewer: {
        size: inV1 ? `${inV1.frameWidth}x${inV1.frameHeight}` : null, fps: inV1?.framesPerSecond ?? null, codec: inV1?.codec ?? null, decoder: inV1?.decoderImplementation ?? null,
        jitterVideoMs: emitted ? round(1000 * delta(inV1, inV0, "jitterBufferDelay") / emitted) : null,
        jitterTargetVideoMs: emitted ? round(1000 * delta(inV1, inV0, "jitterBufferTargetDelay") / emitted) : null,
        decodeMs: delta(inV1, inV0, "framesDecoded") ? round(1000 * delta(inV1, inV0, "totalDecodeTime") / delta(inV1, inV0, "framesDecoded"), 2) : null,
        framesDropped: delta(inV1, inV0, "framesDropped"), freezes: delta(inV1, inV0, "freezeCount"),
        keyFramesDecoded: inV1?.keyFramesDecoded ?? null,
        freezeSeconds: round(delta(inV1, inV0, "totalFreezesDuration"), 2),
        decodedFps: delta(inV1, inV0, "framesDecoded") !== null ? round(delta(inV1, inV0, "framesDecoded") / (MEASURE / 1000), 1) : null,
        avgFrameKB: delta(inV1, inV0, "framesReceived") ? round(delta(inV1, inV0, "bytesReceived") / delta(inV1, inV0, "framesReceived") / 1024, 1) : null,
        interFrameStdMs: (() => {
          const n = delta(inV1, inV0, "framesDecoded"), sum = delta(inV1, inV0, "totalInterFrameDelay"), squares = delta(inV1, inV0, "totalSquaredInterFrameDelay");
          return n > 1 && sum !== null && squares !== null ? round(1000 * Math.sqrt(Math.max(0, squares / n - (sum / n) ** 2)), 2) : null;
        })(),
        jitterAudioMs: audioEmitted ? round(1000 * delta(inA1, inA0, "jitterBufferDelay") / audioEmitted) : null,
        concealedPct: delta(inA1, inA0, "totalSamplesReceived") ? round(100 * delta(inA1, inA0, "concealedSamples") / delta(inA1, inA0, "totalSamplesReceived"), 2) : null,
        audioPacketsPerSecond: round(delta(inA1, inA0, "packetsReceived") / (MEASURE / 1000)),
        rtt: after.viewer.find((p) => p.stats.rtt !== undefined)?.stats.rtt ?? null,
      },
      host: {
        size: out1 ? `${out1.frameWidth}x${out1.frameHeight}` : null, fps: out1?.framesPerSecond ?? null, codec: out1?.codec ?? null, encoder: out1?.encoderImplementation ?? null,
        encodeMs: encoded ? round(1000 * delta(out1, out0, "totalEncodeTime") / encoded, 2) : null,
        frameKB: encoded ? round(delta(out1, out0, "bytesSent") / encoded / 1024, 1) : null, kbps: round(8 * delta(out1, out0, "bytesSent") / (MEASURE / 1000) / 1000, 0), limit: out1?.qualityLimitationReason ?? null,
        sendDelayMs: delta(out1, out0, "packetsSent") ? round(1000 * delta(out1, out0, "totalPacketSendDelay") / delta(out1, out0, "packetsSent"), 2) : null,
        synthFps: round((hostProbe.frames - hostFramesBefore.frames) / (MEASURE / 1000)), drawMs: round((hostProbe.drawMs - hostFramesBefore.drawMs) / Math.max(1, hostProbe.frames - hostFramesBefore.frames), 2),
        capture: `${hostProbe.width}x${hostProbe.height}@${hostProbe.fps}`, gum: hostProbe.gum, applied: hostProbe.applied,
        bweKbps: round((after.host.find((p) => p.stats.bwe)?.stats.bwe ?? NaN) / 1000, 0), targetKbps: round((after.host.find((p) => p.stats.targetBitrate)?.stats.targetBitrate ?? NaN) / 1000, 0),
        keyFramesMeasure: delta(out1, out0, "keyFramesEncoded"), qp: encoded ? round(delta(out1, out0, "qpSum") / encoded, 1) : null,
        encodedFps: encoded ? round(encoded / (MEASURE / 1000), 1) : null,
        limitSeconds: out1?.qualityLimitationDurations ? Object.fromEntries(Object.entries(out1.qualityLimitationDurations)
          .map(([reason, seconds]) => [reason, round(seconds - (out0?.qualityLimitationDurations?.[reason] ?? 0), 1)]).filter(([, seconds]) => seconds > 0)) : null,
      },
    };
    record.sender = senderSettings;
    record.timeline = timeline;
    record.samples = samples;
    record.timing = timing;
    record.relay = relayStats;
    if (RUN_TEST) {
      try { record.test = await runLatencyTest(); } catch (error) { record.test = { error: String(error).slice(0, 300) }; }
    }
    const r = record.result;
    console.log(`  video mean ${r.video.mean} median ${r.video.median} capT ${r.video.captureMedian}(${r.video.captureN}) p95 ${r.video.p95} n ${r.video.n} | audio ${r.audio.median} (raw ${r.audio.rawMedian}, self ${r.audio.selfMedian}, n ${r.audio.n}) | ${r.viewer.size} ${r.viewer.codec} ${r.viewer.fps}fps jb ${r.viewer.jitterVideoMs} | host ${r.host.capture} enc ${r.host.encodeMs}${record.test ? ` | test ${record.test.summary ?? record.test.error}` : ""}`);
    if (timeline) {
      console.log(`  jbT ${r.viewer.jitterTargetVideoMs} avgKB ${r.viewer.avgFrameKB} kf ${timeline.keyFrames} (first ${timeline.firstKeyframeKb}KB max ${timeline.maxKeyframeKb}KB) huge ${timeline.hugeFrames} resCh ${timeline.resolutionChanges} start ${timeline.startSize} t720 ${timeline.t720}s stable ${timeline.tStableBitrate}s ${r.host.kbps}kbps qp ${r.host.qp} drop ${r.viewer.framesDropped} frz ${r.viewer.freezes} | deg ${senderSettings.degradationPreference} startKbps ${JSON.stringify(senderSettings.startBitrateInAnswer)}`);
    }
    console.log(`  freeze ${r.viewer.freezes} (${r.viewer.freezeSeconds}s) sizeChanges ${timeline?.sizeChanges} (in measure ${timeline?.sizeChangesInMeasure}) fps ${r.viewer.decodedFps}/${r.host.encodedFps} limit ${r.host.limit} ${JSON.stringify(r.host.limitSeconds)} maxBitrate ${JSON.stringify(senderSettings.maxBitrate)}`);
    console.log(`  timing ${timing ? `n ${timing.n} delaySd ${timing.delaySd} excess ${timing.excessMean} stampSd ${timing.stampIntervalSd} deliverySd ${timing.deliveryIntervalSd}${timing.error ? ` error ${timing.error}` : ""}` : "none"}${relayStats ? ` | relay ${relayStats.mode} frames ${relayStats.frames} dropped ${relayStats.dropped}${relayStats.error ? ` error ${relayStats.error}` : ""}` : ""}`);
  } catch (error) {
    record.error = String(error?.stack || error).slice(0, 600);
    console.log("  ERROR", record.error);
  }
  if (spec.viewer.view) await evaluate(viewer, "(async () => { if (document.fullscreenElement) await document.exitFullscreen(); globalThis.StreamTogetherMeasure?.apply?.(false); return true; })()").catch(() => null);
  if (HOST_REAL) record.camera = await evaluate(host, "(() => { const t = document.getElementById('local-video')?.srcObject?.getVideoTracks?.()[0]; return t ? { settings: t.getSettings(), capabilities: t.getCapabilities?.() ?? null, label: t.label ? '(有標籤)' : null } : null; })()").catch(() => null);
  record.console = { host: host.console.splice(0), viewer: viewer.console.splice(0) };
  results.rounds.push(record);
  writeFileSync(join(outDir, `${NAME}.json`), JSON.stringify(results, null, 2));
  await stopBroadcast();
  await sleep(1500);
}
results.finished = new Date().toISOString();
writeFileSync(join(outDir, `${NAME}.json`), JSON.stringify(results, null, 2));
hostBrowser.proc.kill();
viewerBrowser.proc.kill();
process.exit(0);
