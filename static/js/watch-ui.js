/** 觀看頁的版面輔助：只處理顯示，不碰播放、連線與 Socket.IO（那些都在 watch.js）。
 *
 * - 影片左上角的觀看人數：跟著資訊列的 #viewer-count，不另外向伺服器要資料。
 * - 控制列的開關：只顯示圖示，名稱（aria-label）與滑鼠提示（title）跟著按鈕的文字更新，包含目前是開還是關。
 *   按鈕的文字在按鈕內的隱藏文字 .control-label（PREMIUM-PLAYER.md），沒有時用按鈕本身的文字。
 * - 影片底部的自訂控制列：滑鼠停住 3 秒後淡出；暫停時、齒輪選單打開時、鍵盤焦點在控制列內時不淡出；
 *   觸控裝置點一下影片顯示或隱藏（樣式在 premium-player.css）。
 */
export const IDLE_DELAY_MS = 3000;

/** 把 source 的文字同步到 target；來源改變時才寫入。 */
export function mirrorText(source, target, Observer = globalThis.MutationObserver) {
  if (!source || !target) return null;
  const copy = () => {
    if (target.textContent !== source.textContent) target.textContent = source.textContent;
  };
  copy();
  if (typeof Observer !== "function") return null;
  const observer = new Observer(copy);
  observer.observe(source, { childList: true, characterData: true, subtree: true });
  return observer;
}

/** 按鈕文字由 watch.js、captions.js、theater.js 等寫入；這裡只把它同步到 aria-label 與 title。 */
export function mirrorLabel(button, Observer = globalThis.MutationObserver) {
  if (!button) return null;
  const copy = () => {
    const source = button.querySelector?.(".control-label") || button;
    const text = source.textContent.trim();
    if (!text) return;
    if (button.getAttribute("aria-label") !== text) button.setAttribute("aria-label", text);
    // 滑鼠提示也顯示名稱與狀態（例如「字幕：開」）。用屬性寫入、不監看屬性，寫入不會再觸發自己。
    if (button.title !== text) button.title = text;
  };
  copy();
  if (typeof Observer !== "function") return null;
  const observer = new Observer(copy);
  observer.observe(button, { childList: true, characterData: true, subtree: true });
  return observer;
}

/**
 * 控制列什麼時候一定要留著：影片暫停（含還沒開始播放）、齒輪選單打開、鍵盤焦點在控制列裡。
 * 只認鍵盤焦點（focus-visible）：用滑鼠按過開關後，焦點留在按鈕上也照樣淡出。
 */
export function shouldStayVisible({ paused = false, menuOpen = false, keyboardFocus = false } = {}) {
  return !!(paused || menuOpen || keyboardFocus);
}

/**
 * 滑鼠停在播放器上不動一段時間後加上 is-idle（控制列淡出）；移動、鍵盤聚焦時移除。
 * - keepVisible() 為真時，時間到了也不淡出，重新計時。
 * - 滑鼠離開播放器時立即淡出（keepVisible() 為真時除外）。
 * - 觸控：點一下影片顯示或隱藏；點控制列只是操作按鈕，保持顯示。
 */
export class IdleControls {
  constructor(root, { delay = IDLE_DELAY_MS, keepVisible = () => false, bar = null } = {}) {
    this.root = root;
    this.delay = delay;
    this.keepVisible = keepVisible;
    this.bar = bar;
    this.timer = undefined;
    root.addEventListener("pointermove", (event) => {
      if (event?.pointerType !== "touch") this.active();
    });
    root.addEventListener("pointerleave", (event) => {
      if (event?.pointerType === "touch") return;
      this.clear();
      if (!this.keepVisible()) this.setIdle(true);
    });
    root.addEventListener("pointerup", (event) => {
      if (event?.pointerType === "touch") this.tap(event.target);
    });
    root.addEventListener("focusin", () => this.active());
  }

  /** 顯示控制列並重新計時。 */
  active() {
    this.clear();
    this.timer = setTimeout(() => this.expire(), this.delay);
  }

  expire() {
    this.timer = undefined;
    if (this.keepVisible()) this.active();
    else this.setIdle(true);
  }

  tap(target) {
    if (this.bar?.contains?.(target) || this.root.classList.contains?.("is-idle")) {
      this.active();
      return;
    }
    if (this.keepVisible()) return;
    this.clear();
    this.setIdle(true);
  }

  setIdle(idle) {
    this.root.classList.toggle("is-idle", idle);
  }

  /** 延遲量測模式（measure-mode.js）：改淡出前的等待時間；從下一次計時開始生效。 */
  setDelay(delay) {
    if (Number.isFinite(delay) && delay > 0) this.delay = delay;
  }

  clear() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.setIdle(false);
  }
}

export function initWatchUi(doc = globalThis.document) {
  const player = doc?.getElementById?.("watch-player");
  if (!player) return null;
  mirrorText(doc.getElementById("viewer-count"), doc.getElementById("stage-viewers"));
  const bar = player.querySelector(".player-bar");
  for (const button of player.querySelectorAll(".player-bar button")) {
    if (button.hasAttribute("aria-pressed") || button.querySelector(".control-label")) mirrorLabel(button);
  }
  const video = doc.getElementById("remote-video");
  const menu = doc.getElementById("quality-menu");
  const idle = new IdleControls(player, {
    bar,
    keepVisible: () => shouldStayVisible({
      paused: !!video?.paused,
      menuOpen: !!menu?.open,
      keyboardFocus: !!bar?.querySelector(":focus-visible"),
    }),
  });
  // 播放、暫停或選單收起時重新計時：暫停時一直顯示，播放後 3 秒淡出。
  for (const name of ["play", "pause"]) video?.addEventListener(name, () => idle.active());
  menu?.addEventListener("toggle", () => idle.active());
  idle.active();
  return idle;
}

// 觀看頁的控制列淡出：給 measure-mode.js 調整等待時間；沒有播放器的頁面為 null。
const pageIdle = initWatchUi();
if (pageIdle) globalThis.StreamTogetherIdleControls = pageIdle;
