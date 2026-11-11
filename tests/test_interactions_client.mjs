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

const poll = (extra = {}) => ({ id: 1, version: 1, closed_at: null, question: "<img src=x>",
  total: 1, voted_option: null, options: [{ id: 1, label: "<b>Option</b>", votes: 1 },
    { id: 2, label: "B", votes: 0 }], ...extra });

function fixture(state = {}) {
  const nodes = new Map();
  const docEvents = new Map();
  const doc = {
    getElementById(id) { if (!nodes.has(id)) nodes.set(id, element()); return nodes.get(id); },
    createElement: element,
    addEventListener: (name, handler) => docEvents.set(name, handler),
  };
  const permissions = [];
  const sent = [];
  let result = { ok: true, poll: poll(), can_vote: true, can_manage: false, logged_in: true, ...state };
  let rejectOperation = false;
  const socket = {
    id: "socket-test", connected: true, listeners: new Map(),
    on(name, handler) { this.listeners.set(name, handler); },
    timeout() { return { emit(event, payload, ack) {
      sent.push({ event, payload });
      if (event === "poll:sync") ack(null, result);
      else if (event === "moderation:sync") ack(null, { ok: true, can_moderate: result.can_manage });
      else if (rejectOperation) ack(null, { ok: false, error: "已投票，不能重複投票" });
      else ack(null, { ok: true });
    } }; },
  };
  const controller = createInteractions(doc, socket, { notify: (name, detail) => permissions.push({ name, detail }) });
  return { controller, doc, nodes, socket, sent, permissions, docEvents,
    update: (next) => { result = { ...result, ...next }; }, fail: () => { rejectOperation = true; } };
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
