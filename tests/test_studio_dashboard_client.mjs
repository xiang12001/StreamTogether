// 主播後台三欄儀表板（STUDIO-DASHBOARD.md，#112）：寬窄版、聊天室留在最新的訊息、主按鈕的焦點、圖示按鈕與新分區的小標。
import assert from "node:assert/strict";
import test from "node:test";

import {
  DashboardChips, DashboardLayout, NEAR_BOTTOM_PX, PrimaryButton, StickToBottom, WIDE_QUERY,
  dashboardChips, layoutFor, readDashboard, syncTitles,
} from "../static/js/studio-dashboard.js";
import { StatusChips } from "../static/js/studio-layout.js";

// ===== 假的 DOM：只有這個檔案用到的部分 =====

class FakeElement {
  constructor({ id = "", text = "", doc = null } = {}) {
    this.id = id;
    this.textContent = text;
    this.doc = doc;
    this.dataset = {};
    this.hidden = false;
    this.disabled = false;
    this.title = "";
    this.attributes = new Map();
    this.listeners = new Map();
    const classes = new Set();
    this.classList = {
      toggle: (name, force) => { if (force ?? !classes.has(name)) classes.add(name); else classes.delete(name); },
      contains: (name) => classes.has(name),
    };
  }

  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  addEventListener(type, listener) { this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]); }
  dispatch(type, event = {}) { for (const listener of this.listeners.get(type) ?? []) listener({ type, ...event }); }
  focus() { if (this.doc) this.doc.activeElement = this; }
}

/** 收集 observe() 的目標；trigger() 模擬 DOM 改變。 */
function makeObserverClass() {
  const instances = [];
  class Observer {
    constructor(callback) { this.callback = callback; this.targets = []; instances.push(this); }
    observe(target, options) { this.targets.push([target, options]); }
  }
  return { Observer, trigger: () => { for (const item of instances) item.callback([]); }, instances };
}

function makeMatchMedia(initial) {
  const listeners = [];
  const query = {
    matches: initial, media: null,
    addEventListener: (type, listener) => { if (type === "change") listeners.push(listener); },
  };
  const matchMedia = (media) => { query.media = media; return query; };
  return { matchMedia, query, change(matches) { query.matches = matches; for (const listener of listeners) listener({ matches }); } };
}

// ===== 寬窄版 =====

test("寬窄版：1280px（80rem）以上是三欄儀表板，以下沿用原本的排法；條件和 CSS 相同", () => {
  assert.equal(WIDE_QUERY, "(min-width: 80rem)");
  assert.equal(layoutFor(true), "dashboard");
  assert.equal(layoutFor(false), "stacked");
});

test("寬窄版：載入時標上 data-layout，視窗跨過 1280px 時切換並通知；沒有 matchMedia 時是原本的排法", () => {
  const page = new FakeElement();
  const media = makeMatchMedia(true);
  const changes = [];
  const layout = new DashboardLayout(page, { matchMedia: media.matchMedia, onChange: (mode, previous) => changes.push([mode, previous]) });
  assert.equal(media.query.media, WIDE_QUERY);
  assert.equal(page.dataset.layout, "dashboard");
  assert.deepEqual(changes, [], "載入時不算切換");
  media.change(false);
  assert.equal(page.dataset.layout, "stacked");
  media.change(false);
  media.change(true);
  assert.deepEqual(changes, [["stacked", "dashboard"], ["dashboard", "stacked"]], "同一種版面不重複通知");
  assert.equal(layout.mode, "dashboard");

  const plain = new FakeElement();
  new DashboardLayout(plain, { matchMedia: undefined });
  assert.equal(plain.dataset.layout, "stacked");
});

// ===== 聊天室留在最新的訊息 =====

function makeScroller({ scrollHeight = 1000, clientHeight = 300, scrollTop = 700 } = {}) {
  const node = new FakeElement();
  Object.assign(node, { scrollHeight, clientHeight, scrollTop });
  return node;
}

test("聊天室：在看最新的訊息時，高度改變（切換版面、縮放視窗）後仍在最下面；往上捲在看舊訊息時不動", () => {
  let resized = null;
  class FakeResizeObserver {
    constructor(callback) { resized = callback; }
    observe() {}
  }
  const chat = makeScroller();
  const stick = new StickToBottom(chat, { ResizeObserver: FakeResizeObserver });
  assert.equal(stick.atBottom, true, "還沒捲動過：chat.js 預設跟著新訊息捲到最下面");
  // 版面變寬、聊天室變矮：內容超出更多，仍捲到最下面。
  chat.clientHeight = 200;
  resized();
  assert.equal(chat.scrollTop, chat.scrollHeight);
  // 往上捲看舊訊息。
  chat.scrollTop = 100;
  chat.dispatch("scroll");
  assert.equal(stick.atBottom, false);
  chat.clientHeight = 500;
  resized();
  assert.equal(chat.scrollTop, 100, "看舊訊息時不跳走");
  // 捲回接近最下面（差距小於 NEAR_BOTTOM_PX）也算在看最新的訊息。
  chat.scrollTop = chat.scrollHeight - chat.clientHeight - (NEAR_BOTTOM_PX - 1);
  chat.dispatch("scroll");
  assert.equal(stick.atBottom, true);
  // 沒有 ResizeObserver、沒有聊天室時不出錯。
  assert.doesNotThrow(() => new StickToBottom(null, { ResizeObserver: undefined }).restore());
});

test("聊天室：切換寬窄版時也會檢查（ResizeObserver 之外，版面切換時直接呼叫）", () => {
  const chat = makeScroller();
  const stick = new StickToBottom(chat, { ResizeObserver: undefined });
  const media = makeMatchMedia(true);
  new DashboardLayout(new FakeElement(), { matchMedia: media.matchMedia, onChange: () => stick.restore() });
  chat.scrollHeight = 1600;
  media.change(false);
  assert.equal(chat.scrollTop, 1600);
});

// ===== 唯一的主按鈕 =====

function makePrimary({ holding = true } = {}) {
  const doc = { activeElement: null, body: { id: "body" } };
  const start = new FakeElement({ id: "start-broadcast", doc });
  const stop = new FakeElement({ id: "stop-broadcast", doc });
  stop.disabled = true;
  const group = new FakeElement({ doc });
  const { Observer, trigger, instances } = makeObserverClass();
  const primary = new PrimaryButton({ start, stop, group, doc, Observer });
  if (holding) {
    start.focus();
    group.dispatch("focusin");
  }
  return { doc, start, stop, group, primary, trigger, instances };
}

test("主按鈕：同時只顯示可以按的那一個（停止直播可以按時是它，否則是開始直播）；只看 disabled 屬性", () => {
  const { start, stop, primary, instances } = makePrimary({ holding: false });
  assert.equal(primary.visible(), start);
  stop.disabled = false;
  assert.equal(primary.visible(), stop);
  assert.deepEqual(instances[0].targets.map(([target, options]) => [target.id, options.attributeFilter]),
    [["start-broadcast", ["disabled"]], ["stop-broadcast", ["disabled"]]]);
});

test("主按鈕：按「開始直播」後它被換成「停止直播」，焦點跟著移過去；停播後再移回來", () => {
  const { doc, start, stop, trigger } = makePrimary();
  // 開播流程：broadcast.js 停用開始、啟用停止；被隱藏的按鈕失去焦點，焦點掉到 body。
  start.disabled = true;
  stop.disabled = false;
  doc.activeElement = doc.body;
  trigger();
  assert.equal(doc.activeElement, stop);
  // 停播：焦點還在已隱藏的「停止直播」上。
  stop.disabled = true;
  start.disabled = false;
  trigger();
  assert.equal(doc.activeElement, start);
});

test("主按鈕：焦點不在主按鈕上（沒按過、或已經移到別的地方）時不搶焦點", () => {
  const idle = makePrimary({ holding: false });
  idle.doc.activeElement = idle.doc.body;
  idle.stop.disabled = false;
  idle.trigger();
  assert.equal(idle.doc.activeElement, idle.doc.body, "沒碰過主按鈕");

  const moved = makePrimary();
  const other = new FakeElement({ id: "stream-title", doc: moved.doc });
  other.focus();
  moved.group.dispatch("focusout", { relatedTarget: other });
  moved.stop.disabled = false;
  moved.trigger();
  assert.equal(moved.doc.activeElement, other, "使用者已經移到別的欄位");
});

// ===== 圖示按鈕與小標 =====

function makeStudio() {
  const doc = { elements: new Map(), chips: new Map(), iconButtons: [] };
  const add = (id, text = "") => {
    const node = new FakeElement({ id, text, doc });
    doc.elements.set(id, node);
    return node;
  };
  const mic = add("toggle-mic", "麥克風靜音");
  const camera = add("toggle-camera", "關閉攝影機");
  mic.disabled = camera.disabled = true;
  mic.setAttribute("aria-pressed", "false");
  camera.setAttribute("aria-pressed", "false");
  const ar = add("ar-toggle", "AR 禮物：關");
  ar.setAttribute("aria-pressed", "false");
  const giftFx = add("gift-fx-toggle", "禮物特效：開");
  giftFx.setAttribute("aria-pressed", "true");
  const category = add("stream-category");
  category.selectedOptions = [{ textContent: "聊天" }];
  const strong = { textContent: "低延遲" };
  const latency = add("latency-mode");
  latency.querySelector = (selector) => (selector === "input:checked"
    ? { closest: (name) => (name === "label" ? { querySelector: () => strong } : null) } : null);
  for (const name of ["av", "effects", "info", "latency", "music"]) {
    const chip = new FakeElement({ doc });
    chip.hidden = true;
    chip.dataset.chip = name;
    doc.chips.set(name, chip);
  }
  doc.iconButtons = [mic, camera];
  doc.getElementById = (id) => doc.elements.get(id) ?? null;
  doc.querySelector = (selector) => {
    const match = /^\[data-chip="(\w+)"\]$/.exec(selector);
    return match ? doc.chips.get(match[1]) ?? null : null;
  };
  doc.querySelectorAll = (selector) => {
    if (selector === "[data-chip]") return [...doc.chips.values()];
    if (selector.startsWith(".av-button")) return doc.iconButtons;
    return [];
  };
  return { doc, mic, camera, ar, giftFx, category, strong };
}

test("圖示按鈕：沒開播（按鈕停用）時不顯示靜音或關鏡頭；開播後依 aria-pressed 顯示，兩個都關時一起列出", () => {
  const { doc, mic, camera } = makeStudio();
  mic.setAttribute("aria-pressed", "true");
  assert.equal(readDashboard(doc).muted, false, "停用中");
  mic.disabled = camera.disabled = false;
  assert.deepEqual(dashboardChips(readDashboard(doc)).av, { text: "靜音", tone: "off" });
  camera.setAttribute("aria-pressed", "true");
  assert.deepEqual(dashboardChips(readDashboard(doc)).av, { text: "靜音・鏡頭關", tone: "off" });
  mic.setAttribute("aria-pressed", "false");
  assert.deepEqual(dashboardChips(readDashboard(doc)).av, { text: "鏡頭關", tone: "off" });
  camera.setAttribute("aria-pressed", "false");
  assert.deepEqual(dashboardChips(readDashboard(doc)).av, { text: "", tone: "" });
});

test("小標：AR 禮物與禮物特效、直播資訊（分類）、直播延遲（模式）；找不到的元素當作沒在用", () => {
  const { doc, ar, giftFx } = makeStudio();
  assert.deepEqual(dashboardChips(readDashboard(doc)), {
    av: { text: "", tone: "" }, effects: { text: "", tone: "" },
    info: { text: "聊天", tone: "" }, latency: { text: "低延遲", tone: "" },
  });
  ar.setAttribute("aria-pressed", "true");
  giftFx.setAttribute("aria-pressed", "false");
  assert.deepEqual(dashboardChips(readDashboard(doc)).effects, { text: "AR 開・特效關", tone: "on" });
  const empty = { getElementById: () => null };
  assert.deepEqual(readDashboard(empty), { muted: false, cameraOff: false, ar: false, giftFxOff: false, category: "", latency: "" });
  assert.deepEqual(dashboardChips({ category: 5 }).info, { text: "", tone: "" });
});

test("小標：畫面改變（按鈕屬性、選單 change）時更新文字、hidden 與顏色；圖示按鈕的提示跟著按鈕文字", () => {
  const { doc, mic, strong } = makeStudio();
  const root = new FakeElement();
  const { Observer, trigger, instances } = makeObserverClass();
  const chips = new DashboardChips(doc, { root, Observer });
  const av = doc.chips.get("av");
  assert.equal(av.hidden, true);
  assert.equal(doc.chips.get("info").textContent, "聊天");
  assert.equal(doc.chips.get("info").hidden, false);
  assert.equal(mic.title, "麥克風靜音");
  assert.deepEqual(instances[0].targets[0][1].attributeFilter, ["aria-pressed", "hidden", "disabled"]);
  // 開播並靜音：broadcast.js 改文字與 aria-pressed。
  mic.disabled = false;
  mic.setAttribute("aria-pressed", "true");
  mic.textContent = "取消靜音";
  trigger();
  assert.equal(av.textContent, "靜音");
  assert.equal(av.hidden, false);
  assert.equal(av.classList.contains("is-off"), true);
  assert.equal(mic.title, "取消靜音");
  // 單選鈕改變不會改屬性：靠 change 事件。
  strong.textContent = "超低延遲";
  root.dispatch("change");
  assert.equal(doc.chips.get("latency").textContent, "超低延遲");
  // 不認得的小標（原本分區的）不動。
  assert.equal(doc.chips.get("music").hidden, true);
  assert.equal(chips.chips.has("music"), false);
});

test("圖示按鈕的提示：空文字不覆蓋；相同時不重寫", () => {
  const button = new FakeElement({ text: "  關閉攝影機 " });
  syncTitles([button]);
  assert.equal(button.title, "關閉攝影機");
  button.textContent = "";
  syncTitles([button]);
  assert.equal(button.title, "關閉攝影機");
});

test("studio-layout.js 的小標只更新自己認得的分區，新分區的小標留給 studio-dashboard.js", () => {
  const { doc } = makeStudio();
  const av = doc.chips.get("av");
  av.hidden = false;
  av.textContent = "靜音";
  doc.getElementById = (id) => (id === "performance-state" ? null : doc.elements.get(id) ?? null);
  new StatusChips(doc, { root: null });
  assert.equal(av.hidden, false, "沒有被藏起來");
  assert.equal(av.textContent, "靜音");
  assert.equal(doc.chips.get("music").hidden, true, "原本的分區照常由 studio-layout.js 決定");
});
