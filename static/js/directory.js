/** 頻道目錄只讀公開 API，所有使用者文字以 textContent 插入。 */
export const CATEGORY_LABELS = { "just-chatting": "聊天", gaming: "遊戲", music: "音樂", education: "學習", technology: "科技", other: "其他" };

export function channelPath(slug) {
  if (typeof slug !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || slug.length < 3 || slug.length > 48) return null;
  return `/channels/${encodeURIComponent(slug)}`;
}

function thumbnailUrl(item, origin) {
  if (!item.thumbnail_url) return null;
  try {
    const url = new URL(item.thumbnail_url, origin);
    if (url.origin !== origin || url.pathname !== "/api/live/thumbnail"
        || url.searchParams.get("channel") !== item.slug
        || !/^[a-zA-Z0-9_-]{1,128}$/.test(url.searchParams.get("v") || "")) return null;
    return url.pathname + url.search;
  } catch { return null; }
}

function avatarUrl(item, origin) {
  if (!item.avatar_url) return null;
  try {
    const url = new URL(item.avatar_url, origin);
    if (url.origin !== origin || url.pathname !== `/channels/${item.slug}/media/avatar`
        || url.search || url.hash) return null;
    return url.pathname;
  } catch { return null; }
}

function appendChannelImage(document, frame, placeholder, url, alt, className, width, height) {
  const image = document.createElement("img");
  image.className = className;
  image.alt = alt;
  image.width = width;
  image.height = height;
  image.loading = "lazy";
  image.setAttribute("data-channel-image", "");
  const showFallback = (failed) => {
    image.hidden = failed;
    placeholder.setAttribute("aria-hidden", String(!failed));
  };
  image.addEventListener("error", () => showFallback(true));
  image.addEventListener("load", () => showFallback(image.naturalWidth === 0));
  // 先安裝事件，再指定來源；快取的失敗圖片可能已在插入前完成。
  image.src = url;
  frame.appendChild(image);
  if (image.complete) showFallback(image.naturalWidth === 0);
  return image;
}

export function renderChannelCard(document, item, origin) {
  const path = channelPath(item?.slug);
  if (!path) return null;
  const make = (tag, className, text) => {
    const node = document.createElement(tag);
    node.className = className;
    if (text !== undefined) node.textContent = String(text);
    return node;
  };
  const card = make("a", "channel-card card");
  card.href = path;
  const preview = make("div", "channel-card-preview");
  const imageUrl = thumbnailUrl(item, origin);
  const firstLetter = Array.from(String(item.display_name || "ST"))[0];
  const initial = make("span", "channel-card-initial channel-image-fallback", firstLetter);
  initial.setAttribute("role", "img");
  initial.setAttribute("aria-label", `${item.display_name || "頻道"} 的預設直播預覽`);
  initial.setAttribute("aria-hidden", String(Boolean(imageUrl)));
  preview.appendChild(initial);
  if (imageUrl) appendChannelImage(document, preview, initial, imageUrl,
    `${item.display_name || "頻道"} 的直播預覽`, "channel-card-thumbnail", 640, 360);
  preview.appendChild(make("span", item.live ? "badge badge-live is-live" : "badge", item.live ? "LIVE" : "離線"));
  const body = make("div", "channel-card-body");
  // 直播中沒有標題時（#78）：「{頻道名稱} 的直播」，與首頁、觀看頁、左側欄相同。
  const liveName = item.live === true && typeof item.display_name === "string" ? item.display_name.trim() : "";
  body.appendChild(make("h2", "channel-card-title", item.title || (liveName ? `${liveName} 的直播` : item.display_name || "頻道")));
  const owner = make("div", "channel-card-owner");
  const avatar = make("span", "channel-avatar channel-card-avatar channel-image-frame");
  const avatarImageUrl = avatarUrl(item, origin);
  const avatarFallback = make("span", "channel-image-fallback", "ST");
  avatarFallback.setAttribute("role", "img");
  avatarFallback.setAttribute("aria-label", `${item.display_name || "頻道"} 的預設頭像`);
  avatarFallback.setAttribute("aria-hidden", String(Boolean(avatarImageUrl)));
  avatar.appendChild(avatarFallback);
  if (avatarImageUrl) appendChannelImage(document, avatar, avatarFallback, avatarImageUrl,
    `${item.display_name || "頻道"} 的頭像`, "channel-card-avatar-image", 32, 32);
  owner.appendChild(avatar);
  owner.appendChild(make("p", "channel-name", `${item.display_name || ""} · ${item.host_name || ""}`));
  body.appendChild(owner);
  const count = Number.isInteger(item.viewers) && item.viewers >= 0 ? item.viewers : 0;
  body.appendChild(make("p", "muted", `${CATEGORY_LABELS[item.category] || "其他"} · ${count} 人觀看${item.following ? " · 已追蹤" : ""}`));
  if (Array.isArray(item.tags) && item.tags.length) {
    const tags = make("p", "channel-tags");
    for (const tag of item.tags.slice(0, 5)) tags.appendChild(make("span", "", `#${tag}`));
    body.appendChild(tags);
  }
  card.appendChild(preview);
  card.appendChild(body);
  return card;
}

export class DirectoryController {
  // 預設值包一層再呼叫：瀏覽器的 setTimeout／clearTimeout 掛在別的物件上呼叫（this.schedule(...)）
  // 會丟出 Illegal invocation，自動更新就不會發生（Node 不檢查，所以只有瀏覽器會出錯）。
  constructor({ document, location, fetcher = (...args) => globalThis.fetch(...args), delay = 15000,
                schedule = (callback, ms) => globalThis.setTimeout(callback, ms),
                cancel = (timer) => globalThis.clearTimeout(timer) }) {
    Object.assign(this, { document, location, fetcher, delay, schedule, cancel });
    this.active = false;
    this.pending = null;
    this.timer = null;
  }

  start() {
    if (this.active || this.document.visibilityState !== "visible") return;
    this.active = true;
    this.queue();
  }

  queue() {
    this.cancel(this.timer);
    this.timer = null;
    if (this.active && !this.pending && this.document.visibilityState === "visible") {
      this.timer = this.schedule(() => {
        this.timer = null;
        void this.refresh();
      }, this.delay);
    }
  }

  stop() {
    this.active = false;
    this.cancel(this.timer);
    this.timer = null;
    // 先解除舊請求，快速返回前景時可立即更新；舊 finally 不得改動新請求。
    const pending = this.pending;
    this.pending = null;
    pending?.abort();
  }

  async refresh() {
    if (!this.active || this.pending || this.document.visibilityState !== "visible") return;
    this.cancel(this.timer);
    this.timer = null;
    const request = new AbortController();
    this.pending = request;
    const status = this.document.getElementById("directory-status");
    try {
      const response = await this.fetcher(`/api/channels${this.location.search}`, { signal: request.signal, cache: "no-store", credentials: "same-origin" });
      if (!response.ok) throw new Error("directory unavailable");
      const payload = await response.json();
      if (!this.active || this.pending !== request || request.signal.aborted || !Array.isArray(payload.items)
          || !Number.isInteger(payload.total) || payload.total < 0) return;
      const cards = payload.items.slice(0, 24).map((item) => renderChannelCard(this.document, item, this.location.origin)).filter(Boolean);
      this.document.getElementById("directory-grid").replaceChildren(...cards);
      this.document.getElementById("directory-empty").hidden = cards.length > 0;
      status.textContent = `共 ${payload.total} 個頻道`;
      const pagination = this.document.getElementById("directory-pagination");
      if (pagination && Number.isInteger(payload.page) && Number.isInteger(payload.pages)) {
        const nodes = [];
        const link = (page, text) => {
          const anchor = this.document.createElement("a");
          const params = new URLSearchParams(this.location.search);
          params.set("page", String(page));
          anchor.href = `/?${params}`;
          anchor.className = "button secondary";
          anchor.textContent = text;
          return anchor;
        };
        if (payload.page > 1) nodes.push(link(payload.page - 1, "上一頁"));
        const label = this.document.createElement("span");
        label.textContent = `第 ${payload.page} / ${payload.pages} 頁`;
        nodes.push(label);
        if (payload.page < payload.pages) nodes.push(link(payload.page + 1, "下一頁"));
        pagination.replaceChildren(...nodes);
      }
    } catch (error) {
      if (this.active && this.pending === request && !request.signal.aborted && error.name !== "AbortError") {
        status.textContent = "直播列表暫時無法更新，稍後會重試。也可以重新整理頁面。";
      }
    } finally {
      if (this.pending === request) {
        this.pending = null;
        this.queue();
      }
    }
  }
}

// 每份 document 只有一個控制器；重複初始化不累加 timer 或監聽器。
const directoryPages = new WeakMap();

export function initializeDirectory({ document, window, ...options }) {
  if (!document.getElementById("directory-grid")) return null;
  if (directoryPages.has(document)) return directoryPages.get(document);
  const controller = new DirectoryController({ ...options, document, location: window.location });
  let mounted = false;
  let disposed = false;
  let visible = null;

  function syncVisibility(immediate) {
    const next = document.visibilityState === "visible";
    if (next === visible) return;
    visible = next;
    if (!visible) controller.stop();
    else {
      controller.start();
      if (immediate) void controller.refresh();
    }
  }

  function onVisibilityChange() { syncVisibility(true); }
  function mount(immediate) {
    if (mounted || disposed) return;
    mounted = true;
    visible = null;
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pagehide", onPageHide);
    syncVisibility(immediate);
  }

  function unmount() {
    controller.stop();
    if (!mounted) return;
    document.removeEventListener("visibilitychange", onVisibilityChange);
    window.removeEventListener("pagehide", onPageHide);
    mounted = false;
    visible = null;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    unmount();
    window.removeEventListener("pageshow", onPageShow);
    directoryPages.delete(document);
  }

  function onPageHide(event) {
    unmount();
    // BFCache 僅保留恢復入口；完整離頁則連恢復入口也移除。
    if (!event.persisted) dispose();
  }

  function onPageShow(event) {
    if (event.persisted && !mounted && !disposed) mount(true);
  }

  const page = { controller, dispose };
  directoryPages.set(document, page);
  window.addEventListener("pageshow", onPageShow);
  mount(false);
  return page;
}

if (typeof document !== "undefined" && typeof window !== "undefined") {
  initializeDirectory({ document, window });
}
