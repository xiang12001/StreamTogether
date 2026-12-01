// 觀看頁版面（WATCH-LAYOUT.md，#110）：聊天室的位置與收合、C 鍵。假的 DOM，不需要瀏覽器。
import test from "node:test";
import assert from "node:assert/strict";

import {
  CHAT_LABELS, COLLAPSE_KEYS, ChatDock, GIFT_TOAST_MS, GiftPopover, chatMode,
} from "../static/js/watch-layout.js";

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

  // 只支援 ".class"、"#id" 與逗號分隔，夠這些測試用。
  matches(selector) {
    return selector.split(",").map((part) => part.trim()).some((part) => (part.startsWith("#")
      ? this.id === part.slice(1) : part.startsWith(".") && this.classList.contains(part.slice(1))));
  }

  querySelectorAll(selector) {
    const found = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (child.matches(selector)) found.push(child);
        walk(child);
      }
    };
    walk(this);
    return found;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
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

// ===== 送禮彈出選單 =====

function makeGifts({ balance = 300, collapsed = false } = {}) {
  const dom = makeDom({ storage: new Map(collapsed ? [[COLLAPSE_KEYS.docked, "collapsed"]] : []) });
  const { doc, chat, dock, page } = dom;
  const make = (id, tag) => Object.assign(new FakeElement(id, tag), { owner: doc });
  const form = make("chat-form", "form");
  form.getBoundingClientRect = () => ({ top: 820, bottom: 900 });
  chat.getBoundingClientRect = () => ({ top: 64, bottom: 900 });
  chat.append(form);
  const toggle = make("gift-toggle", "button");
  form.append(toggle);
  const popover = make("gift-panel", "section");
  popover.hidden = true;
  const styles = {};
  popover.style = { setProperty: (name, value) => { styles[name] = value; } };
  popover.scrolled = 0;
  popover.scrollIntoView = () => { popover.scrolled += 1; };
  chat.append(popover);
  const bar = make("gift-bar", "div");
  popover.append(bar);
  // 和 watch.js 的 renderGiftButtons 相同：每個按鈕自己綁 click，餘額不足的 disabled。
  const sentCodes = [];
  const catalog = [["rose", "玫瑰", 10], ["cake", "蛋糕", 50], ["rocket", "火箭", 200], ["crown", "皇冠", 500]];
  const buttons = catalog.map(([code, name, price]) => {
    const button = make(`gift-${code}`, "button");
    button.classList.toggle("gift-button", true);
    button.dataset.gift = code;
    const label = make("", "span");
    label.classList.toggle("gift-button-label", true);
    label.textContent = `${name}・NT$${price}`;
    button.append(label);
    button.disabled = balance < price;
    button.addEventListener("click", () => sentCodes.push(code));
    bar.append(button);
    return button;
  });
  const message = make("gift-message", "input");
  popover.append(message);
  const closeButton = make("gift-close", "button");
  popover.append(closeButton);
  const toast = make("gift-toast", "p");
  toast.hidden = true;
  toast.style = { setProperty() {} };
  chat.append(toast);
  const infoButton = make("gift-open", "button");
  page.append(infoButton);
  doc.getElementById = (id) => (id === "gift-message" ? message : null);
  const timers = [];
  const gifts = new GiftPopover({
    doc, popover, chat, dock, toast, closeButton, openers: [toggle, infoButton],
    setTimeout: (callback, ms) => timers.push({ callback, ms }), clearTimeout() {},
  });
  const keydown = (key) => {
    const event = { key, target: doc.activeElement ?? page, defaultPrevented: false, prevented: 0, stopped: 0 };
    event.preventDefault = () => { event.prevented += 1; event.defaultPrevented = true; };
    event.stopPropagation = () => { event.stopped += 1; };
    for (const listener of doc.listeners.keydown ?? []) listener(event);
    return event;
  };
  const pointer = (target) => (doc.listeners.pointerdown ?? []).forEach((listener) => listener({ target }));
  return { ...dom, gifts, popover, toggle, infoButton, closeButton, toast, buttons, sentCodes, styles, timers, keydown, pointer, message };
}

test("送禮選單：🎁 打開在輸入框上方、焦點到第一個能送的禮物；資訊列的「送禮」打開同一個選單", () => {
  const { gifts, popover, toggle, infoButton, buttons, styles, doc } = makeGifts({ balance: 30 });
  toggle.dispatch("click");
  assert.equal(popover.hidden, false);
  assert.equal(toggle.attributes["aria-expanded"], "true");
  assert.equal(infoButton.attributes["aria-expanded"], "true", "兩個開關的狀態一致");
  assert.equal(styles["--gift-popover-bottom"], `${900 - 820 + 8}px`, "在輸入框上方");
  assert.equal(doc.activeElement, buttons[0], "第一個能送的禮物");
  toggle.dispatch("click");
  assert.equal(popover.hidden, true, "再按一次關閉");
  infoButton.dispatch("click");
  assert.equal(popover.hidden, false);
  assert.equal(gifts.isOpen, true);
});

test("送禮選單：餘額不足的禮物維持停用（由 watch.js 決定），按禮物呼叫原本的送禮處理", () => {
  const { toggle, buttons, sentCodes, doc } = makeGifts({ balance: 60 });
  toggle.dispatch("click");
  assert.deepEqual(buttons.map((button) => button.disabled), [false, false, true, true], "火箭、皇冠餘額不足");
  toggle.dispatch("click");
  toggle.dispatch("click");
  assert.deepEqual(buttons.map((button) => button.disabled), [false, false, true, true], "開關選單不改 disabled");
  buttons[1].dispatch("click");
  assert.deepEqual(sentCodes, ["cake"], "還是 watch.js 綁在同一個按鈕上的送禮");
  const poor = makeGifts({ balance: 5 });
  poor.toggle.dispatch("click");
  assert.equal(poor.doc.activeElement, poor.message, "都不能送時焦點到留言欄");
  assert.equal(doc.activeElement, buttons[0]);
});

test("送禮選單：按 Esc 關閉並把焦點還給開關，Esc 標成已處理（劇場模式不跟著關）；沒開時不攔 Esc", () => {
  const { popover, toggle, keydown, doc } = makeGifts();
  const idle = keydown("Escape");
  assert.equal(idle.prevented, 0, "選單沒開：Esc 照常給劇場模式");
  toggle.dispatch("click");
  const event = keydown("Escape");
  assert.equal(popover.hidden, true);
  assert.equal(event.prevented, 1);
  assert.equal(event.stopped, 1);
  assert.equal(doc.activeElement, toggle);
});

test("送禮選單：點外面關閉（焦點不搶）；點選單裡面或開關本身不算外面；「關閉」按鈕", () => {
  const { popover, toggle, buttons, pointer, page, closeButton } = makeGifts();
  toggle.dispatch("click");
  pointer(buttons[0]);
  assert.equal(popover.hidden, false);
  pointer(toggle);
  assert.equal(popover.hidden, false);
  pointer(page);
  assert.equal(popover.hidden, true);
  toggle.dispatch("click");
  closeButton.dispatch("click");
  assert.equal(popover.hidden, true);
});

test("送禮成功：選單關閉、顯示「已送出某某」，幾秒後消失", () => {
  const { gifts, toggle, popover, toast, timers } = makeGifts();
  toggle.dispatch("click");
  gifts.sent("crown");
  assert.equal(popover.hidden, true);
  assert.equal(toast.hidden, false);
  assert.equal(toast.textContent, "已送出皇冠！");
  assert.equal(timers.at(-1).ms, GIFT_TOAST_MS);
  timers.at(-1).callback();
  assert.equal(toast.hidden, true);
  gifts.sent("unknown");
  assert.equal(toast.textContent, "已送出禮物！");
});

test("聊天室收起時從資訊列打開：先展開聊天室，選單捲到看得到的地方", () => {
  const { infoButton, popover, page } = makeGifts({ collapsed: true });
  assert.equal(page.dataset.chatCollapsed, "true");
  infoButton.dispatch("click");
  assert.equal(page.dataset.chatCollapsed, "false");
  assert.equal(popover.hidden, false);
  assert.equal(popover.scrolled, 1);
});

test("收起時焦點不留在看不到的聊天室：移到「展開」；按「展開」後回到「收起」", () => {
  const { textarea, doc, dock, collapseButton, expandButton } = makeDom();
  doc.activeElement = textarea;
  dock.setCollapsed(true);
  assert.equal(doc.activeElement, expandButton);
  expandButton.dispatch("click");
  assert.equal(doc.activeElement, collapseButton);
});
