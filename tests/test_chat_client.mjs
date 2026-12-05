/** Step 04：使用 mock DOM 測試實際 chat.js，不開啟瀏覽器或影音裝置。 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("../static/js/chat.js", import.meta.url), "utf8");
// 表情選單與 @提及：頁面上在 chat.js 之前載入，測試也放進同一個 context。
const composeSource = await readFile(new URL("../static/js/chat-compose.js", import.meta.url), "utf8");

function eventTarget() {
  return {
    listeners: new Map(),
    addEventListener(name, handler) {
      if (!this.listeners.has(name)) this.listeners.set(name, new Set());
      this.listeners.get(name).add(handler);
    },
    removeEventListener(name, handler) {
      const handlers = this.listeners.get(name);
      handlers?.delete(handler);
      if (handlers?.size === 0) this.listeners.delete(name);
    },
    dispatch(name, ...args) {
      // 真實 emitter 以 snapshot 派送；disconnect 內換 listeners 不會重複呼叫新一批。
      let result;
      for (const handler of [...(this.listeners.get(name) || [])]) result = handler(...args);
      return result;
    },
  };
}

function element() {
  const node = {
    ...eventTarget(),
    value: "", textContent: "", hidden: false, disabled: false, dataset: {}, style: {},
    scrollHeight: 100, scrollTop: 0, clientHeight: 100, children: [],
    classes: new Set(), attributes: new Map(),
    dispatch(name, extra = {}) {
      extra.preventDefault ??= () => {};
      return eventTarget().dispatch.call(this, name, extra);
    },
    append(...children) { this.children.push(...children); },
    // chat.js 以 DocumentFragment 整批替換；chat-compose.js 直接傳入多個節點。
    replaceChildren(...nodes) {
      this.children = nodes.length === 1 && nodes[0]?.isFragment ? [...nodes[0].children] : nodes;
    },
    setAttribute(name, value) { this.attributes.set(name, String(value)); },
    removeAttribute(name) { this.attributes.delete(name); },
    setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; },
    focus() { this.focused = true; },
  };
  node.classList = { toggle: (name, active) => active ? node.classes.add(name) : node.classes.delete(name) };
  Object.defineProperty(node, "innerHTML", {
    set() { throw new Error("使用者訊息不可交給 HTML parser"); },
  });
  return node;
}

// 訪客模板只有狀態列與訊息區，表單相關元素（含表情與 @提及選單）都不存在。
const FORM_IDS = new Set(["chat-form", "content", "send-button", "chat-error", "character-count", "chat-login-prompt",
  "emoji-toggle", "emoji-picker", "mention-menu"]);

function withChat({ guest = false, host = false, username, channel, historyBeforeConnect } = {}) {
  const ids = ["chat-form", "content", "send-button", "connection-status", "chat-error",
    "character-count", "messages", "empty-chat", "chat-login-prompt", "emoji-toggle", "emoji-picker", "mention-menu",
    "chat-pinned"];
  const elements = new Map(ids.map((id) => [id, element()]));
  elements.get("chat-login-prompt").hidden = true;
  // 置頂區與模板相同：預設隱藏，訪客頁也有。
  elements.get("chat-pinned").hidden = true;
  elements.get("mention-menu").id = "mention-menu";
  // 模板把登入帳號名稱放在表單的 data-username（不是帳號 id）。
  if (username !== undefined) elements.get("chat-form").dataset.username = username;
  elements.get("chat-form").requestSubmit = () => elements.get("chat-form").dispatch("submit");
  const conversation = element();
  const outgoing = [];
  const documentEvents = eventTarget();
  const windowEvents = eventTarget();
  const hostPanel = element();
  hostPanel.dataset.username = "Host";
  let ioCalls = 0;
  const sockets = [];
  function createSocket(settings) {
    const wire = eventTarget();
    const socket = {
      connected: false, active: false, listeners: wire.listeners, disconnectCount: 0, connectCount: 0,
      auth: settings.auth, pendingAcks: new Set(),
      io: { close() { throw new Error("聊天室不得關閉共用 Manager"); } },
      on(name, callback) { wire.addEventListener(name, callback); return this; },
      off(name, callback) { wire.removeEventListener(name, callback); return this; },
      server(name, payload) { wire.dispatch(name, payload); },
      connect() {
        if (this.connected) return this;
        this.active = this.connected = true;
        this.id = `chat-${sockets.indexOf(this)}-${++this.connectCount}`;
        if (historyBeforeConnect) this.server("chat:history", historyBeforeConnect);
        this.server("connect");
        return this;
      },
      clearAcks() {
        for (const ack of [...this.pendingAcks]) ack(new Error("test-only disconnected"));
      },
      transportClose() {
        this.connected = false;
        this.id = undefined;
        this.server("disconnect", "transport close");
        this.clearAcks();
      },
      disconnect() {
        this.disconnectCount += 1;
        const connected = this.connected;
        this.connected = this.active = false;
        this.id = undefined;
        if (connected) this.server("disconnect", "io client disconnect");
        this.clearAcks();
        return this;
      },
      timeout(milliseconds) {
        assert.equal(milliseconds, 7000);
        return { emit: (name, payload, callback) => {
          const ack = (...args) => { this.pendingAcks.delete(ack); callback(...args); };
          this.pendingAcks.add(ack);
          outgoing.push({ name, payload, ack });
        } };
      },
    };
    sockets.push(socket);
    return socket;
  }
  const document = {
    body: { dataset: { channel } },
    getElementById(id) {
      if (id === "host-chat") return host ? hostPanel : null;
      return guest && FORM_IDS.has(id) ? null : elements.get(id);
    },
    addEventListener: (...args) => documentEvents.addEventListener(...args),
    removeEventListener: (...args) => documentEvents.removeEventListener(...args),
    dispatchEvent: (event) => documentEvents.dispatch(event.type, event),
    querySelector(selector) { assert.equal(selector, ".conversation"); return conversation; },
    createElement: () => element(),
    createDocumentFragment: () => Object.assign(element(), { isFragment: true }),
  };
  const context = vm.createContext({
    document,
    window: windowEvents,
    RTCPeerConnection: class { constructor() { throw new Error("聊天室不得建立影音 peer"); } },
    MediaStream: class { constructor() { throw new Error("聊天室不得建立媒體串流"); } },
    // 主播管理按鈕以 CustomEvent 通知 interactions.js；測試只需要 type 與 detail。
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    io(namespace, settings) {
      ioCalls += 1;
      assert.equal(namespace, "/chat");
      assert.equal(settings.autoConnect, false);
      assert.deepEqual(settings.auth ? { ...settings.auth } : undefined, channel ? { channel } : undefined);
      return createSocket(settings);
    },
  });
  vm.runInContext(composeSource, context, { filename: "static/js/chat-compose.js" });
  vm.runInContext(source, context, { filename: "static/js/chat.js" });
  return { elements, conversation, outgoing, sockets, documentEvents, windowEvents, document,
    get socket() { return sockets.at(-1); }, get ioCalls() { return ioCalls; },
    runAgain: () => vm.runInContext(source, context, { filename: "static/js/chat.js" }),
    hide: (persisted = true) => windowEvents.dispatch("pagehide", { persisted }),
    show: (persisted = true) => windowEvents.dispatch("pageshow", { persisted }),
  };
}

const message = (id, content = "測試訊息", nickname = "帳號甲") => ({
  id, nickname, content, created_at: "2026-11-09T00:00:00.000+00:00",
});

test("聊天室以模板頻道綁定連線，重連仍保持同一頻道", () => {
  const context = withChat({ channel: "ch-test-room-a" });
  context.socket.disconnect();
  context.socket.connect();
  assert.equal(context.ioCalls, 1);
});

const listenerCount = (target, name) => target.listeners.get(name)?.size || 0;

test("歷史可先於 connect 抵達；重複初始化、pageshow 不重複加入或註冊", () => {
  const page = withChat({ channel: "ch-room-a", historyBeforeConnect: { messages: [message(1, "buffered")] } });
  assert.deepEqual(rowKeys(page.elements), ["1"]);
  assert.equal(page.elements.get("connection-status").dataset.connected, "true");
  page.runAgain();
  page.show(false);
  page.show(true);
  assert.equal(page.ioCalls, 1);
  assert.equal(page.socket.connectCount, 1);
  for (const handlers of page.socket.listeners.values()) assert.equal(handlers.size, 1);
  assert.equal(listenerCount(page.elements.get("chat-form"), "submit"), 1);
  assert.equal(listenerCount(page.documentEvents, "pointerdown"), 1);
  assert.equal(listenerCount(page.windowEvents, "pagehide"), 1);
});

test("離頁同步禁用發言、撤銷權限、清訊息與選單，僅斷開自己的 chat", () => {
  const page = withChat({ host: true, username: "Host", channel: "ch-room-a" });
  const { socket, elements } = page;
  socket.server("chat:history", { messages: [message(1)], pinned: message(1) });
  page.documentEvents.dispatch("host:permissions", { detail: { allowed: true, afterMessageId: 0 } });
  const oldAction = elements.get("messages").children[0].children.at(-1);
  elements.get("emoji-toggle").dispatch("click");
  const oldEmoji = elements.get("emoji-picker").children[0];
  elements.get("content").value = "保留草稿";
  elements.get("chat-form").dispatch("submit");
  assert.equal(socket.pendingAcks.size, 1);
  page.hide();
  page.hide();
  assert.equal(socket.disconnectCount, 1);
  assert.equal(socket.connected, false);
  assert.equal(socket.pendingAcks.size, 0);
  assert.equal(socket.listeners.size, 0);
  assert.equal(elements.get("send-button").disabled, true);
  assert.equal(elements.get("emoji-toggle").disabled, true);
  assert.equal(elements.get("connection-status").dataset.connected, "false");
  assert.deepEqual(rowKeys(elements), []);
  assert.equal(elements.get("chat-pinned").hidden, true);
  assert.equal(elements.get("emoji-picker").hidden, true);
  assert.equal(elements.get("emoji-picker").children.length, 0);
  assert.equal(listenerCount(oldEmoji, "click"), 0);
  assert.equal(listenerCount(oldAction, "click"), 0);
  assert.equal(page.documentEvents.listeners.size, 0);
  assert.equal(listenerCount(elements.get("content"), "input"), 0);
  assert.equal(listenerCount(elements.get("chat-form"), "submit"), 0);
  assert.equal(elements.get("content").value, "保留草稿");
  // 只有 BFCache 還原所需的固定 listeners 留在目前文件。
  assert.equal(listenerCount(page.windowEvents, "pageshow"), 1);
});

test("BFCache 反覆還原只建立一份當前 listeners，用原 canonical 頻道重新取紀錄", () => {
  const page = withChat({ channel: "ch-room-a", host: true });
  page.document.body.dataset.channel = "ch-forged-dom";
  for (let round = 0; round < 3; round++) {
    const old = page.socket;
    old.server("chat:history", { messages: [message(round + 1)] });
    old.server("chat:gift", giftLine(round + 1));
    page.hide();
    assert.deepEqual(rowKeys(page.elements), []);
    page.show();
    const current = page.socket;
    assert.notEqual(current, old);
    assert.deepEqual({ ...current.auth }, { channel: "ch-room-a" });
    assert.equal(old.listeners.size, 0);
    assert.equal(current.connectCount, 1);
    assert.equal(page.elements.get("send-button").disabled, true, "等待本次連線的歷史");
    current.server("chat:history", { messages: [message(90, "新的歷史")] });
    assert.deepEqual(rowKeys(page.elements), ["90"]);
    assert.equal(page.elements.get("messages").children[0].children.length, 2, "還原不保留舊管理權限");
    for (const handlers of current.listeners.values()) assert.equal(handlers.size, 1);
    assert.equal(listenerCount(page.elements.get("chat-form"), "submit"), 1);
    assert.equal(listenerCount(page.elements.get("emoji-toggle"), "click"), 1);
    assert.equal(listenerCount(page.documentEvents, "pointerdown"), 1);
    assert.equal(listenerCount(page.documentEvents, "host:permissions"), 1);
  }
  assert.equal(page.ioCalls, 4);
});

test("A 到 B 再返回 A，舊 Socket、history 與 ACK 不會污染目前頻道或清新草稿", () => {
  const a = withChat({ channel: "ch-room-a" });
  const old = a.socket;
  old.server("chat:history", { messages: [message(1, "A 舊紀錄")] });
  a.elements.get("content").value = "A 送出中";
  a.elements.get("chat-form").dispatch("submit");
  const oldAck = a.outgoing[0].ack;
  const oldHistory = [...old.listeners.get("chat:history")][0];
  const oldDeleted = [...old.listeners.get("chat:deleted")][0];
  a.hide();
  const b = withChat({ channel: "ch-room-b" });
  b.socket.server("chat:history", { messages: [message(2, "B 紀錄")] });
  oldHistory({ messages: [message(99, "A 遲到歷史")] });
  oldAck(null, { ok: true, message: message(99, "A 遲到確認") });
  assert.deepEqual(rowKeys(a.elements), []);
  assert.deepEqual(rowKeys(b.elements), ["2"]);
  b.hide();
  a.show();
  a.socket.server("chat:history", { messages: [message(3, "A 最新紀錄")] });
  a.elements.get("content").value = "返回後的新草稿";
  a.elements.get("content").dispatch("input");
  oldHistory({ messages: [message(99, "不能復活")] });
  oldDeleted({ id: 3 });
  oldAck(null, { ok: false, code: "AUTH_REQUIRED", error: "舊連線拒絕" });
  old.server("chat:message", message(100));
  assert.deepEqual(rowKeys(a.elements), ["3"]);
  assert.equal(a.elements.get("messages").children[0].children[1].textContent, "A 最新紀錄");
  assert.equal(a.elements.get("content").value, "返回後的新草稿");
  assert.equal(a.elements.get("send-button").disabled, false);
  assert.equal(a.elements.get("chat-login-prompt").hidden, true);
  assert.equal(b.socket.connected, false);
});

test("普通 transport 重連使舊 ACK、history callback 失效，保留同房墓碑與最新發言", () => {
  const page = withChat();
  const { socket, elements, outgoing } = page;
  socket.server("chat:history", { messages: [message(1, "私密原文")] });
  socket.server("chat:deleted", { id: 1 });
  elements.get("content").value = "第一則";
  elements.get("chat-form").dispatch("submit");
  const oldHistory = [...socket.listeners.get("chat:history")][0];
  socket.transportClose();
  assert.equal(elements.get("send-button").disabled, true);
  socket.connect();
  assert.equal(page.ioCalls, 1);
  oldHistory({ messages: [message(99, "前一代的歷史")], pinned: message(99) });
  socket.server("chat:history", { messages: [message(1, "舊快照原文")] });
  elements.get("content").value = "第二則";
  elements.get("chat-form").dispatch("submit");
  assert.equal(outgoing.length, 2);
  outgoing[0].ack(null, { ok: true, message: message(90, "第一則") });
  assert.equal(elements.get("send-button").textContent, "正在送出…", "舊 ACK 不解除新送出狀態");
  assert.deepEqual(rowKeys(elements), ["1"]);
  assert.equal(elements.get("messages").children[0].children[1].textContent, "此留言已由主播移除");
  outgoing[1].ack(null, { ok: true, message: message(2, "第二則") });
  assert.deepEqual(rowKeys(elements), ["1", "2"]);
  assert.equal(elements.get("content").value, "");
  assert.equal(listenerCount(socket, "disconnect"), 1);
});

test("登入已撤銷後 BFCache 返回不重連，舊 ACK 不恢復發言或管理權限", () => {
  const page = withChat({ host: true });
  const { socket, elements, outgoing } = page;
  socket.server("chat:history", { messages: [message(1)] });
  elements.get("content").value = "未送完";
  elements.get("chat-form").dispatch("submit");
  socket.server("chat:auth_required", { error: "已登出" });
  page.hide();
  page.show();
  page.show();
  outgoing[0].ack(null, { ok: true, message: message(2) });
  assert.equal(page.ioCalls, 1);
  assert.equal(socket.connected, false);
  assert.equal(elements.get("send-button").disabled, true);
  assert.equal(elements.get("chat-login-prompt").hidden, false);
  assert.equal(elements.get("content").value, "未送完");
  assert.match(elements.get("connection-status").textContent, /登入已失效/);
  assert.deepEqual(rowKeys(elements), []);
});

test("永久離頁移除還原 listeners，訪客 BFCache 返回仍只讀且不重複訊息", () => {
  const permanent = withChat();
  permanent.hide(false);
  assert.equal(permanent.windowEvents.listeners.size, 0);
  permanent.show();
  assert.equal(permanent.ioCalls, 1);
  const guest = withChat({ guest: true, channel: "ch-room-a" });
  guest.socket.server("chat:history", { messages: [message(1)] });
  guest.hide();
  guest.show();
  guest.socket.server("chat:history", { messages: [message(1), message(1)] });
  assert.deepEqual(rowKeys(guest.elements), ["1"]);
  assert.equal(guest.socket.listeners.has("chat:auth_required"), false);
  assert.equal(guest.outgoing.length, 0);
});

test("訪客唯讀：連上聊天室並顯示紀錄、即時訊息與禮物行，但沒有任何送出動作", () => {
  const context = withChat({ guest: true });
  const { socket, elements, outgoing } = context;
  assert.equal(context.ioCalls, 1);
  assert.equal(socket.connected, true);
  assert.equal(socket.listeners.has("chat:auth_required"), false, "訪客不處理登出事件");
  socket.server("chat:history", { messages: [message(1, "<b>歷史</b>")] });
  assert.match(elements.get("connection-status").textContent, /登入後即可發言/);
  assert.equal(elements.get("connection-status").dataset.connected, "true");
  socket.server("chat:message", message(2, "即時訊息"));
  socket.server("chat:gift", giftLine(9));
  assert.deepEqual(rowKeys(elements), ["1", "2", "gift-9"]);
  assert.equal(elements.get("messages").children[0].children[1].textContent, "<b>歷史</b>");
  assert.equal(outgoing.length, 0);
});

test("訪客連線失敗只顯示連線錯誤，不顯示重新登入提示", () => {
  const { socket, elements } = withChat({ guest: true });
  socket.active = false;
  socket.server("connect_error", new Error("test-only rejected"));
  assert.equal(socket.disconnectCount, 0);
  assert.match(elements.get("connection-status").textContent, /暫時無法連線/);
  assert.equal(elements.get("chat-login-prompt").hidden, true, "表單元素不存在，提示維持原狀");
});

test("伺服器限流時保留草稿並顯示提示，可再次送出", () => {
  const { socket, elements, outgoing } = withChat();
  socket.server("chat:history", { messages: [] });
  elements.get("content").value = "太快的訊息";
  elements.get("content").dispatch("input");
  elements.get("chat-form").dispatch("submit");
  outgoing[0].ack(null, { ok: false, code: "RATE_LIMITED", error: "發言太快，請稍後再試" });
  assert.equal(elements.get("chat-error").textContent, "發言太快，請稍後再試");
  assert.equal(elements.get("content").value, "太快的訊息");
  assert.equal(socket.disconnectCount, 0, "限流不是登入失效，不中斷連線");
  assert.equal(elements.get("send-button").disabled, false);
  elements.get("chat-form").dispatch("submit");
  assert.equal(outgoing.length, 2);
});

test("聊天紀錄依 ID 排序去重，帳號與 HTML 訊息只當作文字呈現", () => {
  const { socket, elements } = withChat();
  const html = '<img src=x onerror="alert(1)">';
  socket.server("chat:history", { messages: [message(3), message(1, html, "<b>帳號</b>"), message(3, "最新內容")] });
  const rows = elements.get("messages").children;
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((row) => row.dataset.messageId), ["1", "3"]);
  assert.equal(rows[0].children[0].children[0].textContent, "<b>帳號</b>");
  assert.equal(rows[0].children[1].textContent, html);
  assert.equal(rows[1].children[1].textContent, "最新內容");
  assert.equal(elements.get("empty-chat").hidden, true);
});

test("送出只包含 content，ACK 與廣播重複不產生第二列", () => {
  const { socket, elements, outgoing } = withChat();
  socket.server("chat:history", { messages: [] });
  elements.get("content").value = "  你好  ";
  elements.get("content").dispatch("input");
  elements.get("chat-form").dispatch("submit");
  assert.equal(outgoing.length, 1);
  assert.equal(outgoing[0].name, "chat:send");
  assert.deepEqual({ ...outgoing[0].payload }, { content: "你好" });
  const saved = message(1, "你好", "伺服器帳號");
  socket.server("chat:message", saved);
  outgoing[0].ack(null, { ok: true, message: saved });
  assert.equal(elements.get("messages").children.length, 1);
  assert.equal(elements.get("messages").children[0].children[0].children[0].textContent, "伺服器帳號");
  assert.equal(elements.get("content").value, "");
});

test("Unicode 訊息 200 字可送出，201 字及全空白不能送出", () => {
  const { socket, elements, outgoing } = withChat();
  socket.server("chat:history", { messages: [] });
  const content = elements.get("content");
  const form = elements.get("chat-form");
  for (const value of ["😀".repeat(201), " \n\t "]) {
    content.value = value;
    content.dispatch("input");
    assert.equal(elements.get("send-button").disabled, true);
    form.dispatch("submit");
  }
  assert.equal(outgoing.length, 0);
  content.value = "😀".repeat(200);
  content.dispatch("input");
  assert.equal(elements.get("character-count").textContent, "200 / 200 字");
  assert.equal(elements.get("send-button").disabled, false);
  form.dispatch("submit");
  assert.equal(outgoing.length, 1);
});

test("登出或工作階段失效後停止 chat 連線、保留草稿並顯示登入提示", () => {
  const { socket, elements, outgoing } = withChat();
  socket.server("chat:history", { messages: [] });
  elements.get("content").value = "未送出的草稿";
  elements.get("chat-form").dispatch("submit");
  outgoing[0].ack(null, { ok: false, code: "AUTH_REQUIRED", error: "登入已失效" });
  assert.equal(socket.disconnectCount, 1);
  assert.equal(elements.get("content").value, "未送出的草稿");
  assert.equal(elements.get("chat-login-prompt").hidden, false);
  assert.equal(elements.get("send-button").disabled, true);
  assert.match(elements.get("connection-status").textContent, /登入已失效/);
  elements.get("chat-form").dispatch("submit");
  assert.equal(outgoing.length, 1);
});

const giftLine = (id, nickname = "帳號甲") => ({
  id, nickname, gift_code: "rocket", gift_name: "火箭", emoji: "🚀", price: 200,
  created_at: "2026-11-11T00:00:00.000+00:00",
});
const rowKeys = (elements) => elements.get("messages").children.map((row) => (
  row.dataset.giftId ? `gift-${row.dataset.giftId}` : row.dataset.messageId
));

test("禮物行只以文字呈現，固定在收到當下最新訊息之後，重複或格式錯誤不顯示", () => {
  const { socket, elements } = withChat();
  socket.server("chat:history", { messages: [message(1), message(3)] });
  socket.server("chat:gift", giftLine(7, "<b>帳號</b>"));
  socket.server("chat:gift", giftLine(7));
  socket.server("chat:gift", { ...giftLine(8), price: "200" });
  socket.server("chat:message", message(4));
  socket.server("chat:message", message(2, "較晚抵達但 id 較小"));
  assert.deepEqual(rowKeys(elements), ["1", "2", "3", "gift-7", "4"]);
  const row = elements.get("messages").children[3];
  assert.equal(row.className, "chat-message chat-gift");
  assert.equal(row.children[0].children[0].textContent, "<b>帳號</b>");
  assert.equal(row.children[1].textContent, "🎁 送了 🚀 火箭（NT$200）");
});

test("禮物行另起一行以 textContent 顯示斗內留言；沒有留言或格式錯誤時不加留言行", () => {
  const { socket, elements } = withChat({ guest: true });
  socket.server("chat:history", { messages: [message(1)] });
  const xss = '<img src=x onerror="alert(1)"> 加油';
  socket.server("chat:gift", { ...giftLine(7), message: `  ${xss}  ` });
  socket.server("chat:gift", { ...giftLine(8), message: null });
  socket.server("chat:gift", { ...giftLine(9), message: { html: "<b>x</b>" } });
  socket.server("chat:gift", { ...giftLine(10), message: "   " });
  assert.deepEqual(rowKeys(elements), ["1", "gift-7", "gift-8", "gift-9", "gift-10"]);
  const [, withMessage, ...withoutMessage] = elements.get("messages").children;
  assert.equal(withMessage.children.length, 3);
  assert.equal(withMessage.children[1].textContent, "🎁 送了 🚀 火箭（NT$200）");
  assert.equal(withMessage.children[2].className, "message-content gift-message");
  assert.equal(withMessage.children[2].textContent, xss);
  for (const row of withoutMessage) assert.equal(row.children.length, 2);
});

test("歷史紀錄載入前收到的禮物，在載入後接在最新訊息之後", () => {
  const { socket, elements } = withChat();
  socket.server("chat:gift", giftLine(5));
  socket.server("chat:history", { messages: [message(1), message(2)] });
  socket.server("chat:message", message(3));
  assert.deepEqual(rowKeys(elements), ["1", "2", "gift-5", "3"]);
  assert.equal(elements.get("empty-chat").hidden, true);
});

test("網路暫斷保留草稿，namespace 拒絕則提示重新登入", () => {
  const { socket, elements } = withChat();
  socket.server("chat:history", { messages: [] });
  elements.get("content").value = "保留文字";
  socket.connected = false;
  socket.server("disconnect", "transport close");
  socket.server("connect_error", new Error("test-only network unavailable"));
  assert.equal(socket.disconnectCount, 0);
  assert.equal(elements.get("content").value, "保留文字");
  assert.equal(elements.get("chat-login-prompt").hidden, true);
  socket.active = false;
  socket.server("connect_error", new Error("Connection rejected by server"));
  assert.equal(socket.disconnectCount, 1);
  assert.equal(elements.get("chat-login-prompt").hidden, false);
});

test("刪除事件先於歷史或 ACK 到達也不復活原文，重新連線仍保留墓碑", () => {
  const { socket, elements } = withChat();
  socket.server("chat:deleted", { id: 1 });
  socket.server("chat:history", { messages: [message(1, "private original")] });
  socket.server("chat:message", message(1, "late original"));
  const row = elements.get("messages").children[0];
  assert.equal(row.children[1].textContent, "此留言已由主播移除");
  assert.ok(row.classes.has("message-deleted"));
  socket.transportClose();
  socket.connect();
  socket.server("chat:history", { messages: [message(1, "stale snapshot")] });
  assert.equal(elements.get("messages").children[0].children[1].textContent, "此留言已由主播移除");
});

test("只有主播管理頁收到有效權限才顯示刪除按鈕，停播立即移除按鈕", () => {
  const { socket, elements, documentEvents } = withChat({ host: true });
  socket.server("chat:history", { messages: [message(1, "viewer"), message(2, "own", "Host")] });
  assert.equal(elements.get("messages").children[0].children.length, 2);
  // afterMessageId: 0 代表這場開播前沒有任何留言，所有觀眾留言都屬於本場。
  documentEvents.dispatch("host:permissions", { detail: { allowed: true, afterMessageId: 0 } });
  assert.equal(elements.get("messages").children[0].children[2].textContent, "刪除留言");
  // 自己的留言沒有刪除按鈕（可以置頂，見下方置頂的測試）。
  assert.ok(!elements.get("messages").children[1].children.some((node) => node.textContent === "刪除留言"));
  documentEvents.dispatch("host:permissions", { detail: { allowed: false } });
  assert.equal(elements.get("messages").children[0].children.length, 2);
});

test("/chat 單獨斷線再連上後，依原本的主播權限恢復刪除按鈕", () => {
  const { socket, elements, documentEvents } = withChat({ host: true });
  const rows = () => elements.get("messages").children;
  socket.server("chat:history", { messages: [message(1, "viewer")] });
  documentEvents.dispatch("host:permissions", { detail: { allowed: true, afterMessageId: 0 } });
  assert.equal(rows()[0].children[2].textContent, "刪除留言");
  // 只有 /chat 斷線；投票／管理連線（/webrtc）沒有斷，不會再送一次 host:permissions。
  socket.connected = false;
  socket.server("disconnect", "transport close");
  assert.equal(rows()[0].children.length, 2, "聊天室斷線期間不顯示刪除按鈕");
  socket.connected = true;
  socket.server("connect");
  socket.server("chat:history", { messages: [message(1, "viewer"), message(2, "after reconnect")] });
  assert.equal(rows()[0].children[2]?.textContent, "刪除留言");
  assert.equal(rows()[1].children[2]?.textContent, "刪除留言");
  // 權限撤銷（停播、管理連線中斷）仍立即移除按鈕，重新連上也不會恢復。
  documentEvents.dispatch("host:permissions", { detail: { allowed: false } });
  assert.ok(rows().every((row) => row.children.length === 2));
  socket.connected = false;
  socket.server("disconnect", "transport close");
  socket.connected = true;
  socket.server("connect");
  socket.server("chat:history", { messages: [message(1, "viewer")] });
  assert.ok(rows().every((row) => row.children.length === 2));
});

test("刪除按鈕只出現在本場留言（id 大於起點）；不知道起點時一律不顯示", () => {
  const { socket, elements, documentEvents } = withChat({ host: true });
  socket.server("chat:history", {
    messages: [message(1, "earlier stream"), message(2, "current stream"), message(3, "own", "Host")],
  });
  const rows = () => elements.get("messages").children;
  documentEvents.dispatch("host:permissions", { detail: { allowed: true } });
  assert.ok(rows().every((row) => row.children.length === 2), "沒有起點時不顯示刪除按鈕");
  documentEvents.dispatch("host:permissions", { detail: { allowed: true, afterMessageId: 1 } });
  assert.equal(rows()[0].children.length, 2, "上一場的留言沒有刪除按鈕");
  assert.equal(rows()[1].children[2].textContent, "刪除留言");
  assert.ok(!rows()[2].children.some((node) => node.textContent === "刪除留言"), "自己的留言沒有刪除按鈕");
});

// ===== 名字顏色與主播徽章 =====
const HOST_KEY = "a".repeat(16);
const VIEWER_KEY = "b".repeat(16);
const withIdentity = (row, author, color) => ({ ...row, author, color });
// 每列的 meta：[徽章?, 名字, 時間]。
const meta = (row) => row.children[0].children;
const nameOf = (row) => meta(row).find((part) => part.className?.startsWith("message-nickname"));
const badgeOf = (row) => meta(row).find((part) => part.className?.includes("chat-badge"));

test("帳號名字使用伺服器算出的顏色；沒有帳號的舊匿名訊息與格式錯誤的顏色顯示灰色", () => {
  const { socket, elements } = withChat({ guest: true });
  socket.server("chat:history", { host: null, messages: [
    withIdentity(message(1, "舊匿名訊息", "歷史匿名"), null, null),
    withIdentity(message(2, "帳號訊息"), VIEWER_KEY, "#38bdf8"),
    withIdentity(message(3, "奇怪顏色"), VIEWER_KEY, "red; background: url(x)"),
    message(4, "舊版伺服器沒有這兩個欄位"),
  ] });
  const rows = elements.get("messages").children;
  assert.equal(nameOf(rows[0]).style.color, undefined);
  assert.ok(nameOf(rows[0]).classes.has("message-guest"), "舊匿名訊息為灰色");
  assert.equal(nameOf(rows[1]).style.color, "#38bdf8");
  assert.equal(nameOf(rows[1]).classes.has("message-guest"), false);
  for (const row of rows.slice(2)) {
    assert.equal(nameOf(row).style.color, undefined, "格式不符的顏色不寫進 style");
    assert.ok(nameOf(row).classes.has("message-guest"));
  }
  // 沒有直播（主播代號 null）時，沒有帳號（author null）的訊息也不會被當成主播。
  assert.ok(rows.every((row) => badgeOf(row) === undefined));
});

test("主播徽章：只有 author 等於目前主播代號的訊息有徽章，放在名字前面；開播、停播即時重畫", () => {
  const { socket, elements } = withChat({ guest: true });
  const rows = () => elements.get("messages").children;
  socket.server("chat:history", { host: HOST_KEY, messages: [
    withIdentity(message(1, "主播開播前的留言", "Host"), HOST_KEY, "#ff7a7a"),
    withIdentity(message(2, "觀眾留言", "Viewer"), VIEWER_KEY, "#4ade80"),
    withIdentity(message(3, "同名的舊匿名訊息", "Host"), null, null),
  ] });
  const badge = badgeOf(rows()[0]);
  assert.equal(badge.textContent, "主播");
  assert.equal(badge.className, "chat-badge chat-badge-broadcaster");
  assert.equal(meta(rows()[0])[0], badge, "徽章在名字前面");
  assert.equal(meta(rows()[0])[1].textContent, "Host");
  assert.equal(nameOf(rows()[0]).style.color, "#ff7a7a", "主播名字同樣有自己的顏色");
  assert.equal(badgeOf(rows()[1]), undefined);
  assert.equal(badgeOf(rows()[2]), undefined, "名稱相同但沒有帳號，不加徽章");
  socket.server("chat:message", withIdentity(message(4, "直播中發言", "Host"), HOST_KEY, "#ff7a7a"));
  assert.equal(badgeOf(rows()[3]).textContent, "主播");
  // 停播：徽章全部消失；訊息本身不變。
  socket.server("chat:host", { host: null });
  assert.ok(rows().every((row) => badgeOf(row) === undefined));
  assert.equal(rows().length, 4);
  // 換另一個帳號開播。
  socket.server("chat:host", { host: VIEWER_KEY });
  assert.equal(badgeOf(rows()[1]).textContent, "主播");
  assert.equal(badgeOf(rows()[0]), undefined);
  // 格式不符的主播代號當作沒有直播。
  socket.server("chat:host", { host: "<b>x</b>" });
  assert.ok(rows().every((row) => badgeOf(row) === undefined));
});

test("禮物行的送禮者名字也用帳號顏色；刪除的留言保留名字顏色", () => {
  const { socket, elements } = withChat({ guest: true });
  socket.server("chat:history", { host: HOST_KEY, messages: [
    withIdentity(message(1, "會被刪的留言", "Viewer"), VIEWER_KEY, "#a78bfa"),
  ] });
  socket.server("chat:gift", { ...giftLine(7, "Viewer"), author: VIEWER_KEY, color: "#a78bfa" });
  socket.server("chat:deleted", { id: 1 });
  const [deleted, gift] = elements.get("messages").children;
  assert.equal(nameOf(deleted).style.color, "#a78bfa");
  assert.equal(deleted.children[1].textContent, "此留言已由主播移除");
  assert.equal(gift.className, "chat-message chat-gift");
  assert.equal(nameOf(gift).style.color, "#a78bfa");
});

// ===== 表情選單與 @提及 =====
const keyEvent = (key, extra = {}) => ({
  key, shiftKey: false, isComposing: false, defaultPrevented: false,
  preventDefault() { this.defaultPrevented = true; }, ...extra,
});
// 直接把事件物件交給 listener，才看得到 preventDefault 的結果。
const press = (target, event) => { target.dispatch("keydown", event); return event; };
// 模擬打字：改內容、游標移到最後，觸發 input。
function typeInto(elements, value, caret = value.length) {
  const content = elements.get("content");
  content.value = value;
  content.selectionStart = content.selectionEnd = caret;
  content.dispatch("input");
}

test("表情選單：按鈕打開 40 個表情，點一下插在游標位置並更新字數，Esc 關閉並回到輸入框；訪客沒有選單", () => {
  const { socket, elements, outgoing } = withChat({ username: "我" });
  socket.server("chat:history", { messages: [] });
  const toggle = elements.get("emoji-toggle");
  const panel = elements.get("emoji-picker");
  const content = elements.get("content");
  assert.equal(panel.hidden, true);
  assert.equal(panel.children.length, 40);
  typeInto(elements, "你好嗎", 2);
  toggle.dispatch("click");
  assert.equal(panel.hidden, false);
  assert.equal(toggle.attributes.get("aria-expanded"), "true");
  panel.children[0].dispatch("click");
  assert.equal(content.value, "你好😀嗎");
  assert.equal(content.selectionStart, 4, "游標移到插入的表情後面");
  assert.equal(elements.get("character-count").textContent, "4 / 200 字");
  assert.equal(elements.get("send-button").disabled, false);
  panel.children[24].dispatch("click");
  assert.equal(content.value, "你好😀❤️嗎", "選單保持開啟，可以連續插入");
  assert.equal(press(panel, keyEvent("Escape")).defaultPrevented, true);
  assert.equal(panel.hidden, true);
  assert.equal(content.focused, true);
  // 插入後超過 200 字：和打字一樣提示並停用送出，不會偷偷截斷。
  typeInto(elements, "a".repeat(199));
  toggle.dispatch("click");
  panel.children[0].dispatch("click");
  assert.equal(elements.get("character-count").textContent, "200 / 200 字");
  panel.children[0].dispatch("click");
  assert.equal(elements.get("send-button").disabled, true);
  assert.equal(elements.get("chat-error").textContent, "訊息最多 200 字。");
  assert.equal(outgoing.length, 0, "插入表情不會送出訊息");
  const guest = withChat({ guest: true });
  guest.socket.server("chat:history", { messages: [] });
  assert.equal(guest.outgoing.length, 0);
});

test("登入失效時表情按鈕停用並關閉選單；送出成功後清空並關閉選單", () => {
  const { socket, elements, outgoing } = withChat({ username: "我" });
  socket.server("chat:history", { messages: [] });
  const toggle = elements.get("emoji-toggle");
  const panel = elements.get("emoji-picker");
  typeInto(elements, "嗨");
  toggle.dispatch("click");
  elements.get("chat-form").dispatch("submit");
  outgoing[0].ack(null, { ok: true, message: message(1, "嗨", "我") });
  assert.equal(elements.get("content").value, "");
  assert.equal(panel.hidden, true);
  toggle.dispatch("click");
  socket.server("chat:auth_required", { error: "已登出" });
  assert.equal(toggle.disabled, true);
  assert.equal(panel.hidden, true);
});

test("@提及：只列出最近發言的帳號（不含自己），Enter 選名稱而不送出；選單關閉後 Enter 才送出", () => {
  const { socket, elements, outgoing } = withChat({ username: "我" });
  socket.server("chat:history", { host: null, messages: [
    withIdentity(message(1, "早", "Alice"), VIEWER_KEY, "#38bdf8"),
    withIdentity(message(2, "安", "小明"), HOST_KEY, "#ff7a7a"),
    withIdentity(message(3, "我的留言", "我"), "c".repeat(16), "#4ade80"),
    withIdentity(message(4, "舊匿名", "Anon"), null, null),
  ] });
  socket.server("chat:message", withIdentity(message(5, "晚", "alfred"), "d".repeat(16), "#a78bfa"));
  const menu = elements.get("mention-menu");
  const content = elements.get("content");
  typeInto(elements, "@");
  assert.equal(menu.hidden, false);
  assert.deepEqual(menu.children.map((option) => option.textContent), ["@alfred", "@小明", "@Alice"], "由新到舊");
  typeInto(elements, "嗨 @A");
  assert.deepEqual(menu.children.map((option) => option.textContent), ["@alfred", "@Alice"], "不分大小寫");
  assert.equal(press(content, keyEvent("ArrowDown")).defaultPrevented, true);
  assert.equal(press(content, keyEvent("Enter")).defaultPrevented, true);
  assert.equal(content.value, "嗨 @Alice ");
  assert.equal(menu.hidden, true);
  assert.equal(outgoing.length, 0, "選名稱的 Enter 不送出訊息");
  assert.equal(elements.get("character-count").textContent, "8 / 200 字");
  press(content, keyEvent("Enter"));
  assert.equal(outgoing.length, 1);
  assert.deepEqual({ ...outgoing[0].payload }, { content: "嗨 @Alice" }, "伺服器只收到純文字");
  // Esc 只關閉選單（不讓劇場模式一起關），也不送出。
  typeInto(elements, "@小");
  assert.equal(press(content, keyEvent("Escape")).defaultPrevented, true);
  assert.equal(menu.hidden, true);
  assert.equal(outgoing.length, 1);
  // email、失去焦點都不顯示選單。
  typeInto(elements, "me@al");
  assert.equal(menu.hidden, true);
  typeInto(elements, "@al");
  content.dispatch("blur");
  assert.equal(menu.hidden, true);
});

test("有人 @ 你的訊息整列標示並加「@你」；自己的、已移除的、名稱接著其他字的不標示；訪客不標示", () => {
  const { socket, elements } = withChat({ username: "Alice" });
  socket.server("chat:history", { host: null, messages: [
    withIdentity(message(1, "@alice 在嗎？", "小明"), VIEWER_KEY, "#38bdf8"),
    withIdentity(message(2, "嗨＠ＡＬＩＣＥ", "小華"), VIEWER_KEY, "#38bdf8"),
    withIdentity(message(3, "我自己 @Alice", "Alice"), HOST_KEY, "#ff7a7a"),
    withIdentity(message(4, "@Alice123 不是你", "小明"), VIEWER_KEY, "#38bdf8"),
    withIdentity(message(5, "<b>@Alice</b>", "小明"), VIEWER_KEY, "#38bdf8"),
    withIdentity(message(6, "會被刪的 @Alice", "小明"), VIEWER_KEY, "#38bdf8"),
  ] });
  socket.server("chat:deleted", { id: 6 });
  const rows = elements.get("messages").children;
  const marked = rows.filter((row) => row.classes.has("chat-mention")).map((row) => row.dataset.messageId);
  assert.deepEqual(marked, ["1", "2", "5"]);
  const label = meta(rows[0]).at(-1);
  assert.equal(label.className, "chat-mention-label");
  assert.equal(label.textContent, "@你");
  assert.equal(rows[4].children[1].textContent, "<b>@Alice</b>", "標示不改變訊息內容，仍只當作文字");
  assert.equal(meta(rows[2]).some((part) => part.className === "chat-mention-label"), false);
  // 新訊息即時標示。
  socket.server("chat:message", withIdentity(message(7, "謝謝 @Alice！", "小華"), VIEWER_KEY, "#38bdf8"));
  assert.ok(elements.get("messages").children.at(-1).classes.has("chat-mention"));
  const guest = withChat({ guest: true });
  guest.socket.server("chat:history", { messages: [withIdentity(message(1, "@Alice"), VIEWER_KEY, "#38bdf8")] });
  assert.equal(guest.elements.get("messages").children[0].classes.has("chat-mention"), false);
});

test("重新連線時以新的歷史紀錄更新主播代號", () => {
  const { socket, elements } = withChat({ guest: true });
  const host = withIdentity(message(1, "主播", "Host"), HOST_KEY, "#ff7a7a");
  socket.server("chat:history", { host: HOST_KEY, messages: [host] });
  assert.ok(badgeOf(elements.get("messages").children[0]));
  socket.connected = false;
  socket.server("disconnect", "transport close");
  socket.connected = true;
  socket.server("connect");
  // 斷線期間主播停播；重新連上時的歷史紀錄沒有主播。
  socket.server("chat:history", { host: null, messages: [host] });
  assert.equal(badgeOf(elements.get("messages").children[0]), undefined);
});

// ===== 置頂訊息 =====
const pinnedParts = (elements) => elements.get("chat-pinned").children;
const pinnedItem = (elements) => pinnedParts(elements)[1];

test("置頂訊息：訪客也看得到，隨歷史紀錄或 chat:pinned 顯示在聊天紀錄上方，內容只當作文字", () => {
  const { socket, elements } = withChat({ guest: true });
  const box = elements.get("chat-pinned");
  socket.server("chat:history", { host: HOST_KEY, messages: [message(1)], pinned: null });
  assert.equal(box.hidden, true);
  const xss = '<img src=x onerror="alert(1)">';
  const pinned = withIdentity(message(1, xss, "Host"), HOST_KEY, "#ff7a7a");
  socket.server("chat:pinned", { message: pinned });
  assert.equal(box.hidden, false);
  assert.equal(pinnedParts(elements)[0].textContent, "📌 置頂訊息");
  assert.equal(pinnedItem(elements).children[1].textContent, xss);
  assert.equal(pinnedItem(elements).className, "chat-message chat-pinned-message");
  assert.ok(badgeOf(pinnedItem(elements)), "主播的訊息在置頂區也有主播徽章");
  assert.equal(nameOf(pinnedItem(elements)).style.color, "#ff7a7a");
  assert.equal(pinnedParts(elements).length, 2, "訪客沒有取消按鈕");
  // 置頂區是 aria-live：新訊息進來時不重建，螢幕閱讀器不會重複朗讀。
  const shown = pinnedItem(elements);
  socket.server("chat:message", message(2, "新訊息"));
  assert.equal(pinnedItem(elements), shown);
  // 停播：主播代號清除、置頂由伺服器清除。
  socket.server("chat:host", { host: null });
  assert.equal(badgeOf(pinnedItem(elements)), undefined);
  socket.server("chat:pinned", { message: null });
  assert.equal(box.hidden, true);
  assert.equal(pinnedParts(elements).length, 0);
  // 新連線的歷史紀錄帶著目前的置頂；格式錯誤當作沒有。
  socket.server("chat:history", { messages: [], pinned: message(9, "連線時就有的置頂") });
  assert.equal(pinnedItem(elements).children[1].textContent, "連線時就有的置頂");
  for (const value of [{ id: "9", nickname: "x", content: "x", created_at: "x" }, { id: 9 }, "x", 5]) {
    socket.server("chat:pinned", { message: value });
    assert.equal(box.hidden, true, JSON.stringify(value));
  }
});

test("置頂訊息被刪除時不再顯示原文", () => {
  const { socket, elements } = withChat({ guest: true });
  socket.server("chat:history", { messages: [message(3, "原文")], pinned: message(3, "原文") });
  assert.equal(elements.get("chat-pinned").hidden, false);
  socket.server("chat:deleted", { id: 3 });
  assert.equal(elements.get("chat-pinned").hidden, true);
  // 刪除後才遲到的置頂通知也不顯示原文。
  socket.server("chat:pinned", { message: message(3, "原文") });
  assert.equal(elements.get("chat-pinned").hidden, true);
});

test("主播後台：本場留言（含自己的）有「置頂」，置頂中的那則與置頂區有「取消置頂」，權限撤銷就消失", () => {
  const { socket, elements, documentEvents } = withChat({ host: true });
  const dispatched = [];
  documentEvents.addEventListener("host:pin-message", (event) => dispatched.push(["pin", event.detail.id]));
  documentEvents.addEventListener("host:unpin-message", (event) => dispatched.push(["unpin", event.detail.id]));
  socket.server("chat:history", { messages: [message(1, "上一場"), message(2, "觀眾"), message(3, "own", "Host")] });
  const rows = () => elements.get("messages").children;
  const buttonOf = (row, text) => row.children.find((node) => node.textContent === text);
  assert.ok(rows().every((row) => !buttonOf(row, "置頂")), "沒有權限時沒有置頂按鈕");
  documentEvents.dispatch("host:permissions", { detail: { allowed: true, afterMessageId: 1 } });
  assert.equal(buttonOf(rows()[0], "置頂"), undefined, "上一場的留言不能置頂");
  assert.equal(rows()[1].children[2].textContent, "刪除留言", "刪除按鈕維持原位");
  assert.equal(rows()[1].children[3].textContent, "置頂");
  assert.ok(buttonOf(rows()[2], "置頂"), "主播自己的留言也可以置頂");
  buttonOf(rows()[2], "置頂").dispatch("click");
  assert.deepEqual(dispatched, [["pin", 3]]);
  socket.server("chat:pinned", { message: message(3, "own", "Host") });
  assert.ok(buttonOf(rows()[2], "取消置頂"));
  assert.equal(buttonOf(rows()[2], "置頂"), undefined);
  const unpin = pinnedParts(elements)[2];
  assert.equal(unpin.textContent, "取消置頂");
  unpin.dispatch("click");
  assert.deepEqual(dispatched.at(-1), ["unpin", 3]);
  // 聊天室斷線或權限撤銷：按鈕消失，置頂內容照常顯示。
  socket.connected = false;
  socket.server("disconnect", "transport close");
  assert.equal(pinnedParts(elements).length, 2);
  socket.connected = true;
  socket.server("connect");
  documentEvents.dispatch("host:permissions", { detail: { allowed: false } });
  assert.equal(pinnedParts(elements).length, 2);
  assert.ok(rows().every((row) => !buttonOf(row, "置頂") && !buttonOf(row, "取消置頂")));
  // 已移除的留言不能置頂。
  documentEvents.dispatch("host:permissions", { detail: { allowed: true, afterMessageId: 1 } });
  socket.server("chat:deleted", { id: 2 });
  assert.equal(buttonOf(rows()[1], "置頂"), undefined);
});

test("PR20 兩主播四觀眾的獨立聊天室 VM：訊息、禮物、置頂及管理權限交錯不共用狀態", () => {
  const createRoom = (channel) => [
    withChat({ channel, host: true, username: "Host" }),
    withChat({ channel, username: `${channel}-viewer-1` }),
    withChat({ channel, username: `${channel}-viewer-2` }),
  ];
  const a = createRoom("ch-room-a");
  const b = createRoom("ch-room-b");
  const all = [...a, ...b];
  try {
    // 房間識別由連線綁定；這裡明確派送各房事件，後端分流另由 Socket.IO 整合測試驗證。
    for (const [room, label] of [[a, "A"], [b, "B"]]) {
      for (const page of room) {
        page.socket.server("chat:history", { messages: [message(1, `${label} 的紀錄`)] });
        page.socket.server("chat:pinned", { message: message(1, `${label} 的公告`) });
        page.socket.server("chat:gift", { ...giftLine(1), message: `${label} 的禮物留言` });
      }
      room[0].documentEvents.dispatch("host:permissions", { detail: { allowed: true, afterMessageId: 0 } });
    }
    for (const [room, label] of [[a, "A"], [b, "B"]]) {
      for (const page of room) {
        assert.deepEqual(rowKeys(page.elements), ["1", "gift-1"]);
        assert.equal(page.elements.get("messages").children[0].children[1].textContent, `${label} 的紀錄`);
        assert.equal(pinnedItem(page.elements).children[1].textContent, `${label} 的公告`);
        assert.equal(page.elements.get("messages").children[1].children[2].textContent, `${label} 的禮物留言`);
      }
      assert.ok(room[0].elements.get("messages").children[0].children.some((node) => node.textContent === "刪除留言"));
      for (const viewer of room.slice(1)) assert.equal(viewer.elements.get("messages").children[0].children.length, 2);
    }
    // 同時保有兩個房間的送出中 ACK，A 停播／撤銷管理權限時不能解除 B 的送出狀態。
    for (const [viewer, text] of [[a[1], "A 新訊息"], [b[1], "B 新訊息"]]) {
      viewer.elements.get("content").value = text;
      viewer.elements.get("chat-form").dispatch("submit");
      assert.equal(viewer.socket.pendingAcks.size, 1);
    }
    for (const page of a) {
      page.socket.server("chat:deleted", { id: 1 });
      page.socket.server("chat:pinned", { message: null });
      page.socket.server("chat:host", { host: null });
    }
    a[0].documentEvents.dispatch("host:permissions", { detail: { allowed: false } });
    a[1].socket.server("chat:auth_required", { error: "A 已登出" });
    a[1].outgoing[0].ack(null, { ok: true, message: message(2, "遲到的 A ACK") });
    for (const page of a) {
      assert.equal(page.elements.get("messages").children[0].children[1].textContent, "此留言已由主播移除");
      assert.equal(page.elements.get("chat-pinned").hidden, true);
    }
    for (const page of b) {
      assert.equal(page.socket.connected, true);
      assert.equal(page.elements.get("messages").children[0].children[1].textContent, "B 的紀錄");
      assert.equal(page.elements.get("chat-pinned").hidden, false);
      assert.equal(pinnedItem(page.elements).children[1].textContent, "B 的公告");
      assert.equal(page.socket.connectCount, 1);
    }
    assert.equal(b[1].elements.get("send-button").textContent, "正在送出…");
    assert.equal(b[1].socket.pendingAcks.size, 1);
    assert.ok(b[0].elements.get("messages").children[0].children.some((node) => node.textContent === "刪除留言"));
    b[1].outgoing[0].ack(null, { ok: true, message: message(2, "B 新訊息") });
    assert.equal(b[1].elements.get("content").value, "");
    assert.deepEqual(rowKeys(b[1].elements), ["1", "gift-1", "2"]);
    assert.deepEqual(rowKeys(b[2].elements), ["1", "gift-1"], "ACK 只更新發送者，其他觀眾等待各自伺服器事件");
    b[2].socket.server("chat:message", message(2, "B 新訊息"));
    assert.deepEqual(rowKeys(b[2].elements), ["1", "gift-1", "2"]);
  } finally {
    for (const page of all) page.hide(false);
  }
  for (const page of all) {
    assert.equal(page.socket.connected, false);
    assert.equal(page.socket.pendingAcks.size, 0);
    assert.equal(page.socket.listeners.size, 0);
    assert.equal(page.windowEvents.listeners.size, 0);
    assert.equal(page.documentEvents.listeners.size, 0);
  }
});

test("PR20 A 觀眾反覆 BFCache 與 transport 重連，四個其他分頁不重連、不失去草稿或管理權限", () => {
  const a = withChat({ channel: "ch-room-a", username: "A1" });
  const others = [
    withChat({ channel: "ch-room-a", username: "A2" }),
    withChat({ channel: "ch-room-b", host: true, username: "Host" }),
    withChat({ channel: "ch-room-b", username: "B1" }),
    withChat({ channel: "ch-room-b", username: "B2" }),
  ];
  const all = [a, ...others];
  try {
    for (const [index, page] of all.entries()) {
      page.socket.server("chat:history", { messages: [message(1, `page-${index}`)] });
      page.elements.get("content").value = `draft-${index}`;
    }
    const otherHost = others[1];
    otherHost.documentEvents.dispatch("host:permissions", { detail: { allowed: true, afterMessageId: 0 } });
    for (let round = 0; round < 4; round += 1) {
      const previous = a.socket;
      const staleHistory = [...previous.listeners.get("chat:history")][0];
      a.hide();
      a.show();
      a.show();
      staleHistory({ messages: [message(999, "舊歷史")], pinned: message(999) });
      a.socket.server("chat:history", { messages: [message(100 + round, "A 的當前歷史")] });
      a.socket.transportClose();
      a.socket.connect();
      a.socket.server("chat:history", { messages: [message(100 + round, "A 的重連歷史")] });
      assert.deepEqual(rowKeys(a.elements), [String(100 + round)]);
      assert.equal(a.elements.get("content").value, "draft-0");
      assert.equal(listenerCount(a.elements.get("chat-form"), "submit"), 1);
      assert.equal(a.socket.connectCount, 2);
      for (const [index, page] of others.entries()) {
        assert.equal(page.ioCalls, 1);
        assert.equal(page.socket.connectCount, 1);
        assert.equal(page.socket.connected, true);
        assert.equal(page.elements.get("content").value, `draft-${index + 1}`);
        assert.deepEqual(rowKeys(page.elements), ["1"]);
        assert.equal(listenerCount(page.elements.get("chat-form"), "submit"), 1);
      }
      assert.ok(otherHost.elements.get("messages").children[0].children.some((node) => node.textContent === "刪除留言"));
    }
    assert.equal(a.ioCalls, 5);
    for (const old of a.sockets.slice(0, -1)) {
      assert.equal(old.connected, false);
      assert.equal(old.listeners.size, 0);
      assert.equal(old.pendingAcks.size, 0);
    }
  } finally {
    for (const page of all) page.hide(false);
  }
});
