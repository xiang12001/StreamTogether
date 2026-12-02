/** 質感主題（PREMIUM-THEME.md）的前端行為：禮物名稱卡的金額。使用假的 DOM 與計時器，不開啟瀏覽器。 */
import assert from "node:assert/strict";
import test from "node:test";

import { GiftAlerts } from "../static/js/gifts.js";

function node(tag = "div") {
  const element = {
    tagName: tag.toUpperCase(), className: "", textContent: "", hidden: false, style: {}, children: [], parent: null,
    append(...children) {
      for (const child of children) { child.parent = this; this.children.push(child); }
    },
    replaceChildren(...children) {
      for (const child of this.children) child.parent = null;
      this.children = [];
      this.append(...children);
    },
  };
  Object.defineProperty(element, "innerHTML", { set() { throw new Error("使用者文字不可交給 HTML parser"); } });
  return element;
}

function withFakeDom(body) {
  const saved = ["document", "setTimeout", "clearTimeout"].map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
  const install = (name, value) => Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  install("document", { createElement: node });
  install("setTimeout", () => 1);
  install("clearTimeout", () => {});
  try {
    return body();
  } finally {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  }
}

const giftEvent = (gift, extra = {}) => ({ id: 1, stream_id: "stream-one", sender: "觀眾小美", gift, ...extra });

test("禮物名稱卡：金額是第四個節點（前三個的順序不變），以 textContent 寫「・NT$金額」", () => withFakeDom(() => {
  const layer = node();
  const alerts = new GiftAlerts(layer);
  assert.equal(alerts.show(giftEvent({ code: "crown", name: "皇冠", emoji: "👑", price: 500 })), "shown");
  const [emoji, body] = layer.children[0].children;
  assert.equal(emoji.textContent, "👑");
  assert.deepEqual(body.children.map((child) => child.className),
    ["gift-alert-sender", "gift-alert-action", "gift-alert-count", "gift-alert-price"]);
  const price = body.children[3];
  assert.equal(price.hidden, false);
  assert.equal(price.textContent, "・NT$500");
  assert.equal(body.children[1].textContent, "送了 皇冠", "禮物名稱的文字不變");
}));

test("禮物名稱卡：價格不明時不顯示金額", () => withFakeDom(() => {
  for (const price of [undefined, 0, -5, "500", 1.5]) {
    const layer = node();
    new GiftAlerts(layer).show(giftEvent({ code: "rose", name: "玫瑰", emoji: "🌹", price }));
    const price_ = layer.children[0].children[1].children[3];
    assert.equal(price_.hidden, true, String(price));
    assert.equal(price_.textContent, "");
  }
}));

// ===== 分類封面：精選直播的封面背景與主播後台的封面小圖 =====
const { LiveCard } = await import("../static/js/home.js");
const { CategoryControl, CategoryCoverPicker } = await import("../static/js/stream-category.js");
const { STREAM_CATEGORIES } = await import("../static/js/stream-categories.js");

function fakeElement(tag = "div") {
  const classes = new Set();
  const attributes = new Map();
  const listeners = new Map();
  const element = {
    tagName: tag.toUpperCase(), textContent: "", hidden: false, disabled: false, value: "", dataset: {}, children: [],
    classes, attributes, listeners,
    classList: { add: (name) => classes.add(name), toggle: (name, active) => (active ? classes.add(name) : classes.delete(name), active) },
    setAttribute(name, value) { attributes.set(name, String(value)); },
    getAttribute(name) { return attributes.has(name) ? attributes.get(name) : null; },
    removeAttribute(name) { attributes.delete(name); },
    addEventListener(name, listener) { if (!listeners.has(name)) listeners.set(name, []); listeners.get(name).push(listener); },
    dispatchEvent(event) { for (const listener of listeners.get(event.type) || []) listener(event); return true; },
    append(...nodes) { this.children.push(...nodes); },
  };
  Object.defineProperty(element, "innerHTML", { set() { throw new Error("不可交給 HTML parser"); } });
  return element;
}

function withTimers(body) {
  const saved = [globalThis.setTimeout, globalThis.clearTimeout];
  globalThis.setTimeout = () => 1;
  globalThis.clearTimeout = () => {};
  try { return body(); } finally { [globalThis.setTimeout, globalThis.clearTimeout] = saved; }
}

test("精選直播：直播中標上這一場的分類（封面背景由 CSS 決定）；沒開播或不認得的分類時拿掉", () => withTimers(() => {
  const names = ["card", "badge", "preview", "thumb", "dot", "heading", "meta", "host", "viewers", "uptime", "summary"];
  const elements = Object.fromEntries(names.map((name) => [name, fakeElement()]));
  elements.thumb.hidden = true;
  const card = new LiveCard(elements, { now: () => 0 });
  card.render({ live: true, title: "週三夜晚", host_name: "主播", viewers: 3, elapsed_ms: 0, category: "singing" });
  assert.equal(elements.preview.dataset.category, "singing");
  card.render({ live: true, title: "", host_name: "主播", viewers: 3, elapsed_ms: 0, category: "<b>x</b>" });
  assert.equal("category" in elements.preview.dataset, false);
  card.render({ live: true, title: "", host_name: "主播", viewers: 3, elapsed_ms: 0, category: "gaming" });
  card.render({ live: false });
  assert.equal("category" in elements.preview.dataset, false);
  // 沒有預覽框（舊版面或測試）時不出錯。
  delete elements.preview;
  assert.doesNotThrow(() => card.render({ live: true, category: "singing" }));
}));

function studioCategory({ live = null, server = null, send } = {}) {
  const doc = { createElement: (tag) => fakeElement(tag) };
  const field = fakeElement();
  const select = fakeElement("select");
  select.value = "chatting";
  select.closest = (selector) => (selector === ".stream-category-field" ? field : null);
  const status = fakeElement();
  const covers = fakeElement();
  covers.hidden = true;
  const control = new CategoryControl({ select, status }, { send: send || (async () => ({ changed: true })) });
  control.picker = new CategoryCoverPicker(covers, select, { doc });
  const host = { socket: {}, live: () => live, serverCategory: () => server, busy: () => false };
  control.attach(host);
  const inputs = Object.fromEntries(covers.children.map((option) => [option.dataset.category, option.children[0]]));
  const choose = (code) => { inputs[code].checked = true; for (const listener of inputs[code].listeners.get("change")) listener({ type: "change" }); };
  return { control, select, status, covers, field, host, inputs, choose, setLive: (value) => { live = value; }, setServer: (value) => { server = value; } };
}

test("主播後台的封面小圖：六個 radio（同一個 name），名稱以 textContent 寫入；select 留在 DOM 裡並同步", () => {
  const { covers, field, inputs, select } = studioCategory();
  assert.equal(covers.hidden, false, "JavaScript 載入後才顯示封面小圖");
  assert.ok(field.classes.has("has-cover-picker"), "畫面上改用封面小圖，select 由 CSS 隱藏");
  assert.deepEqual(covers.children.map((option) => option.dataset.category), STREAM_CATEGORIES.map((category) => category.code));
  for (const [index, option] of covers.children.entries()) {
    const [input, thumb] = option.children;
    assert.equal(option.className, "category-cover-option");
    assert.equal(input.type, "radio");
    assert.equal(input.name, "stream-category-cover");
    assert.equal(input.value, STREAM_CATEGORIES[index].code);
    assert.equal(thumb.className, "category-cover-thumb");
    assert.equal(thumb.textContent, STREAM_CATEGORIES[index].label);
  }
  assert.equal(select.value, "chatting");
  assert.deepEqual(Object.entries(inputs).filter(([, input]) => input.checked).map(([code]) => code), ["chatting"]);
});

test("主播後台的封面小圖：開播前點封面改 select 並送出 change（只記下，不送伺服器）", async () => {
  const sent = [];
  const { choose, select, inputs } = studioCategory({ send: async (...args) => { sent.push(args); return { changed: true }; } });
  const changes = [];
  select.addEventListener("change", () => changes.push(select.value));
  choose("singing");
  await Promise.resolve();
  assert.equal(select.value, "singing");
  assert.deepEqual(changes, ["singing"]);
  assert.equal(sent.length, 0, "開播前不送 broadcast:category");
  assert.equal(inputs.singing.checked, true);
  assert.equal(inputs.chatting.checked, false);
});

test("主播後台的封面小圖：直播中點封面送 broadcast:category；失敗時 select 與封面都換回伺服器的分類", async () => {
  let fail = false;
  const sent = [];
  const studio = studioCategory({ live: "stream-1", server: "chatting", send: async (_socket, event, payload) => {
    sent.push([event, payload]);
    if (fail) throw new Error("太頻繁，請稍後再試。");
    return { changed: true };
  } });
  studio.choose("gaming");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(sent.at(-1), ["broadcast:category", { stream_id: "stream-1", category: "gaming" }]);
  assert.equal(studio.inputs.gaming.checked, true);
  fail = true;
  studio.choose("learning");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(studio.select.value, "chatting", "失敗時換回伺服器目前的分類");
  assert.equal(studio.inputs.chatting.checked, true);
  assert.equal(studio.inputs.learning.checked, false);
  assert.equal(studio.status.textContent, "太頻繁，請稍後再試。");
});

test("主播後台的封面小圖：伺服器改了分類時封面跟著換；忙碌時標 aria-disabled、選擇不採用，焦點不會跑掉", () => {
  const studio = studioCategory({ live: "stream-1", server: "chatting" });
  studio.setServer("instrument");
  studio.control.sync();
  assert.equal(studio.select.value, "instrument");
  assert.equal(studio.inputs.instrument.checked, true);
  studio.host.busy = () => true;
  studio.control.render();
  assert.equal(studio.covers.attributes.get("aria-disabled"), "true");
  assert.ok(Object.values(studio.inputs).every((input) => input.attributes.get("aria-disabled") === "true"));
  assert.ok(Object.values(studio.inputs).every((input) => input.disabled === false), "不用 disabled，鍵盤焦點留在原地");
  const changes = [];
  studio.select.addEventListener("change", () => changes.push(studio.select.value));
  studio.choose("other");
  assert.deepEqual(changes, []);
  assert.equal(studio.select.value, "instrument");
  assert.equal(studio.inputs.other.checked, false, "忙碌時點到的封面換回目前的分類");
  studio.host.busy = () => false;
  studio.control.render();
  assert.equal(studio.covers.attributes.get("aria-disabled"), "false");
});
