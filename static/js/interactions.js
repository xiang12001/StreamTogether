// 主播管理與投票使用獨立的訊號連線，不加入觀眾，不增加觀看人數、不更動影音軌道。
// 投票變更由伺服器合併後廣播公開結果（poll:changed），各頁直接套用，不再每次變更都回頭查詢；
// 自己的投票選擇只在連線、換場、自己操作或按「重新讀取」時向伺服器查詢。
const RETRY_DELAY_MS = 2000;
const EMPTY_STATE = Object.freeze({ can_manage: false, logged_in: false, is_host_account: false, stream_id: null });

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

// 廣播不含個人選擇：同一題保留自己的選擇；新題剛發起、還沒有人投過，選擇為 null。
export function mergePublicPoll(current, incoming) {
  const voted = current && current.id === incoming.id ? current.voted_option ?? null : null;
  return { ...incoming, voted_option: voted };
}

export function createInteractions(doc, socket, {
  notify = (name, detail) => { doc.dispatchEvent(new CustomEvent(name, { detail })); },
  setTimer = (callback, delay) => setTimeout(callback, delay),
  clearTimer = (timer) => clearTimeout(timer),
} = {}) {
  const element = (id) => doc.getElementById(id);
  const panel = element("poll-panel");
  if (!panel) return null;
  // 只有主播後台有聊天室管理區：觀眾頁不查詢刪留言權限，也不顯示發起／結束投票。
  // 主播在同一瀏覽器開觀眾頁時共用登入，伺服器仍會回 can_manage，這裡只看結果。
  const hostPage = !!element("host-chat");
  const error = element("interaction-error");
  const status = element("poll-status");
  const createForm = element("poll-create");
  const closeButton = element("poll-close");
  const optionList = element("poll-options");
  let snapshot = null;
  let state = { ...EMPTY_STATE };
  let busy = false;
  let pollSyncVersion = 0;
  let moderationSyncVersion = 0;
  // 畫面上的題目被廣播或自己的投票更新時遞增；進行中的查詢回來時據此判斷結果是否可能較舊。
  let localChange = 0;
  // 目前已知的場次；undefined 代表這次連線還沒收到 stream:state。
  let knownStream;
  let retryTimer = null;
  const retryKinds = new Set();

  function call(event, payload = {}) {
    return new Promise((resolve, reject) => {
      if (!socket.connected) return reject(new Error("連線已中斷，請稍後重試。"));
      socket.timeout(7000).emit(event, payload, (failure, result) => {
        if (failure) reject(new Error("未收到操作確認，請重新讀取後確認結果，避免重複送出。"));
        else if (!result?.ok) reject(Object.assign(new Error(result?.error || "操作未能完成。"), { code: result?.code }));
        else resolve(result);
      });
    });
  }

  // afterMessageId：id 大於它的才是本場留言，聊天室只在這些留言上顯示刪除按鈕。
  function permissions(allowed, afterMessageId = null) {
    const granted = allowed && socket.connected;
    notify("host:permissions", {
      allowed: granted,
      afterMessageId: granted && Number.isInteger(afterMessageId) ? afterMessageId : null,
    });
  }

  function mutedList(list) {
    const authors = Array.isArray(list) ? list.map((item) => item?.author).filter((author) => typeof author === "string") : [];
    notify("host:muted", { authors });
  }

  function normalize(poll) {
    return poll ? { ...poll, voted_option: poll.voted_option ?? null } : null;
  }

  // 只有屬於目前直播場次、尚未結束的題目才算進行中。停播時伺服器若沒能結束舊題目（資料庫暫時錯誤），
  // 這裡仍顯示為已結束，不會停在「投票進行中」；伺服器會在背景重試結束它。
  function pollActive() {
    return !!snapshot && snapshot.closed_at === null && state.stream_id !== null
      && snapshot.stream_id === state.stream_id;
  }

  // 與伺服器 poll:sync 的 can_vote 規則相同；收到新題的公開廣播時，不必回頭查詢就能判斷。
  function canVote() {
    return pollActive() && state.logged_in && !state.is_host_account && !state.can_manage
      && snapshot.voted_option === null;
  }

  function render() {
    const active = pollActive();
    const votable = canVote();
    // 主播帳號在觀眾頁（或其他瀏覽器）只能看結果，管理請到主播後台。
    const hostViewer = state.is_host_account && !state.can_manage;
    element("poll-result").hidden = !snapshot;
    createForm.hidden = !state.can_manage || active;
    closeButton.hidden = !state.can_manage || !active;
    closeButton.disabled = busy || !socket.connected;
    element("poll-start").disabled = busy || !socket.connected;
    if (!socket.connected) status.textContent = "投票連線中斷，正在等待恢復…";
    else if (!snapshot) {
      status.textContent = state.can_manage ? "你可以發起本場直播的第一個投票。"
        : hostViewer ? "目前沒有投票；請在主播後台發起投票。" : "目前沒有投票，等待主播發起。";
    } else if (!active) status.textContent = "投票已結束，以下為最後結果。";
    else if (snapshot.voted_option !== null) status.textContent = "你已投票，結果會即時更新。";
    else if (state.can_manage) status.textContent = "投票進行中，你可以隨時結束投票。";
    else if (hostViewer) status.textContent = "投票進行中；主播帳號在這裡只看結果，請在主播後台管理投票。";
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
      if (votable) {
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

  // 被限流時保留目前畫面，稍後各重試一次；同一時間只排一個計時器。
  function scheduleRetry(kind) {
    retryKinds.add(kind);
    if (retryTimer !== null) return;
    retryTimer = setTimer(() => {
      retryTimer = null;
      const kinds = [...retryKinds];
      retryKinds.clear();
      if (!socket.connected) return;
      if (kinds.includes("poll")) void syncPoll();
      if (kinds.includes("moderation")) void syncModeration();
    }, RETRY_DELAY_MS);
  }

  function cancelRetry() {
    if (retryTimer !== null) clearTimer(retryTimer);
    retryTimer = null;
    retryKinds.clear();
  }

  function applySyncedPoll(incoming, raced) {
    incoming = normalize(incoming);
    // 查詢期間畫面沒被更新：以伺服器回應為準，包含「本場還沒有投票」的 null（清掉上一場的題目）。
    if (!raced) {
      snapshot = incoming;
      return;
    }
    // 查詢期間收到廣播或自己投了票：不以可能較舊的結果清空或倒退畫面；
    // 同一題的自己選擇只會從 null 變成有值，所以兩邊取有值的一方。
    if (!incoming) return;
    const sameVote = snapshot && snapshot.id === incoming.id
      ? snapshot.voted_option ?? incoming.voted_option : incoming.voted_option;
    if (acceptPoll(snapshot, incoming)) snapshot = { ...incoming, voted_option: sameVote };
    else if (snapshot && snapshot.id === incoming.id) snapshot = { ...snapshot, voted_option: sameVote };
  }

  async function syncPoll() {
    const version = ++pollSyncVersion;
    const changeAtStart = localChange;
    const sid = socket.id;
    try {
      const result = await call("poll:sync");
      if (version !== pollSyncVersion || sid !== socket.id || !socket.connected) return;
      state = {
        can_manage: hostPage && result.can_manage === true, logged_in: result.logged_in === true,
        is_host_account: result.is_host_account === true,
        stream_id: typeof result.stream_id === "string" ? result.stream_id : null,
      };
      applySyncedPoll(result.poll, changeAtStart !== localChange);
      render();
    } catch (failure) {
      if (version !== pollSyncVersion || sid !== socket.id || !socket.connected) return;
      error.textContent = failure.message;
      if (failure.code === "RATE_LIMITED") {
        scheduleRetry("poll");
        return;
      }
      state = { ...EMPTY_STATE };
      render();
    }
  }

  async function syncModeration() {
    if (!hostPage) return;
    const version = ++moderationSyncVersion;
    const sid = socket.id;
    try {
      const result = await call("moderation:sync");
      if (version !== moderationSyncVersion || sid !== socket.id || !socket.connected) return;
      // 先更新禁言名單，再通知權限（聊天室最後依權限重畫一次）。
      mutedList(result.muted);
      permissions(result.can_moderate === true, result.after_message_id);
    } catch (failure) {
      if (version !== moderationSyncVersion || sid !== socket.id || !socket.connected) return;
      error.textContent = failure.message;
      if (failure.code === "RATE_LIMITED") {
        scheduleRetry("moderation");
        return;
      }
      permissions(false);
    }
  }

  async function sync() {
    await Promise.all([syncPoll(), syncModeration()]);
  }

  async function perform(event, payload) {
    if (busy) return;
    busy = true;
    error.textContent = "";
    render();
    let succeeded = false;
    try {
      const result = await call(event, payload);
      succeeded = true;
      // 禁言名單（#31）：ACK 帶回目前名單，聊天室依此切換「禁言／解除禁言」。
      if (event === "moderation:mute" || event === "moderation:unmute") mutedList(result.muted);
      if (event === "poll:create") createForm.reset();
      if (event === "poll:vote" && snapshot?.id === payload.poll_id) {
        // 自己的選擇直接由 ACK 標記，票數等合併廣播更新，不必回頭查詢。
        snapshot = { ...snapshot, voted_option: payload.option_id };
        ++localChange;
      }
    } catch (failure) {
      error.textContent = failure.message;
    } finally {
      busy = false;
    }
    // 主播發起／結束投票後查一次（只有主播自己）；投票失敗（例如已在其他分頁投過）時重新取得自己的狀態。
    if (event === "poll:create" || event === "poll:close" || (event === "poll:vote" && !succeeded)) await syncPoll();
    render();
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
  // 置頂／取消置頂：聊天室（chat.js）的按鈕送來留言 id；結果由伺服器以 chat:pinned 通知所有聊天室，這裡只顯示錯誤。
  doc.addEventListener("host:pin-message", (event) => {
    void perform("moderation:pin", { message_id: event.detail.id });
  });
  doc.addEventListener("host:unpin-message", (event) => {
    void perform("moderation:unpin", { message_id: event.detail.id });
  });
  // 禁言／解除禁言（#31）：只在本場有效，伺服器以留言 id 查出帳號。
  doc.addEventListener("host:mute-message", (event) => {
    void perform("moderation:mute", { message_id: event.detail.id });
  });
  doc.addEventListener("host:unmute-author", (event) => {
    void perform("moderation:unmute", { author: event.detail.author });
  });
  element("interaction-refresh").addEventListener("click", () => { error.textContent = ""; void sync(); });
  socket.on("connect", () => { void sync(); });
  socket.on("stream:state", (data) => {
    // 只有換場（開播、停播）才重新查詢；主播切換麥克風、鏡頭或螢幕分享不影響投票與權限。
    const streamId = data?.live === true && typeof data.stream_id === "string" ? data.stream_id : null;
    if (streamId === knownStream) return;
    // 連線時伺服器會先送一次 stream:state，再由 connect 觸發查詢，第一則不必另外查。
    const first = knownStream === undefined;
    knownStream = streamId;
    state = { ...state, stream_id: streamId };
    render();
    if (!first) void sync();
  });
  socket.on("poll:changed", (data) => {
    const incoming = data?.poll;
    if (!incoming || !Number.isInteger(incoming.id)) return;
    // 直播中只顯示本場題目，不顯示上一場的投票；沒開播時顯示最近一題的最後結果。
    if (state.stream_id !== null && incoming.stream_id !== state.stream_id) return;
    if (!acceptPoll(snapshot, incoming)) return;
    snapshot = mergePublicPoll(snapshot, incoming);
    ++localChange;
    render();
  });
  socket.on("disconnect", () => {
    ++pollSyncVersion;
    ++moderationSyncVersion;
    knownStream = undefined;
    cancelRetry();
    permissions(false);
    state = { ...EMPTY_STATE };
    render();
  });
  socket.on("connect_error", () => {
    permissions(false);
    status.textContent = "無法連到投票服務，請重新整理或按重新讀取。";
  });
  return {
    sync, syncPoll, syncModeration, render, perform,
    get snapshot() { return snapshot; },
    get state() { return state; },
  };
}

if (typeof document !== "undefined" && document.getElementById("poll-panel")) {
  const socket = io("/webrtc", { autoConnect: false,
    ...(document.body?.dataset?.channel ? { auth: { channel: document.body.dataset.channel } } : {}),
  });
  createInteractions(document, socket);
  window.addEventListener("pagehide", () => socket.disconnect());
  window.addEventListener("pageshow", (event) => { if (event.persisted) socket.connect(); });
  socket.connect();
}
