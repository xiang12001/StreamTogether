/** 主播後台三欄儀表板（STUDIO-DASHBOARD.md，#112）：只處理顯示，不碰直播、連線與 Socket.IO。
 *
 * - 寬窄版：1280px 以上（WIDE_QUERY，和 studio-dashboard.css 相同）是三欄儀表板，以下沿用原本的排法。
 *   版面本身由 CSS 的 media query 決定；這裡在 .studio-page 標上 data-layout，並在切換時讓聊天室留在最新的訊息。
 * - 唯一的主按鈕：「開始直播」「停止直播」同時只顯示一個（CSS）。焦點在其中一個、它被換掉時，焦點移到另一個。
 * - 麥克風與鏡頭的圖示按鈕：滑鼠提示（title）跟著按鈕文字（broadcast.js 設定）更新。
 * - 新分區的狀態小標：麥克風與鏡頭（靜音、鏡頭關）、AR 禮物與禮物特效、直播資訊（分類）、直播延遲。
 *   原本分區的小標由 studio-layout.js 顯示。
 * - 右欄活動紀錄（ActivityLog）：送禮、上台申請、點歌、連麥進出，最新在上、每筆有時間。
 *   - 資料沿用 notify.js 收到的同一批事件（subscribe）；送禮不跳通知，沿用 broadcast.js 既有的 gift:show
 *     （經 globalThis.StreamTogetherActivity.gift）。不另接 socket。
 *   - 上台申請與點歌的按鈕和通知卡片相同，按下時呼叫來源（cohost-host.js、songs.js）原本的功能。
 *   - 來源處理掉（remove）就移除；只存在這一頁，重新整理後只剩來源重新送來的、本場仍有效的上台申請與點歌。
 *   - 新的一場開始時清掉上一場的送禮與連麥進出。
 * 只 import gifts.js 的金額格式；所有文字以 textContent 寫入。
 */
import { formatTWD } from "./gifts.js";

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

// ===== 活動紀錄 =====

// 最多保留幾筆；超過時先丟最舊的送禮與連麥進出（仍有效的上台申請與點歌不丟）。
export const ACTIVITY_LIMIT = 50;
// 通知 key 的前綴 → 活動種類；其他通知（例如觀看頁的點歌退款）不記。
const ACTIVITY_TYPES = Object.freeze({
  "cohost-request": "request", song: "song", gift: "gift",
  "cohost-live": "cohost", "cohost-left": "cohost", "cohost-declined": "cohost",
});
export const ACTIVITY_LABELS = Object.freeze({ request: "上台申請", song: "點歌", gift: "送禮", cohost: "連麥" });
// 只是紀錄、沒有要處理的種類：新的一場開始時清掉，數量超過上限時先丟。
const HISTORY_TYPES = new Set(["gift", "cohost"]);

export function activityType(key) {
  return typeof key === "string" ? ACTIVITY_TYPES[key.split(":", 1)[0]] ?? null : null;
}

/** 24 小時制的「時:分」，依這台裝置的時區。 */
export function formatClock(time) {
  const date = new Date(time);
  const pad = (value) => String(value).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** gift:show 的資料 → 一筆送禮紀錄；形狀不對時回傳 null。沒有編號時用 fallbackId。 */
export function giftActivity(data, fallbackId = () => "local") {
  const gift = data?.gift;
  if (typeof data?.sender !== "string" || !data.sender || typeof gift?.name !== "string" || !gift.name) return null;
  const id = Number.isInteger(data.id) || (typeof data.id === "string" && data.id) ? data.id : `local-${fallbackId()}`;
  const emoji = typeof gift.emoji === "string" ? gift.emoji : "";
  const price = Number.isInteger(gift.price) && gift.price > 0 ? formatTWD(gift.price) : "";
  const message = typeof data.message === "string" ? data.message.trim() : "";
  return {
    key: `gift:${id}`, type: "gift", title: `${data.sender} 送了 ${emoji}${gift.name}`,
    body: [price, message ? `「${message}」` : ""].filter(Boolean).join("・"), actions: [],
  };
}

export class ActivityLog {
  constructor({ list, empty }, { doc = globalThis.document, now = () => Date.now(), limit = ACTIVITY_LIMIT, clock = formatClock } = {}) {
    this.list = list;
    this.empty = empty;
    this.doc = doc;
    this.now = now;
    this.limit = limit;
    this.clock = clock;
    // key → 紀錄；Map 依加入順序（舊 → 新），畫面上最新的在最上面。
    this.entries = new Map();
    this.giftSeq = 0;
    // 處理掉的項目上有焦點時，焦點移到清單本身（不掉到頁面開頭）。
    if (list && !list.hasAttribute?.("tabindex")) list.setAttribute?.("tabindex", "-1");
    this.renderEmpty();
  }

  /** notify.js 的訂閱：show（新增或更新）、remove（來源已處理或期限已過）。 */
  receive(change) {
    if (change?.type === "remove") return this.remove(change.key);
    // change.type 是通知的動作（show／remove），活動的種類由 key 決定。
    if (change?.type === "show") return this.upsert({ key: change.key, title: change.title, body: change.body, actions: change.actions });
    return false;
  }

  /** broadcast.js 的 gift:show（只有送給自己這一場的禮物）。 */
  gift(data) {
    const entry = giftActivity(data, () => {
      this.giftSeq += 1;
      return this.giftSeq;
    });
    return entry ? this.upsert(entry) : false;
  }

  upsert({ key, title, body = "", actions = [], type = activityType(key) } = {}) {
    if (!type || typeof key !== "string" || typeof title !== "string" || !title) return false;
    let entry = this.entries.get(key);
    const added = !entry;
    if (added) {
      entry = { key, type, time: this.now(), node: null, parts: null };
      this.entries.set(key, entry);
    }
    entry.title = title;
    entry.body = typeof body === "string" ? body : "";
    entry.actions = Array.isArray(actions) ? actions.filter((action) => typeof action?.label === "string") : [];
    this.renderEntry(entry);
    if (!added) return "updated";
    // 新的放在最上面；其他項目不動，鍵盤焦點不會跳走。
    this.list?.prepend?.(entry.node);
    this.trim();
    this.renderEmpty();
    return "added";
  }

  remove(key) {
    const entry = this.entries.get(key);
    if (!entry) return false;
    const active = this.doc?.activeElement;
    const hadFocus = !!active && !!entry.node?.contains?.(active);
    this.entries.delete(key);
    entry.node?.remove?.();
    this.renderEmpty();
    if (hadFocus) this.list?.focus?.({ preventScroll: true });
    return true;
  }

  /** 新的一場開始：清掉上一場的送禮與連麥進出；上台申請與點歌由來源自己移除。 */
  clearHistory() {
    for (const entry of [...this.entries.values()]) if (HISTORY_TYPES.has(entry.type)) this.remove(entry.key);
  }

  trim() {
    while (this.entries.size > this.limit) {
      const oldest = [...this.entries.values()].find((entry) => HISTORY_TYPES.has(entry.type));
      if (!oldest) return;
      this.remove(oldest.key);
    }
  }

  /** 畫面上的順序（最新在上）：測試與除錯用。 */
  keys() {
    return [...this.entries.keys()].reverse();
  }

  renderEmpty() {
    if (this.empty) this.empty.hidden = this.entries.size > 0;
  }

  renderEntry(entry) {
    if (!entry.node) this.buildEntry(entry);
    const { title, body } = entry.parts;
    if (title.textContent !== entry.title) title.textContent = entry.title;
    if (body.textContent !== entry.body) body.textContent = entry.body;
    body.hidden = !entry.body;
    this.renderActions(entry);
  }

  buildEntry(entry) {
    const doc = this.doc;
    const node = doc.createElement("li");
    node.className = `activity-item activity-${entry.type}`;
    node.dataset.key = entry.key;
    const meta = doc.createElement("div");
    meta.className = "activity-meta";
    const type = doc.createElement("span");
    type.className = "activity-type";
    type.textContent = ACTIVITY_LABELS[entry.type];
    const time = doc.createElement("time");
    time.dateTime = new Date(entry.time).toISOString();
    time.textContent = this.clock(entry.time);
    meta.append(type, time);
    const title = doc.createElement("p");
    title.className = "activity-title";
    const body = doc.createElement("p");
    body.className = "activity-body";
    const actions = doc.createElement("div");
    actions.className = "activity-actions";
    actions.setAttribute("role", "group");
    node.append(meta, title, body, actions);
    entry.node = node;
    entry.parts = { title, body, actions, buttons: [], labels: "" };
  }

  // 按鈕的文字與數量沒變時只更新 disabled，不重建：狀態更新時鍵盤焦點不會跳走（和 notify.js 相同）。
  // 一律是次要外觀：主按鈕只有「開始／停止直播」。
  renderActions(entry) {
    const parts = entry.parts;
    const labels = JSON.stringify(entry.actions.map((action) => action.label));
    if (labels !== parts.labels) {
      parts.labels = labels;
      parts.buttons = entry.actions.map((action, index) => {
        const button = this.doc.createElement("button");
        button.type = "button";
        button.className = "secondary-button";
        button.textContent = action.label;
        button.addEventListener("click", () => {
          const current = entry.actions[index];
          if (button.disabled || !current) return;
          try {
            current.onClick?.();
          } catch {
            // 原本功能的錯誤由原本的區塊顯示。
          }
        });
        return button;
      });
      parts.actions.replaceChildren(...parts.buttons);
    }
    entry.actions.forEach((action, index) => {
      const button = parts.buttons[index];
      if (button) button.disabled = !!action.disabled;
    });
    parts.actions.setAttribute("aria-label", `處理：${entry.title}`);
    parts.actions.hidden = entry.actions.length === 0;
  }
}

/** 新的一場開始：「停止直播」從停用變成可以按（開播流程開始）。只看 disabled 屬性，不碰直播流程。 */
export function watchStreamStart(stop, onStart, Observer = globalThis.MutationObserver) {
  if (!stop || typeof Observer !== "function") return null;
  let live = !stop.disabled;
  const observer = new Observer(() => {
    const next = !stop.disabled;
    if (next && !live) onStart();
    live = next;
  });
  observer.observe(stop, { attributes: true, attributeFilter: ["disabled"] });
  return observer;
}

// ===== 掛上頁面 =====

export function initStudioDashboard(doc = globalThis.document, options = {}) {
  const page = doc?.querySelector?.(".studio-page");
  if (!page) return null;
  const Observer = options.Observer ?? globalThis.MutationObserver;
  const conversation = doc.querySelector("#host-chat .conversation");
  const stick = new StickToBottom(conversation, options);
  const layout = new DashboardLayout(page, { ...options, onChange: () => stick.restore() });
  const stop = doc.getElementById("stop-broadcast");
  const primary = new PrimaryButton({
    start: doc.getElementById("start-broadcast"), stop, group: doc.querySelector(".studio-golive"), doc, Observer,
  });
  const chips = new DashboardChips(doc, { Observer });
  const activity = new ActivityLog({ list: doc.getElementById("activity-list"), empty: doc.getElementById("activity-empty") }, { doc });
  // 同一批通知事件（notify.js 在這個檔案之前載入）；沒有通知中心時活動紀錄只收送禮。
  const notifier = options.notifier === undefined ? globalThis.StreamTogetherNotify : options.notifier;
  notifier?.subscribe?.((change) => activity.receive(change));
  watchStreamStart(stop, () => activity.clearHistory(), Observer);
  return { layout, stick, primary, chips, activity };
}

// 瀏覽器載入時掛上；測試在 Node import 時沒有 document，不做任何事。
const dashboard = initStudioDashboard(globalThis.document);
if (dashboard) {
  globalThis.StreamTogetherStudioDashboard = dashboard;
  globalThis.StreamTogetherActivity = { gift: (data) => dashboard.activity.gift(data) };
}
