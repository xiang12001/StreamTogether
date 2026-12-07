/** 連線自我檢查（/check，第 2 段 C6）：按「開始檢查」後逐項檢查，每項顯示綠／黃／紅燈與一句說明。
 * 不需要登入、不收集資料：結果只顯示在這個頁面，不送回伺服器。 */

export const ITEMS = Object.freeze([
  ["https", "安全連線（HTTPS）"],
  ["browser", "瀏覽器"],
  ["playback", "影音播放"],
  ["h264", "H.264 影像"],
  ["server", "伺服器連線與時差"],
  ["websocket", "即時連線（WebSocket）"],
  ["ice", "STUN／TURN 位址"],
  ["relay", "TURN 中繼"],
  ["transport", "UDP 或 TCP"],
  ["rtt", "來回時間（RTT）"],
  ["bandwidth", "大概的頻寬"],
]);
export const OK = "ok";
export const WARN = "warn";
export const FAIL = "fail";
export const LEVEL_LABELS = Object.freeze({ [OK]: "正常", [WARN]: "注意", [FAIL]: "不通過" });

const result = (level, text) => ({ level, text });
const median = (values) => {
  const list = values.filter(Number.isFinite).sort((a, b) => a - b);
  return list.length ? list[Math.floor(list.length / 2)] : null;
};

/** 瀏覽器與版本（userAgent）。 */
export function detectBrowser(userAgent = "") {
  const match = (pattern) => Number((userAgent.match(pattern) || [])[1]) || 0;
  if (/Edg\//.test(userAgent)) return { name: "Edge", version: match(/Edg\/(\d+)/) };
  if (/OPR\//.test(userAgent)) return { name: "Opera", version: match(/OPR\/(\d+)/) };
  if (/Firefox\//.test(userAgent)) return { name: "Firefox", version: match(/Firefox\/(\d+)/) };
  if (/Chrome\//.test(userAgent) || /CriOS\//.test(userAgent)) return { name: "Chrome", version: match(/(?:Chrome|CriOS)\/(\d+)/) };
  if (/Safari\//.test(userAgent)) return { name: "Safari", version: match(/Version\/(\d+)/) };
  return { name: "其他", version: 0 };
}

export function judgeBrowser(info, { mobile = false } = {}) {
  const label = `${info.name}${info.version ? ` ${info.version}` : ""}`;
  if ((info.name === "Chrome" || info.name === "Edge") && info.version >= 120) {
    return result(OK, `${label}：所有功能都支援${mobile ? "（手機不能分享螢幕）" : ""}。`);
  }
  if (info.name === "Chrome" || info.name === "Edge") return result(WARN, `${label} 版本較舊，請更新到最新版。`);
  if (info.name === "Firefox") return result(WARN, `${label}：可以觀看、聊天、送禮；開播、濾鏡與字幕請用 Chrome 或 Edge。`);
  if (info.name === "Safari") return result(WARN, `${label}：可以觀看與聊天；開播請用電腦版 Chrome 或 Edge。`);
  return result(WARN, `${label}：沒有測試過，建議改用 Chrome 或 Edge。`);
}

export function judgeSecure({ secure, protocol, hostname }) {
  if (secure && protocol === "https:") return result(OK, "HTTPS 連線。");
  if (secure) return result(OK, `本機測試（${hostname}），瀏覽器視為安全連線。`);
  return result(FAIL, "不是安全連線：鏡頭、麥克風與分享螢幕都不能用，請用 https:// 開啟。");
}

/** 伺服器時差：用來回時間的中點估計；誤差約為單程網路延遲。 */
export function clockOffset(samples) {
  const offsets = samples.map(({ sent, received, serverTime }) => serverTime - (sent + received) / 2);
  const rtts = samples.map(({ sent, received }) => received - sent);
  return { offset: median(offsets), rtt: median(rtts) };
}

export function judgeServer({ offset, rtt }) {
  if (!Number.isFinite(rtt)) return result(FAIL, "連不到伺服器。");
  const seconds = Math.abs(offset) / 1000;
  if (seconds >= 2) return result(WARN, `連得到；這台電腦的時間和伺服器差 ${seconds.toFixed(1)} 秒（不影響直播，但建議開啟自動校時）。`);
  return result(OK, `連得到；時差約 ${Math.round(Math.abs(offset))} ms。`);
}

export function judgeRtt(rtt) {
  if (!Number.isFinite(rtt)) return result(FAIL, "量不到。");
  if (rtt <= 80) return result(OK, `約 ${Math.round(rtt)} ms。`);
  if (rtt <= 200) return result(WARN, `約 ${Math.round(rtt)} ms，偏高；延遲會比較明顯。`);
  return result(FAIL, `約 ${Math.round(rtt)} ms，太高；請換網路或靠近 Wi-Fi 基地台。`);
}

/** 從 ICE candidate 字串讀出類型與協定。 */
export function parseCandidate(line) {
  const parts = String(line || "").replace(/^candidate:/, "").split(/\s+/);
  const typeIndex = parts.indexOf("typ");
  return { protocol: (parts[2] || "").toLowerCase(), type: typeIndex >= 0 ? parts[typeIndex + 1] : "" };
}

export function judgeCandidates(candidates, { stun, turn }) {
  const types = new Set(candidates.map((item) => item.type));
  const found = [...types].sort().join("、") || "沒有";
  if (types.has("srflx") || types.has("relay")) return result(OK, `找到公開位址（${found}）：不同網路可以直接連線。`);
  if (!stun && !turn) return result(WARN, `伺服器沒有設定 STUN／TURN，只找到本機位址（${found}）：只能在同一個網路裡連線。`);
  return result(WARN, `只找到本機位址（${found}）：STUN 可能被網路擋住，不同網路時需要 TURN。`);
}

export function judgeTransport(candidates, relayProtocol) {
  if (relayProtocol) {
    return relayProtocol === "udp" ? result(OK, "TURN 走 UDP（延遲最低）。")
      : result(WARN, `TURN 走 ${relayProtocol.toUpperCase()}：UDP 被擋住，延遲會比較高、掉封包時會卡。`);
  }
  if (candidates.some((item) => item.protocol === "udp" && item.type !== "host")) return result(OK, "UDP 可以用（延遲最低）。");
  if (candidates.some((item) => item.protocol === "udp")) return result(OK, "本機 UDP 可以用。");
  return result(WARN, "只找到 TCP：延遲會比較高。");
}

export function judgeBandwidth({ downloadMbps, uploadMbps }) {
  if (!Number.isFinite(downloadMbps) || !Number.isFinite(uploadMbps)) return result(WARN, "量不到（可能是檢查太頻繁，1 分鐘後再試）。");
  const text = `下載約 ${downloadMbps.toFixed(1)} Mbps、上傳約 ${uploadMbps.toFixed(1)} Mbps（到這台伺服器）。`;
  if (uploadMbps >= 5 && downloadMbps >= 5) return result(OK, `${text}主播 1 位觀眾約需上傳 4 Mbps。`);
  if (downloadMbps >= 3) return result(WARN, `${text}觀看夠用；當主播時上傳偏低，觀眾多時畫質會下降。`);
  return result(FAIL, `${text}偏低，畫面可能會卡。`);
}

export function summary(results) {
  const failed = results.filter((item) => item?.level === FAIL).length;
  const warned = results.filter((item) => item?.level === WARN).length;
  if (failed) return result(FAIL, `有 ${failed} 項不通過${warned ? `、${warned} 項要注意` : ""}：先處理紅色的項目再開始。`);
  if (warned) return result(WARN, `沒有不通過的項目；${warned} 項要注意（黃色），看說明決定要不要處理。`);
  return result(OK, "全部綠燈，可以開始直播或觀看。");
}

// ===== 瀏覽器裡的實際檢查 =====
function withTimeout(promise, ms, fallback) {
  let timer;
  const deadline = new Promise((resolve) => { timer = setTimeout(() => resolve(fallback), ms); });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

async function checkPlayback(doc) {
  let video = "不能播放";
  let timer;
  let stream;
  try {
    const canvas = doc.createElement("canvas");
    canvas.width = 64;
    canvas.height = 36;
    const context = canvas.getContext("2d");
    const element = doc.createElement("video");
    element.muted = true;
    element.playsInline = true;
    if (!context) throw new Error("Canvas 2D unavailable");
    stream = canvas.captureStream(15);
    element.srcObject = stream;
    timer = setInterval(() => { context.fillStyle = `hsl(${Date.now() % 360} 50% 50%)`; context.fillRect(0, 0, 64, 36); }, 50);
    const played = await withTimeout(element.play().then(() => true, () => false), 3000, false);
    video = played ? "可以播放" : video;
  } catch {
    video = "不能播放";
  } finally {
    clearInterval(timer);
    stream?.getTracks().forEach((track) => track.stop());
  }
  let audio = "不能播放";
  try {
    const AudioContextClass = globalThis.AudioContext || globalThis.webkitAudioContext;
    const context = new AudioContextClass();
    await withTimeout(context.resume(), 2000, null);
    audio = context.state === "running" ? "可以播放" : "需要點一下頁面才會播放";
    await context.close();
  } catch {
    audio = "不能播放";
  }
  const level = video === "可以播放" && audio === "可以播放" ? OK : (video === "可以播放" ? WARN : FAIL);
  return result(level, `影像${video}、聲音${audio}。`);
}

async function checkH264() {
  const codecs = globalThis.RTCRtpReceiver?.getCapabilities?.("video")?.codecs || [];
  const h264 = codecs.some((codec) => /h264/i.test(codec.mimeType));
  if (!h264) return result(WARN, "這個瀏覽器不支援 H.264，會改用 VP8（畫質與延遲稍差）。");
  let hardware = "不確定";
  try {
    const info = await globalThis.navigator?.mediaCapabilities?.decodingInfo?.({
      type: "webrtc", video: { contentType: "video/H264", width: 1280, height: 720, framerate: 30, bitrate: 2_000_000 },
    });
    if (info) hardware = info.powerEfficient ? "有" : "沒有";
  } catch {
    hardware = "不確定";
  }
  return result(OK, `支援 H.264；硬體解碼：${hardware}。主播的硬體編碼開播後在「連線數據」顯示。`);
}

async function timeSamples(fetcher, count = 5) {
  const samples = [];
  for (let index = 0; index < count; index += 1) {
    const sent = performance.timeOrigin + performance.now();
    try {
      const response = await fetcher(`/api/check/time?n=${index}`, { cache: "no-store" });
      const data = await response.json();
      const received = performance.timeOrigin + performance.now();
      if (Number.isFinite(data.server_time)) samples.push({ sent, received, serverTime: data.server_time });
    } catch {
      // 這一次失敗：少一個樣本。
    }
  }
  return samples;
}

// 多房間（docs/MULTIROOM-MYSQL.md）：網址的 ?channel= 指定頻道；沒有時由伺服器的預設頻道（DEFAULT_CHANNEL_SLUG）決定。
// 規則與 channel_identity.canonicalize_slug 相同（保留字由伺服器拒絕）；不合規則的值當作沒有指定。
const CHANNEL_SLUG = /^(?=.{3,48}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function channelFromLocation(location) {
  try {
    const value = new URLSearchParams(location?.search || "").get("channel");
    return value && CHANNEL_SLUG.test(value) ? value : null;
  } catch {
    return null;
  }
}

async function checkWebsocket(io, channel = null) {
  if (typeof io !== "function") return result(FAIL, "即時連線的程式沒有載入。");
  const socket = io("/webrtc", { autoConnect: true, reconnection: false, ...(channel ? { auth: { channel } } : {}) });
  try {
    const connected = await withTimeout(new Promise((resolve) => {
      socket.on("connect", () => resolve(true));
      socket.on("connect_error", () => resolve(false));
    }), 6000, false);
    if (!connected) {
      return result(FAIL, channel ? "連不上這個頻道的即時連線（Socket.IO）：請確認網址的 channel 是正確的頻道。"
        : "連不上即時連線（Socket.IO）：聊天與直播都不能用。多房間時可以在網址加上 ?channel=頻道網址 再檢查一次。");
    }
    // 先用 polling 連上，約 0.1～1 秒內升級成 WebSocket。
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const transport = socket.io?.engine?.transport?.name;
    return transport === "websocket" ? result(OK, "WebSocket 連線正常。")
      : result(WARN, `目前是 ${transport || "未知"}（不是 WebSocket）：可能被代理或防火牆擋住，訊號會比較慢。`);
  } finally {
    socket.disconnect();
  }
}

async function gather(configuration, policy = "all", timeoutMs = 6000) {
  const RTCPeerConnectionClass = globalThis.RTCPeerConnection;
  const connection = new RTCPeerConnectionClass({ ...configuration, iceTransportPolicy: policy });
  const candidates = [];
  try {
    connection.createDataChannel("check");
    const done = new Promise((resolve) => {
      connection.onicecandidate = (event) => {
        if (event.candidate?.candidate) candidates.push(parseCandidate(event.candidate.candidate));
        else resolve();
      };
    });
    await connection.setLocalDescription(await connection.createOffer());
    await withTimeout(done, timeoutMs, null);
  } finally {
    connection.close();
  }
  return candidates;
}

/** 兩個只用 TURN 的連線在同一頁互連：連得上代表 TURN 中繼可用；回傳實際用的中繼協定與來回時間。 */
async function relayLoopback(configuration, timeoutMs = 8000) {
  const RTCPeerConnectionClass = globalThis.RTCPeerConnection;
  const a = new RTCPeerConnectionClass({ ...configuration, iceTransportPolicy: "relay" });
  const b = new RTCPeerConnectionClass({ ...configuration, iceTransportPolicy: "relay" });
  try {
    a.onicecandidate = (event) => { if (event.candidate) void b.addIceCandidate(event.candidate).catch(() => {}); };
    b.onicecandidate = (event) => { if (event.candidate) void a.addIceCandidate(event.candidate).catch(() => {}); };
    const channel = a.createDataChannel("relay-check");
    const opened = new Promise((resolve) => { channel.onopen = () => resolve(true); });
    await a.setLocalDescription(await a.createOffer());
    await b.setRemoteDescription(a.localDescription);
    await b.setLocalDescription(await b.createAnswer());
    await a.setRemoteDescription(b.localDescription);
    if (!await withTimeout(opened, timeoutMs, false)) return { ok: false };
    await new Promise((resolve) => setTimeout(resolve, 500));
    const report = await a.getStats();
    let pair = null;
    report.forEach((stat) => { if (stat.type === "candidate-pair" && stat.nominated && stat.state === "succeeded") pair = stat; });
    const local = pair ? report.get(pair.localCandidateId) : null;
    return { ok: true, protocol: local?.relayProtocol || local?.protocol || "", rtt: pair?.currentRoundTripTime ? pair.currentRoundTripTime * 1000 : null };
  } catch {
    return { ok: false };
  } finally {
    a.close();
    b.close();
  }
}

async function measureBandwidth(fetcher) {
  let downloadMbps = null;
  let uploadMbps = null;
  try {
    const started = performance.now();
    const response = await fetcher("/api/check/download?bytes=1000000", { cache: "no-store" });
    if (response.ok) {
      const bytes = (await response.arrayBuffer()).byteLength;
      downloadMbps = (bytes * 8) / ((performance.now() - started) / 1000) / 1e6;
    }
  } catch {
    downloadMbps = null;
  }
  try {
    const body = new Uint8Array(500_000);
    globalThis.crypto?.getRandomValues?.(body.subarray(0, 65536));
    const started = performance.now();
    const response = await fetcher("/api/check/upload", { method: "POST", body, cache: "no-store" });
    if (response.ok) uploadMbps = (body.byteLength * 8) / ((performance.now() - started) / 1000) / 1e6;
  } catch {
    uploadMbps = null;
  }
  return { downloadMbps, uploadMbps };
}

export class ConnectionCheck {
  constructor(elements, { doc = globalThis.document, fetcher = (...args) => globalThis.fetch(...args), io = globalThis.io,
    userAgent = globalThis.navigator?.userAgent || "", location = globalThis.location } = {}) {
    this.el = elements;
    this.doc = doc;
    this.fetcher = (url, options) => fetcher(url, { ...options, signal: AbortSignal.timeout(5000) });
    this.io = io;
    this.userAgent = userAgent;
    this.location = location;
    this.running = false;
    this.results = new Map();
    this.rows = new Map();
    this.renderList();
    elements.start?.addEventListener?.("click", () => { void this.run(); });
  }

  renderList() {
    const list = this.el.list;
    if (!list) return;
    const rows = ITEMS.map(([id, label]) => {
      const row = this.doc.createElement("li");
      row.className = "check-item";
      row.dataset.check = id;
      const name = this.doc.createElement("strong");
      name.textContent = label;
      const badge = this.doc.createElement("span");
      badge.className = "check-badge";
      badge.textContent = "尚未檢查";
      const text = this.doc.createElement("span");
      text.className = "check-text";
      row.append(name, badge, text);
      this.rows.set(id, { row, badge, text });
      return row;
    });
    list.replaceChildren(...rows);
  }

  set(id, value) {
    this.results.set(id, value);
    const row = this.rows.get(id);
    if (!row) return;
    row.row.dataset.level = value.level;
    row.badge.textContent = LEVEL_LABELS[value.level] || "檢查中";
    row.text.textContent = value.text;
  }

  pending(id) {
    const row = this.rows.get(id);
    if (row) {
      row.row.dataset.level = "pending";
      row.badge.textContent = "檢查中…";
      row.text.textContent = "";
    }
  }

  async step(id, task) {
    this.pending(id);
    try {
      this.set(id, await task());
    } catch {
      this.set(id, result(FAIL, "檢查時發生錯誤。"));
    }
  }

  async run() {
    if (this.running) return;
    this.running = true;
    if (this.el.start) {
      this.el.start.disabled = true;
      this.el.start.textContent = "檢查中…";
    }
    if (this.el.summary) this.el.summary.textContent = "正在檢查連線…";
    const location = this.location || {};
    const mobile = /Android|iPhone|iPad/i.test(this.userAgent);
    await this.step("https", () => judgeSecure({ secure: globalThis.isSecureContext !== false, protocol: location.protocol, hostname: location.hostname }));
    await this.step("browser", () => judgeBrowser(detectBrowser(this.userAgent), { mobile }));
    await this.step("playback", () => checkPlayback(this.doc));
    await this.step("h264", () => checkH264());
    let rtt = null;
    await this.step("server", async () => {
      const measured = clockOffset(await timeSamples(this.fetcher));
      rtt = measured.rtt;
      return judgeServer(measured);
    });
    await this.step("websocket", () => checkWebsocket(this.io, channelFromLocation(location)));
    let configuration = { iceServers: [] };
    let candidates = [];
    let relay = null;
    await this.step("ice", async () => {
      const response = await this.fetcher("/api/ice", { cache: "no-store" });
      configuration = await response.json();
      const urls = (configuration.iceServers || []).flatMap((server) => [].concat(server.urls || []));
      const stun = urls.some((url) => /^stuns?:/i.test(url));
      const turn = urls.some((url) => /^turns?:/i.test(url));
      configuration.hasTurn = turn;
      candidates = await gather({ iceServers: configuration.iceServers || [] });
      return judgeCandidates(candidates, { stun, turn });
    });
    await this.step("relay", async () => {
      if (!configuration.hasTurn) return result(WARN, "伺服器沒有設定 TURN：兩邊都在嚴格的網路（例如學校、公司）時可能連不上。");
      relay = await relayLoopback({ iceServers: configuration.iceServers });
      return relay.ok ? result(OK, `TURN 中繼可以連線（${(relay.protocol || "udp").toUpperCase()}）：直接連不上時會改走中繼。`)
        : result(FAIL, "TURN 中繼連不上：請負責部署的人檢查 coturn 與防火牆。");
    });
    await this.step("transport", () => judgeTransport(candidates, relay?.ok ? relay.protocol : ""));
    await this.step("rtt", () => judgeRtt(relay?.rtt ?? rtt));
    await this.step("bandwidth", async () => judgeBandwidth(await measureBandwidth(this.fetcher)));
    const overall = summary([...this.results.values()]);
    if (this.el.summary) {
      this.el.summary.textContent = overall.text;
      this.el.summary.dataset.level = overall.level;
    }
    this.running = false;
    if (this.el.start) {
      this.el.start.disabled = false;
      this.el.start.textContent = "再檢查一次";
    }
    return overall;
  }
}

export async function checkDevice(kind, mediaDevices = globalThis.navigator?.mediaDevices) {
  const label = kind === "video" ? "鏡頭" : "麥克風";
  if (typeof mediaDevices?.getUserMedia !== "function") {
    return result(FAIL, "目前環境無法使用裝置檢查，請使用支援的瀏覽器並透過 HTTPS 或 localhost 開啟。");
  }
  let tracks = [];
  try {
    const stream = await mediaDevices.getUserMedia({ video: kind === "video", audio: kind === "audio" });
    tracks = stream.getTracks();
    if (!tracks.some((track) => track.kind === kind && track.readyState === "live")) {
      return result(FAIL, `未取得可用的${label}。`);
    }
    return result(OK, `瀏覽器可以開啟${label}，裝置已關閉。`);
  } catch (error) {
    switch (error?.name) {
      case "NotAllowedError":
      case "SecurityError":
        return result(FAIL, `未取得${label}權限，請檢查瀏覽器的網站與裝置權限設定。`);
      case "NotFoundError":
      case "OverconstrainedError":
        return result(FAIL, `找不到可用的${label}，請確認裝置已連接。`);
      default:
        return result(FAIL, `無法開啟${label}，請檢查系統權限或其他程式是否占用裝置。`);
    }
  } finally {
    for (const track of tracks) track.stop();
  }
}

function bindDeviceCheck(button, status, kind) {
  if (!button || !status) return;
  button.addEventListener("click", async () => {
    if (button.disabled) return;
    button.disabled = true;
    status.dataset.level = "pending";
    status.textContent = "正在檢查，若出現提示請確認裝置的存取權限。";
    try {
      const value = await checkDevice(kind);
      status.dataset.level = value.level;
      status.textContent = value.text;
    } finally {
      button.disabled = false;
    }
  });
}

export function initConnectionCheck(doc = globalThis.document) {
  const list = doc?.getElementById?.("check-list");
  if (!list) return null;
  bindDeviceCheck(doc.getElementById("check-camera"), doc.getElementById("check-camera-status"), "video");
  bindDeviceCheck(doc.getElementById("check-microphone"), doc.getElementById("check-microphone-status"), "audio");
  return new ConnectionCheck({ list, start: doc.getElementById("check-start"), summary: doc.getElementById("check-summary") });
}

const pageCheck = initConnectionCheck(globalThis.document);
if (pageCheck) globalThis.StreamTogetherCheck = pageCheck;
