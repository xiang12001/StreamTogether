/** 聊天輸入輔助（chat-compose.js）：表情選單與 @提及的模組測試，只用假的 DOM，不開啟瀏覽器。 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("../static/js/chat-compose.js", import.meta.url), "utf8");

function element(tag = "div") {
  const node = {
    tagName: tag.toUpperCase(), textContent: "", title: "", id: "", className: "", value: "", hidden: false,
    disabled: false, dataset: {}, children: [], attributes: new Map(), listeners: new Map(), focused: false,
    selectionStart: 0, selectionEnd: 0,
    addEventListener(name, handler) {
      if (!this.listeners.has(name)) this.listeners.set(name, new Set());
      this.listeners.get(name).add(handler);
    },
    removeEventListener(name, handler) {
      const handlers = this.listeners.get(name);
      handlers?.delete(handler);
      if (handlers?.size === 0) this.listeners.delete(name);
    },
    dispatch(name, extra = {}) {
      const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...extra };
      for (const handler of [...(this.listeners.get(name) || [])]) handler(event);
      return event;
    },
    click() { return this.dispatch("click"); },
    replaceChildren(...children) { this.children = children; },
    setAttribute(name, value) { this.attributes.set(name, String(value)); },
    removeAttribute(name) { this.attributes.delete(name); },
    setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; },
    focus() { this.focused = true; },
    contains(other) { return other === this || this.children.includes(other); },
  };
  Object.defineProperty(node, "innerHTML", { set() { throw new Error("不可交給 HTML parser"); } });
  return node;
}

function load() {
  const documentEvents = element();
  const document = {
    createElement: (tag) => element(tag),
    addEventListener: (name, handler) => documentEvents.addEventListener(name, handler),
    removeEventListener: (name, handler) => documentEvents.removeEventListener(name, handler),
  };
  const context = vm.createContext({ document });
  vm.runInContext(source, context, { filename: "static/js/chat-compose.js" });
  return { compose: context.StreamTogetherChatCompose, documentEvents, document };
}

const { compose } = load();

const speaker = (id, nickname, extra = {}) => ({ id, nickname, author: `${String(id).padStart(16, "0")}`, content: "嗨", ...extra });

test("表情清單：40 個不重複的 emoji，都有中文名稱", () => {
  assert.equal(compose.EMOJIS.length, 40);
  assert.equal(new Set(compose.EMOJIS.map((item) => item.emoji)).size, 40);
  for (const item of compose.EMOJIS) {
    assert.ok(item.emoji && !/[<>&"']/.test(item.emoji));
    assert.ok(item.label.length > 0);
  }
  assert.equal(compose.EMOJIS.length % compose.EMOJI_COLUMNS, 0, "排成完整的列");
});

test("插入文字：放在游標位置或取代選取範圍，回傳新的游標位置；範圍不合理時接在最後", () => {
  assert.deepEqual({ ...compose.insertAt("你好嗎", 2, 2, "😀") }, { value: "你好😀嗎", caret: 4 });
  assert.deepEqual({ ...compose.insertAt("abcdef", 1, 4, "X") }, { value: "aXef", caret: 2 });
  assert.deepEqual({ ...compose.insertAt("abc", undefined, undefined, "!") }, { value: "abc!", caret: 4 });
  assert.deepEqual({ ...compose.insertAt("abc", 10, 2, "!") }, { value: "abc!", caret: 4 });
  assert.deepEqual({ ...compose.insertAt(null, 0, 0, "😀") }, { value: "😀", caret: 2 });
});

test("游標前的 @名稱：開頭、空白、中文或標點後面才算；email 不算；最多 30 字", () => {
  const at = (value, caret = value.length) => {
    const found = compose.mentionQuery(value, caret);
    return found && { ...found };
  };
  assert.deepEqual(at("@"), { query: "", start: 0, end: 1 });
  assert.deepEqual(at("嗨 @小"), { query: "小", start: 2, end: 4 });
  assert.deepEqual(at("嗨@小明"), { query: "小明", start: 1, end: 4 }, "中文後面直接接 @ 也算");
  assert.deepEqual(at("第一行\n@ab_1"), { query: "ab_1", start: 4, end: 9 });
  assert.deepEqual(at("😀@a"), { query: "a", start: 2, end: 4 });
  assert.equal(at("me@example"), null, "email 不是提及");
  assert.equal(at("@@a"), null);
  assert.equal(at("@小明 "), null, "名稱後面打了空白就結束");
  assert.equal(at("@" + "a".repeat(31)), null);
  assert.deepEqual(at("@小明 你好", 3), { query: "小明", start: 0, end: 3 }, "依游標位置判斷");
  for (const caret of [-1, 99, 1.5, undefined]) assert.equal(compose.mentionQuery("@a", caret), null);
});

test("最近發言的人：由新到舊、同名只留一次，不含自己、舊匿名訊息與已移除的留言；最多 20 人", () => {
  const messages = [
    speaker(1, "Alice"), speaker(2, "小明"), speaker(3, "我"), speaker(4, "alice"),
    { id: 5, nickname: "舊匿名", author: null, content: "x" }, speaker(6, "被刪", { deleted: true }),
    speaker(7, "Ｂｏｂ"), { id: "8", nickname: "壞資料", author: "x" },
  ];
  assert.deepEqual([...compose.recentSpeakers(messages, "我")], ["Ｂｏｂ", "alice", "小明"]);
  assert.deepEqual([...compose.recentSpeakers(messages, "BOB")], ["alice", "我", "小明"], "自己的名稱不分大小寫與全形");
  const many = Array.from({ length: 30 }, (_, index) => speaker(index + 1, `user${index}`));
  assert.equal(compose.recentSpeakers(many, "").length, 20);
  assert.deepEqual([...compose.recentSpeakers(undefined, "我")], []);
});

test("候選名單依開頭過濾、不分大小寫，最多 6 人並保留順序", () => {
  const names = ["Alice", "alfred", "小明", "Bob", "Al_3", "Alex", "Alan", "Alma", "Alba"];
  assert.deepEqual([...compose.filterCandidates(names, "AL")], ["Alice", "alfred", "Al_3", "Alex", "Alan", "Alma"]);
  assert.deepEqual([...compose.filterCandidates(names, "小")], ["小明"]);
  assert.deepEqual([...compose.filterCandidates(names, "")].length, 6);
  assert.deepEqual([...compose.filterCandidates(names, "z")], []);
});

test("訊息是否提及：名稱後面不能接其他名稱字元；不分大小寫，全形＠與全形英數字也算", () => {
  assert.equal(compose.mentionsUser("@小明 你好", "小明"), true);
  assert.equal(compose.mentionsUser("嗨@小明！", "小明"), true);
  assert.equal(compose.mentionsUser("@小明", "小明"), true);
  assert.equal(compose.mentionsUser("＠小明 在嗎", "小明"), true, "全形 @");
  assert.equal(compose.mentionsUser("hi @ALICE.", "alice"), true);
  assert.equal(compose.mentionsUser("hi ＠ａｌｉｃｅ", "Alice"), true, "全形英文字");
  assert.equal(compose.mentionsUser("@小明你好", "小明"), false, "是在叫「小明你好」");
  assert.equal(compose.mentionsUser("@alice_2", "alice"), false);
  assert.equal(compose.mentionsUser("mail me@alice", "alice"), false, "email 不算");
  assert.equal(compose.mentionsUser("小明 你好", "小明"), false);
  assert.equal(compose.mentionsUser("@a.b", "a.b"), true, "名稱中的特殊字元不當成正規表示式");
  assert.equal(compose.mentionsUser("@axb", "a.b"), false);
  assert.equal(compose.mentionsUser(null, "小明"), false);
  assert.equal(compose.mentionsUser("@小明", ""), false);
});

test("表情選單：按鈕開關、點表情插入且保持開啟、Esc 關閉並把焦點還給輸入框、點外面關閉", () => {
  const { compose: local, documentEvents } = load();
  const toggle = element("button");
  const panel = element();
  const picked = [];
  let closed = 0;
  const picker = new local.EmojiPicker({ toggle, panel, onPick: (emoji) => picked.push(emoji), onClose: () => { closed += 1; } });
  assert.equal(panel.children.length, 40);
  assert.equal(panel.hidden, true);
  assert.equal(toggle.attributes.get("aria-expanded"), "false");
  const first = panel.children[0];
  assert.equal(first.textContent, "😀");
  assert.equal(first.attributes.get("aria-label"), "插入表情：笑臉");
  assert.equal(first.type, "button");
  toggle.click();
  assert.equal(picker.open, true);
  assert.equal(panel.hidden, false);
  assert.equal(toggle.attributes.get("aria-expanded"), "true");
  assert.equal(first.focused, true, "打開時焦點移到第一個表情");
  first.click();
  panel.children[24].click();
  assert.deepEqual(picked, ["😀", "❤️"]);
  assert.equal(picker.open, true, "點表情後保持開啟，可以連續插入");
  // 方向鍵移動：右一格、下一列、到邊界停住。
  const right = panel.dispatch("keydown", { key: "ArrowRight", target: first });
  assert.equal(right.defaultPrevented, true);
  assert.equal(panel.children[1].focused, true);
  panel.dispatch("keydown", { key: "ArrowDown", target: panel.children[1] });
  assert.equal(panel.children[1 + local.EMOJI_COLUMNS].focused, true);
  panel.dispatch("keydown", { key: "ArrowUp", target: first });
  assert.equal(first.focused, true);
  const escape = panel.dispatch("keydown", { key: "Escape" });
  assert.equal(escape.defaultPrevented, true, "劇場模式不會因同一個 Esc 關閉");
  assert.equal(picker.open, false);
  assert.equal(panel.hidden, true);
  assert.equal(closed, 1);
  // 點選單外面關閉；點選單裡面不關。
  toggle.click();
  documentEvents.dispatch("pointerdown", { target: first });
  assert.equal(picker.open, true);
  documentEvents.dispatch("pointerdown", { target: element() });
  assert.equal(picker.open, false);
  // 按鈕停用（登入失效）時不能打開，也不插入。
  toggle.disabled = true;
  toggle.click();
  assert.equal(picker.open, false);
  first.click();
  assert.equal(picked.length, 2);
});

test("表情選單 destroy 清除自己的 listeners，可重新初始化且舊按鈕不再插字", () => {
  const { compose: local, documentEvents } = load();
  const toggle = element("button");
  const panel = element();
  const picked = [];
  const picker = new local.EmojiPicker({ toggle, panel, onPick: (emoji) => picked.push(emoji) });
  const first = panel.children[0];
  const oldPick = [...first.listeners.get("click")][0];
  toggle.click();
  assert.equal(picker.open, true);
  picker.destroy();
  picker.destroy();
  assert.equal(picker.open, false);
  assert.equal(panel.hidden, true);
  assert.equal(panel.children.length, 0);
  assert.equal(toggle.listeners.size, 0);
  assert.equal(panel.listeners.size, 0);
  assert.equal(first.listeners.size, 0);
  assert.equal(documentEvents.listeners.size, 0);
  toggle.click();
  first.click();
  oldPick();
  assert.deepEqual(picked, []);
  const replacement = new local.EmojiPicker({ toggle, panel, onPick: (emoji) => picked.push(emoji) });
  assert.equal(toggle.listeners.get("click").size, 1);
  assert.equal(panel.listeners.get("keydown").size, 1);
  assert.equal(documentEvents.listeners.get("pointerdown").size, 1);
  toggle.click();
  panel.children[0].click();
  assert.deepEqual(picked, ["😀"]);
  replacement.destroy();
  assert.equal(documentEvents.listeners.size, 0);
});

test("@提及選單：列出相符的人，上下鍵選擇、Enter／Tab 換成「@名稱 」、Esc 關閉；只有游標前有 @ 才顯示", () => {
  const { compose: local } = load();
  const input = element("textarea");
  const list = element("ul");
  list.id = "mention-menu";
  let changes = 0;
  const menu = new local.MentionMenu({
    input, list, getNames: () => ["Alice", "Alfred", "小明"], onChange: () => { changes += 1; },
  });
  assert.equal(input.attributes.get("aria-autocomplete"), "list");
  assert.equal(input.attributes.get("aria-controls"), "mention-menu");
  const typeText = (value, caret = value.length) => {
    input.value = value;
    input.selectionStart = input.selectionEnd = caret;
    menu.update();
  };
  typeText("嗨 @al");
  assert.equal(list.hidden, false);
  assert.deepEqual(list.children.map((option) => option.textContent), ["@Alice", "@Alfred"]);
  assert.equal(list.children[0].attributes.get("role"), "option");
  assert.equal(list.children[0].attributes.get("aria-selected"), "true");
  assert.equal(input.attributes.get("aria-activedescendant"), "mention-option-0");
  const down = { key: "ArrowDown", defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
  assert.equal(menu.handleKey(down), true);
  assert.equal(down.defaultPrevented, true);
  assert.equal(list.children[1].attributes.get("aria-selected"), "true");
  menu.handleKey({ key: "ArrowDown", preventDefault() {} });
  assert.equal(list.children[0].attributes.get("aria-selected"), "true", "到底後回到第一個");
  menu.handleKey({ key: "ArrowUp", preventDefault() {} });
  assert.equal(menu.handleKey({ key: "Enter", isComposing: true }), false, "輸入法組字中不攔截");
  const enter = { key: "Enter", defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
  assert.equal(menu.handleKey(enter), true);
  assert.equal(enter.defaultPrevented, true, "Enter 是選名稱，不是送出");
  assert.equal(input.value, "嗨 @Alfred ");
  assert.equal(input.selectionStart, "嗨 @Alfred ".length);
  assert.equal(list.hidden, true);
  assert.equal(input.attributes.has("aria-activedescendant"), false);
  assert.equal(changes, 1);
  // 游標在中間：只替換游標前的 @文字，後面的內容保留。
  typeText("@小 後面", 2);
  assert.equal(menu.handleKey({ key: "Tab", preventDefault() {} }), true);
  assert.equal(input.value, "@小明  後面");
  // Esc 只關選單；沒有相符的人、選取了一段文字、或游標前沒有 @ 時不顯示。
  typeText("@a");
  const escape = { key: "Escape", defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
  assert.equal(menu.handleKey(escape), true);
  assert.equal(escape.defaultPrevented, true);
  assert.equal(list.hidden, true);
  assert.equal(menu.handleKey({ key: "Enter", preventDefault() {} }), false, "選單關閉後 Enter 交回聊天室送出");
  typeText("@zzz");
  assert.equal(list.hidden, true);
  input.value = "@al";
  input.selectionStart = 0;
  input.selectionEnd = 3;
  menu.update();
  assert.equal(list.hidden, true);
  typeText("沒有提及");
  assert.equal(list.hidden, true);
  // 滑鼠點選：mousedown 不讓輸入框失去焦點，click 完成選擇。
  typeText("@");
  const option = list.children[2];
  const mousedown = option.dispatch("mousedown");
  assert.equal(mousedown.defaultPrevented, true);
  option.click();
  assert.equal(input.value, "@小明 ");
  assert.equal(input.focused, true);
});
