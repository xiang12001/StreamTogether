// 一鍵延遲測試：量「畫面送出到觀眾顯示」的實際延遲（含編碼、網路、緩衝、解碼與顯示，不含鏡頭感光）。
// 主播端在送出的 canvas 畫面左上角畫編號標記並記下畫上的時間；觀眾端以 requestVideoFrameCallback
// 讀每一格的標記與預計顯示時間。兩端各自向伺服器校正時差，換算成伺服器時間後相減。
// 本模組不 import 其他檔案，方便測試以 data URL 載入；兩端都以 performance.now() 為本機時鐘。

function latencyError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// ===== 畫面標記 =====
// 4 欄 × 2 列的黑白方塊：上排是 4 個位元（編號，最高位在左），下排是上排的反相。
// 每欄一定一亮一暗，觀眾端不必猜門檻，只比上下亮度；對比不夠（模糊的過渡格或一般畫面）就不算。
export const MARKER_COLUMNS = 4;
export const MAX_MARKER_CODE = 2 ** MARKER_COLUMNS - 1;
// 方塊邊長為畫面短邊的 5%（720p 約 36 px），距離左上角 3%；解析度改變時等比縮放。
export const MARKER_CELL_RATIO = 0.05;
export const MARKER_MARGIN_RATIO = 0.03;
export const MIN_MARKER_CELL = 8;
// 上下兩格亮度差至少 0.4（0～1）才算讀到；純黑白經過編碼後通常大於 0.8。
export const MARKER_MIN_CONTRAST = 0.4;
const MARKER_LIGHT = "#ffffff";
const MARKER_DARK = "#000000";

export function markerLayout(width, height) {
  const shortSide = Math.max(1, Math.min(Number(width) || 0, Number(height) || 0));
  const cell = Math.max(MIN_MARKER_CELL, Math.round(shortSide * MARKER_CELL_RATIO));
  const margin = Math.round(shortSide * MARKER_MARGIN_RATIO);
  return { x: margin, y: margin, cell, width: cell * MARKER_COLUMNS, height: cell * 2 };
}

export function markerBits(code) {
  if (!Number.isInteger(code) || code < 0 || code > MAX_MARKER_CODE) throw latencyError("INVALID_CODE", "標記編號超出範圍。");
  return Array.from({ length: MARKER_COLUMNS }, (_, index) => (code >> (MARKER_COLUMNS - 1 - index)) & 1);
}

// 在畫面上畫出編號；呼叫端（FilterPipeline）已重設合成模式與不透明度。
export function drawMarker(context, width, height, code) {
  const { x, y, cell } = markerLayout(width, height);
  markerBits(code).forEach((bit, index) => {
    const left = x + index * cell;
    context.fillStyle = bit ? MARKER_LIGHT : MARKER_DARK;
    context.fillRect(left, y, cell, cell);
    context.fillStyle = bit ? MARKER_DARK : MARKER_LIGHT;
    context.fillRect(left, y + cell, cell, cell);
  });
}

// image 是標記區縮放到 (columns×size)×(2×size) 的像素（ImageData）；只取每格中央一半的範圍平均，避開邊緣模糊。
export function decodeMarkerImage(image, { minContrast = MARKER_MIN_CONTRAST } = {}) {
  const width = image?.width || 0;
  const height = image?.height || 0;
  const data = image?.data;
  if (!data || width < MARKER_COLUMNS || height < 2 || data.length < width * height * 4) return null;
  const cellWidth = width / MARKER_COLUMNS;
  const cellHeight = height / 2;
  const luma = (column, row) => {
    const left = Math.floor(column * cellWidth + cellWidth / 4);
    const right = Math.max(left + 1, Math.ceil(column * cellWidth + (cellWidth * 3) / 4));
    const top = Math.floor(row * cellHeight + cellHeight / 4);
    const bottom = Math.max(top + 1, Math.ceil(row * cellHeight + (cellHeight * 3) / 4));
    let total = 0;
    let count = 0;
    for (let y = top; y < bottom; y += 1) {
      for (let x = left; x < right; x += 1) {
        const offset = (y * width + x) * 4;
        total += 0.299 * data[offset] + 0.587 * data[offset + 1] + 0.114 * data[offset + 2];
        count += 1;
      }
    }
    return total / count / 255;
  };
  let code = 0;
  let contrast = 1;
  for (let column = 0; column < MARKER_COLUMNS; column += 1) {
    const difference = luma(column, 0) - luma(column, 1);
    if (Math.abs(difference) < minContrast) return null;
    contrast = Math.min(contrast, Math.abs(difference));
    code = (code << 1) | (difference > 0 ? 1 : 0);
  }
  return { code, contrast };
}

// 觀眾端：把 <video> 目前這一格的標記區畫到小 canvas 再讀像素；只在測試期間使用。
export const MARKER_SAMPLE_SIZE = 8;

export class MarkerReader {
  constructor({ createCanvas = () => globalThis.document.createElement("canvas"), sampleSize = MARKER_SAMPLE_SIZE } = {}) {
    this.createCanvas = createCanvas;
    this.sampleSize = sampleSize;
    this.canvas = null;
    this.context = null;
  }

  read(video, width, height) {
    if (!(width > 0 && height > 0)) return null;
    if (!this.canvas) {
      this.canvas = this.createCanvas();
      this.canvas.width = MARKER_COLUMNS * this.sampleSize;
      this.canvas.height = 2 * this.sampleSize;
      // 每格都要讀回像素，提示瀏覽器放在 CPU 端。
      this.context = this.canvas.getContext?.("2d", { willReadFrequently: true }) || null;
    }
    if (!this.context) return null;
    const layout = markerLayout(width, height);
    const { width: sampleWidth, height: sampleHeight } = this.canvas;
    this.context.drawImage(video, layout.x, layout.y, layout.width, layout.height, 0, 0, sampleWidth, sampleHeight);
    return decodeMarkerImage(this.context.getImageData(0, 0, sampleWidth, sampleHeight));
  }
}

// 連續 2 格讀到同一個編號才確認，時間取第一格：模糊或雜訊造成的單格誤判不會被記錄。
export const DETECTION_CONFIRM_FRAMES = 2;

export class MarkerDetector {
  constructor(video, { reader = new MarkerReader(), onCode, now = () => globalThis.performance.now() } = {}) {
    this.video = video;
    this.reader = reader;
    this.onCode = onCode;
    this.now = now;
    this.handle = null;
    this.running = false;
    this.precise = false;
    this.candidate = null;
    this.lastPresented = undefined;
  }

  start() {
    if (this.running) return this.precise;
    this.running = true;
    // requestVideoFrameCallback 每顯示一格呼叫一次，並提供該格預計出現在螢幕上的時間；
    // 沒有時退回 requestAnimationFrame（每次螢幕更新讀一次，時間誤差多一次更新）。
    this.precise = typeof this.video?.requestVideoFrameCallback === "function";
    this.schedule();
    return this.precise;
  }

  schedule() {
    if (!this.running) return;
    if (this.precise) {
      this.handle = this.video.requestVideoFrameCallback((now, metadata) => this.frame(now, metadata));
    } else if (typeof globalThis.requestAnimationFrame === "function") {
      this.handle = globalThis.requestAnimationFrame((now) => this.frame(now, null));
    }
  }

  frame(now, metadata) {
    this.handle = null;
    if (!this.running) return;
    const width = metadata?.width || this.video?.videoWidth || 0;
    const height = metadata?.height || this.video?.videoHeight || 0;
    let result = null;
    try {
      result = this.reader.read(this.video, width, height);
    } catch {
      // 這一格讀不到（例如影片尚未就緒）只略過，下一格再試。
    }
    const time = Number.isFinite(metadata?.expectedDisplayTime) ? metadata.expectedDisplayTime
      : Number.isFinite(now) ? now : this.now();
    this.observe(result ? result.code : null, time, metadata?.presentedFrames);
    this.schedule();
  }

  observe(code, time, presented) {
    // presentedFrames 跳號代表中間有沒讀到的影格，第一格的時間可能偏晚。
    const skipped = Number.isInteger(presented) && Number.isInteger(this.lastPresented) && presented - this.lastPresented > 1;
    if (Number.isInteger(presented)) this.lastPresented = presented;
    if (code === null) {
      this.candidate = null;
      return;
    }
    if (this.candidate?.code === code) {
      this.candidate.count += 1;
      if (this.candidate.count === DETECTION_CONFIRM_FRAMES) {
        this.onCode?.(code, this.candidate.time, { skipped: this.candidate.skipped, precise: this.precise });
      }
      return;
    }
    this.candidate = { code, time, count: 1, skipped };
  }

  stop() {
    this.running = false;
    if (this.handle !== null) {
      if (this.precise) this.video?.cancelVideoFrameCallback?.(this.handle);
      else globalThis.cancelAnimationFrame?.(this.handle);
    }
    this.handle = null;
    this.candidate = null;
  }
}

// ===== 主播端排程 =====
// 第一次畫上標記起：先顯示編號 0（準備）leadInMs，之後每 intervalMs 換下一個編號，最後一個再停留 tailMs。
export class LatencySchedule {
  constructor({ samples, interval_ms: intervalMs, lead_in_ms: leadInMs, tail_ms: tailMs }) {
    const valid = (value, low, high) => Number.isInteger(value) && value >= low && value <= high;
    if (!valid(samples, 1, MAX_MARKER_CODE) || !valid(intervalMs, 100, 10000) || !valid(leadInMs, 0, 10000)
      || !valid(tailMs, 0, 10000)) {
      throw latencyError("INVALID_SCHEDULE", "延遲測試設定不正確。");
    }
    Object.assign(this, { samples, intervalMs, leadInMs, tailMs });
    this.startedAt = null;
    this.lastCode = null;
  }

  get durationMs() {
    return this.leadInMs + this.samples * this.intervalMs + this.tailMs;
  }

  codeAt(elapsed) {
    if (elapsed < this.leadInMs) return 0;
    return Math.min(this.samples, Math.floor((elapsed - this.leadInMs) / this.intervalMs) + 1);
  }

  // 每畫一格呼叫一次；transition 代表這一格第一次畫上新的編號（1 以上），done 代表時間已到。
  frame(now) {
    if (this.startedAt === null) this.startedAt = now;
    const elapsed = now - this.startedAt;
    const code = this.codeAt(elapsed);
    const transition = code >= 1 && code !== this.lastCode;
    this.lastCode = code;
    return { code, transition, done: elapsed >= this.durationMs };
  }
}

// ===== 時鐘校正 =====
// 類似 NTP：記下送出與收到 ACK 的本機時間，伺服器時間應落在兩者之間。
// 時差 = server_time −（送出＋收到）/ 2；誤差上限 ±RTT/2。取 RTT 最小的一次，排隊或重送的樣本自然被淘汰。
export const CLOCK_SYNC_SAMPLES = 8;

export async function syncClock(ping, { samples = CLOCK_SYNC_SAMPLES, now = () => globalThis.performance.now() } = {}) {
  const results = [];
  for (let index = 0; index < samples; index += 1) {
    const sent = now();
    let serverTime;
    try {
      serverTime = await ping();
    } catch (failure) {
      // 被限流或連線中斷時再試也沒用；其他單次失敗略過。
      if (failure?.code === "RATE_LIMITED" || failure?.code === "ACK_TIMEOUT") break;
      continue;
    }
    const received = now();
    if (!Number.isFinite(serverTime) || !(received >= sent)) continue;
    results.push({ rtt: received - sent, offset: serverTime - (sent + received) / 2 });
  }
  if (!results.length) throw latencyError("CLOCK_FAILED", "無法與伺服器校正時鐘。");
  const best = results.reduce((chosen, item) => (item.rtt < chosen.rtt ? item : chosen));
  return { offset: best.offset, errorMs: best.rtt / 2, rttMs: best.rtt, samples: results.length };
}

// ===== 觀眾端結果 =====
// 超過 10 秒或早於送出時間太多（超過校正誤差）視為無效：通常是時鐘校正失準或誤判標記。
export const MAX_VALID_LATENCY_MS = 10000;

export class LatencyResults {
  constructor({ samples, hostClockErrorMs = 0 }) {
    this.samples = samples;
    this.hostClockErrorMs = Number.isFinite(hostClockErrorMs) && hostClockErrorMs >= 0 ? hostClockErrorMs : 0;
    this.clock = null;
    this.marks = new Map();
    this.displays = new Map();
    this.finished = false;
  }

  setClock(clock) {
    this.clock = clock;
  }

  get errorMs() {
    return this.clock ? this.hostClockErrorMs + this.clock.errorMs : null;
  }

  addMark(seq, sentAt) {
    if (!this.validSeq(seq) || !Number.isFinite(sentAt) || this.marks.has(seq)) return false;
    this.marks.set(seq, sentAt);
    return true;
  }

  // displayTime 是本機 performance.now() 時間；只記第一次偵測到的時間。
  addDisplay(seq, displayTime, { skipped = false } = {}) {
    if (!this.validSeq(seq) || !Number.isFinite(displayTime) || this.displays.has(seq)) return false;
    this.displays.set(seq, { time: displayTime, skipped: !!skipped });
    return true;
  }

  validSeq(seq) {
    return Number.isInteger(seq) && seq >= 1 && seq <= this.samples;
  }

  get lastDetected() {
    return this.displays.size ? Math.max(...this.displays.keys()) : 0;
  }

  // 結束後還沒量到的樣本改成「未偵測到」或「未送出」。
  finish() {
    this.finished = true;
  }

  sample(seq) {
    const sentAt = this.marks.get(seq);
    const display = this.displays.get(seq);
    if (sentAt !== undefined && display && this.clock) {
      const latencyMs = display.time + this.clock.offset - sentAt;
      const valid = latencyMs >= -(this.errorMs + 1) && latencyMs <= MAX_VALID_LATENCY_MS;
      return { seq, status: valid ? "measured" : "invalid", latencyMs, skipped: display.skipped };
    }
    if (!this.finished) return { seq, status: "pending", latencyMs: null, skipped: false };
    if (sentAt === undefined) return { seq, status: "not-sent", latencyMs: null, skipped: false };
    return { seq, status: display ? "no-clock" : "missing", latencyMs: null, skipped: false };
  }

  all() {
    return Array.from({ length: this.samples }, (_, index) => this.sample(index + 1));
  }

  summary() {
    const measured = this.all().filter((item) => item.status === "measured").map((item) => item.latencyMs);
    if (!measured.length) return { count: 0, samples: this.samples, averageMs: null, minMs: null, maxMs: null };
    return {
      count: measured.length, samples: this.samples,
      averageMs: measured.reduce((total, value) => total + value, 0) / measured.length,
      minMs: Math.min(...measured), maxMs: Math.max(...measured),
    };
  }
}

export function formatLatencySample(item) {
  const label = `#${item.seq}`;
  const ms = (value) => `${Math.round(value)} ms`;
  switch (item.status) {
    case "measured": return `${label}　${ms(item.latencyMs)}${item.skipped ? "（漏讀影格，可能偏高）" : ""}`;
    case "invalid": return `${label}　無效（${ms(item.latencyMs)}，時鐘或標記偵測異常）`;
    case "missing": return `${label}　未偵測到標記`;
    case "not-sent": return `${label}　主播未送出`;
    case "no-clock": return `${label}　無法換算（時鐘校正失敗）`;
    default: return `${label}　等待中…`;
  }
}

export function formatLatencySummary(summary) {
  if (!summary.count) return "—";
  const ms = (value) => Math.round(value);
  return `平均 ${ms(summary.averageMs)} ms（最小 ${ms(summary.minMs)}、最大 ${ms(summary.maxMs)}；成功 ${summary.count}／${summary.samples} 次）`;
}

// 誤差說明：時鐘校正上限＋影格時間點（依目前影格率）；不精確的顯示時間另外說明。
export function formatLatencyError({ hostClockErrorMs, viewerClockErrorMs, fps, precise }) {
  const parts = [];
  if (Number.isFinite(viewerClockErrorMs)) {
    const total = Math.round(hostClockErrorMs + viewerClockErrorMs);
    parts.push(`時鐘校正誤差上限 ±${total} ms（主播 ±${Math.round(hostClockErrorMs)}、本機 ±${Math.round(viewerClockErrorMs)}）`);
  }
  if (Number.isFinite(fps) && fps > 0) {
    parts.push(`每個樣本另有 0～1 格的影格時間差（目前 ${Math.round(fps)} fps，一格約 ${Math.round(1000 / fps)} ms）`);
  } else {
    parts.push("每個樣本另有 0～1 格的影格時間差");
  }
  if (precise === false) parts.push("這個瀏覽器沒有 requestVideoFrameCallback，顯示時間另有最多一次螢幕更新的誤差");
  return `${parts.join("；")}。`;
}
