/**
 * AR 禮物特效（AR-GIFTS.md，#108）的純邏輯：不碰 DOM，node:test 可以直接測。
 *
 * - 偵測（ar-worker.js，module worker）回傳 0～1 的臉框與 6 個關鍵點；這裡平滑後換成送出畫面的像素座標：
 *   頭頂（皇冠、派對帽）、肩膀（火箭）、耳邊（玫瑰），角度用雙眼連線算出傾斜。
 * - 畫面輸出永遠不等偵測：上一張還在偵測就不送下一張；偵測還沒回來時用上一次的位置，偵測不到臉時不畫。
 * - 四級沿用 3D 禮物特效的價格分級（gift-fx.js 的 giftTier）；排隊與連送沿用 gift-fx 的規則。
 * - 主播的開關偏好（localStorage）、自動關閉的門檻、和工作執行緒之間的訊息格式。
 *
 * 隱私：影格只在這個分頁裡傳給工作執行緒；偵測結果只留最新的位置，不寫進 storage、不送給伺服器、不寫日誌。
 */
import { GIFT_3D_TIERS, GIFT_QUEUE_TTL_MS, giftFxDuration, giftTier } from "./gift-fx.js";
import { MAX_GIFT_COMBO, MAX_QUEUED_GIFT_ALERTS } from "./gifts.js";

// ===== 偵測的節奏 =====
// 約 15 次／秒送一張寬 320 的縮圖（鏡頭 30 fps 時約每隔一格）；上一張還沒回來就跳過這一格。
export const DETECT_INTERVAL_MS = 66;
export const DETECT_WIDTH = 320;
// 送出後超過這個時間還沒有結果（工作執行緒卡住或訊息遺失）就不再等，下一格照常送。
export const DETECT_RESULT_TIMEOUT_MS = 1000;
// 載入 MediaPipe（約 15 MB 的 wasm）與模型的上限；超過視為載入失敗，自動關閉 AR。
export const AR_LOAD_TIMEOUT_MS = 30_000;
export const MIN_DETECTION_CONFIDENCE = 0.5;

// ===== 偵測結果 → 畫面 =====
// 最新結果沒有臉、而且持續這麼久才不畫（約 3 次偵測；單次漏抓不會閃）。
export const FACE_LOST_MS = 200;
// 完全沒有新結果（工作執行緒沒回應）超過這個時間也不畫；在這之前用上一次的位置。
export const DETECTION_STALE_MS = 1000;
// 平滑：指數移動平均的時間常數。位置跟得快，大小較穩；角度由平滑後的雙眼算出，所以一樣平滑。
export const SMOOTH_POSITION_MS = 70;
export const SMOOTH_SIZE_MS = 110;
// 只畫一張臉（面積最大的）；工作執行緒最多回傳幾張。
export const MAX_FACES = 2;

// blaze_face_short_range 的 6 個關鍵點（MediaPipe 的順序；左右是本人的左右，沒鏡像的畫面上本人的右眼在左邊）。
export const KEYPOINTS = Object.freeze({ rightEye: 0, leftEye: 1, nose: 2, mouth: 3, rightEar: 4, leftEar: 5 });
// 臉框中心沿「臉的上方」走幾個臉框高到頭頂（皇冠、派對帽的底邊）。BlazeFace 的臉框大約從眉毛到下巴。
export const HEAD_TOP_RATIO = 0.85;
// 肩膀：臉框中心往下幾個臉框高、往旁邊幾個臉框寬（沒有身體的偵測，用臉推算）。
export const SHOULDER_DOWN_RATIO = 1.35;
export const SHOULDER_SIDE_RATIO = 1.15;
// 肩膀超出畫面時拉回畫面內（離邊緣的比例）。
export const EDGE_MARGIN = 0.06;
// 左右轉頭：鼻尖偏離雙眼中點的距離（以眼距為單位）到這個值時視為轉到 MAX_YAW。
export const YAW_FULL_OFFSET = 0.45;
export const MAX_YAW = Math.PI / 3;
// 玫瑰：耳朵往上、往外移一點，像別在耳上。
export const EAR_UP_RATIO = 0.15;
export const EAR_OUT_RATIO = 0.12;

// ===== 演出 =====
// 四級對應的 AR 演出：皇冠戴在頭上、火箭從肩膀發射、派對帽、耳邊玫瑰。長度沿用 gift-fx 的分級（皇冠 5 秒）。
export const AR_SHOWS = Object.freeze({
  crown: Object.freeze({ name: "crown", anchor: "head", label: "皇冠" }),
  rocket: Object.freeze({ name: "rocket", anchor: "shoulder", label: "火箭" }),
  cake: Object.freeze({ name: "cake", anchor: "head", label: "派對帽" }),
  rose: Object.freeze({ name: "rose", anchor: "ear", label: "玫瑰" }),
});
// 出現與消失的動畫長度（演出很短時按比例縮短）。
export const ENTER_MS = 450;
export const EXIT_MS = 400;
export const PREVIEW_SENDER = "預覽";

// ===== 開關偏好 =====
export const AR_PREFERENCE_KEY = "streamtogether.arfx";

// ===== 自動關閉 =====
// 每幀處理時間（FilterPipeline 畫一格、含 AR）：每秒平均超過預算、連續這麼多秒就關閉 AR。
// 依量測（AR-GIFTS.md「量測」）：CPU 降速 3 倍時每秒平均 12.96～15.69 ms、送出仍約 30 fps；4 倍時 18.28～20.85 ms、
// 送出掉到 21～27.5 fps。17 ms 在兩者之間（兩邊各留約 1.3 ms）；一般情況（不降速）最差的一秒 5.15 ms。
export const AR_FRAME_BUDGET_MS = 17;
export const AR_SLOW_SECONDS = 3;
// 送出 fps：畫出的格數（≒ 送出的畫面）低於鏡頭送來的格數乘以這個比例、連續這麼多秒就關閉。
// 用鏡頭自己的格數當基準：光線不足時鏡頭本身變慢，兩邊一起降，不會誤判成 AR 太慢。
export const AR_FPS_RATIO = 0.6;
export const AR_FPS_SLOW_SAMPLES = 2;
// 鏡頭每秒少於這個格數時不判斷（樣本太少）。
export const AR_MIN_SOURCE_FPS = 10;
// 編碼受 CPU 限制（outbound-rtp 的 qualityLimitationReason）連續這麼多次也關閉；開 AR 時已經是 cpu 就不算。
export const AR_CPU_SAMPLES = 2;
export const AR_DISABLE_REASONS = Object.freeze({
  "frame-time": "每幀處理時間連續超過預算",
  fps: "送出的畫面每秒格數明顯下降",
  cpu: "編碼受 CPU 限制",
  load: "AR 元件載入失敗",
  worker: "偵測停止回應",
  canvas: "無法經過畫面合成送出",
});

function defaultNow() {
  return globalThis.performance?.now?.() ?? Date.now();
}

function finite(value, fallback = 0) {
  return Number.isFinite(value) ? value : fallback;
}

function clamp(value, low, high) {
  return Math.min(high, Math.max(low, value));
}

function storageOf(name) {
  try {
    return globalThis[name] ?? null;
  } catch {
    // 某些隱私設定下讀取 localStorage 本身就會丟錯。
    return null;
  }
}

// ===== 偏好 =====

/** 主播的「AR 禮物」偏好：預設關；只有存過 "on" 才是開。讀不到 storage 時當作關。 */
export function loadArPreference(storage = storageOf("localStorage")) {
  try {
    return storage?.getItem?.(AR_PREFERENCE_KEY) === "on";
  } catch {
    return false;
  }
}

/** 存偏好；storage 不能寫（例如無痕或容量滿了）時略過，回傳是否存成功。 */
export function storeArPreference(enabled, storage = storageOf("localStorage")) {
  try {
    storage?.setItem?.(AR_PREFERENCE_KEY, enabled ? "on" : "off");
    return !!storage?.setItem;
  } catch {
    return false;
  }
}

// ===== 偵測結果的格式 =====

function point(value) {
  const x = Number(value?.x);
  const y = Number(value?.y);
  return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
}

/** 工作執行緒回傳的一張臉（0～1 的比例）；格式不對回傳 null。 */
export function normalizeFace(value) {
  const box = value?.box;
  const x = Number(box?.x);
  const y = Number(box?.y);
  const w = Number(box?.w);
  const h = Number(box?.h);
  if (![x, y, w, h].every(Number.isFinite) || !(w > 0 && h > 0)) return null;
  const keypoints = Array.isArray(value.keypoints) ? value.keypoints.slice(0, 6).map(point) : [];
  if (keypoints.length !== 6 || keypoints.some((item) => item === null)) return null;
  const score = Number(value.score);
  return { box: { x, y, w, h }, keypoints, score: Number.isFinite(score) ? score : null };
}

/** 多張臉時只取面積最大的一張（主播通常最靠近鏡頭）。 */
export function pickFace(faces) {
  if (!Array.isArray(faces)) return null;
  let best = null;
  for (const item of faces) {
    const face = normalizeFace(item);
    if (face && (!best || face.box.w * face.box.h > best.box.w * best.box.h)) best = face;
  }
  return best;
}

// ===== 座標換算（送出畫面的像素） =====

/**
 * 比例座標的臉 → 送出畫面（width×height）的像素座標，加上傾斜角（roll，雙眼連線）與左右轉頭（yaw，估計）。
 * 角度單位是弧度；roll 為正代表畫面上順時針傾斜（canvas 的 y 軸朝下）。
 */
export function facePose(face, width, height) {
  if (!face || !(width > 0 && height > 0)) return null;
  const scale = ({ x, y }) => ({ x: x * width, y: y * height });
  const [rightEye, leftEye, nose, mouth, rightEar, leftEar] = face.keypoints.map(scale);
  const box = { x: face.box.x * width, y: face.box.y * height, w: face.box.w * width, h: face.box.h * height };
  const center = { x: box.x + box.w / 2, y: box.y + box.h / 2 };
  const dx = leftEye.x - rightEye.x;
  const dy = leftEye.y - rightEye.y;
  const eyeDistance = Math.hypot(dx, dy);
  const roll = eyeDistance > 0 ? Math.atan2(dy, dx) : 0;
  // 鼻尖相對雙眼中點、沿雙眼方向的偏移（以眼距為單位）：正值代表臉轉向畫面右邊。
  const eyeMid = { x: (leftEye.x + rightEye.x) / 2, y: (leftEye.y + rightEye.y) / 2 };
  const offset = eyeDistance > 0 ? ((nose.x - eyeMid.x) * dx + (nose.y - eyeMid.y) * dy) / (eyeDistance * eyeDistance) : 0;
  const yaw = clamp(offset / YAW_FULL_OFFSET, -1, 1) * MAX_YAW;
  return {
    box, center, width: box.w, height: box.h, roll, yaw, eyeDistance,
    rightEye, leftEye, nose, mouth, rightEar, leftEar,
  };
}

/** 頭頂（皇冠、派對帽的底邊中點）：臉框中心沿「臉的上方」移動，跟著頭傾斜。 */
export function headTop(pose) {
  const distance = HEAD_TOP_RATIO * pose.height;
  return {
    x: pose.center.x + Math.sin(pose.roll) * distance,
    y: pose.center.y - Math.cos(pose.roll) * distance,
    angle: pose.roll,
    width: pose.width,
  };
}

/**
 * 火箭的發射點：一側肩膀（臉框往下、往旁邊推算）。臉在畫面左半邊時用右側肩膀，反之用左側，讓火箭留在畫面裡；
 * 推算出的位置超出畫面時拉回邊緣內。side 是畫面上的左右。
 */
export function shoulderPoint(pose, width, height) {
  const side = pose.center.x <= width / 2 ? "right" : "left";
  const direction = side === "right" ? 1 : -1;
  return {
    x: clamp(pose.center.x + direction * SHOULDER_SIDE_RATIO * pose.width, width * EDGE_MARGIN, width * (1 - EDGE_MARGIN)),
    y: Math.min(pose.center.y + SHOULDER_DOWN_RATIO * pose.height, height * (1 - EDGE_MARGIN / 2)),
    side,
  };
}

/**
 * 玫瑰的位置：比較看得到的那隻耳朵（臉轉向畫面右邊時是畫面左邊那隻），往上、往外移一點。
 * side 是畫面上的左右；angle 讓玫瑰跟著頭傾斜。
 */
export function earPoint(pose) {
  const side = pose.yaw > 0 ? "left" : "right";
  const ear = side === "left" ? pose.rightEar : pose.leftEar;
  const outward = side === "left" ? -1 : 1;
  const ux = Math.cos(pose.roll);
  const uy = Math.sin(pose.roll);
  const up = EAR_UP_RATIO * pose.height;
  const out = EAR_OUT_RATIO * pose.width * outward;
  return {
    x: ear.x + ux * out + Math.sin(pose.roll) * up,
    y: ear.y + uy * out - Math.cos(pose.roll) * up,
    side,
    angle: pose.roll,
  };
}

// ===== 平滑與偵測延遲 =====

function blend(from, to, alpha) {
  return from + (to - from) * alpha;
}

function cloneFace(face) {
  return { box: { ...face.box }, keypoints: face.keypoints.map((item) => ({ ...item })), score: face.score };
}

/**
 * 偵測結果 → 每一格要畫的臉。
 * - observe：收到工作執行緒的結果（可能沒有臉）。
 * - current：每一格繪製時呼叫，往最新結果平滑移動；偵測還沒回來時用上一次的位置。
 *   最新結果持續沒有臉超過 FACE_LOST_MS、或超過 DETECTION_STALE_MS 沒有任何結果時回傳 null（不畫）。
 */
export class FaceTracker {
  constructor({
    positionMs = SMOOTH_POSITION_MS, sizeMs = SMOOTH_SIZE_MS, lostMs = FACE_LOST_MS, staleMs = DETECTION_STALE_MS,
  } = {}) {
    this.positionMs = positionMs;
    this.sizeMs = sizeMs;
    this.lostMs = lostMs;
    this.staleMs = staleMs;
    this.reset();
  }

  reset() {
    this.target = null;
    this.display = null;
    this.lastResultAt = null;
    this.missedSince = null;
    this.smoothedAt = null;
  }

  observe(faces, time) {
    this.lastResultAt = time;
    const face = pickFace(faces);
    if (face) {
      this.target = face;
      this.missedSince = null;
    } else if (this.missedSince === null) {
      this.missedSince = time;
    }
  }

  /** 是否有可畫的臉（不改變平滑狀態）。 */
  visible(time) {
    if (!this.target || this.lastResultAt === null) return false;
    if (time - this.lastResultAt > this.staleMs) return false;
    return this.missedSince === null || time - this.missedSince < this.lostMs;
  }

  current(time) {
    if (!this.visible(time)) {
      // 臉不見了：下次出現時直接跳到新位置，不從舊位置滑過去。
      if (this.target && this.missedSince !== null && time - this.missedSince >= this.lostMs) {
        this.target = null;
        this.display = null;
        this.smoothedAt = null;
      }
      return null;
    }
    if (!this.display) {
      this.display = cloneFace(this.target);
      this.smoothedAt = time;
      return this.display;
    }
    const elapsed = Math.max(0, time - this.smoothedAt);
    this.smoothedAt = time;
    const move = 1 - Math.exp(-elapsed / this.positionMs);
    const grow = 1 - Math.exp(-elapsed / this.sizeMs);
    const { box, keypoints } = this.display;
    const target = this.target;
    const centerX = blend(box.x + box.w / 2, target.box.x + target.box.w / 2, move);
    const centerY = blend(box.y + box.h / 2, target.box.y + target.box.h / 2, move);
    box.w = blend(box.w, target.box.w, grow);
    box.h = blend(box.h, target.box.h, grow);
    box.x = centerX - box.w / 2;
    box.y = centerY - box.h / 2;
    keypoints.forEach((item, index) => {
      item.x = blend(item.x, target.keypoints[index].x, move);
      item.y = blend(item.y, target.keypoints[index].y, move);
    });
    this.display.score = target.score;
    return this.display;
  }
}

// ===== 四級、排隊與連送 =====

/** 依價格對應 AR 演出（沿用 gift-fx 的分級）。 */
export function arShowFor(price) {
  return AR_SHOWS[giftTier(price).name];
}

/** gift:show 的資料 → 排隊用的事件；格式不對回傳 null。寄件人名稱不畫進影像，只用來判斷連送。 */
export function arGiftEvent(data) {
  const gift = data?.gift;
  if (!gift || typeof gift.code !== "string" || !gift.code) return null;
  const price = Number(gift.price);
  return {
    sender: typeof data.sender === "string" ? data.sender : "",
    code: gift.code,
    price: Number.isFinite(price) ? price : 0,
    count: 1,
    receivedAt: null,
  };
}

/** 出現、停留、消失：回傳目前階段、該階段的進度（0～1）與整體透明度。 */
export function showEnvelope(elapsed, duration) {
  const total = Math.max(1, duration);
  const enter = Math.min(ENTER_MS, total * 0.3);
  const exit = Math.min(EXIT_MS, total * 0.3);
  if (elapsed >= total) return { phase: "done", progress: 1, opacity: 0 };
  if (elapsed < enter) return { phase: "enter", progress: clamp(elapsed / enter, 0, 1), opacity: clamp(elapsed / enter, 0, 1) };
  if (elapsed >= total - exit) {
    const progress = clamp((elapsed - (total - exit)) / exit, 0, 1);
    return { phase: "exit", progress, opacity: 1 - progress };
  }
  return { phase: "hold", progress: clamp((elapsed - enter) / Math.max(1, total - enter - exit), 0, 1), opacity: 1 };
}

/**
 * 一次一個 AR 演出（沿用 gift-fx 的規則）：
 * - 和最後一則（排隊中或正在播）同一人、同一種禮物：只加 ×N，不重播、不延長、不重複堆疊。
 * - 正在播時新的禮物排隊，最多 MAX_QUEUED_GIFT_ALERTS 則；排隊超過 GIFT_QUEUE_TTL_MS 就過期。
 * - 後面還有人排隊時縮短成 GIFT_ALERT_RUSH_MS（gift-fx 的 giftFxDuration）。
 */
export class ArShowQueue {
  constructor({ now = defaultNow, maxQueue = MAX_QUEUED_GIFT_ALERTS, ttlMs = GIFT_QUEUE_TTL_MS } = {}) {
    this.now = now;
    this.maxQueue = maxQueue;
    this.ttlMs = ttlMs;
    this.queue = [];
    this.playing = null;
  }

  // 回傳 "shown"、"queued"、"combo" 或 "dropped"。
  push(data, time = this.now()) {
    const event = arGiftEvent(data);
    if (!event) return "dropped";
    event.receivedAt = time;
    this.advance(time);
    const last = this.queue.length ? this.queue.at(-1) : this.playing?.event;
    if (last && last.sender === event.sender && last.code === event.code && last.count < MAX_GIFT_COMBO) {
      last.count += 1;
      return "combo";
    }
    if (!this.playing) {
      this.start(event, time);
      return "shown";
    }
    if (this.queue.length >= this.maxQueue) return "dropped";
    this.queue.push(event);
    return "queued";
  }

  /** 主播的「預覽特效」：只在這一頁，不扣款、不送事件。 */
  preview(name, time = this.now()) {
    const tier = GIFT_3D_TIERS.find((item) => item.name === name);
    if (!tier) return "dropped";
    return this.push({ sender: PREVIEW_SENDER, gift: { code: `preview-${tier.name}`, price: tier.minPrice } }, time);
  }

  start(event, time) {
    const tier = giftTier(event.price);
    this.playing = { event, tier, show: AR_SHOWS[tier.name], startedAt: time, duration: giftFxDuration(tier, this.queue.length) };
  }

  advance(time) {
    if (this.playing && time - this.playing.startedAt >= this.playing.duration) this.playing = null;
    if (this.playing) return;
    this.queue = this.queue.filter((event) => time - event.receivedAt < this.ttlMs);
    const next = this.queue.shift();
    if (next) this.start(next, time);
  }

  /** 每一格繪製時呼叫：目前的演出（含經過時間與出現／消失的階段），沒有時回傳 null。 */
  current(time = this.now()) {
    this.advance(time);
    if (!this.playing) return null;
    const elapsed = time - this.playing.startedAt;
    return { ...this.playing, elapsed, count: this.playing.event.count, envelope: showEnvelope(elapsed, this.playing.duration) };
  }

  clear() {
    this.queue = [];
    this.playing = null;
  }
}

// ===== 自動關閉的門檻 =====

/** 每幀處理時間：以一秒為一段取平均；連續 seconds 段超過預算回傳 "frame-time"。 */
export class FrameTimeGuard {
  constructor({ budgetMs = AR_FRAME_BUDGET_MS, seconds = AR_SLOW_SECONDS } = {}) {
    this.budgetMs = budgetMs;
    this.seconds = seconds;
    this.reset();
  }

  reset() {
    this.windowStart = null;
    this.windowTotal = 0;
    this.windowFrames = 0;
    this.slow = 0;
    this.stats = { frames: 0, total: 0, worst: 0, windows: 0, worstAverage: 0 };
  }

  record(ms, time) {
    if (!Number.isFinite(ms) || ms < 0) return null;
    this.stats.frames += 1;
    this.stats.total += ms;
    this.stats.worst = Math.max(this.stats.worst, ms);
    if (this.windowStart === null) this.windowStart = time;
    this.windowTotal += ms;
    this.windowFrames += 1;
    if (time - this.windowStart < 1000) return null;
    const average = this.windowTotal / this.windowFrames;
    this.stats.windows += 1;
    this.stats.worstAverage = Math.max(this.stats.worstAverage, average);
    this.windowStart = time;
    this.windowTotal = 0;
    this.windowFrames = 0;
    this.slow = average > this.budgetMs ? this.slow + 1 : 0;
    return this.slow >= this.seconds ? "frame-time" : null;
  }

  get averageMs() {
    return this.stats.frames ? this.stats.total / this.stats.frames : 0;
  }
}

/**
 * 送出 fps：每秒一筆 { source, drawn, reason }。source 是鏡頭送來的格數，drawn 是畫出（送出）的格數，
 * reason 是 outbound-rtp 的 qualityLimitationReason（沒有連線時為 null）。
 * - drawn 低於 source × ratio 連續 samples 次 → "fps"（鏡頭本身少於 AR_MIN_SOURCE_FPS 時不判斷）。
 * - reason 連續 cpuSamples 次是 "cpu" → "cpu"；開 AR 後第一筆已經是 cpu 時不算（不是 AR 造成的）。
 */
export class RateGuard {
  constructor({ ratio = AR_FPS_RATIO, samples = AR_FPS_SLOW_SAMPLES, minSource = AR_MIN_SOURCE_FPS,
    cpuSamples = AR_CPU_SAMPLES } = {}) {
    this.ratio = ratio;
    this.samples = samples;
    this.minSource = minSource;
    this.cpuSamples = cpuSamples;
    this.reset();
  }

  reset() {
    this.first = true;
    this.cpuAtStart = false;
    this.slow = 0;
    this.cpu = 0;
    this.stats = { samples: 0, worstRatio: null };
  }

  update({ source, drawn, reason = null } = {}) {
    this.stats.samples += 1;
    if (this.first) {
      this.first = false;
      this.cpuAtStart = reason === "cpu";
    }
    if (Number.isFinite(source) && Number.isFinite(drawn) && source >= this.minSource) {
      const ratio = drawn / source;
      this.stats.worstRatio = this.stats.worstRatio === null ? ratio : Math.min(this.stats.worstRatio, ratio);
      this.slow = ratio < this.ratio ? this.slow + 1 : 0;
    } else {
      this.slow = 0;
    }
    this.cpu = reason === "cpu" && !this.cpuAtStart ? this.cpu + 1 : 0;
    if (reason !== "cpu") this.cpuAtStart = false;
    if (this.slow >= this.samples) return "fps";
    if (this.cpu >= this.cpuSamples) return "cpu";
    return null;
  }
}

/** outbound-rtp（影像）裡 framesEncoded 最多的一筆的 qualityLimitationReason；沒有時回傳 null。 */
export function outboundLimitation(report) {
  let best = null;
  report?.forEach?.((entry) => {
    if (entry?.type !== "outbound-rtp" || (entry.kind ?? entry.mediaType) !== "video") return;
    if (!best || finite(entry.framesEncoded) > finite(best.framesEncoded)) best = entry;
  });
  return typeof best?.qualityLimitationReason === "string" ? best.qualityLimitationReason : null;
}

// ===== 和工作執行緒的訊息 =====

export const WORKER_MESSAGES = Object.freeze({
  init: "init", ready: "ready", error: "error", detect: "detect", result: "result", close: "close",
});

/** 主執行緒 → 工作執行緒：偵測一張縮圖。frame 要放進 transfer 清單（不複製像素）。 */
export function detectMessage(id, frame, width, height, timestamp) {
  return { type: WORKER_MESSAGES.detect, id, frame, width, height, timestamp };
}

/** 工作執行緒 → 主執行緒的訊息；格式不對回傳 null。 */
export function parseWorkerMessage(data) {
  switch (data?.type) {
    case WORKER_MESSAGES.ready:
      return { type: "ready" };
    case WORKER_MESSAGES.error:
      return { type: "error", code: typeof data.code === "string" ? data.code : "UNKNOWN" };
    case WORKER_MESSAGES.result:
      if (!Number.isInteger(data.id)) return null;
      return {
        type: "result", id: data.id,
        faces: Array.isArray(data.faces) ? data.faces.slice(0, MAX_FACES).map(normalizeFace).filter(Boolean) : [],
        elapsed: Number.isFinite(data.elapsed) ? data.elapsed : null,
        error: typeof data.error === "string" ? data.error : null,
      };
    default:
      return null;
  }
}

function defaultCreateBitmap(source, width, height) {
  return globalThis.createImageBitmap(source, { resizeWidth: width, resizeHeight: height, resizeQuality: "low" });
}

/**
 * 主執行緒這一側：建立工作執行緒、載入模型，每一格呼叫 offer() 決定要不要送縮圖。
 * 上一張還沒有結果時不送（畫面不等偵測）；結果交給 onResult(faces, time)。
 */
export class FaceDetectionClient {
  constructor({
    createWorker, createBitmap = defaultCreateBitmap, now = defaultNow, onResult = () => {}, onFailure = () => {},
    intervalMs = DETECT_INTERVAL_MS, width = DETECT_WIDTH, loadTimeoutMs = AR_LOAD_TIMEOUT_MS,
    resultTimeoutMs = DETECT_RESULT_TIMEOUT_MS, minDetectionConfidence = MIN_DETECTION_CONFIDENCE,
    setTimer = (callback, ms) => globalThis.setTimeout(callback, ms), clearTimer = (id) => globalThis.clearTimeout(id),
  } = {}) {
    Object.assign(this, {
      createWorker, createBitmap, now, onResult, onFailure, intervalMs, width, loadTimeoutMs, resultTimeoutMs,
      minDetectionConfidence, setTimer, clearTimer,
    });
    this.worker = null;
    this.ready = false;
    this.stopped = false;
    this.loading = null;
    this.nextId = 1;
    this.inFlight = null;
    this.lastSentAt = null;
    this.stats = { sent: 0, results: 0, skippedBusy: 0, failures: 0, totalElapsed: 0, maxElapsed: 0, lastElapsed: null };
  }

  /** 載入 MediaPipe 與模型；完成時 resolve，失敗或逾時 reject（error.code）。重複呼叫回傳同一個 Promise。 */
  start() {
    if (this.loading) return this.loading;
    this.loading = new Promise((resolve, reject) => {
      let timer = null;
      const fail = (code) => {
        if (timer !== null) this.clearTimer(timer);
        timer = null;
        this.stop();
        reject(Object.assign(new Error("AR 偵測載入失敗。"), { code }));
      };
      try {
        this.worker = this.createWorker();
      } catch {
        fail("WORKER_UNSUPPORTED");
        return;
      }
      this.worker.onmessage = (event) => {
        const message = parseWorkerMessage(event?.data);
        if (!message) return;
        if (message.type === "ready" && !this.ready && !this.stopped) {
          this.ready = true;
          if (timer !== null) this.clearTimer(timer);
          timer = null;
          resolve();
        } else if (message.type === "error") {
          if (!this.ready) fail(message.code);
          else this.failed(message.code);
        } else if (message.type === "result") {
          this.received(message);
        }
      };
      this.worker.onerror = () => (this.ready ? this.failed("WORKER_ERROR") : fail("WORKER_ERROR"));
      timer = this.setTimer(() => fail("LOAD_TIMEOUT"), this.loadTimeoutMs);
      this.worker.postMessage({ type: WORKER_MESSAGES.init, minDetectionConfidence: this.minDetectionConfidence });
    });
    return this.loading;
  }

  failed(code) {
    this.stats.failures += 1;
    if (!this.stopped) this.onFailure(code);
  }

  received(message) {
    if (!this.inFlight || message.id !== this.inFlight.id) return;
    this.inFlight = null;
    this.stats.results += 1;
    if (message.elapsed !== null) {
      this.stats.lastElapsed = message.elapsed;
      this.stats.totalElapsed += message.elapsed;
      this.stats.maxElapsed = Math.max(this.stats.maxElapsed, message.elapsed);
    }
    if (!this.stopped) this.onResult(message.faces, this.now());
  }

  /**
   * 每一格繪製時呼叫（只做判斷，縮圖與傳送都是非同步的）：回傳這一格是否送出偵測。
   * 沒準備好、上一張還在偵測、距離上一次不到 intervalMs 時都不送。
   */
  offer(source, sourceWidth, sourceHeight, time = this.now()) {
    if (!this.ready || this.stopped || !source || !(sourceWidth > 0 && sourceHeight > 0)) return false;
    if (this.inFlight && time - this.inFlight.sentAt < this.resultTimeoutMs) {
      this.stats.skippedBusy += 1;
      return false;
    }
    if (this.lastSentAt !== null && time - this.lastSentAt < this.intervalMs) return false;
    const width = Math.min(this.width, Math.round(sourceWidth));
    const height = Math.max(1, Math.round(sourceHeight * (width / sourceWidth)));
    const id = this.nextId++;
    this.inFlight = { id, sentAt: time };
    this.lastSentAt = time;
    let pending;
    try {
      pending = Promise.resolve(this.createBitmap(source, width, height));
    } catch {
      pending = Promise.reject(new Error("bitmap"));
    }
    pending.then((frame) => {
      if (this.stopped || this.inFlight?.id !== id || !this.worker) {
        frame?.close?.();
        return;
      }
      this.worker.postMessage(detectMessage(id, frame, width, height, time), [frame]);
      this.stats.sent += 1;
    }, () => {
      if (this.inFlight?.id === id) this.inFlight = null;
    });
    return true;
  }

  stop() {
    this.stopped = true;
    this.ready = false;
    this.inFlight = null;
    const worker = this.worker;
    this.worker = null;
    try {
      worker?.postMessage?.({ type: WORKER_MESSAGES.close });
    } catch {
      // 工作執行緒已經結束。
    }
    worker?.terminate?.();
  }
}
