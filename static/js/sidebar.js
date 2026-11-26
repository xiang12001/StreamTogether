/** 左側欄：正在直播（與追蹤中）的頻道清單，可收合成一排頭像。
 *
 * 只讀公開的 /api/live（單房間）或 /api/channels（頻道頁啟用時），不含帳號 id 或連線資訊；
 * 所有文字以 textContent 寫入，連結與圖片只接受同站路徑。讀取失敗時保留目前畫面，下一輪再試。
 */
import { LiveCardUpdater, channelUrl, normalizeLiveInfo } from "./home.js";
import { formatViewers, streamTitleOf } from "./live-info.js";
import { fillCategoryTag, findCategory, normalizeCategory } from "./stream-categories.js";

export const SIDEBAR_PREFERENCE_KEY = "streamtogether.sidebar";
export const SIDEBAR_REFRESH_MS = 30000;
// 側欄只列前幾個；完整清單在首頁。
export const SIDEBAR_MAX_ITEMS = 12;

// 預設展開；無痕視窗或封鎖網站資料時 localStorage 可能不存在或丟出例外，此時維持展開、不記住。
export function loadSidebarCollapsed(key = SIDEBAR_PREFERENCE_KEY) {
  try {
    return globalThis.localStorage?.getItem(key) === "collapsed";
  } catch {
    return false;
  }
}

export function storeSidebarCollapsed(collapsed, key = SIDEBAR_PREFERENCE_KEY) {
  try {
    globalThis.localStorage?.setItem(key, collapsed ? "collapsed" : "expanded");
  } catch {
    // 無法保存只影響下次載入。
  }
}

// 只接受同站的絕對路徑（/開頭，但不是 //）；其他一律當作沒有。
export function localPath(value) {
  return typeof value === "string" && /^\/(?![/\\])/.test(value) ? value : null;
}

export function initialOf(name) {
  const first = Array.from(typeof name === "string" ? name.trim() : "")[0];
  return first ? first.toLocaleUpperCase("zh-TW") : "ST";
}

/** 單房間：/api/live 最多一個項目，連到觀看頁。 */
export function singleRoomItems(value, watchUrl) {
  const info = normalizeLiveInfo(value);
  const url = localPath(watchUrl);
  if (!info.live || !url) return [];
  // 直播分類（#72）：認得的代號才帶 category，沒有時與原本的項目相同。
  const category = normalizeCategory(value.category);
  return [{ name: info.hostName || "直播間", detail: streamTitleOf(info.title, info.hostName, "正在直播"), viewers: info.viewers,
    live: true, url, avatar: null, ...(category ? { category } : {}) }];
}

/** 多房間：/api/channels 的公開欄位；格式不符的項目略過。 */
export function channelItems(value) {
  const rows = Array.isArray(value?.items) ? value.items : [];
  const items = [];
  for (const row of rows) {
    const url = localPath(row?.url);
    const name = typeof row?.display_name === "string" ? row.display_name.trim() : "";
    if (!url || !name) continue;
    const live = row.live === true;
    const title = typeof row.title === "string" ? row.title.trim() : "";
    const category = live ? normalizeCategory(row.stream_category) : null;
    items.push({ name, detail: live ? streamTitleOf(title, name, "正在直播") : "未開播", live, url,
      viewers: live && Number.isInteger(row.viewers) && row.viewers >= 0 ? row.viewers : null,
      avatar: localPath(row.avatar_url), ...(category ? { category } : {}) });
    if (items.length >= SIDEBAR_MAX_ITEMS) break;
  }
  return items;
}

export class SidebarList {
  constructor({ list, empty }, doc = globalThis.document) {
    this.list = list;
    this.empty = empty;
    this.document = doc;
    this.key = null;
  }

  element(tag, className, text) {
    const node = this.document.createElement(tag);
    node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  row(item) {
    const viewers = item.live ? formatViewers(item.viewers) : null;
    const link = this.element("a", item.live ? "sidebar-item is-live" : "sidebar-item");
    link.href = item.url;
    link.title = `${item.name}｜${item.detail}`;
    const category = item.category ? findCategory(item.category) : null;
    link.setAttribute("aria-label", item.live
      ? `${item.name}，正在直播：${item.detail}，${category ? `分類：${category.label}，` : ""}${viewers} 人觀看`
      : `${item.name}，未開播`);
    const avatar = this.element("span", "sidebar-avatar", initialOf(item.name));
    avatar.setAttribute("aria-hidden", "true");
    if (item.avatar) {
      const image = this.element("img", "sidebar-avatar-image");
      image.alt = "";
      image.src = item.avatar;
      // 讀不到圖片時露出底下的文字頭像。
      image.addEventListener("error", () => image.remove());
      avatar.append(image);
    }
    const text = this.element("span", "sidebar-text");
    text.append(this.element("span", "sidebar-name", item.name), this.element("span", "sidebar-detail", item.detail));
    if (category) {
      const tag = this.element("span", "category-tag sidebar-category");
      fillCategoryTag(tag, category.code, this.document);
      text.append(tag);
    }
    link.append(avatar, text);
    if (viewers !== null) link.append(this.element("span", "sidebar-viewers", viewers));
    const row = this.element("li", "sidebar-row");
    row.append(link);
    return row;
  }

  render(items) {
    // 內容沒變就不重建，焦點與滑鼠停留的項目不會跳掉。
    const key = JSON.stringify(items);
    if (key === this.key) return;
    this.key = key;
    this.list.replaceChildren(...items.map((item) => this.row(item)));
    this.empty.hidden = items.length > 0;
  }
}

/**
 * 觀看頁（#78）：目前這場直播的那一列跟資訊列用同一份即時狀態更新，不等下一輪讀取。
 * watch.js 收到 stream:state 時呼叫 state()、收到 viewers:count 時呼叫 viewers()；其他列照常每 30 秒讀取。
 * 還沒收到即時狀態時（例如首頁），完全照伺服器清單顯示。
 */
export class CurrentStreamSync {
  constructor({ single = true, watchUrl = "", path = "" } = {}) {
    this.single = single;
    this.watchUrl = watchUrl;
    this.path = path;
    this.live = undefined;
    this.count = undefined;
    this.sections = [];
    this.missingFor = null;
  }

  /** 每個側欄分區登記一次；render(items) 傳入伺服器清單，回傳畫面上實際顯示的項目。 */
  section({ list, view = "live", refresh = () => {} }) {
    const entry = {
      list, view, refresh, items: [],
      render: (items) => {
        entry.items = items;
        const shown = this.patch(items, entry);
        list.render(shown);
        return shown;
      },
    };
    this.sections.push(entry);
    return entry;
  }

  state(state) {
    this.live = state && typeof state === "object" ? state : { live: false };
    this.rerender();
  }

  viewers(count) {
    this.count = Number.isInteger(count) && count >= 0 ? count : null;
    this.rerender();
  }

  rerender() {
    for (const entry of this.sections) entry.list.render(this.patch(entry.items, entry));
  }

  patch(items, entry) {
    const state = this.live;
    if (state === undefined) return items;
    const viewers = (item) => (this.count === undefined ? item?.viewers ?? null : this.count);
    if (this.single) {
      if (state.live !== true) return [];
      return singleRoomItems({
        live: true, title: state.title, host_name: state.host_name, category: state.category, viewers: viewers(items[0]),
      }, this.watchUrl);
    }
    const index = items.findIndex((item) => item.url === this.path);
    if (index < 0) {
      // 伺服器清單還沒有這一場（剛開播）：立刻重新讀取一次，拿到頭像等完整資料。
      if (state.live === true && entry.view === "live" && this.missingFor !== state.stream_id) {
        this.missingFor = state.stream_id;
        entry.refresh();
      }
      return items;
    }
    if (state.live !== true) {
      if (entry.view === "live") return items.filter((_, at) => at !== index);
      const { category: _category, ...rest } = items[index];
      return items.map((item, at) => (at === index ? { ...rest, live: false, detail: "未開播", viewers: null } : item));
    }
    const { category: _category, ...rest } = items[index];
    const category = normalizeCategory(state.category);
    const current = { ...rest, live: true, detail: streamTitleOf(state.title, rest.name, "正在直播"), viewers: viewers(rest),
      ...(category ? { category } : {}) };
    return items.map((item, at) => (at === index ? current : item));
  }
}

export class SidebarCollapse {
  constructor({ root, button }, { collapsed = loadSidebarCollapsed(), key = SIDEBAR_PREFERENCE_KEY } = {}) {
    this.root = root;
    this.button = button;
    this.key = key;
    button?.addEventListener("click", () => this.toggle());
    this.apply(collapsed === true);
  }

  apply(collapsed) {
    this.collapsed = collapsed;
    this.root.dataset.collapsed = String(collapsed);
    if (!this.button) return;
    const label = collapsed ? "展開側欄" : "收合側欄";
    this.button.setAttribute("aria-expanded", String(!collapsed));
    this.button.setAttribute("aria-label", label);
    this.button.title = label;
  }

  toggle() {
    this.apply(!this.collapsed);
    storeSidebarCollapsed(this.collapsed, this.key);
  }
}

async function fetchJson(path) {
  const response = await fetch(path, { cache: "no-store" });
  if (!response.ok) throw new Error("直播清單暫時無法讀取");
  return response.json();
}

/** 頁面沒有側欄時不做任何事；回傳更新器清單供測試使用。 */
export function initSidebar(doc = globalThis.document) {
  const root = doc?.getElementById?.("live-sidebar");
  if (!root) return null;
  const collapse = new SidebarCollapse({ root, button: doc.getElementById("sidebar-toggle") });
  const single = root.dataset.source !== "channels";
  const sync = new CurrentStreamSync({ single, watchUrl: root.dataset.watchUrl, path: doc.location?.pathname || "" });
  const updaters = [];
  for (const section of root.querySelectorAll(".sidebar-section")) {
    const list = new SidebarList({
      list: section.querySelector(".sidebar-list"), empty: section.querySelector(".sidebar-empty"),
    }, doc);
    const view = section.dataset.view;
    const path = single ? channelUrl("/api/live", doc.body?.dataset?.channel || "")
      : `/api/channels?view=${view === "following" ? "following" : "live"}`;
    const entry = sync.section({ list, view: view === "following" ? "following" : "live" });
    const updater = new LiveCardUpdater({
      render: (value) => entry.render(single ? singleRoomItems(value, root.dataset.watchUrl) : channelItems(value)),
    }, { fetchLive: () => fetchJson(path), isVisible: () => doc.visibilityState !== "hidden", interval: SIDEBAR_REFRESH_MS });
    entry.refresh = () => { void updater.refresh(); };
    updaters.push(updater);
    void updater.refresh();
  }
  doc.addEventListener("visibilitychange", () => { for (const updater of updaters) updater.visibilityChanged(); });
  // 觀看頁的 watch.js 經這個掛勾送來即時狀態（其他頁不會呼叫）。
  globalThis.StreamTogetherSidebar = sync;
  return { collapse, updaters, sync };
}

initSidebar();
