import {
  loadIce, request, PeerSession, stopTracks, mediaErrorMessage,
  captureMedia, videoBitrateForViewers, formatBitrate, ReactionLayer,
} from "./webrtc-common.js";
import { GiftLayer, Leaderboard } from "./gifts.js";
import { DanmakuLayer } from "./danmaku.js";

const video = document.getElementById("local-video");
const quality = document.getElementById("broadcast-quality");
const start = document.getElementById("start-broadcast");
const stop = document.getElementById("stop-broadcast");
const camera = document.getElementById("toggle-camera");
const mic = document.getElementById("toggle-mic");
const status = document.getElementById("broadcast-status");
const error = document.getElementById("broadcast-error");
const viewerCount = document.getElementById("broadcast-viewers");
// 伺服器推送的觀看人數（含等待開播的觀眾），與本頁的影音連線數分開顯示。
const audienceCount = document.getElementById("broadcast-audience");
// 直播標題：與伺服器 webrtc.MAX_TITLE_LENGTH 一致，以 Unicode code point 計數。
const titleInput = document.getElementById("stream-title");
const titleCount = document.getElementById("stream-title-count");
const MAX_TITLE_LENGTH = 40;
// 聊天訊息飄過本機預覽；只在自己直播中顯示。
const danmaku = new DanmakuLayer(document.getElementById("danmaku-layer"));
// 觀眾送出的表情疊在本機預覽上；數量上限與移除由 ReactionLayer 控制。
const reactions = new ReactionLayer(document.getElementById("reaction-layer"));
// 觀眾送的禮物疊在預覽上，並顯示本場排行榜；主播頁不能送禮。
const gifts = new GiftLayer(document.getElementById("gift-layer"));
const leaderboard = new Leaderboard(
  document.getElementById("gift-leaderboard"), document.getElementById("gift-leaderboard-empty"),
);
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
let captureSummary = "";
let bitrateRound = 0;
let bitrateRejected = false;

// 與伺服器相同：連續空白壓成一個再計數。
function normalizedTitle() {
  return String(titleInput.value ?? "").split(/\s+/).filter(Boolean).join(" ");
}

function titleTooLong() {
  return Array.from(normalizedTitle()).length > MAX_TITLE_LENGTH;
}

function updateControls() {
  const otherHost = roomState.live && roomState.broadcaster_id !== socket.id;
  const length = Array.from(normalizedTitle()).length;
  titleCount.textContent = `${length} / ${MAX_TITLE_LENGTH} 字`;
  titleCount.classList.toggle("over-limit", length > MAX_TITLE_LENGTH);
  // 擷取中或直播中鎖定標題；伺服器只在開播時接收一次。
  titleInput.disabled = starting || stopping || !!localStream;
  start.disabled = !configuration || !socket.connected || starting || stopping || !!localStream || otherHost
    || titleTooLong();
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

// 顯示實際擷取到的設定；瀏覽器可能因鏡頭能力給出與要求不同的值。
function describeCapture(stream) {
  const videoSettings = stream.getVideoTracks()[0]?.getSettings?.() || {};
  const audioSettings = stream.getAudioTracks()[0]?.getSettings?.() || {};
  const parts = [];
  if (videoSettings.width && videoSettings.height) parts.push(`${videoSettings.width}×${videoSettings.height}`);
  if (videoSettings.frameRate) parts.push(`${Math.round(videoSettings.frameRate)} fps`);
  const toggle = (value) => value === false ? "關" : "開";
  if (audioSettings.echoCancellation !== undefined) parts.push(`回音消除 ${toggle(audioSettings.echoCancellation)}`);
  if (audioSettings.noiseSuppression !== undefined) parts.push(`降噪 ${toggle(audioSettings.noiseSuppression)}`);
  return parts.length ? `擷取：${parts.join("・")}` : "擷取：瀏覽器未提供實際設定";
}

function renderQuality() {
  if (!localStream) {
    quality.textContent = "尚未擷取影音；開播後顯示實際解析度、影格率與每位觀眾的位元率上限。";
    return;
  }
  const limit = bitrateRejected
    ? "位元率上限未套用（瀏覽器拒絕設定）"
    : `每位觀眾影像上限 ${formatBitrate(videoBitrateForViewers(peers.size))}`;
  quality.textContent = `${captureSummary}；${limit}`;
}

// 觀眾數變動時重新平分上傳預算；每個 session 的設定排在自己的 SDP 佇列之後。
function rebalanceBitrates() {
  const round = ++bitrateRound;
  const maxBitrate = videoBitrateForViewers(peers.size);
  const targets = [...peers.values()];
  renderQuality();
  return Promise.all(targets.map((peer) => peer.session.limitSenders({ maxBitrate }))).then((results) => {
    if (round !== bitrateRound || !localStream) return;
    // 套用途中已關閉的連線不算瀏覽器拒絕。
    bitrateRejected = results.some((applied, index) => !applied && currentPeer(targets[index]));
    renderQuality();
  });
}

function closePeer(viewerId, { rebalance = true } = {}) {
  const peer = peers.get(viewerId);
  if (peer) {
    clearTimeout(peer.timer);
    peer.session.close();
    peers.delete(viewerId);
    if (rebalance && localStream) void rebalanceBitrates();
  }
  updateControls();
}

function releaseMedia() {
  for (const viewerId of [...peers.keys()]) closePeer(viewerId, { rebalance: false });
  waitingViewers.clear();
  stopTracks(localStream);
  localStream = null;
  streamId = null;
  starting = claiming = false;
  video.srcObject = null;
  reactions.clear();
  danmaku.clear();
  gifts.clear();
  leaderboard.reset(null);
  captureSummary = "";
  bitrateRound += 1;
  bitrateRejected = false;
  renderQuality();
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
    const offering = peer.session.createOffer();
    // createOffer 已先排入佇列，位元率設定排在其後，確保 encodings 已由 setLocalDescription 產生。
    void rebalanceBitrates();
    const description = await offering;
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

titleInput.addEventListener("input", () => {
  if (titleTooLong()) error.textContent = `直播標題最多 ${MAX_TITLE_LENGTH} 字。`;
  else if (error.textContent.startsWith("直播標題")) error.textContent = "";
  updateControls();
});

start.addEventListener("click", async () => {
  if (start.disabled) return;
  // 按下當下的標題；擷取期間輸入框已停用，不會再變動。
  const title = normalizedTitle();
  const token = ++generation;
  starting = true;
  error.textContent = "";
  status.textContent = "正在等待攝影機與麥克風權限；可按停止取消。";
  updateControls();
  try {
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      throw new Error("無法使用影音裝置，請用 localhost、127.0.0.1 或 HTTPS 開啟。");
    }
    // 先要求 720p／30fps 與回音消除、降噪；鏡頭不支援時自動退回瀏覽器預設，不因此無法開播。
    const { stream: captured, fallback } = await captureMedia(navigator.mediaDevices, {
      isCancelled: () => generation !== token,
    });
    if (generation !== token || !socket.connected) {
      stopTracks(captured);
      return;
    }
    localStream = captured;
    captureSummary = describeCapture(captured);
    renderQuality();
    video.srcObject = captured;
    void video.play().catch(() => {});
    for (const track of captured.getTracks()) {
      track.onended = () => { void stopBroadcast("影音裝置已中斷，直播已停止。請確認裝置後重新開播。"); };
    }
    claiming = true;
    const result = await request(socket, "broadcast:start", { camera_enabled: true, mic_enabled: true, title });
    if (generation !== token || !localStream) return;
    claiming = starting = false;
    roomState = result.state;
    streamId = result.state.stream_id;
    // 新的一場從空白排行榜開始；之後由 gift:leaderboard 推播更新。
    leaderboard.reset(streamId);
    status.textContent = fallback
      ? "直播中（鏡頭不支援 720p／30fps，已改用瀏覽器預設）。觀眾可從觀看頁面連線。"
      : "直播中。觀眾可從觀看頁面連線。";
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
// 只在自己正在直播時顯示；另一位主播的直播不疊在這頁的空白預覽上。
socket.on("reaction:show", (data) => { if (streamId) reactions.show(data?.reaction); });
// 只顯示送給自己這一場的禮物；Leaderboard 另外檢查場次與 version。
socket.on("gift:show", (data) => { if (streamId && data?.stream_id === streamId) gifts.show(data); });
socket.on("gift:leaderboard", (data) => { if (streamId) leaderboard.apply(data); });
// 聊天訊息只在自己直播時疊在預覽上，與表情、禮物相同。
socket.on("danmaku:show", (data) => { if (streamId) danmaku.show(data); });
socket.on("viewers:count", (data) => {
  const count = data?.count;
  audienceCount.textContent = Number.isInteger(count) && count >= 0 ? count.toLocaleString("zh-TW") : "—";
});
socket.on("connect", updateControls);
socket.on("disconnect", () => {
  ++generation;
  releaseMedia();
  stopping = false;
  roomState = { live: false };
  // 重新連線時伺服器會再送一次目前人數。
  audienceCount.textContent = "—";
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
