/** 首頁「瀏覽分類」（#72）：一直顯示所有分類卡片，內容都是真的直播。
 *
 * - 單房間讀 /api/live（最多一場），頻道頁啟用（多房間）時讀 /api/channels?view=live；每 15 秒更新，分頁在背景時暫停。
 * - 卡片寫「N 個直播中」或「目前沒有直播」；有直播的分類排前面、加紅點。卡片先由伺服器畫好，這裡只更新。
 * - 點卡片在下方列出該分類的直播；沒有直播時顯示「這個分類還沒有人開播」與「開始直播」。再點一次收起。
 * 所有文字以 textContent 寫入，連結只接受同站路徑。讀取失敗時保留目前畫面，下一輪再試。
 */
import { REFRESH_MS, channelUrl } from "./home.js";
import { formatViewers, hostNameOf, streamTitleOf } from "./live-info.js";
import {
  categoryIcon, countByCategory, countText, fillCategoryTag, findCategory, normalizeCategory, orderCategories,
} from "./stream-categories.js";

function localPath(value) {
  return typeof value === "string" && value.startsWith("/") && !value.startsWith("//") ? value : null;
}

function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

/** 單房間：/api/live 直播中且分類認得時回傳一場。 */
export function singleRoomStreams(value, watchUrl) {
  const category = normalizeCategory(value?.category);
  const url = localPath(watchUrl);
  if (value?.live !== true || !category || !url) return [];
  return [{ live: true, category, title: text(value.title), host: hostNameOf(value.host_name),
    viewers: Number.isInteger(value.viewers) && value.viewers >= 0 ? value.viewers : null, url }];
}

/** 多房間：/api/channels 的直播中頻道；用這一場的分類（stream_category），不是頻道資料的分類。 */
export function channelStreams(value) {
  const rows = Array.isArray(value?.items) ? value.items : [];
  const streams = [];
  for (const row of rows) {
    const category = normalizeCategory(row?.stream_category);
    const url = localPath(row?.url);
    if (row?.live !== true || !category || !url) continue;
    streams.push({ live: true, category, title: text(row.title), host: text(row.display_name) || hostNameOf(row.host_name),
      viewers: Number.isInteger(row.viewers) && row.viewers >= 0 ? row.viewers : null, url });
  }
  return streams;
}

export class CategoryBrowser {
  constructor(elements, { doc = globalThis.document } = {}) {
    this.el = elements;
    this.doc = doc;
    this.streams = [];
    this.selected = null;
    for (const card of elements.cards) {
      const icon = card.querySelector?.(".category-card-icon");
      if (icon && !icon.childNodes?.length) icon.append(categoryIcon(doc, card.dataset.category, 22));
      card.addEventListener("click", () => this.select(card.dataset.category));
    }
  }

  update(streams) {
    this.streams = streams;
    const counts = countByCategory(streams);
    const byCode = new Map(this.el.cards.map((card) => [card.dataset.category, card]));
    for (const { code, count } of orderCategories(counts)) {
      const card = byCode.get(code);
      if (!card) continue;
      card.classList.toggle("is-live", count > 0);
      const label = card.querySelector?.(".category-count-text");
      if (label && label.textContent !== countText(count)) label.textContent = countText(count);
      // 依順序重新放進清單（有直播的在前）；同一個節點移動，焦點不會掉。
      const item = card.closest?.("li") || card;
      if (this.el.grid && item.parentNode === this.el.grid) this.el.grid.append(item);
    }
    this.renderPanel();
  }

  select(code) {
    const next = this.selected === code ? null : normalizeCategory(code);
    this.selected = next;
    for (const card of this.el.cards) card.setAttribute("aria-expanded", String(card.dataset.category === next));
    this.renderPanel();
  }

  renderPanel() {
    const { panel, heading, list, empty } = this.el;
    if (!panel) return;
    panel.hidden = !this.selected;
    if (!this.selected) return;
    const category = findCategory(this.selected);
    heading.textContent = category.label;
    const streams = this.streams.filter((stream) => stream.category === this.selected);
    list.replaceChildren(...streams.map((stream) => this.row(stream)));
    list.hidden = streams.length === 0;
    empty.hidden = streams.length > 0;
  }

  row(stream) {
    const make = (tag, className, value) => {
      const node = this.doc.createElement(tag);
      node.className = className;
      if (value !== undefined) node.textContent = value;
      return node;
    };
    const link = make("a", "category-stream-link");
    link.href = stream.url;
    const tag = make("span", "category-tag");
    fillCategoryTag(tag, stream.category, this.doc);
    const body = make("span", "category-stream-text");
    body.append(make("strong", "category-stream-title", streamTitleOf(stream.title, stream.host, "主播正在直播")),
      make("span", "category-stream-host", stream.host || "直播間"));
    // 紅點由 categories.css 的 ::before 畫。
    const live = make("span", "category-stream-live", `${formatViewers(stream.viewers)} 人觀看`);
    link.append(tag, body, live);
    const item = make("li", "category-stream");
    item.append(link);
    return item;
  }
}

export class CategoryBrowserUpdater {
  constructor(browser, { fetchStreams, isVisible = () => true, interval = REFRESH_MS } = {}) {
    this.browser = browser;
    this.fetchStreams = fetchStreams;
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
      this.browser.update(await this.fetchStreams());
    } catch {
      // 網路或伺服器暫時無法回應：維持目前畫面。
    } finally {
      this.pending = false;
      this.timer = this.isVisible() ? setTimeout(() => { void this.refresh(); }, this.interval) : undefined;
    }
  }
}

export function initCategoryBrowser(doc = globalThis.document) {
  const section = doc?.getElementById?.("category-browser");
  if (!section) return null;
  const cards = [...section.querySelectorAll(".category-card")];
  const browser = new CategoryBrowser({
    cards, grid: doc.getElementById("category-grid"), panel: doc.getElementById("category-panel"),
    heading: doc.getElementById("category-panel-heading"), list: doc.getElementById("category-streams"),
    empty: doc.getElementById("category-empty"),
  }, { doc });
  const single = section.dataset.source !== "channels";
  const watchUrl = section.dataset.watchUrl || "/watch";
  const path = single ? channelUrl("/api/live", doc.body?.dataset?.channel || "") : "/api/channels?view=live";
  const fetchStreams = async () => {
    const response = await fetch(path, { cache: "no-store" });
    if (!response.ok) throw new Error("直播資訊暫時無法讀取");
    const value = await response.json();
    return single ? singleRoomStreams(value, watchUrl) : channelStreams(value);
  };
  const updater = new CategoryBrowserUpdater(browser, { fetchStreams, isVisible: () => doc.visibilityState !== "hidden" });
  doc.addEventListener("visibilitychange", () => { if (doc.visibilityState !== "hidden") void updater.refresh(); });
  void updater.refresh();
  return browser;
}

initCategoryBrowser(globalThis.document);
