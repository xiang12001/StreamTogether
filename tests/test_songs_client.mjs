// #57 點歌（前端）：觀看頁點歌與清單、退點通知；主播後台的開始唱、跳過、唱完。全部用假物件。
import test from "node:test";
import assert from "node:assert/strict";

import { MAX_TITLE_LENGTH, SongQueuePanel, SongRequestPanel, normalizeTitle, titleLength } from "../static/js/songs.js";

const flush = async () => { for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

function element(tag = "div") {
  return {
    tagName: tag, textContent: "", hidden: false, disabled: false, value: "", className: "", children: [], listeners: {},
    classList: { toggled: {}, toggle(name, on) { this.toggled[name] = on; } },
    addEventListener(name, callback) { (this.listeners[name] ||= []).push(callback); },
    fire(name) { for (const callback of this.listeners[name] || []) callback({ preventDefault() {} }); },
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
  };
}

function fakeSocket(replies = {}) {
  const handlers = new Map();
  const sent = [];
  return {
    connected: true, sent,
    on(event, callback) { handlers.set(event, callback); },
    fire(event, data) { handlers.get(event)?.(data); },
    timeout() {
      return { emit(event, payload, callback) {
        sent.push([event, payload]);
        const reply = replies[event];
        queueMicrotask(() => callback(null, typeof reply === "function" ? reply(payload) : (reply ?? { ok: true })));
      } };
    },
  };
}

const doc = { createElement: (tag) => element(tag) };
const view = (extra = {}) => ({ ok: true, stream_id: "s1", price: 100, current: null, queue: [], ...extra });

test("歌名正規化與字數", () => {
  assert.equal(normalizeTitle("  小幸運 \n 田馥甄 "), "小幸運 田馥甄");
  assert.equal(titleLength("😀".repeat(3)), 3);
  assert.equal(MAX_TITLE_LENGTH, 40);
});

test("觀看頁：顯示正在唱與接下來，點歌後扣點並通知 watch.js 更新點數", async () => {
  const names = ["root", "form", "input", "count", "submit", "status", "error", "now", "list", "empty"];
  const el = Object.fromEntries(names.map((name) => [name, element()]));
  const socket = fakeSocket({
    "song:sync": view({ current: { id: 1, title: "<b>正在唱</b>", name: "甲" }, queue: [{ id: 2, title: "下一首", name: "乙" }] }),
    "song:request": { ok: true, song: { id: 3, title: "小幸運" }, balance: 900, price: 100 },
  });
  const points = [];
  const panel = new SongRequestPanel(el, { doc, loggedIn: true, onPoints: (balance) => points.push(balance) });
  let state = { live: false };
  panel.attach({ socket, state: () => state });
  assert.equal(el.root.hidden, true, "沒開播時不顯示");
  state = { live: true, stream_id: "s1" };
  socket.fire("stream:state", state);
  await flush();
  assert.equal(el.root.hidden, false);
  assert.equal(el.now.textContent, "<b>正在唱</b>（點歌：甲）");
  assert.equal(el.list.children.length, 1);
  assert.equal(el.list.children[0].children[0].textContent, "下一首");
  assert.equal(el.empty.hidden, true);
  assert.equal(el.submit.disabled, true, "沒填歌名不能送");
  el.input.value = "  小幸運  ";
  el.input.fire("input");
  assert.equal(el.count.textContent, "3 / 40 字");
  assert.equal(el.submit.disabled, false);
  el.form.fire("submit");
  await flush();
  assert.deepEqual(socket.sent.at(-1), ["song:request", { stream_id: "s1", title: "小幸運" }]);
  assert.equal(el.input.value, "");
  assert.match(el.status.textContent, /已點歌「小幸運」，扣款 NT\$100/);
  assert.deepEqual(points, [900]);
  el.input.value = "字".repeat(41);
  el.input.fire("input");
  assert.equal(el.submit.disabled, true);
  assert.equal(el.count.classList.toggled["over-limit"], true);
  // 其他場次的清單不採用；退點通知更新點數。
  socket.fire("song:queue", view({ stream_id: "舊", queue: [{ id: 9, title: "舊的", name: "丙" }] }));
  assert.equal(el.list.children[0].children[0].textContent, "下一首");
  socket.fire("song:refunded", { title: "下一首", amount: 100, balance: 1000, reason: "skipped" });
  assert.match(el.status.textContent, /主播跳過了「下一首」，已退回 NT\$100/);
  assert.deepEqual(points, [900, 1000]);
});

test("觀看頁：訪客不能點歌並看到提示；失敗時顯示伺服器訊息", async () => {
  const names = ["root", "form", "input", "count", "submit", "status", "error", "now", "list", "empty"];
  const el = Object.fromEntries(names.map((name) => [name, element()]));
  const guest = new SongRequestPanel(el, { doc, loggedIn: false, onPoints: () => {} });
  guest.attach({ socket: fakeSocket(), state: () => ({ live: true, stream_id: "s1" }) });
  assert.equal(el.input.disabled, true);
  assert.equal(el.status.textContent, "登入後可以用 Demo 金額點歌。");

  const el2 = Object.fromEntries(names.map((name) => [name, element()]));
  const socket = fakeSocket({ "song:request": { ok: false, code: "INSUFFICIENT_POINTS", error: "餘額不足，點歌需要 NT$100。", balance: 40 } });
  const member = new SongRequestPanel(el2, { doc, loggedIn: true, onPoints: () => {} });
  member.attach({ socket, state: () => ({ live: true, stream_id: "s1" }) });
  el2.input.value = "歌";
  el2.form.fire("submit");
  await flush();
  assert.equal(el2.error.textContent, "餘額不足，點歌需要 NT$100。");
});

test("主播後台：開播讀清單，開始唱、跳過（退款）、唱完；停播清空", async () => {
  const names = ["now", "finish", "skipCurrent", "list", "empty", "status", "count"];
  const el = Object.fromEntries(names.map((name) => [name, element()]));
  const queued = view({ queue: [{ id: 1, title: "第一首", name: "甲" }, { id: 2, title: "第二首", name: "乙" }] });
  const socket = fakeSocket({
    "song:sync": queued,
    "song:start": { ok: true, ...view({ current: { id: 1, title: "第一首", name: "甲" }, queue: [{ id: 2, title: "第二首", name: "乙" }] }) },
    "song:skip": { ok: true, refunded: 100, ...view({ current: { id: 1, title: "第一首", name: "甲" } }) },
    "song:finish": { ok: true, ...view() },
  });
  let live = null;
  const panel = new SongQueuePanel(el, { doc });
  panel.attachHost({ socket, live: () => live });
  panel.sync();
  assert.equal(el.empty.textContent, "開播後，觀眾點的歌會出現在這裡。");
  live = "s1";
  panel.sync();
  await flush();
  assert.equal(el.list.children.length, 2);
  assert.equal(el.count.textContent, "2 首等待中");
  const [start] = el.list.children[0].children[2].children;
  start.fire("click");
  await flush();
  assert.deepEqual(socket.sent.at(-1), ["song:start", { stream_id: "s1", song_id: 1 }]);
  assert.equal(el.now.textContent, "第一首（點歌：甲）");
  assert.equal(el.finish.disabled, false);
  const skip = el.list.children[0].children[2].children[1];
  assert.equal(skip.textContent, "跳過（退款）");
  skip.fire("click");
  await flush();
  assert.deepEqual(socket.sent.at(-1), ["song:skip", { stream_id: "s1", song_id: 2 }]);
  assert.match(el.status.textContent, /退回 NT\$100/);
  el.finish.fire("click");
  await flush();
  assert.deepEqual(socket.sent.at(-1), ["song:finish", { stream_id: "s1" }]);
  assert.equal(el.now.textContent, "—");
  live = null;
  panel.sync();
  assert.equal(el.list.children.length, 0);
});
