/** 彈幕畫面元件測試：使用假的 DOM 與計時器，不開啟瀏覽器。 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  DANMAKU_DURATION_MS, DANMAKU_LANES, DANMAKU_MAX_CHARS, MAX_ACTIVE_DANMAKU,
  DanmakuLayer, danmakuText,
} from "../static/js/danmaku.js";

function node(tag = "div") {
  const element = {
    tagName: tag.toUpperCase(), className: "", textContent: "", style: {}, dataset: {}, children: [], parent: null,
    append(...children) {
      for (const child of children) { child.parent = this; this.children.push(child); }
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

const chat = (content, id = 1) => ({ id, nickname: "帳號甲", content });

test("彈幕以 textContent 顯示訊息內容，8 秒後自動移除", () => withFakeDom(({ timers }) => {
  const layer = node();
  const danmaku = new DanmakuLayer(layer);
  const html = '<img src=x onerror="alert(1)">';
  assert.equal(danmaku.show(chat(html)), true);
  assert.deepEqual(layer.children.map((item) => item.textContent), [html]);
  assert.equal(layer.children[0].className, "danmaku");
  assert.equal(DANMAKU_DURATION_MS, 8000);
  const [[id, timer]] = [...timers];
  assert.equal(timer.delay, DANMAKU_DURATION_MS);
  timers.delete(id);
  timer.callback();
  assert.equal(layer.children.length, 0);
  assert.equal(danmaku.active.size, 0);
}));

test("換行與連續空白壓成一行，超過 40 字以「…」截斷，emoji 以一個字計算", () => {
  assert.equal(DANMAKU_MAX_CHARS, 40);
  assert.equal(danmakuText("  第一行\n\n第二行\t結尾  "), "第一行 第二行 結尾");
  assert.equal(danmakuText("😀".repeat(40)), "😀".repeat(40));
  assert.equal(danmakuText("😀".repeat(41)), `${"😀".repeat(40)}…`);
  assert.equal(danmakuText(" \n "), "");
  assert.equal(danmakuText(null), "");
});

test("格式錯誤或空白的資料不顯示", () => withFakeDom(({ timers }) => {
  const layer = node();
  const danmaku = new DanmakuLayer(layer);
  for (const data of [null, undefined, "文字", {}, { content: 1 }, { content: ["x"] }, { content: "  \n " }]) {
    assert.equal(danmaku.show(data), false, JSON.stringify(data));
  }
  assert.equal(layer.children.length, 0);
  assert.equal(timers.size, 0);
  assert.equal(new DanmakuLayer(null).show(chat("沒有容器")), false);
}));

test("同時最多 30 則，超過的新彈幕直接丟棄；舊的消失後可再顯示", () => withFakeDom(({ timers }) => {
  assert.equal(MAX_ACTIVE_DANMAKU, 30);
  const layer = node();
  const danmaku = new DanmakuLayer(layer);
  const results = Array.from({ length: 35 }, (_, index) => danmaku.show(chat(`第 ${index} 則`, index)));
  assert.equal(results.filter(Boolean).length, 30);
  assert.deepEqual(results.slice(30), [false, false, false, false, false]);
  assert.equal(layer.children.length, 30);
  assert.equal(layer.children.at(-1).textContent, "第 29 則", "保留先到的，不替換");
  assert.equal(timers.size, 30);
  const [[id, timer]] = [...timers];
  timers.delete(id);
  timer.callback();
  assert.equal(danmaku.show(chat("空出位置後")), true);
  assert.equal(layer.children.length, 30);
}));

test("軌道輪流使用並設定不同高度，clear 立即清掉畫面與計時器", () => withFakeDom(({ timers }) => {
  const layer = node();
  const danmaku = new DanmakuLayer(layer);
  for (let index = 0; index < DANMAKU_LANES + 2; index += 1) danmaku.show(chat(`訊息 ${index}`, index));
  const lanes = layer.children.map((item) => item.dataset.lane);
  assert.deepEqual(lanes, ["0", "1", "2", "3", "4", "5", "0", "1"]);
  const tops = layer.children.slice(0, DANMAKU_LANES).map((item) => item.style.top);
  assert.equal(new Set(tops).size, DANMAKU_LANES);
  assert.ok(tops.every((top) => /^\d+%$/.test(top) && Number.parseInt(top, 10) < 80), "避開底部播放器控制列");
  danmaku.clear();
  assert.equal(layer.children.length, 0);
  assert.equal(timers.size, 0);
  assert.equal(danmaku.active.size, 0);
}));

test("刪除留言即移除相同 ID 的彈幕，遲到的同一則不再顯示，其他彈幕不受影響", () => withFakeDom(() => {
  const container = node();
  const layer = new DanmakuLayer(container);
  layer.show(chat("remove me", 1));
  layer.show(chat("keep me", 2));
  layer.removeMessage(1);
  assert.equal(container.children.length, 1);
  assert.equal(container.children[0].textContent, "keep me");
  assert.equal(layer.show(chat("late copy", 1)), false);
  layer.clear();
}));
