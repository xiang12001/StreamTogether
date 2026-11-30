/** 主播頁斗內大卡片測試：使用假的 DOM 與計時器，不開啟瀏覽器。 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  GIFT_MESSAGE_MAX_LENGTH, MAX_QUEUED_SUPERCHATS, SUPERCHAT_TIERS,
  SuperchatQueue, messageLength, superchatDuration, superchatTier,
} from "../static/js/gifts.js";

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
    remove() {
      if (!this.parent) return;
      this.parent.children.splice(this.parent.children.indexOf(this), 1);
      this.parent = null;
    },
  };
  Object.defineProperty(element, "innerHTML", { set() { throw new Error("使用者文字不可交給 HTML parser"); } });
  return element;
}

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

const PRICES = { rose: 10, cake: 50, rocket: 200, crown: 500 };
const giftEvent = (sender, code = "rocket", message = null) => ({
  id: 1, stream_id: "stream-one", sender, message,
  gift: { code, name: { rose: "玫瑰", cake: "蛋糕", rocket: "火箭", crown: "皇冠" }[code], emoji: "🎁", price: PRICES[code] },
});

function makeQueue(options) {
  const parts = { stage: node(), empty: node("p"), queueNote: node("p") };
  return { ...parts, queue: new SuperchatQueue(parts, options) };
}

const cardText = (stage) => {
  const [card] = stage.children;
  const [emoji, body] = card.children;
  return [emoji.textContent, ...body.children.map((part) => part.textContent)];
};

function expire(timers) {
  const [[id, timer]] = timers;
  timers.delete(id);
  timer.callback();
  return timer.delay;
}

test("禮物越貴顯示越久，分級依價格而非禮物代號", () => {
  assert.deepEqual(Object.values(PRICES).map(superchatDuration), [5000, 8000, 12000, 20000]);
  assert.deepEqual(Object.values(PRICES).map(superchatTier), [1, 2, 3, 4]);
  // 介於分級之間的價格落在較低的一級；更貴的價格不會變短。
  assert.equal(superchatDuration(199), 8000);
  assert.equal(superchatDuration(9999), 20000);
  const durations = SUPERCHAT_TIERS.map((level) => level.duration);
  assert.deepEqual(durations, [...durations].sort((a, b) => b - a));
});

test("卡片以 textContent 顯示送禮者、禮物、金額與留言，到時自動移除", () => withFakeDom(({ timers }) => {
  const { stage, empty, queue } = makeQueue();
  assert.equal(empty.hidden, false);
  const xss = '<img src=x onerror="alert(1)">';
  assert.equal(queue.show(giftEvent(xss, "crown", `${xss} 加油`)), "shown");
  assert.deepEqual(cardText(stage), ["🎁", xss, "送了 皇冠・NT$500", `${xss} 加油`]);
  const [card] = stage.children;
  assert.equal(card.className, "superchat superchat-tier-4");
  assert.equal(card.children[2].className, "superchat-progress");
  assert.equal(card.children[2].style.animationDuration, "20000ms");
  assert.equal(empty.hidden, true);
  assert.equal(expire(timers), 20000);
  assert.equal(stage.children.length, 0);
  assert.equal(empty.hidden, false);
  assert.equal(queue.current, null);
}));

test("沒有留言或留言只有空白時不產生留言列；格式錯誤的事件不顯示", () => withFakeDom(({ timers }) => {
  const { stage, queue } = makeQueue();
  assert.equal(queue.show(giftEvent("甲", "rose", "   ")), "shown");
  assert.deepEqual(cardText(stage), ["🎁", "甲", "送了 玫瑰・NT$10"]);
  queue.clear();
  for (const data of [null, {}, { sender: 1, gift: { name: "火箭", emoji: "🚀", price: 200 } },
    { sender: "甲", gift: { name: "火箭", emoji: "🚀", price: "200" } }, { sender: "甲", gift: { name: "火箭", emoji: "🚀" } }]) {
    assert.equal(queue.show(data), "dropped");
  }
  assert.equal(stage.children.length, 0);
  assert.equal(timers.size, 0);
}));

test("一次只顯示一張，其餘依序排隊並顯示排隊數；佇列滿了才丟棄；clear 清除全部", () => withFakeDom(({ timers }) => {
  assert.equal(MAX_QUEUED_SUPERCHATS, 20);
  const { stage, queueNote, queue } = makeQueue();
  assert.equal(queueNote.hidden, true);
  const results = [];
  const codes = ["rose", "crown", "cake"];
  for (let index = 0; index < 1 + MAX_QUEUED_SUPERCHATS + 2; index += 1) {
    results.push(queue.show(giftEvent(`觀眾${index}`, codes[index % codes.length])));
  }
  assert.deepEqual(results, ["shown", ...Array(MAX_QUEUED_SUPERCHATS).fill("queued"), "dropped", "dropped"]);
  assert.equal(stage.children.length, 1);
  assert.equal(timers.size, 1);
  assert.equal(queueNote.hidden, false);
  assert.equal(queueNote.textContent, "還有 20 則排隊");
  // 玫瑰 5 秒後換下一張（皇冠，20 秒），順序與送出順序相同。
  assert.equal(expire(timers), 5000);
  assert.equal(cardText(stage)[1], "觀眾1");
  assert.equal([...timers.values()][0].delay, 20000);
  assert.equal(queueNote.textContent, "還有 19 則排隊");
  queue.clear();
  assert.equal(stage.children.length, 0);
  assert.equal(timers.size, 0);
  assert.equal(queue.queue.length, 0);
  assert.equal(queueNote.hidden, true);
}));

test("留言字數以 Unicode 字元計算並去頭尾空白，與伺服器一致", () => {
  assert.equal(GIFT_MESSAGE_MAX_LENGTH, 50);
  assert.equal(messageLength("  加油😀  "), 3);
  assert.equal(messageLength("😀".repeat(50)), 50);
  assert.equal(messageLength(null), 0);
});
