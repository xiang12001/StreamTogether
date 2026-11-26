/** UI 第二輪（#78）的前端輔助：主播後台的收合記憶、狀態小標、分頁與提示點；側欄即時更新；預設名稱；
 * 觀看頁連麥卡片的顯示條件；顯示密碼。只用假的 DOM 與儲存，不開啟瀏覽器。 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_TAB, GroupMemory, STUDIO_GROUPS_KEY, StatusChips, StudioTabs, chipTexts, loadOpenGroups, readStudio,
  storeOpenGroups, watchList,
} from "../static/js/studio-layout.js";
import { CurrentStreamSync, channelItems, singleRoomItems } from "../static/js/sidebar.js";
import { streamTitleOf } from "../static/js/live-info.js";
import { LiveCard } from "../static/js/home.js";
import { CohostGuest } from "../static/js/cohost-guest.js";
import { PasswordToggle, initPasswordToggles } from "../static/js/auth-ui.js";

class FakeElement {
  constructor(tag = "div", { text = "", attributes = {}, dataset = {}, hidden = false, disabled = false } = {}) {
    this.tagName = tag.toUpperCase();
    this.textContent = text;
    this.attributes = new Map(Object.entries(attributes));
    this.dataset = { ...dataset };
    this.hidden = hidden;
    this.disabled = disabled;
    this.children = [];
    this.listeners = new Map();
    this.classes = new Set();
    this.classList = {
      toggle: (name, on) => { if (on) this.classes.add(name); else this.classes.delete(name); },
      contains: (name) => this.classes.has(name),
    };
    this.tabIndex = 0;
    this.open = false;
    this.focused = false;
  }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  removeAttribute(name) { this.attributes.delete(name); }
  addEventListener(name, handler) { this.listeners.set(name, handler); }
  fire(name, event = {}) { this.listeners.get(name)?.(event); }
  click() { this.fire("click"); }
  focus() { this.focused = true; }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  querySelector(selector) { return this.query?.[selector] ?? null; }
  querySelectorAll(selector) { return this.queryAll?.[selector] ?? []; }
}

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return { getItem: (key) => data.get(key) ?? null, setItem: (key, value) => { data.set(key, value); }, data };
}

const blockedStorage = {
  getItem() { throw new Error("storage blocked"); },
  setItem() { throw new Error("storage blocked"); },
};

// ===== 主播後台：收合記憶 =====

test("收合記憶：預設全部收合；記住展開的分區；localStorage 不能用或格式錯誤時照常運作", () => {
  const make = (name) => new FakeElement("details", { dataset: { group: name } });
  const storage = memoryStorage();
  const groups = ["performance", "music", "lyrics"].map(make);
  const memory = new GroupMemory(groups, { storage });
  assert.deepEqual(groups.map((group) => group.open), [false, false, false], "第一次全部收合");
  groups[1].open = true;
  groups[1].fire("toggle");
  assert.equal(storage.data.get(STUDIO_GROUPS_KEY), JSON.stringify(["music"]));
  assert.ok(memory);

  const again = ["performance", "music", "lyrics"].map(make);
  new GroupMemory(again, { storage });
  assert.deepEqual(again.map((group) => group.open), [false, true, false], "重新整理後恢復");

  for (const bad of ["{", "\"music\"", "[1,null,\"lyrics\"]"]) {
    assert.deepEqual(loadOpenGroups(memoryStorage({ [STUDIO_GROUPS_KEY]: bad })), bad.startsWith("[") ? ["lyrics"] : []);
  }
  assert.deepEqual(loadOpenGroups(blockedStorage), []);
  assert.deepEqual(loadOpenGroups(undefined), []);
  assert.doesNotThrow(() => storeOpenGroups(["music"], blockedStorage));
  const blocked = ["music"].map(make);
  assert.doesNotThrow(() => { new GroupMemory(blocked, { storage: blockedStorage }); blocked[0].open = true; blocked[0].fire("toggle"); });
  assert.equal(blocked[0].open, true, "不能記住也照常展開");
});

// ===== 主播後台：狀態小標 =====

test("狀態小標：依各分區按鈕的狀態顯示文字，沒在用時不顯示", () => {
  assert.deepEqual(chipTexts({}), { music: "", lyrics: "", captions: "", filters: "", screen: "", cohost: "", poll: "", thumbnail: "" });
  assert.deepEqual(chipTexts({
    musicPlaying: true, lyricsShown: true, captionsOn: true, filter: "黑白", screenSharing: true, cohost: "live",
    pollOpen: true, thumbnail: "fix",
  }), { music: "播放中", lyrics: "顯示中", captions: "開", filters: "黑白", screen: "分享中", cohost: "上台中", poll: "進行中", thumbnail: "固定" });
  assert.equal(chipTexts({ cohost: "invited" }).cohost, "邀請中");
  assert.equal(chipTexts({ cohost: "connecting" }).cohost, "連線中");
  assert.equal(chipTexts({ thumbnail: "auto" }).thumbnail, "自動");
  assert.equal(chipTexts({ thumbnail: "bogus", cohost: "bogus", filter: 5 }).thumbnail, "");
});

function studioDocument() {
  const pressed = (value) => ({ attributes: { "aria-pressed": String(value) } });
  const elements = {
    "music-toggle": new FakeElement("button", { text: "播放音樂" }),
    "lyrics-current": new FakeElement("strong"),
    "caption-start": new FakeElement("button", pressed(false)),
    "toggle-screen": new FakeElement("button", pressed(false)),
    "cohost-controls": new FakeElement("div", { hidden: true }),
    "cohost-end": new FakeElement("button", { text: "結束連麥" }),
    "cohost-mute": new FakeElement("button", { disabled: true }),
    "poll-close": new FakeElement("button", { hidden: true }),
    "poll-result": new FakeElement("div", { hidden: true }),
    "thumbnail-auto": new FakeElement("button", pressed(false)),
    "thumbnail-fix": new FakeElement("button", pressed(false)),
    "thumbnail-upload": new FakeElement("button", pressed(false)),
    "performance-state": new FakeElement("span", { text: "關" }),
    "filter-bar": new FakeElement("div"),
    "filter-bar-extra": new FakeElement("div"),
  };
  const filters = ["原始", "黑白", "復古"].map((label, index) => new FakeElement("button", { text: label, ...pressed(index === 0) }));
  const extra = ["柔焦"].map((label) => new FakeElement("button", { text: label, ...pressed(false) }));
  elements["filter-bar"].queryAll = { button: filters };
  elements["filter-bar-extra"].queryAll = { button: extra };
  const chips = ["music", "lyrics", "captions", "filters", "screen", "cohost", "poll", "thumbnail"]
    .map((name) => new FakeElement("span", { dataset: { chip: name }, hidden: true }));
  const doc = {
    getElementById: (id) => elements[id] || null,
    querySelectorAll: (selector) => (selector === "[data-chip]" ? chips : []),
    querySelector: () => null,
  };
  return { doc, elements, filters, extra, chips: Object.fromEntries(chips.map((chip) => [chip.dataset.chip, chip])) };
}

test("狀態小標：從主播後台的按鈕讀狀態並更新；畫面改變時跟著改", () => {
  const { doc, elements, filters, extra, chips } = studioDocument();
  assert.deepEqual(readStudio(doc), {
    musicPlaying: false, lyricsShown: false, captionsOn: false, filter: "", screenSharing: false, cohost: "", pollOpen: false, thumbnail: "",
  });
  let notify = null;
  class Observer {
    constructor(callback) { notify = callback; }
    observe(root, options) { this.root = root; this.options = options; }
  }
  const status = new StatusChips(doc, { root: new FakeElement("section"), Observer });
  assert.equal(Object.values(chips).every((chip) => chip.hidden), true, "沒在用時都不顯示");

  elements["music-toggle"].textContent = "暫停音樂";
  elements["lyrics-current"].textContent = "第一句";
  elements["caption-start"].setAttribute("aria-pressed", "true");
  filters[0].setAttribute("aria-pressed", "false");
  extra[0].setAttribute("aria-pressed", "true");
  elements["toggle-screen"].setAttribute("aria-pressed", "true");
  elements["cohost-controls"].hidden = false;
  elements["cohost-mute"].disabled = false;
  elements["poll-close"].hidden = false;
  elements["poll-result"].hidden = false;
  elements["thumbnail-upload"].setAttribute("aria-pressed", "true");
  elements["performance-state"].textContent = "開";
  notify();
  assert.deepEqual(Object.fromEntries(Object.entries(chips).map(([name, chip]) => [name, chip.hidden ? null : chip.textContent])), {
    music: "播放中", lyrics: "顯示中", captions: "開", filters: "柔焦", screen: "分享中", cohost: "上台中", poll: "進行中", thumbnail: "上傳",
  });
  assert.equal(chips.music.classes.has("is-on"), true);
  assert.equal(elements["performance-state"].classes.has("is-on"), true, "演出模式開的時候強調");

  elements["cohost-end"].textContent = "取消邀請";
  elements["cohost-mute"].disabled = true;
  extra[0].setAttribute("aria-pressed", "false");
  filters[0].setAttribute("aria-pressed", "true");
  elements["performance-state"].textContent = "關";
  status.update();
  assert.equal(chips.cohost.textContent, "邀請中");
  assert.equal(chips.filters.hidden, true, "回到原始畫面時不顯示");
  assert.equal(elements["performance-state"].classes.has("is-on"), false);
  elements["cohost-end"].textContent = "結束連麥";
  status.update();
  assert.equal(chips.cohost.textContent, "連線中", "已接受、還沒連上");
});

// ===== 主播後台：分頁與提示點 =====

function tabSet() {
  const keys = ["interact", "audience", "quality", "tips"];
  const tabs = keys.map((key) => {
    const tab = new FakeElement("button", { dataset: { tab: key } });
    tab.query = { ".tab-dot": key === "interact" || key === "audience" ? new FakeElement("span", { hidden: true }) : null };
    return tab;
  });
  const panels = keys.map((key) => new FakeElement("div", { dataset: { tab: key } }));
  return { tabs, panels, dot: (index) => tabs[index].query[".tab-dot"] };
}

test("分頁：預設「互動」，只切換 hidden；方向鍵、Home、End 移動並聚焦", () => {
  const { tabs, panels } = tabSet();
  const view = new StudioTabs({ tabs, panels });
  assert.equal(view.active, DEFAULT_TAB);
  assert.deepEqual(panels.map((panel) => panel.hidden), [false, true, true, true]);
  assert.deepEqual(tabs.map((tab) => tab.getAttribute("aria-selected")), ["true", "false", "false", "false"]);
  assert.deepEqual(tabs.map((tab) => tab.tabIndex), [0, -1, -1, -1]);
  tabs[2].click();
  assert.deepEqual(panels.map((panel) => panel.hidden), [true, true, false, true]);
  let prevented = 0;
  const key = (name) => ({ key: name, preventDefault: () => { prevented += 1; } });
  tabs[2].fire("keydown", key("ArrowRight"));
  assert.equal(view.active, "tips");
  assert.equal(tabs[3].focused, true);
  tabs[3].fire("keydown", key("ArrowRight"));
  assert.equal(view.active, "interact", "最後一個再往右回到第一個");
  tabs[0].fire("keydown", key("ArrowLeft"));
  assert.equal(view.active, "tips");
  tabs[3].fire("keydown", key("Home"));
  assert.equal(view.active, "interact");
  tabs[0].fire("keydown", key("End"));
  assert.equal(view.active, "tips");
  tabs[3].fire("keydown", key("a"));
  assert.equal(view.active, "tips");
  assert.equal(prevented, 5);
});

test("提示點：新的點歌或連麥申請，分頁沒在顯示時才亮；點開或清單清空就消失", () => {
  const { tabs, panels, dot } = tabSet();
  const view = new StudioTabs({ tabs, panels });
  let notify = null;
  class Observer {
    constructor(callback) { notify = callback; }
    observe() {}
  }
  const songs = new FakeElement("ol");
  watchList(songs, { onNew: () => view.notify("interact"), onEmpty: () => view.clear("interact") }, Observer);
  songs.children = [1];
  notify();
  assert.equal(dot(0).hidden, true, "正在看「互動」：不亮");
  tabs[2].click();
  songs.children = [1, 2];
  notify();
  assert.equal(dot(0).hidden, false, "看別的分頁時亮起");
  songs.children = [2];
  notify();
  assert.equal(dot(0).hidden, false, "唱完一首（變少）不影響");
  songs.children = [];
  notify();
  assert.equal(dot(0).hidden, true, "清單清空時消失");
  songs.children = [3];
  notify();
  tabs[0].click();
  assert.equal(dot(0).hidden, true, "點開就消失");

  const requests = new FakeElement("ul");
  watchList(requests, { onNew: () => view.notify("audience"), onEmpty: () => view.clear("audience") }, Observer);
  requests.children = [1];
  notify();
  assert.equal(dot(1).hidden, false);
  view.notify("quality");
  assert.equal(watchList(null, {}), null);
  assert.equal(watchList(requests, {}, undefined), null, "沒有 MutationObserver 時不做事");
});

// ===== 預設名稱 =====

test("預設名稱：有標題用標題；沒有標題時「{主播名稱} 的直播」；不知道主播時用各頁原本的預設", () => {
  assert.equal(streamTitleOf(" 期末 Demo ", "主播甲", "X"), "期末 Demo");
  assert.equal(streamTitleOf("", " 主播甲 ", "X"), "主播甲 的直播");
  assert.equal(streamTitleOf("   ", "", "主播正在直播"), "主播正在直播");
  assert.equal(streamTitleOf(null, 5, "正在直播"), "正在直播");
  assert.equal(streamTitleOf(undefined, "頻".repeat(60), "X"), `${"頻".repeat(60)} 的直播`, "頻道名稱可能超過 30 字");

  const element = (tag) => new FakeElement(tag);
  const elements = Object.fromEntries(["card", "badge", "dot", "heading", "meta", "host", "viewers", "uptime", "summary"]
    .map((name) => [name, element()]));
  elements.thumb = element("img");
  const card = new LiveCard(elements, { now: () => 0 });
  card.render({ live: true, title: "", host_name: "<b>主播</b>", viewers: 3, elapsed_ms: null });
  assert.equal(elements.heading.textContent, "<b>主播</b> 的直播", "以文字顯示");
  card.render({ live: false });
  assert.equal(elements.heading.textContent, "目前沒有直播");
  card.uptime.stop();

  assert.equal(singleRoomItems({ live: true, title: "", host_name: "主播甲" }, "/watch")[0].detail, "主播甲 的直播");
  assert.equal(channelItems({ items: [{ url: "/c/a", display_name: "甲頻道", live: true, title: "" }] })[0].detail, "甲頻道 的直播");
  assert.equal(channelItems({ items: [{ url: "/c/a", display_name: "甲頻道", live: false, title: "" }] })[0].detail, "未開播");
});

// ===== 左側欄：目前這場直播跟資訊列一起更新 =====

function fakeList() {
  return { renders: [], render(items) { this.renders.push(items); }, get last() { return this.renders.at(-1); } };
}

test("側欄（單房間）：收到 stream:state 與 viewers:count 立刻更新這一列，不等 30 秒；還沒收到時照伺服器清單", () => {
  const sync = new CurrentStreamSync({ single: true, watchUrl: "/watch" });
  const list = fakeList();
  const entry = sync.section({ list });
  const server = singleRoomItems({ live: true, title: "舊標題", host_name: "主播甲", viewers: 2, category: "chatting" }, "/watch");
  entry.render(server);
  assert.deepEqual(list.last, server);

  sync.state({ live: true, stream_id: "s1", title: "", host_name: "主播甲", category: "singing" });
  assert.deepEqual(list.last, [{ name: "主播甲", detail: "主播甲 的直播", viewers: 2, live: true, url: "/watch", avatar: null, category: "singing" }],
    "人數先沿用伺服器清單");
  sync.viewers(15);
  assert.equal(list.last[0].viewers, 15);
  entry.render(singleRoomItems({ live: true, title: "舊標題", host_name: "主播甲", viewers: 2, category: "chatting" }, "/watch"));
  assert.equal(list.last[0].detail, "主播甲 的直播", "30 秒一次的清單不會蓋掉即時狀態");
  assert.equal(list.last[0].category, "singing");
  assert.equal(list.last[0].viewers, 15);
  sync.state({ live: true, stream_id: "s1", title: "唱歌時間", host_name: "主播甲", category: "bogus" });
  assert.equal(list.last[0].detail, "唱歌時間");
  assert.equal("category" in list.last[0], false, "不認得的分類不顯示");
  sync.viewers(-1);
  assert.equal(list.last[0].viewers, null);
  sync.state({ live: false });
  assert.deepEqual(list.last, [], "停播立刻移除");
  sync.state(null);
  assert.deepEqual(list.last, []);
});

test("側欄（多房間）：只改目前頻道那一列；停播時從「正在直播」移除、「追蹤中」改成未開播；清單還沒有這一場時重新讀取一次", () => {
  const sync = new CurrentStreamSync({ single: false, path: "/c/mine" });
  const live = fakeList();
  const following = fakeList();
  let refreshed = 0;
  const liveEntry = sync.section({ list: live, view: "live", refresh: () => { refreshed += 1; } });
  const followEntry = sync.section({ list: following, view: "following" });
  const rows = channelItems({ items: [
    { url: "/c/other", display_name: "別人", live: true, title: "別人的歌", viewers: 9, stream_category: "gaming" },
    { url: "/c/mine", display_name: "我的頻道", live: true, title: "", viewers: 1, stream_category: "chatting", avatar_url: "/a.png" },
  ] });
  liveEntry.render(rows);
  followEntry.render(rows);
  sync.state({ live: true, stream_id: "s1", title: "新標題", category: "singing" });
  sync.viewers(4);
  const mine = live.last.find((item) => item.url === "/c/mine");
  assert.deepEqual(mine, { name: "我的頻道", detail: "新標題", live: true, url: "/c/mine", viewers: 4, avatar: "/a.png", category: "singing" });
  assert.deepEqual(live.last[0], rows[0], "其他頻道不變");

  sync.state({ live: false, stream_id: null });
  assert.equal(live.last.some((item) => item.url === "/c/mine"), false);
  const offline = following.last.find((item) => item.url === "/c/mine");
  assert.equal(offline.detail, "未開播");
  assert.equal(offline.viewers, null);
  assert.equal("category" in offline, false);

  liveEntry.render([rows[0]]);
  sync.state({ live: true, stream_id: "s2", title: "" });
  assert.equal(refreshed, 1, "清單還沒有這一場：重新讀取一次");
  sync.viewers(5);
  assert.equal(refreshed, 1, "同一場不重複讀取");
  assert.deepEqual(live.last, [rows[0]]);
});

// ===== 觀看頁：連麥卡片 =====

function guestSetup({ loggedIn = true, live = true } = {}) {
  const names = ["root", "request", "login", "status", "error", "invite", "inviteText", "inviteTimer", "preview", "accept",
    "decline", "self", "stage", "camera", "mic", "leave", "badge"];
  const elements = Object.fromEntries(names.map((name) => [name, new FakeElement()]));
  const handlers = new Map();
  const replies = { "cohost:hello": { ok: true, logged_in: loggedIn, active: null, stream_id: live ? "s1" : null, requested: false } };
  const socket = {
    connected: true,
    on(name, handler) { handlers.set(name, handler); },
    timeout() {
      return { emit: (name, payload, callback) => queueMicrotask(() => callback(null, replies[name] || { ok: true })) };
    },
    fire(name, data) { handlers.get(name)?.(data); },
  };
  const guest = new CohostGuest(elements, {
    mediaDevices: () => ({ getUserMedia: async () => null }), secure: () => true,
    setTimer: () => 0, clearTimer: () => {}, now: () => 0,
  });
  const state = { live, stream_id: live ? "s1" : null };
  guest.attach({ socket, configuration: () => ({}), state: () => state });
  return { guest, elements, socket };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test("觀看頁連麥卡片：申請上台在資訊列；卡片只在申請中、受邀、上台中或有結果要看時顯示", async () => {
  const { guest, elements, socket } = guestSetup();
  await guest.joined();
  assert.equal(elements.root.hidden, true, "直播中但沒在連麥：不佔位置");
  assert.equal(elements.request.hidden, false);
  elements.request.click();
  await flush();
  assert.equal(elements.root.hidden, false, "申請中顯示");
  elements.request.click();
  await flush();
  assert.equal(elements.root.hidden, true, "自己取消後收起");

  elements.request.click();
  await flush();
  socket.fire("cohost:rejected", { stream_id: "s1" });
  assert.equal(elements.root.hidden, false, "被拒絕時留著讓觀眾看到原因");
  assert.match(elements.status.textContent, /沒有接受/);
  elements.request.click();
  await flush();
  assert.equal(guest.notice, false, "下次申請時收起結果");

  socket.fire("cohost:invited", { stream_id: "s1", invite_id: "i1", host_name: "主播", expires_in: 30 });
  assert.equal(elements.root.hidden, false, "受邀時顯示");
  await guest.decline();
  assert.equal(elements.root.hidden, true, "自己拒絕後收起");

  socket.fire("cohost:invited", { stream_id: "s1", invite_id: "i2", host_name: "主播", expires_in: 30 });
  socket.fire("cohost:ended", { invite_id: "i2", reason: "timeout", by: "host" });
  assert.equal(elements.root.hidden, false, "主播取消邀請：留著顯示原因");

  const offline = guestSetup({ live: false });
  await offline.guest.joined();
  assert.equal(offline.elements.request.hidden, true, "沒開播時資訊列不放申請按鈕");
  assert.equal(offline.elements.root.hidden, true);
  const anon = guestSetup({ loggedIn: false });
  await anon.guest.joined();
  assert.equal(anon.elements.login.hidden, false, "訪客在資訊列看到登入連結");
  assert.equal(anon.elements.root.hidden, true);
});

// ===== 登入、註冊：顯示密碼 =====

test("顯示密碼：切換輸入框的 type 與按鈕文字；離開頁面前改回密碼", () => {
  const input = new FakeElement("input");
  input.type = "password";
  const button = new FakeElement("button", { hidden: true, attributes: { "aria-controls": "password" } });
  const toggle = new PasswordToggle(button, input);
  assert.equal(button.hidden, false, "有 JavaScript 才出現");
  assert.equal(button.textContent, "顯示密碼");
  assert.equal(button.getAttribute("aria-pressed"), "false");
  button.click();
  assert.equal(input.type, "text");
  assert.equal(button.textContent, "隱藏密碼");
  assert.equal(button.getAttribute("aria-pressed"), "true");
  assert.equal(input.focused, true);
  button.click();
  assert.equal(input.type, "password");
  assert.ok(toggle);

  const other = new FakeElement("input");
  other.type = "text";
  const orphan = new FakeElement("button", { attributes: { "aria-controls": "missing" } });
  const wrong = new FakeElement("button", { attributes: { "aria-controls": "name" } });
  const listeners = new Map();
  const saved = globalThis.addEventListener;
  globalThis.addEventListener = (name, handler) => listeners.set(name, handler);
  try {
    const doc = {
      querySelectorAll: () => [button, orphan, wrong],
      getElementById: (id) => ({ password: input, name: other })[id] || null,
    };
    const toggles = initPasswordToggles(doc);
    assert.equal(toggles.length, 1, "只接密碼欄");
    toggles[0].toggle();
    assert.equal(input.type, "text");
    listeners.get("pagehide")();
    assert.equal(input.type, "password");
  } finally {
    if (saved) globalThis.addEventListener = saved;
    else delete globalThis.addEventListener;
  }
  assert.deepEqual(initPasswordToggles(undefined), []);
});
