/** 應援棒人海（CROWD-LIGHTSTICKS.md，#114）：播放器底部一片發光的應援棒，每根代表一位觀眾。
 *
 * - 觀看頁（watch.js 經 globalThis.StreamTogetherCrowd.attach 提供 socket 與影片）與主播預覽（broadcast.js）共用。
 *   畫在播放器裡的一條 canvas（約播放器高度 18%），只是頁面上的圖層，不畫進送出的影像。
 * - 三個開關：主播總開關（stream:state 的 crowd.enabled，關時完全不畫）、觀眾個人開關（齒輪選單「顯示應援棒」，
 *   預設開，存在這個瀏覽器；主播預覽沒有個人開關）、模擬觀眾（伺服器設定，畫面只看統計裡的 sim）。
 * - 資料：伺服器每秒的 crowd:stats（真人位置、模擬人數、這一秒的動作）；自己的位置由每秒的 crowd:sync 取得，
 *   ack 的往返時間顯示為「伺服器回應」。「影像延遲」沿用畫質徽章的估計值（同一個每秒的 getStats 報告）。
 * - 外觀：每根是發光的棒子加手臂剪影，前後五排有大小與亮度差；自己的那根標「你」；模擬觀眾是空心、較暗。
 *   最多畫 300 根，其餘顯示「+N」。動作：留言跳一下、送禮變金色幾秒、表情閃一下；模擬觀眾的應援隨機閃幾根。
 * - 搖擺跟著觀眾自己聽到的聲音：Web Audio 分析收到的直播聲音（低頻能量的節拍偵測）；沒有聲音、靜音或
 *   AudioContext 還沒啟用時，用固定速度輕輕搖。顏色模式：紫色、彩虹、跟著節拍換色（主播選）。
 * - 效能：最多每秒 30 格；分頁在背景時停止；系統設定減少動態效果時不搖擺、不跳（改成閃一下）。
 * - 人海顯示時，播放器的字幕與彈幕往上讓出這一條（.video-stage 的 data-crowd）。所有文字用 textContent。
 */
import { STATS_EVENT, readBadge } from "./quality-badge.js";

export const MAX_STICKS = 300;
export const ROWS = 5;
export const FPS = 30;
export const FRAME_MS = 1000 / FPS;
export const CROWD_PREFERENCE_KEY = "streamtogether.crowd";
export const SYNC_INTERVAL_MS = 1000;
export const JUMP_MS = 650;
export const GOLD_MS = 3000;
export const FLASH_MS = 450;
// 沒有節拍時的固定搖擺速度（每秒來回幾次）與最大角度。
export const IDLE_SWAY_HZ = 0.45;
export const SWAY_DEGREES = 14;
// 節拍偵測開始的前幾格只累積平均（約 0.3 秒）。
export const WARMUP_FRAMES = 8;
// 前排到後排：大小、亮度、手的位置（canvas 高度的比例，由上往下）。
export const ROW_STYLES = Object.freeze([
  Object.freeze({ scale: 1, alpha: 1, base: 0.97 }),
  Object.freeze({ scale: 0.86, alpha: 0.84, base: 0.87 }),
  Object.freeze({ scale: 0.74, alpha: 0.7, base: 0.78 }),
  Object.freeze({ scale: 0.64, alpha: 0.58, base: 0.7 }),
  Object.freeze({ scale: 0.56, alpha: 0.48, base: 0.63 }),
]);
export const COLOR_MODES = Object.freeze(["purple", "rainbow", "beat"]);

// ===== 偏好（觀眾個人開關） =====

export function loadCrowdEnabled(storage = globalThis.localStorage, key = CROWD_PREFERENCE_KEY) {
  try {
    return storage?.getItem(key) !== "off";
  } catch {
    return true;
  }
}

export function storeCrowdEnabled(enabled, storage = globalThis.localStorage, key = CROWD_PREFERENCE_KEY) {
  try {
    storage?.setItem(key, enabled ? "on" : "off");
  } catch {
    // 無痕視窗或封鎖網站資料：只影響下次載入。
  }
}

/** 三個開關：直播中、主播開著，而且（觀看頁）觀眾沒關掉。 */
export function crowdVisible({ live = false, master = false, personal = true, page = "watch" } = {}) {
  return !!live && !!master && (page === "studio" || !!personal);
}

// ===== 成員與位置 =====

/** 每秒統計 → 要畫的成員（位置由小到大）。模擬觀眾依序填進沒有真人的位置；超過 max 根只畫 max 根。 */
export function crowdMembers(stats, ownSlot = null, max = MAX_STICKS) {
  const real = [...new Set(Array.isArray(stats?.real) ? stats.real.filter((slot) => Number.isInteger(slot) && slot >= 0) : [])];
  const realCount = Math.max(Number.isInteger(stats?.real_count) ? stats.real_count : 0, real.length);
  const simCount = Number.isInteger(stats?.sim) && stats.sim > 0 ? stats.sim : 0;
  const taken = new Set(real);
  const sims = [];
  for (let slot = 0; sims.length < Math.min(simCount, max); slot += 1) {
    if (!taken.has(slot)) sims.push({ slot, sim: true, self: false });
  }
  const members = [...real.map((slot) => ({ slot, sim: false, self: slot === ownSlot })), ...sims]
    .sort((a, b) => a.slot - b.slot)
    .slice(0, max);
  const total = realCount + simCount;
  return { members, realCount, simCount, total, overflow: Math.max(0, total - members.length) };
}

// 依位置編號得到固定的小偏移（同一個位置每次都一樣），讓人海不會排得太整齊。
export function jitter(slot) {
  const value = Math.sin((slot + 1) * 12.9898) * 43758.5453;
  return value - Math.floor(value);
}

/** 位置 → 畫面座標。編號依序輪流放到前後五排（0 在最前排），同一排由左到右；欄數依最大的位置編號決定，
 *  有人離開時其他人不會跟著移動。人少時整群置中。回傳的順序是後排先畫。 */
export function layoutCrowd(members, width, height) {
  if (!members.length || width <= 0 || height <= 0) return [];
  const span = members[members.length - 1].slot + 1;
  const columns = Math.max(6, Math.ceil(Math.max(span, members.length) / ROWS));
  const spacing = width / columns;
  // 用到的欄數比最少的 6 欄少時，整群往中間移。
  const offset = ((columns - Math.ceil(span / ROWS)) * spacing) / 2;
  return members.map((member) => {
    const row = member.slot % ROWS;
    const column = Math.floor(member.slot / ROWS);
    const style = ROW_STYLES[row];
    // 後排錯開半欄，像階梯座位。
    const shift = row % 2 ? 0.5 : 0;
    const x = offset + (column + 0.25 + shift * 0.5 + jitter(member.slot) * 0.5) * spacing;
    return {
      ...member, row, x, y: style.base * height, spacing, scale: style.scale,
      alpha: style.alpha * (member.sim ? 0.55 : 1),
    };
  }).sort((a, b) => b.row - a.row || a.x - b.x);
}

// ===== 動作：跳、金色、閃 =====

export function jumpLift(elapsed) {
  if (!(elapsed >= 0) || elapsed >= JUMP_MS) return 0;
  return Math.sin((Math.PI * elapsed) / JUMP_MS);
}

export function isGold(elapsed) {
  return elapsed >= 0 && elapsed < GOLD_MS;
}

export function flashBoost(elapsed) {
  if (!(elapsed >= 0) || elapsed >= FLASH_MS) return 0;
  return 1 - elapsed / FLASH_MS;
}

export class CrowdEffects {
  constructor({ random = Math.random } = {}) {
    this.random = random;
    this.jumps = new Map();
    this.golds = new Map();
    this.flashes = new Map();
  }

  /** 這一秒的動作：真人依位置；模擬觀眾的應援隨機挑幾根閃一下（最多畫出來的模擬人數）。 */
  apply(stats, members, now) {
    for (const slot of Array.isArray(stats?.jump) ? stats.jump : []) this.jumps.set(slot, now);
    for (const slot of Array.isArray(stats?.gold) ? stats.gold : []) this.golds.set(slot, now);
    for (const slot of Array.isArray(stats?.flash) ? stats.flash : []) this.flashes.set(slot, now);
    const sims = members.filter((member) => member.sim);
    const cheers = Math.min(Number.isInteger(stats?.sim_cheer) ? stats.sim_cheer : 0, sims.length);
    const pool = [...sims];
    for (let count = 0; count < cheers; count += 1) {
      const [picked] = pool.splice(Math.floor(this.random() * pool.length), 1);
      // 錯開一點時間，不會整片同時亮。
      this.flashes.set(picked.slot, now + this.random() * 800);
    }
  }

  /** 某一根現在的樣子：lift（0～1，跳的高度）、gold、flash（0～1）。減少動態效果時跳改成閃。 */
  style(slot, now, reducedMotion = false) {
    const lift = jumpLift(now - (this.jumps.get(slot) ?? -Infinity));
    return {
      lift: reducedMotion ? 0 : lift,
      gold: isGold(now - (this.golds.get(slot) ?? -Infinity)),
      flash: Math.max(flashBoost(now - (this.flashes.get(slot) ?? -Infinity)), reducedMotion ? lift : 0),
    };
  }

  prune(now) {
    for (const [map, limit] of [[this.jumps, JUMP_MS], [this.golds, GOLD_MS], [this.flashes, FLASH_MS + 1000]]) {
      for (const [slot, at] of map) if (now - at > limit) map.delete(slot);
    }
  }

  clear() {
    this.jumps.clear();
    this.golds.clear();
    this.flashes.clear();
  }
}

// ===== 節拍 =====

/** 收到的直播聲音的低頻能量（約 150 Hz 以下）：比最近的平均高出一截、而且距離上一拍夠久就算一拍。 */
export class BeatDetector {
  constructor(analyser, { sampleRate = analyser?.context?.sampleRate ?? 48000, cutoffHz = 150, threshold = 1.35,
    minEnergy = 0.08, cooldownMs = 280 } = {}) {
    this.analyser = analyser;
    this.data = new Uint8Array(analyser.frequencyBinCount);
    const binHz = sampleRate / (analyser.frequencyBinCount * 2);
    this.bins = Math.max(1, Math.min(this.data.length, Math.round(cutoffHz / binHz)));
    this.threshold = threshold;
    this.minEnergy = minEnergy;
    this.cooldownMs = cooldownMs;
    this.average = 0;
    this.energy = 0;
    this.lastBeat = -Infinity;
    this.interval = 500;
    this.beats = 0;
    // 前幾格只累積平均（剛開始平均是 0，第一格不能算一拍）。
    this.frames = 0;
  }

  read() {
    this.analyser.getByteFrequencyData(this.data);
    let sum = 0;
    for (let index = 0; index < this.bins; index += 1) sum += this.data[index];
    return sum / (this.bins * 255);
  }

  /** 每一格呼叫一次；回傳這一格是不是一拍。 */
  update(now) {
    const energy = this.read();
    this.frames += 1;
    const beat = this.frames > WARMUP_FRAMES && energy >= this.minEnergy && energy > this.average * this.threshold
      && now - this.lastBeat >= this.cooldownMs;
    // 約一秒的移動平均（每秒 30 格）。
    this.average = this.average === 0 ? energy : this.average * 0.95 + energy * 0.05;
    this.energy = energy;
    if (beat) {
      const gap = now - this.lastBeat;
      if (gap < 1500) this.interval = this.interval * 0.7 + gap * 0.3;
      this.lastBeat = now;
      this.beats += 1;
    }
    return beat;
  }

  /** 最近 windowMs 內有節拍：搖擺跟著節拍；否則用固定速度。 */
  active(now, windowMs = 2500) {
    return now - this.lastBeat <= windowMs;
  }
}

/** 搖擺的相位：有節拍時每一拍擺半個來回，沒有時固定速度輕輕搖；減少動態效果時不搖。 */
export class Sway {
  constructor({ reducedMotion = false } = {}) {
    this.reducedMotion = reducedMotion;
    this.phase = 0;
    this.amplitude = 0.55;
    this.hue = 0;
    this.last = null;
  }

  advance(now, { beat = false, beatActive = false, interval = 500 } = {}) {
    const seconds = this.last === null ? 0 : Math.min(0.1, Math.max(0, (now - this.last) / 1000));
    this.last = now;
    const speed = beatActive ? Math.PI / Math.max(0.25, interval / 1000) : 2 * Math.PI * IDLE_SWAY_HZ;
    this.phase += speed * seconds;
    // 跟著節拍換色：每一拍換一個色相。
    if (beat) this.hue = (this.hue + 47) % 360;
    const target = this.reducedMotion ? 0 : (beatActive ? 1 : 0.55);
    this.amplitude += (target - this.amplitude) * Math.min(1, seconds * 4);
    if (this.reducedMotion) this.amplitude = 0;
    return this;
  }

  /** 某一根的角度（弧度）：相鄰的人錯開一點相位。 */
  angle(slot) {
    return this.amplitude * (SWAY_DEGREES * Math.PI / 180) * Math.sin(this.phase + slot * 0.37);
  }
}

/** 顏色（HSL）：金色優先；彩虹依水平位置；跟著節拍換色時全場一起換。 */
export function stickColor(mode, { x = 0, width = 1, hue = 0, gold = false } = {}) {
  if (gold) return { h: 45, s: 95, l: 60 };
  if (mode === "rainbow") return { h: Math.round((Math.max(0, Math.min(1, x / width)) * 330)) % 360, s: 90, l: 62 };
  if (mode === "beat") return { h: (270 + hue) % 360, s: 90, l: 62 };
  return { h: 270, s: 85, l: 66 };
}

function hsl({ h, s, l }, alpha) {
  return `hsla(${h}, ${s}%, ${l}%, ${alpha})`;
}

// ===== 收到的聲音 =====

/** 分析觀眾自己聽到的直播聲音：影片元素的 MediaStream 接到 AnalyserNode（不接喇叭，聲音照常由影片播放）。 */
export class CrowdAudio {
  constructor(video, { AudioContextClass = globalThis.AudioContext || globalThis.webkitAudioContext, doc = globalThis.document } = {}) {
    this.video = video;
    this.AudioContextClass = AudioContextClass;
    this.doc = doc;
    this.context = null;
    this.stream = null;
    this.source = null;
    this.detector = null;
    this.unlockBound = false;
  }

  /** 每一格呼叫：回傳節拍偵測器，聽不到聲音（靜音、音量 0、沒有聲音軌、AudioContext 還沒啟用）時回傳 null。 */
  detectorFor() {
    const video = this.video;
    if (!video || video.muted || video.volume === 0 || !this.AudioContextClass) return null;
    const stream = video.srcObject;
    if (!stream || typeof stream.getAudioTracks !== "function" || !stream.getAudioTracks().some((track) => track.readyState !== "ended")) {
      return null;
    }
    try {
      this.context ??= new this.AudioContextClass();
    } catch {
      this.AudioContextClass = null;
      return null;
    }
    if (this.context.state !== "running") {
      this.bindUnlock();
      return null;
    }
    if (stream !== this.stream) {
      try {
        this.source?.disconnect?.();
        const analyser = this.context.createAnalyser();
        analyser.fftSize = 1024;
        analyser.smoothingTimeConstant = 0.6;
        this.source = this.context.createMediaStreamSource(stream);
        this.source.connect(analyser);
        this.stream = stream;
        this.detector = new BeatDetector(analyser, { sampleRate: this.context.sampleRate });
      } catch {
        this.stream = stream;
        this.detector = null;
      }
    }
    return this.detector;
  }

  // 瀏覽器要求先有使用者操作才能啟用聲音分析：頁面第一次被點或按鍵時再試。
  bindUnlock() {
    if (this.unlockBound || !this.doc?.addEventListener) return;
    this.unlockBound = true;
    const unlock = () => {
      this.unlockBound = false;
      void this.context?.resume?.()?.catch?.(() => {});
    };
    this.doc.addEventListener("pointerdown", unlock, { once: true, capture: true });
    this.doc.addEventListener("keydown", unlock, { once: true, capture: true });
  }

  close() {
    try {
      this.source?.disconnect?.();
    } catch {
      // 已經斷開。
    }
    this.source = null;
    this.stream = null;
    this.detector = null;
  }
}

// ===== 畫面 =====

function clamp(value, low, high) {
  return Math.min(high, Math.max(low, value));
}

function formatMs(value) {
  return Number.isFinite(value) ? `${Math.round(value)} ms` : "—";
}

export function median(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

export class CrowdView {
  constructor({ root = null, canvas = null, counter = null, overflow = null, selfLabel = null, videoMetric = null,
    serverMetric = null, stage = null } = {}, {
    page = "watch", doc = globalThis.document, now = () => globalThis.performance?.now?.() ?? Date.now(),
    requestFrame = (callback) => globalThis.requestAnimationFrame?.(callback) ?? null,
    cancelFrame = (id) => globalThis.cancelAnimationFrame?.(id),
    reducedMotion = !!globalThis.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches,
    audio = null, random = Math.random, pixelRatio = () => globalThis.devicePixelRatio || 1,
  } = {}) {
    this.el = { root, canvas, counter, overflow, selfLabel, videoMetric, serverMetric, stage };
    this.page = page;
    this.doc = doc;
    this.now = now;
    this.requestFrame = requestFrame;
    this.cancelFrame = cancelFrame;
    this.reducedMotion = reducedMotion;
    this.audio = audio;
    this.pixelRatio = pixelRatio;
    this.effects = new CrowdEffects({ random });
    this.sway = new Sway({ reducedMotion });
    this.stats = null;
    this.slot = null;
    this.color = "purple";
    this.visible = false;
    this.frameId = null;
    this.lastFrame = -Infinity;
    this.frames = 0;
    this.placed = [];
    this.crowd = crowdMembers(null);
    this.size = { width: 0, height: 0 };
    this.labelPosition = "";
    this.metrics = { videoMs: null, serverMs: null };
    doc?.addEventListener?.("visibilitychange", () => this.schedule());
    if (root) root.hidden = true;
    this.renderText();
  }

  setColor(mode) {
    this.color = COLOR_MODES.includes(mode) ? mode : "purple";
  }

  setSlot(slot) {
    const value = Number.isInteger(slot) ? slot : null;
    if (value === this.slot) return;
    this.slot = value;
    this.update();
  }

  setStats(stats) {
    this.stats = stats ?? null;
    this.update();
    if (stats) this.effects.apply(stats, this.crowd.members, this.now());
    else this.effects.clear();
  }

  update() {
    this.crowd = crowdMembers(this.stats, this.slot);
    this.placed = [];
    this.renderText();
  }

  setMetrics(values) {
    Object.assign(this.metrics, values);
    const { videoMetric, serverMetric } = this.el;
    if (videoMetric) videoMetric.textContent = `影像延遲 ${formatMs(this.metrics.videoMs)}`;
    if (serverMetric) serverMetric.textContent = `伺服器回應 ${formatMs(this.metrics.serverMs)}`;
  }

  renderText() {
    const { counter, overflow } = this.el;
    if (counter) counter.textContent = `真人 ${this.crowd.realCount}＋模擬 ${this.crowd.simCount}`;
    if (overflow) {
      overflow.textContent = this.crowd.overflow ? `+${this.crowd.overflow}` : "";
      overflow.hidden = !this.crowd.overflow;
    }
  }

  setVisible(on) {
    const visible = !!on;
    if (visible === this.visible) return;
    this.visible = visible;
    const { root, stage, selfLabel } = this.el;
    if (root) root.hidden = !visible;
    // 字幕與彈幕往上讓出人海這一條（CSS 看 data-crowd）。
    if (visible) stage?.setAttribute?.("data-crowd", "on");
    else stage?.removeAttribute?.("data-crowd");
    if (!visible) {
      this.stop();
      this.effects.clear();
      if (selfLabel) selfLabel.hidden = true;
      this.audio?.close?.();
    } else {
      this.placed = [];
      this.schedule();
    }
  }

  running() {
    return this.visible && !this.doc?.hidden;
  }

  /** 分頁在背景或人海不顯示時停止；回到前景時繼續。 */
  schedule() {
    if (!this.running()) {
      this.stop();
      return;
    }
    if (this.frameId === null) this.frameId = this.requestFrame((time) => this.frame(time));
  }

  stop() {
    if (this.frameId !== null) {
      this.cancelFrame(this.frameId);
      this.frameId = null;
    }
  }

  frame(time) {
    this.frameId = null;
    if (!this.running()) return;
    // 最多每秒 30 格：螢幕更新率較高時跳過中間的格。
    if (time - this.lastFrame >= FRAME_MS - 2) {
      this.lastFrame = time;
      this.frames += 1;
      this.draw(time);
    }
    this.schedule();
  }

  measure() {
    const canvas = this.el.canvas;
    const width = canvas?.clientWidth ?? 0;
    const height = canvas?.clientHeight ?? 0;
    if (width !== this.size.width || height !== this.size.height) {
      this.size = { width, height };
      this.placed = [];
      const ratio = clamp(this.pixelRatio(), 1, 2);
      if (canvas) {
        canvas.width = Math.round(width * ratio);
        canvas.height = Math.round(height * ratio);
      }
      this.ratio = ratio;
    }
    if (!this.placed.length && this.crowd.members.length) this.placed = layoutCrowd(this.crowd.members, width, height);
    return this.size;
  }

  draw(now) {
    const { width, height } = this.measure();
    const detector = this.audio?.detectorFor?.() ?? null;
    const beat = detector ? detector.update(now) : false;
    this.sway.advance(now, { beat, beatActive: !!detector?.active(now), interval: detector?.interval ?? 500 });
    this.placeLabel(width, height);
    if (this.frames % 30 === 0) this.effects.prune(now);
    const context = this.el.canvas?.getContext?.("2d");
    if (!context || !width || !height) return;
    const ratio = this.ratio || 1;
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.clearRect(0, 0, width, height);
    // 觀眾席的暗影：底部往上漸淡，前排的手臂從這裡伸出來。
    const shade = context.createLinearGradient(0, height * 0.4, 0, height);
    shade.addColorStop(0, "rgba(6, 4, 14, 0)");
    shade.addColorStop(1, "rgba(6, 4, 14, 0.85)");
    context.fillStyle = shade;
    context.fillRect(0, 0, width, height);
    context.lineCap = "round";
    for (const member of this.placed) this.drawStick(context, member, now, width, height);
    context.globalCompositeOperation = "source-over";
  }

  drawStick(context, member, now, width, height) {
    const style = this.effects.style(member.slot, now, this.reducedMotion);
    const scale = member.scale;
    // 棒子的長度跟著欄距：人多時短一點，看起來是一根根的應援棒，不會連成一片。
    const length = clamp(Math.min(height * 0.38, member.spacing * 3.2), 14, 64) * scale;
    const thickness = clamp(member.spacing * 0.34, 3, 9) * scale;
    const handX = member.x;
    const handY = member.y - style.lift * height * 0.14;
    const angle = this.sway.angle(member.slot);
    const tipX = handX + Math.sin(angle) * length;
    const tipY = handY - Math.cos(angle) * length;
    const brightness = clamp(member.alpha * (1 + style.flash * 0.9), 0, 1.6);
    const shoulder = handX + (jitter(member.slot) - 0.5) * member.spacing * 0.7;
    context.globalCompositeOperation = "source-over";
    // 前兩排的頭：觀眾席的剪影（跳的時候一起往上）。
    if (member.row < 2) {
      const radius = clamp(member.spacing * 0.34, 5, 18) * scale;
      context.fillStyle = `rgba(16, 11, 30, ${0.96 * Math.min(1, member.alpha + 0.2)})`;
      context.beginPath();
      context.ellipse(shoulder + radius * 0.6, height - radius * 0.55 - style.lift * height * 0.1, radius * 0.86, radius, 0, 0, Math.PI * 2);
      context.fill();
    }
    // 手臂剪影：從觀眾席下方伸到握棒的手（比背景亮一點的深紫，才看得出輪廓）。
    context.strokeStyle = `rgba(44, 32, 70, ${0.95 * Math.min(1, member.alpha + 0.25)})`;
    context.lineWidth = thickness * 1.5;
    context.beginPath();
    context.moveTo(shoulder, height + thickness * 2);
    context.lineTo(handX, handY);
    context.stroke();
    context.fillStyle = context.strokeStyle;
    context.beginPath();
    context.arc(handX, handY, thickness * 0.95, 0, Math.PI * 2);
    context.fill();
    const color = stickColor(this.color, { x: handX, width, hue: this.sway.hue, gold: style.gold });
    context.globalCompositeOperation = "lighter";
    const line = (lineWidth, strokeStyle) => {
      context.lineWidth = lineWidth;
      context.strokeStyle = strokeStyle;
      context.beginPath();
      context.moveTo(handX, handY);
      context.lineTo(tipX, tipY);
      context.stroke();
    };
    if (member.sim) {
      // 模擬觀眾：較暗的空心棒子，光暈小。
      line(thickness * 2.4, hsl(color, 0.08 * brightness));
      line(thickness, hsl(color, 0.55 * brightness));
      context.globalCompositeOperation = "destination-out";
      line(thickness * 0.45, "rgba(0, 0, 0, 1)");
      return;
    }
    // 光暈用相加混色（重疊的地方更亮）；芯用一般混色，保留顏色不會疊成白色。
    line(thickness * 3.4, hsl(color, 0.09 * brightness));
    line(thickness * 1.9, hsl(color, 0.2 * brightness));
    context.globalCompositeOperation = "source-over";
    line(thickness, hsl({ ...color, l: Math.min(88, color.l + 10) }, Math.min(1, 0.95 * brightness)));
    // 棒頭最亮的一點。
    context.fillStyle = hsl({ ...color, l: 94 }, Math.min(1, 0.9 * brightness));
    context.beginPath();
    context.arc(tipX, tipY, thickness * 0.62, 0, Math.PI * 2);
    context.fill();
    if (member.self) {
      // 自己的那根：白色的芯與棒頭的光圈。
      line(thickness * 0.45, `rgba(255, 255, 255, ${Math.min(1, 0.9 * brightness)})`);
      context.lineWidth = Math.max(1.5, thickness * 0.35);
      context.strokeStyle = "rgba(255, 255, 255, 0.85)";
      context.beginPath();
      context.arc(tipX, tipY, thickness * 1.8, 0, Math.PI * 2);
      context.stroke();
    }
  }

  /** 「你」標在自己那根的手的上方（不跟著搖，只在位置改變時更新）。 */
  placeLabel(width, height) {
    const label = this.el.selfLabel;
    if (!label) return;
    const own = this.placed.find((member) => member.self);
    if (!own || !width || !height) {
      label.hidden = true;
      return;
    }
    const left = `${((own.x / width) * 100).toFixed(2)}%`;
    const bottom = `${(((height - own.y) / height) * 100 + 36 * own.scale).toFixed(2)}%`;
    const position = `${left} ${bottom}`;
    if (position !== this.labelPosition) {
      this.labelPosition = position;
      label.style.left = left;
      label.style.bottom = bottom;
    }
    label.hidden = false;
  }
}

// ===== 接上頁面 =====

export class CrowdController {
  constructor(view, { page = "watch", toggle = null, storage = globalThis.localStorage, now = () => globalThis.performance?.now?.() ?? Date.now(),
    setTimer = (callback, delay) => globalThis.setInterval(callback, delay), clearTimer = (id) => globalThis.clearInterval(id),
    win = globalThis.window } = {}) {
    this.view = view;
    this.page = page;
    this.toggle = toggle;
    this.storage = storage;
    this.now = now;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.personal = page === "studio" ? true : loadCrowdEnabled(storage);
    this.live = false;
    this.streamId = null;
    this.master = false;
    this.color = "purple";
    this.socket = null;
    this.timer = null;
    this.rtts = [];
    this.previous = null;
    if (toggle) {
      toggle.checked = this.personal;
      toggle.addEventListener?.("change", () => this.setPersonal(!!toggle.checked));
    }
    // 「影像延遲」：和畫質徽章用同一個每秒的 getStats 報告（watch.js 送出），不另外讀取。
    if (page === "watch") win?.addEventListener?.(STATS_EVENT, (event) => this.playback(event?.detail));
  }

  attach({ socket }) {
    if (!socket || this.socket) return this;
    this.socket = socket;
    socket.on("stream:state", (state) => this.onState(state));
    socket.on("crowd:stats", (stats) => this.onStats(stats));
    return this;
  }

  setPersonal(on) {
    this.personal = !!on;
    storeCrowdEnabled(this.personal, this.storage);
    this.refresh();
  }

  visible() {
    return crowdVisible({ live: this.live, master: this.master, personal: this.personal, page: this.page });
  }

  onState(state) {
    const streamId = state?.live ? state.stream_id ?? null : null;
    if (streamId !== this.streamId) {
      this.view.setStats(null);
      this.view.setSlot(null);
    }
    this.streamId = streamId;
    this.live = !!streamId;
    this.master = state?.crowd?.enabled === true;
    this.color = COLOR_MODES.includes(state?.crowd?.color) ? state.crowd.color : "purple";
    if (!this.master) this.view.setStats(null);
    this.refresh();
  }

  onStats(stats) {
    if (!stats || stats.stream_id !== this.streamId || !this.master) return;
    this.view.setStats(stats);
  }

  refresh() {
    const visible = this.visible();
    this.view.setColor(this.color);
    this.view.setVisible(visible);
    if (visible) this.startSync();
    else this.stopSync();
  }

  startSync() {
    if (this.timer !== null) return;
    this.timer = this.setTimer(() => this.sync(), SYNC_INTERVAL_MS);
    this.sync();
  }

  stopSync() {
    if (this.timer === null) return;
    this.clearTimer(this.timer);
    this.timer = null;
    this.rtts = [];
  }

  /** 每秒一次：取得自己的位置，ack 的往返時間是「伺服器回應」（最近 5 次的中位數）。 */
  sync() {
    const socket = this.socket;
    if (!socket?.connected || typeof socket.timeout !== "function") return;
    const started = this.now();
    const streamId = this.streamId;
    socket.timeout(3000).emit("crowd:sync", {}, (error, result) => {
      if (error || !result?.ok) {
        this.view.setMetrics({ serverMs: null });
        return;
      }
      this.rtts = [...this.rtts, this.now() - started].slice(-5);
      this.view.setMetrics({ serverMs: median(this.rtts) });
      if (result.stream_id === streamId && streamId === this.streamId) this.view.setSlot(result.slot);
    });
  }

  playback(report) {
    if (!report) return;
    try {
      const { sample, view } = readBadge(report, this.previous);
      this.previous = sample;
      this.view.setMetrics({ videoMs: view.videoMs });
    } catch {
      // 報告格式不對：保留上一次的數字。
    }
  }
}

// ===== 主播總開關（主播後台左欄「應援棒人海」） =====

export const STUDIO_PREFERENCE_KEY = "streamtogether.crowd.studio";
export const COLOR_LABELS = Object.freeze({ purple: "紫色", rainbow: "彩虹", beat: "跟著節拍換色" });

/** 主播的偏好（開關與顏色），記在這個瀏覽器：開播後若是開著，就替新的一場打開。預設關、紫色。 */
export function loadHostPreference(storage = globalThis.localStorage, key = STUDIO_PREFERENCE_KEY) {
  try {
    const value = JSON.parse(storage?.getItem(key) || "null");
    return {
      enabled: value?.enabled === true,
      color: COLOR_MODES.includes(value?.color) ? value.color : "purple",
    };
  } catch {
    return { enabled: false, color: "purple" };
  }
}

export function storeHostPreference(preference, storage = globalThis.localStorage, key = STUDIO_PREFERENCE_KEY) {
  try {
    storage?.setItem(key, JSON.stringify({ enabled: !!preference.enabled, color: preference.color }));
  } catch {
    // 只影響下次開播。
  }
}

/**
 * 「應援棒人海：開／關」與顏色模式。直播中送 crowd:state（伺服器只接受目前開播的主播，並限流），
 * 畫面以伺服器的 stream:state 為準；沒開播時只記偏好，下一場開播後自動送出。
 */
export class CrowdHostControls {
  constructor({ button = null, color = null, status = null, chip = null } = {}, { storage = globalThis.localStorage } = {}) {
    this.el = { button, color, status, chip };
    this.storage = storage;
    this.preference = loadHostPreference(storage);
    this.socket = null;
    this.streamId = null;
    this.server = { enabled: false, color: "purple" };
    this.pending = false;
    this.error = "";
    this.applied = null;
    button?.addEventListener?.("click", () => this.toggle());
    color?.addEventListener?.("change", () => this.pick(color.value));
    this.render();
  }

  attach({ socket }) {
    if (!socket || this.socket) return this;
    this.socket = socket;
    socket.on("stream:state", (state) => this.onState(state));
    return this;
  }

  /** 是不是這一頁正在直播（主播連線就是這個 socket）。 */
  onState(state) {
    const mine = !!state?.live && !!state.broadcaster_id && state.broadcaster_id === this.socket?.id;
    this.streamId = mine ? state.stream_id ?? null : null;
    this.server = {
      enabled: mine && state?.crowd?.enabled === true,
      color: COLOR_MODES.includes(state?.crowd?.color) ? state.crowd.color : "purple",
    };
    // 新的一場：偏好是開著就替這一場打開（每一場在伺服器從關閉開始）。
    if (this.streamId && this.applied !== this.streamId) {
      this.applied = this.streamId;
      if (this.preference.enabled && !this.server.enabled) this.send(this.preference);
    }
    if (!this.streamId) this.error = "";
    this.render();
  }

  /** 畫面上的狀態：直播中以伺服器為準；人海關著時顏色顯示偏好（打開時就用這個顏色）。 */
  current() {
    if (!this.streamId) return this.preference;
    return { enabled: this.server.enabled, color: this.server.enabled ? this.server.color : this.preference.color };
  }

  toggle() {
    if (this.pending) return;
    this.change({ enabled: !this.current().enabled, color: this.current().color });
  }

  pick(value) {
    if (!COLOR_MODES.includes(value) || this.pending) return;
    this.change({ enabled: this.current().enabled, color: value }, { send: this.server.enabled });
  }

  /** 改偏好；直播中送給伺服器，被拒絕（例如限流）時偏好退回原本的，和伺服器、觀眾看到的一致。 */
  change(next, { send = true } = {}) {
    const previous = this.preference;
    this.preference = next;
    storeHostPreference(next, this.storage);
    if (this.streamId && send) this.send(next, previous);
    else this.render();
  }

  send({ enabled, color }, previous = null) {
    const socket = this.socket;
    if (!socket?.connected || !this.streamId) return;
    this.pending = true;
    this.error = "";
    this.render();
    socket.emit("crowd:state", { stream_id: this.streamId, enabled, color }, (reply) => {
      this.pending = false;
      if (!reply?.ok) {
        this.error = typeof reply?.error === "string" ? reply.error : "無法切換應援棒人海，請稍後再試。";
        if (previous) {
          this.preference = previous;
          storeHostPreference(previous, this.storage);
        }
      }
      this.render();
    });
  }

  render() {
    const { button, color, status, chip } = this.el;
    const { enabled, color: mode } = this.current();
    if (button) {
      button.textContent = `應援棒人海：${enabled ? "開" : "關"}`;
      button.setAttribute?.("aria-pressed", String(enabled));
      button.disabled = this.pending;
    }
    if (color && color.value !== mode) color.value = mode;
    if (status) {
      let text = this.error;
      if (!text && !this.streamId) text = enabled ? "開播後自動打開。" : "開播後可以打開。";
      if (!text && enabled) text = `觀眾的播放器底部正在顯示應援棒（${COLOR_LABELS[mode]}）；觀眾可以在齒輪選單關掉。`;
      if (status.textContent !== text) status.textContent = text;
    }
    if (chip) {
      const text = this.streamId && enabled ? "開" : "";
      if (chip.textContent !== text) chip.textContent = text;
      chip.hidden = !text;
      chip.classList?.toggle?.("is-on", !!text);
    }
  }
}

/** 觀看頁與主播預覽的掛勾：找到頁面上的人海元素並建立；沒有這些元素的頁面不做任何事。 */
export function initCrowd(doc = globalThis.document, options = {}) {
  const byId = (id) => doc?.getElementById?.(id) ?? null;
  const root = byId("crowd-layer");
  if (!root) return null;
  const page = doc.querySelector?.(".studio-page") ? "studio" : "watch";
  const video = page === "watch" ? byId("remote-video") : null;
  const view = new CrowdView({
    root, canvas: byId("crowd-canvas"), counter: byId("crowd-counter"), overflow: byId("crowd-overflow"),
    selfLabel: byId("crowd-self"), videoMetric: byId("crowd-video-latency"), serverMetric: byId("crowd-server-latency"),
    stage: root.parentNode,
  }, { page, doc, audio: video ? new CrowdAudio(video, { doc }) : null, ...options });
  const controller = new CrowdController(view, { page, toggle: byId("crowd-toggle"), ...options });
  // 主播後台：左欄的總開關與顏色模式；預覽區的人海和觀眾看到的同一片（只在這一頁，不畫進送出的畫面）。
  const host = page === "studio" && byId("crowd-master") ? new CrowdHostControls({
    button: byId("crowd-master"), color: byId("crowd-color"), status: byId("crowd-status"),
    chip: doc.querySelector?.('[data-chip="crowd"]') ?? null,
  }, options) : null;
  return {
    view, controller, host,
    attach: (context) => {
      controller.attach(context ?? {});
      host?.attach(context ?? {});
    },
  };
}

// 瀏覽器載入時建立；測試在 Node import 時沒有 document，不做任何事。
const pageCrowd = initCrowd(globalThis.document);
if (pageCrowd) globalThis.StreamTogetherCrowd = pageCrowd;
