// 直播分類（#72）：分類清單與標籤、主播後台的選單、觀看頁標籤、首頁「瀏覽分類」、左側欄與精選直播卡片。全部用假的 DOM。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  DEFAULT_CATEGORY, STREAM_CATEGORIES, countByCategory, countText, fillCategoryTag, findCategory, normalizeCategory,
  orderCategories,
} from "../static/js/stream-categories.js";
import { CategoryControl, CategoryTag } from "../static/js/stream-category.js";
import { CategoryBrowser, channelStreams, singleRoomStreams } from "../static/js/category-browser.js";
import { SidebarList, channelItems, singleRoomItems } from "../static/js/sidebar.js";
import { LiveCard } from "../static/js/home.js";

class FakeNode {
  constructor(tagName, doc) {
    Object.assign(this, { tagName, ownerDocument: doc, childNodes: [], attributes: new Map(), dataset: {}, hidden: false,
      textContent: "", className: "", listeners: {}, parentNode: null });
  }

  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  removeAttribute(name) { this.attributes.delete(name); }
  addEventListener(name, callback) { this.listeners[name] = callback; }

  append(...nodes) {
    for (const node of nodes) {
      if (node.parentNode) node.parentNode.childNodes = node.parentNode.childNodes.filter((child) => child !== node);
      node.parentNode = this;
      this.childNodes.push(node);
    }
  }

  replaceChildren(...nodes) {
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = [];
    this.append(...nodes);
  }

  get classList() {
    const names = () => new Set(this.className.split(/\s+/).filter(Boolean));
    return {
      contains: (name) => names().has(name),
      toggle: (name, on) => { const set = names(); if (on) set.add(name); else set.delete(name); this.className = [...set].join(" "); },
    };
  }

  querySelector(selector) {
    const match = (node) => (selector.startsWith(".") ? node.classList.contains(selector.slice(1)) : node.tagName === selector);
    const queue = [...this.childNodes];
    while (queue.length) {
      const node = queue.shift();
      if (match(node)) return node;
      queue.push(...node.childNodes);
    }
    return null;
  }

  closest(tag) {
    for (let node = this.parentNode; node; node = node.parentNode) if (node.tagName === tag) return node;
    return null;
  }
}

function fakeDocument() {
  const doc = {
    createElement: (tag) => new FakeNode(tag, doc),
    createElementNS: (_ns, tag) => new FakeNode(tag, doc),
  };
  return doc;
}

const labelOf = (tag) => tag.childNodes.find((node) => node.tagName === "span")?.textContent;

test("分類清單：六個分類、預設聊天；不認得的代號一律當成沒有", () => {
  assert.deepEqual(STREAM_CATEGORIES.map((category) => category.code), ["singing", "instrument", "chatting", "gaming", "learning", "other"]);
  assert.deepEqual(STREAM_CATEGORIES.map((category) => category.label), ["唱歌", "樂器演奏", "聊天", "遊戲", "學習", "其他"]);
  assert.ok(STREAM_CATEGORIES.every((category) => category.icon.length > 0), "每個分類都有圖示");
  assert.equal(DEFAULT_CATEGORY, "chatting");
  for (const value of ["music", "", null, undefined, "__proto__", "constructor", 3]) assert.equal(normalizeCategory(value), null);
  assert.equal(findCategory("gaming").label, "遊戲");
});

test("計數與排序：只算直播中且分類認得的；有直播的排前面、多的在前，其餘照清單順序", () => {
  const counts = countByCategory([
    { live: true, category: "gaming" }, { live: true, category: "gaming" }, { live: true, category: "singing" },
    { live: false, category: "learning" }, { live: true, category: "music" }, null,
  ]);
  assert.equal(counts.get("gaming"), 2);
  assert.equal(counts.get("learning"), 0);
  assert.deepEqual(orderCategories(counts).map((category) => category.code),
    ["gaming", "singing", "instrument", "chatting", "learning", "other"]);
  assert.equal(countText(2), "2 個直播中");
  assert.equal(countText(0), "目前沒有直播");
});

test("標籤：圖示＋名稱；換分類時重畫；沒有分類時隱藏；伺服器先畫好的文字標籤會補上圖示", () => {
  const doc = fakeDocument();
  const tag = doc.createElement("span");
  assert.equal(fillCategoryTag(tag, "singing", doc), true);
  assert.equal(tag.hidden, false);
  assert.equal(tag.dataset.category, "singing");
  assert.equal(tag.childNodes[0].tagName, "svg");
  assert.equal(labelOf(tag), "唱歌");
  fillCategoryTag(tag, "learning", doc);
  assert.equal(labelOf(tag), "學習");
  assert.equal(fillCategoryTag(tag, "nope", doc), false);
  assert.equal(tag.hidden, true);
  assert.equal(tag.dataset.category, undefined);

  const server = doc.createElement("span");
  server.dataset.category = "gaming";
  const text = doc.createElement("span");
  text.textContent = "遊戲";
  server.append(text);
  fillCategoryTag(server, "gaming", doc);
  assert.equal(server.childNodes[0].tagName, "svg", "補上圖示");
});

function control({ live = "s1", server = "chatting", send } = {}) {
  const doc = fakeDocument();
  const select = doc.createElement("select");
  select.value = "chatting";
  const status = doc.createElement("p");
  const calls = [];
  const state = { live, server, busy: false };
  const item = new CategoryControl({ select, status }, {
    send: send || (async (_socket, event, payload) => { calls.push([event, payload]); return { ok: true, category: payload.category, changed: true }; }),
  });
  item.attach({ socket: {}, live: () => state.live, serverCategory: () => state.server, busy: () => state.busy });
  return { item, select, status, calls, state };
}

test("主播選單：預設聊天；開播前改選只跟著開播送出；直播中改選立即更新", async () => {
  const idle = control({ live: null });
  assert.deepEqual(idle.item.startPayload(), { category: "chatting" });
  idle.select.value = "singing";
  await idle.select.listeners.change();
  assert.deepEqual(idle.calls, [], "開播前不送事件");
  assert.deepEqual(idle.item.startPayload(), { category: "singing" });

  const live = control();
  live.select.value = "gaming";
  await live.select.listeners.change();
  assert.deepEqual(live.calls, [["broadcast:category", { stream_id: "s1", category: "gaming" }]]);
  assert.match(live.status.textContent, /已改成「遊戲」/);
  assert.equal(live.select.disabled, false);
});

test("主播選單：更新失敗時換回伺服器的分類並說明；直播中以伺服器為準；開播或停播中鎖定", async () => {
  const failing = control({
    server: "learning",
    send: async () => { throw Object.assign(new Error("分類更新太頻繁，請稍候再試。"), { code: "RATE_LIMITED" }); },
  });
  assert.equal(failing.select.value, "learning", "直播中跟著伺服器");
  failing.select.value = "other";
  await failing.select.listeners.change();
  assert.equal(failing.select.value, "learning");
  assert.match(failing.status.textContent, /太頻繁/);

  failing.state.server = "singing";
  failing.item.sync();
  assert.equal(failing.select.value, "singing");
  failing.state.busy = true;
  failing.item.sync();
  assert.equal(failing.select.disabled, true);
  failing.state.live = null;
  failing.state.busy = false;
  failing.item.sync();
  assert.equal(failing.status.textContent, "", "停播後清掉訊息");
});

test("觀看頁標籤：直播中顯示這一場的分類，沒開播時隱藏", () => {
  const doc = fakeDocument();
  const node = doc.createElement("span");
  const tag = new CategoryTag(node);
  tag.render({ live: true, category: "instrument" });
  assert.equal(labelOf(node), "樂器演奏");
  tag.render({ live: false, category: "instrument" });
  assert.equal(node.hidden, true);
});

function browserSetup() {
  const doc = fakeDocument();
  const grid = doc.createElement("ul");
  const cards = STREAM_CATEGORIES.map((category) => {
    const li = doc.createElement("li");
    const card = doc.createElement("button");
    card.className = "category-card";
    card.dataset.category = category.code;
    const icon = doc.createElement("span");
    icon.className = "category-card-icon";
    const count = doc.createElement("span");
    count.className = "category-count-text";
    count.textContent = "目前沒有直播";
    card.append(icon, count);
    li.append(card);
    grid.append(li);
    return card;
  });
  const panel = doc.createElement("div");
  panel.hidden = true;
  const elements = { cards, grid, panel, heading: doc.createElement("h3"), list: doc.createElement("ul"), empty: doc.createElement("div") };
  return { browser: new CategoryBrowser(elements, { doc }), ...elements };
}

test("瀏覽分類：資料轉換只收直播中、分類認得、同站連結的項目", () => {
  assert.deepEqual(singleRoomStreams({ live: true, category: "singing", title: " 期末 ", host_name: "甲", viewers: 3 }, "/watch"),
    [{ live: true, category: "singing", title: "期末", host: "甲", viewers: 3, url: "/watch" }]);
  for (const value of [{ live: false }, { live: true, category: "music" }, null]) assert.deepEqual(singleRoomStreams(value, "/watch"), []);
  assert.deepEqual(singleRoomStreams({ live: true, category: "singing" }, "https://evil.example/"), []);
  const items = channelStreams({ items: [
    { live: true, stream_category: "gaming", category: "music", url: "/channels/a", display_name: "A", title: "t", viewers: 2 },
    { live: false, stream_category: null, url: "/channels/b", display_name: "B" },
    { live: true, stream_category: "gaming", url: "//evil.example/x", display_name: "C" },
  ] });
  assert.deepEqual(items.map((item) => [item.category, item.url, item.host]), [["gaming", "/channels/a", "A"]], "用這一場的分類，不是頻道資料的分類");
});

test("瀏覽分類：更新人數、紅點與順序；點卡片列出直播或空狀態，再點一次收起", () => {
  const f = browserSetup();
  assert.ok(f.cards.every((card) => card.querySelector(".category-card-icon").childNodes[0]?.tagName === "svg"), "補上圖示");
  f.browser.update([{ live: true, category: "learning", title: "微積分", host: "乙", viewers: 5, url: "/watch" }]);
  const learning = f.cards.find((card) => card.dataset.category === "learning");
  assert.equal(learning.classList.contains("is-live"), true);
  assert.equal(learning.querySelector(".category-count-text").textContent, "1 個直播中");
  assert.equal(f.grid.childNodes[0].childNodes[0], learning, "有直播的分類移到最前面");

  learning.listeners.click();
  assert.equal(f.panel.hidden, false);
  assert.equal(f.heading.textContent, "學習");
  assert.equal(f.list.childNodes.length, 1);
  assert.equal(f.empty.hidden, true);
  assert.equal(learning.getAttribute("aria-expanded"), "true");

  const singing = f.cards.find((card) => card.dataset.category === "singing");
  singing.listeners.click();
  assert.equal(f.heading.textContent, "唱歌");
  assert.equal(f.list.hidden, true);
  assert.equal(f.empty.hidden, false, "沒有直播時顯示空狀態與開始直播");
  assert.equal(learning.getAttribute("aria-expanded"), "false");
  singing.listeners.click();
  assert.equal(f.panel.hidden, true, "再點一次收起");

  learning.listeners.click();
  f.browser.update([]);
  assert.equal(learning.classList.contains("is-live"), false);
  assert.equal(f.empty.hidden, false, "停播後打開中的分類變成空狀態");
});

test("左側欄與精選直播卡片：有分類時帶標籤，沒有時與原本相同", () => {
  assert.equal(singleRoomItems({ live: true, title: "t", host_name: "甲", viewers: 1, category: "gaming" }, "/watch")[0].category, "gaming");
  assert.equal("category" in singleRoomItems({ live: true, title: "t", host_name: "甲", viewers: 1, category: "music" }, "/watch")[0], false);
  const rows = channelItems({ items: [{ url: "/channels/a", display_name: "A", live: true, stream_category: "singing" },
    { url: "/channels/b", display_name: "B", live: false, stream_category: "singing" }] });
  assert.equal(rows[0].category, "singing");
  assert.equal("category" in rows[1], false, "沒在直播不帶分類");

  const doc = fakeDocument();
  const list = new SidebarList({ list: doc.createElement("ul"), empty: doc.createElement("p") }, doc);
  list.render([{ name: "甲", detail: "唱歌練習", viewers: 2, live: true, url: "/watch", avatar: null, category: "singing" }]);
  const link = list.list.childNodes[0].childNodes[0];
  assert.match(link.getAttribute("aria-label"), /分類：唱歌/);
  assert.equal(link.querySelector(".sidebar-category").dataset.category, "singing");

  const element = () => doc.createElement("span");
  const thumb = Object.assign(element(), { complete: true, naturalWidth: 1 });
  const card = new LiveCard({ card: element(), badge: element(), thumb, dot: element(), heading: element(), meta: element(),
    host: element(), viewers: element(), uptime: element(), summary: element(), category: element() });
  card.render({ live: true, title: "t", host_name: "甲", viewers: 1, elapsed_ms: 0, category: "chatting" });
  assert.equal(labelOf(card.elements.category), "聊天");
  card.render({ live: false });
  assert.equal(card.elements.category.hidden, true);
  card.uptime.stop();
});

test("頁面：模組載入順序與元素", () => {
  const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
  const broadcast = read("templates/broadcast.html");
  assert.ok(broadcast.indexOf("js/stream-category.js") < broadcast.indexOf("js/broadcast.js"));
  const watch = read("templates/watch.html");
  assert.ok(watch.indexOf("js/stream-category.js") < watch.indexOf("js/watch.js"));
  assert.match(watch, /<span id="stream-category-tag" class="category-tag" hidden><\/span>/);
  const partial = read("templates/_category_browser.html");
  for (const id of ["category-browser", "category-grid", "category-panel", "category-panel-heading", "category-streams", "category-empty"]) {
    assert.match(partial, new RegExp(`id="${id}"`));
  }
  assert.match(partial, /這個分類還沒有人開播/);
  assert.match(partial, />開始直播</);
  for (const page of ["templates/index.html", "templates/directory.html"]) {
    const html = read(page);
    assert.match(html, /\{% include '_category_browser\.html' %\}/);
    assert.match(html, /js\/category-browser\.js/);
  }
  const scripts = `${read("static/js/broadcast.js")}\n${read("static/js/watch.js")}`;
  assert.doesNotMatch(scripts, /getElementById\("(stream-category|category-)/, "broadcast.js、watch.js 只經掛勾使用");
  assert.match(read("templates/_platform_head.html"), /css\/categories\.css/);
});
