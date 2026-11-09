"use strict";

(() => {
  const form = document.getElementById("chat-form");
  // 訪客觀看頁沒有輸入表單，不建立聊天室 Socket，也不影響影音 Socket。
  if (!form) return;

  const content = document.getElementById("content");
  const sendButton = document.getElementById("send-button");
  const status = document.getElementById("connection-status");
  const errorMessage = document.getElementById("chat-error");
  const characterCount = document.getElementById("character-count");
  const messageList = document.getElementById("messages");
  const emptyChat = document.getElementById("empty-chat");
  const conversation = document.querySelector(".conversation");
  const loginPrompt = document.getElementById("chat-login-prompt");
  const messages = new Map();
  let historyReady = false;
  let sending = false;
  let authRequired = false;

  if (typeof io !== "function") {
    status.textContent = "聊天室程式未能載入，請重新整理頁面。";
    return;
  }

  const socket = io("/chat", { autoConnect: false });

  function updateForm() {
    // 使用 Unicode code point 計數，與 Python len 一致，包含 emoji。
    const length = Array.from(content.value.trim()).length;
    characterCount.textContent = `${length} / 200 字`;
    characterCount.classList.toggle("over-limit", length > 200);
    sendButton.disabled = authRequired || sending || !socket.connected || !historyReady ||
      length === 0 || length > 200;
    sendButton.textContent = sending ? "正在送出…" : "送出訊息";
  }

  function updateConnection() {
    if (authRequired) return;
    const ready = socket.connected && historyReady;
    status.dataset.connected = String(ready);
    status.textContent = ready ? "已連線，可以開始聊天。" : "正在連線並載入紀錄…";
    updateForm();
  }

  function requireLogin(message) {
    authRequired = true;
    historyReady = false;
    sending = false;
    // 只中止 /chat namespace，保留共用 Socket.IO Manager 的影音重連設定。
    socket.disconnect();
    status.dataset.connected = "false";
    status.textContent = "登入已失效，請重新登入後再聊天。";
    errorMessage.textContent = message || "請重新登入。";
    loginPrompt.hidden = false;
    updateForm();
  }

  function renderMessages() {
    const nearBottom = conversation.scrollHeight - conversation.scrollTop - conversation.clientHeight < 90;
    const fragment = document.createDocumentFragment();
    for (const message of [...messages.values()].sort((a, b) => a.id - b.id)) {
      const item = document.createElement("li");
      item.className = "chat-message";
      item.dataset.messageId = String(message.id);
      const metadata = document.createElement("div");
      metadata.className = "message-meta";
      const author = document.createElement("strong");
      author.className = "message-nickname";
      author.textContent = message.nickname;
      const time = document.createElement("time");
      time.dateTime = message.created_at;
      time.textContent = new Date(message.created_at).toLocaleString("zh-TW", { hour12: false });
      const body = document.createElement("p");
      body.className = "message-content";
      // 所有使用者文字只能作為文字節點顯示，絕不交給 HTML parser。
      body.textContent = message.content;
      metadata.append(author, time);
      item.append(metadata, body);
      fragment.append(item);
    }
    messageList.replaceChildren(fragment);
    emptyChat.hidden = messages.size > 0;
    emptyChat.textContent = "還沒有訊息，來打聲招呼吧。";
    if (nearBottom) conversation.scrollTop = conversation.scrollHeight;
  }

  function addMessage(message) {
    messages.set(message.id, message);
  }

  socket.on("connect", updateConnection);
  socket.on("chat:history", (data) => {
    if (authRequired) return;
    for (const message of data.messages) addMessage(message);
    historyReady = true;
    renderMessages();
    updateConnection();
  });
  socket.on("chat:message", (message) => {
    if (authRequired) return;
    addMessage(message);
    renderMessages();
  });
  socket.on("disconnect", () => {
    if (authRequired) return;
    historyReady = false;
    updateForm();
    status.dataset.connected = "false";
    status.textContent = "連線中斷，正在重新連線；未送出的文字會保留。";
  });
  socket.on("connect_error", (error) => {
    // namespace 被後端拒絕時 Socket.IO 不會自動重試；網路暫時中斷仍可重連。
    if (error?.data?.code === "AUTH_REQUIRED" || socket.active === false) {
      requireLogin("聊天室連線遭拒，請確認登入狀態後重新整理。");
      return;
    }
    historyReady = false;
    updateForm();
    status.dataset.connected = "false";
    status.textContent = "暫時無法連線，請確認伺服器狀態後重新整理。";
  });

  socket.on("chat:auth_required", (response) => requireLogin(response?.error));
  content.addEventListener("input", () => {
    if (authRequired) return;
    errorMessage.textContent = Array.from(content.value.trim()).length > 200 ? "訊息最多 200 字。" : "";
    updateForm();
  });
  content.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      form.requestSubmit();
    }
  });
  form.addEventListener("submit", (event) => {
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
    socket.timeout(7000).emit("chat:send", payload, (error, response) => {
      sending = false;
      if (error) {
        errorMessage.textContent = "未收到送出確認，訊息可能已送出；請先查看紀錄再決定是否重送。";
      } else if (!response || !response.ok) {
        if (response?.code === "AUTH_REQUIRED") {
          requireLogin(response.error);
          return;
        }
        errorMessage.textContent = response?.error || "訊息未能送出，請稍後再試。";
      } else {
        addMessage(response.message);
        renderMessages();
        if (content.value === draft) content.value = "";
        content.focus();
      }
      updateForm();
    });
  });

  updateForm();
  socket.connect();
})();
