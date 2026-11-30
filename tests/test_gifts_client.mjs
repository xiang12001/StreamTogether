/** 禮物畫面元件測試：使用假的 DOM 與計時器，不開啟瀏覽器。 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  GIFT_ALERT_LEVELS, GIFT_ALERT_RUSH_MS, LEADERBOARD_SIZE, MAX_GIFT_COMBO, MAX_QUEUED_GIFT_ALERTS,
  GiftAlerts, Leaderboard, formatPoints, formatTWD, giftAlertDuration,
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

const GIFTS = {
  rose: { code: "rose", name: "玫瑰", emoji: "🌹", price: 10 },
  rocket: { code: "rocket", name: "火箭", emoji: "🚀", price: 200 },
  crown: { code: "crown", name: "皇冠", emoji: "👑", price: 500 },
};
const giftEvent = (sender, code = "rocket", extra = {}) => ({
  id: 1, stream_id: "stream-one", sender, gift: GIFTS[code], ...extra,
});
// 特效的結構：[emoji, body[送禮者, 動作, 次數]]。
const alertParts = (layer) => {
  const [alert] = layer.children;
  if (!alert) return null;
  const [emoji, body] = alert.children;
  const [sender, action, count] = body.children;
  return { alert, emoji: emoji.textContent, sender, action: action.textContent, count };
};
// 播完目前這則：觸發唯一一個計時器。
function finish(timers) {
  assert.equal(timers.size, 1, "一次只有一則特效在計時");
  const [[id, timer]] = timers;
  timers.delete(id);
  timer.callback();
  return timer.delay;
}

test("停留時間依價格；後面有人排隊時一律縮短", () => {
  assert.deepEqual(GIFT_ALERT_LEVELS.map((level) => level.duration), [4500, 3500, 2500]);
  assert.equal(giftAlertDuration(10), 2500);
  assert.equal(giftAlertDuration(200), 3500);
  assert.equal(giftAlertDuration(500), 4500);
  assert.equal(giftAlertDuration(undefined), 2500, "沒有價格時用最短的時間");
  for (const price of [10, 200, 500]) assert.equal(giftAlertDuration(price, 1), GIFT_ALERT_RUSH_MS);
  assert.ok(GIFT_ALERT_RUSH_MS < Math.min(...GIFT_ALERT_LEVELS.map((level) => level.duration)));
});

test("禮物特效以 textContent 顯示送禮者（帳號顏色）與禮物，時間到自動移除", () => withFakeDom(({ timers }) => {
  const layer = node();
  const gifts = new GiftAlerts(layer);
  const xss = '<img src=x onerror="alert(1)">';
  assert.equal(gifts.show(giftEvent(xss, "crown", { color: "#38bdf8" })), "shown");
  const parts = alertParts(layer);
  assert.equal(parts.alert.className, "gift-alert gift-alert-tier-4");
  assert.equal(parts.alert.style.animationDuration, "4500ms", "CSS 動畫長度與停留時間一致");
  assert.equal(parts.emoji, "👑");
  assert.equal(parts.sender.textContent, xss);
  assert.equal(parts.sender.style.color, "#38bdf8");
  assert.equal(parts.action, "送了 皇冠");
  assert.equal(parts.count.hidden, true, "只送一次不顯示次數");
  assert.equal(finish(timers), 4500);
  assert.equal(layer.children.length, 0);
  // 顏色格式不符時不套用（沿用 CSS 預設色），也不會把奇怪的字串寫進 style。
  gifts.show(giftEvent("乙", "rose", { color: "red; background: url(x)" }));
  assert.equal(alertParts(layer).sender.style.color, undefined);
  assert.equal(alertParts(layer).alert.className, "gift-alert gift-alert-tier-1");
}));

test("格式錯誤的禮物事件不顯示", () => withFakeDom(({ timers }) => {
  const layer = node();
  const gifts = new GiftAlerts(layer);
  for (const data of [null, {}, { sender: 1, gift: { name: "火箭", emoji: "🚀" } },
    { sender: "甲" }, { sender: "甲", gift: { name: null, emoji: "🚀" } }, { sender: "甲", gift: { name: "火箭" } }]) {
    assert.equal(gifts.show(data), "dropped");
  }
  assert.equal(layer.children.length, 0);
  assert.equal(timers.size, 0);
}));

test("一次只播一則，其餘依序排隊、排隊時縮短；佇列滿了才丟棄，clear 清除全部", () => withFakeDom(({ timers }) => {
  const layer = node();
  const gifts = new GiftAlerts(layer);
  const results = [];
  for (let index = 0; index < MAX_QUEUED_GIFT_ALERTS + 3; index += 1) results.push(gifts.show(giftEvent(`觀眾${index}`)));
  assert.deepEqual(results, ["shown", ...Array(MAX_QUEUED_GIFT_ALERTS).fill("queued"), "dropped", "dropped"]);
  assert.equal(layer.children.length, 1);
  // 第一則開始播放時還沒有人排隊，用完整時間；後面的因為還有人在等，縮短成 1.5 秒。
  assert.equal(finish(timers), 3500);
  assert.equal(alertParts(layer).sender.textContent, "觀眾1");
  assert.equal(finish(timers), GIFT_ALERT_RUSH_MS);
  assert.equal(alertParts(layer).sender.textContent, "觀眾2");
  for (let index = 3; index <= MAX_QUEUED_GIFT_ALERTS; index += 1) finish(timers);
  // 最後一則後面沒人排隊，恢復完整時間。
  assert.equal(alertParts(layer).sender.textContent, `觀眾${MAX_QUEUED_GIFT_ALERTS}`);
  assert.equal(finish(timers), 3500);
  assert.equal(layer.children.length, 0);
  assert.equal(timers.size, 0);
  gifts.show(giftEvent("甲"));
  gifts.show(giftEvent("乙"));
  gifts.clear();
  assert.equal(layer.children.length, 0);
  assert.equal(timers.size, 0);
  assert.equal(gifts.queue.length, 0);
  assert.equal(gifts.show(giftEvent("丙")), "shown", "清除後可以繼續播放");
}));

test("同一人連送同一種禮物併成 ×N，不多排隊也不延長時間；不同人或不同禮物分開", () => withFakeDom(({ timers }) => {
  const layer = node();
  const gifts = new GiftAlerts(layer);
  assert.equal(gifts.show(giftEvent("甲", "rose")), "shown");
  assert.equal(gifts.show(giftEvent("甲", "rose")), "combo");
  assert.equal(gifts.show(giftEvent("甲", "rose")), "combo");
  assert.equal(alertParts(layer).count.hidden, false);
  assert.equal(alertParts(layer).count.textContent, "×3");
  assert.equal(timers.size, 1, "併入正在播的一則，不重設計時器");
  assert.equal(gifts.show(giftEvent("乙", "rose")), "queued");
  assert.equal(gifts.show(giftEvent("乙", "rose")), "combo", "併入還在排隊的最後一則");
  assert.equal(gifts.show(giftEvent("乙", "rocket")), "queued", "不同禮物另排一則");
  assert.equal(gifts.show(giftEvent("甲", "rose")), "queued", "前面已經換人，不併回去");
  assert.equal(gifts.queue.length, 3);
  finish(timers);
  assert.equal(alertParts(layer).sender.textContent, "乙");
  assert.equal(alertParts(layer).count.textContent, "×2");
  // 上限 99 次，之後另起一則。
  gifts.clear();
  gifts.show(giftEvent("丁", "rose"));
  for (let index = 1; index < MAX_GIFT_COMBO; index += 1) gifts.show(giftEvent("丁", "rose"));
  assert.equal(alertParts(layer).count.textContent, `×${MAX_GIFT_COMBO}`);
  assert.equal(gifts.show(giftEvent("丁", "rose")), "queued");
}));

test("關閉特效立即清掉畫面與佇列，之後的禮物不顯示；重新開啟後恢復", () => withFakeDom(({ timers }) => {
  const layer = node();
  const gifts = new GiftAlerts(layer, { enabled: false });
  assert.equal(gifts.show(giftEvent("甲")), "off");
  assert.equal(layer.children.length, 0);
  gifts.setEnabled(true);
  gifts.show(giftEvent("甲"));
  gifts.show(giftEvent("乙"));
  gifts.setEnabled(false);
  assert.equal(layer.children.length, 0);
  assert.equal(timers.size, 0);
  assert.equal(gifts.queue.length, 0);
  assert.equal(gifts.show(giftEvent("丙")), "off");
  gifts.setEnabled(true);
  assert.equal(gifts.show(giftEvent("丙")), "shown");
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
  assert.deepEqual(list.children[0].children.map((part) => part.textContent), ["<b>觀眾0</b>", "NT$1,000"]);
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

test("formatTWD：金額用新台幣顯示（1 點 = NT$1），整數加千分位、0 也顯示，非整數顯示佔位符號", () => {
  assert.equal(formatTWD(10), "NT$10");
  assert.equal(formatTWD(500), "NT$500");
  assert.equal(formatTWD(1000), "NT$1,000", "千分位");
  assert.equal(formatTWD(1234567), "NT$1,234,567");
  assert.equal(formatTWD(0), "NT$0");
  for (const value of [null, undefined, "1000", 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(formatTWD(value), "—", String(value));
  }
});

test("舊名稱 formatPoints 留著轉呼叫 formatTWD，其他分支不會壞", () => {
  for (const value of [0, 10, 1000, 1.5, null]) assert.equal(formatPoints(value), formatTWD(value), String(value));
});

test("chat.js 裡的 formatTWD 和 gifts.js 的結果相同（chat.js 是一般 script，不能 import）", async () => {
  const source = await readFile(new URL("../static/js/chat.js", import.meta.url), "utf8");
  const match = source.match(/function formatTWD\(value\) \{\s*return ([^;]+);\s*\}/);
  assert.ok(match, "chat.js 有 formatTWD");
  const chatFormat = new Function("value", `return ${match[1]};`);
  for (const value of [0, 10, 200, 1000, 1234567, 1.5, null, undefined, "1000", Number.NaN]) {
    assert.equal(chatFormat(value), formatTWD(value), String(value));
  }
});
