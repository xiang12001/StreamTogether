import assert from "node:assert/strict";
import test from "node:test";
import { createInteractions, validatePollDraft, acceptPoll } from "../static/js/interactions.js";

function element() {
  const node = {
    value: "", hidden: false, disabled: false, textContent: "", children: [], listeners: new Map(),
    append(...items) { this.children.push(...items); },
    replaceChildren(...items) { this.children = items; },
    setAttribute() {},
    addEventListener(name, handler) { this.listeners.set(name, handler); },
    reset() { this.wasReset = true; },
    dispatch(name) { return this.listeners.get(name)?.({ preventDefault() {} }); },
  };
  Object.defineProperty(node, "innerHTML", { set() { throw new Error("不可使用 HTML 顯示使用者內容"); } });
  return node;
}

const poll = (extra = {}) => ({ id: 1, version: 1, stream_id: "stream-1", closed_at: null, question: "<img src=x>",
  total: 1, voted_option: null, options: [{ id: 1, label: "<b>Option</b>", votes: 1 },
    { id: 2, label: "B", votes: 0 }], ...extra });

// 伺服器 poll:changed 廣播的公開結果：沒有 voted_option。
const publicPoll = (extra = {}) => ({ id: 1, version: 2, stream_id: "stream-1", closed_at: null, question: "Q",
  total: 3, options: [{ id: 1, label: "A", votes: 2 }, { id: 2, label: "B", votes: 1 }], ...extra });

const tick = () => new Promise((resolve) => setImmediate(resolve));

// hostChat: false 模擬觀眾頁（沒有聊天室管理區）。
function fixture(state = {}, { hostChat = true } = {}) {
  const nodes = new Map();
  const docEvents = new Map();
  const doc = {
    getElementById(id) {
      if (id === "host-chat" && !hostChat) return null;
      if (!nodes.has(id)) nodes.set(id, element());
      return nodes.get(id);
    },
    createElement: element,
    addEventListener: (name, handler) => docEvents.set(name, handler),
  };
  const permissions = [];
  const sent = [];
  const timers = [];
  const once = new Map();
  const holds = new Map();
  let result = { ok: true, poll: poll(), can_vote: true, can_manage: false, logged_in: true,
    is_host_account: false, stream_id: "stream-1", ...state };
  let rejectOperation = false;
  const socket = {
    id: "socket-test", connected: true, listeners: new Map(),
    on(name, handler) { this.listeners.set(name, handler); },
    server(name, data) { return this.listeners.get(name)?.(data); },
    timeout() { return { emit(event, payload, ack) {
      sent.push({ event, payload });
      const holder = holds.get(event);
      if (holder) {
        holds.delete(event);
        holder(ack);
        return;
      }
      const scripted = once.get(event)?.shift();
      if (scripted) ack(null, scripted);
      else if (event === "poll:sync") ack(null, result);
      else if (event === "moderation:sync") {
        ack(null, { ok: true, can_moderate: result.can_manage, after_message_id: result.can_manage ? 7 : null });
      } else if (rejectOperation) ack(null, { ok: false, error: "已投票，不能重複投票" });
      else ack(null, { ok: true });
    } }; },
  };
  const controller = createInteractions(doc, socket, {
    notify: (name, detail) => permissions.push({ name, detail }),
    setTimer: (callback, delay) => { timers.push({ callback, delay }); return timers.length; },
    clearTimer: () => {},
  });
  return { controller, doc, nodes, socket, sent, permissions, docEvents, timers,
    update: (next) => { result = { ...result, ...next }; }, fail: () => { rejectOperation = true; },
    // 下一次 event 的回應只用一次。
    respondOnce: (event, response) => { if (!once.has(event)) once.set(event, []); once.get(event).push(response); },
    // 暫緩下一次 event 的 ACK，回傳放行函式，用來模擬查詢期間收到廣播。
    hold: (event) => {
      let release = null;
      holds.set(event, (ack) => { release = (response) => ack(null, response); });
      return (response) => release(response);
    } };
}

test("投票草稿修剪空白、支援 emoji 字數，拒絕重複或過長選項", () => {
  assert.deepEqual(validatePollDraft(" Q ", [" A ", "B", "", " "]), { question: "Q", options: ["A", "B"] });
  assert.equal(validatePollDraft("😀".repeat(100), ["A", "B"]).question.length, 200);
  for (const [question, options] of [["", ["A", "B"]], ["Q", ["A"]], ["Q", ["A", "a"]],
    ["Q".repeat(101), ["A", "B"]], ["Q", ["A".repeat(51), "B"]]]) {
    assert.throws(() => validatePollDraft(question, options));
  }
});

test("版本檢查拒絕過期題目／票數結果", () => {
  assert.equal(acceptPoll(null, poll()), true);
  assert.equal(acceptPoll(poll({ version: 3 }), poll({ version: 2 })), false);
  assert.equal(acceptPoll(poll({ id: 2 }), poll({ id: 1 })), false);
  assert.equal(acceptPoll(poll(), poll({ id: 2 })), true);
});

test("結果以文字顯示、票數長條正確，觀眾送出的選項含正確題號", async () => {
  const f = fixture();
  await f.controller.sync();
  assert.equal(f.nodes.get("poll-question").textContent, "<img src=x>");
  const first = f.nodes.get("poll-options").children[0];
  assert.match(first.children[0].textContent, /100%/);
  assert.equal(first.children[1].value, 1);
  await first.children[2].dispatch("click");
  assert.deepEqual(f.sent.find((item) => item.event === "poll:vote").payload, { poll_id: 1, option_id: 1 });
});

test("訪客與已投票者沒有投票按鈕，不顯示主播表單", async () => {
  for (const extra of [{ logged_in: false, can_vote: false }, { can_vote: false, poll: poll({ voted_option: 2 }) }]) {
    const f = fixture(extra);
    await f.controller.sync();
    assert.equal(f.nodes.get("poll-options").children[0].children.length, 2);
    assert.equal(f.nodes.get("poll-create").hidden, true);
    assert.equal(f.nodes.get("poll-close").hidden, true);
  }
});

test("目前主播可建立題目，已有題目時只顯示結束按鈕", async () => {
  const f = fixture({ can_manage: true, can_vote: false, poll: null });
  await f.controller.sync();
  assert.equal(f.nodes.get("poll-create").hidden, false);
  f.doc.getElementById("poll-question-input").value = "Q";
  f.doc.getElementById("poll-option-1").value = "A";
  f.doc.getElementById("poll-option-2").value = "B";
  f.nodes.get("poll-create").dispatch("submit");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(f.sent.find((item) => item.event === "poll:create").payload, { question: "Q", options: ["A", "B"] });
  assert.equal(f.nodes.get("poll-create").wasReset, true);
  f.update({ poll: poll() });
  await f.controller.sync();
  assert.equal(f.nodes.get("poll-create").hidden, true);
  assert.equal(f.nodes.get("poll-close").hidden, false);
  await f.nodes.get("poll-close").dispatch("click");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.sent.find((item) => item.event === "poll:close").payload.poll_id, 1);
});

test("投票結束只保留結果，主播可開始下一題", async () => {
  const f = fixture({ can_manage: true, can_vote: false, poll: poll({ closed_at: "now" }) });
  await f.controller.sync();
  assert.equal(f.nodes.get("poll-close").hidden, true);
  assert.equal(f.nodes.get("poll-create").hidden, false);
  assert.match(f.nodes.get("poll-status").textContent, /結束/);
});

test("拒絕操作後顯示錯誤並重新取得狀態，連線中斷移除管理權限", async () => {
  const f = fixture({ can_manage: true });
  await f.controller.sync();
  f.fail();
  await f.controller.perform("poll:vote", { poll_id: 1, option_id: 1 });
  assert.match(f.nodes.get("interaction-error").textContent, /不能重複/);
  f.socket.connected = false;
  f.socket.listeners.get("disconnect")();
  assert.equal(f.permissions.at(-1).detail.allowed, false);
  assert.equal(f.nodes.get("poll-create").hidden, true);
  assert.equal(f.nodes.get("poll-close").hidden, true);
  assert.match(f.nodes.get("poll-status").textContent, /中斷/);
});

test("主播刪除按鈕事件轉成受保護的管理請求", async () => {
  const f = fixture({ can_manage: true });
  await f.controller.sync();
  f.docEvents.get("host:delete-message")({ detail: { id: 42 } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(f.sent.find((item) => item.event === "moderation:delete").payload, { message_id: 42 });
});

test("主播置頂／取消置頂按鈕事件轉成受保護的管理請求，失敗時顯示伺服器的原因", async () => {
  const f = fixture({ can_manage: true });
  await f.controller.sync();
  f.docEvents.get("host:pin-message")({ detail: { id: 7 } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(f.sent.find((item) => item.event === "moderation:pin").payload, { message_id: 7 });
  f.docEvents.get("host:unpin-message")({ detail: { id: 7 } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(f.sent.find((item) => item.event === "moderation:unpin").payload, { message_id: 7 });
  f.respondOnce("moderation:pin", { ok: false, code: "NOT_CURRENT_STREAM", error: "只能置頂本場直播的留言。" });
  f.docEvents.get("host:pin-message")({ detail: { id: 1 } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.nodes.get("interaction-error").textContent, "只能置頂本場直播的留言。");
});

test("收到 poll:changed 直接套用公開結果、不送任何請求，同一題保留自己的選擇", async () => {
  const f = fixture({ poll: poll({ voted_option: 1 }) });
  await f.controller.sync();
  f.sent.length = 0;
  f.socket.server("poll:changed", { poll: publicPoll() });
  assert.deepEqual(f.sent, [], "廣播不應觸發任何查詢");
  assert.equal(f.controller.snapshot.voted_option, 1);
  assert.equal(f.nodes.get("poll-total").textContent, "共 3 票");
  assert.match(f.nodes.get("poll-options").children[0].children[0].textContent, /2 票.*你的選擇/);
});

test("新題的廣播重設自己的選擇並顯示投票按鈕；較舊版本與其他場次的廣播被忽略", async () => {
  const f = fixture({ poll: poll({ voted_option: 2, version: 5 }) });
  await f.controller.sync();
  f.socket.server("poll:changed", { poll: publicPoll({ version: 4, total: 99 }) });
  assert.equal(f.controller.snapshot.total, 1, "較舊版本不覆蓋畫面");
  f.socket.server("poll:changed", { poll: publicPoll({ id: 3, stream_id: "other-stream" }) });
  assert.equal(f.controller.snapshot.id, 1, "直播中不顯示其他場次的題目");
  f.socket.server("poll:changed", { poll: publicPoll({ id: 2, version: 0, total: 0 }) });
  assert.equal(f.controller.snapshot.id, 2);
  assert.equal(f.controller.snapshot.voted_option, null);
  assert.equal(f.nodes.get("poll-options").children[0].children[2].textContent, "投這一票");
  assert.equal(f.sent.filter((item) => item.event === "poll:sync").length, 1, "只有一開始的查詢");
});

test("stream:state 只在換場時重新查詢；觀眾頁從不送 moderation:sync", async () => {
  const f = fixture({}, { hostChat: false });
  f.socket.server("stream:state", { live: true, stream_id: "stream-1" });
  assert.equal(f.sent.length, 0, "連線後第一則 stream:state 交給 connect 查詢");
  f.socket.server("connect");
  await tick();
  assert.deepEqual(f.sent.map((item) => item.event), ["poll:sync"]);
  f.socket.server("stream:state", { live: true, stream_id: "stream-1", mic_enabled: false, screen_sharing: true });
  assert.equal(f.sent.length, 1, "同一場切換麥克風或分享螢幕不重新查詢");
  f.socket.server("stream:state", { live: false, stream_id: null });
  await tick();
  assert.deepEqual(f.sent.map((item) => item.event), ["poll:sync", "poll:sync"]);

  const host = fixture({ can_manage: true });
  host.socket.server("connect");
  await tick();
  assert.deepEqual(host.sent.map((item) => item.event).sort(), ["moderation:sync", "poll:sync"]);
  assert.deepEqual(host.permissions.at(-1).detail, { allowed: true, afterMessageId: 7 });
});

test("直播中查到本場還沒有投票時，清掉上一場的題目", async () => {
  const f = fixture({ poll: poll({ closed_at: "ended" }), stream_id: null });
  await f.controller.sync();
  assert.equal(f.nodes.get("poll-result").hidden, false, "沒開播時顯示最近一題的最後結果");
  f.update({ poll: null, stream_id: "stream-2" });
  f.socket.server("stream:state", { live: false, stream_id: null });
  f.socket.server("stream:state", { live: true, stream_id: "stream-2" });
  await tick();
  assert.equal(f.controller.snapshot, null);
  assert.equal(f.nodes.get("poll-result").hidden, true);
});

test("查詢期間收到較新的廣播時，不被較舊的查詢結果蓋掉，但仍取得自己的選擇", async () => {
  const f = fixture();
  await f.controller.sync();
  const release = f.hold("poll:sync");
  const pending = f.controller.syncPoll();
  f.socket.server("poll:changed", { poll: publicPoll({ version: 3, total: 5 }) });
  release({ ok: true, poll: poll({ version: 2, total: 4, voted_option: 2 }), can_manage: false,
    logged_in: true, is_host_account: false, stream_id: "stream-1" });
  await pending;
  assert.equal(f.controller.snapshot.version, 3);
  assert.equal(f.controller.snapshot.total, 5);
  assert.equal(f.controller.snapshot.voted_option, 2);
});

test("投票成功由 ACK 標記自己的選擇，不回頭查詢", async () => {
  const f = fixture();
  await f.controller.sync();
  f.sent.length = 0;
  await f.controller.perform("poll:vote", { poll_id: 1, option_id: 2 });
  assert.deepEqual(f.sent.map((item) => item.event), ["poll:vote"]);
  assert.equal(f.controller.snapshot.voted_option, 2);
  assert.match(f.nodes.get("poll-status").textContent, /你已投票/);
});

test("停播時伺服器未能結束的舊題目顯示為已結束，不卡在「投票進行中」", async () => {
  // 換場時資料庫錯誤：沒開播（stream_id 為 null），題目的 closed_at 卻仍是 null。
  const f = fixture({ poll: poll(), stream_id: null, can_vote: false });
  await f.controller.sync();
  assert.match(f.nodes.get("poll-status").textContent, /投票已結束/);
  assert.equal(f.nodes.get("poll-options").children[0].children.length, 2, "不顯示投票按鈕");
  assert.equal(f.nodes.get("poll-close").hidden, true);

  // 沒開播時收到同一題的公開廣播，同樣顯示為已結束。
  const g = fixture({ poll: null, stream_id: null, can_vote: false });
  await g.controller.sync();
  g.socket.server("poll:changed", { poll: publicPoll() });
  assert.equal(g.controller.snapshot.id, 1);
  assert.match(g.nodes.get("poll-status").textContent, /投票已結束/);

  // 直播中、屬於本場且尚未結束的題目仍是進行中。
  const live = fixture();
  await live.controller.sync();
  assert.match(live.nodes.get("poll-status").textContent, /投票進行中/);
});

test("主播在同一瀏覽器開觀眾頁只看結果，不顯示發起／結束投票", async () => {
  // 同一瀏覽器共用登入，伺服器回 can_manage: true；觀眾頁沒有聊天室管理區。
  const f = fixture({ can_manage: true, can_vote: false, is_host_account: true, poll: null }, { hostChat: false });
  await f.controller.sync();
  assert.equal(f.nodes.get("poll-create").hidden, true, "觀眾頁不顯示發起投票");
  assert.match(f.nodes.get("poll-status").textContent, /主播後台/);
  f.update({ poll: poll() });
  await f.controller.syncPoll();
  assert.equal(f.nodes.get("poll-create").hidden, true);
  assert.equal(f.nodes.get("poll-close").hidden, true, "觀眾頁不顯示結束投票");
  assert.equal(f.nodes.get("poll-options").children[0].children.length, 2, "主播帳號不能投票");
  assert.match(f.nodes.get("poll-status").textContent, /主播後台/);
  f.socket.server("poll:changed", { poll: publicPoll({ id: 2, version: 0, total: 0 }) });
  assert.equal(f.nodes.get("poll-close").hidden, true);
  assert.equal(f.sent.filter((item) => item.event === "moderation:sync").length, 0);

  // 主播後台照常管理。
  const host = fixture({ can_manage: true, can_vote: false, is_host_account: true });
  await host.controller.sync();
  assert.equal(host.nodes.get("poll-close").hidden, false);
});

test("被限流時保留目前畫面，稍後重試一次", async () => {
  const f = fixture({ can_manage: true });
  await f.controller.sync();
  assert.equal(f.nodes.get("poll-close").hidden, false);
  f.respondOnce("poll:sync", { ok: false, code: "RATE_LIMITED", error: "讀取太頻繁，請稍候再試。" });
  await f.controller.syncPoll();
  assert.match(f.nodes.get("interaction-error").textContent, /太頻繁/);
  assert.equal(f.nodes.get("poll-close").hidden, false, "被限流不應收起主播控制");
  assert.equal(f.timers.length, 1);
  assert.equal(f.timers[0].delay, 2000);
  f.sent.length = 0;
  f.timers[0].callback();
  await tick();
  assert.deepEqual(f.sent.map((item) => item.event), ["poll:sync"]);
});
