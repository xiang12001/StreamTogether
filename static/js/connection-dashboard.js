/** 連線品質儀表板（#23）主播端：每位觀眾收到的品質，以及本場觀看人數與留言量的折線圖。
 *
 * - 觀眾約每 5 秒回報一次（stats:viewer，伺服器只轉給目前主播，不含帳號 id）；觀眾以「觀眾 1、2…」標示。
 * - 觀看人數沿用 viewers:count，留言量沿用 danmaku:show（每則聊天訊息一次）；每 15 秒記一點。
 * - 只在記憶體：觀眾離開移除該列，停播或斷線全部清除。圖表用 SVG 自繪，文字一律以 textContent 寫入。
 * - broadcast.js 只經 globalThis.StreamTogetherDashboard.attach 提供 socket；沒載入時不動作。
 */
import { PATH_LABELS, formatBitrate, isRelayPath, pathText } from "./webrtc-common.js";

export const SAMPLE_MS = 15_000;
export const STALE_MS = 15_000;
export const MAX_POINTS = 960;
// 超過就標成需要注意（與觀看頁的說明一致：RTT 300 ms、掉包 5%）。
export const POOR_RTT_MS = 300;
export const POOR_LOSS_PCT = 5;
const SVG_NS = "http://www.w3.org/2000/svg";
// 圖表高度縮小約三分之一（#78，原本 160）；template 的 viewBox 要一致。
export const CHART = Object.freeze({ width: 600, height: 108, padX: 36, padY: 14 });
// 資料不到 1 分鐘時只寫「資料累積中」，不畫線（一兩個點的線看不出趨勢）。
export const CHART_WARMUP_MS = 60_000;

export function formatRow(metrics) {
  const dash = "—";
  // 觀眾有回報較細的路徑（#124）時顯示「直連（公開位址）」「TURN 中繼（TCP）」等；沒有時照原本。
  const route = (Object.hasOwn(PATH_LABELS, metrics.path ?? "") ? PATH_LABELS[metrics.path] : null)
    || { direct: "直連", relay: "TURN 中繼" }[metrics.route] || dash;
  // 解析度與幀率分成兩欄（#80）：一眼看出觀眾是不是已經到 720p／30 fps。
  return {
    rtt: Number.isFinite(metrics.rtt_ms) ? `${Math.round(metrics.rtt_ms)} ms` : dash,
    loss: Number.isFinite(metrics.loss_pct) ? `${metrics.loss_pct.toFixed(1)}%` : dash,
    bitrate: Number.isFinite(metrics.bitrate_kbps) ? formatBitrate(metrics.bitrate_kbps * 1000) : dash,
    resolution: metrics.width && metrics.height ? `${metrics.width}×${metrics.height}` : dash,
    fps: Number.isFinite(metrics.fps) ? `${Math.round(metrics.fps)} fps` : dash,
    route,
  };
}

export function poor(metrics) {
  return (Number.isFinite(metrics.rtt_ms) && metrics.rtt_ms > POOR_RTT_MS)
    || (Number.isFinite(metrics.loss_pct) && metrics.loss_pct > POOR_LOSS_PCT);
}

/** 折線圖座標：values 依序平均分布在寬度內，最大值在頂端；只有一點時畫在左邊。 */
export function chartPoints(values, max, { width, height, padX, padY } = CHART) {
  const span = Math.max(1, values.length - 1);
  const top = Math.max(1, max);
  return values.map((value, index) => [
    Math.round((padX + (index / span) * (width - padX * 2)) * 10) / 10,
    Math.round((height - padY - (Math.max(0, value) / top) * (height - padY * 2)) * 10) / 10,
  ]);
}

export class ConnectionDashboard {
  constructor(elements, {
    doc = globalThis.document, now = () => Date.now(),
    setInterval: startTimer = (callback, delay) => globalThis.setInterval(callback, delay),
    clearInterval: stopTimer = (id) => globalThis.clearInterval(id),
  } = {}) {
    this.el = elements;
    this.doc = doc;
    this.now = now;
    this.startTimer = startTimer;
    this.stopTimer = stopTimer;
    this.socket = null;
    this.stream = null;
    this.timer = null;
    this.clear();
  }

  clear() {
    this.rows = new Map();
    this.nextLabel = 1;
    this.viewers = 0;
    this.peak = 0;
    this.chat = 0;
    this.chatTotal = 0;
    this.points = [];
    this.startedAt = null;
  }

  attach({ socket }) {
    this.socket = socket;
    socket.on("stream:state", (state) => {
      // 主播網路斷線的寬限中（#22）收到同一場的狀態：不是換場，保留表格與圖表。
      if (globalThis.StreamTogetherResume?.ignoresState(state, this.stream)) return;
      this.setLive(state?.live && state.broadcaster_id === socket.id ? state.stream_id : null);
    });
    socket.on("disconnect", () => { if (!globalThis.StreamTogetherResume?.active) this.setLive(null); });
    socket.on("stats:viewer", (data) => this.update(data));
    socket.on("viewer:left", (data) => this.remove(data?.viewer_id, data?.connection_id));
    socket.on("viewers:count", (data) => {
      if (!Number.isInteger(data?.count) || data.count < 0) return;
      this.viewers = data.count;
      if (this.stream) this.peak = Math.max(this.peak, data.count);
      this.render();
    });
    socket.on("danmaku:show", () => {
      if (!this.stream) return;
      this.chat += 1;
      this.chatTotal += 1;
      this.render();
    });
    this.render();
  }

  setLive(stream) {
    if (stream === this.stream) return;
    this.stopTimer(this.timer);
    this.timer = null;
    const viewers = this.viewers;
    this.clear();
    this.viewers = viewers;
    this.stream = stream;
    if (stream) {
      this.startedAt = this.now();
      this.peak = viewers;
      this.sample();
      this.timer = this.startTimer(() => this.sample(), SAMPLE_MS);
    }
    this.render();
  }

  sample() {
    if (!this.stream) return;
    this.points.push({ at: this.now(), viewers: this.viewers, chat: this.chat });
    this.chat = 0;
    if (this.points.length > MAX_POINTS) this.points.splice(0, this.points.length - MAX_POINTS);
    this.render();
  }

  update(data) {
    if (!this.stream || data?.stream_id !== this.stream || typeof data.viewer_id !== "string") return;
    const existing = this.rows.get(data.viewer_id);
    const label = existing?.label ?? `觀眾 ${this.nextLabel++}`;
    this.rows.set(data.viewer_id, { label, connectionId: data.connection_id, metrics: data, at: this.now() });
    this.render();
  }

  remove(viewerId, connectionId) {
    const row = this.rows.get(viewerId);
    if (!row || (connectionId && row.connectionId !== connectionId)) return;
    this.rows.delete(viewerId);
    this.render();
  }

  render() {
    const { el } = this;
    const rows = [...this.rows.values()];
    const now = this.now();
    if (el.summary) {
      el.summary.textContent = this.stream
        ? `目前 ${this.viewers} 人・本場峰值 ${this.peak} 人・本場留言 ${this.chatTotal} 則・${rows.length} 位觀眾有回報`
        : "開播後顯示每位觀眾收到的品質；停播後清除。";
    }
    if (el.rows) {
      el.rows.replaceChildren(...rows.map((row) => this.rowElement(row, now)));
    }
    if (el.empty) {
      el.empty.hidden = rows.length > 0;
      el.empty.textContent = this.stream ? "還沒有觀眾回報（觀眾連上後約 5 秒出現）。" : "尚未開播。";
    }
    this.renderPaths(rows);
    this.renderChart();
  }

  // 主播「連線數據」（#124）：每位觀眾目前的連線路徑與來回時間；有人經 TURN 中繼時顯示黃色提示。
  renderPaths(rows) {
    const { paths, relayChip, relayNote } = this.el;
    const relayed = rows.filter((row) => row.metrics.route === "relay" || isRelayPath(row.metrics.path)).length;
    if (paths) {
      const lines = rows.length
        ? rows.map((row) => {
          const code = row.metrics.path ?? (row.metrics.route === "relay" ? "relay" : row.metrics.route === "direct" ? "direct" : "unknown");
          return `${row.label}：${pathText(code, row.metrics.rtt_ms)}`;
        })
        : [this.stream ? "還沒有觀眾回報（觀眾連上後約 5 秒出現）。" : "開播後顯示每位觀眾的連線路徑（直連或 TURN 中繼）與來回時間。"];
      const joined = lines.join("\n");
      if (paths.dataset?.text !== joined) {
        paths.replaceChildren?.(...lines.map((line) => {
          const item = this.doc.createElement("li");
          item.textContent = line;
          return item;
        }));
        if (paths.dataset) paths.dataset.text = joined;
      }
    }
    if (relayChip) relayChip.hidden = relayed === 0;
    if (relayNote) {
      const text = relayed
        ? `${relayed} 位觀眾經 TURN 中繼：影音要繞到中繼伺服器，延遲會比直連高（同一區域約多 10～40 ms）。量延遲前可以請觀眾換網路或改用有線網路，再到 /check 確認能不能直連。`
        : "";
      if (relayNote.textContent !== text) relayNote.textContent = text;
      relayNote.hidden = !text;
    }
  }

  rowElement(row, now) {
    const tr = this.doc.createElement("tr");
    const stale = now - row.at > STALE_MS;
    const text = formatRow(row.metrics);
    tr.className = poor(row.metrics) ? "is-poor" : (stale ? "is-stale" : "");
    const header = this.doc.createElement("th");
    header.scope = "row";
    header.textContent = stale ? `${row.label}（等待回報）` : row.label;
    tr.append(header);
    for (const key of ["rtt", "loss", "bitrate", "resolution", "fps", "route"]) {
      const cell = this.doc.createElement("td");
      cell.textContent = text[key];
      tr.append(cell);
    }
    return tr;
  }

  renderChart() {
    const svg = this.el.chart;
    if (!svg) return;
    // 直播中最後一點是目前的數字（還沒到下一次記錄），線不會落後 15 秒。
    const series = this.stream ? [...this.points, { at: this.now(), viewers: this.viewers, chat: this.chat }] : this.points;
    const viewers = series.map((point) => point.viewers);
    const chat = series.map((point) => point.chat);
    const maxViewers = Math.max(1, ...viewers);
    const maxChat = Math.max(1, ...chat);
    const nodes = [];
    const make = (name, attributes) => {
      const node = this.doc.createElementNS(SVG_NS, name);
      for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, String(value));
      nodes.push(node);
      return node;
    };
    const { width, height, padX, padY } = CHART;
    const span = series.length > 1 ? series.at(-1).at - series[0].at : 0;
    const warming = !!this.stream && span < CHART_WARMUP_MS;
    make("line", { x1: padX, y1: height - padY, x2: width - padX, y2: height - padY, class: "chart-axis" });
    if (warming) {
      make("text", { x: width / 2, y: height / 2 + 4, class: "chart-label chart-label-center" }).textContent = "資料累積中";
    } else if (series.length) {
      const bars = chartPoints(chat, maxChat);
      const barWidth = Math.max(2, (width - padX * 2) / Math.max(1, series.length) * 0.6);
      bars.forEach(([x, y], index) => {
        if (chat[index] > 0) make("rect", { x: Math.max(padX, x - barWidth / 2), y, width: barWidth, height: height - padY - y, class: "chart-chat" });
      });
      make("polyline", { points: chartPoints(viewers, maxViewers).map((point) => point.join(",")).join(" "), class: "chart-viewers" });
      make("text", { x: 4, y: padY + 4, class: "chart-label" }).textContent = `${maxViewers} 人`;
      make("text", { x: width - 4, y: padY + 4, class: "chart-label chart-label-end" }).textContent = `${maxChat} 則`;
    }
    svg.replaceChildren(...nodes);
    const minutes = Math.round(span / 60_000);
    let label = "開播後每 15 秒記錄一次觀看人數與留言量。";
    if (warming) label = "資料累積中：開播約 1 分鐘後開始畫圖，每 15 秒記錄一次觀看人數與留言量。";
    else if (series.length) label = `本場約 ${minutes} 分鐘：觀看人數最多 ${maxViewers} 人，每 15 秒留言最多 ${maxChat} 則。`;
    svg.setAttribute("aria-label", label);
    if (this.el.chartNote) this.el.chartNote.textContent = label;
  }
}

export function initDashboard(doc = globalThis.document, options = {}) {
  const root = doc?.getElementById?.("dashboard");
  if (!root) return null;
  const byId = (id) => doc.getElementById(id);
  return new ConnectionDashboard({
    summary: byId("dashboard-summary"), rows: byId("dashboard-rows"), empty: byId("dashboard-empty"),
    chart: byId("dashboard-chart"), chartNote: byId("dashboard-chart-note"),
    paths: byId("viewer-paths"), relayChip: byId("relay-warning"), relayNote: byId("relay-note"),
  }, { doc, ...options });
}

const pageDashboard = initDashboard(globalThis.document);
if (pageDashboard) globalThis.StreamTogetherDashboard = pageDashboard;
