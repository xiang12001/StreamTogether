/** Step 04：使用 mock DOM 測試實際 chat.js，不開啟瀏覽器或影音裝置。 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("../static/js/chat.js", import.meta.url), "utf8");

function element() {
  const node = {
    value: "", textContent: "", hidden: false, disabled: false, dataset: {}, style: {},
    scrollHeight: 100, scrollTop: 0, clientHeight: 100, children: [], listeners: new Map(),
    classes: new Set(),
    addEventListener(name, handler) { this.listeners.set(name, handler); },
    dispatch(name, extra = {}) {
      return this.listeners.get(name)?.({ preventDefault() {}, ...extra });
    },
    append(...children) { this.children.push(...children); },
    replaceChildren(fragment) { this.children = [...fragment.children]; },
    focus() { this.focused = true; },
  };
  node.classList = { toggle: (name, active) => active ? node.classes.add(name) : node.classes.delete(name) };
  Object.defineProperty(node, "innerHTML", {
    set() { throw new Error("使用者訊息不可交給 HTML parser"); },
  });
  return node;
}

// 訪客模板只有狀態列與訊息區，表單相關元素都不存在。
const FORM_IDS = new Set(["chat-form", "content", "send-button", "chat-error", "character-count", "chat-login-prompt"]);

function withChat({ guest = false, host = false } = {}) {
  const ids = ["chat-form", "content", "send-button", "connection-status", "chat-error",
    "character-count", "messages", "empty-chat", "chat-login-prompt"];
  const elements = new Map(ids.map((id) => [id, element()]));
  elements.get("chat-login-prompt").hidden = true;
  elements.get("chat-form").requestSubmit = () => elements.get("chat-form").dispatch("submit");
  const conversation = element();
  const outgoing = [];
  const documentEvents = new Map();
  const hostPanel = element();
  hostPanel.dataset.username = "Host";
  let ioCalls = 0;
  const socket = {
    connected: false, active: true, listeners: new Map(), disconnectCount: 0,
    on(name, callback) { this.listeners.set(name, callback); return this; },
    server(name, payload) { this.listeners.get(name)?.(payload); },
    connect() { this.connected = true; this.server("connect"); },
    disconnect() {
      this.disconnectCount += 1;
      this.connected = false;
      this.active = false;
      this.server("disconnect", "io client disconnect");
    },
    timeout(milliseconds) {
      assert.equal(milliseconds, 7000);
      return { emit: (name, payload, ack) => outgoing.push({ name, payload, ack }) };
    },
  };
  vm.runInNewContext(source, {
    document: {
      getElementById(id) {
        if (id === "host-chat") return host ? hostPanel : null;
        return guest && FORM_IDS.has(id) ? null : elements.get(id);
      },
      addEventListener: (name, handler) => documentEvents.set(name, handler),
      dispatchEvent: (event) => documentEvents.get(event.type)?.(event),
      querySelector(selector) { assert.equal(selector, ".conversation"); return conversation; },
      createElement: () => element(),
      createDocumentFragment: () => element(),
    },
    io(namespace, settings) {
      ioCalls += 1;
      assert.equal(namespace, "/chat");
      assert.equal(settings.autoConnect, false);
      return socket;
    },
  }, { filename: "static/js/chat.js" });
  return { elements, conversation, outgoing, socket, documentEvents, get ioCalls() { return ioCalls; } };
}

const message = (id, content = "測試訊息", nickname = "帳號甲") => ({
  id, nickname, content, created_at: "2026-11-09T00:00:00.000+00:00",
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
  assert.equal(row.children[1].textContent, "🎁 送了 🚀 火箭（200 點）");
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
  assert.equal(withMessage.children[1].textContent, "🎁 送了 🚀 火箭（200 點）");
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
  socket.server("disconnect");
  socket.server("chat:history", { messages: [message(1, "stale snapshot")] });
  assert.equal(elements.get("messages").children[0].children[1].textContent, "此留言已由主播移除");
});

test("只有主播管理頁收到有效權限才顯示刪除按鈕，停播立即移除按鈕", () => {
  const { socket, elements, documentEvents } = withChat({ host: true });
  socket.server("chat:history", { messages: [message(1, "viewer"), message(2, "own", "Host")] });
  assert.equal(elements.get("messages").children[0].children.length, 2);
  // afterMessageId: 0 代表這場開播前沒有任何留言，所有觀眾留言都屬於本場。
  documentEvents.get("host:permissions")({ detail: { allowed: true, afterMessageId: 0 } });
  assert.equal(elements.get("messages").children[0].children[2].textContent, "刪除留言");
  assert.equal(elements.get("messages").children[1].children.length, 2);
  documentEvents.get("host:permissions")({ detail: { allowed: false } });
  assert.equal(elements.get("messages").children[0].children.length, 2);
});

test("/chat 單獨斷線再連上後，依原本的主播權限恢復刪除按鈕", () => {
  const { socket, elements, documentEvents } = withChat({ host: true });
  const rows = () => elements.get("messages").children;
  socket.server("chat:history", { messages: [message(1, "viewer")] });
  documentEvents.get("host:permissions")({ detail: { allowed: true, afterMessageId: 0 } });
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
  documentEvents.get("host:permissions")({ detail: { allowed: false } });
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
  documentEvents.get("host:permissions")({ detail: { allowed: true } });
  assert.ok(rows().every((row) => row.children.length === 2), "沒有起點時不顯示刪除按鈕");
  documentEvents.get("host:permissions")({ detail: { allowed: true, afterMessageId: 1 } });
  assert.equal(rows()[0].children.length, 2, "上一場的留言沒有刪除按鈕");
  assert.equal(rows()[1].children[2].textContent, "刪除留言");
  assert.equal(rows()[2].children.length, 2, "自己的留言沒有刪除按鈕");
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
