/** 首頁直播卡片：定期向 /api/live 取得公開的直播資訊，已直播時間每秒往上加。
 *
 * 伺服器只回傳直播狀態、標題、主播名稱、觀看人數、已直播毫秒與縮圖版本，不含帳號 id 或連線資訊；
 * 所有文字都以 textContent 寫入。沒開播時顯示「目前沒有直播」，整張卡片仍是進入觀眾頁的連結。
 * 縮圖：主播在後台設定（自動每 30 秒、固定畫面或上傳圖片），版本改變時才換圖；沒有縮圖或讀不到時顯示圓點。
 */
import { UptimeClock, formatViewers, hostNameOf, streamTitleOf } from "./live-info.js";
import { fillCategoryTag, normalizeCategory } from "./stream-categories.js";

// 頁面在前景時每 15 秒更新一次；切到背景時暫停，回到前景立即更新。
export const REFRESH_MS = 15000;
const LIVE_SUMMARY = "點這裡進入直播間，和其他觀眾一起看、一起聊。";
const IDLE_SUMMARY = "可以先進入直播間等待，主播開播後會自動連線。";
// 縮圖版本是伺服器產生的隨機字串（secrets.token_urlsafe）；格式不符時當作沒有縮圖，不拼進網址。
export const THUMBNAIL_PATH = "/api/live/thumbnail";
const THUMBNAIL_VERSION = /^[A-Za-z0-9_-]{8,64}$/;

/** 直播中且有縮圖時回傳讀圖網址（帶版本），否則 null。 */
export function channelUrl(path, channel = "") {
  if (!channel) return path;
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(channel)) throw new Error("頻道網址格式不正確");
  return `${path}${path.includes("?") ? "&" : "?"}channel=${encodeURIComponent(channel)}`;
}

export function thumbnailUrl(value, channel = "") {
  const version = value?.live === true ? value.thumbnail : null;
  return typeof version === "string" && THUMBNAIL_VERSION.test(version)
    ? channelUrl(`${THUMBNAIL_PATH}?v=${version}`, channel) : null;
}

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
  constructor(elements, { now, channel = "" } = {}) {
    this.elements = elements;
    this.channel = channel;
    this.uptime = new UptimeClock(elements.uptime, now ? { now } : undefined);
    const { thumb, dot } = elements;
    // 伺服器版面已經放好的縮圖網址；同一張不重新載入。
    this.thumbnail = thumb.getAttribute?.("src") || null;
    // 讀不到（例如剛好停播或換圖，舊網址回 404）時改顯示圓點，等下一次更新換成新版本。
    const failed = () => {
      thumb.hidden = true;
      dot.hidden = false;
    };
    thumb.addEventListener?.("error", failed);
    // JavaScript 載入前就已經讀取失敗的圖片不會再觸發 error 事件。
    if (this.thumbnail && thumb.complete && thumb.naturalWidth === 0) failed();
  }

  showThumbnail(url) {
    const { thumb, dot } = this.elements;
    if (url === this.thumbnail) return;
    this.thumbnail = url;
    if (url) thumb.src = url;
    else thumb.removeAttribute?.("src");
    thumb.hidden = !url;
    dot.hidden = !!url;
  }

  render(value) {
    const info = normalizeLiveInfo(value);
    const { card, badge, dot, heading, meta, host, viewers, summary } = this.elements;
    card.classList.toggle("is-live", info.live);
    badge.classList.toggle("is-live", info.live);
    dot.textContent = info.live ? "●" : "◌";
    this.showThumbnail(thumbnailUrl(value, this.channel));
    heading.textContent = info.live ? streamTitleOf(info.title, info.hostName, "主播正在直播") : "目前沒有直播";
    heading.classList.toggle("live-card-title", info.live && !!info.title);
    meta.hidden = !info.live;
    if (info.live) card.setAttribute("aria-describedby", "live-card-meta");
    else card.removeAttribute("aria-describedby");
    host.textContent = info.live && info.hostName ? info.hostName : "—";
    viewers.textContent = info.live ? formatViewers(info.viewers) : "—";
    summary.textContent = info.live ? LIVE_SUMMARY : IDLE_SUMMARY;
    // 直播分類標籤（#72）：直播中才顯示；不認得的代號不顯示。
    if (this.elements.category) fillCategoryTag(this.elements.category, info.live ? value?.category : null);
    this.setCover(info.live ? normalizeCategory(value?.category) : null);
    if (info.live && info.elapsed !== null) this.uptime.start(info.elapsed);
    else this.uptime.stop();
    return info;
  }

  // 質感主題（PREMIUM-THEME.md）：主播沒有縮圖（或讀不到）時，預覽框用這一場分類的封面當背景。
  // 只標上認得的分類代號，封面圖與顯示條件都在 categories.css。
  setCover(code) {
    const preview = this.elements.preview;
    if (!preview?.dataset) return;
    if (code) preview.dataset.category = code;
    else delete preview.dataset.category;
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
  const response = await fetch(channelUrl("/api/live", document.body?.dataset?.channel || ""), { cache: "no-store" });
  if (!response.ok) throw new Error("直播資訊暫時無法讀取");
  return response.json();
}

const cardElement = globalThis.document?.getElementById("live-card");
if (cardElement) {
  const byId = (id) => document.getElementById(id);
  const card = new LiveCard({
    card: cardElement, badge: byId("live-card-badge"),
    preview: byId("live-card-preview"), thumb: byId("live-card-thumb"), dot: byId("live-card-dot"),
    heading: byId("live-card-heading"), meta: byId("live-card-meta"), host: byId("live-card-host"),
    viewers: byId("live-card-viewers"), uptime: byId("live-card-uptime"), summary: byId("live-card-summary"),
    category: byId("live-card-category"),
  }, { channel: document.body?.dataset?.channel || "" });
  const updater = new LiveCardUpdater(card, {
    fetchLive, isVisible: () => document.visibilityState !== "hidden",
  });
  document.addEventListener("visibilitychange", () => updater.visibilityChanged());
  void updater.refresh();
}
