/** 進階濾鏡按鈕（濾鏡加強）：柔焦、暗角、像素化、漫畫。
 *
 * 繪製在 studio-effects.js 的 FilterPipeline（不需要 ctx.filter，iPhone 相容模式效果相同）；這裡只負責按鈕。
 * broadcast.js 經 globalThis.StreamTogetherFilters 提供 select(code)、current()、usable()，並在更新畫面時呼叫 sync()；
 * 原本的六個濾鏡按鈕不變。文字一律用 textContent。
 */
import { EXTRA_FILTERS } from "./studio-effects.js";

export class ExtraFilterBar {
  constructor(container, { doc = globalThis.document, filters = EXTRA_FILTERS } = {}) {
    this.container = container;
    this.host = null;
    this.buttons = filters.map((item) => {
      const button = doc.createElement("button");
      button.type = "button";
      button.className = "secondary-button filter-button";
      button.dataset.filter = item.code;
      button.textContent = item.label;
      button.disabled = true;
      button.setAttribute("aria-pressed", "false");
      button.addEventListener("click", () => {
        if (!button.disabled) this.host?.select(item.code);
      });
      return button;
    });
    container.replaceChildren(...this.buttons);
  }

  attach(host) {
    this.host = host;
    this.sync();
  }

  sync() {
    const usable = !!this.host?.usable();
    const current = this.host?.current();
    for (const button of this.buttons) {
      button.disabled = !usable;
      button.setAttribute("aria-pressed", String(button.dataset.filter === current));
    }
  }
}

export function initExtraFilters(doc = globalThis.document) {
  const container = doc?.getElementById?.("filter-bar-extra");
  return container ? new ExtraFilterBar(container, { doc }) : null;
}

const pageFilters = initExtraFilters(globalThis.document);
if (pageFilters) globalThis.StreamTogetherFilters = pageFilters;
