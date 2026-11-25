/** 觀看頁的「聲音位元率」：沿用 watch.js 每秒讀到的 getStats 報告（streamtogether:playback-stats 事件），不另外讀取。 */
export const STATS_EVENT = "streamtogether:playback-stats";

export function readInboundAudio(report) {
  for (const stat of report?.values?.() || []) {
    if (stat.type === "inbound-rtp" && (stat.kind || stat.mediaType) === "audio") {
      const { bytesReceived, timestamp } = stat;
      return Number.isFinite(bytesReceived) && Number.isFinite(timestamp) ? { bytes: bytesReceived, timestamp } : null;
    }
  }
  return null;
}

/** 每秒的數字會跳動，取最近幾次的平均；換了串流（計數器變小）就重新開始。 */
export class AudioBitrate {
  constructor({ window: size = 5 } = {}) {
    this.size = size;
    this.samples = [];
  }

  add(sample) {
    if (!sample) {
      this.samples = [];
      return null;
    }
    const last = this.samples.at(-1);
    if (last && (sample.bytes < last.bytes || sample.timestamp <= last.timestamp)) this.samples = [];
    this.samples.push(sample);
    while (this.samples.length > this.size + 1) this.samples.shift();
    if (this.samples.length < 2) return null;
    const [first] = this.samples;
    return ((sample.bytes - first.bytes) * 8 * 1000) / (sample.timestamp - first.timestamp);
  }
}

export function initAudioStats(doc = globalThis.document, target = globalThis.window) {
  const element = doc?.getElementById?.("stat-audio");
  if (!element || typeof target?.addEventListener !== "function") return null;
  const bitrate = new AudioBitrate();
  target.addEventListener(STATS_EVENT, (event) => {
    const value = bitrate.add(readInboundAudio(event.detail));
    const text = value === null ? "—" : `${Math.round(value / 1000)} kbps`;
    if (element.textContent !== text) element.textContent = text;
  });
  return bitrate;
}

initAudioStats();
