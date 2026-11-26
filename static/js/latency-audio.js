/** 延遲測試加上聲音：主播在直播聲音裡送出短促的測試音，觀眾端偵測後顯示「聲音延遲」。
 *
 * 主播後台（#latency-tone-note）：globalThis.StreamTogetherLatencyTone
 * - start()：測試開始時把測試音產生器接進混音器（有混音器時聲音才能多加一個來源；測試期間 broadcast.js 經混音器送出）。
 * - beep()：每個編號換新的時候呼叫，回傳測試音真正開始的時間（本機 performance.now()），broadcast.js 換成伺服器時間後
 *   放進 latency:mark 的 audio_sent_at。沒辦法送測試音時回傳 null，畫面延遲照常。
 * - stop()：測試結束時拿掉產生器；broadcast.js 之後依原本的規則決定要不要繼續經混音器。
 * 觀看頁（#latency-audio-summary）：globalThis.StreamTogetherLatencyAudio
 * - start({ video })：把觀看中的聲音接進偵測器；setClock(clock)：與畫面共用的時鐘校正；mark(data)：主播的 audio_sent_at；
 *   finish(videoSummary)：顯示聲音延遲，以及和畫面延遲的差距。
 * broadcast.js、watch.js 只經這兩個掛勾使用；沒載入時行為與原本相同。
 */

const WORKLET_URL = new URL("./latency-audio-worklet.js", import.meta.url).href;
const BEEP_TIMEOUT_MS = 200;
// 測試音送出後，最晚多久內聽到才算數。
const MAX_AUDIO_LATENCY_MS = 1000;

const toLocal = (epochMs) => epochMs - globalThis.performance.timeOrigin;

export class LatencyTone {
  constructor({ note } = {}, { workletUrl = WORKLET_URL } = {}) {
    this.note = note;
    this.workletUrl = workletUrl;
    this.host = null;
    this.node = null;
    this.mixer = null;
    this.active = false;
    this.loaded = new WeakSet();
  }

  // broadcast.js 提供：ensureMixer()（建立或沿用混音器，並經混音器送出）。
  attach(host) {
    this.host = host;
  }

  async start() {
    this.active = true;
    this.render("測試期間直播聲音裡會有每秒一聲的短促測試音（音量很小）；請先不要說話或唱歌。");
    const mixer = this.host?.ensureMixer?.();
    const context = mixer?.context;
    if (!context?.audioWorklet || typeof globalThis.AudioWorkletNode !== "function") {
      this.render("這個瀏覽器無法送出測試音，這次只量畫面延遲。");
      return false;
    }
    try {
      if (!this.loaded.has(context)) {
        await context.audioWorklet.addModule(this.workletUrl);
        this.loaded.add(context);
      }
      if (!this.active) return false;
      this.node = new globalThis.AudioWorkletNode(context, "streamtogether-latency-tone", { outputChannelCount: [1] });
      this.node.connect(mixer.destination);
      this.mixer = mixer;
      return true;
    } catch {
      this.node = null;
      this.render("測試音無法啟動，這次只量畫面延遲。");
      return false;
    }
  }

  beep() {
    const node = this.node;
    if (!this.active || !node) return Promise.resolve(null);
    return new Promise((resolve) => {
      const timer = setTimeout(() => { node.port.onmessage = null; resolve(null); }, BEEP_TIMEOUT_MS);
      node.port.onmessage = (event) => {
        clearTimeout(timer);
        node.port.onmessage = null;
        resolve(Number.isFinite(event.data?.started) ? toLocal(event.data.started) : null);
      };
      node.port.postMessage("beep");
    });
  }

  stop() {
    this.active = false;
    try { this.node?.disconnect(); } catch { /* 混音器已關閉 */ }
    this.node = null;
    this.mixer = null;
    this.render("");
  }

  render(text) {
    if (!this.note) return;
    if (this.note.textContent !== text) this.note.textContent = text;
    this.note.hidden = !text;
  }
}

/** 聲音延遲：每個編號取送出後第一次偵測到的時間。clock.offset 是「伺服器時間 − 本機時間」。 */
export function audioResults(marks, detections, clock) {
  const results = [];
  for (const [seq, sentAt] of [...marks.entries()].sort((a, b) => a[0] - b[0])) {
    if (!clock) {
      results.push({ seq, status: "no-clock" });
      continue;
    }
    const localSent = sentAt - clock.offset;
    const hit = detections.find((time) => time >= localSent - 20 && time <= localSent + MAX_AUDIO_LATENCY_MS);
    results.push(hit === undefined ? { seq, status: "missing" } : { seq, status: "measured", latencyMs: hit - localSent });
  }
  return results;
}

export function summarizeAudio(results) {
  const measured = results.filter((item) => item.status === "measured").map((item) => item.latencyMs);
  if (!measured.length) return { count: 0, samples: results.length };
  return {
    count: measured.length, samples: results.length,
    averageMs: measured.reduce((sum, value) => sum + value, 0) / measured.length,
    minMs: Math.min(...measured), maxMs: Math.max(...measured),
  };
}

export function formatAudioSummary(summary, videoSummary, { unsupported = false, needsGesture = false } = {}) {
  if (unsupported) return "聲音延遲：這個瀏覽器無法偵測測試音。";
  if (needsGesture) return "聲音延遲：請點一下頁面任何地方，讓瀏覽器開始偵測測試音。";
  if (!summary.samples) return "聲音延遲：主播沒有送出測試音（主播的瀏覽器可能不支援）。";
  if (!summary.count) return `聲音延遲：沒有偵測到測試音（0／${summary.samples} 次）；請確認有聽到直播聲音。`;
  const ms = (value) => Math.round(value);
  let text = `聲音延遲：平均 ${ms(summary.averageMs)} ms（最小 ${ms(summary.minMs)}、最大 ${ms(summary.maxMs)}；成功 ${summary.count}／${summary.samples} 次）`;
  if (videoSummary?.count) {
    const gap = summary.averageMs - videoSummary.averageMs;
    text += gap >= 0 ? `，聲音比畫面晚 ${ms(gap)} ms` : `，聲音比畫面早 ${ms(-gap)} ms`;
  }
  return `${text}。測試期間聲音經過混音器，比平常多約 20 ms；另含這台電腦偵測測試音的處理。`;
}

export class LatencyListener {
  constructor({ summary } = {}, { workletUrl = WORKLET_URL, doc = globalThis.document } = {}) {
    this.el = summary;
    this.workletUrl = workletUrl;
    this.doc = doc;
    this.reset();
  }

  reset() {
    this.marks = new Map();
    this.detections = [];
    this.clock = null;
    this.context = null;
    this.unsupported = false;
    this.needsGesture = false;
    this.videoSummary = null;
    this.running = false;
  }

  async start({ video } = {}) {
    this.stopContext();
    this.reset();
    this.running = true;
    this.render();
    const track = video?.srcObject?.getAudioTracks?.()[0];
    const ContextClass = globalThis.AudioContext;
    if (!track || typeof ContextClass !== "function" || typeof globalThis.AudioWorkletNode !== "function") {
      this.unsupported = true;
      this.render();
      return false;
    }
    try {
      const context = new ContextClass({ latencyHint: "interactive" });
      this.context = context;
      await context.audioWorklet.addModule(this.workletUrl);
      if (this.context !== context) return false;
      const source = context.createMediaStreamSource(new MediaStream([track]));
      const detector = new globalThis.AudioWorkletNode(context, "streamtogether-latency-detector");
      detector.port.onmessage = (event) => {
        if (Number.isFinite(event.data?.at)) this.detections.push(toLocal(event.data.at));
      };
      // 偵測器要接到輸出才會被處理；音量 0，不會多放一次聲音。
      const mute = context.createGain();
      mute.gain.value = 0;
      source.connect(detector).connect(mute).connect(context.destination);
      if (context.state === "suspended") await context.resume().catch(() => {});
      if (context.state === "suspended") {
        // 瀏覽器要求使用者先操作頁面才能開始處理聲音。
        this.needsGesture = true;
        const resume = () => {
          void context.resume().then(() => { this.needsGesture = false; this.render(); }, () => {});
        };
        this.doc?.addEventListener?.("pointerdown", resume, { once: true });
        this.doc?.addEventListener?.("keydown", resume, { once: true });
      }
      this.render();
      return true;
    } catch {
      this.unsupported = true;
      this.stopContext();
      this.render();
      return false;
    }
  }

  setClock(clock) {
    this.clock = clock;
    this.render();
  }

  mark(data) {
    if (!Number.isInteger(data?.seq) || !Number.isFinite(data?.audio_sent_at) || this.marks.has(data.seq)) return;
    this.marks.set(data.seq, data.audio_sent_at);
    this.render();
  }

  finish(videoSummary) {
    this.videoSummary = videoSummary || null;
    this.running = false;
    // 最後一聲可能還在路上：等一下再關掉偵測器。
    setTimeout(() => {
      this.stopContext();
      this.render();
    }, MAX_AUDIO_LATENCY_MS);
    this.render();
  }

  stopContext() {
    const context = this.context;
    this.context = null;
    if (context && context.state !== "closed") void context.close().catch(() => {});
  }

  summary() {
    return summarizeAudio(audioResults(this.marks, this.detections, this.clock));
  }

  render() {
    if (!this.el) return;
    const text = this.running && !this.marks.size && !this.unsupported && !this.needsGesture
      ? "聲音延遲：測試中…"
      : formatAudioSummary(this.summary(), this.videoSummary, { unsupported: this.unsupported, needsGesture: this.needsGesture });
    if (this.el.textContent !== text) this.el.textContent = text;
    this.el.hidden = false;
  }
}

export function initLatencyAudio(doc = globalThis.document) {
  const note = doc?.getElementById?.("latency-tone-note");
  if (note) globalThis.StreamTogetherLatencyTone = new LatencyTone({ note });
  const summary = doc?.getElementById?.("latency-audio-summary");
  if (summary) globalThis.StreamTogetherLatencyAudio = new LatencyListener({ summary }, { doc });
}

initLatencyAudio(globalThis.document);
