import { loadIce, request, PeerSession, stopTracks, mediaErrorMessage } from "./webrtc-common.js";

const video = document.getElementById("local-video");
const start = document.getElementById("start-broadcast");
const stop = document.getElementById("stop-broadcast");
const camera = document.getElementById("toggle-camera");
const mic = document.getElementById("toggle-mic");
const status = document.getElementById("broadcast-status");
const error = document.getElementById("broadcast-error");
const viewerCount = document.getElementById("broadcast-viewers");
const socket = io("/webrtc", { autoConnect: false });
const peers = new Map();
const waitingViewers = new Map();
let configuration;
let localStream = null;
let streamId = null;
let roomState = { live: false };
let generation = 0;
let starting = false;
let claiming = false;
let stopping = false;
let pageActive = true;
let mediaUpdates = Promise.resolve();

function updateControls() {
  const otherHost = roomState.live && roomState.broadcaster_id !== socket.id;
  start.disabled = !configuration || !socket.connected || starting || stopping || !!localStream || otherHost;
  stop.disabled = !starting && !localStream;
  camera.disabled = mic.disabled = !streamId || !localStream || starting || stopping;
  const cameraEnabled = localStream?.getVideoTracks().some((track) => track.enabled) ?? true;
  const micEnabled = localStream?.getAudioTracks().some((track) => track.enabled) ?? true;
  camera.textContent = cameraEnabled ? "關閉攝影機" : "開啟攝影機";
  mic.textContent = micEnabled ? "麥克風靜音" : "取消靜音";
  camera.setAttribute("aria-pressed", String(!cameraEnabled));
  mic.setAttribute("aria-pressed", String(!micEnabled));
  viewerCount.textContent = String(peers.size);
}

function closePeer(viewerId) {
  const peer = peers.get(viewerId);
  if (peer) {
    clearTimeout(peer.timer);
    peer.session.close();
    peers.delete(viewerId);
  }
  updateControls();
}

function releaseMedia() {
  for (const viewerId of [...peers.keys()]) closePeer(viewerId);
  waitingViewers.clear();
  stopTracks(localStream);
  localStream = null;
  streamId = null;
  starting = claiming = false;
  video.srcObject = null;
  updateControls();
}

function currentPeer(peer) {
  return !peer.session.closed && peers.get(peer.viewerId) === peer && streamId === peer.streamId && !!localStream;
}

function signal(event, peer, payload) {
  if (!currentPeer(peer)) return Promise.resolve();
  return request(socket, event, {
    target_id: peer.viewerId, stream_id: peer.streamId, connection_id: peer.connectionId, ...payload,
  }).catch((failure) => {
    if (currentPeer(peer)) error.textContent = mediaErrorMessage(failure);
  });
}

async function addViewer(info) {
  if (!localStream || info.stream_id !== streamId) return;
  if (peers.get(info.viewer_id)?.connectionId === info.connection_id) return;
  closePeer(info.viewer_id);
  const peer = { viewerId: info.viewer_id, streamId, connectionId: info.connection_id };
  try {
    peer.session = new PeerSession(configuration, {
    onIce: (candidate) => { void signal("webrtc:ice", peer, { candidate }); },
    onState: (state) => {
      if (!currentPeer(peer)) return;
      if (state === "connected") clearTimeout(peer.timer);
      if (state === "failed") {
        closePeer(peer.viewerId);
        error.textContent = "有觀眾的影音連線失敗，觀眾可按重新連線。";
      }
    },
    });
  } catch (failure) {
    error.textContent = mediaErrorMessage(failure);
    return;
  }
  peers.set(peer.viewerId, peer);
  peer.session.addLocalStream(localStream);
  peer.timer = setTimeout(() => {
    if (currentPeer(peer) && peer.session.pc.connectionState !== "connected") {
      closePeer(peer.viewerId);
      error.textContent = "有觀眾尚未連線成功，請觀眾重新連線並檢查網路。";
    }
  }, 20000);
  updateControls();
  try {
    const description = await peer.session.createOffer();
    if (description && currentPeer(peer)) await signal("webrtc:offer", peer, { description });
  } catch (failure) {
    if (currentPeer(peer)) {
      closePeer(peer.viewerId);
      error.textContent = mediaErrorMessage(failure);
    }
  }
}

async function stopBroadcast(message = "直播已停止，攝影機與麥克風已釋放。") {
  const token = ++generation;
  const previousId = streamId || (roomState.broadcaster_id === socket.id ? roomState.stream_id : null);
  const registrationPending = claiming;
  releaseMedia();
  stopping = true;
  status.textContent = message;
  updateControls();
  try {
    if (socket.connected && previousId) {
      await request(socket, "broadcast:stop", { stream_id: previousId });
    } else if (registrationPending) {
      // 尚未收到開播確認時，關閉這個 namespace，讓伺服器取消舊 SID 的資格。
      socket.disconnect();
      socket.connect();
    }
  } catch (failure) {
    if (generation === token) {
      error.textContent = mediaErrorMessage(failure);
      socket.disconnect();
      socket.connect();
    }
  } finally {
    if (generation === token) stopping = false;
    updateControls();
  }
}

start.addEventListener("click", async () => {
  if (start.disabled) return;
  const token = ++generation;
  starting = true;
  error.textContent = "";
  status.textContent = "正在等待攝影機與麥克風權限；可按停止取消。";
  updateControls();
  try {
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      throw new Error("無法使用影音裝置，請用 localhost、127.0.0.1 或 HTTPS 開啟。");
    }
    const captured = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
    if (generation !== token || !socket.connected) {
      stopTracks(captured);
      return;
    }
    localStream = captured;
    video.srcObject = captured;
    void video.play().catch(() => {});
    for (const track of captured.getTracks()) {
      track.onended = () => { void stopBroadcast("影音裝置已中斷，直播已停止。請確認裝置後重新開播。"); };
    }
    claiming = true;
    const result = await request(socket, "broadcast:start", { camera_enabled: true, mic_enabled: true });
    if (generation !== token || !localStream) return;
    claiming = starting = false;
    roomState = result.state;
    streamId = result.state.stream_id;
    status.textContent = "直播中。觀眾可從觀看頁面連線。";
    updateControls();
    // 伺服器會先通知既有觀眾，再回 ACK；收到 ACK 前先暫存，避免漏掉第一份 offer。
    for (const info of waitingViewers.values()) void addViewer(info);
    waitingViewers.clear();
  } catch (failure) {
    if (generation !== token) return;
    const message = mediaErrorMessage(failure);
    const cleanup = stopBroadcast("尚未開播。請修正問題後再試。");
    const cleanupGeneration = generation;
    await cleanup;
    if (generation === cleanupGeneration) error.textContent = message;
  }
});

stop.addEventListener("click", () => { void stopBroadcast(); });

function toggleTracks(kind) {
  if (!localStream || !streamId) return;
  const tracks = kind === "video" ? localStream.getVideoTracks() : localStream.getAudioTracks();
  if (!tracks.length) return;
  const enabled = !tracks[0].enabled;
  for (const track of tracks) track.enabled = enabled;
  const token = generation;
  const payload = {
    stream_id: streamId,
    camera_enabled: localStream.getVideoTracks().some((track) => track.enabled),
    mic_enabled: localStream.getAudioTracks().some((track) => track.enabled),
  };
  updateControls();
  mediaUpdates = mediaUpdates.catch(() => {}).then(async () => {
    if (generation === token && streamId === payload.stream_id) await request(socket, "broadcast:media", payload);
  }).catch((failure) => { if (generation === token) error.textContent = mediaErrorMessage(failure); });
}
camera.addEventListener("click", () => toggleTracks("video"));
mic.addEventListener("click", () => toggleTracks("audio"));

socket.on("stream:state", (state) => {
  roomState = state;
  if (streamId && (!state.live || state.broadcaster_id !== socket.id)) {
    ++generation;
    releaseMedia();
    stopping = false;
    status.textContent = "直播已結束，可重新開始。";
  } else if (!localStream && !starting) {
    status.textContent = state.live ? "目前已有另一位主播直播，請先結束該直播。" : "尚未開播，可以開始直播。";
  }
  updateControls();
});
socket.on("viewer:joined", (info) => {
  if (starting && localStream) waitingViewers.set(info.viewer_id, info);
  else void addViewer(info);
});
socket.on("viewer:left", (info) => {
  if (waitingViewers.get(info.viewer_id)?.connection_id === info.connection_id) waitingViewers.delete(info.viewer_id);
  if (peers.get(info.viewer_id)?.connectionId === info.connection_id) closePeer(info.viewer_id);
});
for (const event of ["webrtc:answer", "webrtc:ice"]) {
  socket.on(event, async (data) => {
    const peer = peers.get(data.sender_id);
    if (!peer || !currentPeer(peer) || peer.streamId !== data.stream_id || peer.connectionId !== data.connection_id) return;
    try {
      if (event === "webrtc:answer") await peer.session.applyAnswer(data.description);
      else await peer.session.addCandidate(data.candidate);
    } catch (failure) {
      if (currentPeer(peer)) error.textContent = mediaErrorMessage(failure);
    }
  });
}
socket.on("connect", updateControls);
socket.on("disconnect", () => {
  ++generation;
  releaseMedia();
  stopping = false;
  roomState = { live: false };
  status.textContent = "網站連線中斷，已停止直播及釋放裝置；恢復後請按開始直播。";
  updateControls();
});
socket.on("connect_error", () => {
  error.textContent = "暫時無法連到影音服務，請確認伺服器後重新整理。";
  updateControls();
});
window.addEventListener("pagehide", () => {
  pageActive = false;
  ++generation;
  if (streamId && socket.connected) socket.emit("broadcast:stop", { stream_id: streamId });
  releaseMedia();
  socket.disconnect();
});
window.addEventListener("pageshow", (event) => {
  pageActive = true;
  if (event.persisted && configuration) socket.connect();
});

updateControls();
loadIce().then((value) => {
  if (typeof globalThis.RTCPeerConnection !== "function") throw new Error("這個瀏覽器不支援 WebRTC，請使用新版 Chrome。");
  configuration = value;
  if (pageActive) socket.connect();
}).catch((failure) => { error.textContent = mediaErrorMessage(failure); });
