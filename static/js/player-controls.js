/** 觀看頁的自訂控制列（PREMIUM-PLAYER.md）：播放／暫停、靜音與音量、直播中與已直播時間。
 *
 * 只處理播放器本身（<video> 的播放、音量）與顯示，不碰連線、Socket.IO、送禮與聊天室。
 * - 取代原生控制：這個檔案載入後才關掉 <video controls>；沒有 JavaScript 時仍有原生控制。
 * - 自動播放被擋時仍由 watch.js 的「播放影像與聲音」處理；這裡的播放鍵被擋時不另外顯示錯誤。
 * - 按鈕的文字寫進按鈕內的隱藏文字 .control-label（以 textContent），aria-label 與 title 由 watch-ui.js 跟著更新。
 * - 音量記在這個瀏覽器（localStorage，讀寫失敗時用 100%）；靜音不記，避免下次開頁沒有聲音。
 */
import { mirrorText } from "./watch-ui.js";

export const VOLUME_KEY = "streamtogether.playerVolume";

/** 讀取上次的音量（0～1）；沒有或格式不符時用 1。 */
export function loadVolume(storage = globalThis.localStorage) {
  try {
    const raw = storage?.getItem(VOLUME_KEY);
    if (raw === null || raw === undefined || raw === "") return 1;
    const value = Number(raw);
    return Number.isFinite(value) && value >= 0 && value <= 1 ? value : 1;
  } catch {
    return 1;
  }
}

export function storeVolume(value, storage = globalThis.localStorage) {
  try {
    storage?.setItem(VOLUME_KEY, String(value));
  } catch {
    // 無痕或停用儲存時只在這一頁有效。
  }
}

function writeLabel(button, text) {
  if (!button) return;
  (button.querySelector?.(".control-label") || button).textContent = text;
}

export class PlaybackControls {
  constructor({ video, play = null, mute = null, volume = null }, { storage = globalThis.localStorage } = {}) {
    this.video = video;
    this.play = play;
    this.mute = mute;
    this.volume = volume;
    this.storage = storage;
    // 自訂控制列取代原生控制。
    video.controls = false;
    video.removeAttribute?.("controls");
    video.volume = loadVolume(storage);
    play?.addEventListener("click", () => this.togglePlay());
    mute?.addEventListener("click", () => this.toggleMute());
    volume?.addEventListener("input", () => this.setVolume(Number(volume.value) / 100));
    for (const name of ["play", "playing", "pause", "emptied", "loadstart", "volumechange"]) {
      video.addEventListener?.(name, () => this.render());
    }
    this.render();
  }

  /** 沒有影音（還沒開播或連線中）時不能播放。 */
  hasMedia() {
    return !!(this.video.srcObject || this.video.currentSrc);
  }

  togglePlay() {
    if (!this.video.paused) {
      this.video.pause();
      return;
    }
    // 被瀏覽器擋下時，watch.js 會顯示畫面中央的「播放影像與聲音」。
    const attempt = this.video.play?.();
    attempt?.catch?.(() => {});
  }

  toggleMute() {
    if (this.silent()) {
      this.video.muted = false;
      if (this.video.volume === 0) this.video.volume = 0.5;
    } else {
      this.video.muted = true;
    }
    this.render();
  }

  setVolume(value) {
    const volume = Math.min(1, Math.max(0, Number.isFinite(value) ? value : 1));
    this.video.volume = volume;
    this.video.muted = volume === 0;
    storeVolume(volume, this.storage);
    this.render();
  }

  silent() {
    return !!this.video.muted || this.video.volume === 0;
  }

  render() {
    const paused = !!this.video.paused;
    if (this.play) {
      this.play.dataset.state = paused ? "paused" : "playing";
      this.play.disabled = paused && !this.hasMedia();
      writeLabel(this.play, paused ? "播放" : "暫停");
    }
    const silent = this.silent();
    if (this.mute) {
      this.mute.dataset.state = silent ? "muted" : "on";
      writeLabel(this.mute, silent ? "取消靜音" : "靜音");
    }
    if (this.volume) {
      const percent = silent ? 0 : Math.round(this.video.volume * 100);
      if (this.volume.value !== String(percent)) this.volume.value = String(percent);
      this.volume.style?.setProperty?.("--volume", `${percent}%`);
      this.volume.setAttribute?.("aria-valuetext", silent ? "靜音" : `${percent}%`);
    }
  }
}

// 齒輪選單裡可以用鍵盤移動的項目（被 hidden 收起的不算）。
const MENU_ITEMS = "select, button, input:not([type='hidden'])";

/**
 * 齒輪選單（<details id="quality-menu">）：
 * - 展開與收起是 <details> 原生的；按到外面由 shell.js 收起。
 * - 方向鍵上下、Home、End 在項目之間移動（畫質清單裡的上下鍵留給清單本身）；在齒輪上按向下鍵進入選單。
 * - Esc 收起並把焦點放回齒輪；這個 Esc 標記為已處理，劇場模式與 shell.js 不會再處理一次。
 * - 打開時限制高度：在控制列與頂部導覽列之間放得下，太高時選單內捲動。
 */
export class GearMenu {
  constructor({ menu, summary, panel, nav = null }, { doc = globalThis.document } = {}) {
    this.menu = menu;
    this.summary = summary;
    this.panel = panel;
    this.nav = nav;
    this.doc = doc;
    menu.addEventListener("toggle", () => {
      if (menu.open) this.fit();
    });
    panel.addEventListener("keydown", (event) => this.keydown(event));
    summary.addEventListener("keydown", (event) => {
      if (event.key === "ArrowDown" && menu.open) {
        event.preventDefault();
        this.items()[0]?.focus();
      }
    });
  }

  items() {
    return [...this.panel.querySelectorAll(MENU_ITEMS)].filter((item) => !item.disabled && !item.closest?.("[hidden]"));
  }

  keydown(event) {
    if (event.key === "Escape") {
      event.preventDefault();
      this.close();
      return;
    }
    if (event.target?.tagName === "SELECT" && (event.key === "ArrowDown" || event.key === "ArrowUp")) return;
    const items = this.items();
    if (!items.length) return;
    const index = items.indexOf(event.target);
    let next = null;
    if (event.key === "ArrowDown") next = items[(index + 1) % items.length];
    else if (event.key === "ArrowUp") next = items[(index - 1 + items.length) % items.length];
    else if (event.key === "Home") next = items[0];
    else if (event.key === "End") next = items[items.length - 1];
    if (!next) return;
    event.preventDefault();
    next.focus();
  }

  close() {
    this.menu.open = false;
    this.summary.focus?.();
  }

  fit() {
    const menuTop = this.menu.getBoundingClientRect?.().top;
    if (!Number.isFinite(menuTop)) return;
    // 全螢幕時看不到導覽列；其他時候選單不能伸到導覽列底下。
    const navBottom = this.doc?.fullscreenElement ? 0 : (this.nav?.getBoundingClientRect?.().bottom ?? 0);
    const available = Math.floor(menuTop - 10 - Math.max(0, navBottom) - 12);
    this.panel.style.maxHeight = `${Math.max(160, available)}px`;
  }
}

export function initPlayerControls(doc = globalThis.document) {
  const video = doc?.getElementById?.("remote-video");
  const play = doc?.getElementById?.("play-toggle");
  if (!video || !play) return null;
  const playback = new PlaybackControls({
    video, play, mute: doc.getElementById("mute-toggle"), volume: doc.getElementById("volume-slider"),
  });
  // 控制列左邊的「直播中」與已直播時間：跟著資訊列（watch.js 每秒更新 #stream-uptime）。
  mirrorText(doc.getElementById("stream-uptime"), doc.getElementById("player-uptime"));
  const menu = doc.getElementById("quality-menu");
  const gear = menu ? new GearMenu({
    menu, summary: menu.querySelector("summary"), panel: menu.querySelector(".quality-panel"),
    nav: doc.querySelector(".account-nav"),
  }, { doc }) : null;
  return { playback, gear };
}

initPlayerControls();
