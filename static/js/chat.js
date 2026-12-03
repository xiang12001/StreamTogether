"use strict";

(() => {
  // 金額用新台幣顯示（固定 1 點 = NT$1）；規則和 gifts.js 的 formatTWD 相同。這個檔案是一般 script，不能 import，
  // tests/test_gifts_client.mjs 會比對兩份的結果。
  function formatTWD(value) {
    return Number.isInteger(value) ? `NT$${value.toLocaleString("zh-TW")}` : "—";
  }

  const messageList = document.getElementById("messages");
  // 頁面沒有聊天室區塊時不建立聊天室 Socket，也不影響影音 Socket。
  if (!messageList) return;
  // 同一份文件（含 BFCache）只初始化一次；其他頁面的聊天室有自己的生命週期。
  const lifecycleKey = Symbol.for("streamtogether.chat.lifecycle");
  if (messageList[lifecycleKey]) return;

  // 訪客頁沒有輸入表單：仍連上 /chat 閱讀紀錄與即時訊息，但不能發言（伺服器同樣會拒絕）。
  const form = document.getElementById("chat-form");
  const readOnly = !form;
  const content = document.getElementById("content");
  const sendButton = document.getElementById("send-button");
  const status = document.getElementById("connection-status");
  const errorMessage = document.getElementById("chat-error");
  const characterCount = document.getElementById("character-count");
  const emptyChat = document.getElementById("empty-chat");
  const conversation = document.querySelector(".conversation");
  const loginPrompt = document.getElementById("chat-login-prompt");
  const messages = new Map();
  // 墓碑保留至離開頁面，避免遲到的歷史紀錄或送出確認把原文蓋回來。
  const deletedMessages = new Set();
  const moderationPanel = document.getElementById("host-chat");
  // 主播權限由 interactions.js（/webrtc 連線）以 host:permissions 通知。/chat 單獨斷線時只在斷線期間
  // 隱藏刪除按鈕，重新連上後依原本權限恢復；停播或管理連線中斷時，host:permissions 會立即撤銷。
  let moderationGranted = false;
  // 本場留言起點：只有 id 大於它的留言（本場直播期間的留言）才顯示刪除按鈕；伺服器也會檢查。
  let moderationAfterId = null;
  // 本場被禁言的帳號代號（#31，interactions.js 以 host:muted 通知；只有主播管理頁收到）。
  let mutedAuthors = new Set();
  // 禮物行（含斗內留言）只即時顯示、不存入聊天紀錄；anchor 是收到當下最新的訊息 id，重繪時位置不變。
  const giftLines = new Map();
  const MAX_GIFT_LINES = 50;
  // 名字顏色與主播徽章：伺服器在每則訊息附上帳號代號 author（HMAC，不是帳號 id）與名字顏色 color，
  // 並在 chat:history／chat:host 送來目前開播主播的代號。author 和主播代號相同的訊息加上「主播」徽章；
  // 停播時主播代號為 null，徽章全部消失。沒有帳號的舊匿名訊息兩者都是 null，名字顯示灰色。
  const AUTHOR_PATTERN = /^[0-9a-f]{16}$/;
  const COLOR_PATTERN = /^#[0-9a-f]{6}$/;
  let hostAuthor = null;
  // 連麥中的來賓代號（chat:guest，#24）：連麥開始時送來、結束時為 null；只用來顯示「來賓」徽章，聊天室不合併。
  let guestAuthor = null;
  // 置頂訊息：主播置頂的一則留言，顯示在聊天紀錄上方，所有人（含訪客）都看得到；停播時伺服器自動清除。
  // 由 chat:history（連線當下）與 chat:pinned（之後的變更）送來，格式與一般訊息相同、不含帳號 id，一律以 textContent 顯示。
  // 主播後台在置頂區與本場留言旁顯示「置頂／取消置頂」，送出交給 interactions.js（host:pin-message／host:unpin-message）。
  const pinnedBox = document.getElementById("chat-pinned");
  let pinned = null;
  // 上一次畫出的置頂區內容；相同時不重建。
  let pinnedKey = JSON.stringify(null);
  let latestMessageId = 0;
  let historyReady = false;
  let sending = false;
  let authRequired = false;
  // 表情選單與 @提及（chat-compose.js）：只有登入的發言表單才有。selfName 是模板放在表單上的帳號名稱
  // （與聊天室顯示的名稱相同，不是帳號 id），用來標示「有人 @ 你」的訊息，並把自己排除在候選名單外。
  const compose = globalThis.StreamTogetherChatCompose;
  const selfName = typeof form?.dataset?.username === "string" ? form.dataset.username : "";
  const emojiToggle = readOnly ? null : document.getElementById("emoji-toggle");
  const emojiPanel = readOnly ? null : document.getElementById("emoji-picker");
  const mentionList = readOnly ? null : document.getElementById("mention-menu");
  let emojiPicker = null;
  let mentionMenu = null;

  if (typeof io !== "function") {
    status.textContent = "聊天室程式未能載入，請重新整理頁面。";
    return;
  }

  messageList[lifecycleKey] = true;
  // 固定模板的 canonical 頻道，不在返回頁面時讀取可能已改動的 DOM。
  const channel = document.body?.dataset?.channel;
  let socket = null;
  let pageActive = false;
  let generation = 0;
  let connectionVersion = 0;
  const socketHandlers = [];
  const domHandlers = [];
  const renderedHandlers = [];
  const pinnedHandlers = [];
  let activeSocketHandlers = [];
  let activeDomHandlers = [];
  let initializeCompose = () => {};

  function onSocket(name, handler) { socketHandlers.push([name, handler]); }
  function onDom(target, name, handler) { domHandlers.push([target, name, handler]); }

  function removeSocketHandlers() {
    for (const [target, name, handler] of activeSocketHandlers) target.off(name, handler);
    activeSocketHandlers = [];
  }

  // Socket.IO 先設 connected，再送出 buffered history，最後才觸發 connect。
  // 因此先掛 handlers，不在 connect 裡清空已收到的歷史。
  function bindSocketHandlers() {
    removeSocketHandlers();
    const current = socket;
    const token = generation;
    const version = connectionVersion;
    for (const [name, handler] of socketHandlers) {
      const listener = (...args) => {
        if (!pageActive || authRequired || socket !== current || generation !== token || connectionVersion !== version) return;
        if (name.startsWith("chat:") && !current.connected) return;
        handler(...args);
      };
      current.on(name, listener);
      activeSocketHandlers.push([current, name, listener]);
    }
  }

  function bindDomHandlers() {
    const token = generation;
    for (const [target, name, handler] of domHandlers) {
      const listener = (event) => { if (pageActive && generation === token) handler(event); };
      target.addEventListener(name, listener);
      activeDomHandlers.push([target, name, listener]);
    }
  }

  function clearRenderedHandlers(handlers = renderedHandlers) {
    for (const [target, name, handler] of handlers) target.removeEventListener(name, handler);
    handlers.length = 0;
  }

  function onAction(target, handler, handlers = renderedHandlers) {
    const token = generation;
    const listener = () => { if (pageActive && generation === token && canModerate()) handler(); };
    target.addEventListener("click", listener);
    handlers.push([target, "click", listener]);
  }

  function canModerate() {
    return pageActive && !authRequired && moderationGranted && socket?.connected;
  }

  function updateForm() {
    if (readOnly) return;
    // 使用 Unicode code point 計數，與 Python len 一致，包含 emoji。
    const length = Array.from(content.value.trim()).length;
    characterCount.textContent = `${length} / 200 字`;
    characterCount.classList.toggle("over-limit", length > 200);
    sendButton.disabled = !pageActive || authRequired || sending || !socket?.connected || !historyReady ||
      length === 0 || length > 200;
    sendButton.textContent = sending ? "正在送出…" : "送出訊息";
    // 斷線時仍可編輯草稿（含插入表情）；只有登入失效時停用。
    if (emojiToggle) {
      emojiToggle.disabled = !pageActive || authRequired;
      if (!pageActive || authRequired) emojiPicker?.setOpen(false);
    }
  }

  // 是否有人 @ 自己：自己的訊息、已移除的留言不算；訪客沒有帳號名稱，一律不標示。
  function mentionsMe(message) {
    if (!compose || !selfName || message.deleted) return false;
    if (compose.nameKey(message.nickname) === compose.nameKey(selfName)) return false;
    return compose.mentionsUser(message.content, selfName);
  }

  function mentionLabel() {
    const label = document.createElement("span");
    label.className = "chat-mention-label";
    label.textContent = "@你";
    label.title = "這則訊息提及你";
    return label;
  }

  function updateConnection() {
    if (authRequired) return;
    const ready = socket.connected && historyReady;
    status.dataset.connected = String(ready);
    if (!ready) status.textContent = "正在連線並載入紀錄…";
    else status.textContent = readOnly ? "已連線，正在接收即時訊息；登入後即可發言。" : "已連線，可以開始聊天。";
    updateForm();
  }

  function requireLogin(message) {
    authRequired = true;
    ++connectionVersion;
    historyReady = false;
    sending = false;
    // 只中止 /chat namespace，保留共用 Socket.IO Manager 的影音重連設定。
    removeSocketHandlers();
    socket.disconnect();
    renderMessages();
    status.dataset.connected = "false";
    status.textContent = "登入已失效，請重新登入後再聊天。";
    errorMessage.textContent = message || "請重新登入。";
    loginPrompt.hidden = false;
    updateForm();
  }

  function validAuthor(value) {
    return typeof value === "string" && AUTHOR_PATTERN.test(value) ? value : null;
  }

  function broadcasterBadge() {
    const badge = document.createElement("span");
    badge.className = "chat-badge chat-badge-broadcaster";
    badge.textContent = "主播";
    badge.title = "目前開播的主播";
    return badge;
  }

  function guestBadge() {
    const badge = document.createElement("span");
    badge.className = "chat-badge chat-badge-guest";
    badge.textContent = "來賓";
    badge.title = "正在和主播連麥的來賓";
    return badge;
  }

  // identity：{author, color}，來自伺服器；格式不符時當作沒有帳號。tag：聊天紀錄用 li，置頂區用 div。
  function messageItem(nickname, createdAt, content, identity = {}, tag = "li") {
    const item = document.createElement(tag);
    item.className = "chat-message";
    const metadata = document.createElement("div");
    metadata.className = "message-meta";
    const author = document.createElement("strong");
    author.className = "message-nickname";
    author.textContent = nickname;
    const color = typeof identity.color === "string" && COLOR_PATTERN.test(identity.color) ? identity.color : null;
    // 帳號名字用伺服器依帳號算出的固定顏色；沒有帳號（帳號制度前的匿名訊息）一律灰色。
    if (color) author.style.color = color;
    else author.classList.toggle("message-guest", true);
    const time = document.createElement("time");
    time.dateTime = createdAt;
    time.textContent = new Date(createdAt).toLocaleString("zh-TW", { hour12: false });
    const body = document.createElement("p");
    body.className = "message-content";
    // 所有使用者文字只能作為文字節點顯示，絕不交給 HTML parser。
    body.textContent = content;
    // 徽章放在名字前面；目前只有主播有管理權限（刪留言），所以只有「主播」一種徽章。
    const sender = validAuthor(identity.author);
    if (sender !== null && sender === hostAuthor) metadata.append(broadcasterBadge());
    else if (sender !== null && sender === guestAuthor) metadata.append(guestBadge());
    metadata.append(author, time);
    item.append(metadata, body);
    return item;
  }

  // 伺服器送來的置頂訊息：欄位格式不符時當作沒有置頂。
  function validPinned(value) {
    const valid = Number.isInteger(value?.id) && typeof value.nickname === "string"
      && typeof value.content === "string" && typeof value.created_at === "string";
    return valid ? value : null;
  }

  // 主播後台才有：與刪除按鈕相同，只限本場留言（id 大於起點）、未被移除；主播自己的留言也可以置頂。
  function canPin(message) {
    return canModerate() && Number.isInteger(moderationAfterId) && message.id > moderationAfterId && !message.deleted;
  }

  function pinButton(id, isPinned, handlers = renderedHandlers) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = isPinned ? "secondary-button unpin-message" : "secondary-button pin-message";
    button.textContent = isPinned ? "取消置頂" : "置頂";
    onAction(button, () => {
      document.dispatchEvent(new CustomEvent(isPinned ? "host:unpin-message" : "host:pin-message", { detail: { id } }));
    }, handlers);
    return button;
  }

  function muteButton(id, author, muted) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = muted ? "secondary-button unmute-author" : "secondary-button mute-author";
    button.textContent = muted ? "解除禁言" : "禁言";
    button.title = muted ? "讓這位觀眾在本場可以再發言" : "本場禁止這位觀眾發言（停播或下一場自動解除）";
    onAction(button, () => {
      document.dispatchEvent(muted
        ? new CustomEvent("host:unmute-author", { detail: { author } })
        : new CustomEvent("host:mute-message", { detail: { id } }));
    });
    return button;
  }

  function renderPinned() {
    if (!pinnedBox) return;
    // 已被移除的留言不再顯示原文（伺服器也會一併取消置頂）。
    if (pinned && deletedMessages.has(pinned.id)) pinned = null;
    // 置頂區是 aria-live：只有置頂內容、主播徽章或管理權限改變時才重建，新訊息進來時不重複朗讀。
    const host = pinned ? validAuthor(pinned.author) : null;
    const key = pinned ? [pinned.id, pinned.content, host !== null && host === hostAuthor,
      host !== null && host === guestAuthor, canModerate()] : null;
    if (JSON.stringify(key) === pinnedKey) return;
    clearRenderedHandlers(pinnedHandlers);
    pinnedKey = JSON.stringify(key);
    pinnedBox.hidden = !pinned;
    if (!pinned) {
      pinnedBox.replaceChildren();
      return;
    }
    const label = document.createElement("p");
    label.className = "chat-pinned-label";
    label.textContent = "📌 置頂訊息";
    const item = messageItem(pinned.nickname, pinned.created_at, pinned.content, pinned, "div");
    item.className = "chat-message chat-pinned-message";
    item.dataset.messageId = String(pinned.id);
    const nodes = [label, item];
    // 取消置頂只看管理權限：置頂的一定是本場留言，起點未知時仍可以取消。
    if (canModerate()) nodes.push(pinButton(pinned.id, true, pinnedHandlers));
    pinnedBox.replaceChildren(...nodes);
  }

  // 禮物行（PREMIUM-PLAYER.md）：整行文字不變（textContent 仍是「🎁 送了 🌹 玫瑰（NT$10）」），畫面上拆成三段：
  // 開頭的 🎁 只是裝飾（aria-hidden，畫面上由 CSS 收起，改用皇冠線條圖示）、送了什麼禮物、金額（不拆行）。都以 textContent 寫入。
  function splitGiftLine(body, gift) {
    if (typeof document.createElement !== "function" || typeof body?.replaceChildren !== "function") return;
    const part = (className, text) => {
      const span = document.createElement("span");
      span.className = className;
      span.textContent = text;
      return span;
    };
    const icon = part("gift-line-icon", "🎁 ");
    icon.setAttribute?.("aria-hidden", "true");
    body.replaceChildren(icon, part("gift-line-name", `送了 ${gift.emoji} ${gift.gift_name}`),
      part("gift-line-amount", `（${formatTWD(gift.price)}）`));
  }

  function renderMessages() {
    clearRenderedHandlers();
    const nearBottom = conversation.scrollHeight - conversation.scrollTop - conversation.clientHeight < 90;
    const fragment = document.createDocumentFragment();
    // 排序鍵 [訊息 id, 種類, 禮物 id]：禮物行排在它的 anchor 訊息之後。
    const rows = [...messages.values()].map((message) => ({ key: [message.id, 0, 0], message }));
    for (const [id, line] of giftLines) rows.push({ key: [line.anchor ?? latestMessageId, 1, id], gift: line.gift });
    rows.sort((a, b) => a.key[0] - b.key[0] || a.key[1] - b.key[1] || a.key[2] - b.key[2]);
    for (const row of rows) {
      if (row.message) {
        const item = messageItem(row.message.nickname, row.message.created_at, row.message.content, row.message);
        item.dataset.messageId = String(row.message.id);
        if (row.message.deleted) item.classList.toggle("message-deleted", true);
        // 提及自己的訊息整列醒目標示，並在時間後面加「@你」標籤（螢幕閱讀器也會念出）。
        if (mentionsMe(row.message)) {
          item.classList.toggle("chat-mention", true);
          item.children[0].append(mentionLabel());
        }
        if (canModerate() && Number.isInteger(moderationAfterId) && row.message.id > moderationAfterId
            && !row.message.deleted && row.message.nickname !== moderationPanel?.dataset.username) {
          const button = document.createElement("button");
          button.type = "button";
          button.className = "secondary-button delete-message";
          button.textContent = "刪除留言";
          onAction(button, () => {
            document.dispatchEvent(new CustomEvent("host:delete-message", { detail: { id: row.message.id } }));
          });
          item.append(button);
        }
        if (canPin(row.message)) item.append(pinButton(row.message.id, pinned?.id === row.message.id));
        // 禁言（#31）：本場有帳號的觀眾留言旁邊；已禁言的帳號改成「解除禁言」。放在最後，不改變既有按鈕的位置。
        const author = validAuthor(row.message.author);
        if (canPin(row.message) && author !== null && author !== hostAuthor
            && row.message.nickname !== moderationPanel?.dataset.username) {
          item.append(muteButton(row.message.id, author, mutedAuthors.has(author)));
        }
        fragment.append(item);
      } else {
        const { gift } = row;
        const item = messageItem(gift.nickname, gift.created_at,
          `🎁 送了 ${gift.emoji} ${gift.gift_name}（${formatTWD(gift.price)}）`, gift);
        splitGiftLine(item.children[1], gift);
        item.className = "chat-message chat-gift";
        item.dataset.giftId = String(gift.id);
        if (gift.message) {
          // 斗內留言另起一行，同樣只作為文字節點顯示。
          const note = document.createElement("p");
          note.className = "message-content gift-message";
          note.textContent = gift.message;
          item.append(note);
        }
        fragment.append(item);
      }
    }
    messageList.replaceChildren(fragment);
    emptyChat.hidden = messages.size + giftLines.size > 0;
    emptyChat.textContent = readOnly ? "還沒有訊息。" : "還沒有訊息，來打聲招呼吧。";
    if (nearBottom) conversation.scrollTop = conversation.scrollHeight;
    // 置頂區的主播徽章、取消按鈕與刪除狀態跟著同一批資料更新。
    renderPinned();
  }

  function addMessage(message) {
    if (message.deleted) deletedMessages.add(message.id);
    if (deletedMessages.has(message.id)) message = { ...message, deleted: true, content: "此留言已由主播移除" };
    messages.set(message.id, message);
    if (Number.isInteger(message.id)) latestMessageId = Math.max(latestMessageId, message.id);
  }

  function addGift(gift) {
    const valid = Number.isInteger(gift?.id) && typeof gift.nickname === "string"
      && typeof gift.gift_name === "string" && typeof gift.emoji === "string"
      && Number.isInteger(gift.price) && typeof gift.created_at === "string";
    if (!valid || giftLines.has(gift.id)) return false;
    // 留言選填：不是字串或只有空白時當作沒有留言。
    const message = typeof gift.message === "string" ? gift.message.trim() : "";
    // 歷史紀錄到達前收到的禮物先不決定位置，等歷史載入後接在最新訊息之後。
    giftLines.set(gift.id, { gift: { ...gift, message }, anchor: historyReady ? latestMessageId : null });
    while (giftLines.size > MAX_GIFT_LINES) giftLines.delete(giftLines.keys().next().value);
    return true;
  }

  onSocket("connect", updateConnection);
  onSocket("chat:history", (data) => {
    if (authRequired) return;
    // 與歷史紀錄同時取得的主播代號與置頂訊息；之後開播、停播由 chat:host 更新，置頂由 chat:pinned 更新。
    hostAuthor = validAuthor(data.host);
    // 連麥中，伺服器會在歷史紀錄之後補送 chat:guest；這裡先清掉上一次連線留下的來賓。
    guestAuthor = null;
    pinned = validPinned(data.pinned);
    for (const message of data.messages) addMessage(message);
    for (const line of giftLines.values()) line.anchor ??= latestMessageId;
    historyReady = true;
    renderMessages();
    updateConnection();
  });
  onSocket("chat:message", (message) => {
    if (authRequired) return;
    addMessage(message);
    renderMessages();
  });
  // 開播、停播或換主播：重畫徽章（訊息本身不變）。
  onSocket("chat:host", (data) => {
    if (authRequired) return;
    hostAuthor = validAuthor(data?.host);
    renderMessages();
  });
  // 連麥開始或結束（#24）：重畫「來賓」徽章。
  onSocket("chat:guest", (data) => {
    if (authRequired) return;
    guestAuthor = validAuthor(data?.guest);
    renderMessages();
  });
  // 主播置頂、換一則置頂、取消置頂，或停播／刪除時伺服器自動清除（message 為 null）。
  onSocket("chat:pinned", (data) => {
    if (authRequired) return;
    pinned = validPinned(data?.message);
    renderMessages();
  });
  onSocket("chat:deleted", (message) => {
    if (!Number.isInteger(message?.id)) return;
    deletedMessages.add(message.id);
    if (messages.has(message.id)) addMessage({ ...messages.get(message.id), deleted: true });
    renderMessages();
  });
  onDom(document, "host:muted", (event) => {
    const authors = Array.isArray(event.detail?.authors) ? event.detail.authors : [];
    mutedAuthors = new Set(authors.map(validAuthor).filter((author) => author !== null));
    renderMessages();
  });
  onDom(document, "host:permissions", (event) => {
    moderationGranted = !!moderationPanel && event.detail?.allowed === true;
    const after = event.detail?.afterMessageId;
    moderationAfterId = moderationGranted && Number.isInteger(after) ? after : null;
    renderMessages();
  });
  onSocket("chat:gift", (gift) => {
    if (authRequired) return;
    if (addGift(gift)) renderMessages();
  });
  onSocket("disconnect", () => {
    // 舊連線的 ACK／已排程 handler 不能套用到重連後的畫面；保留同房墓碑與草稿。
    ++connectionVersion;
    sending = false;
    bindSocketHandlers();
    // 斷線時 socket.connected 已是 false，重繪即隱藏刪除按鈕；權限本身保留到重新連上。
    renderMessages();
    if (authRequired) return;
    historyReady = false;
    updateForm();
    status.dataset.connected = "false";
    status.textContent = readOnly ? "連線中斷，正在重新連線…" : "連線中斷，正在重新連線；未送出的文字會保留。";
  });
  onSocket("connect_error", (error) => {
    // namespace 被後端拒絕時 Socket.IO 不會自動重試；網路暫時中斷仍可重連。
    // 訪客不是因為登入被拒（例如資料庫暫時無法讀取），不顯示重新登入提示。
    if (!readOnly && (error?.data?.code === "AUTH_REQUIRED" || socket.active === false)) {
      requireLogin("聊天室連線遭拒，請確認登入狀態後重新整理。");
      return;
    }
    historyReady = false;
    updateForm();
    status.dataset.connected = "false";
    status.textContent = "暫時無法連線，請確認伺服器狀態後重新整理。";
  });

  if (!readOnly) {
    onSocket("chat:auth_required", (response) => requireLogin(response?.error));
    // 打字、插入表情或選定 @名稱後共用：更新字數提示與送出按鈕。
    function contentChanged() {
      if (authRequired) return;
      errorMessage.textContent = Array.from(content.value.trim()).length > 200 ? "訊息最多 200 字。" : "";
      updateForm();
    }
    initializeCompose = () => {
      const token = generation;
      const active = () => pageActive && generation === token && !authRequired;
      if (compose && mentionList) {
        mentionMenu = new compose.MentionMenu({
          input: content, list: mentionList, onChange: contentChanged,
          getNames: () => compose.recentSpeakers(messages.values(), selfName),
        });
      }
      if (compose && emojiToggle && emojiPanel) {
        emojiPicker = new compose.EmojiPicker({
          toggle: emojiToggle, panel: emojiPanel,
          // 插在游標位置（有選取文字時取代選取）；選單保持開啟，可以連續插入。
          onPick: (emoji) => {
            if (!active()) return;
            const next = compose.insertAt(content.value, content.selectionStart, content.selectionEnd, emoji);
            content.value = next.value;
            content.setSelectionRange?.(next.caret, next.caret);
            mentionMenu?.close();
            contentChanged();
          },
          onClose: () => { if (active()) content.focus(); },
        });
      }
    };
    onDom(content, "input", () => {
      contentChanged();
      mentionMenu?.update();
    });
    // 點擊或用方向鍵移動游標時，重新判斷游標前是不是正在輸入 @名稱。
    onDom(content, "click", () => mentionMenu?.update());
    onDom(content, "keyup", (event) => {
      if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) mentionMenu?.update();
    });
    onDom(content, "blur", () => mentionMenu?.close());
    onDom(content, "keydown", (event) => {
      // @提及選單開著時，Enter／Tab 是選名稱、Esc 是關選單，不送出訊息。
      if (mentionMenu?.handleKey(event)) return;
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        form.requestSubmit();
      }
    });
    onDom(form, "submit", (event) => {
      event.preventDefault();
      if (sending) return;
      if (authRequired) {
        errorMessage.textContent = "請重新登入後再聊天。";
        return;
      }
      if (!socket.connected || !historyReady) {
        errorMessage.textContent = "尚未連線，請稍後再送出。";
        return;
      }
      const draft = content.value;
      // 名稱由伺服器的登入帳號決定，瀏覽器不提供可冒用的 nickname。
      const payload = { content: draft.trim() };
      if (!payload.content || Array.from(payload.content).length > 200) {
        errorMessage.textContent = "訊息不可為空白，最多 200 字。";
        return;
      }
      errorMessage.textContent = "";
      sending = true;
      updateForm();
      const current = socket;
      const token = generation;
      const version = connectionVersion;
      const sid = current.id;
      current.timeout(7000).emit("chat:send", payload, (error, response) => {
        if (!pageActive || authRequired || socket !== current || generation !== token ||
            connectionVersion !== version || !current.connected || current.id !== sid) return;
        sending = false;
        if (error) {
          errorMessage.textContent = "未收到送出確認，訊息可能已送出；請先查看紀錄再決定是否重送。";
        } else if (!response || !response.ok) {
          if (response?.code === "AUTH_REQUIRED") {
            requireLogin(response.error);
            return;
          }
          // 包含伺服器限流（RATE_LIMITED）：保留草稿，稍後可直接再按送出。
          errorMessage.textContent = response?.error || "訊息未能送出，請稍後再試。";
        } else {
          addMessage(response.message);
          renderMessages();
          if (content.value === draft) {
            content.value = "";
            mentionMenu?.close();
            emojiPicker?.setOpen(false);
          }
          content.focus();
        }
        updateForm();
      });
    });
  }

  function resume() {
    if (pageActive || authRequired) return;
    pageActive = true;
    ++generation;
    ++connectionVersion;
    socket = io("/chat", { autoConnect: false, ...(channel ? { auth: { channel } } : {}) });
    bindSocketHandlers();
    bindDomHandlers();
    initializeCompose();
    updateConnection();
    socket.connect();
  }

  function suspend() {
    if (!pageActive) return;
    pageActive = false;
    ++generation;
    ++connectionVersion;
    removeSocketHandlers();
    for (const [target, name, handler] of activeDomHandlers) target.removeEventListener(name, handler);
    activeDomHandlers = [];
    emojiPicker?.destroy();
    emojiPicker = null;
    mentionMenu?.close();
    mentionMenu = null;
    // 只中止自己擁有的 /chat namespace；不碰 Manager、/webrtc、peer 或媒體軌道。
    socket.disconnect();
    messages.clear();
    giftLines.clear();
    deletedMessages.clear();
    latestMessageId = 0;
    hostAuthor = null;
    guestAuthor = null;
    pinned = null;
    pinnedKey = "";
    moderationGranted = false;
    mutedAuthors = new Set();
    moderationAfterId = null;
    historyReady = false;
    sending = false;
    renderMessages();
    status.dataset.connected = "false";
    if (!authRequired) status.textContent = "聊天室已暫停。";
    updateForm();
  }

  function onPageHide(event) {
    suspend();
    // BFCache 只保留兩個必要的還原事件；永久離頁時也移除它們。
    if (!event.persisted) {
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", onPageShow);
      delete messageList[lifecycleKey];
    }
  }

  function onPageShow(event) { if (event.persisted) resume(); }

  window.addEventListener("pagehide", onPageHide);
  window.addEventListener("pageshow", onPageShow);
  resume();
})();
