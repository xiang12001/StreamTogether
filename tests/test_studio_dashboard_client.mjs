// 主播後台三欄儀表板（STUDIO-DASHBOARD.md，#112）：寬窄版、聊天室留在最新的訊息、主按鈕的焦點、圖示按鈕與新分區的小標、
// 右欄活動紀錄（新增、排序、處理後移除、按鈕呼叫原有函式，資料沿用 notify.js 的同一批事件）。
import assert from "node:assert/strict";
import test from "node:test";

import {
  ACTIVITY_LABELS, ActivityLog, DashboardChips, DashboardLayout, NEAR_BOTTOM_PX, PrimaryButton, StickToBottom, WIDE_QUERY,
  activityType, dashboardChips, formatClock, giftActivity, layoutFor, readDashboard, syncTitles, watchStreamStart,
} from "../static/js/studio-dashboard.js";
import { CohostHost } from "../static/js/cohost-host.js";
import { NotificationCenter } from "../static/js/notify.js";
import { SongQueuePanel } from "../static/js/songs.js";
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

// ===== 活動紀錄（第 2 階段） =====

/** 有子節點的假 DOM：活動紀錄與 notify.js 用到的部分。 */
class DomNode extends FakeElement {
  constructor(tag = "div", doc = null) {
    super({ doc });
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.className = "";
    this.type = "";
    this.dateTime = "";
  }

  append(...nodes) {
    for (const node of nodes) {
      node.parentNode?.children.splice(node.parentNode.children.indexOf(node), 1);
      node.parentNode = this;
      this.children.push(node);
    }
  }

  prepend(...nodes) {
    for (const node of [...nodes].reverse()) {
      node.parentNode?.children.splice(node.parentNode.children.indexOf(node), 1);
      node.parentNode = this;
      this.children.unshift(node);
    }
  }

  replaceChildren(...nodes) {
    for (const node of this.children) node.parentNode = null;
    this.children = [];
    this.append(...nodes);
  }

  remove() {
    if (!this.parentNode) return;
    this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1);
    this.parentNode = null;
  }

  contains(node) {
    for (let current = node; current; current = current.parentNode) if (current === this) return true;
    return false;
  }

  hasAttribute(name) { return this.attributes.has(name); }
  click() { this.dispatch("click"); }
  focus() { if (this.doc) this.doc.activeElement = this; }

  /** 依 class 找子孫（只支援 ".name"）。 */
  find(className) {
    for (const child of this.children) {
      if (child.className.split(" ").includes(className)) return child;
      const found = child.find(className);
      if (found) return found;
    }
    return null;
  }

  buttons() {
    return this.find("activity-actions")?.children ?? [];
  }
}

function makeDomDocument() {
  const listeners = new Map();
  const doc = {
    hidden: false, title: "主播後台", fullscreenElement: null, activeElement: null,
    createElement: (tag) => new DomNode(tag, doc),
    addEventListener(name, listener) { listeners.set(name, [...(listeners.get(name) || []), listener]); },
  };
  doc.body = new DomNode("body", doc);
  return doc;
}

function makeActivity({ start = Date.UTC(2026, 11, 2, 12, 0, 0), limit } = {}) {
  const doc = makeDomDocument();
  const list = new DomNode("ol", doc);
  const empty = new DomNode("p", doc);
  let now = start;
  const log = new ActivityLog({ list, empty }, { doc, now: () => now, clock: (time) => `t+${(time - start) / 1000}`, ...(limit ? { limit } : {}) });
  return { doc, list, empty, log, advance: (ms) => { now += ms; } };
}

const titles = (list) => list.children.map((node) => node.find("activity-title").textContent);

test("活動紀錄：送禮、上台申請、點歌、連麥進出各一種；其他通知（例如觀看頁的點歌退款）不記", () => {
  assert.equal(activityType("cohost-request:s1:g1"), "request");
  assert.equal(activityType("song:s1:7"), "song");
  assert.equal(activityType("gift:12"), "gift");
  for (const key of ["cohost-live:c1", "cohost-left:c1", "cohost-declined:i1"]) assert.equal(activityType(key), "cohost");
  assert.equal(activityType("song-refund:1"), null);
  assert.equal(activityType("cohost-invite:i1"), null, "觀眾端的邀請");
  assert.equal(activityType(5), null);
  assert.deepEqual(ACTIVITY_LABELS, { request: "上台申請", song: "點歌", gift: "送禮", cohost: "連麥" });
  const { log, list } = makeActivity();
  assert.equal(log.receive({ type: "show", key: "song-refund:1", title: "點歌已退款" }), false);
  assert.equal(list.children.length, 0);
});

test("活動紀錄：新增的放在最上面，每筆有種類與時間（<time datetime>）；沒有項目時顯示提示", () => {
  const { log, list, empty, advance } = makeActivity();
  assert.equal(empty.hidden, false);
  assert.equal(list.getAttribute("tabindex"), "-1", "處理掉的項目有焦點時，焦點移到清單");
  log.receive({ type: "show", key: "cohost-request:s1:g1", kind: "action", title: "甲 申請上台", body: "同意後，對方還要按「上台」才會播出。",
    actions: [{ label: "同意" }, { label: "拒絕" }] });
  advance(30_000);
  log.receive({ type: "show", key: "song:s1:7", kind: "action", title: "乙 點了《小幸運》", actions: [{ label: "開始唱" }, { label: "跳過（退款）" }] });
  advance(30_000);
  log.gift({ id: 12, stream_id: "s1", sender: "丙", gift: { code: "rose", name: "玫瑰", emoji: "🌹", price: 10 }, message: "加油" });
  advance(30_000);
  log.receive({ type: "show", key: "cohost-live:c1", kind: "info", title: "「甲」已上台", actions: [] });
  assert.deepEqual(log.keys(), ["cohost-live:c1", "gift:12", "song:s1:7", "cohost-request:s1:g1"]);
  assert.deepEqual(titles(list), ["「甲」已上台", "丙 送了 🌹玫瑰", "乙 點了《小幸運》", "甲 申請上台"]);
  assert.equal(empty.hidden, true);
  const [cohost, gift, song, request] = list.children;
  assert.equal(request.className, "activity-item activity-request");
  assert.equal(request.find("activity-type").textContent, "上台申請");
  assert.equal(song.find("activity-type").textContent, "點歌");
  assert.equal(gift.find("activity-type").textContent, "送禮");
  assert.equal(cohost.find("activity-type").textContent, "連麥");
  const time = request.children[0].children[1];
  assert.equal(time.tagName, "TIME");
  assert.equal(time.textContent, "t+0");
  assert.equal(time.dateTime, "2026-12-02T12:00:00.000Z");
  assert.equal(gift.children[0].children[1].textContent, "t+60");
  assert.equal(gift.find("activity-body").textContent, "NT$10・「加油」");
  assert.equal(cohost.find("activity-body").hidden, true, "沒有內文時不顯示");
  assert.equal(cohost.find("activity-actions").hidden, true, "沒有按鈕");
  assert.deepEqual(request.buttons().map((button) => [button.textContent, button.className]),
    [["同意", "secondary-button"], ["拒絕", "secondary-button"]], "一律是次要按鈕：主按鈕只有開始／停止直播");
  assert.equal(request.find("activity-actions").getAttribute("aria-label"), "處理：甲 申請上台");
});

test("活動紀錄：同一個 key 再送來只更新內容與按鈕狀態，不重複、不換位置、時間不變；按鈕不重建（焦點不跳）", () => {
  const { log, list, advance } = makeActivity();
  const actions = (busy) => [{ label: "開始唱", disabled: busy }, { label: "跳過（退款）", disabled: busy }];
  assert.equal(log.receive({ type: "show", key: "song:s1:1", title: "甲 點了《晴天》", actions: actions(false) }), "added");
  log.receive({ type: "show", key: "song:s1:2", title: "乙 點了《小幸運》", actions: actions(false) });
  const node = list.children[1];
  const [start] = node.buttons();
  advance(60_000);
  assert.equal(log.receive({ type: "show", key: "song:s1:1", title: "甲 點了《晴天》", actions: actions(true) }), "updated");
  assert.deepEqual(log.keys(), ["song:s1:2", "song:s1:1"]);
  assert.equal(list.children[1], node);
  assert.equal(node.buttons()[0], start, "同一顆按鈕");
  assert.equal(start.disabled, true);
  assert.equal(node.children[0].children[1].textContent, "t+0");
});

test("活動紀錄：按鈕呼叫當下最新的 onClick；停用時不呼叫；來源的錯誤不影響其他項目", () => {
  const { log, list } = makeActivity();
  const calls = [];
  log.receive({ type: "show", key: "cohost-request:s1:g1", title: "甲 申請上台",
    actions: [{ label: "同意", onClick: () => calls.push("old") }, { label: "拒絕", onClick: () => { throw new Error("boom"); } }] });
  log.receive({ type: "show", key: "cohost-request:s1:g1", title: "甲 申請上台",
    actions: [{ label: "同意", onClick: () => calls.push("invite") }, { label: "拒絕", onClick: () => { throw new Error("boom"); } }] });
  const [agree, reject] = list.children[0].buttons();
  agree.click();
  assert.doesNotThrow(() => reject.click());
  log.receive({ type: "show", key: "cohost-request:s1:g1", title: "甲 申請上台",
    actions: [{ label: "同意", disabled: true, onClick: () => calls.push("busy") }, { label: "拒絕" }] });
  agree.click();
  assert.deepEqual(calls, ["invite"]);
});

test("活動紀錄：處理後移除（來源 remove）；焦點在被移除的按鈕上時移到清單；全部移除後顯示提示", () => {
  const { doc, log, list, empty } = makeActivity();
  log.receive({ type: "show", key: "song:s1:1", title: "甲 點了《晴天》", actions: [{ label: "開始唱" }] });
  log.receive({ type: "show", key: "song:s1:2", title: "乙 點了《小幸運》", actions: [{ label: "開始唱" }] });
  list.children[1].buttons()[0].focus();
  assert.equal(log.receive({ type: "remove", key: "song:s1:1" }), true);
  assert.deepEqual(log.keys(), ["song:s1:2"]);
  assert.equal(doc.activeElement, list);
  assert.equal(log.receive({ type: "remove", key: "song:s1:1" }), false, "已經不在");
  log.remove("song:s1:2");
  assert.equal(list.children.length, 0);
  assert.equal(empty.hidden, false);
});

test("活動紀錄：送禮的格式；資料不對時不記；沒有編號時各自一筆", () => {
  assert.deepEqual(giftActivity({ id: 3, sender: "甲", gift: { name: "火箭", emoji: "🚀", price: 300 }, message: "  " }),
    { key: "gift:3", type: "gift", title: "甲 送了 🚀火箭", body: "NT$300", actions: [] });
  assert.equal(giftActivity({ sender: "", gift: { name: "玫瑰" } }), null);
  assert.equal(giftActivity({ sender: "甲", gift: null }), null);
  assert.equal(giftActivity(null), null);
  const { log } = makeActivity();
  assert.equal(log.gift({ sender: "甲", gift: { name: "玫瑰", emoji: "🌹", price: 10 } }), "added");
  assert.equal(log.gift({ sender: "甲", gift: { name: "玫瑰", emoji: "🌹", price: 10 } }), "added");
  assert.equal(log.gift({ sender: "甲" }), false);
  assert.deepEqual(log.keys(), ["gift:local-2", "gift:local-1"]);
});

test("活動紀錄：超過上限時先丟最舊的送禮與連麥進出，仍有效的上台申請與點歌不丟", () => {
  const { log } = makeActivity({ limit: 3 });
  log.receive({ type: "show", key: "song:s1:1", title: "甲 點了《晴天》", actions: [{ label: "開始唱" }] });
  log.gift({ id: 1, sender: "乙", gift: { name: "玫瑰" } });
  log.receive({ type: "show", key: "cohost-request:s1:g1", title: "丙 申請上台", actions: [{ label: "同意" }] });
  log.gift({ id: 2, sender: "丁", gift: { name: "蛋糕" } });
  assert.deepEqual(log.keys(), ["gift:2", "cohost-request:s1:g1", "song:s1:1"]);
  log.receive({ type: "show", key: "song:s1:2", title: "戊 點了《稻香》", actions: [{ label: "開始唱" }] });
  log.receive({ type: "show", key: "song:s1:3", title: "己 點了《夜曲》", actions: [{ label: "開始唱" }] });
  assert.deepEqual(log.keys(), ["song:s1:3", "song:s1:2", "cohost-request:s1:g1", "song:s1:1"], "全是要處理的：超過上限也不丟");
});

test("活動紀錄：新的一場開始（停止直播變成可以按）時清掉上一場的送禮與連麥進出，申請與點歌留給來源處理", () => {
  const { log } = makeActivity();
  log.gift({ id: 1, sender: "甲", gift: { name: "玫瑰" } });
  log.receive({ type: "show", key: "cohost-left:c1", title: "「乙」已下台" });
  log.receive({ type: "show", key: "song:s2:1", title: "丙 點了《晴天》", actions: [{ label: "開始唱" }] });
  const stop = new FakeElement();
  stop.disabled = true;
  const { Observer, trigger } = makeObserverClass();
  let started = 0;
  watchStreamStart(stop, () => { started += 1; log.clearHistory(); }, Observer);
  trigger();
  assert.equal(started, 0, "停用沒變");
  stop.disabled = false;
  trigger();
  trigger();
  assert.equal(started, 1, "只有從停用變成可以按的那一次");
  assert.deepEqual(log.keys(), ["song:s2:1"]);
  stop.disabled = true;
  trigger();
  stop.disabled = false;
  trigger();
  assert.equal(started, 2);
  assert.equal(watchStreamStart(null, () => {}), null);
});

test("時間格式：24 小時制的時:分（這台裝置的時區）", () => {
  const time = new Date(2026, 11, 2, 9, 5, 30).getTime();
  assert.equal(formatClock(time), "09:05");
  assert.equal(formatClock(new Date(2026, 11, 2, 21, 40).getTime()), "21:40");
});

// ===== 同一批事件：真的 notify.js、cohost-host.js、songs.js =====

function fakeSocket(replies = {}) {
  const handlers = new Map();
  const sent = [];
  return {
    connected: true, handlers, sent,
    on(event, handler) { handlers.set(event, handler); },
    timeout() {
      return { emit: (event, payload, ack) => { sent.push([event, payload]); ack(null, replies[event] ?? { ok: true }); } };
    },
    fire(event, data) { handlers.get(event)?.(data); },
  };
}

function makeStudioFeed() {
  const activity = makeActivity();
  const center = new NotificationCenter({
    page: "studio", doc: activity.doc, storage: null, now: () => 0, setTimer: () => 0, clearTimer: () => {},
    DesktopNotification: null, beep: () => {},
  });
  center.subscribe((change) => activity.log.receive(change));
  return { ...activity, center };
}

test("同一批事件：notify.js 每次 show 都送給活動紀錄；使用者按 × 關掉通知，活動紀錄仍保留並照常更新", () => {
  const { center, log, list } = makeStudioFeed();
  center.show({ key: "cohost-request:s1:g1", kind: "action", title: "甲 申請上台", actions: [{ label: "同意" }, { label: "拒絕" }] });
  assert.equal(center.list.children.length, 1, "通知照常跳出");
  assert.deepEqual(log.keys(), ["cohost-request:s1:g1"]);
  center.dismiss("cohost-request:s1:g1");
  assert.equal(center.list.children.length, 0);
  assert.equal(center.show({ key: "cohost-request:s1:g1", kind: "action", title: "甲 申請上台",
    actions: [{ label: "同意", disabled: true }, { label: "拒絕" }] }), "closed", "通知不再跳");
  assert.deepEqual(log.keys(), ["cohost-request:s1:g1"], "活動紀錄還在");
  assert.equal(list.children[0].buttons()[0].disabled, true, "而且有更新");
  center.remove("cohost-request:s1:g1");
  assert.deepEqual(log.keys(), []);
});

test("同一批事件：期限已過的事件從活動紀錄移除；record 只記錄、不跳通知；取消訂閱與訂閱者出錯不影響通知", () => {
  const { center, log } = makeStudioFeed();
  assert.equal(center.show({ key: "song:s1:1", kind: "action", title: "甲 點了《晴天》", deadline: -1 }), "expired");
  assert.deepEqual(log.keys(), []);
  assert.equal(center.record({ key: "song:s1:2", kind: "action", title: "乙 點了《小幸運》", actions: [{ label: "開始唱" }] }), "recorded");
  assert.equal(center.list.children.length, 0, "沒有跳通知");
  assert.deepEqual(log.keys(), ["song:s1:2"]);
  assert.equal(center.record({ key: "", title: "x" }), "invalid");
  const seen = [];
  const stop = center.subscribe((change) => seen.push(change.type));
  center.subscribe(() => { throw new Error("subscriber failed"); });
  assert.equal(center.show({ key: "cohost-live:c1", title: "「甲」已上台" }), "shown");
  stop();
  center.show({ key: "cohost-left:c1", title: "「甲」已下台" });
  assert.deepEqual(seen, ["show"]);
  assert.equal(center.list.children.length, 2, "通知照常");
  assert.equal(typeof center.subscribe("not a function"), "function");
});

test("按鈕呼叫原有函式（連麥）：活動紀錄的「同意」「拒絕」呼叫 cohost-host.js 原本的 invite／reject；申請處理後移除", () => {
  const { center, log, list } = makeStudioFeed();
  const socket = fakeSocket();
  const cohost = new CohostHost({}, { doc: makeDomDocument(), storage: () => null, notifier: () => center,
    setTimer: () => 0, clearTimer: () => {}, now: () => 0 });
  cohost.attach({
    socket, live: () => "s1", mixingSupported: () => true, canvasActive: () => true, canvasSize: () => ({ width: 1280, height: 720 }),
    applyGuestPip() {}, configuration: () => ({}), mixer: () => null, fullAudio: () => null, syncVideo: async () => {},
    replaceAudio: async () => true,
  });
  cohost.stream = "s1";
  const calls = [];
  cohost.invite = (entry) => { calls.push(["invite", entry.guest]); };
  cohost.reject = (entry) => { calls.push(["reject", entry.guest]); };
  socket.fire("cohost:requests", { stream_id: "s1", requests: [{ guest: "g1", name: "甲" }, { guest: "g2", name: "乙" }] });
  assert.deepEqual(log.keys(), ["cohost-request:s1:g2", "cohost-request:s1:g1"]);
  assert.equal(center.list.children.length, 2, "通知照常跳出");
  const [second, first] = list.children;
  first.buttons().find((button) => button.textContent === "同意").click();
  second.buttons().find((button) => button.textContent === "拒絕").click();
  assert.deepEqual(calls, [["invite", "g1"], ["reject", "g2"]]);
  // 伺服器更新清單：甲已處理。
  socket.fire("cohost:requests", { stream_id: "s1", requests: [{ guest: "g2", name: "乙" }] });
  assert.deepEqual(log.keys(), ["cohost-request:s1:g2"]);
  // 停播：全部移除。
  cohost.reset();
  assert.deepEqual(log.keys(), []);
});

test("按鈕呼叫原有函式（點歌）：「開始唱」「跳過（退款）」呼叫 songs.js 原本的 act；歌離開清單就移除", () => {
  const { center, log, list } = makeStudioFeed();
  const panel = new SongQueuePanel({}, { doc: makeDomDocument(), notifier: () => center });
  const socket = fakeSocket();
  panel.attachHost({ socket, live: () => "s1" });
  panel.stream = "s1";
  const calls = [];
  panel.act = (event, payload) => { calls.push([event, payload]); };
  socket.fire("song:queue", { stream_id: "s1", price: 100, current: null, queue: [] });
  socket.fire("song:queue", { stream_id: "s1", price: 100, current: null, queue: [{ id: 2, title: "小幸運", name: "乙" }] });
  assert.deepEqual(log.keys(), ["song:s1:2"]);
  assert.equal(center.list.children.length, 1, "新的點歌照常跳通知");
  const [start, skip] = list.children[0].buttons();
  assert.deepEqual([start.textContent, skip.textContent], ["開始唱", "跳過（退款）"]);
  start.click();
  skip.click();
  assert.deepEqual(calls, [["song:start", { song_id: 2 }], ["song:skip", { song_id: 2 }]]);
  socket.fire("song:queue", { stream_id: "s1", price: 100, current: { id: 2, title: "小幸運", name: "乙" }, queue: [] });
  assert.deepEqual(log.keys(), [], "開始唱之後離開等待清單");
});

test("重新整理後：已經在排的歌只進活動紀錄、不跳通知；離開清單或停播時移除（不需要保存歷史）", () => {
  const { center, log } = makeStudioFeed();
  const panel = new SongQueuePanel({}, { doc: makeDomDocument(), notifier: () => center });
  const socket = fakeSocket();
  panel.attachHost({ socket, live: () => "s1" });
  panel.stream = "s1";
  // 重新整理後第一次讀到的清單。
  socket.fire("song:queue", { stream_id: "s1", price: 100, current: null,
    queue: [{ id: 1, title: "晴天", name: "甲" }, { id: 2, title: "稻香", name: "乙" }] });
  assert.equal(center.list.children.length, 0, "不跳通知");
  assert.deepEqual(log.keys(), ["song:s1:2", "song:s1:1"]);
  // 新來的照常跳通知。
  socket.fire("song:queue", { stream_id: "s1", price: 100, current: null,
    queue: [{ id: 1, title: "晴天", name: "甲" }, { id: 2, title: "稻香", name: "乙" }, { id: 3, title: "夜曲", name: "丙" }] });
  assert.equal(center.list.children.length, 1);
  assert.deepEqual(log.keys(), ["song:s1:3", "song:s1:2", "song:s1:1"]);
  // 甲的歌跳過、乙的歌還在。
  socket.fire("song:queue", { stream_id: "s1", price: 100, current: null,
    queue: [{ id: 2, title: "稻香", name: "乙" }, { id: 3, title: "夜曲", name: "丙" }] });
  assert.deepEqual(log.keys(), ["song:s1:3", "song:s1:2"]);
  // 停播：清單清空。
  panel.host.live = () => null;
  panel.sync();
  assert.deepEqual(log.keys(), []);
});
