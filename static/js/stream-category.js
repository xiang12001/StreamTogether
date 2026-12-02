/** 直播分類（#72）：主播後台的下拉選單，與觀看頁資訊列的分類標籤。
 *
 * 主播後台（#stream-category）：
 * - 預設「聊天」。開播前選的分類跟著 broadcast:start 一起送出（broadcast.js 經 startPayload() 取得）。
 * - 直播中改選時送 broadcast:category；失敗（例如太頻繁）時換回伺服器目前的分類並說明原因。
 * - 直播中以伺服器的分類（stream:state）為準。
 * - 質感主題：畫面上是封面小圖（#stream-category-covers，CategoryCoverPicker），select 留在 DOM 裡同步。
 * 觀看頁（#stream-category-tag）：watch.js 收到 stream:state 時呼叫 render(state)，直播中才顯示標籤。
 * broadcast.js、watch.js 只經 globalThis.StreamTogetherCategory／StreamTogetherCategoryTag 使用；沒載入時行為與原本相同。
 */
import { request } from "./webrtc-common.js";
import {
  DEFAULT_CATEGORY, STREAM_CATEGORIES, fillCategoryTag, findCategory, normalizeCategory,
} from "./stream-categories.js";

/**
 * 主播後台的分類封面小圖（質感主題，PREMIUM-THEME.md）：一組真的 radio 按鈕（Tab 進入、方向鍵切換），
 * 和原本的 #stream-category 同步。選封面時改 select 的值並送出 change 事件，由 CategoryControl 照原本的流程處理
 * （開播前只記下、直播中送 broadcast:category、失敗時換回）；CategoryControl.render() 再呼叫 sync() 讓封面跟著 select。
 * 忙碌（開播中、送出中）時用 aria-disabled 而不是 disabled，鍵盤焦點不會因為停用而跑掉；這時的選擇不採用。
 */
export class CategoryCoverPicker {
  constructor(container, select, { doc = container?.ownerDocument || globalThis.document } = {}) {
    this.container = container;
    this.select = select;
    this.inputs = new Map();
    for (const category of STREAM_CATEGORIES) {
      const option = doc.createElement("label");
      option.className = "category-cover-option";
      option.dataset.category = category.code;
      const input = doc.createElement("input");
      input.type = "radio";
      input.name = "stream-category-cover";
      input.value = category.code;
      // 封面插畫由 categories.css 依 data-category 畫；名稱以 textContent 寫入，也是這個 radio 的名稱。
      const thumb = doc.createElement("span");
      thumb.className = "category-cover-thumb";
      thumb.textContent = category.label;
      option.append(input, thumb);
      input.addEventListener("change", () => this.choose(category.code));
      this.inputs.set(category.code, input);
      container.append(option);
    }
    // 封面小圖可以用了：原本的 select 只留在 DOM 裡同步（categories.css 不再顯示它）。
    container.hidden = false;
    select.closest?.(".stream-category-field")?.classList?.add("has-cover-picker");
    this.sync();
  }

  choose(code) {
    const value = normalizeCategory(code);
    if (!value || this.select.disabled || this.select.value === value) {
      this.sync();
      return;
    }
    this.select.value = value;
    this.select.dispatchEvent(new globalThis.Event("change", { bubbles: true }));
    this.sync();
  }

  sync() {
    const busy = !!this.select.disabled;
    this.container.setAttribute?.("aria-disabled", String(busy));
    for (const [code, input] of this.inputs) {
      input.checked = code === this.select.value;
      input.setAttribute?.("aria-disabled", String(busy));
    }
  }
}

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
    // 封面小圖（CategoryCoverPicker）跟著 select 的值與忙碌狀態。
    this.picker?.sync();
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
    const control = new CategoryControl({ select, status: doc.getElementById("stream-category-status") }, options);
    const covers = doc.getElementById?.("stream-category-covers");
    if (covers) control.picker = new CategoryCoverPicker(covers, select, { doc });
    globalThis.StreamTogetherCategory = control;
  }
  const tag = doc?.getElementById?.("stream-category-tag");
  if (tag) globalThis.StreamTogetherCategoryTag = new CategoryTag(tag);
}

initStreamCategory(globalThis.document);
