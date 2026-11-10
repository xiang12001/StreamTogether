import {
  loadIce, request, PeerSession, mediaErrorMessage,
  preferLowLatencyPlayback, readPlaybackStats, formatPlaybackStats, ReactionLayer,
} from "./webrtc-common.js";

const video = document.getElementById("remote-video");
const status = document.getElementById("watch-status");
const error = document.getElementById("watch-error");
const mediaState = document.getElementById("media-state");
const play = document.getElementById("play-media");
const retry = document.getElementById("retry-watch");
// 連線數據面板：每秒以 getStats 更新，收合由原生 <details> 處理。
const statFields = {
  latency: document.getElementById("stat-latency"),
  resolution: document.getElementById("stat-resolution"),
  fps: document.getElementById("stat-fps"),
  bitrate: document.getElementById("stat-bitrate"),
  route: document.getElementById("stat-route"),
};
const bufferTarget = document.getElementById("stat-buffer-target");
// 表情反應：代號與伺服器一致，畫面動畫由 ReactionLayer 控制數量與移除。
const reactionButtons = [
  ["heart", document.getElementById("reaction-heart")],
  ["laugh", document.getElementById("reaction-laugh")],
  ["clap", document.getElementById("reaction-clap")],
  ["wow", document.getElementById("reaction-wow")],
];
const reactions = new ReactionLayer(document.getElementById("reaction-layer"));
const STATS_INTERVAL_MS = 1000;
const socket = io("/webrtc", { autoConnect: false });
let configuration;
let roomState = { live: false };
let peer = null;
let retrying = false;
let retryTimer;
let automaticRetries = 0;
let lifecycle = 0;
let retryVersion = 0;
let pageActive = true;

function updateControls() {
  retry.disabled = !socket.connected || retrying || !roomState.live;
  // 沒在直播或連線中斷時停用表情；伺服器同樣會拒絕。
  for (const [, button] of reactionButtons) button.disabled = !socket.connected || !roomState.live;
}
function isCurrent(value) {
  return peer === value && !value.session.closed && roomState.live && roomState.stream_id === value.streamId;
}
function renderStats(view) {
  const text = formatPlaybackStats(view);
  for (const [name, element] of Object.entries(statFields)) element.textContent = text[name];
}

function renderBufferTarget(applied) {
  bufferTarget.textContent = applied === undefined
    ? "播放緩衝目標：等待影音軌道。"
    : applied ? "播放緩衝目標：已設為 0 ms（不額外加緩衝）。" : "播放緩衝目標：此瀏覽器不支援，使用預設緩衝。";
}

// 用串接的 setTimeout，上一次 getStats 完成才排下一次，避免慢速讀取重疊。
function scheduleStats(value) {
  clearTimeout(value.statsTimer);
  value.statsTimer = setTimeout(async () => {
    if (!isCurrent(value)) return;
    try {
      const report = await value.session.getStats();
      if (report && isCurrent(value)) {
        const result = readPlaybackStats(report, value.statsSample);
        value.statsSample = result.sample;
        renderStats(result.view);
      }
    } catch {
      // 單次讀取失敗只略過，不影響播放；下一秒再試。
    }
    if (isCurrent(value)) scheduleStats(value);
  }, STATS_INTERVAL_MS);
}

function closePeer() {
  clearTimeout(retryTimer);
  if (peer) {
    clearTimeout(peer.timer);
    clearTimeout(peer.statsTimer);
    peer.session.close();
    peer = null;
  }
  video.srcObject = null;
  play.hidden = true;
  renderStats(null);
  renderBufferTarget(undefined);
}

async function resumePlayback() {
  const current = peer;
  if (!current || !video.srcObject) return;
  try {
    await video.play();
    if (isCurrent(current)) {
      play.hidden = true;
      status.textContent = "正在播放直播影像與聲音。";
    }
  } catch {
    if (isCurrent(current)) {
      play.hidden = false;
      status.textContent = "已收到影音；請按「播放影像與聲音」啟用播放。";
    }
  }
}
play.addEventListener("click", () => { video.muted = false; void resumePlayback(); });

async function reconnect(manual = false) {
  if (!socket.connected || !roomState.live || retrying) return;
  if (manual) automaticRetries = 0;
  const token = lifecycle;
  const sid = socket.id;
  const version = ++retryVersion;
  retrying = true;
  error.textContent = "";
  status.textContent = "正在重新建立影音連線…";
  closePeer();
  updateControls();
  try {
    await request(socket, "viewer:retry", {});
  } catch (failure) {
    if (lifecycle === token && socket.id === sid && retryVersion === version) error.textContent = mediaErrorMessage(failure);
  } finally {
    if (lifecycle === token && socket.id === sid && retryVersion === version) {
      retrying = false;
      updateControls();
    }
  }
}
retry.addEventListener("click", () => { void reconnect(true); });

// 不等 ACK：表情不需要確認，被伺服器限流丟掉時也不顯示錯誤；自己的表情由伺服器廣播回來顯示。
for (const [code, button] of reactionButtons) {
  button.addEventListener("click", () => {
    if (socket.connected && roomState.live) socket.emit("reaction:send", { reaction: code });
  });
}
socket.on("reaction:show", (data) => { if (roomState.live) reactions.show(data?.reaction); });

function scheduleRetry(value, delay) {
  clearTimeout(retryTimer);
  retryTimer = setTimeout(() => {
    if (!isCurrent(value) || !socket.connected) return;
    if (automaticRetries >= 2) {
      error.textContent = "影音連線未成功，請按重新連線；不同網路可能需要後續 TURN 中繼。";
      return;
    }
    automaticRetries += 1;
    void reconnect();
  }, delay);
}

function signal(event, value, payload) {
  if (!isCurrent(value)) return Promise.resolve();
  return request(socket, event, {
    target_id: value.peerId, stream_id: value.streamId, connection_id: value.connectionId, ...payload,
  }).catch((failure) => { if (isCurrent(value)) error.textContent = mediaErrorMessage(failure); });
}

socket.on("stream:state", (state) => {
  const changed = state.stream_id !== roomState.stream_id;
  roomState = state;
  if (!state.live || changed) {
    lifecycle += 1;
    retryVersion += 1;
    retrying = false;
    closePeer();
    reactions.clear();
    automaticRetries = 0;
    error.textContent = "";
    status.textContent = state.live ? "主播已開播，正在建立影音連線…" : "主播尚未開播或已停止，請留在此頁等待。";
  }
  mediaState.textContent = state.live
    ? `攝影機：${state.camera_enabled ? "開啟" : "關閉"}｜麥克風：${state.mic_enabled ? "開啟" : "靜音"}`
    : "目前沒有直播影音。";
  updateControls();
});

socket.on("peer:prepare", (info) => {
  if (!roomState.live || roomState.stream_id !== info.stream_id) return;
  closePeer();
  const value = { peerId: info.peer_id, streamId: info.stream_id, connectionId: info.connection_id };
  try {
    value.session = new PeerSession(configuration, {
    onIce: (candidate) => { void signal("webrtc:ice", value, { candidate }); },
    onTrack: (event) => {
      if (!isCurrent(value)) return;
      // 影像與聲音各觸發一次；兩者都套用成功才顯示「已設為 0 ms」。
      const applied = preferLowLatencyPlayback(event.receiver);
      value.bufferTarget = value.bufferTarget === undefined ? applied : value.bufferTarget && applied;
      renderBufferTarget(value.bufferTarget);
      if (event.streams[0]) video.srcObject = event.streams[0];
      else {
        if (!video.srcObject) video.srcObject = new MediaStream();
        if (!video.srcObject.getTracks().includes(event.track)) video.srcObject.addTrack(event.track);
      }
      void resumePlayback();
    },
    onState: (state) => {
      if (!isCurrent(value)) return;
      if (state === "connected") {
        clearTimeout(value.timer);
        clearTimeout(retryTimer);
        automaticRetries = 0;
        error.textContent = "";
      } else if (state === "disconnected") {
        status.textContent = "影音暫時中斷，正在等待恢復…";
        scheduleRetry(value, 5000);
      } else if (state === "failed") {
        status.textContent = "影音連線失敗，正在嘗試重新連線…";
        scheduleRetry(value, 300);
      }
    },
    });
  } catch (failure) {
    error.textContent = mediaErrorMessage(failure);
    status.textContent = "無法建立影音連線，請檢查設定後重新連線。";
    return;
  }
  peer = value;
  value.timer = setTimeout(() => {
    if (isCurrent(value) && value.session.pc.connectionState !== "connected") scheduleRetry(value, 0);
  }, 20000);
  scheduleStats(value);
  status.textContent = "正在接收主播的影音連線…";
});

for (const event of ["webrtc:offer", "webrtc:ice"]) {
  socket.on(event, async (data) => {
    const value = peer;
    if (!value || !isCurrent(value) || value.peerId !== data.sender_id || value.streamId !== data.stream_id || value.connectionId !== data.connection_id) return;
    try {
      if (event === "webrtc:offer") {
        const description = await value.session.answerOffer(data.description);
        if (description && isCurrent(value)) await signal("webrtc:answer", value, { description });
      } else {
        await value.session.addCandidate(data.candidate);
      }
    } catch (failure) {
      if (isCurrent(value)) {
        error.textContent = mediaErrorMessage(failure);
        scheduleRetry(value, 300);
      }
    }
  });
}
socket.on("connect", async () => {
  const token = lifecycle;
  const sid = socket.id;
  error.textContent = "";
  updateControls();
  try { await request(socket, "viewer:join", {}); }
  catch (failure) {
    if (lifecycle === token && socket.id === sid) error.textContent = mediaErrorMessage(failure);
  }
});
socket.on("disconnect", () => {
  lifecycle += 1;
  retryVersion += 1;
  closePeer();
  reactions.clear();
  retrying = false;
  roomState = { live: false };
  status.textContent = "網站連線中斷，正在重新連線；聊天室有自己的連線狀態。";
  mediaState.textContent = "等待重新取得主播狀態。";
  updateControls();
});
socket.on("connect_error", () => { error.textContent = "無法連到影音服務，請確認伺服器後重新整理。"; });
window.addEventListener("pagehide", () => {
  pageActive = false;
  lifecycle += 1;
  retryVersion += 1;
  closePeer();
  reactions.clear();
  socket.disconnect();
});
window.addEventListener("pageshow", (event) => {
  pageActive = true;
  if (event.persisted && configuration) socket.connect();
});

loadIce().then((value) => {
  if (typeof globalThis.RTCPeerConnection !== "function") throw new Error("這個瀏覽器不支援 WebRTC，請使用新版 Chrome。");
  configuration = value;
  if (pageActive) socket.connect();
}).catch((failure) => { error.textContent = mediaErrorMessage(failure); });
