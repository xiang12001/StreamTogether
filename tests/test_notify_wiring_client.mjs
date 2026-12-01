/** 即時通知接到連麥（cohost-host.js、cohost-guest.js）與點歌（songs.js）：按鈕呼叫原本的函式、來源處理後自動移除。
 *  假的 socket、假的通知中心；最後幾個測試用真的 NotificationCenter（notify.js）與假 DOM 走完整流程。 */
import assert from "node:assert/strict";
import test from "node:test";

import { CohostGuest } from "../static/js/cohost-guest.js";
import { CohostHost } from "../static/js/cohost-host.js";
import { NotificationCenter } from "../static/js/notify.js";
import { SongQueuePanel, SongRequestPanel } from "../static/js/songs.js";

const flush = () => new Promise((resolve) => { setImmediate(resolve); });

function makeClock(start = 500_000) {
  let now = start;
  let nextId = 0;
  const timers = new Map();
  return {
    timers,
    now: () => now,
    setTimeout: (callback, delay = 0) => { nextId += 1; timers.set(nextId, { callback, at: now + delay }); return nextId; },
    clearTimeout: (id) => { timers.delete(id); },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].callback();
      }
      now = target;
    },
  };
}

function fakeSocket(replies = {}) {
  const handlers = new Map();
  const sent = [];
  return {
    connected: true, handlers, sent,
    on(event, handler) { handlers.set(event, handler); },
    timeout() {
      return { emit: (event, payload, ack) => { sent.push([event, payload]); ack(null, replies[event] ?? { ok: true }); } };
    },
    fire(event, data) { handlers.get(event)?.(data); },
  };
}

// 記錄 show／remove 的假通知中心：shown 是每個 key 最新的內容。
function makeNotifier() {
  const shown = new Map();
  const removed = [];
  const infos = [];
  return {
    shown, removed, infos,
    show(spec) {
      shown.set(spec.key, spec);
      if (spec.kind === "info") infos.push(spec);
      return "shown";
    },
    remove(key) {
      removed.push(key);
      return shown.delete(key);
    },
  };
}

const press = (spec, label) => {
  const action = spec.actions.find((item) => item.label === label);
  assert.ok(action, `有「${label}」`);
  assert.equal(action.disabled, false, `「${label}」可以按`);
  action.onClick();
};

function makeElement(tag = "div") {
  const listeners = new Map();
  const node = {
    tagName: tag.toUpperCase(), className: "", textContent: "", hidden: false, title: "", type: "", disabled: false,
    dataset: {}, attributes: new Map(), children: [], parentNode: null, scrolled: [],
    setAttribute(name, value) { this.attributes.set(name, String(value)); },
    getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; },
    append(...children) {
      for (const child of children) {
        child.parentNode?.children.splice(child.parentNode.children.indexOf(child), 1);
        child.parentNode = this;
        this.children.push(child);
      }
    },
    replaceChildren(...children) {
      for (const child of this.children) child.parentNode = null;
      this.children = [];
      this.append(...children);
    },
    remove() {
      if (!this.parentNode) return;
      this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1);
      this.parentNode = null;
    },
    scrollIntoView(options) { this.scrolled.push(options); },
    addEventListener(name, listener) { listeners.set(name, [...(listeners.get(name) || []), listener]); },
    dispatch(name, event = {}) { for (const listener of listeners.get(name) || []) listener({ type: name, ...event }); },
    click() { this.dispatch("click"); },
  };
  return node;
}

function makeDocument() {
  const listeners = new Map();
  return {
    body: makeElement("body"), hidden: false, title: "StreamTogether", fullscreenElement: null,
    createElement: (tag) => makeElement(tag),
    addEventListener(name, listener) { listeners.set(name, [...(listeners.get(name) || []), listener]); },
  };
}

// ===== 主播：上台申請 =====
function makeCohostHost(notifier, { clock = makeClock(), replies = {} } = {}) {
  const socket = fakeSocket(replies);
  const cohost = new CohostHost({}, {
    doc: makeDocument(), storage: () => null, notifier: () => notifier,
    setTimer: clock.setTimeout, clearTimer: clock.clearTimeout, now: clock.now,
  });
  const host = {
    socket, live: () => "s1", mixingSupported: () => true, canvasActive: () => true, canvasSize: () => ({ width: 1280, height: 720 }),
    applyGuestPip() {}, configuration: () => ({}), mixer: () => null, fullAudio: () => null, syncVideo: async () => {},
    replaceAudio: async () => true,
  };
  cohost.attach(host);
  // 直接進入開播狀態（不經 cohost:sync）。
  cohost.stream = "s1";
  return { cohost, socket, host, clock };
}

test("主播：每筆新的上台申請一則通知，「同意」「拒絕」呼叫連麥區原本的 invite／reject", () => {
  const notifier = makeNotifier();
  const { cohost, socket } = makeCohostHost(notifier);
  const calls = [];
  cohost.invite = (entry) => { calls.push(["invite", entry.guest]); };
  cohost.reject = (entry) => { calls.push(["reject", entry.guest]); };
  socket.fire("cohost:requests", { stream_id: "s1", requests: [{ guest: "g1", name: "甲" }, { guest: "g2", name: "乙" }] });
  const first = notifier.shown.get("cohost-request:s1:g1");
  assert.equal(first.kind, "action");
  assert.equal(first.title, "甲 申請上台");
  assert.deepEqual(first.actions.map((action) => action.label), ["同意", "拒絕"]);
  assert.equal(notifier.shown.get("cohost-request:s1:g2").title, "乙 申請上台");
  press(first, "同意");
  press(notifier.shown.get("cohost-request:s1:g2"), "拒絕");
  assert.deepEqual(calls, [["invite", "g1"], ["reject", "g2"]]);
  socket.fire("cohost:requests", { stream_id: "s2", requests: [] });
  assert.equal(notifier.removed.length, 0, "別場的清單不採用");
});

test("主播：申請在別處被處理、取消或過期（不在清單裡）時通知自動移除；停播時全部移除", () => {
  const notifier = makeNotifier();
  const { cohost, socket } = makeCohostHost(notifier);
  socket.fire("cohost:requests", { stream_id: "s1", requests: [{ guest: "g1", name: "甲" }, { guest: "g2", name: "乙" }] });
  socket.fire("cohost:requests", { stream_id: "s1", requests: [{ guest: "g2", name: "乙" }] });
  assert.deepEqual(notifier.removed, ["cohost-request:s1:g1"]);
  assert.ok(notifier.shown.has("cohost-request:s1:g2"));
  cohost.reset();
  assert.deepEqual(notifier.removed, ["cohost-request:s1:g1", "cohost-request:s1:g2"]);
});

test("主播：已有來賓時「同意」和連麥區一樣停用", () => {
  const notifier = makeNotifier();
  const { cohost, socket } = makeCohostHost(notifier);
  cohost.session = { phase: "live", inviteId: "i0", connectionId: "c0", name: "丙", layer: false, timers: new Set() };
  socket.fire("cohost:requests", { stream_id: "s1", requests: [{ guest: "g1", name: "甲" }] });
  const spec = notifier.shown.get("cohost-request:s1:g1");
  assert.equal(spec.actions[0].disabled, true);
  assert.equal(spec.actions[1].disabled, false);
});

test("主播：來賓已上台、來賓下台、邀請被拒絕是一般資訊", async () => {
  const notifier = makeNotifier();
  const { cohost, socket } = makeCohostHost(notifier);
  cohost.session = { phase: "invited", stream: "s1", inviteId: "i1", connectionId: null, name: "甲", layer: false, minus: null, timers: new Set() };
  socket.fire("cohost:ended", { invite_id: "i1", reason: "declined", by: "guest" });
  await flush();
  assert.deepEqual(notifier.infos.map((spec) => spec.title), ["「甲」拒絕了邀請"]);
  cohost.session = { phase: "live", stream: "s1", inviteId: "i2", connectionId: "c2", name: "乙", layer: false, minus: null, timers: new Set() };
  socket.fire("cohost:ended", { connection_id: "c2", reason: "ended", by: "guest" });
  await flush();
  assert.equal(notifier.infos[1].title, "「乙」已下台");
  assert.equal(notifier.infos[1].body, "來賓已下台。");
  cohost.session = { phase: "live", stream: "s1", inviteId: "i3", connectionId: "c3", name: "丁", layer: false, minus: null, timers: new Set() };
  socket.fire("cohost:ended", { connection_id: "c3", reason: "ended", by: "host" });
  await flush();
  assert.equal(notifier.infos.length, 2, "主播自己結束不另外通知");
  const mixer = { enableMixMinus: () => ({}), setGuest: () => true, setGuestVolume() {}, resume: () => Promise.resolve() };
  cohost.host.ensureMixer = () => mixer;
  const session = { phase: "connecting", stream: "s1", inviteId: "i4", connectionId: "c4", viewerId: "v4", name: "戊", media: {},
    layer: false, minus: null, timers: new Set() };
  cohost.session = session;
  await cohost.goLive(session);
  assert.equal(session.phase, "live");
  assert.equal(notifier.infos[2].title, "「戊」已上台");
  assert.equal(notifier.infos[2].key, "cohost-live:c4");
});

// ===== 觀眾：邀請與申請結果 =====
function makeGuest(notifier, { clock = makeClock() } = {}) {
  const socket = fakeSocket();
  const root = makeElement("section");
  const guest = new CohostGuest({ root }, {
    notifier: () => notifier, now: clock.now, setTimer: clock.setTimeout, clearTimer: clock.clearTimeout,
    secure: () => true, mediaDevices: () => ({ getUserMedia: async () => null }), loggedIn: true,
  });
  guest.attach({ socket, configuration: () => ({}), state: () => ({ live: true, stream_id: "s1" }) });
  return { guest, socket, root, clock };
}

test("觀眾：主播邀請時跳出「上台」「先預覽鏡頭」「不要」＋倒數，期限用伺服器給的 expires_in", () => {
  const notifier = makeNotifier();
  const { guest, socket, root, clock } = makeGuest(notifier);
  const calls = [];
  guest.accept = () => { calls.push("accept"); };
  guest.decline = () => { calls.push("decline"); };
  guest.preview = () => { calls.push("preview"); };
  socket.fire("cohost:invited", { stream_id: "s1", invite_id: "i1", expires_in: 25, host_name: "主播甲", via: "invite" });
  const spec = notifier.shown.get("cohost-invite:i1");
  assert.equal(spec.title, "主播甲 邀請你上台");
  assert.equal(spec.deadline, clock.now() + 25_000, "倒數用伺服器的 expires_in");
  assert.deepEqual(spec.actions.map((action) => action.label), ["上台", "先預覽鏡頭", "不要"]);
  press(spec, "上台");
  press(spec, "不要");
  press(spec, "先預覽鏡頭");
  assert.deepEqual(calls, ["accept", "decline", "preview"], "呼叫連麥卡片原本的功能");
  assert.equal(root.scrolled.length, 1, "先預覽鏡頭：捲動到連麥卡片");
  socket.fire("cohost:invited", { stream_id: "s1", invite_id: "i2", expires_in: 30, host_name: "主播甲", via: "request" });
  assert.equal(notifier.shown.get("cohost-invite:i2").title, "主播甲 同意了你的申請");
  assert.deepEqual(notifier.removed, ["cohost-invite:i1"], "換成新的邀請時移除舊的");
});

test("觀眾：邀請被取消、過期或已處理時移除；申請被拒絕是一般資訊；點歌退款是一般資訊", () => {
  const notifier = makeNotifier();
  const { socket, clock } = makeGuest(notifier);
  socket.fire("cohost:invited", { stream_id: "s1", invite_id: "i1", expires_in: 30, host_name: "主播", via: "invite" });
  socket.fire("cohost:ended", { invite_id: "i1", reason: "timeout", by: "host" });
  assert.deepEqual(notifier.removed, ["cohost-invite:i1"]);
  socket.fire("cohost:invited", { stream_id: "s1", invite_id: "i2", expires_in: 5, host_name: "主播", via: "invite" });
  clock.advance(5000);
  assert.deepEqual(notifier.removed, ["cohost-invite:i1", "cohost-invite:i2"], "過期時移除");
  socket.fire("cohost:rejected", { stream_id: "s1" });
  assert.equal(notifier.infos.at(-1).title, "主播這次沒有接受你的上台申請");
  const songs = new SongRequestPanel({}, { notifier: () => notifier, onPoints: () => {} });
  const songSocket = fakeSocket();
  songs.attach({ socket: songSocket, state: () => ({ live: true, stream_id: "s1" }) });
  songSocket.fire("song:refunded", { title: "小幸運", reason: "skipped", amount: 100, balance: 900 });
  assert.equal(notifier.infos.at(-1).title, "點歌已退款");
  assert.equal(notifier.infos.at(-1).body, "主播跳過了「小幸運」，已退回 NT$100。");
});

// ===== 主播：點歌 =====
test("主播：新的點歌一則通知，按鈕和清單相同，呼叫原本的 act；第一次讀到的清單不跳；離開清單時移除", () => {
  const notifier = makeNotifier();
  const panel = new SongQueuePanel({}, { doc: makeDocument(), notifier: () => notifier });
  const socket = fakeSocket();
  panel.attachHost({ socket, live: () => "s1" });
  panel.stream = "s1";
  const calls = [];
  panel.act = (event, payload) => { calls.push([event, payload]); };
  socket.fire("song:queue", { stream_id: "s1", price: 100, current: null, queue: [{ id: 1, title: "舊歌", name: "甲" }] });
  assert.equal(notifier.shown.size, 0, "重新整理前就在排的歌不跳");
  socket.fire("song:queue", { stream_id: "s1", price: 100, current: null,
    queue: [{ id: 1, title: "舊歌", name: "甲" }, { id: 2, title: "小幸運", name: "乙" }] });
  const spec = notifier.shown.get("song:s1:2");
  assert.equal(spec.title, "乙 點了《小幸運》");
  assert.deepEqual(spec.actions.map((action) => action.label), ["開始唱", "跳過（退款）"]);
  press(spec, "開始唱");
  press(spec, "跳過（退款）");
  assert.deepEqual(calls, [["song:start", { song_id: 2 }], ["song:skip", { song_id: 2 }]]);
  socket.fire("song:queue", { stream_id: "s1", price: 100, current: { id: 2, title: "小幸運", name: "乙" }, queue: [{ id: 1, title: "舊歌", name: "甲" }] });
  assert.deepEqual(notifier.removed, ["song:s1:2"], "開始唱或跳過後移除");
  assert.equal(notifier.shown.has("song:s1:1"), false);
});

// ===== 完整流程：真的通知中心 =====
function realCenter(clock) {
  const doc = makeDocument();
  const center = new NotificationCenter({
    page: "studio", doc, storage: null, now: clock.now, setTimer: clock.setTimeout, clearTimer: clock.clearTimeout,
    DesktopNotification: null, beep: () => {},
  });
  return { center, doc };
}

test("完整流程（主播）：按 × 只關通知、不會拒絕；申請在別處被處理時卡片移除，之後同一人再申請會再跳", () => {
  const clock = makeClock();
  const { center } = realCenter(clock);
  const { cohost, socket } = makeCohostHost(center, { clock });
  const calls = [];
  cohost.reject = (entry) => { calls.push(entry.guest); };
  socket.fire("cohost:requests", { stream_id: "s1", requests: [{ guest: "g1", name: "甲" }] });
  assert.equal(center.list.children.length, 1);
  const card = center.list.children[0];
  card.children[0].children[1].click();
  assert.equal(center.list.children.length, 0, "× 關掉");
  assert.deepEqual(calls, [], "× 不呼叫拒絕");
  socket.fire("cohost:requests", { stream_id: "s1", requests: [{ guest: "g1", name: "甲" }] });
  assert.equal(center.list.children.length, 0, "還在清單裡的申請不再跳");
  socket.fire("cohost:requests", { stream_id: "s1", requests: [] });
  socket.fire("cohost:requests", { stream_id: "s1", requests: [{ guest: "g1", name: "甲" }] });
  assert.equal(center.list.children.length, 1, "處理過後再申請會再跳");
  socket.fire("cohost:requests", { stream_id: "s1", requests: [] });
  assert.equal(center.list.children.length, 0, "別處處理後自動移除");
});

test("完整流程（觀眾）：邀請的倒數與到期移除", () => {
  const clock = makeClock();
  const { center } = realCenter(clock);
  const { socket } = makeGuest(center, { clock });
  socket.fire("cohost:invited", { stream_id: "s1", invite_id: "i1", expires_in: 3, host_name: "主播", via: "invite" });
  const card = center.list.children[0];
  assert.equal(card.children[2].textContent, "剩 3 秒");
  clock.advance(1000);
  assert.equal(card.children[2].textContent, "剩 2 秒");
  clock.advance(2000);
  assert.equal(center.list.children.length, 0, "到期移除");
});
