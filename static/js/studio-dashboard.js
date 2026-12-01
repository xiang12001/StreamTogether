/** 主播後台三欄儀表板（STUDIO-DASHBOARD.md，#112）：只處理顯示，不碰直播、連線與 Socket.IO。
 *
 * - 寬窄版：1280px 以上（WIDE_QUERY，和 studio-dashboard.css 相同）是三欄儀表板，以下沿用原本的排法。
 *   版面本身由 CSS 的 media query 決定；這裡在 .studio-page 標上 data-layout，並在切換時讓聊天室留在最新的訊息。
 * - 唯一的主按鈕：「開始直播」「停止直播」同時只顯示一個（CSS）。焦點在其中一個、它被換掉時，焦點移到另一個。
 * - 麥克風與鏡頭的圖示按鈕：滑鼠提示（title）跟著按鈕文字（broadcast.js 設定）更新。
 * - 新分區的狀態小標：麥克風與鏡頭（靜音、鏡頭關）、AR 禮物與禮物特效、直播資訊（分類）、直播延遲。
 *   原本分區的小標由 studio-layout.js 顯示。
 * 不 import 其他檔案；所有文字以 textContent 寫入。
 */
export const WIDE_QUERY = "(min-width: 80rem)";
// 離最下面這麼近就算「在看最新的訊息」（和 chat.js 自動捲到最下面的判斷相近）。
export const NEAR_BOTTOM_PX = 48;

const pressed = (node) => node?.getAttribute?.("aria-pressed") === "true";
const usable = (node) => !!node && !node.disabled && !node.hidden;
const text = (node) => (node?.textContent || "").trim();

// ===== 寬窄版 =====

export function layoutFor(wide) {
  return wide ? "dashboard" : "stacked";
}

export class DashboardLayout {
  constructor(page, { matchMedia = globalThis.matchMedia?.bind(globalThis), onChange = () => {} } = {}) {
    this.page = page;
    this.onChange = onChange;
    this.query = typeof matchMedia === "function" ? matchMedia(WIDE_QUERY) : null;
    this.mode = null;
    this.query?.addEventListener?.("change", () => this.update());
    this.update();
  }

  update() {
    const mode = layoutFor(!!this.query?.matches);
    if (mode === this.mode) return;
    const previous = this.mode;
    this.mode = mode;
    if (this.page?.dataset) this.page.dataset.layout = mode;
    if (previous) this.onChange(mode, previous);
  }
}

// ===== 聊天室留在最新的訊息 =====

/** 版面切換、視窗縮放讓聊天室的高度改變時：原本在看最新的訊息就維持在最下面；往上捲在看舊訊息時不動。 */
export class StickToBottom {
  constructor(scroller, { ResizeObserver = globalThis.ResizeObserver } = {}) {
    this.scroller = scroller;
    this.atBottom = true;
    scroller?.addEventListener?.("scroll", () => this.remember(), { passive: true });
    if (scroller && typeof ResizeObserver === "function") new ResizeObserver(() => this.restore()).observe(scroller);
  }

  remember() {
    const node = this.scroller;
    if (!node) return;
    this.atBottom = node.scrollHeight - node.scrollTop - node.clientHeight < NEAR_BOTTOM_PX;
  }

  restore() {
    if (this.scroller && this.atBottom) this.scroller.scrollTop = this.scroller.scrollHeight;
  }
}

// ===== 唯一的主按鈕 =====

/** 「開始直播」與「停止直播」由 CSS 只顯示可以按的那一個：焦點在被換掉的按鈕上時，移到另一個（鍵盤使用者不會掉到頁面開頭）。 */
export class PrimaryButton {
  constructor({ start, stop, group, doc = globalThis.document, Observer = globalThis.MutationObserver } = {}) {
    this.start = start;
    this.stop = stop;
    this.doc = doc;
    // 焦點最近是不是在這兩個按鈕上（被隱藏的按鈕失去焦點時不會有 relatedTarget）。
    this.holding = false;
    group?.addEventListener?.("focusin", () => { this.holding = true; });
    group?.addEventListener?.("focusout", (event) => { if (event?.relatedTarget) this.holding = false; });
    if (typeof Observer === "function") {
      this.observer = new Observer(() => this.update());
      for (const button of [start, stop]) if (button) this.observer.observe(button, { attributes: true, attributeFilter: ["disabled"] });
    }
  }

  /** 目前顯示的主按鈕：停止直播可以按時是它，否則是開始直播（和 CSS 相同）。 */
  visible() {
    return this.stop && !this.stop.disabled ? this.stop : this.start;
  }

  update() {
    if (!this.holding) return;
    const target = this.visible();
    const active = this.doc?.activeElement;
    if (!target || active === target) return;
    // 焦點還在另一個按鈕上（已隱藏）或已經掉到 body：移到顯示中的主按鈕。
    if (!active || active === this.doc.body || active === this.start || active === this.stop) target.focus?.({ preventScroll: true });
  }
}

// ===== 圖示按鈕的提示 =====

/** 圖示按鈕只顯示圖示：滑鼠提示跟著按鈕文字（broadcast.js 設定的「麥克風靜音」「取消靜音」等）。 */
export function syncTitles(buttons) {
  for (const button of buttons) {
    const value = text(button);
    if (value && button.title !== value) button.title = value;
  }
}

// ===== 新分區的狀態小標 =====

/** 從頁面讀出新分區小標需要的狀態；找不到的元素一律當作沒有在用。 */
export function readDashboard(doc) {
  const byId = (id) => doc?.getElementById?.(id) ?? null;
  const mic = byId("toggle-mic");
  const camera = byId("toggle-camera");
  const category = byId("stream-category");
  const option = category?.selectedOptions?.[0] ?? category?.options?.[category?.selectedIndex] ?? null;
  const latency = byId("latency-mode")?.querySelector?.("input:checked");
  const latencyLabel = latency?.closest?.("label")?.querySelector?.("strong") ?? latency?.parentNode?.querySelector?.("strong");
  return {
    // 開播後按鈕才會啟用；沒開播時不顯示靜音或關鏡頭。
    muted: usable(mic) && pressed(mic),
    cameraOff: usable(camera) && pressed(camera),
    ar: pressed(byId("ar-toggle")),
    giftFxOff: !!byId("gift-fx-toggle") && !pressed(byId("gift-fx-toggle")),
    category: text(option),
    latency: text(latencyLabel),
  };
}

/** 每個小標的 { text, tone }：tone 是 "off"（紅色）、"on"（紫色）或 ""（一般）；text 空字串代表不顯示。 */
export function dashboardChips(view = {}) {
  const av = [view.muted ? "靜音" : "", view.cameraOff ? "鏡頭關" : ""].filter(Boolean).join("・");
  const effects = [view.ar ? "AR 開" : "", view.giftFxOff ? "特效關" : ""].filter(Boolean).join("・");
  return {
    av: { text: av, tone: av ? "off" : "" },
    effects: { text: effects, tone: view.ar ? "on" : "" },
    info: { text: typeof view.category === "string" ? view.category : "", tone: "" },
    latency: { text: typeof view.latency === "string" ? view.latency : "", tone: "" },
  };
}

export class DashboardChips {
  constructor(doc, { root = doc?.querySelector?.(".studio-tools"), Observer = globalThis.MutationObserver } = {}) {
    this.doc = doc;
    this.chips = new Map();
    for (const name of ["av", "effects", "info", "latency"]) {
      const chip = doc?.querySelector?.(`[data-chip="${name}"]`);
      if (chip) this.chips.set(name, chip);
    }
    // 只顯示圖示的按鈕：麥克風與鏡頭，以及 1280px 以上的「分享」。
    this.iconButtons = [...(doc?.querySelectorAll?.(".av-button, #share-open") ?? [])];
    this.update();
    // 選單與單選鈕改變不會改到屬性，另外聽 change。
    root?.addEventListener?.("change", () => this.update());
    if (root && typeof Observer === "function") {
      this.observer = new Observer(() => this.update());
      this.observer.observe(root, {
        subtree: true, childList: true, characterData: true, attributes: true,
        attributeFilter: ["aria-pressed", "hidden", "disabled"],
      });
    }
  }

  update() {
    const chips = dashboardChips(readDashboard(this.doc));
    for (const [name, chip] of this.chips) {
      const { text: value, tone } = chips[name];
      if (chip.textContent !== value) chip.textContent = value;
      if (chip.hidden !== !value) chip.hidden = !value;
      chip.classList?.toggle("is-off", tone === "off");
      chip.classList?.toggle("is-on", tone === "on");
    }
    syncTitles(this.iconButtons);
  }
}

// ===== 掛上頁面 =====

export function initStudioDashboard(doc = globalThis.document, options = {}) {
  const page = doc?.querySelector?.(".studio-page");
  if (!page) return null;
  const conversation = doc.querySelector("#host-chat .conversation");
  const stick = new StickToBottom(conversation, options);
  const layout = new DashboardLayout(page, { ...options, onChange: () => stick.restore() });
  const primary = new PrimaryButton({
    start: doc.getElementById("start-broadcast"), stop: doc.getElementById("stop-broadcast"),
    group: doc.querySelector(".studio-golive"), doc, Observer: options.Observer ?? globalThis.MutationObserver,
  });
  const chips = new DashboardChips(doc, { Observer: options.Observer ?? globalThis.MutationObserver });
  return { layout, stick, primary, chips };
}

// 瀏覽器載入時掛上；測試在 Node import 時沒有 document，不做任何事。
const dashboard = initStudioDashboard(globalThis.document);
if (dashboard) globalThis.StreamTogetherStudioDashboard = dashboard;
