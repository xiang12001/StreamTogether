import { loadIce, request, PeerSession, mediaErrorMessage } from "./webrtc-common.js";

const video = document.getElementById("remote-video");
const status = document.getElementById("watch-status");
const error = document.getElementById("watch-error");
const mediaState = document.getElementById("media-state");
const play = document.getElementById("play-media");
const retry = document.getElementById("retry-watch");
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

function updateControls() { retry.disabled = !socket.connected || retrying || !roomState.live; }
function isCurrent(value) {
  return peer === value && !value.session.closed && roomState.live && roomState.stream_id === value.streamId;
}
function closePeer() {
  clearTimeout(retryTimer);
  if (peer) {
    clearTimeout(peer.timer);
    peer.session.close();
    peer = null;
  }
  video.srcObject = null;
  play.hidden = true;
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
