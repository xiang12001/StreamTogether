// 即時字幕（#26）：主播說話 → 主播瀏覽器的語音辨識 → caption:send → 伺服器只驗證與轉送（不存檔）
// → 同一頻道觀眾的 caption:show → 觀看頁疊在影片底部。字幕一律以 textContent 顯示，不交給 HTML parser。
// 不 import 其他模組（測試直接載入）。
//
// 頁面掛勾（檔案最後）：watch.js／broadcast.js 不 import 這個模組。tests/test_media_pages.mjs 以 data URL 載入頁面程式，
// 只改寫既有的 import，假 DOM 也只認得固定的 id；所以本模組由 template 在頁面程式之前另外載入、自己找字幕的 DOM，
// 頁面程式只經 globalThis.StreamTogetherCaptions 轉交事件（比照 chat-compose.js 與 chat.js）。沒載入時頁面照常運作。

export const CAPTION_LANGS = Object.freeze([
  Object.freeze({ code: "zh-TW", label: "中文（台灣）" }),
  Object.freeze({ code: "en-US", label: "English" }),
]);
export const DEFAULT_CAPTION_LANG = "zh-TW";
// 與伺服器（captions.py）相同：整理後最多 200 字（Unicode code point）。
export const MAX_CAPTION_LENGTH = 200;
// 暫時文字只送最後 120 字：觀眾畫面最多兩行，前面的部分看不到，也不必占用頻寬。
export const MAX_INTERIM_LENGTH = 120;
// 暫時文字最多每 250 ms 回報一次（每秒 4 則）；伺服器每位主播 10 秒最多 60 則，其餘留給定稿句子。
export const INTERIM_INTERVAL_MS = 250;
// 錯誤後重新啟動的等待：250 ms 起逐次加倍，最多 5 秒；收到辨識結果後重設。
export const RETRY_INITIAL_MS = 250;
export const RETRY_MAX_MS = 5000;
// 啟動後 1 秒內就結束、而且沒有任何結果時也改用退避：例如兩個分頁同時辨識而互相中斷，避免一直重啟。
export const QUICK_END_MS = 1000;
// 觀眾端：最後一次更新 5 秒後淡出。
export const CAPTION_FADE_MS = 5000;
// 與 webrtc-common.js 的 request() 相同的 ACK 等待時間。
export const CAPTION_ACK_TIMEOUT_MS = 7000;
export const CAPTION_PREFERENCE_KEY = "streamtogether.captions";

const UNSUPPORTED_MESSAGE = "這個瀏覽器不支援語音辨識，字幕需要電腦版 Chrome 或 Edge。";
const STATUS_MESSAGES = Object.freeze({
  checking: "正在確認語音辨識…",
  local: "字幕辨識中：裝置端辨識，語音不會離開這台電腦。",
  cloud: "字幕辨識中：雲端辨識，語音會送到瀏覽器的語音服務處理（Chrome 為 Google、Edge 為微軟）。",
  paused: "麥克風已靜音，字幕暫停；取消靜音後自動恢復。",
  stopped: "字幕已停止。",
  permission: "麥克風或語音辨識權限被拒，字幕已停止；請在瀏覽器的網站設定允許後再開始。",
  microphone: "找不到麥克風，字幕已停止；請確認裝置後再開始。",
});

function isCaptionLang(lang) {
  return CAPTION_LANGS.some((item) => item.code === lang);
}

function langLabel(lang) {
  return CAPTION_LANGS.find((item) => item.code === lang)?.label || lang;
}

// 回傳 { supported, Recognition, reason }：優先用標準的 SpeechRecognition，其次 webkitSpeechRecognition（Chrome／Edge）。
// 只看建構函式是否存在；權限與網路要開始辨識時才知道。
export function captionSupport(win = globalThis) {
  const Recognition = [win?.SpeechRecognition, win?.webkitSpeechRecognition].find((value) => typeof value === "function");
  return Recognition
    ? { supported: true, Recognition, reason: "" }
    : { supported: false, Recognition: null, reason: UNSUPPORTED_MESSAGE };
}

// 與伺服器相同的整理：換行、Tab 等空白壓成一個空白，去除其餘控制字元與單獨的 surrogate。
export function normalizeCaption(text) {
  if (typeof text !== "string") return "";
  return text.replace(/\s+/gu, " ").replace(/[\p{Cc}\p{Cs}]/gu, "").replace(/ {2,}/g, " ").trim();
}

// 只留最後 limit 個字（Unicode code point）；字幕最新的部分最重要。
function lastCharacters(text, limit) {
  const characters = Array.from(text);
  return characters.length <= limit ? text : characters.slice(-limit).join("").trimStart();
}

// ===== 語音辨識 =====
// 包裝瀏覽器的 SpeechRecognition（之後可以換成其他辨識引擎，只要回報 onText／onStatus）。
// 計時器與時間來源可注入，供測試使用；預設在呼叫當下才取得瀏覽器的全域函式。
export class CaptionRecognizer {
  constructor({
    Recognition = null,
    lang = DEFAULT_CAPTION_LANG,
    onText = () => {},
    onStatus = () => {},
    setTimeout: setTimer = (callback, delay) => globalThis.setTimeout(callback, delay),
    clearTimeout: clearTimer = (id) => globalThis.clearTimeout(id),
    now = () => globalThis.performance?.now?.() ?? Date.now(),
  } = {}) {
    this.Recognition = Recognition;
    this.lang = isCaptionLang(lang) ? lang : DEFAULT_CAPTION_LANG;
    this.onText = onText;
    this.onStatus = onStatus;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.now = now;
    // running：主播開著字幕（直到停止或發生無法重試的錯誤）；paused：麥克風靜音，不辨識也不回報。
    this.running = false;
    this.paused = false;
    // "local"（裝置端）或 "cloud"（雲端）；確認完成前為 null。
    this.mode = null;
    this.checking = false;
    // 目前的辨識實例；舊實例之後才到的事件一律忽略。session 在開始、停止與換語言時加一，讓等待中的確認作廢。
    this.recognition = null;
    this.session = 0;
    this.retryDelay = RETRY_INITIAL_MS;
    this.restartTimer = null;
    this.interimTimer = null;
    this.pendingInterim = null;
    this.lastInterimAt = null;
    this.startedAt = 0;
    this.heard = false;
  }

  async start() {
    if (this.running || !this.Recognition) return;
    this.running = true;
    this.retryDelay = RETRY_INITIAL_MS;
    await this.prepare();
  }

  // 換語言：執行中時重新確認裝置端是否可用，再用新的語言開始。
  async setLang(lang) {
    if (!isCaptionLang(lang) || lang === this.lang) return;
    this.lang = lang;
    if (!this.running) return;
    this.halt();
    await this.prepare();
  }

  // 先問瀏覽器這個語言能不能在裝置端辨識（不外送）；不能時用雲端辨識。不自動下載語言包。
  async prepare() {
    const session = ++this.session;
    this.mode = null;
    this.checking = true;
    this.report("checking");
    const local = await this.localAvailable(this.lang);
    if (session !== this.session) return;
    this.checking = false;
    if (!this.running) return;
    this.mode = local ? "local" : "cloud";
    if (this.paused) {
      this.report("paused");
      return;
    }
    this.launch();
  }

  async localAvailable(lang) {
    const available = this.Recognition?.available;
    if (typeof available !== "function") return false;
    try {
      return (await available.call(this.Recognition, { langs: [lang], processLocally: true })) === "available";
    } catch {
      return false;
    }
  }

  launch() {
    if (!this.running || this.paused || this.checking || this.recognition) return;
    let recognition;
    try {
      recognition = new this.Recognition();
      recognition.continuous = true;
      recognition.interimResults = true;
      recognition.lang = this.lang;
      // 只有確定裝置端可用時才要求在本機辨識；其餘交給瀏覽器的雲端服務。
      if (this.mode === "local") recognition.processLocally = true;
      recognition.onresult = (event) => { if (this.recognition === recognition) this.handleResult(event); };
      recognition.onerror = (event) => { if (this.recognition === recognition) this.handleError(event?.error); };
      recognition.onend = () => { if (this.recognition === recognition) this.handleEnd(); };
      this.recognition = recognition;
      this.startedAt = this.now();
      this.heard = false;
      recognition.start();
    } catch {
      // 例如 InvalidStateError：當作一次失敗，退避後再試。
      if (recognition && this.recognition === recognition) this.recognition = null;
      this.scheduleRestart(true);
      return;
    }
    this.report(this.mode);
  }

  handleResult(event) {
    this.heard = true;
    this.retryDelay = RETRY_INITIAL_MS;
    const results = event?.results;
    let finalText = "";
    let interimText = "";
    // resultIndex 之前的結果已經回報過，不再重複。
    for (let index = Number.isInteger(event?.resultIndex) ? event.resultIndex : 0; index < (results?.length ?? 0); index += 1) {
      const result = results[index];
      const transcript = result?.[0]?.transcript;
      if (typeof transcript !== "string") continue;
      if (result.isFinal) finalText += transcript;
      else interimText += transcript;
    }
    if (finalText.trim()) {
      // 定稿立即回報，並取消排隊中的暫時文字（已經被這句取代）。
      this.cancelInterim();
      this.onText(finalText, true);
    }
    if (interimText.trim()) this.queueInterim(interimText);
  }

  // 暫時文字最多每 250 ms 回報一次；期間的更新只保留最新的一則，時間到再送出。
  queueInterim(text) {
    this.pendingInterim = text;
    if (this.interimTimer !== null) return;
    const wait = this.lastInterimAt === null ? 0 : this.lastInterimAt + INTERIM_INTERVAL_MS - this.now();
    if (wait <= 0) {
      this.flushInterim();
      return;
    }
    this.interimTimer = this.setTimer(() => {
      this.interimTimer = null;
      this.flushInterim();
    }, wait);
  }

  flushInterim() {
    const text = this.pendingInterim;
    this.pendingInterim = null;
    if (text === null || !this.running || this.paused) return;
    this.lastInterimAt = this.now();
    this.onText(text, false);
  }

  cancelInterim() {
    if (this.interimTimer !== null) this.clearTimer(this.interimTimer);
    this.interimTimer = null;
    this.pendingInterim = null;
  }

  handleError(code) {
    switch (code) {
      case "not-allowed":
      case "service-not-allowed":
        this.fail(STATUS_MESSAGES.permission);
        return;
      case "audio-capture":
        this.fail(STATUS_MESSAGES.microphone);
        return;
      case "language-not-supported":
        this.fail(`瀏覽器的語音辨識不支援「${langLabel(this.lang)}」，字幕已停止；請改選其他語言。`);
        return;
      case "no-speech":
      case "aborted":
        // 一段時間沒說話，或被瀏覽器中斷：直接重新開始。
        this.restart(false, { abort: true });
        return;
      default:
        // network 與其他錯誤：退避後重試。
        this.restart(true, { abort: true });
    }
  }

  // 連續辨識也會自行結束（例如一段時間沒說話、瀏覽器的時間上限）；仍在執行就重新開始。
  handleEnd() {
    this.restart(false);
  }

  restart(failed, { abort = false } = {}) {
    const quick = !this.heard && this.now() - this.startedAt < QUICK_END_MS;
    this.dropCurrent({ abort });
    this.scheduleRestart(failed || quick);
  }

  scheduleRestart(backoff) {
    this.clearRestart();
    if (!this.running || this.paused) return;
    if (!backoff) {
      this.launch();
      return;
    }
    const delay = this.retryDelay;
    this.retryDelay = Math.min(delay * 2, RETRY_MAX_MS);
    this.report("retrying", { message: `語音辨識中斷，${delay / 1000} 秒後重試…` });
    this.restartTimer = this.setTimer(() => {
      this.restartTimer = null;
      this.launch();
    }, delay);
  }

  clearRestart() {
    if (this.restartTimer !== null) this.clearTimer(this.restartTimer);
    this.restartTimer = null;
  }

  dropCurrent({ abort = false } = {}) {
    const recognition = this.recognition;
    this.recognition = null;
    if (!abort || !recognition) return;
    try {
      recognition.abort();
    } catch {
      // 已經結束的實例中斷失敗，不影響之後的辨識。
    }
  }

  // 中斷目前的辨識並取消所有計時器。
  halt() {
    this.session += 1;
    this.checking = false;
    this.cancelInterim();
    this.clearRestart();
    this.dropCurrent({ abort: true });
  }

  // 無法靠重試解決的錯誤：停止並說明原因，由主播排除後再按開始。
  fail(message) {
    this.halt();
    this.running = false;
    this.mode = null;
    this.report("error", { message });
  }

  // 麥克風靜音：立刻停止辨識，排隊中的暫時文字也不送出；取消靜音後 resume。
  pause() {
    if (this.paused) return;
    this.paused = true;
    this.cancelInterim();
    this.clearRestart();
    this.dropCurrent({ abort: true });
    if (this.running && !this.checking) this.report("paused");
  }

  resume() {
    if (!this.paused) return;
    this.paused = false;
    if (!this.running || this.checking) return;
    this.retryDelay = RETRY_INITIAL_MS;
    this.launch();
  }

  stop() {
    const wasRunning = this.running;
    this.halt();
    this.running = false;
    this.mode = null;
    if (wasRunning) this.report("stopped");
  }

  report(kind, extra = {}) {
    const state = kind === "local" || kind === "cloud" ? "listening" : kind;
    this.onStatus({ state, mode: this.mode, message: STATUS_MESSAGES[kind] || "", ...extra });
  }
}

// ===== 送出 =====
// seq 從目前時間（毫秒）開始遞增：主播重新整理頁面後的新 sender 仍比舊的大，觀眾端不會當成晚到的舊訊息丟掉。
export class CaptionSender {
  constructor({ deliver = () => {}, streamId = () => null, now = () => Date.now() } = {}) {
    this.deliver = deliver;
    this.streamId = streamId;
    this.seq = Math.max(0, Math.floor(Number(now()) || 0));
  }

  // 辨識到的文字：暫時文字只送最後 120 字，定稿最多 200 字；沒有文字或未開播時回傳 null。
  caption(text, final) {
    const clean = normalizeCaption(text);
    if (!clean) return null;
    return this.emit(lastCharacters(clean, final ? MAX_CAPTION_LENGTH : MAX_INTERIM_LENGTH), !!final);
  }

  // 清除字幕：final 為 true 的空字串，觀眾頁立即清空。
  clear() {
    return this.emit("", true);
  }

  emit(text, final) {
    const streamId = this.streamId();
    if (typeof streamId !== "string" || !streamId) return null;
    this.seq += 1;
    const payload = { stream_id: streamId, seq: this.seq, text, final };
    this.deliver(payload);
    return payload;
  }
}

// ===== 觀眾端圖層 =====
// 開關偏好：無痕視窗或封鎖網站資料時 localStorage 可能不存在或丟出例外，此時預設開啟、不記住。
export function loadCaptionPreference(storage = () => globalThis.localStorage, key = CAPTION_PREFERENCE_KEY) {
  try {
    return storage()?.getItem(key) !== "off";
  } catch {
    return true;
  }
}

export function storeCaptionPreference(enabled, storage = () => globalThis.localStorage, key = CAPTION_PREFERENCE_KEY) {
  try {
    storage()?.setItem(key, enabled ? "on" : "off");
  } catch {
    // 無法保存只影響下次載入，本頁仍照目前選擇運作。
  }
}

function isCaption(data) {
  return typeof data?.stream_id === "string" && Number.isSafeInteger(data.seq) && data.seq >= 0
    && typeof data.text === "string" && typeof data.final === "boolean";
}

// 只顯示目前這一場的字幕，最多兩行：上一句定稿＋目前的暫時文字。最後一次更新 5 秒後淡出。
export class CaptionOverlay {
  constructor(layer, {
    storage = () => globalThis.localStorage,
    storageKey = CAPTION_PREFERENCE_KEY,
    setTimeout: setTimer = (callback, delay) => globalThis.setTimeout(callback, delay),
    clearTimeout: clearTimer = (id) => globalThis.clearTimeout(id),
  } = {}) {
    this.layer = layer || null;
    this.storage = storage;
    this.storageKey = storageKey;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.enabled = loadCaptionPreference(storage, storageKey);
    this.streamId = null;
    this.fadeTimer = null;
    this.box = null;
    this.reset();
  }

  reset() {
    this.lastSeq = -1;
    this.finalSeq = -1;
    this.finalText = "";
    this.interimText = "";
  }

  // 換場或停播（null）時清除；同一場重複呼叫不影響畫面。
  setStream(streamId) {
    const next = typeof streamId === "string" && streamId ? streamId : null;
    if (next === this.streamId) return;
    this.streamId = next;
    this.clear();
  }

  // 回傳是否更新了畫面；關閉、格式不符、其他場次或晚到的舊訊息不動作。
  show(data) {
    if (!this.enabled || !this.layer || this.streamId === null || !isCaption(data) || data.stream_id !== this.streamId) {
      return false;
    }
    const { seq, text, final } = data;
    if (seq > this.lastSeq) {
      this.lastSeq = seq;
      if (final) {
        // 定稿（空字串代表清除字幕）取代上一句，暫時文字已經被這句取代。
        this.finalText = text;
        this.finalSeq = seq;
        this.interimText = "";
      } else {
        this.interimText = text;
      }
    } else if (final && seq > this.finalSeq) {
      // 晚到的定稿（伺服器以多執行緒處理事件，順序偶爾會換）：只補上定稿那一行，保留較新的暫時文字。
      this.finalText = text;
      this.finalSeq = seq;
    } else {
      return false;
    }
    this.render();
    return true;
  }

  render() {
    if (!this.layer) return;
    const { finalLine, interimLine } = this.lines();
    // 圖層是 aria-live 區域：只有內容真的改變才寫入，暫時文字每 250 ms 更新時不會讓螢幕閱讀器重念同一句定稿。
    for (const [line, text] of [[finalLine, this.finalText], [interimLine, this.interimText]]) {
      if (line.textContent !== text) line.textContent = text;
      if (line.hidden !== !text) line.hidden = !text;
    }
    const showing = this.enabled && !!(this.finalText || this.interimText);
    this.layer.classList.toggle("is-visible", showing);
    this.clearFade();
    if (showing) this.fadeTimer = this.setTimer(() => this.fade(), CAPTION_FADE_MS);
  }

  lines() {
    if (!this.box) {
      // document 在呼叫當下才取得，配合測試替換的假物件。
      const doc = this.layer.ownerDocument || globalThis.document;
      const box = doc.createElement("div");
      box.className = "caption-box";
      const finalLine = doc.createElement("span");
      finalLine.className = "caption-line caption-final";
      const interimLine = doc.createElement("span");
      interimLine.className = "caption-line caption-interim";
      // 暫時文字一直在變，不讓螢幕閱讀器反覆朗讀；定稿那一行由圖層的 aria-live 念出。
      interimLine.setAttribute("aria-hidden", "true");
      box.append(finalLine, interimLine);
      this.layer.replaceChildren(box);
      this.box = box;
      this.finalLine = finalLine;
      this.interimLine = interimLine;
    }
    return { finalLine: this.finalLine, interimLine: this.interimLine };
  }

  // 淡出：拿掉 is-visible 由 CSS 漸變；文字留到下一次更新才換，所以淡出時看得到原本的字，之後的新字幕不帶舊的定稿。
  fade() {
    this.fadeTimer = null;
    this.layer?.classList.toggle("is-visible", false);
    this.finalText = "";
    this.interimText = "";
  }

  clearFade() {
    if (this.fadeTimer !== null) this.clearTimer(this.fadeTimer);
    this.fadeTimer = null;
  }

  // 停播、換場、斷線、離開頁面或觀眾關閉字幕時，立即清掉畫面與計時器。
  clear() {
    this.reset();
    this.clearFade();
    if (this.box) this.render();
    else this.layer?.classList.toggle("is-visible", false);
  }

  setEnabled(enabled) {
    this.enabled = !!enabled;
    storeCaptionPreference(this.enabled, this.storage, this.storageKey);
    if (!this.enabled) this.clear();
  }
}

// ===== 主播頁 =====
// 「字幕」區塊：開始／停止、語言、狀態、預覽與清除字幕。broadcast.js 每次更新按鈕時呼叫 sync，告知直播與麥克風狀態。
export class StudioCaptions {
  constructor(elements, { support = captionSupport(globalThis), recognizer = {}, now = () => Date.now() } = {}) {
    this.elements = elements;
    this.support = support;
    this.socket = null;
    // 自己正在直播（已取得開播確認）而且網站連線正常時才有值。
    this.streamId = null;
    this.micEnabled = true;
    this.previewText = "";
    this.sendError = "";
    this.status = null;
    // 這一場送過字幕、還沒清除；停止時才需要送出清除。
    this.dirty = false;
    // 歌詞字幕（lyrics.js）：顯示中的那一行；有歌詞時語音字幕暫停送出。
    this.lyric = null;
    this.lyricResult = null;
    this.lyricListeners = new Set();
    this.sender = new CaptionSender({ deliver: (payload) => this.deliver(payload), streamId: () => this.streamId, now });
    this.recognizer = support?.supported ? new CaptionRecognizer({
      ...recognizer,
      Recognition: support.Recognition,
      lang: elements.lang?.value,
      onText: (text, final) => this.handleText(text, final),
      onStatus: (status) => {
        this.status = status;
        this.render();
      },
    }) : null;
    elements.start?.addEventListener("click", () => { void this.toggle(); });
    elements.lang?.addEventListener("change", () => { void this.recognizer?.setLang(elements.lang.value); });
    elements.clear?.addEventListener("click", () => this.clearCaption());
    this.render();
  }

  // 停播、換場或斷線時停止並清除（清除用的是剛結束的那一場）；麥克風靜音時暫停辨識。
  sync({ socket = null, streamId = null, micEnabled = true } = {}) {
    this.socket = socket;
    const next = typeof streamId === "string" && streamId && socket?.connected ? streamId : null;
    if (this.streamId !== null && next !== this.streamId) this.stop();
    this.streamId = next;
    this.micEnabled = micEnabled !== false;
    if (this.recognizer) {
      if (this.micEnabled) this.recognizer.resume();
      else this.recognizer.pause();
    }
    this.render();
    this.notifyLyric();
  }

  // ===== 歌詞字幕 =====
  // 與語音字幕共用同一個 sender：seq 才會一路遞增，觀眾端不會把其中一邊當成晚到的舊訊息。
  subscribeLyric(listener) {
    this.lyricListeners.add(listener);
    listener({ live: this.streamId !== null, lyric: this.lyric });
  }

  notifyLyric() {
    for (const listener of this.lyricListeners) listener({ live: this.streamId !== null, lyric: this.lyric });
  }

  // 送出一行歌詞；回傳是否送出。伺服器的回應交給 onResult（{ ok, code, error }）。
  sendLyric(text, onResult = () => {}) {
    const clean = normalizeCaption(text);
    if (!clean || this.streamId === null || !this.socket?.connected) return false;
    this.lyric = clean;
    this.lyricResult = onResult;
    const payload = this.sender.emit(lastCharacters(clean, MAX_CAPTION_LENGTH), true);
    this.lyricResult = null;
    this.previewText = payload?.text ?? "";
    this.render();
    return !!payload;
  }

  // 清除歌詞；語音字幕從下一次辨識結果開始恢復送出。
  clearLyric() {
    if (this.lyric === null) return false;
    this.lyric = null;
    if (this.streamId !== null) this.sender.clear();
    this.dirty = false;
    this.previewText = "";
    this.render();
    this.notifyLyric();
    return true;
  }

  async toggle() {
    if (this.recognizer?.running) {
      // 只停語音辨識：正在顯示的歌詞不受影響。
      this.stop({ keepLyric: true });
      return;
    }
    await this.start();
  }

  async start() {
    if (!this.recognizer || this.streamId === null || this.recognizer.running) return;
    this.sendError = "";
    this.status = null;
    await this.recognizer.start();
  }

  // 停止辨識；這一場送過字幕時送出清除，觀眾頁立即清空。也是離開頁面（pagehide）時的掛勾。
  stop({ keepLyric = false } = {}) {
    this.recognizer?.stop();
    if (keepLyric && this.lyric !== null) {
      this.sendError = "";
      this.render();
      return;
    }
    this.lyric = null;
    if (this.dirty) this.sender.clear();
    this.dirty = false;
    this.previewText = "";
    this.sendError = "";
    this.render();
  }

  clearCaption() {
    if (this.streamId === null) return;
    this.lyric = null;
    this.sender.clear();
    this.dirty = false;
    this.previewText = "";
    this.render();
    this.notifyLyric();
  }

  handleText(text, final) {
    // 歌詞優先：顯示中不送語音辨識的文字。
    if (this.lyric !== null) return;
    const payload = this.sender.caption(text, final);
    if (!payload) return;
    this.previewText = payload.text;
    this.render();
  }

  deliver(payload) {
    const socket = this.socket;
    if (!socket?.connected || typeof socket.timeout !== "function") return;
    this.dirty = payload.text !== "";
    const lyricResult = this.lyricResult;
    socket.timeout(CAPTION_ACK_TIMEOUT_MS).emit("caption:send", payload, (error, response) => {
      if (lyricResult) {
        lyricResult(error
          ? { ok: false, error: "伺服器沒有確認歌詞，請檢查網路連線。" }
          : { ok: response?.ok === true, code: response?.code, error: typeof response?.error === "string" ? response.error : "" });
        return;
      }
      // 換場或停止後才到的回應（包含停播時送出的清除）不改畫面。
      if (payload.stream_id !== this.streamId || !this.recognizer?.running) return;
      if (error) this.sendError = "伺服器沒有確認字幕，請檢查網路連線。";
      else if (!response?.ok) this.sendError = typeof response?.error === "string" && response.error ? response.error : "字幕未能送出。";
      else this.sendError = "";
      this.render();
    });
  }

  statusText() {
    if (!this.recognizer) return this.support?.reason || UNSUPPORTED_MESSAGE;
    const running = this.recognizer.running;
    if (running && this.lyric !== null) return "歌詞顯示中，語音字幕暫停送出；清除歌詞後恢復。";
    if (running && this.sendError) return this.sendError;
    if (this.status && (running || this.status.state === "error")) return this.status.message;
    return this.streamId !== null ? "按「開始字幕」後開始辨識，觀眾頁會即時顯示字幕。" : "開播後才能開始字幕。";
  }

  render() {
    const { start, status, preview, clear } = this.elements;
    const running = !!this.recognizer?.running;
    const live = this.streamId !== null;
    if (start) {
      start.disabled = !this.recognizer || (!running && !live);
      start.textContent = running ? "停止字幕" : "開始字幕";
      start.setAttribute("aria-pressed", String(running));
    }
    if (clear) clear.disabled = !live;
    // 狀態是 aria-live 區域：內容有變才寫入，避免每次更新按鈕都重複朗讀。
    const message = this.statusText();
    if (status && status.textContent !== message) status.textContent = message;
    if (preview && preview.textContent !== this.previewText) preview.textContent = this.previewText;
  }
}

// ===== 頁面掛勾 =====
function bindOverlayToggle(overlay, button) {
  const render = () => {
    // 只有圖示的控制列按鈕：文字寫進按鈕內的隱藏文字 .control-label（PREMIUM-PLAYER.md），沒有時寫進按鈕本身。
    (button.querySelector?.(".control-label") || button).textContent = overlay.enabled ? "字幕：開" : "字幕：關";
    button.setAttribute("aria-pressed", String(overlay.enabled));
  };
  button.addEventListener("click", () => {
    overlay.setEnabled(!overlay.enabled);
    render();
  });
  render();
}

// 觀看頁有字幕圖層、主播頁有字幕區塊時建立對應的物件，回傳給頁面程式使用的掛勾；其他頁面回傳 null。
export function initCaptionPage(doc = globalThis.document, { overlay = {}, studio = {} } = {}) {
  if (typeof doc?.getElementById !== "function") return null;
  let viewer = null;
  let host = null;
  const layer = doc.getElementById("caption-layer");
  if (layer) {
    viewer = new CaptionOverlay(layer, overlay);
    const toggle = doc.getElementById("caption-toggle");
    if (toggle) bindOverlayToggle(viewer, toggle);
  }
  if (doc.getElementById("caption-panel")) {
    host = new StudioCaptions({
      start: doc.getElementById("caption-start"),
      lang: doc.getElementById("caption-lang"),
      status: doc.getElementById("caption-status"),
      preview: doc.getElementById("caption-preview"),
      clear: doc.getElementById("caption-clear"),
    }, studio);
  }
  if (!viewer && !host) return null;
  return Object.freeze({
    // 觀看頁（watch.js）：caption:show、換場或停播（setStream）、離開頁面（clear）。
    show: (data) => viewer?.show(data) ?? false,
    setStream: (streamId) => { viewer?.setStream(streamId); },
    clear: () => { viewer?.clear(); },
    // 主播頁（broadcast.js）：每次更新按鈕時 sync；離開頁面時在停播之前 stop。
    sync: (state) => { host?.sync(state); },
    stop: () => { host?.stop(); },
    // 歌詞字幕（lyrics.js）；觀看頁沒有。
    lyrics: host ? Object.freeze({
      send: (text, onResult) => host.sendLyric(text, onResult),
      clear: () => host.clearLyric(),
      subscribe: (listener) => host.subscribeLyric(listener),
    }) : null,
  });
}

// 瀏覽器載入時建立掛勾；測試在 Node import 時沒有 document，不做任何事。
const pageHooks = initCaptionPage(globalThis.document);
if (pageHooks) globalThis.StreamTogetherCaptions = pageHooks;
