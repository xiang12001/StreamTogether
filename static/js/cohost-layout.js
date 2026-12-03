import { loadDanmakuPreference, storeDanmakuPreference } from "./danmaku.js";

// 版面由觀眾自行切換，原來的 video 繼續負責聲音、操作與連線數據。
const PREFERENCE_KEY = "streamtogether.cohost.fill";

export class CohostLayout {
  constructor({ video, canvas, button }) {
    this.video = video;
    this.canvas = canvas;
    this.button = button;
    this.context = canvas?.getContext?.("2d") ?? null;
    this.fill = loadDanmakuPreference(PREFERENCE_KEY);
    this.available = false;
    this.nativeFullscreen = false;
    this.frame = null;
    if (!this.context || !button) return;

    const videoFrames = typeof video.requestVideoFrameCallback === "function"
      && typeof video.cancelVideoFrameCallback === "function";
    this.requestFrame = videoFrames
      ? video.requestVideoFrameCallback.bind(video)
      : globalThis.requestAnimationFrame?.bind(globalThis);
    this.cancelFrame = videoFrames
      ? video.cancelVideoFrameCallback.bind(video)
      : globalThis.cancelAnimationFrame?.bind(globalThis);
    this.onFrame = () => {
      this.frame = null;
      this.sync();
    };
    button.addEventListener("click", () => {
      if (!this.available) return;
      this.fill = !this.fill;
      storeDanmakuPreference(PREFERENCE_KEY, this.fill);
      this.renderChoice();
      this.sync();
    });
    for (const event of ["loadeddata", "resize", "playing", "pause", "emptied"]) {
      video.addEventListener(event, () => this.sync());
    }
    for (const [event, active] of [["webkitbeginfullscreen", true], ["webkitendfullscreen", false]]) {
      video.addEventListener(event, () => {
        this.nativeFullscreen = active;
        this.sync();
      });
    }
    this.renderChoice();
  }

  setAvailable(available) {
    if (!this.context || !this.button || this.available === available) return;
    this.available = available;
    this.renderChoice();
    this.sync();
  }

  renderChoice() {
    const label = this.fill ? "同台：填滿" : "同台：完整";
    this.button.hidden = !this.available;
    // 只有圖示的控制列按鈕：文字寫進按鈕內的隱藏文字 .control-label（PREMIUM-PLAYER.md），沒有時寫進按鈕本身。
    (this.button.querySelector?.(".control-label") || this.button).textContent = label;
    this.button.setAttribute("aria-label", label);
    this.button.setAttribute("aria-pressed", String(this.fill));
    this.button.title = this.fill ? "切換為完整畫面" : "切換為填滿畫面";
  }

  sync() {
    if (!this.context || !this.button) return;
    const active = this.available && this.fill && !this.nativeFullscreen && !!this.video.srcObject;
    const painted = active && this.paint();
    this.canvas.hidden = !painted;
    this.video.classList.toggle("cohost-fill-video", painted);
    if (active && !this.video.paused) {
      if (this.frame === null && this.requestFrame) this.frame = this.requestFrame(this.onFrame);
    } else if (this.frame !== null) {
      this.cancelFrame?.(this.frame);
      this.frame = null;
    }
  }

  paint() {
    const { video, canvas, context } = this;
    const { videoWidth: width, videoHeight: height } = video;
    if (!(width > 0 && height > 0 && video.readyState >= 2)) return false;
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    // 取出各自中央的四分之一寬、二分之一高，等比例放大並填滿左右兩格。
    try {
      context.drawImage(video, width / 8, height / 4, width / 4, height / 2, 0, 0, width / 2, height);
      context.drawImage(video, width * 5 / 8, height / 4, width / 4, height / 2, width / 2, 0, width / 2, height);
      context.fillStyle = "#171820";
      context.fillRect(width / 2 - 1, 0, 2, height);
      return true;
    } catch {
      // 影片換軌時若暫時沒有可畫的影格，先顯示原影片。
      return false;
    }
  }
}
