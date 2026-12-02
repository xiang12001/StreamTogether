// 觀看頁版面（WATCH-LAYOUT.md，#110）：聊天室的位置與收合、C 鍵。假的 DOM，不需要瀏覽器。
import test from "node:test";
import assert from "node:assert/strict";

import {
  CHAT_LABELS, COLLAPSE_KEYS, ChatDock, GIFT_TOAST_MS, GiftPopover, chatMode, readingPosition, restoreReading,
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
    this.owner?.moved?.(child);
  }

  insertBefore(child, before) {
    child.parentNode?.children.splice(child.parentNode.children.indexOf(child), 1);
    this.children.splice(this.children.indexOf(before), 0, child);
    child.parentNode = this;
    this.owner?.moved?.(child);
  }

  get nextSibling() {
    const siblings = this.parentNode?.children ?? [];
    return siblings[siblings.indexOf(this) + 1] ?? null;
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

  // 只支援 ".class"、"#id"、標籤名稱與逗號分隔，夠這些測試用。
  matches(selector) {
    return selector.split(",").map((part) => part.trim()).some((part) => (part.startsWith("#")
      ? this.id === part.slice(1)
      : part.startsWith(".") ? this.classList.contains(part.slice(1)) : this.tagName === part.toUpperCase()));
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

function makeDom({ wide = true, small = false, storage = new Map(), throwing = false } = {}) {
  const doc = { activeElement: null, listeners: {}, fullscreenElement: null };
  doc.addEventListener = (type, listener) => (doc.listeners[type] ??= []).push(listener);
  const make = (id, tag) => Object.assign(new FakeElement(id, tag), { owner: doc });
  const page = make("watch-page", "main");
  const player = make("watch-player", "section");
  const chat = make("watch-chat", "section");
  const conversation = make("", "section");
  conversation.classList.toggle("conversation", true);
  Object.assign(conversation, { scrollTop: 0, scrollHeight: 1000, clientHeight: 300 });
  const textarea = make("content", "textarea");
  Object.assign(textarea, { selectionStart: 0, selectionEnd: 0, selections: [] });
  textarea.setSelectionRange = (start, end) => textarea.selections.push([start, end]);
  chat.append(conversation);
  chat.append(textarea);
  const details = make("", "div");
  page.append(player);
  page.append(chat);
  page.append(details);
  // 瀏覽器移動節點時捲動位置歸零、焦點離開：假的 DOM 也照做，才測得出有沒有還原。
  doc.moved = (node) => {
    if (node !== chat) return;
    conversation.scrollTop = 0;
    if (chat.contains(doc.activeElement)) doc.activeElement = null;
  };
  const frames = [];
  const timers = [];
  const collapseButton = make("chat-collapse", "button");
  const expandButton = make("chat-expand", "button");
  const wideQuery = { matches: wide, listeners: [], addEventListener(type, listener) { this.listeners.push(listener); } };
  const observers = [];
  const sizeObservers = [];
  const store = throwing
    ? { getItem() { throw new Error("denied"); }, setItem() { throw new Error("full"); } }
    : { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) };
  const dock = new ChatDock({
    doc, page, chat, player, collapseButton, expandButton, storage: store, wideQuery,
    smallQuery: { matches: small }, requestFrame: (callback) => frames.push(callback),
    later: (callback, ms) => timers.push({ callback, ms }),
    observe: (target, callback) => observers.push({ target, callback }),
    observeSize: (target, callback) => sizeObservers.push({ target, callback }),
  });
  const fullscreen = (element) => {
    doc.fullscreenElement = element;
    (doc.listeners.fullscreenchange ?? []).forEach((listener) => listener());
  };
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
  return {
    doc, page, chat, textarea, collapseButton, expandButton, dock, storage, key, resize, theater, observers,
    player, conversation, details, fullscreen, frames, timers, make, sizeObservers,
  };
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

// ===== 劇場模式與全螢幕 =====

test("全螢幕：聊天室節點移進播放器、離開時放回原位；輸入中的文字、焦點、游標與捲動位置都保留", () => {
  const { dock, chat, player, page, details, conversation, textarea, doc, fullscreen, frames } = makeDom();
  textarea.value = "打到一半的話";
  textarea.focus();
  Object.assign(textarea, { selectionStart: 3, selectionEnd: 5 });
  conversation.scrollTop = 120;
  conversation.dispatch("scroll");
  fullscreen(player);
  assert.equal(chat.parentNode, player, "移進播放器（同一個節點）");
  assert.equal(page.dataset.chat, "overlay");
  assert.equal(textarea.value, "打到一半的話");
  assert.equal(doc.activeElement, textarea, "焦點回到輸入框");
  assert.deepEqual(textarea.selections.at(-1), [3, 5], "游標位置不變");
  assert.equal(conversation.scrollTop, 120, "捲動位置不變");
  conversation.scrollTop = 0;
  frames.at(-1)();
  assert.equal(conversation.scrollTop, 120, "新版面套用後再還原一次");
  fullscreen(null);
  assert.equal(chat.parentNode, page);
  assert.equal(chat.nextSibling, details, "放回原本的位置");
  assert.equal(page.dataset.chat, "docked");
  assert.equal(textarea.value, "打到一半的話");
  assert.equal(conversation.scrollTop, 120);
  assert.equal(dock.mode, "docked");
});

test("進出全螢幕的過渡版面讓捲動位置跑掉：改用版面穩定時記下的位置", () => {
  const { conversation, player, doc, fullscreen, timers } = makeDom();
  conversation.scrollTop = 120;
  conversation.dispatch("scroll");
  // 瀏覽器先用過渡中的版面排一次（聊天室還沒移動），捲動位置跟著跑掉，之後才觸發 fullscreenchange。
  doc.fullscreenElement = player;
  conversation.scrollTop = 170;
  conversation.dispatch("scroll");
  fullscreen(player);
  assert.equal(conversation.scrollTop, 120);
  conversation.scrollTop = 200;
  conversation.dispatch("scroll");
  doc.fullscreenElement = null;
  conversation.scrollTop = 260;
  conversation.dispatch("scroll");
  fullscreen(null);
  assert.equal(conversation.scrollTop, 200, "離開全螢幕時回到全螢幕裡最後看的位置");
  conversation.scrollTop = 0;
  assert.equal(timers.at(-1).ms > 0, true);
  timers.at(-1).callback();
  assert.equal(conversation.scrollTop, 200, "全螢幕切換完畢後再還原一次");
});

test("版面寬度變了、訊息重新換行：同一則訊息（以 id 認，重畫後的新節點也算）回到同一個高度", () => {
  const { conversation, player, fullscreen, make } = makeDom();
  conversation.getBoundingClientRect = () => ({ top: 100, bottom: 400 });
  // 每則訊息在捲動內容裡的位置 y 與高度 h；畫面上的位置 = 捲動區頂端 + y − scrollTop。
  const render = (height) => {
    conversation.children = [];
    for (let index = 0; index < 20; index += 1) {
      const item = make("", "li");
      item.dataset.messageId = String(index + 1);
      item.getBoundingClientRect = () => ({
        top: 100 + index * height - conversation.scrollTop,
        bottom: 100 + (index + 1) * height - conversation.scrollTop,
      });
      conversation.append(item);
    }
  };
  render(50);
  conversation.scrollTop = 120;
  conversation.dispatch("scroll");
  const before = readingPosition(conversation);
  assert.deepEqual([before.key, before.offset], ["message:3", -20], "最上面看得到的是第 3 則，露出下面 30px");
  // 全螢幕的聊天欄比較寬：每則變矮，而且 chat.js 重畫成新的節點。
  render(30);
  fullscreen(player);
  const after = readingPosition(conversation);
  assert.deepEqual([after.key, after.offset], ["message:3", -20]);
  assert.equal(conversation.scrollTop, 80);
  restoreReading(conversation, { ...before, key: "message:999" });
  assert.equal(conversation.scrollTop, 120, "找不到那則訊息（已被清掉）時退回原本的 scrollTop");
});

test("聊天室大小變了（劇場模式、收起、縮放視窗）：回到原本看的位置；還沒捲動過就維持在最下面", () => {
  const { conversation, sizeObservers, doc, player } = makeDom();
  assert.equal(sizeObservers.length, 1);
  assert.equal(sizeObservers[0].target, conversation);
  const resized = () => sizeObservers[0].callback();
  // 寬視窗時內容放得下、從沒捲動過；視窗變矮後內容超出：維持在最下面（看得到最新的訊息）。
  resized();
  assert.equal(conversation.scrollTop, conversation.scrollHeight);
  // 往上捲到中間看舊訊息後，欄位大小改變、瀏覽器讓捲動位置跑掉：回到原本的位置。
  conversation.scrollTop = 120;
  conversation.dispatch("scroll");
  conversation.scrollTop = 160;
  resized();
  assert.equal(conversation.scrollTop, 120);
  // 進出全螢幕的過渡中（聊天室還沒移動）不動，交給移動節點時還原。
  doc.fullscreenElement = player;
  conversation.scrollTop = 175;
  resized();
  assert.equal(conversation.scrollTop, 175);
});

test("全螢幕：原本在最下面時移動後也捲到最下面（新訊息照常跟著捲動）", () => {
  const { conversation, player, fullscreen } = makeDom();
  conversation.scrollTop = 1000 - 300 - 20;
  conversation.dispatch("scroll");
  fullscreen(player);
  assert.equal(conversation.scrollTop, conversation.scrollHeight);
});

test("別的元素全螢幕（分享視窗的 QR、影片本身）不算播放器全螢幕：聊天室不動", () => {
  const { chat, page, fullscreen } = makeDom();
  fullscreen(new FakeElement("share-fullscreen"));
  assert.equal(chat.parentNode, page);
  assert.equal(page.dataset.chat, "docked");
});

test("全螢幕與寬版劇場模式：C 鍵收起或展開疊加的聊天欄；在聊天室打字時不觸發；偏好和固定在右側分開記", () => {
  const { page, player, textarea, key, fullscreen, storage, doc, theater } = makeDom();
  fullscreen(player);
  assert.equal(page.dataset.chatCollapsed, "false");
  key();
  assert.equal(page.dataset.chatCollapsed, "true");
  assert.equal(storage.get(COLLAPSE_KEYS.overlay), "collapsed");
  assert.equal(storage.get(COLLAPSE_KEYS.docked), undefined);
  key();
  doc.activeElement = textarea;
  textarea.closest = (selector) => (selector.includes("textarea") ? textarea : null);
  key({ target: textarea });
  assert.equal(page.dataset.chatCollapsed, "false", "打字時的 c 不觸發");
  fullscreen(null);
  theater(true);
  assert.equal(page.dataset.chat, "overlay", "寬版劇場模式也是疊加");
});

test("小螢幕全螢幕：疊加的聊天欄預設收起；使用者展開過就照他的選擇", () => {
  const small = makeDom({ small: true });
  small.fullscreen(small.player);
  assert.equal(small.page.dataset.chatCollapsed, "true");
  const chosen = makeDom({ small: true, storage: new Map([[COLLAPSE_KEYS.overlay, "expanded"]]) });
  chosen.fullscreen(chosen.player);
  assert.equal(chosen.page.dataset.chatCollapsed, "false");
});

test("收起時焦點不留在看不到的聊天室：移到「展開」；按「展開」後回到「收起」", () => {
  const { textarea, doc, dock, collapseButton, expandButton } = makeDom();
  doc.activeElement = textarea;
  dock.setCollapsed(true);
  assert.equal(doc.activeElement, expandButton);
  expandButton.dispatch("click");
  assert.equal(doc.activeElement, collapseButton);
});
