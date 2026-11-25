/** 連線品質回報（#23）：觀看頁每 5 秒把自己收到的品質送給主播的儀表板。
 *
 * - 沿用 watch.js 每秒讀一次的 getStats 報告（streamtogether:playback-stats 事件），不另外讀取。
 * - 送出 RTT、掉包率、接收位元率、解析度與 fps、直連或 TURN 中繼；伺服器只轉給本房目前的主播。
 * - watch.js 只經 globalThis.StreamTogetherStatsReport.attach 提供 socket 與目前的配對；沒載入時不動作。
 */
import { readPlaybackStats } from "./webrtc-common.js";

export const REPORT_EVERY = 5;

/** 影像與聲音的累計掉包數與收到的封包數；瀏覽器沒有提供時回傳 null。 */
export function lossSample(report) {
  let lost = 0;
  let received = 0;
  let found = false;
  for (const stat of report?.values?.() || []) {
    const kind = stat.kind || stat.mediaType;
    if (stat.type !== "inbound-rtp" || (kind !== "video" && kind !== "audio")) continue;
    if (!Number.isFinite(stat.packetsLost) || !Number.isFinite(stat.packetsReceived)) continue;
    lost += Math.max(0, stat.packetsLost);
    received += stat.packetsReceived;
    found = true;
  }
  return found ? { lost, received } : null;
}

/** 兩次取樣之間的掉包率（%）；沒有前一筆、計數器重設或這段時間沒有封包時回傳 null。 */
export function lossPercent(current, previous) {
  if (!current || !previous) return null;
  const lost = current.lost - previous.lost;
  const received = current.received - previous.received;
  if (lost < 0 || received < 0 || lost + received <= 0) return null;
  return (lost / (lost + received)) * 100;
}

function bounded(value, max, digits = 1) {
  if (!Number.isFinite(value) || value < 0) return null;
  const scale = 10 ** digits;
  return Math.min(max, Math.round(value * scale) / scale);
}

/** readPlaybackStats 的 view → 伺服器 stats:report 的欄位（範圍與 connection_stats.py 相同）。 */
export function reportPayload(view, lossPct) {
  const size = (value) => (Number.isInteger(value) && value >= 0 ? Math.min(8192, value) : null);
  return {
    rtt_ms: bounded(view?.rttMs, 60_000),
    loss_pct: bounded(lossPct, 100),
    bitrate_kbps: bounded(Number.isFinite(view?.bitrateBps) ? view.bitrateBps / 1000 : null, 200_000),
    fps: bounded(view?.fps, 240),
    width: size(view?.width),
    height: size(view?.height),
    route: view?.route ? (view.route.relay ? "relay" : "direct") : "unknown",
  };
}

export class StatsReporter {
  constructor({ every = REPORT_EVERY, target = globalThis } = {}) {
    this.every = every;
    this.page = null;
    this.reset();
    target?.addEventListener?.("streamtogether:playback-stats", (event) => this.onStats(event.detail));
  }

  // watch.js 提供：socket、peer()（目前的配對 { streamId, connectionId }，沒有時為 null）。
  attach(page) {
    this.page = page;
  }

  reset() {
    this.key = null;
    this.count = 0;
    this.sample = null;
    this.lossBase = null;
  }

  onStats(report) {
    const peer = this.page?.peer?.() ?? null;
    if (!report || !peer) {
      this.reset();
      return false;
    }
    const key = `${peer.streamId}/${peer.connectionId}`;
    if (key !== this.key) {
      this.reset();
      this.key = key;
    }
    const result = readPlaybackStats(report, this.sample);
    this.sample = result.sample;
    const loss = lossSample(report);
    if (this.count === 0) this.lossBase = loss;
    this.count += 1;
    if (this.count % this.every !== 0) return false;
    const pct = lossPercent(loss, this.lossBase);
    this.lossBase = loss;
    const socket = this.page.socket;
    if (!socket?.connected) return false;
    socket.emit("stats:report", { stream_id: peer.streamId, connection_id: peer.connectionId, ...reportPayload(result.view, pct) });
    return true;
  }
}

const pageReporter = globalThis.document ? new StatsReporter() : null;
if (pageReporter) globalThis.StreamTogetherStatsReport = pageReporter;
