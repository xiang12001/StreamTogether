import {
  loadIce, request, PeerSession, stopTracks, mediaErrorMessage,
  captureMedia, videoBitrateForViewers, formatBitrate, ReactionLayer,
  DEGRADATION_PREFERENCE, SCREEN_DEGRADATION_PREFERENCE,
} from "./webrtc-common.js";
import { GiftAlerts, Leaderboard, SuperchatQueue } from "./gifts.js";
import { DanmakuLayer, loadDanmakuPreference, renderToggleLabel, storeDanmakuPreference } from "./danmaku.js";
import { GiftSpeaker } from "./speech.js";
import {
  FILTERS, ORIGINAL_FILTER, findFilter, FilterPipeline, AudioMixer, audioMixingSupported,
  DEFAULT_MIC_VOLUME, DEFAULT_MUSIC_VOLUME,
  CAMERA_CONTENT_HINT, SCREEN_CONTENT_HINT, setContentHint,
  SCREEN_UNSUPPORTED_MESSAGE, screenShareSupported, captureScreen, screenShareErrorMessage,
} from "./studio-effects.js";
import { LatencySchedule, drawMarker, syncClock } from "./latency-test.js";
import { AUTO_QUALITY, isQuality, normalizeQuality, qualityLimits } from "./viewer-quality.js";
import { UptimeClock, elapsedSince } from "./live-info.js";
import {
  AUTO_MODE, FIXED_MODE, UPLOAD_MODE, ThumbnailController, encodeImageFile, encodeThumbnail,
} from "./thumbnail.js";

const video = document.getElementById("local-video");
const quality = document.getElementById("broadcast-quality");
const start = document.getElementById("start-broadcast");
const stop = document.getElementById("stop-broadcast");
const camera = document.getElementById("toggle-camera");
const mic = document.getElementById("toggle-mic");
const status = document.getElementById("broadcast-status");
const studioUptime = new UptimeClock(document.getElementById("studio-uptime"));
const error = document.getElementById("broadcast-error");
const viewerCount = document.getElementById("broadcast-viewers");
// 伺服器推送的觀看人數（含等待開播的觀眾），與本頁的影音連線數分開顯示。
const audienceCount = document.getElementById("broadcast-audience");
// 直播標題：與伺服器 webrtc.MAX_TITLE_LENGTH 一致，以 Unicode code point 計數。
const titleInput = document.getElementById("stream-title");
const titleCount = document.getElementById("stream-title-count");
const MAX_TITLE_LENGTH = 40;
// 直播中改標題：伺服器只接受目前開播的主播，並限流（每次登入 30 秒最多 5 次）；結果顯示在輸入框下方。
const updateTitleButton = document.getElementById("update-title");
const titleStatus = document.getElementById("stream-title-status");
let titlePending = false;
// 聊天訊息飄過本機預覽；只在自己直播中且主播開啟彈幕時顯示。偏好與觀眾頁分開記住，
// 主播在同一個瀏覽器另開觀眾頁確認時不會互相影響。
const danmaku = new DanmakuLayer(document.getElementById("danmaku-layer"));
const danmakuToggle = document.getElementById("danmaku-toggle");
const DANMAKU_PREFERENCE_KEY = "streamtogether.danmaku.studio";
// 觀眾送出的表情疊在本機預覽上；數量上限與移除由 ReactionLayer 控制。
const reactions = new ReactionLayer(document.getElementById("reaction-layer"));
// 觀眾送的禮物以特效疊在預覽上（DOM 圖層，不畫進送給觀眾的 canvas），並顯示本場排行榜；主播頁不能送禮。
// 特效可關閉，偏好與觀眾頁分開記住；關閉後右側大卡片、語音與排行榜照常。
const giftFxToggle = document.getElementById("gift-fx-toggle");
const GIFT_FX_PREFERENCE_KEY = "streamtogether.giftfx.studio";
let giftFxEnabled = loadDanmakuPreference(GIFT_FX_PREFERENCE_KEY);
const flatGifts = new GiftAlerts(document.getElementById("gift-layer"), { enabled: giftFxEnabled });
// 3D 禮物特效（gift-fx.js，由 broadcast.html 在這個檔案之前載入）：有載入時由它接手預覽上的特效、「禮物特效」按鈕
// （3D／簡易／關，主播頁也預設 3D）與「預覽特效」選單；動畫只疊在預覽上，不畫進送出的 canvas。沒載入時照舊。
// sessions：播 3D 時 gift-fx.js 每秒看一次送給觀眾的影像，明顯變慢或受 CPU 限制就改用平面（只讀 getStats）。
const giftFx = globalThis.StreamTogetherGiftFx?.attach({ page: "studio", alerts: flatGifts, toggle: giftFxToggle,
  sessions: () => [...peers.values()].map((peer) => peer.session) }) ?? null;
const gifts = giftFx ?? flatGifts;
const leaderboard = new Leaderboard(
  document.getElementById("gift-leaderboard"), document.getElementById("gift-leaderboard-empty"),
);
// 斗內大卡片：一次一張、禮物越貴停留越久，其餘排隊。
const superchats = new SuperchatQueue({
  stage: document.getElementById("superchat-stage"),
  empty: document.getElementById("superchat-empty"),
  queueNote: document.getElementById("superchat-queue"),
});
// 斗內語音：只在這台電腦播放；偏好與觀眾頁分開記住（同一瀏覽器另開觀眾頁不互相影響）。
const ttsToggle = document.getElementById("tts-toggle");
const ttsUnlock = document.getElementById("tts-unlock");
const TTS_PREFERENCE_KEY = "streamtogether.tts.studio";
let ttsEnabled = loadDanmakuPreference(TTS_PREFERENCE_KEY);
const speaker = new GiftSpeaker({ enabled: ttsEnabled, onBlockedChange: () => renderTtsToggle() });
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
const filterNote = document.getElementById("filter-note");
// 螢幕分享：螢幕畫面在 screenVideo 預覽；開鏡頭小視窗時改由 filterCanvas 合成後送出並當作預覽。
const screenVideo = document.getElementById("screen-video");
const screenToggle = document.getElementById("toggle-screen");
const screenPip = document.getElementById("screen-pip");
const screenAudio = document.getElementById("screen-audio");
const screenNote = document.getElementById("screen-note");
const socket = io("/webrtc", { autoConnect: false,
  ...(document.body?.dataset?.channel ? { auth: { channel: document.body.dataset.channel } } : {}),
});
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
// 觀眾自選畫質：上一次計算縮小倍率時，送出影像的短邊（像素）；改變時重算自選中／低畫質的觀眾。
let qualityEdge = null;
let danmakuEnabled = loadDanmakuPreference(DANMAKU_PREFERENCE_KEY);
// 目前送給觀眾的影像與聲音軌：沒用效果時就是原始鏡頭與麥克風，新觀眾加入時也送這兩條。
let outgoingVideo = null;
let outgoingAudio = null;
// 主播選的濾鏡；分享螢幕時暫停但保留，切回鏡頭後恢復。
let filterCode = ORIGINAL_FILTER;
// 只有需要 canvas（濾鏡或鏡頭小視窗）時才建立；pipelineReady 是第一格畫好時 resolve 的 promise。
let pipeline = null;
let pipelineReady = null;
// 每次重新決定送出影像就加一；較舊的非同步結果一律丟棄。
let videoRequest = 0;
// 分享中的螢幕：{ stream, track, audio, released }；null 代表送鏡頭。
let screen = null;
let screenPending = false;
// 螢幕分享區的提示（取消、沒有聲音、瀏覽器停止共用等）；空字串時顯示預設說明。
let screenInfo = "";
// 每個影像 sender 的 degradationPreference：鏡頭保持影格率（低延遲），螢幕保持解析度（清晰）。
let videoPreference = DEGRADATION_PREFERENCE;
// 混音器在直播中第一次按播放或調整麥克風音量時才建立，沒用到時直接送原始麥克風軌。
const mixingSupported = audioMixingSupported();
let mixer = null;
let musicUrl = null;
let musicBusy = false;
// 延遲測試：按鈕在預覽下方（手機不用捲動、測試期間預覽仍在畫面內），結果由各觀眾頁計算，這裡只顯示進度。
const latencyButton = document.getElementById("latency-test");
const latencyStatus = document.getElementById("latency-test-status");
// 進行中的測試：{ phase: "syncing" | "starting" | "running", token, streamId, testId, clock, schedule, sent, timer, finishing }
let latency = null;
// 上一次測試的結果說明；空字串時顯示預設說明。
let latencyInfo = "";
// 畫面沒有持續更新時的保險：預定長度再加 5 秒仍未結束就停止測試。
const LATENCY_SAFETY_MS = 5000;
// 首頁縮圖（thumbnail.js）：自動、固定畫面、上傳圖片；預覽顯示伺服器最近一次接受的縮圖。
const thumbnailAuto = document.getElementById("thumbnail-auto");
const thumbnailFix = document.getElementById("thumbnail-fix");
const thumbnailUpload = document.getElementById("thumbnail-upload");
const thumbnailFile = document.getElementById("thumbnail-file");
const thumbnailNote = document.getElementById("thumbnail-note");
const thumbnailStatus = document.getElementById("thumbnail-status");
const thumbnailPreview = document.getElementById("thumbnail-preview");
const thumbnailEmpty = document.getElementById("thumbnail-empty");
// 預覽目前顯示的縮圖與它的 object URL；換圖或停播時釋放。
let thumbnailShown = null;
let thumbnailUrl = null;

// 濾鏡按鈕依 FILTERS 產生；文字以 textContent 設定。進階濾鏡的按鈕由 filters-plus.js 產生（掛勾見 selectFilter 下方）。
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

// 每次更新畫面時重新判斷，手機瀏覽器或非安全來源沒有 getDisplayMedia。
function screenSupported() {
  return screenShareSupported(navigator.mediaDevices, window.isSecureContext);
}

// 與伺服器相同：連續空白壓成一個再計數。
function normalizedTitle() {
  return String(titleInput.value ?? "").split(/\s+/).filter(Boolean).join(" ");
}

function titleTooLong() {
  return Array.from(normalizedTitle()).length > MAX_TITLE_LENGTH;
}

// 自己正在直播（已取得開播確認）時，伺服器目前的標題；其餘情況為 null。
function liveTitle() {
  if (!streamId || !localStream || starting || stopping) return null;
  if (!roomState.live || roomState.broadcaster_id !== socket.id || roomState.stream_id !== streamId) return null;
  return typeof roomState.title === "string" ? roomState.title : "";
}

function canUpdateTitle() {
  const current = liveTitle();
  return current !== null && socket.connected && !titlePending && !titleTooLong() && normalizedTitle() !== current;
}

// 直播中（已取得開播確認）才能使用濾鏡與音樂；與攝影機／麥克風按鈕的條件相同。
function canUseEffects() {
  return !!streamId && !!localStream && !starting && !stopping;
}

function cameraEnabled() {
  return localStream?.getVideoTracks().some((track) => track.enabled) ?? true;
}

// 目前送給觀眾的是 canvas 輸出（濾鏡或鏡頭小視窗）。
function canvasActive() {
  return !!pipeline?.track && outgoingVideo === pipeline.track;
}

function screenNoteText(supported) {
  if (!supported) return SCREEN_UNSUPPORTED_MESSAGE;
  // 畫面來源（stream-source.js，#84）：只分享螢幕時的說明；沒載入或用鏡頭時為 null，照原本。
  const custom = globalThis.StreamTogetherSource?.screenNote?.({ sharing: !!screen, supported });
  if (custom) return custom;
  if (screenInfo) return screenInfo;
  if (screen) return "分享中：預覽就是觀眾看到的畫面；按瀏覽器的「停止共用」也會自動切回鏡頭。";
  if (!mixingSupported) return "直播中可隨時分享螢幕或切回鏡頭；這個瀏覽器不支援混音，無法一併分享分頁聲音。";
  return "直播中可隨時分享螢幕或切回鏡頭，觀眾不會斷線。分頁聲音只在 Chrome／Edge 分享分頁時可用。";
}

// range 的值為 0～100；空值或格式不符時使用預設值。
function sliderValue(input, fallback) {
  const number = Number.parseFloat(input.value);
  return Number.isFinite(number) ? Math.min(100, Math.max(0, number)) / 100 : fallback;
}

function renderEffects() {
  const usable = canUseEffects();
  const sharing = !!screen;
  // 只分享螢幕（stream-source.js，#84）時沒有鏡頭，濾鏡也暫停；沒載入時為 false。
  const cameraless = !!globalThis.StreamTogetherSource?.cameraless?.();
  // 分享螢幕（含選擇畫面中）時濾鏡暫停；按鈕保留原本的選取，切回鏡頭後恢復。
  for (const button of filterButtons) {
    button.disabled = !usable || sharing || screenPending || cameraless;
    button.setAttribute("aria-pressed", String(button.dataset.filter === filterCode));
  }
  const restoring = findFilter(filterCode);
  filterNote.textContent = cameraless && !sharing
    ? "只分享螢幕（沒有鏡頭）時濾鏡暫停；畫面來源切回鏡頭後可再選擇。"
    : filterCode === ORIGINAL_FILTER
      ? "分享螢幕時濾鏡暫停；切回鏡頭後可再選擇。"
      : `分享螢幕時濾鏡暫停；切回鏡頭後恢復「${restoring?.label}」。`;
  filterNote.hidden = !sharing && !cameraless;
  // 進階濾鏡（filters-plus.js）：啟用條件與選取狀態和上面的按鈕相同；沒載入時不動作。
  globalThis.StreamTogetherFilters?.sync();
  // AR 禮物（ar-studio.js）：畫面來源或直播狀態改變時重新判斷要不要畫進送出的畫面；沒載入時不動作。
  globalThis.StreamTogetherArGifts?.sync?.();
  filterCanvas.hidden = !canvasActive();
  screenVideo.hidden = !sharing;
  const supported = screenSupported();
  screenToggle.disabled = !supported || !usable || screenPending;
  screenToggle.textContent = globalThis.StreamTogetherSource?.screenLabel?.({ sharing, pending: screenPending })
    ?? (sharing ? "切回鏡頭" : (screenPending ? "選擇分享畫面中…" : "分享螢幕"));
  screenToggle.setAttribute("aria-pressed", String(sharing));
  screenToggle.setAttribute("aria-label", sharing
    ? (cameraless ? "停止分享螢幕，改送畫面暫停中的等待畫面" : "停止分享螢幕並切回鏡頭") : "分享螢幕");
  // 小視窗在分享中也能即時開關；分頁聲音在開始分享時決定，分享中鎖定。
  screenPip.disabled = !supported;
  // 小視窗的拖曳把手跟著目前的畫面（pip.js，由 broadcast.html 載入）；沒載入時不動作。
  globalThis.StreamTogetherPip?.sync();
  // 連麥（cohost-host.js，由 broadcast.html 在這個檔案之前載入）；沒載入時不動作。
  globalThis.StreamTogetherCohost?.sync();
  screenAudio.disabled = !supported || !mixingSupported || sharing || screenPending;
  // screen-note 是 aria-live 區域：內容有變才寫入，避免每次更新畫面都重複朗讀。
  const note = screenNoteText(supported);
  if (screenNote.textContent !== note) screenNote.textContent = note;
  musicFile.disabled = !mixingSupported;
  musicToggle.disabled = !mixingSupported || !usable || !musicUrl || musicBusy;
  musicToggle.textContent = mixer?.playing ? "暫停音樂" : "播放音樂";
  musicToggle.setAttribute("aria-label", mixer?.playing ? "暫停背景音樂" : "播放背景音樂");
  musicVolume.disabled = micVolume.disabled = musicMonitor.disabled = !mixingSupported || !usable;
  musicVolumeValue.textContent = `${Math.round(sliderValue(musicVolume, DEFAULT_MUSIC_VOLUME) * 100)}%`;
  micVolumeValue.textContent = `${Math.round(sliderValue(micVolume, DEFAULT_MIC_VOLUME) * 100)}%`;
  // 演出模式（performance.js，由 broadcast.html 在這個檔案之前載入）；沒載入時不動作。
  globalThis.StreamTogetherPerformance?.sync();
  // 延遲量測模式（measure-mode.js）：停播後還原效果、更新按鈕；沒載入時不動作。
  globalThis.StreamTogetherMeasure?.sync?.();
  // 畫面來源（stream-source.js，#84）：選項、鏡頭相關設定的顯示與縮圖說明；沒載入時不動作。
  globalThis.StreamTogetherSource?.sync?.();
}

function updateControls() {
  const otherHost = roomState.live && roomState.broadcaster_id !== socket.id;
  const length = Array.from(normalizedTitle()).length;
  titleCount.textContent = `${length} / ${MAX_TITLE_LENGTH} 字`;
  titleCount.classList.toggle("over-limit", length > MAX_TITLE_LENGTH);
  // 開播流程中（等待裝置與開播確認）與停播中鎖定；直播中可以修改，按「更新標題」才送出。
  titleInput.disabled = starting || stopping || titlePending;
  updateTitleButton.disabled = !canUpdateTitle();
  updateTitleButton.textContent = titlePending ? "更新中…" : "更新標題";
  start.disabled = !configuration || !socket.connected || starting || stopping || !!localStream || otherHost
    || titleTooLong();
  stop.disabled = !starting && !localStream;
  camera.disabled = mic.disabled = !streamId || !localStream || starting || stopping;
  const micEnabled = localStream?.getAudioTracks().some((track) => track.enabled) ?? true;
  camera.textContent = cameraEnabled() ? "關閉攝影機" : "開啟攝影機";
  mic.textContent = micEnabled ? "麥克風靜音" : "取消靜音";
  camera.setAttribute("aria-pressed", String(!cameraEnabled()));
  mic.setAttribute("aria-pressed", String(!micEnabled));
  // 即時字幕（captions.js，由 broadcast.html 在這個檔案之前載入）：直播狀態與麥克風靜音交給字幕模組；沒載入時不動作。
  globalThis.StreamTogetherCaptions?.sync({ socket, streamId: canUseEffects() ? streamId : null, micEnabled });
  viewerCount.textContent = String(peers.size);
  // 點歌清單（songs.js，#57）跟著開播、停播讀取或清空；沒載入時不動作。
  globalThis.StreamTogetherSongs?.sync?.();
  globalThis.StreamTogetherHype?.check?.();
  // 音樂頻譜與自動避讓（music-extras.js，#63）跟著開播、停播與演出模式更新；沒載入時不動作。
  globalThis.StreamTogetherMusic?.sync?.();
  // 前後鏡頭切換（camera-switch.js，#65）：直播中且有兩個以上鏡頭時才顯示按鈕；沒載入時不動作。
  globalThis.StreamTogetherCameraSwitch?.sync?.();
  // 直播分類（stream-category.js，#72）：直播中以伺服器的分類為準，開播或停播中鎖定；沒載入時不動作。
  globalThis.StreamTogetherCategory?.sync?.();
  globalThis.StreamTogetherLatencyMode?.sync?.();
  // 鏡頭調整（camera-adjust.js，#86 的 B2）：開播或換鏡頭時重新讀鏡頭支援的設定；沒載入時不動作。
  globalThis.StreamTogetherCameraAdjust?.sync?.();
  // 有混音器時檢查聲音路徑（不需要混音就改送麥克風原始軌道）；沒有混音器時不動。
  if (mixer && canUseEffects()) scheduleAudioRoute();
  renderEffects();
  renderLatency();
  renderThumbnail();
}

// 預覽下方的「彈幕」「語音」是圖示開關（PREMIUM-PLAYER.md）：文字、名稱與滑鼠提示由 danmaku.js 的 renderToggleLabel 寫入。
function renderDanmakuToggle() {
  renderToggleLabel(danmakuToggle, danmakuEnabled ? "彈幕：開" : "彈幕：關");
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

function renderGiftFxToggle() {
  if (giftFx) return; // gift-fx.js 自己顯示三段文字
  giftFxToggle.textContent = giftFxEnabled ? "禮物特效：開" : "禮物特效：關";
  giftFxToggle.setAttribute("aria-pressed", String(giftFxEnabled));
}

giftFxToggle.addEventListener("click", () => {
  if (giftFx) return; // gift-fx.js 已處理三段切換
  giftFxEnabled = !giftFxEnabled;
  // 關閉時立即清掉預覽上正在播與排隊的特效。
  gifts.setEnabled(giftFxEnabled);
  storeDanmakuPreference(GIFT_FX_PREFERENCE_KEY, giftFxEnabled);
  renderGiftFxToggle();
});
renderGiftFxToggle();

function renderTtsToggle() {
  // 不支援語音的瀏覽器停用開關並說明，避免以為開了卻沒聲音。
  ttsToggle.disabled = !speaker.supported;
  renderToggleLabel(ttsToggle, !speaker.supported ? "語音：不支援" : ttsEnabled ? "語音：開" : "語音：關");
  ttsToggle.setAttribute("aria-pressed", String(ttsEnabled && speaker.supported));
  ttsUnlock.hidden = !(ttsEnabled && speaker.blocked);
}

ttsToggle.addEventListener("click", () => {
  ttsEnabled = !ttsEnabled;
  speaker.setEnabled(ttsEnabled);
  storeDanmakuPreference(TTS_PREFERENCE_KEY, ttsEnabled);
  renderTtsToggle();
});
// 瀏覽器要求頁面先被點過才能發聲：點提示或頁面任何地方（含按鍵）就在這次操作內開始念。
ttsUnlock.addEventListener("click", () => speaker.unlock());
window.addEventListener("click", () => speaker.unlock());
window.addEventListener("keydown", () => speaker.unlock());
renderTtsToggle();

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
    : `每位觀眾影像上限 ${formatBitrate(autoBitrate())}`;
  // 自選較低畫質的觀眾另外計算，上傳只會比上面的上限更少。
  const reduced = [...peers.values()].filter((peer) => peer.quality !== AUTO_QUALITY).length;
  const choice = reduced ? `（其中 ${reduced} 位觀眾自選較低畫質）` : "";
  quality.textContent = `${captureSummary}${videoSummary()}；${limit}${choice}`;
}

// 開濾鏡或分享螢幕時另外列出實際送出的畫面；canvas 尺寸跟著來源，鏡頭濾鏡的解析度不變。
function videoSummary() {
  if (screen) {
    const size = canvasActive()
      ? { width: pipeline.width, height: pipeline.height }
      : (screen.track.getSettings?.() || {});
    const parts = [];
    if (size.width && size.height) parts.push(`輸出 ${size.width}×${size.height}`);
    parts.push("優先清晰度");
    if (canvasActive()) parts.push("含鏡頭小視窗");
    return `；螢幕分享（${parts.join("，")}）`;
  }
  if (canvasActive()) {
    // 相容模式：瀏覽器沒有 canvas 濾鏡（例如 iPhone），以混合模式近似，色調與電腦版略有不同。
    const compat = pipeline.compatibilityMode ? "，相容模式" : "";
    return `；濾鏡 ${findFilter(filterCode)?.label}（輸出 ${pipeline.width}×${pipeline.height}${compat}）`;
  }
  return "";
}

// ===== 每位觀眾的影像 sender 參數 =====
// 目前送出影像的尺寸：經 canvas（濾鏡、小視窗、延遲測試）時以 canvas 為準，其餘讀軌道設定；
// 讀不到時 viewer-quality.js 以開播要求的 720p 估算。
function videoSourceSize() {
  if (canvasActive()) return { width: pipeline.width, height: pipeline.height };
  const settings = outgoingVideo?.getSettings?.() || {};
  return { width: settings.width, height: settings.height };
}

function sourceShortEdge() {
  const { width, height } = videoSourceSize();
  return width > 0 && height > 0 ? Math.min(width, height) : null;
}

// 「自動」的每位觀眾上限：觀眾數平分預算；直播延遲模式（latency-mode.js，#80）依模式與編碼器調整，沒載入時與原本相同。
function autoBitrate() {
  return globalThis.StreamTogetherLatencyMode?.bitrate?.(peers.size) ?? videoBitrateForViewers(peers.size);
}

// 「自動」與原本相同（觀眾數平分預算）；觀眾自選較低畫質時取較小的位元率並縮小解析度，只會更省。
// 直播延遲模式（#80）：觀眾 3 位以上時依每位分到的位元率縮小解析度；觀眾自己選了更小的畫質時以觀眾的為準。
function peerLimits(peer) {
  const limits = qualityLimits(peer.quality, { autoBitrate: autoBitrate(), size: videoSourceSize() });
  const shared = globalThis.StreamTogetherLatencyMode?.scale?.(peers.size, videoSourceSize()) ?? null;
  if (shared > 1 && !(limits.scaleResolutionDownBy >= shared)) limits.scaleResolutionDownBy = shared;
  // 延遲量測模式開著時，鏡頭改成保持解析度（latency-mode.js）；沒載入時與原本相同。
  const degradationPreference = globalThis.StreamTogetherLatencyMode?.degradation?.(videoPreference) ?? videoPreference;
  return { ...limits, degradationPreference };
}

// 告訴那位觀眾是否已套用；伺服器只轉給該觀眾。失敗（例如斷線）時不重送，觀眾頁維持「等待套用」。
function reportQuality(peer, quality, applied) {
  peer.reported = applied ? quality : AUTO_QUALITY;
  if (!currentPeer(peer) || !socket.connected) return;
  void request(socket, "quality:report", {
    target_id: peer.viewerId, stream_id: peer.streamId, connection_id: peer.connectionId, quality, applied,
  }).catch(() => {});
}

// 套用一位觀眾的 sender 參數：回傳是否成功；被同一位觀眾較新的設定取代、或連線已關閉時回傳 null。
// 自選畫質套不上（瀏覽器不支援縮小解析度或拒絕設定）時，這位觀眾改回「自動」並通知他。
async function applyPeerLimits(peer) {
  const version = ++peer.limitVersion;
  const requested = peer.quality;
  const applied = await peer.session.limitSenders(peerLimits(peer));
  if (version !== peer.limitVersion || !currentPeer(peer)) return null;
  if (requested === AUTO_QUALITY) {
    peer.reported = AUTO_QUALITY;
    return applied;
  }
  if (!applied) {
    peer.quality = AUTO_QUALITY;
    reportQuality(peer, requested, false);
    renderQuality();
    return applyPeerLimits(peer);
  }
  // 位元率因觀眾數重新分配時不重複回報，只有改選或重新配對後第一次套用才通知。
  if (peer.reported !== requested) reportQuality(peer, requested, true);
  return true;
}

// 只重新套用這一位觀眾；其他觀眾的 sender 完全不動。
function applyQuality(peer) {
  return applyPeerLimits(peer).then((applied) => {
    if (applied === false && currentPeer(peer) && localStream) {
      bitrateRejected = true;
      renderQuality();
    }
  });
}

// 觀眾數變動時重新平分上傳預算；每個 session 的設定排在自己的 SDP 佇列之後。
function rebalanceBitrates() {
  const round = ++bitrateRound;
  qualityEdge = sourceShortEdge();
  const targets = [...peers.values()];
  renderQuality();
  return Promise.all(targets.map((peer) => applyPeerLimits(peer))).then((results) => {
    if (round !== bitrateRound || !localStream) return;
    // 套用途中已關閉、或被較新設定取代的連線不算瀏覽器拒絕。
    bitrateRejected = results.some((applied, index) => applied === false && currentPeer(targets[index]));
    renderQuality();
    // 直播延遲模式（#80）：觀眾數改變時換成應該用的編碼器（H.264／VP8），不重新協商。
    return globalThis.StreamTogetherLatencyMode?.rebalance?.();
  });
}

// 送出影像的尺寸改變（分享螢幕、切回鏡頭、螢幕視窗縮放）時，自選中／低畫質的觀眾重算縮小倍率；
// 全部觀眾都是「自動」時不做任何事，與原本的行為相同。
function refreshQualityScale() {
  const edge = sourceShortEdge();
  if (!localStream || edge === qualityEdge) return;
  qualityEdge = edge;
  for (const peer of peers.values()) {
    if (peer.quality !== AUTO_QUALITY) void applyQuality(peer);
  }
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

function filterFailureMessage(failure) {
  if (failure?.code === "UNSUPPORTED") return "這個瀏覽器不支援濾鏡，已改用原始畫面。";
  if (failure?.code === "NO_FRAME") return "鏡頭沒有提供畫面，濾鏡無法套用，已改用原始畫面。";
  return "濾鏡切換失敗，已改回原始畫面。";
}

function pipFailureMessage(failure) {
  if (failure?.code === "UNSUPPORTED") return "這個瀏覽器無法合成鏡頭小視窗，已改成只分享螢幕。";
  if (failure?.code === "NO_FRAME") return "螢幕畫面尚未就緒，無法合成鏡頭小視窗，已改成只分享螢幕。";
  return "鏡頭小視窗合成失敗，已改成只分享螢幕。";
}

// sender 沒有 replaceTrack 視為瀏覽器不支援；其餘是替換被拒絕。
function replaceFailure(failed) {
  const unsupported = failed.some((peer) => typeof peer.session.senders.get("video")?.replaceTrack !== "function");
  return Object.assign(new Error("replaceTrack failed"), { code: unsupported ? "UNSUPPORTED" : "REPLACE_FAILED" });
}

// 清晰度偏好改變時才重新套用 sender 參數；新觀眾加入時由 rebalanceBitrates 套用目前的偏好。
function setVideoPreference(next) {
  if (videoPreference === next) return;
  videoPreference = next;
  if (localStream && peers.size) void rebalanceBitrates();
}

// ===== 送出的影像 =====
// 依目前狀態決定送給觀眾的影像：
//   鏡頭・原始 → 鏡頭軌；鏡頭・濾鏡 → canvas（鏡頭＋濾鏡）；
//   螢幕・小視窗開 → canvas（螢幕＋鏡頭小視窗）；螢幕・小視窗關 → 螢幕軌。
// 已在送 canvas 軌時只改繪製參數，同一條軌道繼續送；需要換軌道時先換上新的再停止舊的，
// 觀眾不會收到已停止的軌道。全部以 replaceTrack 完成，不重新協商、觀眾不會斷線。
async function syncVideo() {
  if (!localStream) return;
  const requestId = ++videoRequest;
  const token = generation;
  // 連續快速操作時只有最後一次生效；停播或重新開播後，舊的非同步結果一律丟棄。
  const stale = () => requestId !== videoRequest || generation !== token || !localStream;
  const sharing = screen;
  const cameraTrack = localStream.getVideoTracks()[0] || null;
  // 畫面來源（stream-source.js，#84）：「螢幕＋我的鏡頭」開播後還沒選好螢幕時先送等待畫面；
  // 只分享螢幕時鏡頭軌就是等待畫面，不套濾鏡。沒載入時分別是 null 與 false。
  const waiting = sharing ? null : (globalThis.StreamTogetherSource?.placeholder?.() ?? null);
  const cameraless = !!globalThis.StreamTogetherSource?.cameraless?.();
  setVideoPreference(sharing ? SCREEN_DEGRADATION_PREFERENCE : DEGRADATION_PREFERENCE);
  // 連麥中（#24）的來賓畫面：{ element, pip }；沒有連麥時為 null。
  const guest = globalThis.StreamTogetherCohost?.layer() ?? null;
  const guestLayout = { split: !!guest && !sharing };
  // 音樂頻譜（music-extras.js，#63）：開著時畫進送出畫面的底部，所以也要經 canvas。
  const visualizer = globalThis.StreamTogetherMusic?.visualizer() ?? null;
  // AR 禮物特效（ar-studio.js，AR-GIFTS.md）：開著時禮物畫進送出的畫面，所以也要經 canvas；只在畫面來源是鏡頭時。
  const ar = sharing || cameraless ? null : (globalThis.StreamTogetherArGifts?.layer?.() ?? null);
  // 延遲測試與連麥期間一律經 canvas，才能把標記或來賓畫進送出的畫面；結束後換回原本的軌道。
  const useCanvas = !waiting && ((sharing ? !!screenPip.checked : (filterCode !== ORIGINAL_FILTER && !cameraless))
    || latencyMarking() || !!guest || !!visualizer || !!ar);

  if (!useCanvas) {
    const target = sharing ? sharing.track : (waiting || cameraTrack);
    const old = disposePipeline();
    outgoingVideo = target;
    renderQuality();
    updateControls();
    refreshQualityScale();
    let failed = [];
    try {
      if (target) failed = await sendTrack("video", target);
    } finally {
      old?.stop();
    }
    if (!sharing) {
      dropPeers(failed);
    } else if (failed.length && !stale() && screen === sharing) {
      effectsError.textContent = "部分觀眾無法切換到螢幕畫面，已切回鏡頭。";
      await endScreenShare();
    }
    return;
  }

  const source = sharing ? screenVideo : video;
  const filter = sharing || cameraless ? ORIGINAL_FILTER : filterCode;
  // 分享螢幕時關閉攝影機只隱藏小視窗，螢幕照常送出；沒勾小視窗（只因延遲測試經 canvas）時不畫。
  const overlay = sharing && screenPip.checked && cameraEnabled() ? video : null;
  try {
    if (!pipeline) {
      pipeline = new FilterPipeline(source, filterCanvas, {
        frameRate: (sharing ? sharing.track : cameraTrack)?.getSettings?.().frameRate,
        // 直接讀這條軌道的影格（瀏覽器支援時，#80），不必等 <video> 顯示。
        sourceTrack: sharing ? sharing.track : cameraTrack,
        overlay,
        pip: globalThis.StreamTogetherPip?.options() ?? null,
        onResize: () => {
          renderQuality();
          refreshQualityScale();
          globalThis.StreamTogetherPip?.sync();
          globalThis.StreamTogetherCohost?.sync();
        },
      });
      // 第一格就帶標記：排程從第一次畫上標記起算。
      pipeline.setMarker(latencyMarker());
      if (guest) pipeline.setGuest(guest.element, guest.pip, guestLayout);
      if (visualizer) pipeline.setVisualizer(visualizer);
      if (ar) pipeline.setAugment(ar);
      pipelineReady = pipeline.start(filter);
    } else {
      // 已在送出 canvas 軌：只改繪製參數，同一條軌道繼續送，不再 replaceTrack。
      pipeline.setSource(source, sharing ? sharing.track : cameraTrack);
      pipeline.setFilter(filter);
      pipeline.setOverlay(overlay);
      pipeline.setMarker(latencyMarker());
      pipeline.setGuest(guest?.element ?? null, guest?.pip, guestLayout);
      if (visualizer || pipeline.visualizer) pipeline.setVisualizer(visualizer);
      if (ar || pipeline.augment) pipeline.setAugment(ar);
    }
    const current = pipeline;
    const track = await pipelineReady;
    if (stale() || pipeline !== current) return;
    setContentHint(track, sharing ? SCREEN_CONTENT_HINT : CAMERA_CONTENT_HINT);
    // 濾鏡輸出跟著攝影機開關，觀眾看到的黑畫面與沒開濾鏡時相同；螢幕畫面不受攝影機開關影響。
    // 連麥中主播關鏡頭時主畫面是黑的，來賓仍可上鏡，所以輸出軌保持啟用。
    track.enabled = sharing || guest ? true : cameraEnabled();
    if (outgoingVideo !== track) {
      outgoingVideo = track;
      updateControls();
      renderQuality();
      refreshQualityScale();
      const failed = await sendTrack("video", track);
      if (stale() || pipeline !== current) return;
      if (failed.length) throw replaceFailure(failed);
    }
    renderQuality();
    updateControls();
  } catch (failure) {
    if (stale()) return;
    // 延遲測試需要 canvas：畫不出來時先結束測試，再依原本的規則退回，不會一直重試 canvas。
    if (latency) endLatency(latency, latencyFailureMessage(failure), "cancelled");
    // 連麥同樣需要 canvas：結束連麥（同步移除來賓圖層）後再退回，不會反覆重試。
    if (guest) globalThis.StreamTogetherCohost?.canvasFailed(failure);
    // AR 禮物也需要 canvas：自動關閉並顯示原因，不會反覆重試。
    if (ar) globalThis.StreamTogetherArGifts?.canvasFailed?.(failure);
    if (sharing) {
      // 小視窗合成不了就只送螢幕；仍不行時由上面的螢幕軌流程切回鏡頭。
      if (screenPip.checked) {
        screenPip.checked = false;
        effectsError.textContent = pipFailureMessage(failure);
      }
    } else if (filterCode !== ORIGINAL_FILTER) {
      filterCode = ORIGINAL_FILTER;
      effectsError.textContent = filterFailureMessage(failure);
    }
    await syncVideo();
  }
}

async function selectFilter(code) {
  const chosen = findFilter(code);
  if (!chosen || !canUseEffects() || screen || screenPending || code === filterCode
    || globalThis.StreamTogetherSource?.cameraless?.()) return;
  filterCode = code;
  effectsError.textContent = "";
  updateControls();
  await syncVideo();
}

// 進階濾鏡（filters-plus.js，柔焦、暗角、像素化、漫畫）：與基本濾鏡共用同一條 canvas 與切換流程。
globalThis.StreamTogetherFilters?.attach({
  select: (code) => { void selectFilter(code); },
  current: () => filterCode,
  usable: () => canUseEffects() && !screen && !screenPending && !globalThis.StreamTogetherSource?.cameraless?.(),
});

// ===== 延遲測試 =====
// 校正時鐘 → latency:start → 送出的畫面改經 canvas，左上角畫編號標記（latency-test.js）→
// 每個編號第一次畫上時送 latency:mark（換算成伺服器時間的送出時間）→ 約 12 秒後自動移除標記、
// 換回原本的軌道並送 latency:stop。全程只用 replaceTrack，觀眾不會斷線；濾鏡與螢幕分享照常。
function latencyNow() {
  return globalThis.performance.now();
}

// 標記畫在送出的畫面上：關閉攝影機（又沒在分享螢幕）時觀眾只看到黑畫面，無法測試。
function latencyCameraReady() {
  return !!screen || cameraEnabled();
}

function canStartLatency() {
  return canUseEffects() && socket.connected && !latency && !screenPending && latencyCameraReady();
}

function latencyMarking() {
  return latency?.phase === "running";
}

function latencyStatusText() {
  if (latency?.phase === "syncing") return "延遲測試：正在與伺服器校正時鐘…";
  if (latency?.phase === "starting") return "延遲測試：正在通知觀眾…";
  if (latency) {
    return `延遲測試進行中：已送出 ${latency.sent}／${latency.schedule.samples} 個標記（畫面左上角的黑白方塊）。`;
  }
  if (latencyInfo) return latencyInfo;
  if (!canUseEffects()) return "開播後可測量「畫面送出到觀眾顯示」的實際延遲；約 13 秒，結果顯示在各觀眾頁。";
  if (!latencyCameraReady()) return "攝影機關閉時無法測試延遲，請先開啟攝影機。";
  return "按下後約 13 秒，畫面左上角會出現黑白方塊標記，結果顯示在各觀眾頁；濾鏡與直播照常。";
}

function renderLatency() {
  latencyButton.disabled = !canStartLatency();
  latencyButton.textContent = latency ? "延遲測試中…" : "延遲測試";
  latencyButton.setAttribute("aria-busy", String(!!latency));
  // aria-live 區域：內容有變才寫入，避免每次更新畫面都重複朗讀。
  const text = latencyStatusText();
  if (latencyStatus.textContent !== text) latencyStatus.textContent = text;
}

function latencyFailureMessage(failure) {
  if (failure?.code === "UNSUPPORTED") return "這個瀏覽器無法在畫面加入延遲測試標記（不支援 canvas 輸出），測試已取消。";
  if (failure?.code === "NO_FRAME") return "鏡頭沒有提供畫面，延遲測試已取消。";
  return "延遲測試無法切換畫面，已取消；觀眾的畫面維持原樣。";
}

function sendLatencyStop(run, reason) {
  // 停播或重新開播後伺服器已清除測試，不必再送。
  if (!run.testId || !socket.connected || generation !== run.token || streamId !== run.streamId) return;
  void request(socket, "latency:stop", { test_id: run.testId, reason }).catch(() => {});
}

// 同步結束測試：移除標記、記下說明並通知伺服器；不換軌道（呼叫端視需要再 syncVideo）。
function endLatency(run, message, reason) {
  if (!run || latency !== run) return false;
  latency = null;
  clearTimeout(run.timer);
  pipeline?.setMarker(null);
  // 測試音跟著停止（latency-audio.js）；之後依原本的規則決定要不要繼續經混音器。
  globalThis.StreamTogetherLatencyTone?.stop?.();
  latencyInfo = message;
  sendLatencyStop(run, reason);
  updateControls();
  return true;
}

// 結束測試並換回原本送出的影像：沒開濾鏡時回到鏡頭（或螢幕）軌，開著濾鏡或小視窗時照舊。
async function finishLatency(run, message, reason) {
  if (!endLatency(run, message, reason)) return;
  if (localStream && generation === run.token) await syncVideo();
}

function latencyDoneMessage(run) {
  const { samples } = run.schedule;
  return run.sent >= samples
    ? `延遲測試完成：已送出 ${samples} 個標記，結果顯示在各觀眾頁。`
    : `延遲測試結束：只送出 ${run.sent}／${samples} 個標記（畫面沒有持續更新），結果顯示在各觀眾頁。`;
}

// FilterPipeline 每畫一格呼叫：依排程畫編號，第一次畫上新編號時送出時間；時間到了排到這格畫完後結束。
function latencyMarker() {
  const run = latency;
  if (!latencyMarking()) return null;
  return (context, width, height) => {
    if (latency !== run) return;
    const step = run.schedule.frame(latencyNow());
    drawMarker(context, width, height, step.code);
    if (step.transition) {
      run.sent = step.code;
      const sentAt = latencyNow() + run.clock.offset;
      const send = (extra = {}) => {
        void request(socket, "latency:mark", { test_id: run.testId, seq: step.code, sent_at: sentAt, ...extra }).catch(() => {});
      };
      // 聲音延遲（latency-audio.js）：同時送出測試音，等它真的開始後把時間（伺服器時間）一起送出；沒載入時照原本。
      const tone = globalThis.StreamTogetherLatencyTone;
      if (tone?.active) {
        void tone.beep().then((at) => send(Number.isFinite(at) ? { audio_sent_at: at + run.clock.offset } : {}), () => send());
      } else send();
      renderLatency();
    }
    if (step.done && !run.finishing) {
      run.finishing = true;
      void Promise.resolve().then(() => finishLatency(run, latencyDoneMessage(run), "done"));
    }
  };
}

async function startLatencyTest() {
  if (!canStartLatency()) return;
  const run = {
    phase: "syncing", token: generation, streamId, testId: null, clock: null, schedule: null,
    sent: 0, timer: null, finishing: false,
  };
  latency = run;
  latencyInfo = "";
  updateControls();
  const active = () => latency === run && generation === run.token && streamId === run.streamId;
  try {
    run.clock = await syncClock(async () => (await request(socket, "latency:clock", {})).server_time);
    if (!active()) return;
    run.phase = "starting";
    updateControls();
    const result = await request(socket, "latency:start", {
      stream_id: run.streamId, clock_error_ms: Math.round(run.clock.errorMs * 10) / 10,
    });
    if (typeof result.test_id === "string") run.testId = result.test_id;
    if (!active()) {
      // 等待期間已取消（例如關閉攝影機）：請伺服器結束這次測試。
      sendLatencyStop(run, "cancelled");
      return;
    }
    if (!run.testId) throw new Error("伺服器沒有回傳測試編號。");
    run.schedule = new LatencySchedule(result);
    run.phase = "running";
    // 聲音延遲（latency-audio.js）：把測試音接進混音器；準備標記（約 1 秒）期間就會好。沒載入時不動作。
    void globalThis.StreamTogetherLatencyTone?.start?.();
    run.timer = setTimeout(() => {
      void finishLatency(run, latencyDoneMessage(run), "done");
    }, run.schedule.durationMs + LATENCY_SAFETY_MS);
    updateControls();
    await syncVideo();
    if (latency === run && !canvasActive()) await finishLatency(run, "無法在畫面加入標記，延遲測試已取消。", "cancelled");
  } catch (failure) {
    if (latency !== run) return;
    const message = failure?.code === "CLOCK_FAILED"
      ? "無法與伺服器校正時鐘，延遲測試未開始；請稍後再試。"
      : `延遲測試未開始：${mediaErrorMessage(failure)}`;
    // 還沒開始畫標記時不必換軌道。
    if (run.phase === "running") await finishLatency(run, message, "cancelled");
    else endLatency(run, message, "cancelled");
  }
}

latencyButton.addEventListener("click", () => {
  if (!latencyButton.disabled) void startLatencyTest();
});

// ===== 首頁縮圖 =====
// 抓「送給觀眾的畫面」：開濾鏡或鏡頭小視窗時是 canvas，分享螢幕時是螢幕畫面，其餘是鏡頭（關閉攝影機時和觀眾一樣是黑畫面）。
function thumbnailSource() {
  if (canvasActive()) return filterCanvas;
  return screen ? screenVideo : video;
}

function createThumbnailCanvas() {
  return document.createElement("canvas");
}

const thumbnails = new ThumbnailController({
  capture: async () => {
    // 延遲測試期間畫面左上角有黑白標記：這次先不抓，稍後再試。
    if (!canUseEffects() || latencyMarking()) return null;
    // 畫面來源（stream-source.js，#84）：分享螢幕時「自動」改用等待畫面，不把螢幕內容放上首頁；沒載入時照原本。
    const source = globalThis.StreamTogetherSource?.thumbnailSource?.({ sharing: !!screen, auto: thumbnails.mode === AUTO_MODE })
      ?? thumbnailSource();
    // 連麥並排：只取中間的兩格（上下是底色），首頁卡片再用卡片的深色補上下留白。
    const region = source === filterCanvas ? pipeline?.contentRegion?.() ?? null : null;
    return encodeThumbnail(source, { createCanvas: createThumbnailCanvas, region });
  },
  // 呼叫當下就送出；伺服器檢查是不是目前的主播、格式與大小，並只存在記憶體。
  upload: (image) => request(socket, "broadcast:thumbnail", { stream_id: streamId, image: image.bytes }),
  onChange: () => renderThumbnail(),
});

function showThumbnailPreview(image) {
  if (image === thumbnailShown) return;
  thumbnailShown = image;
  if (thumbnailUrl) URL.revokeObjectURL(thumbnailUrl);
  thumbnailUrl = null;
  if (image) {
    thumbnailUrl = URL.createObjectURL(new Blob([image.bytes], { type: "image/jpeg" }));
    thumbnailPreview.src = thumbnailUrl;
  } else {
    thumbnailPreview.removeAttribute?.("src");
  }
  thumbnailPreview.hidden = !image;
  thumbnailEmpty.hidden = !!image;
}

function renderThumbnail() {
  const usable = thumbnails.active && canUseEffects() && socket.connected;
  thumbnailAuto.disabled = thumbnailFix.disabled = !usable;
  thumbnailUpload.disabled = thumbnailFile.disabled = !usable || thumbnails.preparing;
  for (const [button, mode] of [[thumbnailAuto, AUTO_MODE], [thumbnailFix, FIXED_MODE], [thumbnailUpload, UPLOAD_MODE]]) {
    button.setAttribute("aria-pressed", String(thumbnails.active && thumbnails.mode === mode));
  }
  if (thumbnailNote.textContent !== thumbnails.note) thumbnailNote.textContent = thumbnails.note;
  // aria-live 區域：內容有變才寫入；自動模式每 30 秒成功一次時文字相同，不會一直朗讀。
  if (thumbnailStatus.textContent !== thumbnails.message) thumbnailStatus.textContent = thumbnails.message;
  showThumbnailPreview(thumbnails.current);
}

thumbnailAuto.addEventListener("click", () => {
  // 已經是自動就不再多抓一張（避免用掉伺服器的更新額度）。
  if (!thumbnailAuto.disabled && thumbnails.mode !== AUTO_MODE) void thumbnails.useAuto();
});
thumbnailFix.addEventListener("click", () => {
  if (!thumbnailFix.disabled) void thumbnails.fixCurrentFrame();
});
thumbnailUpload.addEventListener("click", () => {
  if (!thumbnailUpload.disabled) thumbnailFile.click();
});
thumbnailFile.addEventListener("change", () => {
  const file = thumbnailFile.files?.[0];
  // 清掉選擇，同一個檔案也能再選一次；圖片只在這台電腦解碼、縮小與重新壓縮。
  thumbnailFile.value = "";
  if (file) void thumbnails.useImage(() => encodeImageFile(file, { createCanvas: createThumbnailCanvas }));
});

// ===== 螢幕分享 =====
function releaseScreen(entry) {
  if (!entry || entry.released) return;
  entry.released = true;
  // stopTracks 先清掉 onended，停止時不會觸發自動切回。
  stopTracks(entry.stream);
}

// 分頁聲音接進混音器（沒有混音器時建立）；回傳是否成功。
function attachTabAudio(entry) {
  const current = mixer || ensureMixer();
  if (!current) return false;
  if (!current.hasTabAudio) current.setTabAudio(entry.stream);
  if (current.hasTabAudio) void current.resume().catch(() => {});
  return current.hasTabAudio;
}

// pending：開播時畫面來源（stream-source.js，#84）已在點擊當下開啟的選擇視窗；沒給時在這裡開啟。
async function startScreenShare(pending = null) {
  if (screen || screenPending || !canUseEffects() || !screenSupported()) {
    // 用不到的選擇視窗：之後選好也直接停掉，不會留下分享中的螢幕。
    pending?.then?.((stream) => stopTracks(stream), () => {});
    return;
  }
  const token = generation;
  const wantAudio = !!screenAudio.checked && mixingSupported;
  let capture = pending;
  if (!capture) {
    try {
      // 必須在點擊處理的同一個工作、任何 await 之前呼叫，瀏覽器才會開啟選擇視窗。
      capture = captureScreen(navigator.mediaDevices, { audio: wantAudio });
    } catch (failure) {
      capture = Promise.reject(failure);
    }
  }
  screenPending = true;
  screenInfo = "";
  effectsError.textContent = "";
  updateControls();
  let captured;
  try {
    captured = await capture;
  } catch (failure) {
    if (generation !== token) return;
    // 主播在選擇視窗按取消不算錯誤，只在螢幕分享區說明；其餘錯誤顯示在效果區的錯誤欄。
    if (failure?.name === "NotAllowedError") screenInfo = screenShareErrorMessage(failure);
    else effectsError.textContent = globalThis.StreamTogetherSource?.screenError?.(screenShareErrorMessage(failure))
      ?? screenShareErrorMessage(failure);
    // 畫面來源（#84）：「螢幕＋我的鏡頭」選擇中的等待畫面換回鏡頭；只分享螢幕時維持等待畫面。
    if (globalThis.StreamTogetherSource?.picked?.(false)) void resyncAfterPick();
    return;
  } finally {
    if (generation === token) {
      screenPending = false;
      updateControls();
    }
  }
  // 選擇期間停播或已在分享：遲到的軌道直接停止。
  if (generation !== token || !canUseEffects() || screen) {
    stopTracks(captured);
    return;
  }
  const track = captured?.getVideoTracks?.()[0] || null;
  if (!track) {
    stopTracks(captured);
    effectsError.textContent = globalThis.StreamTogetherSource?.screenError?.("沒有取得螢幕畫面，畫面維持鏡頭。")
      ?? "沒有取得螢幕畫面，畫面維持鏡頭。";
    if (globalThis.StreamTogetherSource?.picked?.(false)) void resyncAfterPick();
    return;
  }
  setContentHint(track, SCREEN_CONTENT_HINT);
  const entry = { stream: captured, track, audio: captured.getAudioTracks?.()[0] || null, released: false };
  screen = entry;
  globalThis.StreamTogetherSource?.picked?.(true);
  // 主播按瀏覽器自己的「停止共用」：自動切回鏡頭，直播繼續。
  // 畫面來源（#84）：只分享螢幕、或鏡頭關著時改送「畫面暫停中」，由 stream-source.js 處理；沒載入時照原本。
  track.onended = () => {
    if (screen !== entry || globalThis.StreamTogetherSource?.screenStopped?.()) return;
    void endScreenShare("你已在瀏覽器停止共用，已切回鏡頭；直播持續中。");
  };
  screenVideo.srcObject = captured;
  void screenVideo.play().catch(() => {});
  if (wantAudio) {
    if (!entry.audio) {
      screenInfo = "這次分享沒有聲音：只有分享 Chrome／Edge 分頁，並在選擇視窗開啟分頁音訊時，才能一併分享聲音。";
    } else if (attachTabAudio(entry)) {
      screenInfo = "分享中：分頁聲音已和麥克風、背景音樂一起混音送出。";
    } else {
      screenInfo = "分頁聲音無法混入，這次只分享畫面。";
    }
  }
  updateControls();
  await syncVideo();
  globalThis.StreamTogetherSource?.afterSync?.();
  if (screen === entry) reportMedia();
}

// 「螢幕＋我的鏡頭」取消選擇：先把送出的畫面換回鏡頭，再停掉選擇期間的等待畫面（#84）。
async function resyncAfterPick() {
  await syncVideo();
  globalThis.StreamTogetherSource?.afterSync?.();
}

// 切回鏡頭：先把觀眾的影像換回鏡頭（或原本選的濾鏡），再停止螢幕軌。
async function endScreenShare(message = "") {
  const entry = screen;
  if (!entry) return;
  screen = null;
  screenInfo = message;
  mixer?.clearTabAudio();
  // 切回的鏡頭已關閉時，觀眾只看到黑畫面，延遲測試無法繼續。
  if (latency && !latencyCameraReady()) endLatency(latency, "切回鏡頭時攝影機是關閉的，延遲測試已取消。", "cancelled");
  updateControls();
  try {
    await syncVideo();
  } finally {
    releaseScreen(entry);
    if (screenVideo.srcObject === entry.stream) screenVideo.srcObject = null;
  }
  reportMedia();
}

screenToggle.addEventListener("click", () => {
  if (screenToggle.disabled) return;
  if (screen) void endScreenShare();
  else void startScreenShare();
});

// 鏡頭小視窗的樣式與位置（pip.js）：只改 canvas 的繪製參數，送出的軌道不變，觀眾不會斷線。
globalThis.StreamTogetherPip?.attach({
  active: () => !!screen && !!screenPip.checked && cameraEnabled() && canvasActive(),
  size: () => ({ width: pipeline?.width || 0, height: pipeline?.height || 0 }),
  aspect: () => (video.videoWidth > 0 && video.videoHeight > 0 ? video.videoWidth / video.videoHeight : undefined),
  apply: (pip) => pipeline?.setPip(pip),
});

screenPip.addEventListener("change", () => {
  // 分享中即時切換：只換送出的影像，不重新協商。
  if (!screen) return;
  effectsError.textContent = "";
  void syncVideo();
});

// ===== 背景音樂 =====
function closeMixer() {
  const old = mixer;
  mixer = null;
  musicBusy = false;
  old?.close();
}

async function returnToMicrophone(message) {
  // 連麥需要混音器（來賓聲音與 mix-minus）：混音器失敗時先結束連麥。
  globalThis.StreamTogetherCohost?.mixerLost();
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

// ===== 聲音路徑：不需要混音時直接送麥克風（低延遲）=====
// 混音器（AudioContext）會讓聲音多約 20 ms。只有這些情況需要它：背景音樂播放（或正要播放）、麥克風音量不是 100%、
// 分頁聲音、連麥（mix-minus）、延遲測試的測試音。都不需要時，以 replaceTrack 換回麥克風原始軌道；混音器保留
// （音樂頻譜照樣分析），下次需要時立即換回。不重新協商；為了不在快速切換時來回換軌，等狀態穩定 AUDIO_ROUTE_DELAY_MS 才換。
const AUDIO_ROUTE_DELAY_MS = 400;
let audioRouteTimer = null;

function mixerNeeded() {
  if (!mixer) return false;
  return mixer.playing || musicBusy || sliderValue(micVolume, DEFAULT_MIC_VOLUME) !== DEFAULT_MIC_VOLUME
    || !!mixer.hasTabAudio || !!globalThis.StreamTogetherCohost?.session || !!globalThis.StreamTogetherLatencyTone?.active;
}

// 送給觀眾的聲音換成混音軌（已經是就不動）；換不上去時改回麥克風原音。
function routeToMixer(current) {
  if (outgoingAudio === current.track) return;
  outgoingAudio = current.track;
  const token = generation;
  void sendTrack("audio", current.track).then((failed) => {
    if (generation !== token || mixer !== current || !failed.length) return;
    void returnToMicrophone("背景音樂無法混入，已改回麥克風原音。");
  });
}

function scheduleAudioRoute() {
  clearTimeout(audioRouteTimer);
  audioRouteTimer = setTimeout(() => {
    audioRouteTimer = null;
    void syncAudioRoute();
  }, AUDIO_ROUTE_DELAY_MS);
}

async function syncAudioRoute() {
  if (!mixer || !localStream || !canUseEffects()) return;
  if (mixerNeeded()) {
    routeToMixer(mixer);
    return;
  }
  const mic = localStream.getAudioTracks()[0] || null;
  if (!mic || outgoingAudio === mic) return;
  outgoingAudio = mic;
  const token = generation;
  const failed = await sendTrack("audio", mic);
  if (generation === token) dropPeers(failed);
}

// 需要混音時建立混音器（已經有就沿用），並把所有觀眾的聲音換成混音軌。
function ensureMixer() {
  if (mixer) {
    routeToMixer(mixer);
    return mixer;
  }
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
  // 分享中重建混音器（例如前一個混音器失敗後再按播放）時，分頁聲音也一起接回。
  if (screen?.audio) created.setTabAudio(screen.stream);
  outgoingAudio = created.track;
  const token = generation;
  void sendTrack("audio", created.track).then((failed) => {
    if (generation !== token || mixer !== created || !failed.length) return;
    void returnToMicrophone("背景音樂無法混入，已改回麥克風原音。");
  });
  updateControls();
  return created;
}

// ===== 演出模式 =====
// 換掉麥克風（performance.js 在直播中切換時呼叫）：更新預覽用的 localStream，再換掉混音器的輸入或送出的聲音軌。
// 全部以 replaceTrack 完成，不重新協商；影像不受影響。
async function replaceMicrophone(stream) {
  const next = stream?.getAudioTracks?.()[0] || null;
  if (!localStream || !next) return;
  const previous = localStream.getAudioTracks()[0] || null;
  next.enabled = previous?.enabled ?? true;
  next.onended = () => { void stopBroadcast("影音裝置已中斷，直播已停止。請確認裝置後重新開播。"); };
  localStream.addTrack(next);
  if (previous) {
    previous.onended = null;
    localStream.removeTrack(previous);
  }
  captureSummary = describeCapture(localStream);
  try {
    // 混音器接不上新的麥克風時，改回直接送麥克風。
    if (mixer && !mixer.setMicrophone(stream)) await returnToMicrophone("麥克風無法接進混音，已改回麥克風原音。");
    // 沒有混音器，或目前不需要混音、直接送麥克風（低延遲）：換成新的麥克風；正在送混音軌時混音軌不變。
    else if (!mixer || outgoingAudio === previous) {
      outgoingAudio = next;
      dropPeers(await sendTrack("audio", next));
    }
  } finally {
    previous?.stop();
  }
  renderQuality();
  updateControls();
}

globalThis.StreamTogetherPerformance?.attach({
  phase: () => (starting || stopping ? "busy" : canUseEffects() ? "live" : "idle"),
  token: () => generation,
  microphone: () => localStream?.getAudioTracks()[0] || null,
  replaceMicrophone,
  // 原本的麥克風軌直接改好設定時，更新「連線數據」顯示的擷取設定。
  captureChanged: () => {
    if (localStream) captureSummary = describeCapture(localStream);
    renderQuality();
  },
  sessions: () => [...peers.values()].map((peer) => peer.session),
});

// ===== 前後鏡頭切換（#65）=====
// 換掉鏡頭（camera-switch.js 在直播中切換時呼叫）：更新 localStream 與預覽，再依目前送出的畫面換軌。
// 直接送鏡頭時由 syncVideo 以 replaceTrack 換給所有觀眾；經 canvas（濾鏡、小視窗、連麥、頻譜）時 canvas 軌不變，
// 只是畫面來源（預覽）換成新的鏡頭。都不重新協商；攝影機的開關狀態沿用。換上後才停止舊的鏡頭。
async function replaceCamera(stream) {
  const next = stream?.getVideoTracks?.()[0] || null;
  if (!next || !canUseEffects()) return false;
  const previous = localStream.getVideoTracks()[0] || null;
  next.enabled = previous?.enabled ?? true;
  next.onended = () => { void stopBroadcast("影音裝置已中斷，直播已停止。請確認裝置後重新開播。"); };
  localStream.addTrack(next);
  if (previous) {
    previous.onended = null;
    localStream.removeTrack(previous);
  }
  captureSummary = describeCapture(localStream);
  // 重新指定同一個 stream，各瀏覽器的預覽都會改播新的鏡頭（canvas 也從這裡取畫面）。
  video.srcObject = localStream;
  void video.play().catch(() => {});
  try {
    await syncVideo();
  } finally {
    previous?.stop();
  }
  renderQuality();
  updateControls();
  return true;
}

// ===== 延遲測試的測試音 =====
globalThis.StreamTogetherLatencyTone?.attach?.({ ensureMixer: () => ensureMixer() });

// ===== 直播分類（#72）=====
globalThis.StreamTogetherCategory?.attach({
  socket,
  live: () => (canUseEffects() ? streamId : null),
  serverCategory: () => roomState.category,
  busy: () => starting || stopping,
});

// 直播延遲模式（latency-mode.js，#80）：直播中切換時改鏡頭格式、位元率與編碼器，都不重新協商。
globalThis.StreamTogetherLatencyMode?.attach?.({
  socket,
  live: () => (canUseEffects() ? streamId : null),
  serverMode: () => roomState.latency_mode,
  busy: () => starting || stopping,
  sessions: () => [...peers.values()].map((peer) => peer.session),
  // 只分享螢幕（#84）時鏡頭軌是等待畫面，不改它的格式。
  camera: () => (globalThis.StreamTogetherSource?.cameraless?.() ? null : localStream?.getVideoTracks()[0] || null),
  microphone: () => localStream?.getAudioTracks()[0] || null,
  rebalance: () => (localStream ? rebalanceBitrates() : Promise.resolve()),
  captureChanged: () => {
    if (localStream) captureSummary = describeCapture(localStream);
    renderQuality();
  },
  effects: () => ({ canvas: canvasActive() }),
});

// 延遲量測模式（measure-mode.js，#124）：暫時關掉需要畫面合成的效果、改用最快的擷取；沒載入時不動作。
globalThis.StreamTogetherMeasure?.attach?.({
  socket,
  live: () => (canUseEffects() ? streamId : null),
  busy: () => starting || stopping,
  camera: () => (globalThis.StreamTogetherSource?.cameraless?.() ? null : localStream?.getVideoTracks()[0] || null),
  preview: video,
  filter: {
    original: ORIGINAL_FILTER,
    current: () => filterCode,
    select: (code) => selectFilter(code),
    // 已停播時只記回選擇，下一場開播時套用。
    set: (code) => {
      if (findFilter(code)) filterCode = code;
      updateControls();
    },
  },
  screenPip,
  micVolume,
  music: { playing: () => !!mixer?.playing, toggle: () => musicToggle.click() },
  cohost: () => !!globalThis.StreamTogetherCohost?.layer?.(),
  sharing: () => !!screen,
});

globalThis.StreamTogetherCameraSwitch?.attach({
  // 只分享螢幕（#84）時沒有鏡頭可以切換。
  live: () => (canUseEffects() && !globalThis.StreamTogetherSource?.cameraless?.() ? streamId : null),
  token: () => generation,
  camera: () => localStream?.getVideoTracks()[0] || null,
  replaceCamera,
  lost: (message) => { void stopBroadcast(message); },
});

// ===== 畫面來源（不露臉直播，#84）=====
// stream-source.js 經這些函式切換鏡頭與螢幕；都是 replaceTrack，不重新協商、觀眾不會斷線。
globalThis.StreamTogetherSource?.attach?.({
  live: () => (canUseEffects() ? streamId : null),
  busy: () => starting || stopping,
  sharing: () => !!screen,
  pending: () => screenPending,
  // 必須在點擊處理中同步呼叫：startScreenShare 在第一個 await 之前就開啟選擇視窗。
  startScreen: (pending) => { void startScreenShare(pending ?? null); },
  endScreen: (message) => endScreenShare(message),
  replaceCamera: (stream) => replaceCamera(stream),
  setPip: (checked) => {
    if (screenPip.checked === checked) return;
    screenPip.checked = checked;
    if (screen) void syncVideo();
  },
  cameraEnabled: () => cameraEnabled(),
  captureVideo: () => globalThis.StreamTogetherLatencyMode?.captureVideo?.() ?? null,
  syncVideo: () => syncVideo(),
  reportMedia: () => reportMedia(),
  hostName: () => roomState.host_name || "",
  update: () => updateControls(),
});

// ===== 鏡頭調整（#86 的 B2）=====
// camera-adjust.js 直接調鏡頭本身的設定（applyConstraints），不經畫面處理、不增加延遲；只分享螢幕時沒有鏡頭。
globalThis.StreamTogetherCameraAdjust?.attach?.({
  live: () => (canUseEffects() ? streamId : null),
  camera: () => (globalThis.StreamTogetherSource?.cameraless?.() ? null : localStream?.getVideoTracks()[0] || null),
});

// ===== 連麥（#24）=====
// cohost-host.js 經這些函式使用混音器、觀眾連線與送出的畫面；所有換軌都是 replaceTrack，不重新協商。
globalThis.StreamTogetherCohost?.attach({
  socket,
  configuration: () => configuration,
  // 自己正在直播（已取得開播確認）時是這一場的 stream_id，其餘為 null。
  live: () => (canUseEffects() ? streamId : null),
  token: () => generation,
  mixingSupported: () => mixingSupported,
  ensureMixer: () => ensureMixer(),
  mixer: () => mixer,
  // 換掉一位觀眾的聲音軌；那位觀眾目前沒有連線時回傳 null（之後連線時由 audioFor 決定）。
  replaceAudio: async (viewerId, track) => {
    const peer = peers.get(viewerId);
    if (!peer || !currentPeer(peer)) return null;
    return peer.session.replaceTrack("audio", track);
  },
  // 送給一般觀眾的聲音軌（連麥中就是混音器的完整混音）。
  fullAudio: () => outgoingAudio,
  syncVideo: () => syncVideo(),
  canvasSize: () => ({ width: pipeline?.width || 0, height: pipeline?.height || 0 }),
  canvasActive: () => canvasActive(),
  cameraEnabled: () => cameraEnabled(),
  isSharing: () => !!screen,
  // 分享螢幕時可拖曳或調整來賓小視窗。
  applyGuestPip: (pip) => { if (screen && pipeline?.guest) pipeline.setGuest(pipeline.guest, pip); },
});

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
  studioUptime.stop();
  // 主播短暫斷線恢復（broadcast-resume.js，#22）：這一場的恢復資料一併忘記；沒載入時不動作。
  globalThis.StreamTogetherResume?.ended();
  for (const viewerId of [...peers.keys()]) closePeer(viewerId, { rebalance: false });
  waitingViewers.clear();
  // 延遲測試跟著直播結束（伺服器停播時也會清除）；沒有測試時清掉上一場的說明。
  if (latency) endLatency(latency, "直播已結束，延遲測試已取消。", "cancelled");
  else latencyInfo = "";
  // 縮圖只屬於這一場（伺服器停播時清除）：取消自動計時器，回到「自動」並清掉預覽。
  thumbnails.stop();
  // 濾鏡、螢幕分享與混音器跟著直播結束；下次開播從鏡頭原始畫面、麥克風原音開始，
  // 已選的音樂檔與螢幕分享的勾選保留。
  videoRequest += 1;
  // 連麥跟著直播結束：先關掉來賓的上行與圖層（伺服器停播時也會通知來賓）。
  globalThis.StreamTogetherCohost?.reset();
  disposePipeline()?.stop();
  filterCode = ORIGINAL_FILTER;
  const shared = screen;
  screen = null;
  screenPending = false;
  screenInfo = "";
  releaseScreen(shared);
  screenVideo.srcObject = null;
  // 畫面來源（#84）：等待畫面與還沒交出去的選擇視窗跟著釋放；沒載入時不動作。
  globalThis.StreamTogetherSource?.reset?.();
  // 鏡頭調整（#86 的 B2）：改過的鏡頭設定改回開播時的值（在下面停止鏡頭之前）。
  globalThis.StreamTogetherCameraAdjust?.stop?.();
  videoPreference = DEGRADATION_PREFERENCE;
  closeMixer();
  // 聲音路徑的延遲檢查跟著停止（上面關觀眾連線時可能又排了一次）。
  clearTimeout(audioRouteTimer);
  audioRouteTimer = null;
  outgoingVideo = outgoingAudio = null;
  effectsError.textContent = "";
  // 上一場的標題更新結果不帶到下一場；輸入框文字保留。
  titleStatus.textContent = "";
  stopTracks(localStream);
  localStream = null;
  streamId = null;
  starting = claiming = false;
  video.srcObject = null;
  reactions.clear();
  danmaku.clear();
  gifts.clear();
  superchats.clear();
  speaker.clear();
  leaderboard.reset(null);
  captureSummary = "";
  bitrateRound += 1;
  bitrateRejected = false;
  qualityEdge = null;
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
  // quality：伺服器附上的觀眾自選畫質（舊版伺服器沒給時為「自動」）；reported：上次回報給觀眾的已套用畫質。
  const peer = {
    viewerId: info.viewer_id, streamId, connectionId: info.connection_id,
    quality: normalizeQuality(info.quality), reported: AUTO_QUALITY, limitVersion: 0,
  };
  try {
    peer.session = new PeerSession(configuration, {
    onIce: (candidate) => { void signal("webrtc:ice", peer, { candidate }); },
    onState: (state) => {
      if (!currentPeer(peer)) return;
      if (state === "connected") clearTimeout(peer.timer);
      // 主播網路斷線的寬限中（#22）不關閉：恢復後對沒有連上的觀眾統一做 ICE restart。
      if (state === "failed" && !globalThis.StreamTogetherResume?.active) {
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
  // 連麥中的來賓自己（重新連線時）拿不含來賓聲音的混音（mix-minus）。
  const audio = globalThis.StreamTogetherCohost?.audioFor(peer.viewerId) ?? outgoingAudio;
  peer.session.addLocalStream(localStream, [outgoingVideo, audio].filter(Boolean));
  peer.timer = setTimeout(() => {
    if (currentPeer(peer) && peer.session.pc.connectionState !== "connected" && !globalThis.StreamTogetherResume?.active) {
      closePeer(peer.viewerId);
      error.textContent = "有觀眾尚未連線成功，請觀眾重新連線並檢查網路。";
    }
  }, 20000);
  updateControls();
  // 直播延遲模式（#80）：依觀眾數把要用的編碼器排第一；另一個仍在 offer 裡，之後可直接切換。
  globalThis.StreamTogetherLatencyMode?.prepare?.(peer.session, peers.size);
  try {
    const offering = peer.session.createOffer();
    // createOffer 已先排入佇列，位元率設定排在其後，確保 encodings 已由 setLocalDescription 產生。
    void rebalanceBitrates();
    globalThis.StreamTogetherPerformance?.sessionReady(peer.session);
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
  // 寬限中按停止（#22）：本機立即釋放，重新連上網站後再通知伺服器（帶著 resume_token）。
  if (globalThis.StreamTogetherResume?.active) globalThis.StreamTogetherResume.stopWhileRecovering();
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

// 直播中送出新標題；標題與規則以伺服器為準，成功後所有觀眾頁由 stream:state 即時更新。
async function updateTitle() {
  if (!canUpdateTitle()) return;
  const title = normalizedTitle();
  const token = generation;
  const id = streamId;
  titlePending = true;
  titleStatus.textContent = "";
  updateControls();
  try {
    const result = await request(socket, "broadcast:title", { stream_id: id, title });
    if (generation !== token || streamId !== id) return;
    // ACK 可能比 stream:state 廣播先到：先記下伺服器確認的標題，按鈕立即回到停用。
    const saved = typeof result.title === "string" ? result.title : title;
    roomState = { ...roomState, title: saved };
    titleStatus.textContent = saved ? `標題已更新為「${saved}」。` : "已清除標題，觀眾頁顯示預設名稱。";
  } catch (failure) {
    // 包含限流（RATE_LIMITED）與「不是目前主播」；輸入框保留文字，稍後可再按一次。
    if (generation === token) titleStatus.textContent = mediaErrorMessage(failure);
  } finally {
    titlePending = false;
    updateControls();
  }
}

updateTitleButton.addEventListener("click", () => { void updateTitle(); });
titleInput.addEventListener("keydown", (event) => {
  // 只有直播中按 Enter 才送出；開播前的標題跟著「開始直播」一起送。
  if (event.key !== "Enter" || event.isComposing || liveTitle() === null) return;
  event.preventDefault?.();
  void updateTitle();
});

start.addEventListener("click", async () => {
  if (start.disabled) return;
  // 按下當下的標題；擷取期間輸入框已停用，不會再變動。
  const title = normalizedTitle();
  const token = ++generation;
  starting = true;
  error.textContent = "";
  status.textContent = globalThis.StreamTogetherSource?.startingText?.() ?? "正在等待攝影機與麥克風權限；可按停止取消。";
  updateControls();
  try {
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      throw new Error("無法使用影音裝置，請用 localhost、127.0.0.1 或 HTTPS 開啟。");
    }
    // 先要求 720p／30fps 與回音消除、降噪；鏡頭不支援時自動退回瀏覽器預設，不因此無法開播。
    // 直播延遲模式（latency-mode.js，#80）：依模式要求解析度與幀率、麥克風 48 kHz 單聲道；沒載入時與原本相同。
    const captureOptions = {
      isCancelled: () => generation !== token,
      audio: globalThis.StreamTogetherLatencyMode?.captureAudio?.() ?? globalThis.StreamTogetherPerformance?.captureAudio() ?? null,
      video: globalThis.StreamTogetherLatencyMode?.captureVideo?.() ?? null,
    };
    // 畫面來源（stream-source.js，#84）：選「螢幕」時只要求麥克風，並在點擊當下開啟分享螢幕的選擇視窗；
    // 沒載入或選「鏡頭」時回傳 null，照原本擷取鏡頭與麥克風。
    const { stream: captured, fallback } = await (globalThis.StreamTogetherSource?.capture?.({
      mediaDevices: navigator.mediaDevices, ...captureOptions, screenAudio: !!screenAudio.checked && mixingSupported,
    }) ?? captureMedia(navigator.mediaDevices, captureOptions));
    if (generation !== token || !socket.connected) {
      stopTracks(captured);
      return;
    }
    localStream = captured;
    // 鏡頭偏好流暢（#80）：頻寬不足時先降解析度、保持動作順。
    setContentHint(captured.getVideoTracks()[0], CAMERA_CONTENT_HINT);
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
    // 直播分類（stream-category.js，#72）：開播前選的分類一起送出；沒載入時與原本相同。
    const result = await request(socket, "broadcast:start", {
      camera_enabled: true, mic_enabled: true, title, ...(globalThis.StreamTogetherCategory?.startPayload?.() ?? {}),
      ...(globalThis.StreamTogetherLatencyMode?.startPayload?.() ?? {}),
    });
    if (generation !== token || !localStream) return;
    claiming = starting = false;
    roomState = result.state;
    streamId = result.state.stream_id;
    // 記住這一場的 resume_token，網路斷線後憑它恢復同一場（#22）。
    globalThis.StreamTogetherResume?.started(result);
    // 新的一場從空白排行榜開始；之後由 gift:leaderboard 推播更新。
    leaderboard.reset(streamId);
    // 上一場延遲測試的說明不帶到新的一場。
    latencyInfo = "";
    status.textContent = fallback
      ? "直播中（鏡頭不支援 720p／30fps，已改用瀏覽器預設）。觀眾可從觀看頁面連線。"
      : "直播中。觀眾可從觀看頁面連線。";
    // 上一場留下的麥克風音量不是 100% 時，這一場一開播就套用，畫面上的數字與實際音量一致。
    if (sliderValue(micVolume, DEFAULT_MIC_VOLUME) !== DEFAULT_MIC_VOLUME) ensureMixer();
    // 首頁縮圖從「自動」開始：約 1.5 秒後抓第一張，之後每 30 秒一次。
    thumbnails.start();
    // 畫面來源（#84）：要分享螢幕時接手開播時開啟的選擇視窗；在加入觀眾之前，新觀眾直接拿到正確的畫面。
    globalThis.StreamTogetherSource?.started?.();
    updateControls();
    // 伺服器會先通知既有觀眾，再回 ACK；收到 ACK 前先暫存，避免漏掉第一份 offer。
    for (const info of waitingViewers.values()) void addViewer(info);
    waitingViewers.clear();
  } catch (failure) {
    if (generation !== token) return;
    // 畫面來源（#84）：找不到鏡頭時建議改選「螢幕」；沒載入或其他錯誤照原本。
    const message = globalThis.StreamTogetherSource?.errorMessage?.(failure) ?? mediaErrorMessage(failure);
    const cleanup = stopBroadcast("尚未開播。請修正問題後再試。");
    const cleanupGeneration = generation;
    await cleanup;
    if (generation === cleanupGeneration) error.textContent = message;
  }
});

stop.addEventListener("click", () => { void stopBroadcast(); });

// 把攝影機、麥克風與螢幕分享狀態告訴伺服器，觀眾頁據此顯示；依序送出，不會後送先到。
function reportMedia() {
  if (!localStream || !streamId) return;
  // 寬限中送不出去；恢復後會重送一次（#22）。
  if (globalThis.StreamTogetherResume?.active) return;
  const token = generation;
  const payload = {
    stream_id: streamId,
    camera_enabled: localStream.getVideoTracks().some((track) => track.enabled),
    mic_enabled: localStream.getAudioTracks().some((track) => track.enabled),
    screen_sharing: !!screen,
  };
  mediaUpdates = mediaUpdates.catch(() => {}).then(async () => {
    if (generation === token && streamId === payload.stream_id) await request(socket, "broadcast:media", payload);
  }).catch((failure) => { if (generation === token) error.textContent = mediaErrorMessage(failure); });
}

function toggleTracks(kind) {
  if (!localStream || !streamId) return;
  // 只分享螢幕（#84）時沒有鏡頭可以開關（按鈕也已隱藏）。
  if (kind === "video" && globalThis.StreamTogetherSource?.cameraless?.()) return;
  const tracks = kind === "video" ? localStream.getVideoTracks() : localStream.getAudioTracks();
  if (!tracks.length) return;
  const enabled = !tracks[0].enabled;
  for (const track of tracks) track.enabled = enabled;
  if (kind === "video") {
    // 分享螢幕時關閉攝影機只隱藏右下角小視窗，螢幕照常送出；濾鏡輸出軌則跟著攝影機開關。
    if (screen) pipeline?.setOverlay(enabled && screenPip.checked ? video : null);
    else if (canvasActive()) outgoingVideo.enabled = enabled || !!globalThis.StreamTogetherCohost?.layer();
    // 標記畫在送出的畫面上，關閉攝影機後觀眾看不到：結束這次測試並換回原本的軌道。
    if (latency && !latencyCameraReady()) void finishLatency(latency, "測試期間關閉了攝影機，延遲測試已取消。", "cancelled");
  }
  // 麥克風靜音只關原始麥克風，混音軌保持啟用，背景音樂與分頁聲音照常送出。
  updateControls();
  reportMedia();
}
camera.addEventListener("click", () => toggleTracks("video"));
mic.addEventListener("click", () => toggleTracks("audio"));

socket.on("stream:state", (state) => {
  // 寬限或恢復中收到同一場的狀態（寬限通知、重新連線時的目前狀態）：不是換場，不釋放（#22）。
  if (globalThis.StreamTogetherResume?.ignoresState(state, streamId)) {
    updateControls();
    return;
  }
  roomState = state;
  if (state.live) studioUptime.start(elapsedSince(state.started_at));
  else studioUptime.stop();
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
// 觀眾改選畫質（伺服器已驗證是那位觀眾本人、且配對相符）：只重新設定他的 sender。
socket.on("viewer:quality", (info) => {
  if (!isQuality(info?.quality)) return;
  // 開播 ACK 前抵達的觀眾還在排隊：更新排隊中的資料，建立連線時直接套用。
  const waiting = waitingViewers.get(info.viewer_id);
  if (waiting && waiting.connection_id === info.connection_id) waiting.quality = info.quality;
  const peer = peers.get(info.viewer_id);
  if (!peer || !currentPeer(peer) || peer.connectionId !== info.connection_id || peer.streamId !== info.stream_id) return;
  if (peer.quality === info.quality) return;
  peer.quality = info.quality;
  renderQuality();
  void applyQuality(peer);
});
for (const event of ["webrtc:answer", "webrtc:ice"]) {
  socket.on(event, async (data) => {
    const peer = peers.get(data.sender_id);
    if (!peer || !currentPeer(peer) || peer.streamId !== data.stream_id || peer.connectionId !== data.connection_id) return;
    try {
      // 演出模式（performance.js）：聲音每 10 ms 一包；沒載入或一般模式時照原本的 answer。
      if (event === "webrtc:answer") {
        const answer = globalThis.StreamTogetherPerformance?.answer?.(data.description) ?? data.description;
        // 直播延遲模式（#80）：起始位元率，觀眾一連上就是清楚的畫面；沒載入時與原本相同。
        await peer.session.applyAnswer(globalThis.StreamTogetherLatencyMode?.answer?.(answer, peers.size) ?? answer);
      }
      else await peer.session.addCandidate(data.candidate);
    } catch (failure) {
      if (currentPeer(peer)) error.textContent = mediaErrorMessage(failure);
    }
  });
}
// 只在自己正在直播時顯示；另一位主播的直播不疊在這頁的空白預覽上。
socket.on("reaction:show", (data) => { if (streamId) reactions.show(data?.reaction); });
// 只顯示送給自己這一場的禮物：預覽上的禮物特效、右側大卡片，並以語音念出；Leaderboard 另外檢查場次與 version。
socket.on("gift:show", (data) => {
  if (!streamId || data?.stream_id !== streamId) return;
  gifts.show(data);
  superchats.show(data);
  speaker.say(data);
  // 右欄活動紀錄（studio-dashboard.js，STUDIO-DASHBOARD.md）：沿用這個事件記一筆送禮；沒載入時不動作。
  globalThis.StreamTogetherActivity?.gift?.(data);
});
socket.on("gift:leaderboard", (data) => { if (streamId) leaderboard.apply(data); });
// 聊天訊息只在自己直播且主播開啟彈幕時疊在預覽上。
socket.on("danmaku:show", (data) => { if (streamId && danmakuEnabled) danmaku.show(data); });
socket.on("moderation:deleted", (data) => { danmaku.removeMessage(data?.id); });
socket.on("viewers:count", (data) => {
  const count = data?.count;
  audienceCount.textContent = Number.isInteger(count) && count >= 0 ? count.toLocaleString("zh-TW") : "—";
});
// ===== 主播短暫斷線恢復（#22）=====
// 恢復成功：伺服器先廣播新的 stream:state 再回 ACK；這裡比對配對快照、關閉已離開的、對沒連上的做 ICE restart，
// 重送鏡頭與麥克風狀態，恢復縮圖計時。失敗就照原本的停播流程釋放。
async function restartPeer(peer) {
  if (!peer || !currentPeer(peer)) return;
  try {
    const description = await peer.session.restartIce();
    if (description && currentPeer(peer)) await signal("webrtc:offer", peer, { description });
  } catch {
    if (currentPeer(peer)) closePeer(peer.viewerId);
  }
}

async function resumeBroadcast(recovery) {
  const token = generation;
  const before = [...peers.values()];
  const payload = recovery.resumePayload(before.map((peer) => peer.connectionId));
  if (!payload) return;
  status.textContent = "已重新連上網站，正在恢復直播…";
  try {
    const result = await request(socket, "broadcast:resume", payload);
    if (generation !== token || !localStream) return;
    roomState = result.state;
    // 只比對送出恢復時已有的連線；ACK 前收到 viewer:joined 新建的連線不受影響。
    const plan = recovery.resumed(result, before.filter((peer) => peers.get(peer.viewerId) === peer).map((peer) => ({
      viewerId: peer.viewerId, connectionId: peer.connectionId, state: peer.session.pc.connectionState,
    })));
    for (const viewerId of plan.close) closePeer(viewerId, { rebalance: false });
    for (const { viewerId, quality: chosen } of plan.keep) {
      const peer = peers.get(viewerId);
      const next = normalizeQuality(chosen);
      if (peer && next !== peer.quality) {
        peer.quality = next;
        void applyQuality(peer);
      }
    }
    for (const viewerId of plan.restart) void restartPeer(peers.get(viewerId));
    void rebalanceBitrates();
    reportMedia();
    thumbnails.start();
    error.textContent = "";
    status.textContent = "直播中（網站連線中斷後已恢復，仍是同一場直播）。";
  } catch (failure) {
    if (generation !== token) return;
    // 送出恢復後又斷線，或伺服器沒在時限內回應：寬限還沒到就不釋放，連上後（或 1 秒後）再送一次。
    if ((failure?.code === "ACK_TIMEOUT" || !socket.connected) && recovery.keepWaiting()) {
      status.textContent = "網站連線不穩，正在重新恢復直播…";
      if (socket.connected) {
        setTimeout(() => {
          if (generation === token && socket.connected && recovery.active && localStream) void resumeBroadcast(recovery);
        }, 1000);
      }
      updateControls();
      return;
    }
    recovery.failed();
    ++generation;
    releaseMedia();
    status.textContent = `無法恢復直播：${mediaErrorMessage(failure)}`;
  }
  updateControls();
}

socket.on("connect", () => {
  const recovery = globalThis.StreamTogetherResume;
  // 本機寬限逾時或寬限中按了停止：重新連上後通知伺服器結束那一場，不必等伺服器自己的期限。
  const pending = recovery?.takePendingStop();
  if (pending) void request(socket, "broadcast:stop", pending).catch(() => {});
  if (recovery?.active && localStream && streamId) void resumeBroadcast(recovery);
  updateControls();
});
socket.on("disconnect", (reason) => {
  // 網路層斷線（transport close 等）而且正在直播：進入寬限，保留鏡頭、麥克風、觀眾連線與效果，
  // 等 Socket.IO 自動重連後恢復同一場（#22）。其他原因照舊立即停播並釋放裝置。
  const recovery = globalThis.StreamTogetherResume;
  if (localStream && streamId && !starting && !stopping && recovery?.disconnected(reason, streamId, {
    onTick: (text) => { status.textContent = text; },
    onTimeout: () => {
      ++generation;
      releaseMedia();
      status.textContent = "網站連線沒有在時間內恢復，直播已結束並釋放裝置；連線恢復後請重新開播。";
      updateControls();
    },
  })) {
    if (latency) endLatency(latency, "網站連線中斷，延遲測試已取消。", "cancelled");
    thumbnails.stop();
    // 伺服器進入寬限時已結束連麥；本機照結束順序復原畫面與聲音。
    globalThis.StreamTogetherCohost?.suspend?.();
    audienceCount.textContent = "—";
    updateControls();
    return;
  }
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
  // 先停止字幕並清除觀眾頁的字幕，再停播。
  globalThis.StreamTogetherCaptions?.stop();
  if (streamId && socket.connected) socket.emit("broadcast:stop", { stream_id: streamId });
  releaseMedia();
  socket.disconnect();
});
window.addEventListener("pageshow", (event) => {
  pageActive = true;
  if (event.persisted && configuration) socket.connect();
});

// 連線品質儀表板（connection-dashboard.js，#23）：自己監聽 stats:viewer、viewers:count 與 danmaku:show；沒載入時不動作。
globalThis.StreamTogetherDashboard?.attach({ socket });
// 在線觀眾、本場峰值與累計、直播結束摘要（audience.js，#25）；沒載入時不動作。
globalThis.StreamTogetherAudience?.attach({ socket });
// 點歌清單（songs.js，#57）：開始唱、跳過（退點）、唱完；沒載入時不動作。
globalThis.StreamTogetherSongs?.attachHost?.({ socket, live: () => (canUseEffects() ? streamId : null) });
// 熱度列車（hype.js，#59）：熱度條與升級特效（疊在預覽上，不畫進串流）；沒載入時不動作。
globalThis.StreamTogetherHype?.attach({ socket, live: () => (canUseEffects() ? streamId : null) });
// 應援棒人海（crowd-lightsticks.js，#114）：左欄的總開關與預覽區的人海（頁面上的圖層，不畫進送出的畫面）；沒載入時不動作。
globalThis.StreamTogetherCrowd?.attach?.({ socket });
// 音樂頻譜與背景音樂自動避讓（music-extras.js，#63）：用同一個混音器與送出畫面；沒載入時不動作。
globalThis.StreamTogetherMusic?.attach({
  ensureMixer: () => ensureMixer(),
  mixer: () => mixer,
  syncVideo: () => syncVideo(),
  live: () => (canUseEffects() ? streamId : null),
  mixingSupported: () => mixingSupported,
});
// AR 禮物特效（ar-studio.js，AR-GIFTS.md）：開啟時經同一套 canvas 切換流程送出；臉部偵測與繪製都在這一頁，
// 伺服器只收到 arfx:state（觀眾端改成精簡演出）。只在畫面來源是鏡頭時畫；沒載入時不動作。
globalThis.StreamTogetherArGifts?.attach?.({
  socket,
  live: () => (canUseEffects() ? streamId : null),
  usable: () => !screen && !screenPending && !globalThis.StreamTogetherSource?.cameraless?.(),
  sync: () => { void syncVideo(); },
  track: () => localStream?.getVideoTracks?.()[0] ?? null,
  sessions: () => [...peers.values()].map((peer) => peer.session),
});

updateControls();
loadIce().then((value) => {
  if (typeof globalThis.RTCPeerConnection !== "function") throw new Error("這個瀏覽器不支援 WebRTC，請使用新版 Chrome。");
  configuration = value;
  if (pageActive) socket.connect();
}).catch((failure) => { error.textContent = mediaErrorMessage(failure); });
