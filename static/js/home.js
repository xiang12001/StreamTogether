/** 首頁直播卡片：定期向 /api/live 取得公開的直播資訊，已直播時間每秒往上加。
 *
 * 伺服器只回傳直播狀態、標題、主播名稱、觀看人數與已直播毫秒，不含帳號 id 或連線資訊；
 * 所有文字都以 textContent 寫入。沒開播時顯示「目前沒有直播」，整張卡片仍是進入觀眾頁的連結。
 */
import { UptimeClock, formatViewers, hostNameOf } from "./live-info.js";

// 頁面在前景時每 15 秒更新一次；切到背景時暫停，回到前景立即更新。
export const REFRESH_MS = 15000;
const LIVE_SUMMARY = "點這裡進入直播間，和其他觀眾一起看、一起聊。";
const IDLE_SUMMARY = "可以先進入直播間等待，主播開播後會自動連線。";

// 伺服器資料的最小檢查：格式不符的欄位當作沒有，不讓錯誤資料蓋掉畫面。
export function normalizeLiveInfo(value) {
  if (!value || value.live !== true) return { live: false };
  const title = typeof value.title === "string" ? value.title.trim() : "";
  const elapsed = typeof value.elapsed_ms === "number" && Number.isFinite(value.elapsed_ms) && value.elapsed_ms >= 0
    ? value.elapsed_ms : null;
  return {
    live: true, title, hostName: hostNameOf(value.host_name),
    viewers: Number.isInteger(value.viewers) && value.viewers >= 0 ? value.viewers : null, elapsed,
  };
}

export class LiveCard {
  constructor(elements, { now } = {}) {
    this.elements = elements;
    this.uptime = new UptimeClock(elements.uptime, now ? { now } : undefined);
  }

  render(value) {
    const info = normalizeLiveInfo(value);
    const { card, badge, preview, heading, meta, host, viewers, summary } = this.elements;
    card.classList.toggle("is-live", info.live);
    badge.classList.toggle("is-live", info.live);
    preview.textContent = info.live ? "●" : "◌";
    heading.textContent = info.live ? info.title || "主播正在直播" : "目前沒有直播";
    heading.classList.toggle("live-card-title", info.live && !!info.title);
    meta.hidden = !info.live;
    if (info.live) card.setAttribute("aria-describedby", "live-card-meta");
    else card.removeAttribute("aria-describedby");
    host.textContent = info.live && info.hostName ? info.hostName : "—";
    viewers.textContent = info.live ? formatViewers(info.viewers) : "—";
    summary.textContent = info.live ? LIVE_SUMMARY : IDLE_SUMMARY;
    if (info.live && info.elapsed !== null) this.uptime.start(info.elapsed);
    else this.uptime.stop();
    return info;
  }
}

/**
 * 定期更新：fetchLive 回傳伺服器 JSON；失敗時保留目前畫面（已直播時間照常往上加），下一輪再試。
 * 同一時間只有一個請求與一個計時器。
 */
export class LiveCardUpdater {
  constructor(card, { fetchLive, isVisible = () => true, interval = REFRESH_MS } = {}) {
    this.card = card;
    this.fetchLive = fetchLive;
    this.isVisible = isVisible;
    this.interval = interval;
    this.timer = undefined;
    this.pending = false;
  }

  async refresh() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.pending) return;
    this.pending = true;
    try {
      this.card.render(await this.fetchLive());
    } catch {
      // 網路或伺服器暫時無法回應：維持目前畫面。
    } finally {
      this.pending = false;
      this.schedule();
    }
  }

  schedule() {
    clearTimeout(this.timer);
    this.timer = this.isVisible() ? setTimeout(() => { void this.refresh(); }, this.interval) : undefined;
  }

  visibilityChanged() {
    if (this.isVisible()) void this.refresh();
    else {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
}

async function fetchLive() {
  const response = await fetch("/api/live", { cache: "no-store" });
  if (!response.ok) throw new Error("直播資訊暫時無法讀取");
  return response.json();
}

const cardElement = globalThis.document?.getElementById("live-card");
if (cardElement) {
  const byId = (id) => document.getElementById(id);
  const card = new LiveCard({
    card: cardElement, badge: byId("live-card-badge"), preview: byId("live-card-preview"),
    heading: byId("live-card-heading"), meta: byId("live-card-meta"), host: byId("live-card-host"),
    viewers: byId("live-card-viewers"), uptime: byId("live-card-uptime"), summary: byId("live-card-summary"),
  });
  const updater = new LiveCardUpdater(card, {
    fetchLive, isVisible: () => document.visibilityState !== "hidden",
  });
  document.addEventListener("visibilitychange", () => updater.visibilityChanged());
  void updater.refresh();
}
