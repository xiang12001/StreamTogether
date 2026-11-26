/** 在線觀眾與本場統計（#25）主播端：峰值、累計觀眾、在線的登入觀眾名單（可直接邀請連麥）與直播結束摘要。
 *
 * - 直播中每 10 秒（人數變動時 2 秒內）向伺服器讀一次 audience:list；名單只有登入觀眾的名稱，訪客只顯示人數。
 * - 停播後讀 audience:summary 顯示本場摘要，直到下一次開播或按「關閉摘要」。
 * - 邀請連麥交給 cohost-host.js（globalThis.StreamTogetherCohost）；沒載入或已有來賓時不顯示邀請按鈕。
 * - broadcast.js 只經 globalThis.StreamTogetherAudience.attach 提供 socket；名稱一律以 textContent 顯示。
 */
import { mediaErrorMessage, request } from "./webrtc-common.js";

export const POLL_MS = 10_000;
export const THROTTLE_MS = 2_000;

export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  const seconds = Math.floor(ms / 1000);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = seconds % 60;
  if (hours) return `${hours} 小時 ${minutes} 分`;
  if (minutes) return `${minutes} 分 ${rest} 秒`;
  return `${rest} 秒`;
}

function count(value) {
  return Number.isInteger(value) && value >= 0 ? value.toLocaleString("zh-TW") : "—";
}

export class AudiencePanel {
  constructor(elements, {
    doc = globalThis.document,
    setTimer = (callback, delay) => globalThis.setTimeout(callback, delay),
    clearTimer = (id) => globalThis.clearTimeout(id),
    cohost = () => globalThis.StreamTogetherCohost,
  } = {}) {
    this.el = elements;
    this.doc = doc;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.cohost = cohost;
    this.socket = null;
    this.stream = null;
    this.data = null;
    this.summary = null;
    this.timer = null;
    this.loading = false;
    this.message = "";
    elements.refresh?.addEventListener("click", () => { void this.refresh(); });
    elements.close?.addEventListener("click", () => {
      this.summary = null;
      this.render();
    });
  }

  attach({ socket }) {
    this.socket = socket;
    socket.on("stream:state", (state) => {
      // 主播網路斷線的寬限中（#22）收到同一場的狀態：不是換場，保留名單與統計。
      if (globalThis.StreamTogetherResume?.ignoresState(state, this.stream)) return;
      this.setLive(state?.live && state.broadcaster_id === socket.id ? state.stream_id : null);
    });
    socket.on("disconnect", () => { if (!globalThis.StreamTogetherResume?.active) this.setLive(null, { summary: false }); });
    // 人數變動時盡快更新名單，但最多每 2 秒一次。
    socket.on("viewers:count", () => { if (this.stream) this.schedule(THROTTLE_MS); });
    this.render();
  }

  setLive(stream, { summary = true } = {}) {
    if (stream === this.stream) return;
    const ended = this.stream;
    this.stream = stream;
    this.clearTimer(this.timer);
    this.timer = null;
    this.data = null;
    this.message = "";
    if (stream) {
      this.summary = null;
      void this.refresh();
    } else if (ended && summary) {
      void this.loadSummary();
    }
    this.render();
  }

  // 已排了更早的更新就不延後（人數一直變動時，最慢 2 秒仍會更新一次）。
  schedule(delay) {
    if (this.timer !== null && this.timerDelay <= delay) return;
    this.clearTimer(this.timer);
    this.timerDelay = delay;
    this.timer = this.setTimer(() => {
      this.timer = null;
      void this.refresh();
    }, delay);
  }

  async refresh() {
    const stream = this.stream;
    if (!stream || !this.socket?.connected || this.loading) return;
    this.loading = true;
    this.render();
    try {
      const result = await request(this.socket, "audience:list", { stream_id: stream });
      if (this.stream === stream) {
        this.data = result;
        this.message = "";
      }
    } catch (failure) {
      if (this.stream === stream) this.message = mediaErrorMessage(failure);
    } finally {
      this.loading = false;
      if (this.stream === stream) this.schedule(POLL_MS);
      this.render();
    }
  }

  async loadSummary() {
    if (!this.socket?.connected) return;
    try {
      const result = await request(this.socket, "audience:summary", {});
      if (!this.stream && result.summary) this.summary = result.summary;
    } catch {
      // 讀不到摘要不影響停播。
    }
    this.render();
  }

  async invite(entry) {
    const cohost = this.cohost();
    if (!cohost) return;
    await cohost.invite({ guest: entry.guest, name: entry.name });
    await this.refresh();
  }

  render() {
    const { el, data } = this;
    if (el.peak) el.peak.textContent = this.stream && data ? count(data.peak) : "—";
    if (el.unique) el.unique.textContent = this.stream && data ? count(data.unique) : "—";
    if (el.status) {
      let text = "開播後顯示在線的登入觀眾；訪客只顯示人數。";
      if (this.stream) text = this.message || (data ? `目前 ${count(data.count)} 人・本場峰值 ${count(data.peak)} 人・累計 ${count(data.unique)} 人・留言 ${count(data.chat)} 則` : "正在讀取觀眾名單…");
      if (el.status.textContent !== text) el.status.textContent = text;
    }
    if (el.list) {
      const cohost = this.cohost();
      const viewers = this.stream && Array.isArray(data?.viewers) ? data.viewers : [];
      el.list.replaceChildren(...viewers.filter((entry) => typeof entry?.name === "string").map((entry) => {
        const item = this.doc.createElement("li");
        item.className = "audience-entry";
        const name = this.doc.createElement("span");
        name.className = "audience-name";
        name.textContent = entry.name;
        item.append(name);
        if (cohost && entry.invitable && typeof entry.guest === "string") {
          const button = this.doc.createElement("button");
          button.type = "button";
          button.className = "secondary-button";
          button.textContent = "邀請連麥";
          button.addEventListener("click", () => { button.disabled = true; void this.invite(entry); });
          item.append(button);
        }
        return item;
      }));
    }
    if (el.guests) {
      const guests = this.stream && Number.isInteger(data?.guests) ? data.guests : null;
      el.guests.textContent = guests === null ? "" : (data.viewers?.length ? `另有 ${guests} 位訪客` : `登入觀眾 0 位、訪客 ${guests} 位`);
    }
    if (el.refresh) el.refresh.disabled = !this.stream || this.loading;
    this.renderSummary();
  }

  renderSummary() {
    const { el, summary } = this;
    if (!el.summary) return;
    el.summary.hidden = !summary;
    if (!summary) return;
    if (el.duration) el.duration.textContent = formatDuration(summary.duration_ms);
    if (el.summaryPeak) el.summaryPeak.textContent = `${count(summary.peak)} 人`;
    if (el.summaryUnique) el.summaryUnique.textContent = `${count(summary.unique)} 人`;
    if (el.summaryChat) el.summaryChat.textContent = `${count(summary.chat)} 則`;
    if (el.summaryTitle) el.summaryTitle.textContent = summary.title ? `標題：${summary.title}` : "";
  }
}

export function initAudience(doc = globalThis.document, options = {}) {
  const root = doc?.getElementById?.("audience");
  if (!root) return null;
  const byId = (id) => doc.getElementById(id);
  return new AudiencePanel({
    peak: byId("studio-peak"), unique: byId("studio-unique"), status: byId("audience-status"),
    list: byId("audience-list"), guests: byId("audience-guests"), refresh: byId("audience-refresh"),
    summary: byId("stream-summary"), close: byId("stream-summary-close"), duration: byId("summary-duration"),
    summaryPeak: byId("summary-peak"), summaryUnique: byId("summary-unique"), summaryChat: byId("summary-chat"),
    summaryTitle: byId("summary-title"),
  }, { doc, ...options });
}

const pageAudience = initAudience(globalThis.document);
if (pageAudience) globalThis.StreamTogetherAudience = pageAudience;
