/**
 * 觀看頁版面（WATCH-LAYOUT.md，#110）：聊天室的位置與收合。
 *
 * - 寬度 ≥ 1200px：聊天室固定在右側（docked），高度填滿視窗、內部自己捲動；可以收起，收起後影片變寬。
 * - 劇場模式（≥ 1200px）與播放器全螢幕：聊天室疊在播放器右側（overlay）。
 * - 其他（< 1200px、手機）：上下排列（stacked），不能收起。
 * - docked 與 overlay 各自記住收起或展開（localStorage，讀寫都包在 try/catch）；C 鍵切換（打字時不觸發）。
 *
 * 只切換 #watch-page 的 data-chat／data-chat-collapsed 與兩個按鈕的狀態，版面由 watch-layout.css 決定；
 * 不碰聊天室的連線與內容。
 */
import { isTypingTarget } from "./player-fullscreen.js";

export const WIDE_QUERY = "(min-width: 75rem)";
export const CHAT_KEY = "c";
export const COLLAPSE_KEYS = Object.freeze({
  docked: "streamtogether.watch.chat.docked",
  overlay: "streamtogether.watch.chat.overlay",
});
export const CHAT_LABELS = Object.freeze({
  collapse: Object.freeze({ label: "收起聊天室", title: "收起聊天室，影片變寬（C 鍵）" }),
  expand: Object.freeze({ label: "展開聊天室", title: "展開聊天室（C 鍵）" }),
});

function storageOf(name) {
  try {
    return globalThis[name] ?? null;
  } catch {
    return null;
  }
}

/** 聊天室的位置：全螢幕或寬版的劇場模式疊在播放器上；其他寬版固定在右側；窄版上下排列。 */
export function chatMode({ wide = false, theater = false, fullscreen = false } = {}) {
  if (fullscreen || (theater && wide)) return "overlay";
  return wide ? "docked" : "stacked";
}

function defaultObserve(target, callback) {
  if (typeof globalThis.MutationObserver !== "function" || !target) return;
  new globalThis.MutationObserver(callback).observe(target, { attributes: true, attributeFilter: ["class"] });
}

export class ChatDock {
  constructor({
    doc = globalThis.document, page, chat, player = null, collapseButton = null, expandButton = null,
    storage = storageOf("localStorage"), wideQuery = null, observe = defaultObserve,
  } = {}) {
    Object.assign(this, { doc, page, chat, player, collapseButton, expandButton, storage });
    this.wideQuery = wideQuery ?? globalThis.matchMedia?.(WIDE_QUERY) ?? null;
    this.collapsed = { docked: this.read(COLLAPSE_KEYS.docked), overlay: this.read(COLLAPSE_KEYS.overlay) };
    this.mode = null;
    collapseButton?.addEventListener?.("click", () => this.setCollapsed(true, { focus: true }));
    expandButton?.addEventListener?.("click", () => this.setCollapsed(false, { focus: true }));
    doc?.addEventListener?.("keydown", (event) => this.keydown(event));
    this.wideQuery?.addEventListener?.("change", () => this.update());
    // 劇場模式由 theater.js 在 #watch-page 切換 class。
    observe(page, () => this.update());
    this.update();
  }

  read(key) {
    try {
      return this.storage?.getItem?.(key) === "collapsed";
    } catch {
      return false;
    }
  }

  write(key, collapsed) {
    try {
      this.storage?.setItem?.(key, collapsed ? "collapsed" : "expanded");
    } catch {
      // 無法保存只影響下次載入，這一頁照目前的選擇。
    }
  }

  isFullscreen() {
    return false;
  }

  currentMode() {
    return chatMode({
      wide: !!this.wideQuery?.matches,
      theater: !!this.page?.classList?.contains?.("theater-mode"),
      fullscreen: this.isFullscreen(),
    });
  }

  get isCollapsed() {
    return this.mode !== "stacked" && !!this.collapsed[this.mode];
  }

  update() {
    this.mode = this.currentMode();
    this.render();
    return this.mode;
  }

  /** 收起或展開目前模式的聊天室（上下排列時不能收起）；記住偏好。 */
  setCollapsed(collapsed, { focus = false } = {}) {
    const mode = this.mode ?? this.update();
    if (mode === "stacked") return false;
    const active = this.doc?.activeElement;
    const focusWasInChat = !!active && !!this.chat?.contains?.(active);
    this.collapsed[mode] = collapsed;
    this.write(COLLAPSE_KEYS[mode], collapsed);
    this.render();
    // 焦點不要留在藏起來的聊天室裡：收起後移到「展開」，展開後回到「收起」。
    if (collapsed && (focus || focusWasInChat)) this.expandButton?.focus?.();
    else if (!collapsed && focus) this.collapseButton?.focus?.();
    return true;
  }

  toggle() {
    return this.setCollapsed(!this.isCollapsed);
  }

  keydown(event) {
    if (!event || event.defaultPrevented || event.repeat || event.isComposing) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (String(event.key).toLowerCase() !== CHAT_KEY) return;
    if (isTypingTarget(event.target) || isTypingTarget(this.doc?.activeElement)) return;
    if (this.mode === "stacked") return;
    event.preventDefault?.();
    this.toggle();
  }

  render() {
    const mode = this.mode;
    const collapsed = this.isCollapsed;
    if (this.page?.dataset) {
      this.page.dataset.chat = mode;
      this.page.dataset.chatCollapsed = String(collapsed);
    }
    const expanded = String(!collapsed);
    if (this.collapseButton) {
      this.collapseButton.hidden = mode === "stacked" || collapsed;
      this.collapseButton.setAttribute?.("aria-expanded", expanded);
      this.collapseButton.setAttribute?.("aria-label", CHAT_LABELS.collapse.label);
      this.collapseButton.title = CHAT_LABELS.collapse.title;
    }
    if (this.expandButton) {
      this.expandButton.hidden = mode === "stacked" || !collapsed;
      this.expandButton.setAttribute?.("aria-expanded", expanded);
      this.expandButton.setAttribute?.("aria-label", CHAT_LABELS.expand.label);
      this.expandButton.title = CHAT_LABELS.expand.title;
    }
  }
}

export const GIFT_TOAST_MS = 3000;
// 選單和輸入框之間留的距離（px）。
export const GIFT_POPOVER_GAP = 8;

/**
 * 送禮彈出選單：原本的送禮區（#gift-panel：禮物、餘額與每日領、留言、提示）整段放在聊天室裡，這裡只負責開關與位置。
 * 禮物按鈕由 watch.js 產生、送出、在餘額不足或還不能送時停用；這裡不重建、不改 disabled，也不另外送事件。
 * - 聊天輸入框旁的 🎁 與資訊列的「送禮」都打開它；在輸入框上方原地彈出（聊天室收起時先展開）。
 * - 點外面、按 Esc、按「關閉」關閉；Esc 標成已處理，劇場模式不會跟著關掉。
 * - watch.js 送禮成功後呼叫 sent(code)：關閉選單並顯示「已送出某某」。
 */
export class GiftPopover {
  constructor({
    doc = globalThis.document, popover, openers = [], closeButton = null, toast = null, chat = null, dock = null,
    setTimeout: startTimer = (callback, ms) => globalThis.setTimeout(callback, ms),
    clearTimeout: stopTimer = (id) => globalThis.clearTimeout(id),
  } = {}) {
    Object.assign(this, { doc, popover, openers: openers.filter(Boolean), closeButton, toast, chat, dock, startTimer, stopTimer });
    this.opener = null;
    this.toastTimer = null;
    for (const opener of this.openers) opener.addEventListener?.("click", () => this.toggle(opener));
    closeButton?.addEventListener?.("click", () => this.close());
    // capture：比劇場模式（Esc 離開）與聊天室的其他按鍵處理先執行。
    doc?.addEventListener?.("keydown", (event) => this.keydown(event), true);
    doc?.addEventListener?.("pointerdown", (event) => this.pointerdown(event), true);
    this.render();
  }

  get isOpen() {
    return !!this.popover && !this.popover.hidden;
  }

  toggle(opener) {
    if (this.isOpen) this.close();
    else this.open(opener);
  }

  open(opener = null) {
    if (!this.popover) return;
    if (this.dock?.isCollapsed) this.dock.setCollapsed(false);
    this.opener = opener;
    this.popover.hidden = false;
    this.place();
    this.render();
    // 從聊天室外面（資訊列）打開：窄版時聊天室可能在畫面外，捲過去。
    if (opener && this.chat && !this.chat.contains?.(opener)) this.popover.scrollIntoView?.({ block: "nearest" });
    const first = [...(this.popover.querySelectorAll?.(".gift-button") ?? [])].find((button) => !button.disabled);
    (first ?? this.doc?.getElementById?.("gift-message") ?? this.closeButton)?.focus?.({ preventScroll: true });
  }

  close({ restoreFocus = true } = {}) {
    if (!this.isOpen) return;
    const active = this.doc?.activeElement;
    const focusInside = !!active && !!this.popover.contains?.(active);
    this.popover.hidden = true;
    this.render();
    if (restoreFocus && focusInside) (this.opener ?? this.openers[0])?.focus?.({ preventScroll: true });
    this.opener = null;
  }

  /** 選單的位置：聊天室底部往上，剛好在輸入框（訪客是登入提示）上方。 */
  place() {
    if (!this.chat?.getBoundingClientRect || !this.popover?.style) return;
    const anchor = this.chat.querySelector?.("#chat-form, .chat-guest-prompt");
    if (!anchor?.getBoundingClientRect) return;
    const bottom = this.chat.getBoundingClientRect().bottom - anchor.getBoundingClientRect().top + GIFT_POPOVER_GAP;
    this.popover.style.setProperty("--gift-popover-bottom", `${Math.max(0, Math.round(bottom))}px`);
    this.toast?.style?.setProperty?.("--gift-popover-bottom", `${Math.max(0, Math.round(bottom))}px`);
  }

  keydown(event) {
    if (!this.isOpen || event?.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault?.();
    event.stopPropagation?.();
    this.close();
  }

  pointerdown(event) {
    if (!this.isOpen) return;
    const target = event?.target;
    if (this.popover.contains?.(target)) return;
    if (this.openers.some((opener) => opener.contains?.(target))) return;
    this.close({ restoreFocus: false });
  }

  /** watch.js 送禮成功：關閉選單，顯示「已送出某某」幾秒（文字一律 textContent）。 */
  sent(code) {
    const button = [...(this.popover?.querySelectorAll?.(".gift-button") ?? [])].find((item) => item.dataset?.gift === code);
    const label = button?.querySelector?.(".gift-button-label")?.textContent ?? "";
    const name = label.split("・")[0].trim() || "禮物";
    this.close();
    this.showToast(`已送出${name}！`);
  }

  showToast(text) {
    if (!this.toast) return;
    this.place();
    this.toast.textContent = text;
    this.toast.hidden = false;
    if (this.toastTimer !== null) this.stopTimer(this.toastTimer);
    this.toastTimer = this.startTimer(() => {
      this.toastTimer = null;
      this.toast.hidden = true;
    }, GIFT_TOAST_MS);
  }

  render() {
    const open = String(this.isOpen);
    for (const opener of this.openers) opener.setAttribute?.("aria-expanded", open);
  }
}

/** 頁面掛勾：需要 #watch-page 與 #watch-chat；回傳 { dock, gifts }，沒有時回傳 null。 */
export function initWatchLayout(doc = globalThis.document, options = {}) {
  const page = doc?.getElementById?.("watch-page");
  const chat = doc?.getElementById?.("watch-chat");
  if (!page || !chat) return null;
  const dock = new ChatDock({
    doc, page, chat, player: doc.getElementById("watch-player"),
    collapseButton: doc.getElementById("chat-collapse"), expandButton: doc.getElementById("chat-expand"), ...options,
  });
  const popover = doc.getElementById("gift-panel");
  const gifts = popover ? new GiftPopover({
    doc, popover, chat, dock, toast: doc.getElementById("gift-toast"), closeButton: doc.getElementById("gift-close"),
    openers: [doc.getElementById("gift-toggle"), doc.getElementById("gift-open")],
  }) : null;
  const layout = { dock, gifts };
  globalThis.StreamTogetherWatchLayout = Object.freeze({
    dock, gifts, toggleChat: () => dock.toggle(),
    // watch.js 送禮成功後呼叫（#110）：關閉送禮選單並顯示成功提示。
    giftSent: (code) => gifts?.sent(code),
  });
  return layout;
}

// 瀏覽器載入時自動開始；node:test 匯入時不會（沒有 document）。
if (globalThis.document?.getElementById) {
  if (globalThis.document.readyState === "loading") {
    globalThis.document.addEventListener("DOMContentLoaded", () => initWatchLayout(globalThis.document), { once: true });
  } else {
    initWatchLayout(globalThis.document);
  }
}
