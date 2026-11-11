// 主播管理與投票使用獨立的訊號連線，不加入觀眾，不增加觀看人數、不更動影音軌道。
export function validatePollDraft(question, options) {
  const title = String(question ?? "").trim();
  const labels = options.map((value) => String(value ?? "").trim()).filter(Boolean);
  if (!title || Array.from(title).length > 100) throw new Error("投票題目須為 1～100 字。");
  if (labels.length < 2 || labels.length > 4 || labels.some((label) => Array.from(label).length > 50)) {
    throw new Error("請填寫 2～4 個選項，每項最多 50 字。");
  }
  if (new Set(labels.map((label) => label.toLocaleLowerCase())).size !== labels.length) {
    throw new Error("投票選項不可重複。");
  }
  return { question: title, options: labels };
}

export function acceptPoll(current, incoming) {
  if (!current || !incoming) return !current || incoming !== null;
  return incoming.id > current.id || (incoming.id === current.id && incoming.version >= current.version);
}

export function createInteractions(doc, socket, { notify = (name, detail) => {
  doc.dispatchEvent(new CustomEvent(name, { detail }));
} } = {}) {
  const element = (id) => doc.getElementById(id);
  const panel = element("poll-panel");
  if (!panel) return null;
  const error = element("interaction-error");
  const status = element("poll-status");
  const createForm = element("poll-create");
  const closeButton = element("poll-close");
  const optionList = element("poll-options");
  let snapshot = null;
  let state = { can_manage: false, can_vote: false, logged_in: false };
  let busy = false;
  let syncVersion = 0;

  function call(event, payload = {}) {
    return new Promise((resolve, reject) => {
      if (!socket.connected) return reject(new Error("連線已中斷，請稍後重試。"));
      socket.timeout(7000).emit(event, payload, (failure, result) => {
        if (failure) reject(new Error("未收到操作確認，請重新讀取後確認結果，避免重複送出。"));
        else if (!result?.ok) reject(new Error(result?.error || "操作未能完成。"));
        else resolve(result);
      });
    });
  }

  function permissions(allowed) {
    notify("host:permissions", { allowed: allowed && socket.connected });
  }

  function render() {
    const active = !!snapshot && snapshot.closed_at === null;
    element("poll-result").hidden = !snapshot;
    createForm.hidden = !state.can_manage || active;
    closeButton.hidden = !state.can_manage || !active;
    closeButton.disabled = busy || !socket.connected;
    element("poll-start").disabled = busy || !socket.connected;
    if (!socket.connected) status.textContent = "投票連線中斷，正在等待恢復…";
    else if (!snapshot) status.textContent = state.can_manage ? "你可以發起本場直播的第一個投票。" : "目前沒有投票，等待主播發起。";
    else if (!active) status.textContent = "投票已結束，以下為最後結果。";
    else if (snapshot.voted_option !== null) status.textContent = "你已投票，結果會即時更新。";
    else if (state.can_manage) status.textContent = "投票進行中，你可以隨時結束投票。";
    else if (!state.logged_in) status.textContent = "投票進行中，請先登入再投票。";
    else status.textContent = "投票進行中，每個帳號一票，請選擇一個選項。";
    if (!snapshot) return;
    element("poll-question").textContent = snapshot.question;
    element("poll-total").textContent = `共 ${snapshot.total} 票`;
    const rows = snapshot.options.map((option) => {
      const row = doc.createElement("div");
      row.className = "poll-option";
      const label = doc.createElement("span");
      const percent = snapshot.total ? Math.round(option.votes / snapshot.total * 100) : 0;
      label.textContent = `${option.label}：${option.votes} 票（${percent}%）${snapshot.voted_option === option.id ? " ✓ 你的選擇" : ""}`;
      const progress = doc.createElement("progress");
      progress.max = Math.max(1, snapshot.total);
      progress.value = option.votes;
      progress.setAttribute("aria-label", `${option.label} 得票比例`);
      row.append(label, progress);
      if (active && state.can_vote) {
        const button = doc.createElement("button");
        button.type = "button";
        button.className = "secondary-button";
        button.textContent = "投這一票";
        button.disabled = busy || !socket.connected;
        button.addEventListener("click", () => perform("poll:vote", { poll_id: snapshot.id, option_id: option.id }));
        row.append(button);
      }
      return row;
    });
    optionList.replaceChildren(...rows);
  }

  async function sync() {
    const version = ++syncVersion;
    const sid = socket.id;
    try {
      const [poll, permission] = await Promise.all([call("poll:sync"), call("moderation:sync")]);
      if (version !== syncVersion || sid !== socket.id || !socket.connected) return;
      if (acceptPoll(snapshot, poll.poll)) snapshot = poll.poll;
      state = poll;
      permissions(permission.can_moderate);
      render();
    } catch (failure) {
      if (version === syncVersion && socket.connected) {
        permissions(false);
        state = { can_manage: false, can_vote: false, logged_in: false };
        render();
        error.textContent = failure.message;
      }
    }
  }

  async function perform(event, payload) {
    if (busy) return;
    busy = true;
    error.textContent = "";
    render();
    try {
      await call(event, payload);
      if (event === "poll:create") createForm.reset();
    } catch (failure) {
      error.textContent = failure.message;
    } finally {
      busy = false;
      await sync();
      render();
    }
  }

  createForm.addEventListener("submit", (event) => {
    event.preventDefault();
    try {
      const draft = validatePollDraft(element("poll-question-input").value,
        [1, 2, 3, 4].map((index) => element(`poll-option-${index}`).value));
      void perform("poll:create", draft);
    } catch (failure) { error.textContent = failure.message; }
  });
  closeButton.addEventListener("click", () => {
    if (snapshot) void perform("poll:close", { poll_id: snapshot.id });
  });
  doc.addEventListener("host:delete-message", (event) => {
    void perform("moderation:delete", { message_id: event.detail.id });
  });
  element("interaction-refresh").addEventListener("click", () => { error.textContent = ""; void sync(); });
  socket.on("connect", () => { void sync(); });
  socket.on("stream:state", () => { void sync(); });
  socket.on("poll:changed", () => { void sync(); });
  socket.on("disconnect", () => {
    ++syncVersion;
    permissions(false);
    state = { can_manage: false, can_vote: false, logged_in: false };
    render();
  });
  socket.on("connect_error", () => {
    permissions(false);
    status.textContent = "無法連到投票服務，請重新整理或按重新讀取。";
  });
  return { sync, render, perform, get snapshot() { return snapshot; } };
}

if (typeof document !== "undefined" && document.getElementById("poll-panel")) {
  const socket = io("/webrtc", { autoConnect: false });
  createInteractions(document, socket);
  window.addEventListener("pagehide", () => socket.disconnect());
  window.addEventListener("pageshow", (event) => { if (event.persisted) socket.connect(); });
  socket.connect();
}
