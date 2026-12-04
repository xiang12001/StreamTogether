/** 直播延遲模式（#80）：主播後台「直播延遲」一般／低延遲／超低延遲（預設低延遲），以及觀看頁跟著模式調整播放緩衝。
 *
 * 量測（無頭 Chrome、接近真實的合成畫面，見交接資料的延遲報告「畫質與解析度」）決定的設定：
 * - 低延遲：720p／30 fps。觀眾 2 位以內且這台電腦有 H.264 硬體編碼時用 H.264、每位上限 4 Mbps；
 *   其餘用 VP8，上限與原本相同（每位 2.5 Mbps、總預算 6 Mbps 平分）。起始位元率 2 Mbps，觀眾約 2～3 秒就是 720p。
 * - 超低延遲：同上但 60 fps（鏡頭支援時）；畫面延遲比 30 fps 少約 20 ms。
 * - 一般：1080p／30 fps、上限 6 Mbps；觀眾端播放緩衝多留 VIEWER_BUFFER_MS，網路不穩時比較不卡。
 * 觀眾 3 位以上一律 VP8、不改起始位元率（H.264 硬體編碼在多人時會塞車）。
 *
 * 直播中切換：鏡頭用 applyConstraints 改解析度與幀率、sender 用 setParameters 改位元率與編碼器
 * （encodings[].codec，兩種編碼器在開播時都已協商好），觀眾端改 jitterBufferTarget——都不重新協商、觀眾不中斷。
 * 選擇記在這個瀏覽器（localStorage，讀寫失敗時照常運作）。
 *
 * broadcast.js、watch.js 只經 globalThis.StreamTogetherLatencyMode 使用（optional chaining）；沒載入時行為與原本完全相同。
 */
import { PREFERRED_MEDIA_CONSTRAINTS, request } from "./webrtc-common.js";

export const LATENCY_MODE_KEY = "streamtogether.latencyMode";
export const DEFAULT_LATENCY_MODE = "low";
// 一般模式的觀眾端播放緩衝（毫秒）：Chrome 的 jitterBufferTarget 是「至少這麼多」，網路抖動大時仍會自己加大。
export const VIEWER_BUFFER_MS = 150;
export const UPLOAD_BUDGET_BPS = 6_000_000;
export const MIN_BITRATE_BPS = 500_000;
// 原本的每位觀眾上限（webrtc-common.js 的 VIDEO_MAX_BITRATE_BPS）：VP8 時沿用，延遲不會變差。
export const VP8_MAX_BITRATE_BPS = 2_500_000;
export const H264_VIEWER_LIMIT = 2;
export const START_BITRATE_VIEWER_LIMIT = 2;
// 濾鏡、頻譜、鏡頭小視窗、連麥經畫面合成時大約多出的延遲（ms）：直接處理影格時（Chrome，30 fps 實測多 6～12 ms）、
// 60 fps（每格只有 16 ms 可以畫，實測掉到約 46 fps、多約 30 ms），以及退回 canvas 擷取時（多 25～30 ms）。
export const EFFECT_DELAY_MS = Object.freeze({ relay: 10, relay60: 30, canvas: 30 });
// 延遲量測模式開著時鏡頭的 degradationPreference（docs/reports/latency-final-report.md 第 8 節）：
// 真鏡頭的複雜畫面在 4 Mbps 撐不住 720p 時，maintain-framerate 會先降到 960×540 再升回，每次換解析度都要一個新的關鍵幀，
// 觀眾端凍結約 0.2 秒。改成保持解析度後，換解析度與凍結都是 0（頻寬或編碼器不夠時改降幀率）。其他模式照原本的設定。
export const MEASURE_DEGRADATION_PREFERENCE = "maintain-resolution";

export const LATENCY_MODES = Object.freeze({
  normal: Object.freeze({
    code: "normal", label: "一般", height: 1080, fps: 30, maxBitrate: 6_000_000, startKbps: 4000, viewerBufferMs: VIEWER_BUFFER_MS,
    note: "畫質優先：最高 1080p，觀眾端多留一點緩衝，網路不穩時比較不卡；延遲最高。",
  }),
  low: Object.freeze({
    code: "low", label: "低延遲", height: 720, fps: 30, maxBitrate: 4_000_000, startKbps: 2000, viewerBufferMs: 0,
    note: "畫質和延遲取平衡：720p／30 fps，觀眾端不額外緩衝。",
  }),
  ultra: Object.freeze({
    code: "ultra", label: "超低延遲", height: 720, fps: 60, maxBitrate: 4_000_000, startKbps: 2000, viewerBufferMs: 0,
    note: "延遲最低：720p／60 fps（鏡頭支援時）；網路不穩時比較容易卡，畫質可能略降。",
  }),
});
export const RESOLUTIONS = Object.freeze({ 720: { width: 1280, height: 720 }, 1080: { width: 1920, height: 1080 } });

export function normalizeLatencyMode(value) {
  return Object.hasOwn(LATENCY_MODES, value) ? value : null;
}

// 記住的選擇：{ mode, resolution: "auto"|"720"|"1080", fps: "auto"|"30"|"60" }；格式不對的欄位用預設。
export function normalizeChoice(value) {
  const mode = normalizeLatencyMode(value?.mode) ?? DEFAULT_LATENCY_MODE;
  const resolution = ["720", "1080"].includes(value?.resolution) ? value.resolution : "auto";
  const fps = ["30", "60"].includes(value?.fps) ? value.fps : "auto";
  return { mode, resolution, fps };
}

export function loadLatencyChoice(storage = globalThis.localStorage, key = LATENCY_MODE_KEY) {
  try {
    return normalizeChoice(JSON.parse(storage?.getItem(key) || "null"));
  } catch {
    return normalizeChoice(null);
  }
}

export function storeLatencyChoice(choice, storage = globalThis.localStorage, key = LATENCY_MODE_KEY) {
  try {
    storage?.setItem(key, JSON.stringify(normalizeChoice(choice)));
  } catch {
    // 無痕視窗或封鎖網站資料：只影響下次載入。
  }
}

/** 這個選擇實際要的解析度與幀率（進階設定優先於模式）。 */
export function captureTarget(choice) {
  const { mode, resolution, fps } = normalizeChoice(choice);
  const preset = LATENCY_MODES[mode];
  const size = RESOLUTIONS[resolution === "auto" ? preset.height : Number(resolution)];
  return { width: size.width, height: size.height, fps: fps === "auto" ? preset.fps : Number(fps) };
}

/** getUserMedia／applyConstraints 的影像條件：ideal 只是盡量符合；resizeMode none 讓鏡頭用原生格式，瀏覽器不再縮放。 */
export function captureVideoConstraints(choice) {
  return constraintsFor(captureTarget(choice));
}

/** 指定的解析度與幀率（{ width, height, fps }）對應的影像條件；延遲量測模式也用這個。 */
export function constraintsFor(target) {
  return {
    width: { ideal: target.width }, height: { ideal: target.height },
    frameRate: { ideal: target.fps, max: target.fps }, resizeMode: "none",
  };
}

/** 麥克風：在原本（或演出模式）的條件上要求 48 kHz、單聲道，避免多一次重新取樣與聲道轉換。 */
export function withMicrophoneFormat(audio) {
  const add = (constraints) => (constraints && typeof constraints === "object"
    ? { ...constraints, sampleRate: { ideal: 48000 }, channelCount: { ideal: 1 } } : constraints);
  if (audio && typeof audio === "object" && "preferred" in audio) return { preferred: add(audio.preferred), fallback: audio.fallback };
  return { preferred: add(PREFERRED_MEDIA_CONSTRAINTS.audio), fallback: true };
}

export function codecFor(count, { h264 = true } = {}) {
  return h264 && Math.max(1, count) <= H264_VIEWER_LIMIT ? "video/H264" : "video/VP8";
}

/** 每位觀眾的影像位元率上限：總預算平分，再依模式與編碼器設上限。 */
export function bitrateFor(choice, count, codec = "video/VP8") {
  const viewers = Math.max(1, Math.floor(Number(count) || 0));
  const { mode } = normalizeChoice(choice);
  const target = captureTarget(choice);
  // VP8 在 720p 以下沿用原本的上限（720p 軟體編碼比 540p 慢）；1080p 或 H.264 用模式的上限。
  const cap = codec === "video/H264" || target.height > 720 ? LATENCY_MODES[mode].maxBitrate : VP8_MAX_BITRATE_BPS;
  return Math.min(cap, Math.max(MIN_BITRATE_BPS, Math.floor(UPLOAD_BUDGET_BPS / viewers)));
}

// 觀眾 3 位以上時每位分到的位元率與對應的高度：觀眾多時主動縮小解析度，編碼工作量和原本相近
// （實測 4 位觀眾、每位 1.5 Mbps 時原本是 360p；不縮小的話 VP8 會停在 720p，延遲多約 25 ms、CPU 多約 30%）。
export const SHARED_HEIGHTS = Object.freeze([[2_500_000, null], [2_000_000, 540], [0, 360]]);

/** 觀眾 3 位以上時的縮小倍率（scaleResolutionDownBy）；不需要縮小時回傳 null。 */
export function scaleFor(choice, count, sourceHeight, codec = "video/VP8") {
  if (Math.max(1, count) <= H264_VIEWER_LIMIT || !(sourceHeight > 0)) return null;
  const bitrate = bitrateFor(choice, count, codec);
  const height = SHARED_HEIGHTS.find(([minimum]) => bitrate >= minimum)?.[1] ?? null;
  return height && sourceHeight > height ? Math.round((sourceHeight / height) * 100) / 100 : null;
}

/** 起始位元率（kbps）：觀眾 2 位以內才設，避免剛連上時從 180p 慢慢爬；觀眾多時維持瀏覽器預設。 */
export function startBitrateFor(choice, count, codec) {
  if (Math.max(1, count) > START_BITRATE_VIEWER_LIMIT) return null;
  const { mode } = normalizeChoice(choice);
  return Math.min(LATENCY_MODES[mode].startKbps, Math.floor(bitrateFor(choice, count, codec) / 1000));
}

/** 主播套用觀眾的 answer 前，在影像編碼的 fmtp 加上 x-google-start-bitrate（kbps）。只改這一份 SDP 的文字。 */
export function withStartBitrate(description, kbps) {
  if (!description || typeof description.sdp !== "string" || !Number.isInteger(kbps) || kbps <= 0) return description;
  const newline = description.sdp.includes("\r\n") ? "\r\n" : "\n";
  const sections = description.sdp.split(new RegExp(`(?=${newline}m=)`));
  let changed = false;
  const sdp = sections.map((section) => {
    if (!section.replace(/^\r?\n/, "").startsWith("m=video")) return section;
    const payloads = (section.match(/m=video \d+ \S+ ([\d ]+)/)?.[1] || "").trim().split(/\s+/).filter(Boolean);
    let out = section;
    for (const pt of payloads) {
      const codec = out.match(new RegExp(`a=rtpmap:${pt} ([\\w-]+)/`))?.[1]?.toLowerCase();
      if (!codec || ["rtx", "red", "ulpfec", "flexfec-03"].includes(codec)) continue;
      const fmtp = new RegExp(`(a=fmtp:${pt} )([^\\r\\n]*)`);
      if (fmtp.test(out)) {
        out = out.replace(fmtp, (line, prefix, params) => (params.includes("x-google-start-bitrate")
          ? line : `${prefix}${params};x-google-start-bitrate=${kbps}`));
      } else {
        out = out.replace(new RegExp(`(a=rtpmap:${pt} [^\\r\\n]*)`), `$1${newline}a=fmtp:${pt} x-google-start-bitrate=${kbps}`);
      }
    }
    if (out !== section) changed = true;
    return out;
  }).join("");
  return changed ? { type: description.type, sdp } : description;
}

/** setCodecPreferences 用：指定的編碼器排第一，其餘照原本順序（另一個仍協商好，直播中可以直接切換）。 */
export function preferCodecs(codecs, mimeType) {
  const list = Array.isArray(codecs) ? codecs : [];
  const first = list.filter((codec) => codec?.mimeType?.toLowerCase() === mimeType.toLowerCase());
  return first.length ? [...first, ...list.filter((codec) => !first.includes(codec))] : list;
}

/** 經畫面合成時大約多出的延遲；不經合成時是 0。 */
export function effectDelayMs(effects, { relay = true, fps = 30 } = {}) {
  if (!effects?.canvas) return 0;
  if (!relay) return EFFECT_DELAY_MS.canvas;
  return fps > 30 ? EFFECT_DELAY_MS.relay60 : EFFECT_DELAY_MS.relay;
}

/** 麥克風擷取延遲（瀏覽器回報的 MediaStreamTrack.stats，秒）：沒有這個 API 或還沒有資料時回傳 null。 */
export function microphoneLatencyMs(track) {
  const stats = track?.stats;
  const value = stats?.averageLatency ?? stats?.latency;
  return Number.isFinite(value) && value >= 0 ? value * 1000 : null;
}

/** 從 getStats 讀出影像實際用的編碼器，以及是不是軟體編碼（OpenH264 或瀏覽器回報不省電）。 */
export function readEncoder(report) {
  for (const stat of report?.values?.() || []) {
    if (stat.type !== "outbound-rtp" || (stat.kind || stat.mediaType) !== "video") continue;
    const codec = stat.codecId ? report.get(stat.codecId)?.mimeType || null : null;
    const name = typeof stat.encoderImplementation === "string" ? stat.encoderImplementation : "";
    const software = /openh264/i.test(name) || stat.powerEfficientEncoder === false;
    return { codec, name, software: codec === "video/H264" && software };
  }
  return null;
}

// ===== 主播後台 =====
export class LatencyModeHost {
  constructor(elements, { storage = globalThis.localStorage, send = request, relay = true, setTimer, clearTimer } = {}) {
    this.el = elements;
    this.storage = storage;
    this.send = send;
    this.relay = relay;
    this.setTimer = setTimer || ((callback, delay) => globalThis.setTimeout(callback, delay));
    this.clearTimer = clearTimer || ((id) => globalThis.clearTimeout(id));
    this.choice = loadLatencyChoice(storage);
    this.host = null;
    this.pending = false;
    this.message = "";
    this.h264 = true;
    this.checkTimer = null;
    this.micTimer = null;
    this.checked = new WeakSet();
    // 延遲量測模式（measure-mode.js）暫時指定的擷取；null 時照記住的選擇。
    this.measure = null;
    for (const radio of elements.radios || []) {
      radio.checked = radio.value === this.choice.mode;
      radio.addEventListener("change", () => { if (radio.checked) void this.change({ mode: radio.value }); });
    }
    for (const [name, select] of [["resolution", elements.resolution], ["fps", elements.fps]]) {
      if (!select) continue;
      select.value = this.choice[name];
      select.addEventListener("change", () => { void this.change({ [name]: select.value }); });
    }
    this.render();
  }

  // broadcast.js 提供：socket、live()（自己的 stream_id 或 null）、serverMode()、busy()、sessions()、
  // camera()（鏡頭軌）、rebalance()（重新套用每位觀眾的位元率）、effects()（{ canvas }：是否經畫面合成）。
  attach(host) {
    this.host = host;
    this.sync();
  }

  get mode() {
    return this.choice.mode;
  }

  startPayload() {
    return { latency_mode: this.choice.mode };
  }

  // 實際要的解析度與幀率：延遲量測模式開著時用它指定的，否則照選擇。
  target() {
    return this.measure ?? captureTarget(this.choice);
  }

  captureVideo() {
    return constraintsFor(this.target());
  }

  // 延遲量測模式：暫時改用指定的擷取（不改記住的選擇）；null 回到原本的設定。直播中用 applyConstraints 套用，不重新協商。
  async setMeasure(target) {
    this.measure = target ? Object.freeze({ width: target.width, height: target.height, fps: target.fps }) : null;
    const camera = this.host?.live?.() ? this.host.camera?.() : null;
    if (camera) {
      try {
        await camera.applyConstraints?.(constraintsFor(this.target()));
      } catch {
        this.message = "鏡頭不支援這個解析度或幀率，維持目前的格式。";
      }
      this.host.captureChanged?.();
      await this.host.rebalance?.();
    }
    this.render();
    return camera?.getSettings?.() ?? null;
  }

  captureAudio() {
    return withMicrophoneFormat(globalThis.StreamTogetherPerformance?.captureAudio?.() ?? null);
  }

  viewers() {
    return Math.max(1, this.host?.sessions?.().length || 0);
  }

  codec(count = this.viewers()) {
    return codecFor(count, { h264: this.h264 });
  }

  bitrate(count) {
    return bitrateFor(this.choice, count, this.codec(count));
  }

  // 影像 sender 的 degradationPreference：延遲量測模式開著時用 MEASURE_DEGRADATION_PREFERENCE，其他時候照 broadcast.js
  // 原本的設定（鏡頭保持影格率、螢幕保持解析度）。開關量測模式時 setMeasure 會重新套用每位觀眾的 sender 參數。
  degradation(preference) {
    return this.measure ? MEASURE_DEGRADATION_PREFERENCE : preference;
  }

  // 觀眾 3 位以上時的縮小倍率（broadcast.js 的 peerLimits 在觀眾選「自動」時套用）。
  scale(count, size) {
    return scaleFor(this.choice, count, Math.min(size?.width || 0, size?.height || 0) || size?.height, this.codec(count));
  }

  answer(description, count) {
    return withStartBitrate(description, startBitrateFor(this.choice, count, this.codec(count)));
  }

  // 新觀眾建立 offer 之前：依觀眾數把要用的編碼器排第一（另一個仍在 offer 裡）。
  prepare(session, count) {
    const codecs = globalThis.RTCRtpSender?.getCapabilities?.("video")?.codecs;
    if (!codecs || typeof session?.pc?.getTransceivers !== "function") return false;
    const ordered = preferCodecs(codecs, this.codec(count));
    let applied = false;
    for (const transceiver of session.pc.getTransceivers()) {
      if (transceiver.sender?.track?.kind !== "video" || typeof transceiver.setCodecPreferences !== "function") continue;
      try {
        transceiver.setCodecPreferences(ordered);
        applied = true;
      } catch {
        // 瀏覽器不接受：照預設順序協商。
      }
    }
    return applied;
  }

  // 觀眾數或模式改變時：每位觀眾換成應該用的編碼器（排在該連線的 SDP 佇列之後，不重新協商）。
  rebalance() {
    const sessions = this.host?.sessions?.() || [];
    const target = this.codec(sessions.length);
    return Promise.all(sessions.map((session) => this.switchCodec(session, target)));
  }

  switchCodec(session, mimeType) {
    if (typeof session?.enqueue !== "function") return Promise.resolve(false);
    return session.enqueue(async () => {
      let changed = false;
      for (const sender of session.pc?.getSenders?.() || []) {
        if (sender?.track?.kind !== "video" || typeof sender.getParameters !== "function") continue;
        const parameters = sender.getParameters();
        const codec = parameters?.codecs?.find?.((item) => item.mimeType?.toLowerCase() === mimeType.toLowerCase());
        if (!codec || !parameters.encodings?.length) continue;
        if (parameters.encodings.every((encoding) => encoding.codec?.mimeType?.toLowerCase() === mimeType.toLowerCase())) continue;
        for (const encoding of parameters.encodings) encoding.codec = codec;
        try {
          await sender.setParameters(parameters);
          changed = true;
        } catch {
          // 瀏覽器不支援直播中換編碼器：維持協商時的編碼器。
        }
      }
      return changed;
    }).then((result) => result === true, () => false);
  }

  // H.264 是軟體編碼（OpenH264）時改用 VP8：軟體 H.264 在 720p 比 VP8 還慢。每條連線只檢查一次。
  async checkEncoders() {
    this.checkTimer = null;
    if (!this.host?.live?.() || !this.h264) return;
    for (const session of this.host.sessions?.() || []) {
      if (this.checked.has(session) || session.pc?.connectionState !== "connected") continue;
      const report = await session.getStats?.().catch?.(() => null);
      const encoder = readEncoder(report);
      if (!encoder?.codec) continue;
      this.checked.add(session);
      if (encoder.software) {
        this.h264 = false;
        this.message = "這台電腦沒有 H.264 硬體編碼，已改用 VP8。";
        this.render();
        await this.host.rebalance?.();
        return;
      }
    }
    this.scheduleCheck();
  }

  scheduleCheck() {
    if (this.checkTimer === null && this.h264 && this.host?.live?.()) {
      this.checkTimer = this.setTimer(() => { void this.checkEncoders(); }, 3000);
    }
  }

  async change(update) {
    const before = this.choice;
    this.choice = normalizeChoice({ ...this.choice, ...update });
    storeLatencyChoice(this.choice, this.storage);
    this.message = "";
    this.render();
    const streamId = this.host?.live?.() ?? null;
    if (!streamId) return;
    // 鏡頭：改解析度與幀率（鏡頭不支援時瀏覽器用最接近的格式，不會失敗）。
    const camera = this.host.camera?.();
    if (camera && (before.resolution !== this.choice.resolution || before.fps !== this.choice.fps || before.mode !== this.choice.mode)) {
      try {
        await camera.applyConstraints?.(constraintsFor(this.target()));
      } catch {
        this.message = "鏡頭不支援這個解析度或幀率，維持目前的格式。";
      }
      this.host.captureChanged?.();
    }
    await this.host.rebalance?.();
    if (before.mode === this.choice.mode) {
      this.render();
      return;
    }
    this.pending = true;
    this.render();
    try {
      await this.send(this.host.socket, "broadcast:latency_mode", { stream_id: streamId, latency_mode: this.choice.mode });
      this.message ||= `已改成「${LATENCY_MODES[this.choice.mode].label}」，觀眾不會斷線。`;
    } catch (failure) {
      this.message = failure?.message || "直播延遲切換失敗，請稍後再試。";
    } finally {
      this.pending = false;
      this.render();
    }
  }

  // 麥克風擷取延遲：直播中每 2 秒讀一次，顯示在「連線數據」（用真麥克風量延遲時對照）。
  readMicrophone() {
    this.micTimer = null;
    if (!this.host?.live?.()) return;
    const ms = microphoneLatencyMs(this.host.microphone?.());
    const text = ms === null ? "" : `麥克風擷取延遲（瀏覽器回報）：約 ${Math.round(ms)} ms。`;
    if (this.el.mic) {
      if (this.el.mic.textContent !== text) this.el.mic.textContent = text;
      this.el.mic.hidden = !text;
    }
    this.micTimer = this.setTimer(() => this.readMicrophone(), 2000);
  }

  // broadcast.js 每次更新按鈕時呼叫。
  sync() {
    if (this.host?.live?.()) {
      this.scheduleCheck();
      if (this.el.mic && this.micTimer == null) this.readMicrophone();
    } else {
      for (const name of ["checkTimer", "micTimer"]) {
        if (this[name] != null) this.clearTimer(this[name]);
        this[name] = null;
      }
      if (this.el.mic) this.el.mic.hidden = true;
      // 下一場重新檢查編碼器（可能換了電腦或瀏覽器設定）。
      this.h264 = true;
    }
    this.render();
  }

  render() {
    const { el } = this;
    const busy = this.pending || !!this.host?.busy?.();
    for (const radio of el.radios || []) {
      radio.checked = radio.value === this.choice.mode;
      radio.disabled = busy;
    }
    if (el.resolution) el.resolution.disabled = busy;
    if (el.fps) el.fps.disabled = busy;
    const delay = effectDelayMs(this.host?.effects?.(), { relay: this.relay, fps: this.target().fps });
    if (el.effects) {
      const text = delay ? `目前的效果（濾鏡、頻譜、鏡頭小視窗或連麥）約增加 ${delay} ms 延遲；不需要時關掉延遲最低。` : "";
      if (el.effects.textContent !== text) el.effects.textContent = text;
      el.effects.hidden = !text;
    }
    if (el.status && el.status.textContent !== this.message) el.status.textContent = this.message;
  }
}

// ===== 觀看頁 =====
export class LatencyModeViewer {
  constructor({ bufferNote = null } = {}) {
    this.receivers = new Set();
    this.mode = null;
    this.bufferNote = bufferNote;
    // 延遲量測模式（measure-mode.js）：主播開啟時播放緩衝一律 0。
    this.measure = false;
  }

  get current() {
    return this.mode;
  }

  bufferMs() {
    if (this.measure) return 0;
    return this.mode ? LATENCY_MODES[this.mode].viewerBufferMs : 0;
  }

  setMeasure(on) {
    if (!!on === this.measure) return;
    this.measure = !!on;
    for (const receiver of [...this.receivers]) this.apply(receiver);
  }

  // watch.js 的 ontrack（已設好低延遲播放之後）：記住 receiver，套用目前模式的緩衝。
  receiver(receiver) {
    if (!receiver) return;
    this.receivers.add(receiver);
    this.apply(receiver);
  }

  // watch.js 收到 stream:state 時呼叫：直播中才有模式。
  state(state) {
    const next = state?.live === true ? normalizeLatencyMode(state.latency_mode) ?? DEFAULT_LATENCY_MODE : null;
    if (next === this.mode) return;
    this.mode = next;
    for (const receiver of [...this.receivers]) this.apply(receiver);
  }

  apply(receiver) {
    if (receiver.track?.readyState === "ended") {
      this.receivers.delete(receiver);
      return;
    }
    if (!("jitterBufferTarget" in receiver)) return;
    try {
      receiver.jitterBufferTarget = this.bufferMs();
    } catch {
      // 不支援時維持瀏覽器預設。
    }
    const ms = this.bufferMs();
    if (this.bufferNote && ms > 0) this.bufferNote.textContent = `播放緩衝目標：${ms} ms（主播選了「一般」模式，網路不穩時比較不卡）`;
  }
}

export function initLatencyMode(doc = globalThis.document, options = {}) {
  const root = doc?.getElementById?.("latency-mode");
  if (root) {
    globalThis.StreamTogetherLatencyMode = new LatencyModeHost({
      radios: [...root.querySelectorAll("input[name=latency-mode]")],
      resolution: doc.getElementById("latency-resolution"), fps: doc.getElementById("latency-fps"),
      effects: doc.getElementById("latency-mode-effects"), status: doc.getElementById("latency-mode-status"),
      mic: doc.getElementById("mic-latency"),
    }, { relay: typeof globalThis.MediaStreamTrackProcessor === "function", ...options });
    return globalThis.StreamTogetherLatencyMode;
  }
  if (doc?.getElementById?.("watch-page")) {
    globalThis.StreamTogetherLatencyMode = new LatencyModeViewer({ bufferNote: doc.getElementById("stat-buffer-target") });
    return globalThis.StreamTogetherLatencyMode;
  }
  return null;
}

initLatencyMode(globalThis.document);
