/** 禮物畫面元件測試：使用假的 DOM 與計時器，不開啟瀏覽器。 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  GIFT_DURATION_MS, LEADERBOARD_SIZE, MAX_QUEUED_GIFTS, MAX_VISIBLE_GIFTS,
  GiftLayer, Leaderboard, formatPoints,
} from "../static/js/gifts.js";

function node(tag = "div") {
  const element = {
    tagName: tag.toUpperCase(), className: "", textContent: "", hidden: false, children: [], parent: null,
    append(...children) {
      for (const child of children) { child.parent = this; this.children.push(child); }
    },
    replaceChildren(...children) {
      for (const child of this.children) child.parent = null;
      this.children = [];
      this.append(...children);
    },
    remove() {
      if (!this.parent) return;
      this.parent.children.splice(this.parent.children.indexOf(this), 1);
      this.parent = null;
    },
  };
  Object.defineProperty(element, "innerHTML", { set() { throw new Error("使用者文字不可交給 HTML parser"); } });
  return element;
}

// 測試本體都是同步的，替換全域 document／計時器後在 finally 還原。
function withFakeDom(body) {
  const timers = new Map();
  let timerId = 0;
  const saved = ["document", "setTimeout", "clearTimeout"].map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
  const install = (name, value) => Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  install("document", { createElement: node });
  install("setTimeout", (callback, delay) => { timers.set(++timerId, { callback, delay }); return timerId; });
  install("clearTimeout", (id) => timers.delete(id));
  try {
    return body({ timers });
  } finally {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  }
}

const giftEvent = (sender, name = "火箭", emoji = "🚀") => ({
  id: 1, stream_id: "stream-one", sender, gift: { code: "rocket", name, emoji, price: 200 },
});
const bannerText = (layer) => layer.children.map((banner) => banner.children.map((part) => part.textContent).join("|"));

test("禮物橫幅以 textContent 顯示送禮者與禮物，3 秒後自動移除", () => withFakeDom(({ timers }) => {
  const layer = node();
  const gifts = new GiftLayer(layer);
  assert.equal(gifts.show(giftEvent('<img src=x onerror="alert(1)">')), "shown");
  assert.deepEqual(bannerText(layer), ['🚀|<img src=x onerror="alert(1)"> 送了 火箭']);
  assert.equal(layer.children[0].className, "gift-banner");
  const [[id, timer]] = timers;
  assert.equal(timer.delay, GIFT_DURATION_MS);
  timers.delete(id);
  timer.callback();
  assert.equal(layer.children.length, 0);
}));

test("格式錯誤的禮物事件不顯示", () => withFakeDom(({ timers }) => {
  const layer = node();
  const gifts = new GiftLayer(layer);
  for (const data of [null, {}, { sender: 1, gift: { name: "火箭", emoji: "🚀" } },
    { sender: "甲" }, { sender: "甲", gift: { name: null, emoji: "🚀" } }, { sender: "甲", gift: { name: "火箭" } }]) {
    assert.equal(gifts.show(data), "dropped");
  }
  assert.equal(layer.children.length, 0);
  assert.equal(timers.size, 0);
}));

test("同時最多 3 個橫幅，其餘排隊依序顯示，佇列滿了才丟棄；clear 清除全部", () => withFakeDom(({ timers }) => {
  assert.equal(MAX_VISIBLE_GIFTS, 3);
  const layer = node();
  const gifts = new GiftLayer(layer);
  const results = [];
  for (let index = 0; index < MAX_VISIBLE_GIFTS + MAX_QUEUED_GIFTS + 2; index += 1) {
    results.push(gifts.show(giftEvent(`觀眾${index}`)));
  }
  assert.deepEqual(results, [
    ...Array(MAX_VISIBLE_GIFTS).fill("shown"), ...Array(MAX_QUEUED_GIFTS).fill("queued"), "dropped", "dropped",
  ]);
  assert.equal(layer.children.length, MAX_VISIBLE_GIFTS);
  assert.equal(timers.size, MAX_VISIBLE_GIFTS);
  // 第一個到期後，佇列中最早的一筆接著顯示。
  const [[id, timer]] = timers;
  timers.delete(id);
  timer.callback();
  assert.equal(layer.children.length, MAX_VISIBLE_GIFTS);
  assert.match(bannerText(layer).at(-1), /觀眾3 送了/);
  gifts.clear();
  assert.equal(layer.children.length, 0);
  assert.equal(timers.size, 0);
  assert.equal(gifts.queue.length, 0);
}));

test("排行榜只接受本場且 version 不比目前舊的資料，最多 5 名，以文字顯示", () => withFakeDom(() => {
  const list = node("ol");
  const empty = node("p");
  const board = new Leaderboard(list, empty);
  assert.equal(empty.hidden, false);
  assert.equal(empty.textContent, "開播後顯示本場排行榜。");
  const entries = (count) => Array.from({ length: count }, (_, index) => ({
    rank: index + 1, username: `<b>觀眾${index}</b>`, total: 1000 - index * 10,
  }));
  assert.equal(board.apply({ stream_id: "stream-one", version: 1, entries: entries(1) }), false, "尚未開播不套用");
  board.reset("stream-one");
  assert.equal(empty.textContent, "本場還沒有人送禮，成為第一位吧！");
  assert.equal(board.apply({ stream_id: "stream-two", version: 9, entries: entries(1) }), false, "其他場次不套用");
  assert.equal(board.apply({ stream_id: "stream-one", version: 5, entries: entries(7) }), true);
  assert.equal(list.children.length, LEADERBOARD_SIZE);
  assert.deepEqual(list.children[0].children.map((part) => part.textContent), ["<b>觀眾0</b>", "1,000 點"]);
  assert.equal(empty.hidden, true);
  assert.equal(board.apply({ stream_id: "stream-one", version: 4, entries: [] }), false, "較舊的 version 不覆蓋");
  assert.equal(list.children.length, LEADERBOARD_SIZE);
  assert.equal(board.apply({ stream_id: "stream-one", version: 6, entries: [
    { rank: 1, username: "甲", total: 20 }, { rank: "2", username: "乙", total: 10 }, null,
  ] }), true);
  assert.equal(list.children.length, 1, "格式錯誤的名次略過");
  assert.equal(board.apply({ stream_id: "stream-one", version: "7", entries: [] }), false);
  board.reset(null);
  assert.equal(list.children.length, 0);
  assert.equal(empty.textContent, "開播後顯示本場排行榜。");
}));

test("點數以千分位顯示，非整數顯示佔位符號", () => {
  assert.equal(formatPoints(1000), "1,000 點");
  assert.equal(formatPoints(0), "0 點");
  for (const value of [null, undefined, "1000", 1.5, NaN]) assert.equal(formatPoints(value), "—");
});
