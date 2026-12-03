import {
  loadIce, request, PeerSession, mediaErrorMessage,
  preferLowLatencyPlayback, readPlaybackStats, formatPlaybackStats, ReactionLayer,
} from "./webrtc-common.js";
import { GIFT_MESSAGE_MAX_LENGTH, GiftAlerts, Leaderboard, formatTWD, messageLength } from "./gifts.js";
import { DanmakuLayer, loadDanmakuPreference, storeDanmakuPreference } from "./danmaku.js";
import { GiftSpeaker } from "./speech.js";
import { TheaterMode } from "./theater.js";
import { UptimeClock, elapsedSince, formatViewers, hostInitial, hostNameOf } from "./live-info.js";
import {
  MarkerDetector, LatencyResults, syncClock, formatLatencySample, formatLatencySummary, formatLatencyError,
} from "./latency-test.js";
import {
  AUTO_QUALITY, QUALITY_CODES, QUALITY_LEVELS, QUALITY_RATE_LIMITED_MESSAGE, QUALITY_UNSUPPORTED_MESSAGE,
  isQuality, normalizeQuality, loadQualityPreference, storeQualityPreference, qualityNoteText,
} from "./viewer-quality.js";

import { CohostLayout } from "./cohost-layout.js";

const video = document.getElementById("remote-video");
const cohostLayout = new CohostLayout({
  video, canvas: document.getElementById("cohost-layout-canvas"),
  button: document.getElementById("cohost-layout-toggle"),
});
let splitLayoutStream = null;
// 直播資訊列（影片正下方）：標題、主播名稱、已直播時間與觀看人數都由伺服器推送，這裡只以 textContent 顯示。
const heading = document.getElementById("streamer-heading");
const DEFAULT_HEADING = "StreamTogether 直播間";
const viewerCount = document.getElementById("viewer-count");
const hostName = document.getElementById("stream-host");
const hostAvatar = document.getElementById("host-avatar");
// 已直播時間以 stream:state 的開播時間（伺服器時鐘）計算；serverOffset 是「伺服器時間 − 這台裝置時間」，
// 由 viewer:join 的 ACK 校正，裝置時鐘不準也不影響。
const uptime = new UptimeClock(document.getElementById("stream-uptime"));
let serverOffset = 0;
// 主播分享螢幕時顯示的標籤；依伺服器的 stream:state 切換，不影響影音連線。
const screenBadge = document.getElementById("screen-badge");
const status = document.getElementById("watch-status");
const offlineBanner = document.getElementById("channel-offline");
const error = document.getElementById("watch-error");
const mediaState = document.getElementById("media-state");
const play = document.getElementById("play-media");
const retry = document.getElementById("retry-watch");

// 質感播放器（PREMIUM-PLAYER.md）：「播放狀態」卡片拿掉後，狀態文字與「重新連線」在影片中央，只在斷線時出現。
// 由 #watch-status 的 data-link 決定（premium-player.css）："down" 斷線、失敗或正在重新連線；"ok" 已連上；
// "connecting" 開播後第一次連線；"blocked" 自動播放被擋（由「播放影像與聲音」處理）；"idle" 沒在直播。
function markLink(state) {
  status.dataset.link = state;
}

// 主播關鏡頭或靜音時，影片上顯示 #media-state 的小提示；兩個都開著或狀態不明時不顯示。
function markMedia(cameraOn, micOn) {
  mediaState.dataset.camera = String(cameraOn);
  mediaState.dataset.mic = String(micOn);
}
// 連線數據面板：每秒以 getStats 更新，收合由原生 <details> 處理。
const statFields = {
  latency: document.getElementById("stat-latency"),
  resolution: document.getElementById("stat-resolution"),
  fps: document.getElementById("stat-fps"),
  bitrate: document.getElementById("stat-bitrate"),
  route: document.getElementById("stat-route"),
};
const bufferTarget = document.getElementById("stat-buffer-target");
// 觀眾自選畫質：只影響這個分頁的畫面，由主播端降低送給這位觀眾的解析度與位元率；選項依 viewer-quality.js 產生。
const qualitySelect = document.getElementById("quality-select");
const qualityNote = document.getElementById("quality-note");
// desired：選單上的選擇（記在這個瀏覽器）；accepted：伺服器已為這條連線記住的值（每次重新連線從「自動」開始）；
// joined：這條連線已完成 viewer:join，伺服器才接受 quality:set；notice：不支援或限流等一次性提示。
const quality = { desired: loadQualityPreference(), accepted: AUTO_QUALITY, joined: false, sending: false, notice: "" };
// 實測延遲（主播按「延遲測試」時才量）：與上面每秒推算的估計延遲分開顯示。
const latencyStatus = document.getElementById("latency-status");
const latencySummary = document.getElementById("latency-summary");
const latencyList = document.getElementById("latency-results");
const latencyError = document.getElementById("latency-error");
// 進行中或最近一次的測試：{ testId, streamId, results, detector, timer, state, clockFailed, precise }
let latencyRun = null;
// 連線數據最近一次的影格率，用來說明每個樣本的影格時間差。
let lastFps = null;
// 主播沒送結束通知（例如斷線）時，預定長度再加 5 秒自行結束。
const LATENCY_FINISH_GRACE_MS = 5000;
// 表情反應：代號與伺服器一致，畫面動畫由 ReactionLayer 控制數量與移除。
const reactionButtons = [
  ["heart", document.getElementById("reaction-heart")],
  ["laugh", document.getElementById("reaction-laugh")],
  ["clap", document.getElementById("reaction-clap")],
  ["wow", document.getElementById("reaction-wow")],
];
const reactions = new ReactionLayer(document.getElementById("reaction-layer"));
// 禮物：按鈕依伺服器目錄產生；點數與價格都以伺服器回覆為準，這裡只負責顯示。
const giftBar = document.getElementById("gift-bar");
const giftBalance = document.getElementById("gift-balance");
const giftHint = document.getElementById("gift-hint");
const giftError = document.getElementById("gift-error");
// 斗內留言：選填，跟著下一個禮物送出；長度以伺服器為準，這裡只提示並停用按鈕。
const giftMessage = document.getElementById("gift-message");
const giftMessageCount = document.getElementById("gift-message-count");
// 每日領點：是否領過、領多少都以伺服器回覆為準。
const dailyClaim = document.getElementById("daily-claim");
// 禮物特效：疊在影片上方、一次播一則；觀眾可像彈幕一樣關掉，偏好只存在這個瀏覽器（預設開啟）。
const giftFxToggle = document.getElementById("gift-fx-toggle");
const GIFT_FX_PREFERENCE_KEY = "streamtogether.giftfx";
let giftFxEnabled = loadDanmakuPreference(GIFT_FX_PREFERENCE_KEY);
const flatGifts = new GiftAlerts(document.getElementById("gift-layer"), { enabled: giftFxEnabled });
// 3D 禮物特效（gift-fx.js，由 watch.html 在這個檔案之前載入）：有載入時由它接手播放與「禮物特效」按鈕（3D／簡易／關），
// 平面的 GiftAlerts 當退路，show／clear／setEnabled 用法相同；沒載入時照舊只用 GiftAlerts。
const giftFx = globalThis.StreamTogetherGiftFx?.attach({ page: "watch", alerts: flatGifts, toggle: giftFxToggle }) ?? null;
const gifts = giftFx ?? flatGifts;
// 劇場模式：只切換版面，不影響影音連線；偏好只存在這個瀏覽器（預設關閉）。
const theater = new TheaterMode({
  root: document.getElementById("watch-page"), button: document.getElementById("theater-toggle"),
});
const leaderboard = new Leaderboard(
  document.getElementById("gift-leaderboard"), document.getElementById("gift-leaderboard-empty"),
);
// 彈幕：聊天訊息飄過影片；觀眾可開關，偏好只存在這個瀏覽器。
const danmaku = new DanmakuLayer(document.getElementById("danmaku-layer"));
const danmakuToggle = document.getElementById("danmaku-toggle");
const DANMAKU_PREFERENCE_KEY = "streamtogether.danmaku";
const STATS_INTERVAL_MS = 1000;
const socket = io("/webrtc", { autoConnect: false,
  ...(document.body?.dataset?.channel ? { auth: { channel: document.body.dataset.channel } } : {}),
});
// AR 禮物特效（AR-GIFTS.md）：主播開 AR 時（stream:state 的 ar_effects）gift-fx.js 改成精簡演出；沒載入時不動作。
giftFx?.listen?.(socket);
let configuration;
let roomState = { live: false };
let peer = null;
let retrying = false;
let retryTimer;
let automaticRetries = 0;
let lifecycle = 0;
let retryVersion = 0;
let pageActive = true;
// 主播短暫斷線（#22）：寬限截止時間（伺服器時間，毫秒）；沒有寬限時為 null。寬限中暫停自動重試，
// 影音在這段期間壞掉時記下 needsRepair，等主播恢復後再重新配對。
let hostRecovering = null;
let needsRepair = false;
let recoveryTimer;

function recoveryStatus() {
  const left = Math.max(0, Math.ceil((hostRecovering - (Date.now() + serverOffset)) / 1000));
  status.textContent = `主播連線不穩，正在恢復…（剩 ${left} 秒）。畫面若還在播放就不用重新整理。`;
  markLink("down");
}

function endRecovery() {
  hostRecovering = null;
  clearInterval(recoveryTimer);
}
// 觀眾已滿時重新嘗試加入的計時器（#40）。
const FULL_RETRY_MS = 15_000;
let fullRetryTimer;
let giftCatalog = [];
// null 代表訪客、登入失效或尚未讀到點數。
let balance = null;
let giftReady = false;
let giftPending = false;
let giftSyncVersion = 0;
// 只清除 sync 自己顯示的錯誤，不蓋掉送禮失敗（例如 ACK 逾時）的提示。
let giftSyncFailed = false;
// localStorage 不存在或被封鎖時預設開啟（見 danmaku.js）。
let danmakuEnabled = loadDanmakuPreference(DANMAKU_PREFERENCE_KEY);
// 每日領點狀態 {date, amount, claimed, reset_in}；訪客或尚未讀到時為 null。
let daily = null;
let claimPending = false;
let dailyTimer;
// 斗內語音：預設開啟；偏好與彈幕共用 danmaku.js 的開關存取（以 key 區分）。
const ttsToggle = document.getElementById("tts-toggle");
const ttsUnlock = document.getElementById("tts-unlock");
const TTS_PREFERENCE_KEY = "streamtogether.tts";
let ttsEnabled = loadDanmakuPreference(TTS_PREFERENCE_KEY);
const speaker = new GiftSpeaker({ enabled: ttsEnabled, onBlockedChange: () => renderTtsToggle() });

function renderTtsToggle() {
  // 不支援語音的瀏覽器停用開關並說明，避免以為開了卻沒聲音。
  ttsToggle.disabled = !speaker.supported;
  // 只有圖示的控制列按鈕：文字寫進按鈕內的隱藏文字 .control-label（PREMIUM-PLAYER.md），沒有時寫進按鈕本身。
  (ttsToggle.querySelector?.(".control-label") || ttsToggle).textContent = !speaker.supported ? "語音：不支援" : ttsEnabled ? "語音：開" : "語音：關";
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
// 同一個 keydown 也處理劇場模式的 Esc（離開劇場模式）。
window.addEventListener("keydown", (event) => {
  speaker.unlock();
  theater.handleKey(event);
});
renderTtsToggle();

function renderGiftFxToggle() {
  if (giftFx) return; // gift-fx.js 自己顯示三段文字
  (giftFxToggle.querySelector?.(".control-label") || giftFxToggle).textContent = giftFxEnabled ? "禮物特效：開" : "禮物特效：關";
  giftFxToggle.setAttribute("aria-pressed", String(giftFxEnabled));
}

giftFxToggle.addEventListener("click", () => {
  if (giftFx) return; // gift-fx.js 已處理三段切換
  giftFxEnabled = !giftFxEnabled;
  // 關閉時立即清掉正在播與排隊的特效；聊天室禮物行、排行榜與語音不受影響。
  gifts.setEnabled(giftFxEnabled);
  storeDanmakuPreference(GIFT_FX_PREFERENCE_KEY, giftFxEnabled);
  renderGiftFxToggle();
});
renderGiftFxToggle();

function renderDanmakuToggle() {
  (danmakuToggle.querySelector?.(".control-label") || danmakuToggle).textContent = danmakuEnabled ? "彈幕：開" : "彈幕：關";
  danmakuToggle.setAttribute("aria-pressed", String(danmakuEnabled));
}

danmakuToggle.addEventListener("click", () => {
  danmakuEnabled = !danmakuEnabled;
  // 關閉時立即清掉畫面上正在飄的彈幕。
  if (!danmakuEnabled) danmaku.clear();
  storeDanmakuPreference(DANMAKU_PREFERENCE_KEY, danmakuEnabled);
  renderDanmakuToggle();
});
renderDanmakuToggle();

function renderViewerCount(count) {
  viewerCount.textContent = formatViewers(count);
  // 左側欄（sidebar.js，#78）：目前這場的人數跟資訊列一起更新；沒載入時不動作。
  globalThis.StreamTogetherSidebar?.viewers?.(count);
}

function renderHeading() {
  const title = roomState.live && typeof roomState.title === "string" ? roomState.title.trim() : "";
  const name = roomState.live ? hostNameOf(roomState.host_name) : "";
  // 沒有標題時（#78）：「{主播名稱} 的直播」；不知道主播名稱時用原本的預設名稱。
  heading.textContent = title || (name ? `${name} 的直播` : DEFAULT_HEADING);
  screenBadge.hidden = !(roomState.live && roomState.screen_sharing === true);
  hostName.textContent = name || "—";
  hostAvatar.textContent = hostInitial(name);
  // 直播分類標籤（stream-category.js，#72）：直播中才顯示；沒載入時不動作。
  globalThis.StreamTogetherCategoryTag?.render?.(roomState);
  globalThis.StreamTogetherSidebar?.state?.(roomState);
  globalThis.StreamTogetherLatencyMode?.state?.(roomState);
  // 延遲量測模式（measure-mode.js，#124）：主播開啟時切到精簡顯示；沒載入時不動作。
  globalThis.StreamTogetherMeasure?.state?.(roomState);
  // 沒開播、斷線或舊版伺服器沒有開播時間時顯示「—」並停止計時。
  const elapsed = roomState.live ? elapsedSince(roomState.started_at, { offset: serverOffset }) : null;
  if (elapsed === null) uptime.stop();
  else uptime.start(elapsed);
}

function giftMessageTooLong() {
  return messageLength(giftMessage.value) > GIFT_MESSAGE_MAX_LENGTH;
}

function giftHintText() {
  if (!giftReady) return "正在讀取禮物資料…";
  if (balance === null) return "訪客可以看禮物動畫與排行榜；登入後才能送禮。";
  if (!roomState.live) return "直播開始後才能送禮。";
  if (giftPending) return "正在送出禮物…";
  if (giftMessageTooLong()) return `斗內留言最多 ${GIFT_MESSAGE_MAX_LENGTH} 字，縮短後才能送禮。`;
  return "按下禮物即送出並扣款；餘額不足的禮物會停用。";
}

function renderGiftMessageCount() {
  const length = messageLength(giftMessage.value);
  giftMessageCount.textContent = `${length} / ${GIFT_MESSAGE_MAX_LENGTH} 字`;
  giftMessageCount.classList.toggle("over-limit", length > GIFT_MESSAGE_MAX_LENGTH);
}

function renderDailyClaim() {
  // 訪客、登入失效或尚未讀到狀態時隱藏；按鈕狀態只是提示，重複領取由伺服器的資料庫唯一限制擋下。
  dailyClaim.hidden = !giftReady || balance === null || daily === null;
  const claimed = daily?.claimed === true;
  dailyClaim.disabled = dailyClaim.hidden || !socket.connected || claimPending || claimed;
  // 金額以伺服器回覆的 daily.amount 為準（Demo 模擬金額，1 點 = NT$1）。
  dailyClaim.textContent = claimPending ? "領取中…" : claimed ? "明天再來" : `每日領 ${formatTWD(daily?.amount)}`;
  if (daily) dailyClaim.title = `每天（台灣時間）可領一次 ${formatTWD(daily.amount)}`;
}

function updateGiftControls() {
  // 前端停用只是提示；點數是否足夠、價格多少、留言長度都由伺服器判斷。
  const canSend = socket.connected && roomState.live && giftReady && balance !== null && !giftPending
    && !giftMessageTooLong();
  for (const item of giftCatalog) item.button.disabled = !canSend || balance < item.price;
  giftBalance.textContent = balance === null ? "—" : formatTWD(balance);
  giftHint.textContent = giftHintText();
  // 訪客不能送禮，留言欄一併停用；送出中鎖住，避免送出後才改到文字。
  giftMessage.disabled = balance === null || giftPending;
  renderGiftMessageCount();
  renderDailyClaim();
}

function validDaily(value) {
  return typeof value?.date === "string" && typeof value.claimed === "boolean"
    && Number.isInteger(value.amount) && value.amount > 0 && Number.isInteger(value.reset_in) && value.reset_in > 0;
}

// 套用伺服器的領點狀態；今天領過時排程到台灣午夜重新同步，按鈕自動恢復。
function applyDaily(value) {
  daily = validDaily(value) ? value : null;
  clearTimeout(dailyTimer);
  if (daily?.claimed) {
    // 多等 1 秒避開剛好午夜的邊界；最長一天，避免伺服器給了異常值。
    const delay = (Math.min(daily.reset_in, 86400) + 1) * 1000;
    dailyTimer = setTimeout(() => { if (socket.connected) void syncGifts(); }, delay);
  }
}

giftMessage.addEventListener("input", () => {
  if (giftMessageTooLong()) giftError.textContent = `斗內留言最多 ${GIFT_MESSAGE_MAX_LENGTH} 字。`;
  else if (giftError.textContent.startsWith("斗內留言")) giftError.textContent = "";
  updateControls();
});

function updateCohostLayout() {
  cohostLayout.setAvailable(socket.connected && roomState.live === true && !roomState.screen_sharing
    && splitLayoutStream !== null && splitLayoutStream === roomState.stream_id);
}

function updateControls() {
  updateCohostLayout();
  // 主播恢復中（#22）先不重新配對：主播回來後會自動處理。
  retry.disabled = !socket.connected || retrying || !roomState.live || hostRecovering !== null;
  // 沒在直播或連線中斷時停用表情；伺服器同樣會拒絕。
  for (const [, button] of reactionButtons) button.disabled = !socket.connected || !roomState.live;
  updateGiftControls();
  renderQualityChoice();
}

// ===== 觀眾自選畫質 =====
// 選單隨時可選（斷線或沒開播時先記住）；送出期間又改選時，等這次 ACK 後只送最新的選擇。
qualitySelect.replaceChildren(...QUALITY_CODES.map((code) => {
  const option = document.createElement("option");
  option.value = code;
  option.textContent = QUALITY_LEVELS[code].label;
  return option;
}));
qualitySelect.value = quality.desired;

function renderQualityChoice() {
  if (qualitySelect.value !== quality.desired) qualitySelect.value = quality.desired;
  const current = peer && isCurrent(peer) ? peer : null;
  const text = qualityNoteText({
    desired: quality.desired, accepted: quality.accepted, sending: quality.sending,
    connected: socket.connected && quality.joined, live: roomState.live, paired: !!current,
    applied: current?.qualityApplied, notice: quality.notice,
  });
  // aria-live 區域：內容有變才寫入，避免重複朗讀。
  if (qualityNote.textContent !== text) qualityNote.textContent = text;
}

// 選單改回指定值並記住；用於限流、錯誤或主播端不支援時。
function revertQuality(value, notice) {
  quality.desired = value;
  storeQualityPreference(value);
  quality.notice = notice;
}

async function syncQuality() {
  if (quality.sending || !socket.connected || !quality.joined || quality.desired === quality.accepted) {
    renderQualityChoice();
    return;
  }
  const sid = socket.id;
  const wanted = quality.desired;
  quality.sending = true;
  renderQualityChoice();
  try {
    const result = await request(socket, "quality:set", { quality: wanted });
    if (socket.id !== sid) return;
    quality.accepted = isQuality(result?.quality) ? result.quality : wanted;
    if (quality.notice === QUALITY_RATE_LIMITED_MESSAGE) quality.notice = "";
  } catch (failure) {
    if (socket.id !== sid) return;
    // 伺服器沒有接受：選單改回伺服器記住的值，畫面與實際一致。之後又改選的不受影響。
    const notice = failure?.code === "RATE_LIMITED" ? QUALITY_RATE_LIMITED_MESSAGE : mediaErrorMessage(failure);
    if (quality.desired === wanted) revertQuality(quality.accepted, notice);
    else quality.notice = notice;
  } finally {
    if (socket.id === sid) {
      quality.sending = false;
      void syncQuality();
    }
  }
}

qualitySelect.addEventListener("change", () => {
  quality.desired = normalizeQuality(qualitySelect.value);
  quality.notice = "";
  storeQualityPreference(quality.desired);
  void syncQuality();
});

// 主播端套用後的回報（伺服器只轉給本人）；只接受目前這條影音連線、且是目前選擇的回報。
socket.on("quality:status", (data) => {
  const current = peer;
  if (!current || !isCurrent(current) || data?.stream_id !== current.streamId || data?.connection_id !== current.connectionId) return;
  if (!isQuality(data.quality) || data.quality === AUTO_QUALITY || data.quality !== quality.accepted) return;
  if (data.applied === true) {
    current.qualityApplied = data.quality;
  } else if (data.applied === false) {
    // 主播的瀏覽器不支援：伺服器已改回「自動」，選單也改回並記住，之後不再嘗試。
    quality.accepted = AUTO_QUALITY;
    if (quality.desired === data.quality) revertQuality(AUTO_QUALITY, QUALITY_UNSUPPORTED_MESSAGE);
  }
  void syncQuality();
});

function validCatalogItem(gift) {
  return typeof gift?.code === "string" && typeof gift?.name === "string"
    && typeof gift?.emoji === "string" && Number.isInteger(gift?.price) && gift.price > 0;
}

function renderGiftButtons(catalog) {
  if (!Array.isArray(catalog)) return;
  giftCatalog = catalog.filter(validCatalogItem).map((gift) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "gift-button";
    button.dataset.gift = gift.code;
    const emoji = document.createElement("span");
    emoji.className = "gift-button-emoji";
    emoji.textContent = gift.emoji;
    const label = document.createElement("span");
    label.className = "gift-button-label";
    label.textContent = `${gift.name}・${formatTWD(gift.price)}`;
    button.append(emoji, label);
    button.setAttribute("aria-label", `送出${gift.name}（${formatTWD(gift.price)}）`);
    button.addEventListener("click", () => { void sendGift(gift.code); });
    return { ...gift, button };
  });
  giftBar.replaceChildren(...giftCatalog.map((item) => item.button));
}

async function syncGifts() {
  const version = ++giftSyncVersion;
  const sid = socket.id;
  try {
    const result = await request(socket, "gift:sync", {});
    if (version !== giftSyncVersion || socket.id !== sid) return;
    renderGiftButtons(result.catalog);
    balance = Number.isInteger(result.balance) ? result.balance : null;
    applyDaily(balance === null ? null : result.daily);
    giftReady = true;
    leaderboard.apply(result.leaderboard);
    if (giftSyncFailed) giftError.textContent = "";
    giftSyncFailed = false;
  } catch (failure) {
    if (version === giftSyncVersion && socket.id === sid) {
      giftSyncFailed = true;
      giftError.textContent = mediaErrorMessage(failure);
    }
  } finally {
    if (version === giftSyncVersion) updateControls();
  }
}

// 只送禮物代號與選填留言；送出中停用全部按鈕，避免連點重複扣點。
async function sendGift(code) {
  if (giftPending || !socket.connected || !roomState.live || balance === null || giftMessageTooLong()) return;
  const sid = socket.id;
  const draft = giftMessage.value;
  const message = draft.trim();
  giftPending = true;
  giftError.textContent = "";
  updateControls();
  try {
    const result = await request(socket, "gift:send", message ? { gift: code, message } : { gift: code });
    if (socket.id === sid && Number.isInteger(result.balance)) balance = result.balance;
    // 送出成功才清空留言；送出期間輸入框已鎖住，所以清掉的就是剛送出的內容。
    if (socket.id === sid && giftMessage.value === draft) giftMessage.value = "";
    // 觀看頁版面（watch-layout.js，#110）：送禮選單關閉並顯示成功提示；沒載入時不動作。
    if (socket.id === sid) globalThis.StreamTogetherWatchLayout?.giftSent?.(code);
  } catch (failure) {
    if (socket.id !== sid) return;
    if (failure.code === "ACK_TIMEOUT") {
      giftError.textContent = "未收到送禮確認，款項可能已扣除；已重新讀取餘額。";
      void syncGifts();
      return;
    }
    // 點數不足等拒絕會附上伺服器端的目前餘額；登入失效時改回訪客狀態。留言保留，方便修改後再送。
    if (Number.isInteger(failure.response?.balance)) balance = failure.response.balance;
    if (failure.code === "AUTH_REQUIRED") {
      balance = null;
      applyDaily(null);
    }
    giftError.textContent = mediaErrorMessage(failure);
  } finally {
    giftPending = false;
    updateControls();
  }
}

// 每日領點：只送事件，不帶任何點數或日期；今天是否領過由伺服器的資料庫唯一限制決定。
async function claimDaily() {
  if (claimPending || !socket.connected || balance === null || daily?.claimed !== false) return;
  const sid = socket.id;
  claimPending = true;
  giftError.textContent = "";
  updateControls();
  try {
    const result = await request(socket, "points:claim", {});
    if (socket.id !== sid) return;
    if (Number.isInteger(result.balance)) balance = result.balance;
    applyDaily(result.daily);
  } catch (failure) {
    if (socket.id !== sid) return;
    if (failure.code === "ACK_TIMEOUT") {
      giftError.textContent = "未收到領取確認，款項可能已入帳；已重新讀取餘額。";
      void syncGifts();
      return;
    }
    // 今天已領過（例如另一個分頁先領）會附上目前餘額與狀態；登入失效時改回訪客狀態。
    if (Number.isInteger(failure.response?.balance)) balance = failure.response.balance;
    if (failure.response?.daily) applyDaily(failure.response.daily);
    if (failure.code === "AUTH_REQUIRED") {
      balance = null;
      applyDaily(null);
    }
    giftError.textContent = mediaErrorMessage(failure);
  } finally {
    claimPending = false;
    updateControls();
  }
}
dailyClaim.addEventListener("click", () => { void claimDaily(); });
function isCurrent(value) {
  return peer === value && !value.session.closed && roomState.live && roomState.stream_id === value.streamId;
}
function renderStats(view) {
  const text = formatPlaybackStats(view);
  for (const [name, element] of Object.entries(statFields)) element.textContent = text[name];
  if (Number.isFinite(view?.fps) && view.fps > 0) lastFps = view.fps;
}

// ===== 延遲測試（觀眾端） =====
// 收到 latency:test 開始：向伺服器校正時鐘、逐格偵測影片左上角的標記；主播的 latency:mark 帶來
// 每個編號的送出時間（伺服器時間）。兩者都到齊就算出「畫面送出到觀眾顯示」的延遲。
function validLatencyStart(data) {
  const integer = (value, low, high) => Number.isInteger(value) && value >= low && value <= high;
  return data?.phase === "start" && typeof data.test_id === "string" && data.test_id.length > 0
    && typeof data.stream_id === "string" && integer(data.samples, 1, 15) && integer(data.interval_ms, 100, 10000)
    && integer(data.lead_in_ms, 0, 10000) && integer(data.tail_ms, 0, 10000)
    && Number.isFinite(data.host_clock_error_ms) && data.host_clock_error_ms >= 0;
}

function latencyStatusText(run) {
  const { count, samples } = run.results.summary();
  if (run.state === "running") {
    if (run.clockFailed) return "延遲測試中：無法與伺服器校正時鐘，這次無法換算延遲。";
    if (!run.results.clock) return "延遲測試中：正在與伺服器校正時鐘…";
    return `延遲測試中：已量到 ${count}／${samples} 次…`;
  }
  const progress = `已量到 ${count}／${samples} 次`;
  const endings = {
    done: count ? `延遲測試完成：成功 ${count}／${samples} 次。` : "延遲測試結束，但沒有量到結果；請確認這個分頁在前景、影片正在播放。",
    cancelled: `主播取消了延遲測試（${progress}）。`,
    timeout: `延遲測試逾時結束（${progress}）。`,
    interrupted: `直播已結束或重新開播，延遲測試中斷（${progress}）。`,
    disconnected: `網站連線中斷，延遲測試中斷（${progress}）。`,
  };
  const text = endings[run.state] || endings.done;
  return run.clockFailed ? `${text}無法與伺服器校正時鐘，這次無法換算延遲。` : text;
}

function renderLatencyTest() {
  const run = latencyRun;
  if (!run) return;
  const status = latencyStatusText(run);
  // role=status：內容有變才寫入，避免重複朗讀。
  if (latencyStatus.textContent !== status) latencyStatus.textContent = status;
  latencySummary.textContent = formatLatencySummary(run.results.summary());
  latencyList.replaceChildren(...run.results.all().map((item) => {
    const entry = document.createElement("li");
    entry.className = `latency-sample latency-${item.status}`;
    entry.textContent = formatLatencySample(item);
    return entry;
  }));
  const clock = run.results.clock;
  latencyError.hidden = !clock;
  latencyError.textContent = clock ? formatLatencyError({
    hostClockErrorMs: run.results.hostClockErrorMs, viewerClockErrorMs: clock.errorMs, fps: lastFps, precise: run.precise,
  }) : "";
}

function finishLatencyRun(run, state) {
  if (!run || latencyRun !== run || run.state !== "running") return;
  run.state = state;
  run.detector.stop();
  clearTimeout(run.timer);
  run.results.finish();
  // 聲音延遲（latency-audio.js）：顯示結果與和畫面延遲的差距；沒載入時不動作。
  globalThis.StreamTogetherLatencyAudio?.finish?.(run.results.summary());
  renderLatencyTest();
}

function startLatencyRun(data) {
  if (!validLatencyStart(data) || !roomState.live || data.stream_id !== roomState.stream_id) return;
  if (latencyRun?.testId === data.test_id) return;
  finishLatencyRun(latencyRun, "interrupted");
  const results = new LatencyResults({ samples: data.samples, hostClockErrorMs: data.host_clock_error_ms });
  const run = {
    testId: data.test_id, streamId: data.stream_id, results, state: "running", clockFailed: false,
    detector: null, timer: null, precise: null,
  };
  run.detector = new MarkerDetector(video, {
    onCode: (code, time, info) => {
      if (latencyRun !== run || run.state !== "running") return;
      // 準備標記（0）、重複或比已偵測到的還舊的編號都不算。
      if (code < 1 || code <= results.lastDetected) return;
      if (results.addDisplay(code, time, info)) renderLatencyTest();
    },
  });
  latencyRun = run;
  run.precise = run.detector.start();
  // 聲音延遲（latency-audio.js）：同時偵測直播聲音裡的測試音；沒載入時不動作。
  void globalThis.StreamTogetherLatencyAudio?.start?.({ video });
  run.timer = setTimeout(() => finishLatencyRun(run, "done"),
    data.lead_in_ms + data.samples * data.interval_ms + data.tail_ms + LATENCY_FINISH_GRACE_MS);
  renderLatencyTest();
  void syncClock(async () => (await request(socket, "latency:clock", {})).server_time).then((clock) => {
    if (latencyRun !== run) return;
    results.setClock(clock);
    globalThis.StreamTogetherLatencyAudio?.setClock?.(clock);
    renderLatencyTest();
  }, () => {
    if (latencyRun !== run) return;
    run.clockFailed = true;
    renderLatencyTest();
  });
}

socket.on("latency:test", (data) => {
  if (data?.phase === "start") {
    startLatencyRun(data);
  } else if (data?.phase === "end" && latencyRun && data.test_id === latencyRun.testId) {
    finishLatencyRun(latencyRun, data.reason === "cancelled" || data.reason === "timeout" ? data.reason : "done");
  }
});
socket.on("latency:mark", (data) => {
  const run = latencyRun;
  // 伺服器以多執行緒處理事件，最後一個標記可能晚於結束通知抵達；同一次測試結束後仍收下。
  if (!run || data?.test_id !== run.testId) return;
  globalThis.StreamTogetherLatencyAudio?.mark?.(data);
  if (run.results.addMark(data.seq, data.sent_at)) renderLatencyTest();
});

function renderBufferTarget(applied) {
  bufferTarget.textContent = applied === undefined
    ? "播放緩衝目標：等待影音軌道。"
    : applied ? "播放緩衝目標：已設為 0 ms（不額外加緩衝）。" : "播放緩衝目標：此瀏覽器不支援，使用預設緩衝。";
}

// 同一份 getStats 報告也交給其他顯示模組，不重複讀取；連線結束時送出 null。
function announceStats(report) {
  window.dispatchEvent?.(new CustomEvent("streamtogether:playback-stats", { detail: report }));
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
        announceStats(report);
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
  cohostLayout.sync();
  play.hidden = true;
  renderStats(null);
  announceStats(null);
  renderBufferTarget(undefined);
  renderQualityChoice();
}

async function resumePlayback() {
  const current = peer;
  if (!current || !video.srcObject) return;
  try {
    await video.play();
    if (isCurrent(current)) {
      play.hidden = true;
      status.textContent = "正在播放直播影像與聲音。";
      markLink("ok");
    }
  } catch {
    if (isCurrent(current)) {
      play.hidden = false;
      status.textContent = "已收到影音；請按「播放影像與聲音」啟用播放。";
      markLink("blocked");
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
  markLink("down");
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
// 只顯示本場的禮物；排行榜由 Leaderboard 再檢查場次與 version。語音關閉時 speaker 不動作。
socket.on("gift:show", (data) => {
  if (!roomState.live || data?.stream_id !== roomState.stream_id) return;
  gifts.show(data);
  speaker.say(data);
});
socket.on("gift:leaderboard", (data) => { leaderboard.apply(data); });
// 只在直播中且觀眾開啟彈幕時顯示；沒在直播時的聊天只留在聊天室。
socket.on("danmaku:show", (data) => { if (roomState.live && danmakuEnabled) danmaku.show(data); });
socket.on("moderation:deleted", (data) => { danmaku.removeMessage(data?.id); });
socket.on("viewers:count", (data) => { renderViewerCount(data?.count); });
// 即時字幕（captions.js，由 watch.html 在這個檔案之前載入）：這裡只轉交事件，圖層、場次與開關由它處理；沒載入時不動作。
socket.on("caption:show", (data) => { if (roomState.live) globalThis.StreamTogetherCaptions?.show(data); });

function scheduleRetry(value, delay) {
  clearTimeout(retryTimer);
  retryTimer = setTimeout(() => {
    if (!isCurrent(value) || !socket.connected) return;
    // 主播恢復中（#22）：現在重新配對主播也收不到，等恢復後再做。
    if (hostRecovering !== null) {
      needsRepair = true;
      return;
    }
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
  }).catch((failure) => {
    // 主播恢復中（#22）伺服器暫時不轉送，不是錯誤。
    if (isCurrent(value) && failure?.code !== "HOST_RECONNECTING") error.textContent = mediaErrorMessage(failure);
  });
}

socket.on("stream:state", (state) => {
  if (offlineBanner) offlineBanner.hidden = state.live === true;
  const changed = state.stream_id !== roomState.stream_id;
  roomState = state;
  // 主播短暫斷線（#22）：同一場、正在恢復時不關閉影音，顯示倒數；恢復後只換成主播的新連線。
  // 寬限中才連上的觀眾（changed）也顯示倒數，主播恢復後由伺服器配對。
  if (state.live) {
    if (state.reconnecting && Number.isFinite(state.resume_deadline)) {
      if (hostRecovering === null) {
        clearInterval(recoveryTimer);
        recoveryTimer = setInterval(() => { if (hostRecovering !== null) recoveryStatus(); }, 1000);
      }
      hostRecovering = state.resume_deadline;
      recoveryStatus();
    } else {
      const recovered = hostRecovering !== null;
      endRecovery();
      if (peer && peer.peerId !== state.broadcaster_id) peer.peerId = state.broadcaster_id;
      if (recovered) {
        status.textContent = peer ? "主播連線已恢復，繼續播放。" : "主播連線已恢復，正在建立影音連線…";
        if (needsRepair) {
          needsRepair = false;
          void reconnect();
        }
      }
    }
  }
  if (!state.live || changed) {
    if (!state.live || !state.reconnecting) endRecovery();
    needsRepair = false;
    lifecycle += 1;
    retryVersion += 1;
    retrying = false;
    closePeer();
    reactions.clear();
    danmaku.clear();
    globalThis.StreamTogetherCaptions?.setStream(state.live ? state.stream_id : null);
    // 換場或停播：清掉上一場的禮物動畫與還沒念的語音，排行榜從新場次重新累計。
    gifts.clear();
    speaker.clear();
    leaderboard.reset(state.live ? state.stream_id : null);
    // 進行中的延遲測試中斷；已量到的結果保留到下一次測試。
    finishLatencyRun(latencyRun, "interrupted");
    automaticRetries = 0;
    error.textContent = "";
    status.textContent = state.live ? "主播已開播，正在建立影音連線…" : "主播尚未開播或已停止，請留在此頁等待。";
    markLink(state.live ? "connecting" : "idle");
  }
  mediaState.textContent = state.live
    ? `攝影機：${state.camera_enabled ? "開啟" : "關閉"}｜麥克風：${state.mic_enabled ? "開啟" : "靜音"}`
    : "目前沒有直播影音。";
  markMedia(!state.live || !!state.camera_enabled, !state.live || !!state.mic_enabled);
  renderHeading();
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
      // 直播延遲模式（latency-mode.js，#80）：主播選「一般」時多留一點緩衝；沒載入時不動作。
      globalThis.StreamTogetherLatencyMode?.receiver?.(event.receiver);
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
        if (status.dataset.link !== "blocked") markLink("ok");
      } else if (state === "disconnected") {
        status.textContent = "影音暫時中斷，正在等待恢復…";
        markLink("down");
        scheduleRetry(value, 5000);
      } else if (state === "failed") {
        status.textContent = "影音連線失敗，正在嘗試重新連線…";
        markLink("down");
        scheduleRetry(value, 300);
      }
    },
    });
  } catch (failure) {
    error.textContent = mediaErrorMessage(failure);
    status.textContent = "無法建立影音連線，請檢查設定後重新連線。";
    markLink("down");
    return;
  }
  peer = value;
  value.timer = setTimeout(() => {
    if (isCurrent(value) && value.session.pc.connectionState !== "connected") scheduleRetry(value, 0);
  }, 20000);
  scheduleStats(value);
  status.textContent = "正在接收主播的影音連線…";
  // 新連線由主播依伺服器記住的畫質重新套用；收到回報前顯示「等待主播端套用」。
  renderQualityChoice();
});

for (const event of ["webrtc:offer", "webrtc:ice"]) {
  socket.on(event, async (data) => {
    const value = peer;
    if (!value || !isCurrent(value) || value.peerId !== data.sender_id || value.streamId !== data.stream_id || value.connectionId !== data.connection_id) return;
    try {
      if (event === "webrtc:offer") {
        // 低延遲播放（low-latency.js，由 watch.html 在這個檔案之前載入）：影音不強制對齊；沒載入時照原本的 offer。
        const offer = globalThis.StreamTogetherLowLatency?.offer?.(data.description) ?? data.description;
        const description = await value.session.answerOffer(offer);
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
  // 每次（重新）連線都向伺服器取得目錄、自己的點數與本場排行榜。
  void syncGifts();
  try {
    const joined = await request(socket, "viewer:join", {});
    // 新連線在伺服器端是「自動」；加入後才送出這個瀏覽器記住的畫質（伺服器只接受已加入的觀眾）。
    // 只看是不是同一條連線：等待 ACK 期間開播或換場（lifecycle 改變）時，這條連線仍已加入。
    if (socket.id === sid) {
      quality.joined = true;
      void syncQuality();
      // 連麥（cohost-guest.js）：加入後才登記在線、讀取目前的連麥狀態；沒載入時不動作。
      void globalThis.StreamTogetherCohostGuest?.joined();
      // 校正裝置與伺服器的時差（誤差約為單程網路延遲），重算已直播時間。
      if (typeof joined?.server_time === "number" && Number.isFinite(joined.server_time)) {
        serverOffset = joined.server_time - Date.now();
        renderHeading();
      }
    }
  } catch (failure) {
    if (lifecycle === token && socket.id === sid) {
      error.textContent = mediaErrorMessage(failure);
      // 觀眾已滿（#40）：15 秒後重新連線再試一次，有人離開就能加入。
      if (failure?.code === "ROOM_FULL") {
        status.textContent = "這場直播的觀眾已滿，15 秒後自動再試…";
        markLink("down");
        clearTimeout(fullRetryTimer);
        fullRetryTimer = setTimeout(() => {
          if (pageActive && socket.connected && socket.id === sid) {
            socket.disconnect();
            socket.connect();
          }
        }, FULL_RETRY_MS);
      }
    }
  }
});
socket.on("disconnect", () => {
  endRecovery();
  needsRepair = false;
  lifecycle += 1;
  retryVersion += 1;
  closePeer();
  reactions.clear();
  danmaku.clear();
  globalThis.StreamTogetherCaptions?.setStream(null);
  gifts.clear();
  speaker.clear();
  leaderboard.reset(null);
  finishLatencyRun(latencyRun, "disconnected");
  // 重新連線後再 sync；期間停用送禮與領點按鈕。
  giftReady = false;
  applyDaily(null);
  giftSyncVersion += 1;
  retrying = false;
  roomState = { live: false };
  // 伺服器在斷線時清除這條連線的畫質；重新連線並加入後再送一次選單上的選擇。
  quality.joined = false;
  quality.accepted = AUTO_QUALITY;
  quality.sending = false;
  status.textContent = "網站連線中斷，正在重新連線；聊天室有自己的連線狀態。";
  markLink("down");
  mediaState.textContent = "等待重新取得主播狀態。";
  markMedia(true, true);
  // 重新連線時伺服器會再送一次目前人數。
  renderViewerCount(null);
  renderHeading();
  updateControls();
});
socket.on("connect_error", () => { error.textContent = "無法連到影音服務，請確認伺服器後重新整理。"; });
window.addEventListener("pagehide", () => {
  pageActive = false;
  lifecycle += 1;
  retryVersion += 1;
  closePeer();
  reactions.clear();
  danmaku.clear();
  globalThis.StreamTogetherCaptions?.setStream(null);
  gifts.clear();
  speaker.clear();
  clearTimeout(dailyTimer);
  uptime.stop();
  finishLatencyRun(latencyRun, "disconnected");
  socket.disconnect();
});
window.addEventListener("pageshow", (event) => {
  pageActive = true;
  if (event.persisted && configuration) socket.connect();
});

// 連麥（#24）：cohost-guest.js 由 watch.html 在這個檔案之前載入；在這裡的事件之後註冊，收到 stream:state 時
// 這頁的直播狀態已先更新。沒載入時不動作。
globalThis.StreamTogetherCohostGuest?.attach({
  socket, configuration: () => configuration, state: () => roomState,
  setSplitLayout: (streamId) => {
    splitLayoutStream = streamId;
    updateCohostLayout();
  },
});
// 連線品質回報（stats-report.js，#23）：沿用每秒的 getStats 報告，約每 5 秒送一次給主播的儀表板；沒載入時不動作。
// 點歌（songs.js，#57）：清單、點歌與退點通知；沒載入時不動作。
globalThis.StreamTogetherSongs?.attachViewer?.({ socket, state: () => roomState });
// 熱度列車（hype.js，#59）：熱度條與升級特效；沒載入時不動作。
globalThis.StreamTogetherHype?.attach({ socket, live: () => (roomState.live ? roomState.stream_id : null) });
// 應援棒人海（crowd-lightsticks.js，#114）：開關、每秒統計與畫面都在那個檔案；沒載入時不動作。
globalThis.StreamTogetherCrowd?.attach?.({ socket });
// 延遲量測模式（measure-mode.js）：主播按「讓觀眾重新連線以套用」時收到 measure:reconnect；沒載入時不動作。
globalThis.StreamTogetherMeasure?.attach?.({ socket });
// 點歌扣點或退點後更新送禮區的點數（伺服器回覆的餘額）。
window.addEventListener("streamtogether:points", (event) => {
  if (!Number.isInteger(event.detail?.balance)) return;
  balance = event.detail.balance;
  updateGiftControls();
});
globalThis.StreamTogetherStatsReport?.attach({
  socket,
  peer: () => (peer && isCurrent(peer) ? { streamId: peer.streamId, connectionId: peer.connectionId } : null),
});

loadIce().then((value) => {
  if (typeof globalThis.RTCPeerConnection !== "function") throw new Error("這個瀏覽器不支援 WebRTC，請使用新版 Chrome。");
  configuration = value;
  if (pageActive) socket.connect();
}).catch((failure) => { error.textContent = mediaErrorMessage(failure); });
