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
  const initial = make("span", "channel-card-initial", Array.from(String(item.display_name || "ST"))[0]);
  initial.setAttribute("aria-hidden", "true");
  preview.appendChild(initial);
  if (imageUrl) {
    const img = make("img", "channel-card-thumbnail");
    img.alt = "";
    img.loading = "lazy";
    img.src = imageUrl;
    img.addEventListener("error", () => { img.hidden = true; });
    preview.appendChild(img);
  }
  preview.appendChild(make("span", item.live ? "badge badge-live is-live" : "badge", item.live ? "LIVE" : "離線"));
  const body = make("div", "channel-card-body");
  body.appendChild(make("h2", "channel-card-title", item.title || item.display_name || "頻道"));
  body.appendChild(make("p", "channel-name", `${item.display_name || ""} · ${item.host_name || ""}`));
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
  constructor({ document, location, fetcher = globalThis.fetch, delay = 15000,
                schedule = setTimeout, cancel = clearTimeout }) {
    Object.assign(this, { document, location, fetcher, delay, schedule, cancel });
    this.active = false;
    this.pending = null;
    this.timer = null;
  }

  start() {
    if (this.active) return;
    this.active = true;
    this.queue();
  }

  queue() {
    this.cancel(this.timer);
    if (this.active) this.timer = this.schedule(() => void this.refresh(), this.delay);
  }

  stop() {
    this.active = false;
    this.cancel(this.timer);
    this.pending?.abort();
  }

  async refresh() {
    if (!this.active || this.pending) return;
    const request = new AbortController();
    this.pending = request;
    const status = this.document.getElementById("directory-status");
    try {
      const response = await this.fetcher(`/api/channels${this.location.search}`, { signal: request.signal, cache: "no-store", credentials: "same-origin" });
      if (!response.ok) throw new Error("directory unavailable");
      const payload = await response.json();
      if (!this.active || request.signal.aborted || !Array.isArray(payload.items)
          || !Number.isInteger(payload.total) || payload.total < 0) return;
      const cards = payload.items.slice(0, 24).map((item) => renderChannelCard(this.document, item, this.location.origin)).filter(Boolean);
      this.document.getElementById("directory-grid").replaceChildren(...cards);
      this.document.getElementById("directory-empty").hidden = cards.length > 0;
      status.textContent = `共 ${payload.total} 個頻道 · 每頁最多 24 個`;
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
      if (this.active && error.name !== "AbortError") status.textContent = "直播列表暫時無法更新，稍後會重試。也可以重新整理頁面。";
    } finally {
      if (this.pending === request) this.pending = null;
      this.queue();
    }
  }
}

if (typeof document !== "undefined" && document.getElementById("directory-grid")) {
  const controller = new DirectoryController({ document, location: window.location });
  controller.start();
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) controller.stop();
    else { controller.start(); void controller.refresh(); }
  });
  window.addEventListener("pagehide", () => controller.stop());
  window.addEventListener("pageshow", (event) => { if (event.persisted) { controller.start(); void controller.refresh(); } });
}
