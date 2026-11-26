/** 演出模式（#39）：唱歌與演奏用的音質。
 *
 * - 關閉降噪與自動增益；回音消除可選（沒戴耳機時保留）。
 * - 每位觀眾的聲音位元率上限提高到 128 kbps（RTCRtpSender.setParameters，不重新協商）。
 * - 直播中切換：先試 applyConstraints 並用 getSettings 確認；沒有真的改到就重新取得同一支麥克風，
 *   以 replaceTrack 換掉送出的聲音（或換掉混音器的輸入），影像與連線都不中斷。
 *
 * broadcast.js 只經 globalThis.StreamTogetherPerformance 這個掛勾使用；沒載入時行為與原本相同。
 * 本模組不 import 其他檔案。
 */
export const PERFORMANCE_AUDIO_BITRATE_BPS = 128_000;
export const AUDIO_STATS_INTERVAL_MS = 2000;
// 演出模式的聲音每包長度：10 ms（Opus 預設 20 ms）。實測聲音端到端少約 10 ms，沒有補償封包。
export const PERFORMANCE_PTIME_MS = 10;

/**
 * 主播套用觀眾的 answer 前加上 a=ptime:N：Chrome 依對方描述的 ptime 決定送出的 Opus 每包長度。
 * 只改這一份 SDP 的文字；沒有聲音或 Opus 時回傳原本的物件。
 */
export function withAudioPtime(description, ptime) {
  if (!description || typeof description.sdp !== "string" || !Number.isInteger(ptime) || ptime <= 0) return description;
  let changed = false;
  const sdp = description.sdp.split(/(?=\r?\nm=)/).map((section) => {
    if (!/^\r?\nm=audio /.test(section) || !/a=rtpmap:\d+ opus\/48000\/2\r?\n/i.test(section)) return section;
    const line = `a=ptime:${ptime}`;
    if (section.includes(`\n${line}\r`) || section.includes(`\n${line}\n`)) return section;
    // 先拿掉舊的 ptime（連同換行），再加在 Opus 的 rtpmap 後面。
    const cleaned = section.replace(/\r?\na=ptime:\d+(?=\r?\n)/g, "");
    const rtpmap = cleaned.match(/a=rtpmap:\d+ opus\/48000\/2(\r?\n)/i);
    const next = cleaned.replace(rtpmap[0], `${rtpmap[0]}${line}${rtpmap[1]}`);
    if (next !== section) changed = true;
    return next;
  }).join("");
  return changed ? { type: description.type, sdp } : description;
}

const PROCESSING_KEYS = ["echoCancellation", "noiseSuppression", "autoGainControl"];

/** 這個模式要的麥克風處理；一般模式與 webrtc-common.js 的 PREFERRED_MEDIA_CONSTRAINTS 相同。 */
export function audioProcessing({ performance = false, echoCancellation = true } = {}) {
  return performance
    ? { echoCancellation: echoCancellation !== false, noiseSuppression: false, autoGainControl: false }
    : { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
}

/** 一律用 exact：Chrome 對非 exact 的要求可能整組忽略（例如要保留回音消除，結果三項都關）。 */
export function exactConstraints(processing) {
  return Object.fromEntries(PROCESSING_KEYS.map((key) => [key, { exact: processing[key] }]));
}

/** 實際設定是否符合：true／false；瀏覽器沒有回報任何一項時回傳 null（無法確認）。 */
export function settingsMatch(track, processing) {
  const settings = track?.getSettings?.() || {};
  const known = PROCESSING_KEYS.filter((key) => settings[key] !== undefined);
  if (!known.length) return null;
  // 新版 Chrome 的回音消除可能回報字串（例如 "all"），視為開。
  return known.every((key) => !!settings[key] === processing[key]);
}

function stopStream(stream) {
  for (const track of stream?.getTracks?.() || []) {
    track.onended = null;
    track.stop();
  }
}

function isPermissionError(failure) {
  return failure?.name === "NotAllowedError" || failure?.name === "SecurityError";
}

/** 重新取得麥克風時固定同一支裝置：Chrome 在裝置被占用時會改抓另一支麥克風。 */
export function deviceConstraint(track) {
  const deviceId = track?.getSettings?.().deviceId;
  return typeof deviceId === "string" && deviceId ? { deviceId: { exact: deviceId } } : {};
}

/**
 * 把麥克風換成指定的處理設定。回傳 { stream, verified }：
 *   stream 為 null 代表原本的軌道已直接改好；否則是新的麥克風，呼叫端負責換上（舊軌道由呼叫端或這裡停止）。
 * 失敗時丟出錯誤；錯誤的 restored 是換回原設定的新麥克風（可能為 null）、lost 代表麥克風已經停止。
 */
export async function switchMicrophone({ track, processing, previous, mediaDevices, cancelled = () => false }) {
  try {
    await track.applyConstraints(exactConstraints(processing));
    // Chrome 可能「成功」但設定完全沒變，一定要讀回確認。
    if (settingsMatch(track, processing) === true) return { stream: null, verified: true };
  } catch { /* 瀏覽器不支援直接修改：往下重新取得 */ }
  if (cancelled()) return { stream: null, verified: null };

  const device = deviceConstraint(track);
  const open = (audio) => mediaDevices.getUserMedia({ audio: { ...audio, ...device } });
  const check = (stream) => settingsMatch(stream.getAudioTracks()[0], processing);

  // 先開新的再關舊的，聲音沒有空隙。
  try {
    const stream = await open(exactConstraints(processing));
    const verified = check(stream);
    if (verified !== false) return { stream, verified };
    stopStream(stream);
  } catch (failure) {
    if (isPermissionError(failure)) throw failure;
  }
  if (cancelled()) return { stream: null, verified: null };

  // 同一支麥克風的處理設定不能並存（Chrome 保留回音消除時）：先關舊的再開，會有很短的無聲。
  track.onended = null;
  track.stop();
  for (const audio of [exactConstraints(processing), processing]) {
    try {
      const stream = await open(audio);
      return { stream, verified: check(stream) };
    } catch { /* 再試較寬鬆的要求 */ }
  }
  const failure = new Error("無法以新的設定取得麥克風。");
  failure.lost = true;
  failure.restored = null;
  for (const audio of [{ ...previous, ...device }, true]) {
    try {
      failure.restored = await mediaDevices.getUserMedia({ audio });
      break;
    } catch { /* 再試瀏覽器預設 */ }
  }
  throw failure;
}

/** 送給一位觀眾的聲音：累計位元組與時間；沒有聲音時回傳 null。 */
export function readOutboundAudio(report) {
  for (const stat of report?.values?.() || []) {
    if (stat.type === "outbound-rtp" && (stat.kind || stat.mediaType) === "audio") {
      const { bytesSent, timestamp } = stat;
      return Number.isFinite(bytesSent) && Number.isFinite(timestamp) ? { bytes: bytesSent, timestamp } : null;
    }
  }
  return null;
}

/** 兩次取樣的位元率（bps）；時間沒前進或計數器重設時回傳 null。 */
export function bitrateBetween(previous, current) {
  if (!previous || !current) return null;
  const elapsed = current.timestamp - previous.timestamp;
  const bytes = current.bytes - previous.bytes;
  return elapsed > 0 && bytes >= 0 ? (bytes * 8 * 1000) / elapsed : null;
}

export function describeProcessing(track) {
  const settings = track?.getSettings?.() || {};
  const names = [["noiseSuppression", "降噪"], ["autoGainControl", "自動增益"], ["echoCancellation", "回音消除"]];
  const parts = names.filter(([key]) => settings[key] !== undefined).map(([key, label]) => `${label} ${settings[key] ? "開" : "關"}`);
  return parts.length ? `實際設定：${parts.join("・")}。` : "瀏覽器沒有回報實際設定。";
}

export class PerformanceMode {
  constructor(elements, {
    mediaDevices = () => globalThis.navigator?.mediaDevices,
    setTimeout: setTimer = (callback, delay) => globalThis.setTimeout(callback, delay),
    clearTimeout: clearTimer = (id) => globalThis.clearTimeout(id),
  } = {}) {
    this.elements = elements;
    this.mediaDevices = mediaDevices;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.host = null;
    this.performance = false;
    this.echoCancellation = true;
    this.pending = false;
    this.verified = null;
    this.message = "";
    this.timer = null;
    this.measured = "";
    this.samples = new WeakMap();
    this.limits = new WeakMap();
    elements.toggle?.addEventListener("click", () => { void this.change({ performance: !this.performance }); });
    elements.echo?.addEventListener("change", () => { void this.change({ echoCancellation: !!elements.echo.checked }); });
    this.render();
  }

  // broadcast.js 提供：phase()（"idle"／"busy"／"live"）、token()、microphone()、replaceMicrophone(stream)、
  // captureChanged()（原軌道的設定改變）、sessions()。
  attach(host) {
    this.host = host;
    this.render();
  }

  get phase() { return this.host?.phase() ?? "idle"; }

  // 開播時的聲音設定；一般模式回傳 null，沿用原本的擷取設定。
  captureAudio() {
    if (!this.performance) return null;
    const processing = audioProcessing(this);
    this.message = "";
    return { preferred: exactConstraints(processing), fallback: processing };
  }

  // broadcast.js 套用觀眾的 answer 前呼叫：演出模式時聲音每 10 ms 一包（少 10 ms 封包化延遲）。
  // 只影響之後建立的連線（不重新協商）；要唱歌時建議開播前先開演出模式。
  answer(description) {
    return this.performance ? withAudioPtime(description, PERFORMANCE_PTIME_MS) : description;
  }

  // 新觀眾的 offer 已排入佇列之後呼叫；一般模式不動 sender。
  sessionReady(session) {
    if (this.performance) this.limit(session, PERFORMANCE_AUDIO_BITRATE_BPS);
  }

  limit(session, bitrate) {
    if ((this.limits.get(session) ?? null) === bitrate) return;
    this.limits.set(session, bitrate);
    void session.limitAudio(bitrate);
  }

  limitAll() {
    for (const session of this.host?.sessions() || []) this.limit(session, this.performance ? PERFORMANCE_AUDIO_BITRATE_BPS : null);
  }

  async change(next) {
    if (this.pending || this.phase === "busy") {
      this.render();
      return;
    }
    const before = { performance: this.performance, echoCancellation: this.echoCancellation };
    const wanted = { ...before, ...next };
    const track = this.phase === "live" ? this.host.microphone() : null;
    const processing = audioProcessing(wanted);
    this.message = "";
    // 沒在直播，或這次改變不影響麥克風（一般模式時勾選回音消除）：記住就好。
    if (!track || JSON.stringify(processing) === JSON.stringify(audioProcessing(before))) {
      Object.assign(this, wanted);
      if (track) this.limitAll();
      this.render();
      return;
    }
    this.pending = true;
    this.render();
    const token = this.host.token();
    const cancelled = () => this.host.token() !== token || this.phase !== "live";
    try {
      const { stream, verified } = await switchMicrophone({
        track, processing, previous: audioProcessing(before), mediaDevices: this.mediaDevices(), cancelled,
      });
      if (cancelled()) {
        stopStream(stream);
        return;
      }
      if (stream) await this.host.replaceMicrophone(stream);
      else this.host.captureChanged();
      Object.assign(this, wanted);
      this.verified = verified;
      if (verified === false) this.message = "瀏覽器沒有完全套用要求的設定，請看下面的實際設定。";
      this.limitAll();
    } catch (failure) {
      if (cancelled()) {
        stopStream(failure?.restored);
        return;
      }
      if (failure?.restored) await this.host.replaceMicrophone(failure.restored);
      this.message = failure?.lost && !failure.restored
        ? "切換失敗，麥克風已停止。請停止直播後重新開播。"
        : isPermissionError(failure) ? "沒有麥克風權限，維持原本的聲音。" : "這支麥克風無法切換，維持原本的聲音。";
    } finally {
      this.pending = false;
      this.render();
    }
  }

  // broadcast.js 每次更新按鈕時呼叫。
  sync() {
    if (this.phase === "idle") this.measured = "";
    this.render();
    this.schedule();
  }

  schedule() {
    const active = this.phase === "live" && (this.performance || this.elements.group?.open);
    if (!active) {
      if (this.timer !== null) this.clearTimer(this.timer);
      this.timer = null;
      return;
    }
    // 上一次讀完才排下一次，避免慢速讀取重疊。
    if (this.timer === null) this.timer = this.setTimer(() => { void this.measure(); }, AUDIO_STATS_INTERVAL_MS);
  }

  async measure() {
    const sessions = [...(this.host?.sessions() || [])];
    const rates = [];
    for (const session of sessions) {
      try {
        const current = readOutboundAudio(await session.getStats());
        const rate = bitrateBetween(this.samples.get(session), current);
        if (current) this.samples.set(session, current);
        if (rate !== null) rates.push(rate);
      } catch { /* 單次讀取失敗只略過 */ }
    }
    this.measured = rates.length
      ? `目前送出的聲音：平均 ${Math.round(rates.reduce((total, rate) => total + rate, 0) / rates.length / 1000)} kbps（${rates.length} 位觀眾）。`
      : "";
    this.timer = null;
    this.render();
    this.schedule();
  }

  statusText() {
    if (this.pending) return "正在切換麥克風設定…";
    if (this.phase !== "live") return this.performance ? "下次開播時套用演出模式。" : "開播前或直播中都可以切換，觀眾不會斷線。";
    return describeProcessing(this.host.microphone());
  }

  render() {
    const { toggle, echo, state, status, bitrate, error } = this.elements;
    const locked = this.pending || this.phase === "busy";
    if (toggle) {
      toggle.disabled = locked;
      toggle.textContent = this.pending ? "切換中…" : this.performance ? "演出模式：開" : "演出模式：關";
      toggle.setAttribute("aria-pressed", String(this.performance));
    }
    if (echo) {
      echo.disabled = locked;
      echo.checked = this.echoCancellation;
    }
    if (state) state.textContent = this.performance ? "開" : "關";
    // aria-live 區域：內容有變才寫入，避免重複朗讀；位元率每 2 秒更新，放在不朗讀的元素。
    const text = this.statusText();
    if (status && status.textContent !== text) status.textContent = text;
    if (bitrate && bitrate.textContent !== this.measured) bitrate.textContent = this.measured;
    if (error && error.textContent !== this.message) error.textContent = this.message;
  }
}

export function initPerformance(doc = globalThis.document, options = {}) {
  const toggle = doc?.getElementById?.("performance-toggle");
  if (!toggle) return null;
  const mode = new PerformanceMode({
    toggle,
    echo: doc.getElementById("performance-echo"),
    state: doc.getElementById("performance-state"),
    status: doc.getElementById("performance-status"),
    bitrate: doc.getElementById("performance-bitrate"),
    error: doc.getElementById("performance-error"),
    group: doc.getElementById("performance-group"),
  }, options);
  doc.getElementById("performance-group")?.addEventListener("toggle", () => mode.sync());
  return mode;
}

// 瀏覽器載入時建立掛勾；測試在 Node import 時沒有 document，不做任何事。
const pageMode = initPerformance(globalThis.document);
if (pageMode) globalThis.StreamTogetherPerformance = pageMode;
