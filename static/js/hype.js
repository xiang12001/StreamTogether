/** 熱度列車（#59）：觀看頁與主播頁的熱度條，以及升級時疊在播放器上的慶祝特效（DOM 圖層，不畫進串流）。
 *
 * - 伺服器只在升級時廣播 hype:state；平常每 3 秒 hype:sync 一次，中間用同樣的公式預測下降。
 *   預測的條空了而且還有級數時立即 hype:sync，取得掉級後的正確狀態。
 * - 「減少動態效果」時不放彩帶，只顯示一段文字。文字一律用 textContent。
 * - watch.js／broadcast.js 經 globalThis.StreamTogetherHype.attach 提供 socket 與 live()（目前直播的 stream_id）；
 *   broadcast.js 另外在每次更新畫面時呼叫 check()。
 */
import { request } from "./webrtc-common.js";

export const POLL_MS = 3000;
export const TICK_MS = 500;
export const CELEBRATION_MS = 2600;
export const CONFETTI = Object.freeze(["🎉", "🚂", "✨", "🔥", "🎊"]);

export function predictHeat(view, nowServerMs) {
  if (!view) return 0;
  const start = Math.max(view.updated_at, view.last_activity_at + view.decay_after_ms);
  if (!(nowServerMs > start)) return view.heat;
  return Math.max(0, view.heat - ((nowServerMs - start) / 1000) * view.decay_per_second);
}

function validView(view) {
  return !!view && typeof view === "object" && Number.isInteger(view.level) && Number.isFinite(view.heat)
    && Number.isFinite(view.goal) && view.goal > 0 && Number.isFinite(view.updated_at)
    && Number.isFinite(view.last_activity_at) && Number.isFinite(view.server_time);
}

export class HypeMeter {
  constructor(elements, {
    doc = globalThis.document,
    now = () => Date.now(),
    setTimer = (callback, delay) => globalThis.setTimeout(callback, delay),
    clearTimer = (id) => globalThis.clearTimeout(id),
    random = Math.random,
    reducedMotion = () => !!globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches,
    visible = () => globalThis.document?.visibilityState !== "hidden",
  } = {}) {
    this.el = elements;
    this.doc = doc;
    this.now = now;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.random = random;
    this.reducedMotion = reducedMotion;
    this.visible = visible;
    this.socket = null;
    this.live = () => null;
    this.stream = null;
    this.view = null;
    this.offset = 0;
    this.timer = null;
    this.ticks = 0;
    this.syncing = false;
    this.celebration = null;
  }

  attach({ socket, live }) {
    this.socket = socket;
    this.live = live;
    socket.on("hype:state", (view) => this.apply(view, true));
    socket.on("stream:state", () => this.check());
    socket.on("connect", () => { this.stream = undefined; this.check(); });
    socket.on("disconnect", () => this.stop());
    this.check();
    this.render();
  }

  // 開播、換場、停播時重設；直播中開始定時更新。
  check() {
    const live = this.live() ?? null;
    if (live === this.stream) return;
    this.stream = live;
    this.view = null;
    this.clearCelebration();
    this.stopTimer();
    if (live) {
      void this.sync();
      this.schedule();
    }
    this.render();
  }

  stop() {
    this.stream = null;
    this.view = null;
    this.stopTimer();
    this.clearCelebration();
    this.render();
  }

  stopTimer() {
    this.clearTimer(this.timer);
    this.timer = null;
  }

  schedule() {
    this.timer = this.setTimer(() => this.tick(), TICK_MS);
  }

  tick() {
    this.timer = null;
    if (!this.stream) return;
    this.ticks += 1;
    const empty = this.view && this.view.level > 0 && this.predicted() <= 0;
    if (this.visible() && (empty || this.ticks % (POLL_MS / TICK_MS) === 0)) void this.sync();
    this.render();
    this.schedule();
  }

  async sync() {
    const stream = this.stream;
    if (!stream || this.syncing || !this.socket?.connected) return;
    this.syncing = true;
    try {
      const view = await request(this.socket, "hype:sync", {});
      if (this.stream === stream) this.apply(view, false);
    } catch {
      // 下一次再試。
    } finally {
      this.syncing = false;
    }
  }

  apply(view, broadcast) {
    if (!validView(view) || !this.stream || view.stream_id !== this.stream) return;
    this.offset = view.server_time - this.now();
    this.view = view;
    if (broadcast && Number.isInteger(view.levelled_up)) this.celebrate(view.levelled_up);
    this.render();
  }

  predicted() {
    return predictHeat(this.view, this.now() + this.offset);
  }

  celebrate(level) {
    const layer = this.el.layer;
    if (!layer) return;
    this.clearCelebration();
    const banner = this.doc.createElement("div");
    banner.className = "hype-banner";
    banner.textContent = `🚂 熱度列車 第 ${level} 級！`;
    const nodes = [banner];
    if (!this.reducedMotion()) {
      for (let index = 0; index < 18; index += 1) {
        const piece = this.doc.createElement("span");
        piece.className = "hype-confetti";
        piece.textContent = CONFETTI[index % CONFETTI.length];
        piece.style.left = `${(5 + this.random() * 90).toFixed(1)}%`;
        piece.style.animationDelay = `${Math.round(this.random() * 500)}ms`;
        nodes.push(piece);
      }
    }
    layer.replaceChildren(...nodes);
    const timer = this.setTimer(() => {
      if (this.celebration?.timer === timer) this.clearCelebration();
    }, CELEBRATION_MS);
    this.celebration = { timer };
  }

  clearCelebration() {
    if (this.celebration) this.clearTimer(this.celebration.timer);
    this.celebration = null;
    this.el.layer?.replaceChildren();
  }

  render() {
    const { el, view } = this;
    const live = !!this.stream;
    if (el.meter) el.meter.hidden = !live;
    const level = view?.level ?? 0;
    const max = view?.max_level ?? 5;
    const goal = view?.goal ?? 1;
    const heat = view ? this.predicted() : 0;
    const percent = level >= max ? 100 : Math.max(0, Math.min(100, Math.round((heat / goal) * 100)));
    if (el.level) el.level.textContent = level >= max ? `熱度列車 最高 ${max} 級` : `熱度列車 ${level} 級`;
    if (el.fill) el.fill.style.width = `${percent}%`;
    if (el.track) {
      el.track.setAttribute("aria-valuenow", String(percent));
      el.track.setAttribute("aria-valuetext", level >= max ? `已到最高 ${max} 級` : `第 ${level} 級，熱度 ${percent}%`);
    }
    if (el.meter) el.meter.dataset.level = String(level);
  }
}

export function initHype(doc = globalThis.document, options = {}) {
  const meter = doc?.getElementById?.("hype-meter");
  if (!meter) return null;
  const byId = (id) => doc.getElementById(id);
  return new HypeMeter({
    meter, level: byId("hype-level"), track: byId("hype-track"), fill: byId("hype-fill"), layer: byId("hype-layer"),
  }, { doc, ...options });
}

const pageHype = initHype(globalThis.document);
if (pageHype) globalThis.StreamTogetherHype = pageHype;
