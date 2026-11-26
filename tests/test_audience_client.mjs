// #25 在線觀眾與本場統計（主播端）：名單、峰值與累計、邀請連麥、直播結束摘要。全部用假物件。
import test from "node:test";
import assert from "node:assert/strict";

import { AudiencePanel, POLL_MS, THROTTLE_MS, formatDuration } from "../static/js/audience.js";

const flush = async () => { for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

function element(tag = "div") {
  return {
    tagName: tag, textContent: "", hidden: false, disabled: false, className: "", type: "", children: [], listeners: {},
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
    addEventListener(name, callback) { (this.listeners[name] ||= []).push(callback); },
    click() { for (const callback of this.listeners.click || []) callback({}); },
  };
}

function setup({ list = {}, summary = null, cohost = null } = {}) {
  const handlers = new Map();
  const sent = [];
  const socket = {
    id: "host-sid", connected: true,
    on(event, callback) { handlers.set(event, callback); },
    timeout() {
      return {
        emit(event, payload, callback) {
          sent.push([event, payload]);
          const response = event === "audience:list" ? { ok: true, ...list } : { ok: true, summary };
          queueMicrotask(() => callback(null, response));
        },
      };
    },
  };
  const timers = [];
  const names = ["peak", "unique", "status", "list", "guests", "refresh", "summary", "close", "duration",
    "summaryPeak", "summaryUnique", "summaryChat", "summaryTitle"];
  const elements = Object.fromEntries(names.map((name) => [name, element()]));
  elements.summary.hidden = true;
  const panel = new AudiencePanel(elements, {
    doc: { createElement: (tag) => element(tag) },
    setTimer: (callback, delay) => { timers.push({ callback, delay, active: true }); return timers.length - 1; },
    clearTimer: (id) => { if (timers[id]) timers[id].active = false; },
    cohost: () => cohost,
  });
  panel.attach({ socket });
  const fire = (event, data) => handlers.get(event)?.(data);
  return { panel, elements, fire, sent, timers };
}

const LIST = {
  stream_id: "s1", count: 3, peak: 5, unique: 7, chat: 12, started_at: 1, guests: 1,
  viewers: [{ name: "<b>甲</b>", guest: "key-a", invitable: true }, { name: "乙", guest: "key-b", invitable: false }],
};

test("開播後讀名單：峰值與累計寫進頂部，名稱只當文字，訪客只顯示人數", async () => {
  const { elements, fire, sent, timers } = setup({ list: LIST, cohost: { invite: async () => {} } });
  assert.equal(elements.peak.textContent, "—");
  fire("stream:state", { live: true, broadcaster_id: "別人", stream_id: "s0" });
  assert.equal(sent.length, 0, "別人的直播不讀");
  fire("stream:state", { live: true, broadcaster_id: "host-sid", stream_id: "s1" });
  await flush();
  assert.deepEqual(sent[0], ["audience:list", { stream_id: "s1" }]);
  assert.equal(elements.peak.textContent, "5");
  assert.equal(elements.unique.textContent, "7");
  assert.equal(elements.status.textContent, "目前 3 人・本場峰值 5 人・累計 7 人・留言 12 則");
  const items = elements.list.children;
  assert.equal(items.length, 2);
  assert.equal(items[0].children[0].textContent, "<b>甲</b>");
  assert.equal(items[0].children[1].textContent, "邀請連麥");
  assert.equal(items[1].children.length, 1, "不能邀請的人沒有按鈕");
  assert.equal(elements.guests.textContent, "另有 1 位訪客");
  assert.equal(timers.at(-1).delay, POLL_MS, "每 10 秒更新");
});

test("人數變動時 2 秒內更新，不會一直延後；沒有連麥模組時不顯示邀請", async () => {
  const { fire, sent, timers, elements } = setup({ list: LIST });
  fire("stream:state", { live: true, broadcaster_id: "host-sid", stream_id: "s1" });
  await flush();
  fire("viewers:count", { count: 4 });
  const throttle = timers.at(-1);
  assert.equal(throttle.delay, THROTTLE_MS);
  fire("viewers:count", { count: 5 });
  assert.equal(timers.at(-1), throttle, "已排了 2 秒內的更新就不重排");
  throttle.callback();
  await flush();
  assert.equal(sent.filter(([event]) => event === "audience:list").length, 2);
  assert.equal(elements.list.children[0].children.length, 1);
});

test("按邀請交給連麥模組，之後重新讀名單", async () => {
  const invited = [];
  const { fire, sent, elements } = setup({ list: LIST, cohost: { invite: async (entry) => { invited.push(entry); } } });
  fire("stream:state", { live: true, broadcaster_id: "host-sid", stream_id: "s1" });
  await flush();
  elements.list.children[0].children[1].click();
  await flush();
  assert.deepEqual(invited, [{ guest: "key-a", name: "<b>甲</b>" }]);
  assert.equal(sent.filter(([event]) => event === "audience:list").length, 2);
});

test("停播後顯示本場摘要，開播或按關閉時隱藏", async () => {
  const summary = { stream_id: "s1", title: "<i>期末</i>", duration_ms: 3_725_000, peak: 9, unique: 14, chat: 30 };
  const { fire, sent, elements } = setup({ list: LIST, summary });
  fire("stream:state", { live: true, broadcaster_id: "host-sid", stream_id: "s1" });
  await flush();
  fire("stream:state", { live: false });
  await flush();
  assert.deepEqual(sent.at(-1), ["audience:summary", {}]);
  assert.equal(elements.summary.hidden, false);
  assert.equal(elements.duration.textContent, "1 小時 2 分");
  assert.equal(elements.summaryPeak.textContent, "9 人");
  assert.equal(elements.summaryUnique.textContent, "14 人");
  assert.equal(elements.summaryChat.textContent, "30 則");
  assert.equal(elements.summaryTitle.textContent, "標題：<i>期末</i>");
  assert.equal(elements.peak.textContent, "—");
  assert.equal(elements.list.children.length, 0, "停播後清空名單");
  elements.close.click();
  assert.equal(elements.summary.hidden, true);
  fire("stream:state", { live: true, broadcaster_id: "host-sid", stream_id: "s2" });
  fire("stream:state", { live: false });
  await flush();
  assert.equal(elements.summary.hidden, false);
  fire("stream:state", { live: true, broadcaster_id: "host-sid", stream_id: "s3" });
  assert.equal(elements.summary.hidden, true, "開播時隱藏上一場的摘要");
});

test("斷線不讀摘要；時間格式", async () => {
  const { fire, sent } = setup({ list: LIST, summary: { duration_ms: 1 } });
  fire("stream:state", { live: true, broadcaster_id: "host-sid", stream_id: "s1" });
  await flush();
  fire("disconnect");
  await flush();
  assert.equal(sent.some(([event]) => event === "audience:summary"), false);
  assert.equal(formatDuration(45_000), "45 秒");
  assert.equal(formatDuration(125_000), "2 分 5 秒");
  assert.equal(formatDuration(null), "—");
});
