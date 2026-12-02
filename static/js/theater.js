// 劇場模式（觀眾頁）：一鍵放大影片、聊天室放在旁邊；手機寬度改成影片在上、聊天室在下（版面由 media.css 決定）。
// 只切換根元素的 class，不重新連線、不動播放器本身；偏好只存在這個瀏覽器。

export const THEATER_CLASS = "theater-mode";
export const THEATER_PREFERENCE_KEY = "streamtogether.theater";

// 預設關閉；無痕視窗或封鎖網站資料時 localStorage 可能不存在或丟出例外，此時維持關閉、不記住。
export function loadTheaterPreference(key = THEATER_PREFERENCE_KEY) {
  try {
    return globalThis.localStorage?.getItem(key) === "on";
  } catch {
    return false;
  }
}

export function storeTheaterPreference(enabled, key = THEATER_PREFERENCE_KEY) {
  try {
    globalThis.localStorage?.setItem(key, enabled ? "on" : "off");
  } catch {
    // 無法保存只影響下次載入，本頁仍照目前選擇運作。
  }
}

export class TheaterMode {
  constructor({ root, button }, { enabled = loadTheaterPreference(), key = THEATER_PREFERENCE_KEY } = {}) {
    this.root = root;
    this.button = button;
    this.key = key;
    this.enabled = false;
    button?.addEventListener("click", () => this.toggle());
    this.apply(enabled === true);
  }

  apply(enabled) {
    this.enabled = enabled;
    this.root?.classList.toggle(THEATER_CLASS, enabled);
    if (!this.button) return;
    // 與彈幕、語音開關相同的寫法：文字標出目前狀態，aria-pressed 同步。
    // 只有圖示的控制列按鈕：文字寫進按鈕內的隱藏文字 .control-label（PREMIUM-PLAYER.md），沒有時寫進按鈕本身。
    (this.button.querySelector?.(".control-label") || this.button).textContent = enabled ? "劇場模式：開" : "劇場模式：關";
    this.button.setAttribute("aria-pressed", String(enabled));
    this.button.title = enabled ? "回到一般版面（也可以按 Esc）" : "放大影片，聊天室放在旁邊";
  }

  set(enabled) {
    if (enabled === this.enabled) return;
    this.apply(enabled);
    storeTheaterPreference(enabled, this.key);
  }

  toggle() {
    this.set(!this.enabled);
  }

  // 劇場模式中按 Esc 回到一般版面；回傳是否處理了這個按鍵。
  handleKey(event) {
    if (event?.key !== "Escape" || !this.enabled || event.defaultPrevented) return false;
    this.set(false);
    return true;
  }
}
