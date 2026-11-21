"use strict";

/**
 * 聊天輸入輔助：表情選單與 @提及。必須在 chat.js 之前載入（兩者都是 defer，依文件順序執行），
 * chat.js 透過 globalThis.StreamTogetherChatCompose 使用；這個檔案沒有時聊天室照常運作，只是沒有這兩項功能。
 *
 * - 表情只插入 Unicode emoji 字元，訊息仍是純文字，長度以 code point 計（與伺服器相同）。
 * - @提及只在瀏覽器端判斷：候選名單取自聊天室裡最近發言的帳號；被提及的訊息由 chat.js 加上標示。
 *   伺服器不需要知道誰被提及，也不送出任何帳號 id。
 * - 所有名稱與表情都以 textContent 顯示，不交給 HTML parser。
 */
(function (root) {
  const EMOJIS = Object.freeze([
    ["😀", "笑臉"], ["😂", "笑哭"], ["🤣", "笑到打滾"], ["😊", "微笑"], ["😍", "愛心眼"], ["🥰", "好喜歡"], ["😘", "飛吻"], ["😎", "墨鏡"],
    ["🤔", "思考"], ["😮", "驚訝"], ["😱", "嚇到"], ["😢", "難過"], ["😭", "大哭"], ["😡", "生氣"], ["😴", "想睡"], ["🥳", "慶祝"],
    ["👍", "讚"], ["👎", "倒讚"], ["👏", "拍手"], ["🙌", "歡呼"], ["🙏", "拜託"], ["💪", "加油"], ["👋", "揮手"], ["🤝", "握手"],
    ["❤️", "愛心"], ["💔", "心碎"], ["🔥", "火"], ["✨", "閃亮"], ["🎉", "拉炮"], ["💯", "一百分"], ["⭐", "星星"], ["👀", "看看"],
    ["🌹", "玫瑰"], ["🍰", "蛋糕"], ["🚀", "火箭"], ["👑", "皇冠"], ["🎮", "遊戲"], ["🎵", "音樂"], ["☕", "咖啡"], ["🍿", "爆米花"],
  ].map(([emoji, label]) => Object.freeze({ emoji, label })));
  // 與 chat.css 的 .emoji-picker 欄數相同，方向鍵上下移動一整列。
  const EMOJI_COLUMNS = 8;

  // 帳號名稱只有 Unicode 文字、數字與底線，最多 30 字（auth._normalize_username）。
  const NAME_CHARS = "\\p{L}\\p{N}_";
  const MAX_NAME_LENGTH = 30;
  // @ 前面是開頭，或不是英數字、底線與 @：避免把 email（a@b）當成提及；中文後面直接接 @ 仍算（「嗨@小明」）。
  const LEFT_BOUNDARY = "(?:^|[^A-Za-z0-9_@])";
  const QUERY_PATTERN = new RegExp(`${LEFT_BOUNDARY}@([${NAME_CHARS}]{0,${MAX_NAME_LENGTH}})$`, "u");
  const MENU_LIMIT = 6;
  const SPEAKER_LIMIT = 20;

  // 比較名稱與伺服器相同：先做 NFKC（全形＠、全形英數字都會轉成半形），再不分大小寫
  // （伺服器用 casefold，這裡以 toLowerCase 近似；只有 ß 這類少數字元結果不同）。
  function nameKey(name) {
    return typeof name === "string" ? name.normalize("NFKC").toLowerCase() : "";
  }

  // 游標前正在輸入的 @名稱；不在輸入提及時回傳 null。start／end 是要被替換的範圍（含 @）。
  function mentionQuery(value, caret) {
    if (typeof value !== "string" || !Number.isInteger(caret) || caret < 0 || caret > value.length) return null;
    const match = QUERY_PATTERN.exec(value.slice(0, caret));
    if (!match) return null;
    return { query: match[1], start: caret - match[1].length - 1, end: caret };
  }

  // 最近發言的人：由新到舊、同名只留一次；不含自己、沒有帳號的舊匿名訊息與已被主播移除的留言。
  function recentSpeakers(messages, self, limit = SPEAKER_LIMIT) {
    const own = nameKey(self);
    const seen = new Set();
    const names = [];
    const sorted = [...(messages || [])].filter((message) => Number.isInteger(message?.id)).sort((a, b) => b.id - a.id);
    for (const message of sorted) {
      if (typeof message.author !== "string" || !message.author || message.deleted) continue;
      if (typeof message.nickname !== "string") continue;
      const key = nameKey(message.nickname);
      if (!key || key === own || seen.has(key)) continue;
      seen.add(key);
      names.push(message.nickname);
      if (names.length >= limit) break;
    }
    return names;
  }

  // 名稱開頭符合（不分大小寫）的候選人，保留「最近發言」的順序。
  function filterCandidates(names, query, limit = MENU_LIMIT) {
    const key = nameKey(query);
    return (names || []).filter((name) => nameKey(name).startsWith(key)).slice(0, limit);
  }

  // 把 text 放進 [start, end) 的位置，回傳新字串與插入後的游標位置。
  function insertAt(value, start, end, text) {
    const source = typeof value === "string" ? value : "";
    const from = Number.isInteger(start) ? Math.min(Math.max(start, 0), source.length) : source.length;
    const to = Number.isInteger(end) ? Math.min(Math.max(end, from), source.length) : from;
    return { value: source.slice(0, from) + text + source.slice(to), caret: from + text.length };
  }

  const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  // 訊息是否提及這個帳號：「@名稱」後面不能緊接其他名稱字元（「@小明你好」是叫「小明你好」，不是「小明」）。
  function mentionsUser(content, name) {
    const key = nameKey(name);
    if (!key || typeof content !== "string") return false;
    const pattern = new RegExp(`${LEFT_BOUNDARY}@${escapeRegExp(key)}(?![${NAME_CHARS}])`, "u");
    return pattern.test(content.normalize("NFKC").toLowerCase());
  }

  const contains = (container, node) => !!container && !!node && typeof container.contains === "function" && container.contains(node);

  /**
   * 表情選單：toggle 按鈕開關 panel，點一下表情就呼叫 onPick(emoji)，選單保持開啟方便連續插入。
   * Esc、再按一次按鈕或點選單外面關閉；Esc 關閉時呼叫 onClose 把焦點還給輸入框。方向鍵在表情間移動。
   */
  class EmojiPicker {
    constructor({ toggle, panel, onPick, onClose, documentRef = root.document }) {
      this.toggle = toggle;
      this.panel = panel;
      this.onPick = onPick;
      this.onClose = onClose;
      this.document = documentRef;
      this.destroyed = false;
      this.buttonListeners = [];
      this.open = false;
      this.buttons = EMOJIS.map((item) => {
        const button = documentRef.createElement("button");
        button.type = "button";
        button.className = "emoji-option";
        button.textContent = item.emoji;
        button.title = item.label;
        button.setAttribute("aria-label", `插入表情：${item.label}`);
        button.dataset.emoji = item.emoji;
        const pick = () => { if (!this.destroyed && !this.toggle.disabled) this.onPick?.(item.emoji); };
        button.addEventListener("click", pick);
        this.buttonListeners.push([button, pick]);
        return button;
      });
      panel.replaceChildren(...this.buttons);
      panel.hidden = true;
      toggle.setAttribute("aria-expanded", "false");
      this.onToggle = () => this.setOpen(!this.open, { focus: true });
      this.onPanelKey = (event) => this.handleKey(event);
      toggle.addEventListener("click", this.onToggle);
      panel.addEventListener("keydown", this.onPanelKey);
      // 點選單與按鈕以外的地方就關閉；不攔截那次點擊。
      this.onPointerDown = (event) => {
        if (this.open && !contains(this.panel, event.target) && !contains(this.toggle, event.target)) this.setOpen(false);
      };
      documentRef.addEventListener?.("pointerdown", this.onPointerDown);
    }

    setOpen(open, { focus = false } = {}) {
      this.open = !this.destroyed && !!open && !this.toggle.disabled;
      this.panel.hidden = !this.open;
      this.toggle.setAttribute("aria-expanded", String(this.open));
      if (this.open && focus) this.buttons[0]?.focus?.();
    }

    handleKey(event) {
      if (this.destroyed || !this.open || !event) return false;
      if (event.key === "Escape") {
        event.preventDefault?.();
        // 不讓劇場模式也收到這次 Esc（theater.js 會略過 defaultPrevented 的按鍵）。
        this.setOpen(false);
        this.onClose?.();
        return true;
      }
      const moves = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: EMOJI_COLUMNS, ArrowUp: -EMOJI_COLUMNS };
      if (!(event.key in moves)) return false;
      const current = this.buttons.indexOf(event.target);
      if (current === -1) return false;
      const next = Math.min(Math.max(current + moves[event.key], 0), this.buttons.length - 1);
      event.preventDefault?.();
      this.buttons[next].focus?.();
      return true;
    }

    // chat.js 離頁時清理選單自己建立的 listeners；BFCache 還原後建立新的選單。
    destroy() {
      if (this.destroyed) return;
      this.setOpen(false);
      this.destroyed = true;
      this.toggle.removeEventListener("click", this.onToggle);
      this.panel.removeEventListener("keydown", this.onPanelKey);
      this.document.removeEventListener?.("pointerdown", this.onPointerDown);
      for (const [button, handler] of this.buttonListeners) button.removeEventListener("click", handler);
      this.buttonListeners = [];
      this.buttons = [];
      this.panel.replaceChildren();
      this.onPick = null;
      this.onClose = null;
    }
  }

  /**
   * @提及選單：在輸入框游標前出現「@文字」時，列出名稱開頭相符的最近發言者。
   * 上下鍵選擇、Enter／Tab 確認、Esc 關閉（不送出訊息）；滑鼠點選也可以。選定後換成「@名稱 」。
   * getNames() 回傳最近發言的名稱（由新到舊）；onChange() 在輸入框內容被改寫後呼叫，讓字數與按鈕同步。
   */
  class MentionMenu {
    constructor({ input, list, getNames, onChange, documentRef = root.document }) {
      this.input = input;
      this.list = list;
      this.getNames = getNames;
      this.onChange = onChange;
      this.document = documentRef;
      this.items = [];
      this.active = 0;
      this.range = null;
      list.hidden = true;
      input.setAttribute("aria-autocomplete", "list");
      input.setAttribute("aria-controls", list.id || "mention-menu");
    }

    get open() {
      return this.items.length > 0;
    }

    // 輸入、點擊或移動游標後呼叫：依游標前的文字決定是否顯示選單。
    update() {
      const caret = this.input.selectionStart;
      const found = this.input.selectionStart === this.input.selectionEnd ? mentionQuery(this.input.value, caret) : null;
      const names = found ? filterCandidates(this.getNames(), found.query) : [];
      if (!names.length) {
        this.close();
        return;
      }
      const previous = this.items[this.active];
      this.range = found;
      this.items = names;
      this.active = Math.max(0, names.indexOf(previous));
      this.render();
    }

    render() {
      const options = this.items.map((name, index) => {
        const option = this.document.createElement("li");
        option.id = `mention-option-${index}`;
        option.className = "mention-option";
        option.setAttribute("role", "option");
        option.setAttribute("aria-selected", String(index === this.active));
        option.textContent = `@${name}`;
        // 按下時不讓輸入框失去焦點，click 再完成選擇。
        option.addEventListener("mousedown", (event) => event.preventDefault?.());
        option.addEventListener("click", () => this.choose(index));
        return option;
      });
      this.list.replaceChildren(...options);
      this.list.hidden = false;
      this.input.setAttribute("aria-activedescendant", `mention-option-${this.active}`);
    }

    close() {
      if (!this.items.length && this.list.hidden) return;
      this.items = [];
      this.range = null;
      this.active = 0;
      this.list.replaceChildren();
      this.list.hidden = true;
      this.input.removeAttribute?.("aria-activedescendant");
    }

    choose(index = this.active) {
      const name = this.items[index];
      const range = this.range;
      if (!name || !range) return false;
      const next = insertAt(this.input.value, range.start, range.end, `@${name} `);
      this.input.value = next.value;
      this.input.setSelectionRange?.(next.caret, next.caret);
      this.close();
      this.input.focus?.();
      this.onChange?.();
      return true;
    }

    // 選單開啟時攔下方向鍵、Enter、Tab、Esc；回傳 true 代表這個按鍵已處理（chat.js 不再當成送出）。
    handleKey(event) {
      if (!this.open || !event || event.isComposing) return false;
      const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
      if (step) {
        event.preventDefault?.();
        this.active = (this.active + step + this.items.length) % this.items.length;
        this.render();
        return true;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault?.();
        this.choose();
        return true;
      }
      if (event.key === "Escape") {
        event.preventDefault?.();
        this.close();
        return true;
      }
      return false;
    }
  }

  root.StreamTogetherChatCompose = Object.freeze({
    EMOJIS, EMOJI_COLUMNS, MENU_LIMIT, nameKey, mentionQuery, recentSpeakers, filterCandidates, insertAt,
    mentionsUser, EmojiPicker, MentionMenu,
  });
})(globalThis);
