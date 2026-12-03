/** 環境光（PREMIUM-PLAYER.md）：播放器後方一圈柔和光暈，取影片本身的顏色。
 *
 * - 每 250 ms 把影片畫到 16×9 的小 canvas；canvas 由 CSS 放大並 blur(60px)，透明度黑色主題約 0.7、淺色約 0.45（premium-player.css）。
 * - 分頁在背景、影片沒在播、全螢幕時停止更新；prefers-reduced-motion 時只取一次、不更新。
 * - 齒輪選單的「環境光」可以關閉；偏好記在這個瀏覽器（localStorage，讀寫失敗時照常開著）。
 * - 只讀畫面、不讀像素，不碰連線與 Socket.IO；影片來自 WebRTC，畫到 canvas 不會跨來源。
 */
export const AMBIENT_KEY = "streamtogether.ambientLight";
export const AMBIENT_INTERVAL_MS = 250;
export const AMBIENT_WIDTH = 16;
export const AMBIENT_HEIGHT = 9;

export function loadAmbientEnabled(storage = globalThis.localStorage) {
  try {
    return storage?.getItem(AMBIENT_KEY) !== "off";
  } catch {
    return true;
  }
}

export function storeAmbientEnabled(enabled, storage = globalThis.localStorage) {
  try {
    storage?.setItem(AMBIENT_KEY, enabled ? "on" : "off");
  } catch {
    // 無痕或停用儲存時只在這一頁有效。
  }
}

/** 該不該持續更新：開著、分頁在前景、影片在播放而且有畫面、不是全螢幕。 */
export function shouldRun({ enabled = false, hidden = false, playing = false, fullscreen = false } = {}) {
  return !!(enabled && !hidden && playing && !fullscreen);
}

export class AmbientLight {
  constructor({ video, canvas, player = null, toggle = null }, {
    doc = globalThis.document, storage = globalThis.localStorage, interval = AMBIENT_INTERVAL_MS,
    reducedMotion = () => !!globalThis.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches,
  } = {}) {
    this.video = video;
    this.canvas = canvas;
    this.player = player;
    this.toggle = toggle;
    this.doc = doc;
    this.storage = storage;
    this.interval = interval;
    this.reducedMotion = reducedMotion;
    this.timer = null;
    this.drawn = false;
    this.enabled = loadAmbientEnabled(storage);
    // 延遲量測模式（measure-mode.js）：暫時關閉，不改寫偏好（enabled 與齒輪選單的勾選不變）。
    this.suspended = false;
    canvas.width = AMBIENT_WIDTH;
    canvas.height = AMBIENT_HEIGHT;
    this.context = canvas.getContext?.("2d", { alpha: false }) ?? null;
    if (toggle) {
      toggle.checked = this.enabled;
      toggle.addEventListener("change", () => this.setEnabled(!!toggle.checked));
    }
    for (const name of ["play", "playing", "pause", "ended", "loadeddata"]) video.addEventListener(name, () => this.update());
    // 沒有影音了（停播、換場）：收起光暈，下次有畫面再取。
    video.addEventListener("emptied", () => {
      this.drawn = false;
      this.update();
    });
    for (const name of ["visibilitychange", "fullscreenchange", "webkitfullscreenchange"]) {
      doc?.addEventListener?.(name, () => this.update());
    }
    this.update();
  }

  state() {
    const doc = this.doc;
    return {
      enabled: this.enabled,
      hidden: doc?.visibilityState === "hidden",
      playing: !this.video.paused && !this.video.ended && this.video.readyState >= 2,
      fullscreen: !!(doc?.fullscreenElement || doc?.webkitFullscreenElement || this.player?.classList?.contains?.("is-fullscreen")),
    };
  }

  running() {
    return this.timer !== null;
  }

  setEnabled(enabled) {
    this.enabled = enabled;
    storeAmbientEnabled(enabled, this.storage);
    if (this.toggle) this.toggle.checked = enabled;
    this.update();
  }

  setSuspended(suspended) {
    if (!!suspended === this.suspended) return;
    this.suspended = !!suspended;
    this.update();
  }

  update() {
    const run = !!this.context && !this.suspended && shouldRun(this.state());
    if (!run) this.stop();
    else if (this.reducedMotion()) {
      // 減少動態：只取一次，不持續更新。
      this.stop();
      if (!this.drawn) this.draw();
    } else if (!this.running()) {
      this.draw();
      this.timer = globalThis.setInterval(() => this.draw(), this.interval);
    }
    this.canvas.hidden = !this.enabled || this.suspended || !this.drawn;
  }

  stop() {
    if (this.timer === null) return;
    globalThis.clearInterval(this.timer);
    this.timer = null;
  }

  draw() {
    try {
      this.context.drawImage(this.video, 0, 0, AMBIENT_WIDTH, AMBIENT_HEIGHT);
      this.drawn = true;
    } catch {
      // 影片還沒有畫面時跳過這一次。
    }
    this.canvas.hidden = !this.enabled || this.suspended || !this.drawn;
  }
}

export function initAmbientLight(doc = globalThis.document) {
  const video = doc?.getElementById?.("remote-video");
  const canvas = doc?.getElementById?.("ambient-light");
  if (!video || !canvas) return null;
  return new AmbientLight({
    video, canvas, player: doc.getElementById("watch-player"), toggle: doc.getElementById("ambient-toggle"),
  }, { doc });
}

globalThis.StreamTogetherAmbientLight = initAmbientLight();
