/** 直播分類（#72）：主播後台的下拉選單，與觀看頁資訊列的分類標籤。
 *
 * 主播後台（#stream-category）：
 * - 預設「聊天」。開播前選的分類跟著 broadcast:start 一起送出（broadcast.js 經 startPayload() 取得）。
 * - 直播中改選時送 broadcast:category；失敗（例如太頻繁）時換回伺服器目前的分類並說明原因。
 * - 直播中以伺服器的分類（stream:state）為準。
 * 觀看頁（#stream-category-tag）：watch.js 收到 stream:state 時呼叫 render(state)，直播中才顯示標籤。
 * broadcast.js、watch.js 只經 globalThis.StreamTogetherCategory／StreamTogetherCategoryTag 使用；沒載入時行為與原本相同。
 */
import { request } from "./webrtc-common.js";
import { DEFAULT_CATEGORY, fillCategoryTag, findCategory, normalizeCategory } from "./stream-categories.js";

export class CategoryControl {
  constructor(elements, { send = request } = {}) {
    this.el = elements;
    this.send = send;
    this.host = null;
    this.pending = false;
    this.message = "";
    this.wasLive = null;
    if (!normalizeCategory(elements.select.value)) elements.select.value = DEFAULT_CATEGORY;
    elements.select.addEventListener("change", () => { void this.change(elements.select.value); });
  }

  // broadcast.js 提供：socket、live()（自己正在直播的 stream_id 或 null）、serverCategory()（stream:state 的分類）、
  // busy()（開播或停播中）。
  attach(host) {
    this.host = host;
    this.sync();
  }

  startPayload() {
    return { category: normalizeCategory(this.el.select.value) ?? DEFAULT_CATEGORY };
  }

  async change(value) {
    const code = normalizeCategory(value);
    const streamId = this.host?.live?.() ?? null;
    if (!code || !streamId) {
      // 開播前：只記在選單上，開播時一起送出。
      this.message = "";
      this.render();
      return;
    }
    const before = normalizeCategory(this.host.serverCategory());
    this.pending = true;
    this.message = "";
    this.render();
    try {
      const result = await this.send(this.host.socket, "broadcast:category", { stream_id: streamId, category: code });
      this.message = result?.changed === false ? "" : `已改成「${findCategory(code).label}」，觀眾立即看到。`;
    } catch (failure) {
      if (before) this.el.select.value = before;
      this.message = failure?.message || "分類更新失敗，請稍後再試。";
    } finally {
      this.pending = false;
      this.render();
    }
  }

  // broadcast.js 每次更新按鈕時呼叫。
  sync() {
    const live = this.host?.live?.() ?? null;
    if (live !== this.wasLive) {
      this.wasLive = live;
      this.message = "";
    }
    const server = live ? normalizeCategory(this.host.serverCategory()) : null;
    if (server && !this.pending && this.el.select.value !== server) this.el.select.value = server;
    this.render();
  }

  render() {
    this.el.select.disabled = this.pending || !!this.host?.busy?.();
    if (this.el.status && this.el.status.textContent !== this.message) this.el.status.textContent = this.message;
  }
}

export class CategoryTag {
  constructor(node) {
    this.node = node;
  }

  render(state) {
    fillCategoryTag(this.node, state?.live === true ? state.category : null);
  }
}

export function initStreamCategory(doc = globalThis.document, options = {}) {
  const select = doc?.getElementById?.("stream-category");
  if (select) {
    globalThis.StreamTogetherCategory = new CategoryControl({ select, status: doc.getElementById("stream-category-status") }, options);
  }
  const tag = doc?.getElementById?.("stream-category-tag");
  if (tag) globalThis.StreamTogetherCategoryTag = new CategoryTag(tag);
}

initStreamCategory(globalThis.document);
