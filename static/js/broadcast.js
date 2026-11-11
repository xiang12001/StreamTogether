import {
  loadIce, request, PeerSession, stopTracks, mediaErrorMessage,
  captureMedia, videoBitrateForViewers, formatBitrate, ReactionLayer,
} from "./webrtc-common.js";
import { GiftLayer, Leaderboard } from "./gifts.js";
import { DanmakuLayer, loadDanmakuPreference, storeDanmakuPreference } from "./danmaku.js";
import {
  FILTERS, ORIGINAL_FILTER, findFilter, FilterPipeline, AudioMixer, audioMixingSupported,
  DEFAULT_MIC_VOLUME, DEFAULT_MUSIC_VOLUME,
} from "./studio-effects.js";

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
// 聊天訊息飄過本機預覽；只在自己直播中且主播開啟彈幕時顯示。偏好與觀眾頁分開記住，
// 主播在同一個瀏覽器另開觀眾頁確認時不會互相影響。
const danmaku = new DanmakuLayer(document.getElementById("danmaku-layer"));
const danmakuToggle = document.getElementById("danmaku-toggle");
const DANMAKU_PREFERENCE_KEY = "streamtogether.danmaku.studio";
// 觀眾送出的表情疊在本機預覽上；數量上限與移除由 ReactionLayer 控制。
const reactions = new ReactionLayer(document.getElementById("reaction-layer"));
// 觀眾送的禮物疊在預覽上，並顯示本場排行榜；主播頁不能送禮。
const gifts = new GiftLayer(document.getElementById("gift-layer"));
const leaderboard = new Leaderboard(
  document.getElementById("gift-leaderboard"), document.getElementById("gift-leaderboard-empty"),
);
// 直播效果：濾鏡畫在 canvas（同時當作預覽），背景音樂以 Web Audio 與麥克風混音。
const filterCanvas = document.getElementById("filter-canvas");
const filterBar = document.getElementById("filter-bar");
const effectsError = document.getElementById("effects-error");
const musicFile = document.getElementById("music-file");
const musicName = document.getElementById("music-name");
const musicToggle = document.getElementById("music-toggle");
const musicVolume = document.getElementById("music-volume");
const musicVolumeValue = document.getElementById("music-volume-value");
const micVolume = document.getElementById("mic-volume");
const micVolumeValue = document.getElementById("mic-volume-value");
const musicMonitor = document.getElementById("music-monitor");
const musicNote = document.getElementById("music-note");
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
let danmakuEnabled = loadDanmakuPreference(DANMAKU_PREFERENCE_KEY);
// 目前送給觀眾的影像與聲音軌：沒用效果時就是原始鏡頭與麥克風，新觀眾加入時也送這兩條。
let outgoingVideo = null;
let outgoingAudio = null;
let filterCode = ORIGINAL_FILTER;
// 只有選了濾鏡才建立；pipelineReady 是第一格畫好時 resolve 的 promise。
let pipeline = null;
let pipelineReady = null;
let filterRequest = 0;
// 混音器在直播中第一次按播放或調整麥克風音量時才建立，沒用到時直接送原始麥克風軌。
const mixingSupported = audioMixingSupported();
let mixer = null;
let musicUrl = null;
let musicBusy = false;

// 濾鏡按鈕依 FILTERS 產生；文字以 textContent 設定。
const filterButtons = FILTERS.map((item) => {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "secondary-button filter-button";
  button.dataset.filter = item.code;
  button.textContent = item.label;
  button.disabled = true;
  button.setAttribute("aria-pressed", String(item.code === ORIGINAL_FILTER));
  button.addEventListener("click", () => { void selectFilter(item.code); });
  return button;
});
filterBar.replaceChildren(...filterButtons);
if (!mixingSupported) musicNote.textContent = "這個瀏覽器不支援背景音樂混音；麥克風照常送出。";

// 與伺服器相同：連續空白壓成一個再計數。
function normalizedTitle() {
  return String(titleInput.value ?? "").split(/\s+/).filter(Boolean).join(" ");
}

function titleTooLong() {
  return Array.from(normalizedTitle()).length > MAX_TITLE_LENGTH;
}

// 直播中（已取得開播確認）才能使用濾鏡與音樂；與攝影機／麥克風按鈕的條件相同。
function canUseEffects() {
  return !!streamId && !!localStream && !starting && !stopping;
}

function cameraEnabled() {
  return localStream?.getVideoTracks().some((track) => track.enabled) ?? true;
}

function filterActive() {
  return !!pipeline?.track && outgoingVideo === pipeline.track;
}

// range 的值為 0～100；空值或格式不符時使用預設值。
function sliderValue(input, fallback) {
  const number = Number.parseFloat(input.value);
  return Number.isFinite(number) ? Math.min(100, Math.max(0, number)) / 100 : fallback;
}

function renderEffects() {
  const usable = canUseEffects();
  for (const button of filterButtons) {
    button.disabled = !usable;
    button.setAttribute("aria-pressed", String(button.dataset.filter === filterCode));
  }
  filterCanvas.hidden = !filterActive();
  musicFile.disabled = !mixingSupported;
  musicToggle.disabled = !mixingSupported || !usable || !musicUrl || musicBusy;
  musicToggle.textContent = mixer?.playing ? "暫停音樂" : "播放音樂";
  musicToggle.setAttribute("aria-label", mixer?.playing ? "暫停背景音樂" : "播放背景音樂");
  musicVolume.disabled = micVolume.disabled = musicMonitor.disabled = !mixingSupported || !usable;
  musicVolumeValue.textContent = `${Math.round(sliderValue(musicVolume, DEFAULT_MUSIC_VOLUME) * 100)}%`;
  micVolumeValue.textContent = `${Math.round(sliderValue(micVolume, DEFAULT_MIC_VOLUME) * 100)}%`;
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
  const micEnabled = localStream?.getAudioTracks().some((track) => track.enabled) ?? true;
  camera.textContent = cameraEnabled() ? "關閉攝影機" : "開啟攝影機";
  mic.textContent = micEnabled ? "麥克風靜音" : "取消靜音";
  camera.setAttribute("aria-pressed", String(!cameraEnabled()));
  mic.setAttribute("aria-pressed", String(!micEnabled));
  viewerCount.textContent = String(peers.size);
  renderEffects();
}

function renderDanmakuToggle() {
  danmakuToggle.textContent = danmakuEnabled ? "彈幕：開" : "彈幕：關";
  danmakuToggle.setAttribute("aria-pressed", String(danmakuEnabled));
}

danmakuToggle.addEventListener("click", () => {
  danmakuEnabled = !danmakuEnabled;
  // 關閉時立即清掉預覽上正在飄的彈幕。
  if (!danmakuEnabled) danmaku.clear();
  storeDanmakuPreference(DANMAKU_PREFERENCE_KEY, danmakuEnabled);
  renderDanmakuToggle();
});
renderDanmakuToggle();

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
  // 開濾鏡時另外列出 canvas 實際輸出的解析度；canvas 尺寸跟著鏡頭，觀眾收到的解析度不變。
  const filter = filterActive()
    ? `；濾鏡 ${findFilter(filterCode)?.label}（輸出 ${pipeline.width}×${pipeline.height}）`
    : "";
  quality.textContent = `${captureSummary}${filter}；${limit}`;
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

// ===== 送出軌道替換 =====
// 對目前所有觀眾以 replaceTrack 換掉同類型的軌道；回傳替換失敗、但仍在線上的觀眾。
async function sendTrack(kind, track) {
  const targets = [...peers.values()];
  const results = await Promise.all(targets.map((peer) => peer.session.replaceTrack(kind, track)));
  return targets.filter((peer, index) => !results[index] && currentPeer(peer));
}

// 換回原始軌道仍失敗的觀眾會停在已停止的效果軌上；關閉該連線，觀眾端會自動重連並拿到目前的軌道。
function dropPeers(failed) {
  for (const peer of failed) closePeer(peer.viewerId);
  if (failed.length) error.textContent = "部分觀眾的影音無法切換，正在請他們重新連線。";
}

function disposePipeline() {
  const old = pipeline;
  pipeline = null;
  pipelineReady = null;
  return old;
}

async function returnToCamera(message = "") {
  // 先換成新的輸出再停止舊 pipeline，觀眾不會收到已停止的軌道。
  const old = disposePipeline();
  filterCode = ORIGINAL_FILTER;
  const cameraTrack = localStream?.getVideoTracks()[0] || null;
  outgoingVideo = cameraTrack;
  if (message) effectsError.textContent = message;
  renderQuality();
  updateControls();
  try {
    if (cameraTrack && old?.track) dropPeers(await sendTrack("video", cameraTrack));
  } finally {
    old?.stop();
  }
}

function filterFailureMessage(failure) {
  if (failure?.code === "UNSUPPORTED") return "這個瀏覽器不支援濾鏡，已改用原始畫面。";
  if (failure?.code === "NO_FRAME") return "鏡頭沒有提供畫面，濾鏡無法套用，已改用原始畫面。";
  return "濾鏡切換失敗，已改回原始畫面。";
}

async function selectFilter(code) {
  const chosen = findFilter(code);
  if (!chosen || !canUseEffects() || code === filterCode) return;
  const request = ++filterRequest;
  const token = generation;
  // 連續快速點擊時只有最後一次生效；停播或重新開播後，舊的非同步結果一律丟棄。
  const stale = () => request !== filterRequest || generation !== token || !localStream;
  filterCode = code;
  effectsError.textContent = "";
  updateControls();
  if (code === ORIGINAL_FILTER) {
    await returnToCamera();
    return;
  }
  try {
    if (!pipeline) {
      pipeline = new FilterPipeline(video, filterCanvas, {
        frameRate: localStream.getVideoTracks()[0]?.getSettings?.().frameRate,
        onResize: () => renderQuality(),
      });
      pipelineReady = pipeline.start(code);
    } else {
      // 已在送出 canvas 軌：只改繪製參數，同一條軌道繼續送，不再 replaceTrack。
      pipeline.setFilter(code);
    }
    const current = pipeline;
    const track = await pipelineReady;
    if (stale() || pipeline !== current) return;
    if (outgoingVideo !== track) {
      // 關閉攝影機時輸出軌同樣停用，觀眾看到的黑畫面與沒開濾鏡時相同。
      track.enabled = cameraEnabled();
      outgoingVideo = track;
      updateControls();
      renderQuality();
      const failed = await sendTrack("video", track);
      if (stale() || pipeline !== current) return;
      if (failed.length) {
        // sender 沒有 replaceTrack 視為瀏覽器不支援；其餘是替換被拒絕。兩者都退回原始畫面。
        const unsupported = failed.some((peer) => typeof peer.session.senders.get("video")?.replaceTrack !== "function");
        throw Object.assign(new Error("replaceTrack failed"), { code: unsupported ? "UNSUPPORTED" : "REPLACE_FAILED" });
      }
    }
    renderQuality();
    updateControls();
  } catch (failure) {
    if (stale()) return;
    await returnToCamera(filterFailureMessage(failure));
  }
}

// ===== 背景音樂 =====
function closeMixer() {
  const old = mixer;
  mixer = null;
  musicBusy = false;
  old?.close();
}

async function returnToMicrophone(message) {
  const old = mixer;
  mixer = null;
  musicBusy = false;
  const micTrack = localStream?.getAudioTracks()[0] || null;
  outgoingAudio = micTrack;
  effectsError.textContent = message;
  updateControls();
  try {
    if (micTrack && old) dropPeers(await sendTrack("audio", micTrack));
  } finally {
    old?.close();
  }
}

// 直播中第一次需要時建立混音器，並把所有觀眾的聲音換成混音軌；之後到停播都送混音軌。
function ensureMixer() {
  if (mixer) return mixer;
  if (!mixingSupported || !canUseEffects()) return null;
  let created;
  try {
    created = new AudioMixer(localStream, {
      micVolume: sliderValue(micVolume, DEFAULT_MIC_VOLUME),
      musicVolume: sliderValue(musicVolume, DEFAULT_MUSIC_VOLUME),
      monitor: !!musicMonitor.checked,
      onMusicState: () => updateControls(),
    });
  } catch (failure) {
    effectsError.textContent = failure?.message || "無法建立背景音樂混音。";
    return null;
  }
  mixer = created;
  if (musicUrl) created.setMusic(musicUrl);
  outgoingAudio = created.track;
  const token = generation;
  void sendTrack("audio", created.track).then((failed) => {
    if (generation !== token || mixer !== created || !failed.length) return;
    void returnToMicrophone("背景音樂無法混入，已改回麥克風原音。");
  });
  updateControls();
  return created;
}

musicFile.addEventListener("change", () => {
  const file = musicFile.files?.[0];
  if (!file) return;
  if (file.type && !file.type.startsWith("audio/")) {
    effectsError.textContent = "請選擇音樂檔（例如 mp3、m4a、wav）。";
    return;
  }
  // 音檔只在本機以 object URL 讀取，不上傳。
  const previous = musicUrl;
  musicUrl = URL.createObjectURL(file);
  musicName.textContent = file.name || "已選擇音樂";
  effectsError.textContent = "";
  // 直播中換檔：舊音樂停止，等主播再按播放。
  mixer?.setMusic(musicUrl);
  if (previous) URL.revokeObjectURL(previous);
  updateControls();
});

musicToggle.addEventListener("click", async () => {
  if (musicToggle.disabled) return;
  if (mixer?.playing) {
    mixer.pause();
    updateControls();
    return;
  }
  const current = ensureMixer();
  if (!current) {
    updateControls();
    return;
  }
  if (!current.hasMusic && musicUrl) current.setMusic(musicUrl);
  musicBusy = true;
  effectsError.textContent = "";
  updateControls();
  try {
    await current.play();
  } catch {
    if (mixer === current) effectsError.textContent = "無法播放這個音樂檔，請換一個 mp3、m4a 或 wav 檔。";
  } finally {
    if (mixer === current) musicBusy = false;
    updateControls();
  }
});

musicVolume.addEventListener("input", () => {
  // 音樂音量在建立混音器時讀取；還沒建立時只更新數字。
  mixer?.setMusicVolume(sliderValue(musicVolume, DEFAULT_MUSIC_VOLUME));
  updateControls();
});

micVolume.addEventListener("input", () => {
  ensureMixer()?.setMicVolume(sliderValue(micVolume, DEFAULT_MIC_VOLUME));
  updateControls();
});

musicMonitor.addEventListener("change", () => {
  mixer?.setMonitor(!!musicMonitor.checked);
});

function releaseMedia() {
  for (const viewerId of [...peers.keys()]) closePeer(viewerId, { rebalance: false });
  waitingViewers.clear();
  // 濾鏡與混音器跟著直播結束；下次開播從原始畫面、麥克風原音開始，已選的音樂檔保留。
  filterRequest += 1;
  disposePipeline()?.stop();
  filterCode = ORIGINAL_FILTER;
  closeMixer();
  outgoingVideo = outgoingAudio = null;
  effectsError.textContent = "";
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
  // 送出目前實際使用的軌道：開了濾鏡或背景音樂時，新觀眾一進來就是處理後的影音。
  peer.session.addLocalStream(localStream, [outgoingVideo, outgoingAudio].filter(Boolean));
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
    outgoingVideo = captured.getVideoTracks()[0] || null;
    outgoingAudio = captured.getAudioTracks()[0] || null;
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
    // 上一場留下的麥克風音量不是 100% 時，這一場一開播就套用，畫面上的數字與實際音量一致。
    if (sliderValue(micVolume, DEFAULT_MIC_VOLUME) !== DEFAULT_MIC_VOLUME) ensureMixer();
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
  // 濾鏡輸出軌跟著攝影機開關；麥克風靜音只關原始麥克風，混音軌保持啟用，背景音樂照常送出。
  if (kind === "video" && filterActive()) outgoingVideo.enabled = enabled;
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
// 聊天訊息只在自己直播且主播開啟彈幕時疊在預覽上。
socket.on("danmaku:show", (data) => { if (streamId && danmakuEnabled) danmaku.show(data); });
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
