// 觀看頁版面（WATCH-LAYOUT.md，#110）：聊天室的位置與收合、C 鍵。假的 DOM，不需要瀏覽器。
import test from "node:test";
import assert from "node:assert/strict";

import { CHAT_LABELS, COLLAPSE_KEYS, ChatDock, chatMode } from "../static/js/watch-layout.js";

class FakeClassList {
  constructor(owner) {
    this.owner = owner;
    this.set = new Set();
  }

  contains(name) {
    return this.set.has(name);
  }

  toggle(name, force) {
    const on = force ?? !this.set.has(name);
    if (on) this.set.add(name);
    else this.set.delete(name);
    return on;
  }
}

class FakeElement {
  constructor(id = "", tag = "div") {
    this.id = id;
    this.tagName = tag.toUpperCase();
    this.attributes = {};
    this.dataset = {};
    this.listeners = {};
    this.children = [];
    this.parentNode = null;
    this.hidden = false;
    this.title = "";
    this.value = "";
    this.classList = new FakeClassList(this);
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }

  getAttribute(name) {
    return this.attributes[name] ?? null;
  }

  addEventListener(type, listener) {
    (this.listeners[type] ??= []).push(listener);
  }

  dispatch(type, event = {}) {
    for (const listener of this.listeners[type] ?? []) listener({ type, target: this, preventDefault() {}, ...event });
  }

  append(child) {
    child.parentNode?.children.splice(child.parentNode.children.indexOf(child), 1);
    this.children.push(child);
    child.parentNode = this;
  }

  contains(node) {
    for (let current = node; current; current = current.parentNode) if (current === this) return true;
    return false;
  }

  closest() {
    return null;
  }

  focus() {
    this.owner.activeElement = this;
  }
}

function makeDom({ wide = true, storage = new Map(), throwing = false } = {}) {
  const doc = { activeElement: null, listeners: {} };
  doc.addEventListener = (type, listener) => (doc.listeners[type] ??= []).push(listener);
  const make = (id, tag) => Object.assign(new FakeElement(id, tag), { owner: doc });
  const page = make("watch-page", "main");
  const chat = make("watch-chat", "section");
  const textarea = make("content", "textarea");
  chat.append(textarea);
  page.append(chat);
  const collapseButton = make("chat-collapse", "button");
  const expandButton = make("chat-expand", "button");
  const wideQuery = { matches: wide, listeners: [], addEventListener(type, listener) { this.listeners.push(listener); } };
  const observers = [];
  const store = throwing
    ? { getItem() { throw new Error("denied"); }, setItem() { throw new Error("full"); } }
    : { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) };
  const dock = new ChatDock({
    doc, page, chat, collapseButton, expandButton, storage: store, wideQuery,
    observe: (target, callback) => observers.push({ target, callback }),
  });
  const key = (event) => {
    const full = { key: "c", target: doc.activeElement ?? page, defaultPrevented: false, prevented: 0, ...event };
    full.preventDefault = () => { full.prevented += 1; };
    for (const listener of doc.listeners.keydown ?? []) listener(full);
    return full;
  };
  const resize = (matches) => {
    wideQuery.matches = matches;
    wideQuery.listeners.forEach((listener) => listener());
  };
  const theater = (on) => {
    page.classList.toggle("theater-mode", on);
    observers.forEach(({ callback }) => callback());
  };
  return { doc, page, chat, textarea, collapseButton, expandButton, dock, storage, key, resize, theater, observers };
}

test("版面門檻：1200px 以上固定在右側、以下上下排列；全螢幕與寬版劇場模式疊在播放器上", () => {
  assert.equal(chatMode({ wide: true }), "docked");
  assert.equal(chatMode({ wide: false }), "stacked");
  assert.equal(chatMode({ wide: true, theater: true }), "overlay");
  assert.equal(chatMode({ wide: false, theater: true }), "stacked", "窄版劇場模式維持影片在上、聊天在下");
  assert.equal(chatMode({ wide: false, fullscreen: true }), "overlay");
  assert.equal(chatMode({ wide: true, theater: true, fullscreen: true }), "overlay");
  assert.equal(chatMode(), "stacked");
});

test("寬版：右上角收起、影片旁的把手展開；狀態寫在 #watch-page，按鈕的 aria 跟著變", () => {
  const { dock, page, collapseButton, expandButton, storage } = makeDom();
  assert.equal(page.dataset.chat, "docked");
  assert.equal(page.dataset.chatCollapsed, "false");
  assert.equal(collapseButton.hidden, false);
  assert.equal(expandButton.hidden, true);
  assert.equal(collapseButton.attributes["aria-expanded"], "true");
  assert.equal(collapseButton.attributes["aria-label"], CHAT_LABELS.collapse.label);
  collapseButton.dispatch("click");
  assert.equal(page.dataset.chatCollapsed, "true");
  assert.equal(collapseButton.hidden, true);
  assert.equal(expandButton.hidden, false);
  assert.equal(expandButton.attributes["aria-expanded"], "false");
  assert.equal(storage.get(COLLAPSE_KEYS.docked), "collapsed", "偏好存在 localStorage");
  expandButton.dispatch("click");
  assert.equal(page.dataset.chatCollapsed, "false");
  assert.equal(storage.get(COLLAPSE_KEYS.docked), "expanded");
  assert.equal(dock.isCollapsed, false);
});

test("收起的偏好：重新載入沿用；寬版與疊加各自記；storage 不能用時照常運作", () => {
  const storage = new Map([[COLLAPSE_KEYS.docked, "collapsed"]]);
  const { page, theater } = makeDom({ storage });
  assert.equal(page.dataset.chatCollapsed, "true", "沿用上次的選擇");
  theater(true);
  assert.equal(page.dataset.chat, "overlay");
  assert.equal(page.dataset.chatCollapsed, "false", "疊加模式有自己的偏好");
  theater(false);
  assert.equal(page.dataset.chatCollapsed, "true");
  const broken = makeDom({ throwing: true });
  assert.equal(broken.page.dataset.chatCollapsed, "false");
  broken.collapseButton.dispatch("click");
  assert.equal(broken.page.dataset.chatCollapsed, "true", "寫不進去也照樣收起");
});

test("窄版上下排列：不能收起、兩個按鈕都藏起來；視窗變寬時恢復", () => {
  const { page, collapseButton, expandButton, dock, resize, key } = makeDom({ wide: false });
  assert.equal(page.dataset.chat, "stacked");
  assert.equal(collapseButton.hidden, true);
  assert.equal(expandButton.hidden, true);
  assert.equal(dock.setCollapsed(true), false);
  assert.equal(key().prevented, 0, "C 鍵在上下排列時不動作");
  resize(true);
  assert.equal(page.dataset.chat, "docked");
  assert.equal(collapseButton.hidden, false);
});

test("C 鍵切換收合；在輸入框打字、按著 Ctrl／Alt／Meta、輸入法組字或長按時不觸發", () => {
  const { page, textarea, key, doc } = makeDom();
  const first = key();
  assert.equal(first.prevented, 1);
  assert.equal(page.dataset.chatCollapsed, "true");
  key({ key: "C" });
  assert.equal(page.dataset.chatCollapsed, "false", "大寫也可以");
  doc.activeElement = textarea;
  textarea.closest = (selector) => (selector.includes("textarea") ? textarea : null);
  const typing = key({ target: textarea });
  assert.equal(typing.prevented, 0);
  assert.equal(page.dataset.chatCollapsed, "false", "在聊天室打 c 只是輸入文字");
  doc.activeElement = null;
  for (const extra of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }, { isComposing: true }, { repeat: true },
    { defaultPrevented: true }, { key: "x" }]) {
    key(extra);
    assert.equal(page.dataset.chatCollapsed, "false", JSON.stringify(extra));
  }
});

test("收起時焦點不留在看不到的聊天室：移到「展開」；按「展開」後回到「收起」", () => {
  const { textarea, doc, dock, collapseButton, expandButton } = makeDom();
  doc.activeElement = textarea;
  dock.setCollapsed(true);
  assert.equal(doc.activeElement, expandButton);
  expandButton.dispatch("click");
  assert.equal(doc.activeElement, collapseButton);
});
