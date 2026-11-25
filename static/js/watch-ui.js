/** 觀看頁的版面輔助：只處理顯示，不碰播放、連線與 Socket.IO（那些都在 watch.js）。
 *
 * - 影片左上角的觀看人數：跟著資訊列的 #viewer-count，不另外向伺服器要資料。
 * - 播放器底部的浮動控制列：滑鼠停住 3 秒後淡出，移動、鍵盤聚焦或選單展開時顯示（樣式在 watch.css）。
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

/** 滑鼠停在播放器上不動一段時間後加上 is-idle；移動或離開時移除。 */
export class IdleControls {
  constructor(root, { delay = IDLE_DELAY_MS } = {}) {
    this.root = root;
    this.delay = delay;
    this.timer = undefined;
    root.addEventListener("pointermove", () => this.active());
    root.addEventListener("pointerleave", () => this.clear());
    root.addEventListener("focusin", () => this.active());
  }

  active() {
    this.clear();
    this.timer = setTimeout(() => this.root.classList.toggle("is-idle", true), this.delay);
  }

  clear() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.root.classList.toggle("is-idle", false);
  }
}

export function initWatchUi(doc = globalThis.document) {
  const player = doc?.getElementById?.("watch-player");
  if (!player) return null;
  mirrorText(doc.getElementById("viewer-count"), doc.getElementById("stage-viewers"));
  return new IdleControls(player);
}

initWatchUi();
