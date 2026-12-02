/** 應援棒人海的壓力測試控制台（/stress/crowd，CROWD-LIGHTSTICKS.md，#114）。
 *
 * - 只有目前開播的主播能用，伺服器要設定 CROWD_STRESS_ENABLED=1。控制台先向 /api/crowd/sim-token 取得短期憑證。
 * - 每位模擬觀眾是一條真的 Socket.IO 連線（沿用專案的 vendor 檔，forceNew、直接用 websocket transport），
 *   連上 /webrtc 後送 crowd:sim_join 帶著憑證加入人海；和真人一樣每秒收 crowd:stats，每 2～6 秒隨機送一次
 *   crowd:cheer（應援，伺服器限流）。不加入影音、不登入。
 * - 人數：滑桿設定目標，往目標每秒最多 +5；「逐步增加」讓目標每秒 +5；「全部移除」斷開所有連線。
 * - 伺服器回應：crowd:sim_join 與 crowd:cheer 的 ack 往返時間，取最近 5 秒的 p50／p95；逾時與失敗算錯誤。
 * - 安全：伺服器拒絕（模擬人數上限、連線容量）或 p95 連續 5 秒超過門檻時，自動停止增加並顯示原因；
 *   伺服器送 crowd:sim_end（主播關掉人海、停播或換場）時全部斷開。分頁關閉時全部斷開。
 * - 所有文字用 textContent；圖表是 SVG，只設定屬性。
 */
export const STEP = 5;
export const TICK_MS = 1000;
export const ACK_TIMEOUT_MS = 5000;
export const CHEER_MIN_MS = 2000;
export const CHEER_MAX_MS = 6000;
export const WINDOW_MS = 5000;
export const HISTORY_SECONDS = 120;
// p95 連續 P95_STRIKES 秒超過 P95_LIMIT_MS 就自動停止增加（門檻依本機量測訂，見 STRESS-TEST.md）。
export const P95_LIMIT_MS = 250;
export const P95_STRIKES = 5;
// 伺服器這些拒絕代表到了上限：停止增加。
export const STOP_CODES = Object.freeze({
  SIM_LIMIT: "已達模擬人數上限（CROWD_SIM_MAX），已停止增加。",
  SOCKET_CAPACITY: "伺服器連線數接近上限，已停止增加（保留空間給真人與網頁請求）。",
  CROWD_OFF: "應援棒人海沒有打開：請先在主播後台打開。",
  STRESS_DISABLED: "伺服器沒有開啟壓力測試（CROWD_STRESS_ENABLED=1）。",
});

export function percentile(values, fraction) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
  return sorted[index];
}

/** 最近 WINDOW_MS 的 ack 往返時間與錯誤。 */
export class LatencyWindow {
  constructor(windowMs = WINDOW_MS) {
    this.windowMs = windowMs;
    this.samples = [];
  }

  add(time, value) {
    this.samples.push([time, value]);
  }

  prune(now) {
    while (this.samples.length && now - this.samples[0][0] > this.windowMs) this.samples.shift();
  }

  stats(now) {
    this.prune(now);
    const values = this.samples.map(([, value]) => value);
    return { count: values.length, p50: percentile(values, 0.5), p95: percentile(values, 0.95) };
  }
}

export class SimPool {
  constructor({ io = globalThis.io, path = "/webrtc", auth = undefined, fetchToken, max = 0, now = () => Date.now(),
    setTimer = (callback, delay) => globalThis.setTimeout(callback, delay), clearTimer = (id) => globalThis.clearTimeout(id),
    random = Math.random, onChange = () => {} } = {}) {
    this.io = io;
    this.path = path;
    this.auth = auth;
    this.fetchToken = fetchToken;
    this.max = max;
    this.now = now;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.random = random;
    this.onChange = onChange;
    this.sims = new Set();
    this.target = 0;
    this.ramping = false;
    this.window = new LatencyWindow();
    this.errors = 0;
    this.rejected = 0;
    this.errorsThisSecond = 0;
    this.strikes = 0;
    this.notice = "";
    this.history = [];
    this.token = null;
    this.tokenExpires = 0;
    this.tokenRequest = null;
  }

  counts() {
    let joined = 0;
    for (const sim of this.sims) if (sim.state === "joined") joined += 1;
    return { joined, connecting: this.sims.size - joined };
  }

  setTarget(value) {
    this.target = Math.max(0, Math.min(this.max, Math.round(Number(value) || 0)));
    this.onChange();
  }

  setRamping(on) {
    this.ramping = !!on;
    if (this.ramping) this.notice = "";
    this.onChange();
  }

  /** 停止增加：目標固定在目前已加入的人數。 */
  halt(message) {
    this.ramping = false;
    this.target = Math.min(this.target, this.counts().joined);
    this.notice = message;
    this.onChange();
  }

  clear(message = "") {
    this.ramping = false;
    this.target = 0;
    for (const sim of [...this.sims]) this.drop(sim);
    this.notice = message;
    this.onChange();
  }

  async ensureToken() {
    if (this.token && this.now() < this.tokenExpires - 30_000) return this.token;
    this.tokenRequest ??= this.fetchToken().then((result) => {
      this.token = result.token;
      this.tokenExpires = this.now() + result.expires_in * 1000;
      return this.token;
    }).finally(() => { this.tokenRequest = null; });
    return this.tokenRequest;
  }

  /** 每秒一次：逐步增加、往目標加減人數、檢查 p95，記一筆圖表資料。 */
  tick() {
    const now = this.now();
    if (this.ramping) this.target = Math.min(this.max, this.target + STEP);
    const { joined } = this.counts();
    const stats = this.window.stats(now);
    if (this.ramping && stats.p95 !== null && stats.p95 > P95_LIMIT_MS) {
      this.strikes += 1;
      if (this.strikes >= P95_STRIKES) {
        this.halt(`伺服器回應 p95 連續 ${P95_STRIKES} 秒超過 ${P95_LIMIT_MS} ms，已停止增加。`);
      }
    } else {
      this.strikes = 0;
    }
    const missing = this.target - this.sims.size;
    for (let count = 0; count < Math.min(STEP, missing); count += 1) this.add();
    if (missing < 0) {
      const extras = [...this.sims].reverse().slice(0, -missing);
      for (const sim of extras) this.drop(sim);
    }
    this.history.push({ sims: joined, p50: stats.p50, p95: stats.p95, errors: this.errorsThisSecond });
    if (this.history.length > HISTORY_SECONDS) this.history.shift();
    this.errorsThisSecond = 0;
    this.onChange();
    return stats;
  }

  error() {
    this.errors += 1;
    this.errorsThisSecond += 1;
  }

  add() {
    const socket = this.io(this.path, { forceNew: true, transports: ["websocket"], reconnection: false, auth: this.auth });
    const sim = { socket, state: "connecting", timer: null };
    this.sims.add(sim);
    socket.on("connect", () => { void this.join(sim); });
    socket.on("connect_error", () => {
      this.error();
      this.drop(sim);
    });
    socket.on("disconnect", () => this.drop(sim));
    socket.on("crowd:sim_end", (data) => {
      const reason = data?.reason === "disabled" ? "主播關掉了「應援棒人海」，模擬觀眾已全部移除。" : "直播結束或換場，模擬觀眾已全部移除。";
      this.clear(reason);
    });
    return sim;
  }

  drop(sim) {
    if (!this.sims.has(sim)) return;
    this.sims.delete(sim);
    this.clearTimer(sim.timer);
    sim.state = "closed";
    try {
      sim.socket.disconnect();
    } catch {
      // 已經斷線。
    }
  }

  /** 帶著憑證加入人海；憑證過期時重新取得再試一次。 */
  async join(sim, retry = true) {
    let token;
    try {
      token = await this.ensureToken();
    } catch {
      this.error();
      this.halt("無法取得模擬觀眾的憑證：請確認主播仍在直播，而且「應援棒人海」開著。");
      this.drop(sim);
      return;
    }
    if (!this.sims.has(sim)) return;
    const started = this.now();
    sim.socket.timeout(ACK_TIMEOUT_MS).emit("crowd:sim_join", { token }, (failure, reply) => {
      if (!this.sims.has(sim)) return;
      if (failure) {
        this.error();
        this.drop(sim);
        return;
      }
      this.window.add(this.now(), this.now() - started);
      if (reply?.ok) {
        sim.state = "joined";
        this.scheduleCheer(sim);
        this.onChange();
        return;
      }
      if (reply?.code === "SIM_TOKEN_INVALID" && retry) {
        this.token = null;
        void this.join(sim, false);
        return;
      }
      this.rejected += 1;
      if (STOP_CODES[reply?.code]) this.halt(STOP_CODES[reply.code]);
      else this.error();
      this.drop(sim);
    });
  }

  scheduleCheer(sim) {
    const delay = CHEER_MIN_MS + this.random() * (CHEER_MAX_MS - CHEER_MIN_MS);
    sim.timer = this.setTimer(() => this.cheer(sim), delay);
  }

  cheer(sim) {
    if (!this.sims.has(sim) || sim.state !== "joined") return;
    const started = this.now();
    sim.socket.timeout(ACK_TIMEOUT_MS).emit("crowd:cheer", {}, (failure, reply) => {
      if (!this.sims.has(sim)) return;
      if (failure) this.error();
      else {
        this.window.add(this.now(), this.now() - started);
        // 限流不算錯誤（代表伺服器有在保護自己）；其他失敗算。
        if (!reply?.ok && reply?.code !== "RATE_LIMITED") this.error();
      }
      this.scheduleCheer(sim);
    });
  }
}

// ===== 圖表 =====

const SVG = "http://www.w3.org/2000/svg";
// 圖表（viewBox 640×210）：中間是畫圖的區域，左邊是模擬人數的刻度、右邊是 ms 的刻度，下方是時間。
export const CHART = Object.freeze({ width: 640, height: 210, left: 52, right: 588, top: 18, bottom: 168 });
export const CHART_DIVISIONS = 4;
// p95 的刻度至少到門檻的 1.2 倍，門檻線不會貼著上緣。
const P95_SCALE_MIN = P95_LIMIT_MS * 1.2;

/** 刻度：把 max 分成 divisions 格，每格是 1、2、2.5、5 乘以 10 的次方（不出現小數）；回傳刻度的最大值與每一格。 */
export function axisScale(max, divisions = CHART_DIVISIONS) {
  const raw = Math.max(1, Number(max) || 0) / divisions;
  const power = 10 ** Math.floor(Math.log10(raw));
  const step = Math.max(1, [1, 2, 2.5, 5, 10].map((factor) => factor * power)
    .find((value) => value >= raw && Number.isInteger(value)) ?? 10 * power);
  return { max: step * divisions, step, ticks: Array.from({ length: divisions + 1 }, (_, index) => index * step) };
}

function svgNode(doc, tag, attributes, text = null) {
  const node = doc.createElementNS(SVG, tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  if (text !== null) node.textContent = text;
  return node;
}

function points(values, max) {
  const { left, right, top, bottom } = CHART;
  const step = (right - left) / Math.max(1, HISTORY_SECONDS - 1);
  const offset = HISTORY_SECONDS - values.length;
  return values.map((value, index) => `${(left + (offset + index) * step).toFixed(1)},${(bottom - (Math.min(value ?? 0, max) / max) * (bottom - top)).toFixed(1)}`).join(" ");
}

/** 模擬人數（線，左邊的刻度：人）、p95（線，右邊的刻度：ms）、每秒錯誤數（長條，依最近兩分鐘的最大值縮放）、
 *  「自動停止門檻 250 ms」（虛線）。刻度與單位都是 SVG 的 text，以 textContent 寫入。 */
export function renderChart(svg, history, { maxSims = 1, doc = globalThis.document } = {}) {
  if (!svg || !doc?.createElementNS) return;
  const { left, right, top, bottom } = CHART;
  const plotHeight = bottom - top;
  const sims = axisScale(Math.max(1, maxSims));
  const p95 = axisScale(Math.max(P95_SCALE_MIN, ...history.map((item) => item.p95 ?? 0)));
  const errorMax = Math.max(5, ...history.map((item) => item.errors));
  const yOf = (value, max) => bottom - (value / max) * plotHeight;
  const nodes = [];
  // 格線與兩邊的刻度（兩個刻度都分成同樣的格數，格線對齊）。
  sims.ticks.forEach((tick, index) => {
    const y = yOf(tick, sims.max).toFixed(1);
    nodes.push(svgNode(doc, "line", { x1: left, x2: right, y1: y, y2: y, class: "stress-grid" }));
    nodes.push(svgNode(doc, "text", { x: left - 6, y, class: "stress-tick stress-tick-sims", "text-anchor": "end", "dominant-baseline": "middle" }, String(tick)));
    nodes.push(svgNode(doc, "text", { x: right + 6, y, class: "stress-tick stress-tick-p95", "dominant-baseline": "middle" }, String(p95.ticks[index])));
  });
  nodes.push(svgNode(doc, "text", { x: left - 6, y: 9, class: "stress-unit stress-tick-sims", "text-anchor": "end" }, "人數"));
  nodes.push(svgNode(doc, "text", { x: right + 6, y: 9, class: "stress-unit stress-tick-p95" }, "ms"));
  // 時間：最近兩分鐘，右邊是現在。
  for (const seconds of [120, 90, 60, 30, 0]) {
    const x = (right - (seconds / (HISTORY_SECONDS - 1)) * (right - left)).toFixed(1);
    const anchor = seconds === 120 ? "start" : (seconds === 0 ? "end" : "middle");
    nodes.push(svgNode(doc, "text", { x: seconds === 120 ? left : x, y: bottom + 16, class: "stress-tick", "text-anchor": anchor },
      seconds ? `−${seconds} 秒` : "現在"));
  }
  nodes.push(svgNode(doc, "line", { x1: left, x2: left, y1: top, y2: bottom, class: "stress-axis" }));
  nodes.push(svgNode(doc, "line", { x1: right, x2: right, y1: top, y2: bottom, class: "stress-axis" }));
  nodes.push(svgNode(doc, "line", { x1: left, x2: right, y1: bottom, y2: bottom, class: "stress-axis" }));
  // 自動停止門檻（右邊的刻度）。
  const limitY = yOf(P95_LIMIT_MS, p95.max).toFixed(1);
  nodes.push(svgNode(doc, "line", { x1: left, x2: right, y1: limitY, y2: limitY, class: "stress-limit" }));
  nodes.push(svgNode(doc, "text", { x: right - 6, y: Number(limitY) - 5, class: "stress-limit-label", "text-anchor": "end" },
    `自動停止門檻 ${P95_LIMIT_MS} ms`));
  const step = (right - left) / Math.max(1, HISTORY_SECONDS - 1);
  const offset = HISTORY_SECONDS - history.length;
  history.forEach((item, index) => {
    if (!item.errors) return;
    const barHeight = (item.errors / errorMax) * plotHeight;
    nodes.push(svgNode(doc, "rect", { x: left + (offset + index) * step - 1.5, y: bottom - barHeight, width: 3, height: barHeight,
      class: "stress-errors" }));
  });
  for (const [field, max, className] of [["sims", sims.max, "stress-sims"], ["p95", p95.max, "stress-p95"]]) {
    nodes.push(svgNode(doc, "polyline", { points: points(history.map((item) => item[field]), max), class: className }));
  }
  svg.replaceChildren(...nodes);
}

// ===== 接上頁面 =====

function formatMs(value) {
  return Number.isFinite(value) ? `${Math.round(value)} ms` : "—";
}

export function initStressConsole(doc = globalThis.document, win = globalThis.window) {
  const page = doc?.getElementById?.("stress-page");
  if (!page || page.dataset.allowed !== "1") return null;
  const byId = (id) => doc.getElementById(id);
  const channel = doc.body?.dataset?.channel || "";
  const max = Number.parseInt(page.dataset.simMax, 10) || 0;
  const el = {
    target: byId("sim-target"), targetValue: byId("sim-target-value"), ramp: byId("sim-ramp"), clear: byId("sim-clear"),
    notice: byId("sim-notice"), joined: byId("sim-joined"), connecting: byId("sim-connecting"), p50: byId("sim-p50"),
    p95: byId("sim-p95"), errors: byId("sim-errors"), rejected: byId("sim-rejected"), chart: byId("sim-chart"),
  };
  byId("sim-strikes").textContent = String(P95_STRIKES);
  byId("sim-p95-limit").textContent = String(P95_LIMIT_MS);
  let latest = { p50: null, p95: null };
  const render = () => {
    const { joined, connecting } = pool.counts();
    el.target.value = String(pool.target);
    el.targetValue.textContent = String(pool.target);
    el.ramp.setAttribute("aria-pressed", String(pool.ramping));
    el.ramp.textContent = pool.ramping ? "停止增加" : `逐步增加（每秒 +${STEP}）`;
    el.joined.textContent = String(joined);
    el.connecting.textContent = String(connecting);
    el.p50.textContent = formatMs(latest.p50);
    el.p95.textContent = formatMs(latest.p95);
    el.errors.textContent = String(pool.errors);
    el.rejected.textContent = String(pool.rejected);
    if (el.notice.textContent !== pool.notice) el.notice.textContent = pool.notice;
  };
  const pool = new SimPool({
    io: win.io, auth: channel ? { channel } : undefined, max, onChange: render,
    fetchToken: async () => {
      const url = channel ? `/api/crowd/sim-token?channel=${encodeURIComponent(channel)}` : "/api/crowd/sim-token";
      const response = await win.fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
        credentials: "same-origin" });
      const result = await response.json().catch(() => ({}));
      if (!response.ok || !result.ok) throw new Error(result.error || "無法取得憑證");
      return result;
    },
  });
  el.target.addEventListener("input", () => {
    // 先讀滑桿的值：setRamping 會重畫畫面，把滑桿設回舊的目標。
    const value = el.target.value;
    pool.setRamping(false);
    pool.setTarget(value);
  });
  el.ramp.addEventListener("click", () => pool.setRamping(!pool.ramping));
  el.clear.addEventListener("click", () => pool.clear("已全部移除。"));
  win.setInterval(() => {
    latest = pool.tick();
    renderChart(el.chart, pool.history, { maxSims: max, doc });
    render();
  }, TICK_MS);
  // 分頁關閉時全部斷開（瀏覽器關分頁本來就會斷，這裡讓伺服器立即收到）。
  win.addEventListener("pagehide", () => pool.clear());
  render();
  return pool;
}

const pagePool = initStressConsole(globalThis.document, globalThis.window);
if (pagePool) globalThis.StreamTogetherCrowdStress = pagePool;
