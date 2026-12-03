// 影音共用工具：每個 PeerSession 只服務一位觀眾，不共用 ICE 等待佇列。
async function fetchIce() {
  const response = await fetch("/api/ice", { cache: "no-store" });
  if (!response.ok) throw new Error("無法讀取影音網路設定，請重新整理。");
  const configuration = await response.json();
  if (!Array.isArray(configuration.iceServers)) throw new Error("影音網路設定格式不正確。");
  return configuration;
}

const ICE_REFRESH_RETRY_MS = 60_000;

export function hasTurn(configuration) {
  return (configuration?.iceServers || []).some((server) => (
    [].concat(server?.urls ?? []).some((url) => typeof url === "string" && /^turns?:/.test(url))
  ));
}

// 測試用：網址加 ?relay=1 時，這一頁只走 TURN（不影響其他人）；沒有 TURN 時忽略，避免完全連不上。
function applyRelayTest(configuration) {
  const requested = new URLSearchParams(globalThis.location?.search || "").get("relay") === "1";
  if (requested && hasTurn(configuration)) configuration.iceTransportPolicy = "relay";
  return configuration;
}

// TURN 帳密有期限：過一半就換新的，直接更新同一個物件，之後建立的連線都用新帳密；已建立的連線不受影響。
function scheduleIceRefresh(configuration) {
  const ttl = Number(configuration.credentialTtl);
  if (!Number.isFinite(ttl) || ttl <= 0) return;
  const refresh = async () => {
    let delay = ICE_REFRESH_RETRY_MS;
    try {
      const next = await fetchIce();
      configuration.iceServers = next.iceServers;
      if (Number(next.credentialTtl) > 0) delay = Number(next.credentialTtl) * 500;
    } catch {
      // 暫時讀不到就用舊的，稍後再試。
    }
    setTimeout(refresh, delay);
  };
  setTimeout(refresh, ttl * 500);
}

export async function loadIce() {
  const configuration = applyRelayTest(await fetchIce());
  scheduleIceRefresh(configuration);
  return configuration;
}

export function request(socket, event, payload) {
  return new Promise((resolve, reject) => {
    if (!socket.connected) return reject(new Error("網站連線已中斷，請等待重新連線。"));
    socket.timeout(7000).emit(event, payload, (error, response) => {
      if (error) {
        const timeout = new Error("伺服器未確認影音操作，請重新連線後再試。");
        timeout.code = "ACK_TIMEOUT";
        reject(timeout);
      } else if (!response?.ok) {
        // 附上伺服器的錯誤代碼與完整回應（例如送禮失敗時的目前餘額）；原有呼叫端只讀 message。
        const failure = new Error(response?.error || "影音操作未能完成。");
        failure.code = response?.code;
        failure.response = response;
        reject(failure);
      } else {
        resolve(response);
      }
    });
  });
}

export function stopTracks(stream) {
  for (const track of stream?.getTracks() || []) {
    track.onended = null;
    track.stop();
  }
}

export function mediaErrorMessage(error) {
  const messages = {
    NotAllowedError: "攝影機或麥克風權限被拒絕；請在 Chrome 網站權限允許後再試。",
    NotFoundError: "找不到攝影機或麥克風，請確認裝置已連接。",
    NotReadableError: "無法讀取攝影機或麥克風；請關閉可能占用裝置的其他軟體。",
    OverconstrainedError: "目前裝置不支援要求的影音設定。",
    SecurityError: "此頁面無法存取影音裝置，請使用 localhost 或 HTTPS。",
    AbortError: "影音裝置啟動中斷，請重新嘗試。",
  };
  return messages[error?.name] || error?.message || "影音連線失敗，請重新嘗試。";
}

// ===== 主播擷取設定 =====
// 720p／30fps 兼顧畫質與網狀架構的上傳負擔；ideal 只是盡量符合，不會因鏡頭不支援而失敗。
// frameRate.max 避免鏡頭給 60fps，讓每位觀眾各一份的編碼工作量加倍。
export const PREFERRED_MEDIA_CONSTRAINTS = {
  video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30, max: 30 } },
  audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
};
export const FALLBACK_MEDIA_CONSTRAINTS = { video: true, audio: true };
// 只有「裝置無法套用設定」類錯誤才退回瀏覽器預設；拒絕權限或找不到裝置時重試也沒有用。
const FALLBACK_ERRORS = new Set(["OverconstrainedError", "NotReadableError"]);

// audio（演出模式，performance.js）：{ preferred, fallback } 取代預設的聲音設定；沒給時與原本相同。
// video（直播延遲模式，latency-mode.js，#80）：取代預設的影像條件；沒給時與原本相同。退回瀏覽器預設時不帶。
export async function captureMedia(mediaDevices, { isCancelled = () => false, audio = null, video = null } = {}) {
  const base = video ? { ...PREFERRED_MEDIA_CONSTRAINTS, video } : PREFERRED_MEDIA_CONSTRAINTS;
  const preferred = audio ? { ...base, audio: audio.preferred } : base;
  const fallback = audio ? { ...FALLBACK_MEDIA_CONSTRAINTS, audio: audio.fallback } : FALLBACK_MEDIA_CONSTRAINTS;
  try {
    return { stream: await mediaDevices.getUserMedia(preferred), fallback: false };
  } catch (failure) {
    // 使用者已按停止時不再重試，交回呼叫端依原本流程清理。
    if (isCancelled() || !FALLBACK_ERRORS.has(failure?.name)) throw failure;
    return { stream: await mediaDevices.getUserMedia(fallback), fallback: true };
  }
}

// ===== 每位觀眾的影像位元率上限 =====
// 網狀架構下主播為每位觀眾各上傳一份；以總預算平分，觀眾越多每份上限越低，避免上傳排隊拉長延遲。
export const VIDEO_UPLOAD_BUDGET_BPS = 6_000_000;
export const VIDEO_MAX_BITRATE_BPS = 2_500_000;
export const VIDEO_MIN_BITRATE_BPS = 500_000;
// 頻寬不足時先降解析度、保持影格率，畫面動作較順，也較不會累積編碼佇列。
export const DEGRADATION_PREFERENCE = "maintain-framerate";
// 分享螢幕時相反：頻寬不足時先降影格率、保留解析度，讓文字維持清楚。切回鏡頭後改回上面的低延遲設定。
export const SCREEN_DEGRADATION_PREFERENCE = "maintain-resolution";

export function videoBitrateForViewers(count) {
  const viewers = Math.max(1, Math.floor(Number(count) || 0));
  const share = Math.floor(VIDEO_UPLOAD_BUDGET_BPS / viewers);
  return Math.min(VIDEO_MAX_BITRATE_BPS, Math.max(VIDEO_MIN_BITRATE_BPS, share));
}

// 觀眾自選較低畫質時才帶 scale（> 1）；沒帶時把先前縮小過的 encoding 還原成 1，
// 從沒縮小過的 sender 完全不寫這個欄位，維持原本只設位元率的行為。
function applyScale(encoding, scale) {
  if (scale !== undefined) encoding.scaleResolutionDownBy = scale;
  else if (Number.isFinite(encoding.scaleResolutionDownBy) && encoding.scaleResolutionDownBy !== 1) encoding.scaleResolutionDownBy = 1;
}

// 有些瀏覽器接受 setParameters 卻忽略縮小倍率；讀回來不是要求的值就當作不支援，由頁面改回「自動」。
function scaleApplied(sender, scale) {
  if (scale === undefined) return true;
  try {
    const encodings = sender.getParameters()?.encodings;
    return !!encodings?.length && encodings.every((encoding) => (
      Number.isFinite(encoding.scaleResolutionDownBy) && Math.abs(encoding.scaleResolutionDownBy - scale) < 0.01
    ));
  } catch {
    return false;
  }
}

async function applySenderLimit(sender, maxBitrate, degradationPreference, scale) {
  // 第一輪同時設定上限與 degradationPreference；瀏覽器拒絕時第二輪只設定位元率上限（與縮小倍率）。
  for (const withPreference of [true, false]) {
    try {
      // 每次 setParameters 前都要重新 getParameters，取得新的 transactionId。
      const parameters = sender.getParameters();
      if (!parameters?.encodings?.length) return false;
      for (const encoding of parameters.encodings) {
        encoding.maxBitrate = maxBitrate;
        applyScale(encoding, scale);
      }
      if (withPreference && degradationPreference) parameters.degradationPreference = degradationPreference;
      await sender.setParameters(parameters);
      return scaleApplied(sender, scale);
    } catch {
      // 繼續下一輪；兩輪都失敗時回傳 false，由頁面顯示「未套用」或把該觀眾改回「自動」。
    }
  }
  return false;
}

// ===== 觀眾端播放緩衝 =====
// jitterBufferTarget 是給瀏覽器的提示（毫秒）。Chrome 視為最小緩衝，設 0 代表不額外加緩衝；
// 實際緩衝仍會依網路抖動自動調整。不支援的瀏覽器維持預設。
export function preferLowLatencyPlayback(receiver) {
  if (!receiver || !("jitterBufferTarget" in receiver)) return false;
  try {
    receiver.jitterBufferTarget = 0;
    return true;
  } catch {
    return false;
  }
}

// ===== 低延遲播放：影音不強制對齊 =====
// 接收端會把同一個 stream 的影像與聲音對齊（lip sync）：哪一邊比較快，就讓它等另一邊。實測（Chrome 假鏡頭）
// 影像常為了等聲音多停 40～60 ms。把 offer 裡聲音的 msid 改成「不屬於任何 stream」（a=msid:- 軌道 id），
// 兩者就各自用最快的速度播放。影像仍在原本的 stream；聲音軌由觀看頁加進同一個 <video>。
// 只改這一份 SDP 的文字，沒有聲音區段或已經是「-」時回傳原本的物件。
export function withoutAudioSync(description) {
  if (!description || typeof description.sdp !== "string") return description;
  let changed = false;
  const sdp = description.sdp.split(/(?=\r?\nm=)/).map((section) => {
    if (!/^\r?\nm=audio /.test(section)) return section;
    const next = section
      .replace(/^a=msid:(\S+) (\S+)/gm, (line, stream, track) => (stream === "-" ? line : `a=msid:- ${track}`))
      .replace(/^(a=ssrc:\d+ msid:)(\S+) /gm, (line, prefix, stream) => (stream === "-" ? line : `${prefix}- `));
    if (next !== section) changed = true;
    return next;
  }).join("");
  return changed ? { type: description.type, sdp } : description;
}

// ===== 觀眾端連線數據 =====
function finite(value) {
  return Number.isFinite(value) ? value : null;
}

function inboundSnapshot(stat) {
  if (!stat) return null;
  return {
    timestamp: finite(stat.timestamp),
    bytesReceived: finite(stat.bytesReceived),
    framesDecoded: finite(stat.framesDecoded),
    jitterBufferDelay: finite(stat.jitterBufferDelay),
    jitterBufferEmittedCount: finite(stat.jitterBufferEmittedCount),
  };
}

// 兩次取樣的每秒變化量；時間沒有前進或計數器重設（例如換了新的串流）時回傳 null。
function ratePerSecond(current, before, field) {
  if (!current || !before) return null;
  if ([current.timestamp, before.timestamp, current[field], before[field]].includes(null)) return null;
  const elapsed = current.timestamp - before.timestamp;
  const delta = current[field] - before[field];
  if (!(elapsed > 0) || !(delta >= 0)) return null;
  return delta / (elapsed / 1000);
}

// 本期平均每個影格／音訊樣本在 jitter buffer 停留多久；第一筆或本期沒有新輸出時改用累計平均。
function bufferMilliseconds(current, before) {
  if (!current || current.jitterBufferDelay === null || current.jitterBufferEmittedCount === null) return null;
  const usable = before && before.jitterBufferDelay !== null && before.jitterBufferEmittedCount !== null;
  const emitted = usable ? current.jitterBufferEmittedCount - before.jitterBufferEmittedCount : 0;
  const delay = usable ? current.jitterBufferDelay - before.jitterBufferDelay : 0;
  if (emitted > 0 && delay >= 0) return (delay / emitted) * 1000;
  return current.jitterBufferEmittedCount > 0 ? (current.jitterBufferDelay / current.jitterBufferEmittedCount) * 1000 : null;
}

function selectedPair(report, transport, pairs) {
  const fromTransport = transport?.selectedCandidatePairId ? report.get(transport.selectedCandidatePairId) : null;
  // Chrome／Safari 提供 transport.selectedCandidatePairId；Firefox 以 candidate-pair.selected 標示。
  return fromTransport || pairs.find((pair) => pair.selected)
    || pairs.find((pair) => pair.nominated && pair.state === "succeeded") || null;
}

// 目前實際使用的 candidate pair；還沒有選定時回傳 null。
export function selectedCandidatePair(report) {
  const pairs = [];
  let transport = null;
  for (const stat of report?.values?.() || []) {
    if (stat.type === "transport") transport ||= stat;
    else if (stat.type === "candidate-pair") pairs.push(stat);
  }
  return report ? selectedPair(report, transport, pairs) : null;
}

// ===== 連線路徑（#124）=====
// 目前選到的 candidate pair → 給人看的分類（觀看頁「詳細統計資料」、主播「連線數據」）：
// - host 是裝置自己的位址（本機位址）；srflx 是經 NAT 對外的位址（公開位址）；prflx 依位址判斷（區網位址算本機位址）。
// - relay 是經 TURN 伺服器轉送；這一端用 relay 時，relayProtocol 是這一端連到 TURN 的方式（UDP／TCP／TLS）。
export const PATH_LABELS = Object.freeze({
  local: "直連（本機位址）", public: "直連（公開位址）", direct: "直連",
  "relay-udp": "TURN 中繼（UDP）", "relay-tcp": "TURN 中繼（TCP）", "relay-tls": "TURN 中繼（TLS）", relay: "TURN 中繼",
});

/** 區網、本機或 mDNS 位址回傳 true，公開位址回傳 false，看不出來時回傳 null。 */
export function privateAddress(address) {
  if (typeof address !== "string" || !address) return null;
  const value = address.toLowerCase();
  if (value.endsWith(".local")) return true;
  const v4 = value.match(/^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  if (value.includes(":")) return value === "::1" || /^(fe[89ab]|fc|fd)/.test(value);
  return null;
}

function publicCandidate(candidate) {
  const type = candidate?.candidateType;
  if (type === "srflx") return true;
  if (type === "host") return false;
  if (type === "prflx") {
    const local = privateAddress(candidate.address ?? candidate.ip);
    return local === null ? null : !local;
  }
  return null;
}

/** 兩端的 candidate → local／public／direct／relay-udp／relay-tcp／relay-tls／relay／unknown。 */
export function pathCode(local, remote) {
  if (local?.candidateType === "relay") {
    const protocol = String(local.relayProtocol || "").toLowerCase();
    return ["udp", "tcp", "tls"].includes(protocol) ? `relay-${protocol}` : "relay";
  }
  // 對方經 TURN：看不到對方連到 TURN 的方式。
  if (remote?.candidateType === "relay") return "relay";
  if (!local?.candidateType || !remote?.candidateType) return "unknown";
  const flags = [publicCandidate(local), publicCandidate(remote)];
  if (flags.includes(true)) return "public";
  if (flags.every((flag) => flag === false)) return "local";
  return "direct";
}

/** getStats 報告 → { code, rttMs }；還沒有選定的 candidate pair 時是 unknown。 */
export function readPath(report) {
  const pair = report ? selectedCandidatePair(report) : null;
  if (!pair) return { code: "unknown", rttMs: null };
  const local = pair.localCandidateId ? report.get(pair.localCandidateId) : null;
  const remote = pair.remoteCandidateId ? report.get(pair.remoteCandidateId) : null;
  const rtt = Number.isFinite(pair.currentRoundTripTime) ? pair.currentRoundTripTime * 1000 : null;
  return { code: pathCode(local, remote), rttMs: rtt };
}

/** 「直連（公開位址）・來回 12 ms」；不知道路徑時是「—」。 */
export function pathText(code, rttMs = null) {
  const label = PATH_LABELS[code];
  if (!label) return "—";
  return Number.isFinite(rttMs) ? `${label}・來回 ${Math.round(rttMs)} ms` : label;
}

export function isRelayPath(code) {
  return typeof code === "string" && code.startsWith("relay");
}

export function readPlaybackStats(report, previous = null) {
  const inbound = { video: null, audio: null };
  const pairs = [];
  let transport = null;
  for (const stat of report?.values?.() || []) {
    const kind = stat.kind || stat.mediaType;
    // 每位觀眾只接收一條影像與一條聲音，同類型取第一筆即可。
    if (stat.type === "inbound-rtp" && (kind === "video" || kind === "audio")) inbound[kind] ||= stat;
    else if (stat.type === "transport") transport ||= stat;
    else if (stat.type === "candidate-pair") pairs.push(stat);
  }
  const sample = { video: inboundSnapshot(inbound.video), audio: inboundSnapshot(inbound.audio) };

  const videoStat = inbound.video;
  const width = finite(videoStat?.frameWidth);
  const height = finite(videoStat?.frameHeight);
  const fps = finite(videoStat?.framesPerSecond) ?? ratePerSecond(sample.video, previous?.video, "framesDecoded");

  // 每條串流都有可比較的前一筆才計算總和；只缺一條時寧可不顯示，避免只算到聲音而低估。
  const receiving = ["video", "audio"].filter((kind) => sample[kind]);
  const rates = receiving.map((kind) => ratePerSecond(sample[kind], previous?.[kind], "bytesReceived"));
  const bitrateBps = receiving.length && rates.every((rate) => rate !== null)
    ? rates.reduce((total, rate) => total + rate, 0) * 8 : null;

  // 影音同步時兩邊的播放時間會對齊，因此取較大的緩衝代表實際播放等待時間。
  const buffers = ["video", "audio"].map((kind) => bufferMilliseconds(sample[kind], previous?.[kind]))
    .filter((value) => value !== null);
  const bufferMs = buffers.length ? Math.max(...buffers) : null;

  const pair = selectedPair(report, transport, pairs);
  const roundTrip = finite(pair?.currentRoundTripTime);
  const rttMs = roundTrip === null ? null : roundTrip * 1000;
  const latencyMs = rttMs !== null && bufferMs !== null ? rttMs / 2 + bufferMs : null;

  let route = null;
  if (pair) {
    const local = pair.localCandidateId ? report.get(pair.localCandidateId) : null;
    const remote = pair.remoteCandidateId ? report.get(pair.remoteCandidateId) : null;
    route = {
      // 任一端使用 relay candidate，媒體就經過 TURN 伺服器轉送。
      relay: local?.candidateType === "relay" || remote?.candidateType === "relay",
      local: local?.candidateType || null,
      remote: remote?.candidateType || null,
      protocol: local?.protocol || remote?.protocol || null,
    };
  }
  return { sample, view: { latencyMs, rttMs, bufferMs, width, height, fps, bitrateBps, route } };
}

export const STAT_PLACEHOLDER = "—";

export function formatBitrate(bps) {
  if (!Number.isFinite(bps)) return STAT_PLACEHOLDER;
  return bps < 1_000_000 ? `${Math.round(bps / 1000)} kbps` : `${(bps / 1_000_000).toFixed(2)} Mbps`;
}

export function formatPlaybackStats(view) {
  const empty = STAT_PLACEHOLDER;
  if (!view) return { latency: empty, resolution: empty, fps: empty, bitrate: empty, route: empty };
  const ms = (value) => Math.round(value);
  let latency = empty;
  if (view.latencyMs !== null) {
    latency = `約 ${ms(view.latencyMs)} ms（RTT/2 ${ms(view.rttMs / 2)}＋緩衝 ${ms(view.bufferMs)}）`;
  } else if (view.bufferMs !== null) {
    latency = `${empty}（緩衝 ${ms(view.bufferMs)} ms，尚無 RTT）`;
  } else if (view.rttMs !== null) {
    latency = `${empty}（RTT/2 ${ms(view.rttMs / 2)} ms，尚無緩衝資料）`;
  }
  let route = empty;
  if (view.route) {
    const pairText = `${view.route.local || "?"}↔${view.route.remote || "?"}`;
    const protocol = view.route.protocol ? `，${view.route.protocol.toUpperCase()}` : "";
    route = `${view.route.relay ? "TURN 中繼" : "直連"}（${pairText}${protocol}）`;
  }
  return {
    latency,
    resolution: view.width && view.height ? `${view.width}×${view.height}` : empty,
    fps: view.fps === null ? empty : `${Math.round(view.fps)} fps`,
    bitrate: formatBitrate(view.bitrateBps),
    route,
  };
}

// ===== 表情反應 =====
// 代號與伺服器 webrtc.py 的 REACTION_CODES 一致；伺服器只轉發代號，emoji 由這裡對照。
export const REACTIONS = Object.freeze({ heart: "❤️", laugh: "😂", clap: "👏", wow: "😮" });
// 與 media.css 的動畫長度一致；用計時器移除，減少動態效果時（沒有動畫事件）也能清掉。
export const REACTION_DURATION_MS = 2000;
// 同時顯示的上限；很多人一起按時直接丟掉新的，不替換舊的，避免 DOM 反覆變動造成卡頓。
export const MAX_ACTIVE_REACTIONS = 20;

export class ReactionLayer {
  constructor(container, { random = Math.random, limit = MAX_ACTIVE_REACTIONS } = {}) {
    this.container = container;
    this.random = random;
    this.limit = limit;
    this.active = new Map();
  }

  // 回傳是否真的顯示；未知代號（含 __proto__ 等原型鍵）或已達上限時不動作。
  show(code) {
    if (typeof code !== "string" || !Object.hasOwn(REACTIONS, code)) return false;
    if (!this.container || this.active.size >= this.limit) return false;
    // document／setTimeout 在呼叫當下才取得，配合測試替換的假物件。
    const element = globalThis.document.createElement("span");
    element.className = "reaction";
    element.textContent = REACTIONS[code];
    // 水平位置隨機落在 10%～90%，避免全部疊在同一處。
    element.style.left = `${(10 + this.random() * 80).toFixed(1)}%`;
    this.container.append(element);
    const timer = globalThis.setTimeout(() => this.remove(element), REACTION_DURATION_MS);
    this.active.set(element, timer);
    return true;
  }

  remove(element) {
    if (!this.active.has(element)) return;
    globalThis.clearTimeout(this.active.get(element));
    this.active.delete(element);
    element.remove();
  }

  // 停播或斷線時立即清掉殘留動畫及計時器。
  clear() {
    for (const element of [...this.active.keys()]) this.remove(element);
  }
}

export class PeerSession {
  constructor(configuration, { onIce, onState, onTrack, PeerConnection = globalThis.RTCPeerConnection } = {}) {
    this.pc = new PeerConnection(configuration);
    this.closed = false;
    // addTrack 建立的 sender，依 kind 記住；換濾鏡或混音時以 replaceTrack 替換，不重新協商。
    this.senders = new Map();
    this.pendingCandidates = [];
    // 加入失敗而略過的 remote ICE candidate 數（#21）；只供測試與除錯讀取，不影響協商流程。
    this.candidateFailures = 0;
    this.operations = Promise.resolve();
    this.pc.onicecandidate = ({ candidate }) => {
      if (!this.closed) onIce?.(candidate ? candidate.toJSON() : null);
    };
    this.pc.onconnectionstatechange = () => {
      if (!this.closed) onState?.(this.pc.connectionState);
    };
    this.pc.ontrack = (event) => { if (!this.closed) onTrack?.(event); };
  }

  enqueue(operation) {
    const result = this.operations.then(() => this.closed ? null : operation());
    this.operations = result.catch(() => {});
    return result;
  }

  // tracks 預設為 stream 的全部 tracks；主播開濾鏡或背景音樂時改傳目前實際送出的軌道。
  addLocalStream(stream, tracks = stream.getTracks()) {
    if (this.closed) return;
    for (const track of tracks) {
      const sender = this.pc.addTrack(track, stream);
      if (sender && track?.kind && !this.senders.has(track.kind)) this.senders.set(track.kind, sender);
    }
  }

  // 換掉同一類型 sender 送出的軌道；成功回傳 true。已關閉、瀏覽器不支援或替換失敗時回傳 false，不拋錯。
  // replaceTrack 不需要重新交換 SDP，觀眾端的連線與 <video> 都不會中斷。
  async replaceTrack(kind, track) {
    const sender = this.senders.get(kind);
    if (this.closed || !sender) return false;
    // 已經在送這條軌道（例如替換失敗後改回原始）時不需要再換。
    if (sender.track === track) return true;
    if (typeof sender.replaceTrack !== "function") return false;
    try {
      await sender.replaceTrack(track);
      return !this.closed;
    } catch {
      return false;
    }
  }

  // 加入一個 remote ICE candidate（#21）：單一 candidate 失敗只略過並計數，不拋錯，其餘 candidate 與協商照常進行；
  // 連線真的建立不起來時，仍由 connectionState 的 failed／逾時流程處理。這是防禦性修正，真實環境的觸發條件尚未實測。
  // 已關閉時不加入；關閉途中的失敗是關閉造成的，不計數。
  async addRemoteCandidate(candidate) {
    if (this.closed) return false;
    try {
      await this.pc.addIceCandidate(candidate);
      return true;
    } catch {
      if (!this.closed) this.candidateFailures += 1;
      return false;
    }
  }

  // setRemoteDescription 本身的錯誤照舊拋出；暫存的 candidate 經 addRemoteCandidate 逐一加入。
  async setRemote(description) {
    await this.pc.setRemoteDescription(description);
    if (this.closed) return;
    for (const candidate of this.pendingCandidates.splice(0)) {
      if (this.closed) return;
      await this.addRemoteCandidate(candidate);
    }
  }

  createOffer() {
    return this.enqueue(async () => {
      const offer = await this.pc.createOffer();
      if (this.closed) return null;
      await this.pc.setLocalDescription(offer);
      return this.closed ? null : { type: this.pc.localDescription.type, sdp: this.pc.localDescription.sdp };
    });
  }

  answerOffer(description) {
    return this.enqueue(async () => {
      await this.setRemote(description);
      if (this.closed) return null;
      const answer = await this.pc.createAnswer();
      if (this.closed) return null;
      await this.pc.setLocalDescription(answer);
      return this.closed ? null : { type: this.pc.localDescription.type, sdp: this.pc.localDescription.sdp };
    });
  }

  applyAnswer(description) {
    return this.enqueue(() => this.setRemote(description));
  }

  // ICE restart（#22）：主播網路換了（例如 Wi-Fi 重新連上、IP 改變）時，對同一位觀眾重新收集 candidate。
  // 排在 SDP 佇列中；回傳新的 offer，由頁面用同一個 connection_id 送出。已關閉時回傳 null。
  restartIce() {
    return this.enqueue(async () => {
      try {
        this.pc.restartIce?.();
      } catch {
        // 不支援 restartIce 的瀏覽器改用 createOffer 的 iceRestart 選項。
      }
      const offer = await this.pc.createOffer({ iceRestart: true });
      if (this.closed) return null;
      await this.pc.setLocalDescription(offer);
      return this.closed ? null : { type: this.pc.localDescription.type, sdp: this.pc.localDescription.sdp };
    });
  }

  // 排在 SDP 佇列之後執行：setLocalDescription 完成後 encodings 才確定，
  // 也避免同一個 sender 的多次 setParameters 互相覆蓋 transactionId。
  // scaleResolutionDownBy 只在觀眾自選較低畫質時傳入（> 1）；回傳 true 代表位元率與縮小倍率都已生效。
  limitSenders({ maxBitrate, degradationPreference = DEGRADATION_PREFERENCE, scaleResolutionDownBy } = {}) {
    const scale = Number.isFinite(scaleResolutionDownBy) && scaleResolutionDownBy > 1 ? scaleResolutionDownBy : undefined;
    return this.enqueue(async () => {
      if (typeof this.pc.getSenders !== "function") return false;
      const senders = this.pc.getSenders().filter((sender) => (
        sender?.track?.kind === "video" && typeof sender.getParameters === "function" && typeof sender.setParameters === "function"
      ));
      if (!senders.length) return false;
      let applied = true;
      for (const sender of senders) {
        if (this.closed) return false;
        if (!await applySenderLimit(sender, maxBitrate, degradationPreference, scale)) applied = false;
      }
      return applied;
    }).then((result) => result === true, () => false);
  }

  // 聲音的位元率上限（演出模式）：null 代表拿掉上限，回到瀏覽器預設。排在 SDP 佇列之後，不重新協商；
  // 瀏覽器拒絕時回傳 false，聲音照原本的位元率送出。
  limitAudio(maxBitrate) {
    return this.enqueue(async () => {
      if (typeof this.pc.getSenders !== "function") return false;
      const senders = this.pc.getSenders().filter((sender) => (
        sender?.track?.kind === "audio" && typeof sender.getParameters === "function" && typeof sender.setParameters === "function"
      ));
      if (!senders.length) return false;
      for (const sender of senders) {
        if (this.closed) return false;
        const parameters = sender.getParameters();
        if (!parameters?.encodings?.length) return false;
        for (const encoding of parameters.encodings) {
          if (maxBitrate === null) delete encoding.maxBitrate;
          else encoding.maxBitrate = maxBitrate;
        }
        await sender.setParameters(parameters);
      }
      return true;
    }).then((result) => result === true, () => false);
  }

  getStats() {
    if (this.closed || typeof this.pc.getStats !== "function") return Promise.resolve(null);
    return this.pc.getStats();
  }

  addCandidate(candidate) {
    if (this.closed) return Promise.resolve();
    if (!this.pc.remoteDescription) {
      this.pendingCandidates.push(candidate);
      return Promise.resolve();
    }
    return this.enqueue(() => this.addRemoteCandidate(candidate));
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.pendingCandidates.length = 0;
    this.senders.clear();
    this.pc.onicecandidate = null;
    this.pc.onconnectionstatechange = null;
    this.pc.ontrack = null;
    this.pc.close();
  }
}
