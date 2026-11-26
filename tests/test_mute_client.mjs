// #31 禁言（前端）：interactions.js 送出禁言／解除禁言並通知聊天室目前的名單。
import assert from "node:assert/strict";
import test from "node:test";
import { createInteractions } from "../static/js/interactions.js";

function element() {
  return {
    value: "", hidden: false, disabled: false, textContent: "", children: [], listeners: new Map(),
    append(...items) { this.children.push(...items); },
    replaceChildren(...items) { this.children = items; },
    setAttribute() {},
    addEventListener(name, handler) { this.listeners.set(name, handler); },
    reset() {},
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

function fixture(replies) {
  const nodes = new Map();
  const docEvents = new Map();
  const doc = {
    getElementById(id) {
      if (!nodes.has(id)) nodes.set(id, element());
      return nodes.get(id);
    },
    createElement: element,
    addEventListener: (name, handler) => docEvents.set(name, handler),
  };
  const notices = [];
  const sent = [];
  const socket = {
    id: "socket-test", connected: true, listeners: new Map(),
    on(name, handler) { this.listeners.set(name, handler); },
    server(name, data) { return this.listeners.get(name)?.(data); },
    timeout() {
      return { emit(event, payload, ack) {
        sent.push({ event, payload });
        const reply = replies[event];
        ack(null, typeof reply === "function" ? reply(payload) : (reply ?? { ok: true }));
      } };
    },
  };
  createInteractions(doc, socket, {
    notify: (name, detail) => notices.push({ name, detail }),
    setTimer: () => 0, clearTimer: () => {},
  });
  return { docEvents, notices, sent, socket, nodes };
}

test("主播同步權限時一併取得禁言名單，先通知名單再通知權限", async () => {
  const f = fixture({
    "poll:sync": { ok: true, poll: null, can_manage: true, stream_id: "s1" },
    "moderation:sync": { ok: true, can_moderate: true, after_message_id: 3, muted: [{ author: "abc", name: "<b>甲</b>" }] },
  });
  f.socket.server("connect");
  await tick();
  const names = f.notices.map((item) => item.name);
  assert.deepEqual(names.slice(-2), ["host:muted", "host:permissions"]);
  assert.deepEqual(f.notices.at(-2).detail, { authors: ["abc"] });
});

test("聊天室的禁言按鈕送出 moderation:mute（留言 id），解除送 moderation:unmute（徽章代號）", async () => {
  const f = fixture({
    "moderation:mute": (payload) => ({ ok: true, muted: [{ author: "abc", name: "甲" }], echo: payload }),
    "moderation:unmute": { ok: true, muted: [] },
  });
  f.docEvents.get("host:mute-message")({ detail: { id: 9 } });
  await tick();
  assert.deepEqual(f.sent.at(-1), { event: "moderation:mute", payload: { message_id: 9 } });
  assert.deepEqual(f.notices.at(-1), { name: "host:muted", detail: { authors: ["abc"] } });
  f.docEvents.get("host:unmute-author")({ detail: { author: "abc" } });
  await tick();
  assert.deepEqual(f.sent.at(-1), { event: "moderation:unmute", payload: { author: "abc" } });
  assert.deepEqual(f.notices.at(-1), { name: "host:muted", detail: { authors: [] } });
});

test("禁言失敗時顯示伺服器的訊息，不改變名單", async () => {
  const f = fixture({ "moderation:mute": { ok: false, code: "SELF_MUTE", error: "不能禁言自己。" } });
  f.docEvents.get("host:mute-message")({ detail: { id: 2 } });
  await tick();
  assert.equal(f.notices.filter((item) => item.name === "host:muted").length, 0);
  assert.equal(f.nodes.get("interaction-error").textContent, "不能禁言自己。");
});
