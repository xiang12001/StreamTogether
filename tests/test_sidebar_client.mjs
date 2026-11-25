/** UI 改版（#42）的前端輔助：sidebar.js、watch-ui.js、shell.js。只用假的 DOM、計時器與儲存，不開啟瀏覽器。 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";

import {
  SIDEBAR_MAX_ITEMS, SIDEBAR_PREFERENCE_KEY, SidebarCollapse, SidebarList, channelItems, initSidebar, initialOf,
  loadSidebarCollapsed, localPath, singleRoomItems, storeSidebarCollapsed,
} from "../static/js/sidebar.js";
import { IDLE_DELAY_MS, IdleControls, initWatchUi, mirrorLabel, mirrorText } from "../static/js/watch-ui.js";

class FakeElement {
  constructor(tag = "div") {
    this.tag = tag;
    this.children = [];
    this.attributes = new Map();
    this.listeners = new Map();
    this.dataset = {};
    this.classes = new Set();
    this.hidden = false;
    this.textContent = "";
    this.classList = { toggle: (name, on) => { if (on) this.classes.add(name); else this.classes.delete(name); } };
  }
  setAttribute(name, value) { this.attributes.set(name, value); }
  addEventListener(name, handler) { this.listeners.set(name, handler); }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; this.renders = (this.renders || 0) + 1; }
  fire(name, event = {}) { this.listeners.get(name)?.(event); }
  find(className) {
    for (const child of this.children) {
      if (child.className?.split(" ").includes(className)) return child;
      const nested = child.find?.(className);
      if (nested) return nested;
    }
    return null;
  }
}

const fakeDocument = { createElement: (tag) => new FakeElement(tag) };

function withStorage(storage, body) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true, writable: true });
  try {
    return body();
  } finally {
    if (saved) Object.defineProperty(globalThis, "localStorage", saved);
    else delete globalThis.localStorage;
  }
}

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return { getItem: (key) => data.get(key) ?? null, setItem: (key, value) => { data.set(key, value); }, data };
}

const blockedStorage = {
  getItem() { throw new Error("storage blocked"); },
  setItem() { throw new Error("storage blocked"); },
};

test("收合偏好：只有明確存成 collapsed 才收合；localStorage 丟出例外或不存在時維持展開、不中斷", () => {
  withStorage(memoryStorage(), () => assert.equal(loadSidebarCollapsed(), false));
  withStorage(memoryStorage({ [SIDEBAR_PREFERENCE_KEY]: "collapsed" }), () => assert.equal(loadSidebarCollapsed(), true));
  withStorage(memoryStorage({ [SIDEBAR_PREFERENCE_KEY]: "<script>" }), () => assert.equal(loadSidebarCollapsed(), false));
  withStorage(blockedStorage, () => {
    assert.equal(loadSidebarCollapsed(), false);
    assert.doesNotThrow(() => storeSidebarCollapsed(true));
  });
  withStorage(undefined, () => {
    assert.equal(loadSidebarCollapsed(), false);
    assert.doesNotThrow(() => storeSidebarCollapsed(true));
  });
});

test("收合按鈕：切換 data-collapsed、aria-expanded 與名稱，並記住；儲存被封鎖時本頁仍可切換", () => {
  const storage = memoryStorage();
  withStorage(storage, () => {
    const root = new FakeElement();
    const button = new FakeElement("button");
    const collapse = new SidebarCollapse({ root, button });
    assert.equal(root.dataset.collapsed, "false");
    assert.equal(button.attributes.get("aria-expanded"), "true");
    button.fire("click");
    assert.equal(root.dataset.collapsed, "true");
    assert.equal(button.attributes.get("aria-expanded"), "false");
    assert.equal(button.attributes.get("aria-label"), "展開側欄");
    assert.equal(storage.data.get(SIDEBAR_PREFERENCE_KEY), "collapsed");
    collapse.toggle();
    assert.equal(storage.data.get(SIDEBAR_PREFERENCE_KEY), "expanded");
  });
  withStorage(blockedStorage, () => {
    const root = new FakeElement();
    const button = new FakeElement("button");
    new SidebarCollapse({ root, button });
    button.fire("click");
    assert.equal(root.dataset.collapsed, "true");
  });
});

test("連結只接受同站路徑；頭像文字取名稱第一個字", () => {
  for (const value of ["/watch", "/channels/ch-a"]) assert.equal(localPath(value), value);
  for (const value of ["//evil.example", "/\\evil.example", "https://evil.example", "javascript:alert(1)", "", null, 3]) {
    assert.equal(localPath(value), null, String(value));
  }
  assert.equal(initialOf("小明"), "小");
  assert.equal(initialOf("😀abc"), "😀");
  assert.equal(initialOf("anna"), "A");
  assert.equal(initialOf("  "), "ST");
  assert.equal(initialOf(null), "ST");
});

test("單房間：直播中一個項目連到觀看頁；沒開播、格式不符或網址不是同站路徑時沒有項目", () => {
  const live = { live: true, title: " 唱歌 ", host_name: "主播甲", viewers: 12, elapsed_ms: 1000 };
  assert.deepEqual(singleRoomItems(live, "/watch"),
    [{ name: "主播甲", detail: "唱歌", viewers: 12, live: true, url: "/watch", avatar: null }]);
  assert.deepEqual(singleRoomItems({ ...live, title: "", host_name: 5, viewers: -1 }, "/watch"),
    [{ name: "直播間", detail: "正在直播", viewers: null, live: true, url: "/watch", avatar: null }]);
  for (const value of [{ live: false }, null, undefined, { live: "yes" }]) assert.deepEqual(singleRoomItems(value, "/watch"), []);
  assert.deepEqual(singleRoomItems(live, "https://evil.example"), []);
});

test("多房間：略過格式不符與外站網址的項目，最多列出固定數量", () => {
  const row = (extra) => ({ url: "/channels/ch-a", display_name: "頻道", live: true, title: "標題", viewers: 3, avatar_url: null, ...extra });
  const items = channelItems({ items: [
    row(), row({ live: false, title: "舊標題", viewers: 9 }), row({ url: "//evil.example" }), row({ display_name: " " }),
    row({ avatar_url: "https://evil.example/a.png" }), row({ avatar_url: "/channels/ch-a/media/avatar" }), null,
  ] });
  assert.deepEqual(items.map((item) => [item.live, item.detail, item.viewers, item.avatar]), [
    [true, "標題", 3, null], [false, "未開播", null, null], [true, "標題", 3, null],
    [true, "標題", 3, "/channels/ch-a/media/avatar"],
  ]);
  assert.equal(channelItems({ items: Array.from({ length: 40 }, () => row()) }).length, SIDEBAR_MAX_ITEMS);
  for (const value of [null, {}, { items: "x" }]) assert.deepEqual(channelItems(value), []);
});

test("清單：使用者文字只當作文字顯示；內容不變不重建；沒有項目時顯示提示", () => {
  const list = new FakeElement("ul");
  const empty = new FakeElement("p");
  const view = new SidebarList({ list, empty }, fakeDocument);
  const attack = "<img src=x onerror=alert(1)>";
  const items = [{ name: attack, detail: attack, viewers: 1234, live: true, url: "/watch", avatar: null }];
  view.render(items);
  const link = list.children[0].children[0];
  assert.equal(link.href, "/watch");
  assert.equal(link.find("sidebar-name").textContent, attack);
  assert.equal(link.find("sidebar-detail").textContent, attack);
  assert.equal(link.find("sidebar-viewers").textContent, "1,234");
  assert.match(link.attributes.get("aria-label"), /正在直播/);
  assert.equal(empty.hidden, true);
  view.render(structuredClone(items));
  assert.equal(list.renders, 1, "相同內容不重建");
  view.render([]);
  assert.equal(list.children.length, 0);
  assert.equal(empty.hidden, false);
});

test("清單：頭像圖片讀不到時移除，露出文字頭像；未開播沒有觀看人數", () => {
  const list = new FakeElement("ul");
  const view = new SidebarList({ list, empty: new FakeElement() }, fakeDocument);
  view.render([{ name: "頻道", detail: "未開播", viewers: null, live: false, url: "/channels/a", avatar: "/channels/a/media/avatar" }]);
  const link = list.children[0].children[0];
  assert.equal(link.find("sidebar-viewers"), null);
  const image = link.find("sidebar-avatar-image");
  assert.equal(image.src, "/channels/a/media/avatar");
  let removed = false;
  image.remove = () => { removed = true; };
  image.fire("error");
  assert.equal(removed, true);
});

test("頁面沒有側欄或播放器時不做任何事", () => {
  assert.equal(initSidebar(undefined), null);
  assert.equal(initSidebar({ getElementById: () => null }), null);
  assert.equal(initWatchUi(undefined), null);
  assert.equal(initWatchUi({ getElementById: () => null }), null);
});

test("觀看人數同步：一開始就複製，來源改變時更新，相同內容不重寫", () => {
  const source = { textContent: "—" };
  let writes = 0;
  let text = "";
  const target = { get textContent() { return text; }, set textContent(value) { text = value; writes += 1; } };
  let notify;
  class Observer { constructor(callback) { notify = callback; } observe(node, options) { this.node = node; this.options = options; } }
  const observer = mirrorText(source, target, Observer);
  assert.equal(observer.node, source);
  assert.deepEqual([text, writes], ["—", 1]);
  notify();
  assert.equal(writes, 1);
  source.textContent = "12";
  notify();
  assert.deepEqual([text, writes], ["12", 2]);
  assert.equal(mirrorText(null, target, Observer), null);
});

test("開關名稱：aria-label 跟著按鈕文字，內容相同不重寫，文字空白時保留原本名稱", () => {
  const attributes = new Map([["aria-label", "彈幕"]]);
  let writes = 0;
  const button = {
    textContent: "彈幕：開",
    getAttribute: (name) => attributes.get(name) ?? null,
    setAttribute: (name, value) => { attributes.set(name, value); writes += 1; },
  };
  let notify;
  class Observer { constructor(callback) { notify = callback; } observe(node, options) { this.node = node; this.options = options; } }
  const observer = mirrorLabel(button, Observer);
  assert.equal(observer.node, button);
  assert.equal(observer.options.attributes, undefined, "不監看屬性，寫入 aria-label 不會再觸發自己");
  assert.deepEqual([attributes.get("aria-label"), writes], ["彈幕：開", 1]);
  notify();
  assert.equal(writes, 1);
  button.textContent = " 彈幕：關 ";
  notify();
  assert.deepEqual([attributes.get("aria-label"), writes], ["彈幕：關", 2]);
  button.textContent = "";
  notify();
  assert.deepEqual([attributes.get("aria-label"), writes], ["彈幕：關", 2]);
  assert.equal(mirrorLabel(null, Observer), null);
});

test("浮動控制列：滑鼠停住一段時間後淡出，移動或離開時恢復，只有一個計時器", () => {
  const saved = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
  const timers = new Map();
  let next = 0;
  globalThis.setTimeout = (callback, delay) => { const id = ++next; timers.set(id, { callback, delay }); return id; };
  globalThis.clearTimeout = (id) => { timers.delete(id); };
  try {
    const root = new FakeElement();
    new IdleControls(root);
    root.fire("pointermove");
    root.fire("pointermove");
    assert.equal(timers.size, 1);
    const [[id, timer]] = [...timers];
    assert.equal(timer.delay, IDLE_DELAY_MS);
    timers.delete(id);
    timer.callback();
    assert.equal(root.classes.has("is-idle"), true);
    root.fire("pointermove");
    assert.equal(root.classes.has("is-idle"), false);
    root.fire("pointerleave");
    assert.equal(timers.size, 0);
  } finally {
    Object.assign(globalThis, saved);
  }
});

test("選單：按外面或 Esc 收起；Esc 用掉後不會再觸發劇場模式；沒有開著的選單時不攔截按鍵", async () => {
  const source = await readFile(new URL("../static/js/shell.js", import.meta.url), "utf8");
  const listeners = {};
  let menus = [];
  const document = {
    activeElement: null,
    addEventListener: (name, handler) => { listeners[name] = handler; },
    querySelectorAll: () => menus.filter((menu) => menu.open),
  };
  runInNewContext(source, { document });
  const inside = {};
  let focused = 0;
  const summary = { focus: () => { focused += 1; } };
  const menu = { open: true, contains: (node) => node === inside || node === summary, querySelector: () => summary };
  menus = [menu];
  listeners.pointerdown({ target: inside });
  assert.equal(menu.open, true, "按選單裡面不收起");
  listeners.pointerdown({ target: {} });
  assert.equal(menu.open, false);

  const press = (key, defaultPrevented = false) => {
    const event = { key, defaultPrevented, preventDefault() { event.defaultPrevented = true; } };
    listeners.keydown(event);
    return event.defaultPrevented;
  };
  assert.equal(press("Escape"), false, "沒有開著的選單");
  menu.open = true;
  document.activeElement = inside;
  assert.equal(press("Enter"), false);
  assert.equal(menu.open, true);
  assert.equal(press("Escape"), true);
  assert.deepEqual([menu.open, focused], [false, 1], "焦點移回按鈕");
  menu.open = true;
  document.activeElement = summary;
  press("Escape");
  assert.equal(focused, 1, "焦點已在按鈕上就不重設");
  menu.open = true;
  assert.equal(press("Escape", true), true);
  assert.equal(menu.open, true, "別的元件已處理的 Esc 不再收起選單");
});

test("sidebar.js、watch-ui.js 用到的 id 都在 template", async () => {
  const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");
  const markup = `${await read("templates/watch.html")}\n${await read("templates/_sidebar.html")}`;
  for (const script of ["sidebar", "watch-ui"]) {
    const ids = [...(await read(`static/js/${script}.js`)).matchAll(/getElementById(?:\?\.)?\("([^"]+)"\)/g)].map((match) => match[1]);
    assert.ok(ids.length > 0, script);
    for (const id of ids) assert.ok(markup.includes(`id="${id}"`), `${script}.js 的 ${id}`);
  }
});
