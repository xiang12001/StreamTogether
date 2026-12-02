/**
 * 播放器全螢幕（觀看頁）：讓整個 #watch-player（影片、彈幕、字幕、表情、禮物特效、通知與控制列）全螢幕，
 * 疊在影片上的圖層都看得到。原生 <video controls> 的全螢幕只顯示影片本身，圖層全部看不到。
 *
 * - 「全螢幕」按鈕（播放器控制列）、F 鍵（在輸入框、聊天室打字時不觸發）、雙擊影片：都讓 #watch-player 全螢幕；
 *   再按一次或按 Esc 離開。
 * - 支援元素全螢幕時，隱藏原生控制列的全螢幕按鈕（controlsList="nofullscreen"），雙擊影片也改成這裡的全螢幕，
 *   避免進入看不到圖層的影片全螢幕。
 * - 不支援（例如 iPhone Safari）時保留原生影片全螢幕：不隱藏原生按鈕、不攔截雙擊，「全螢幕」按鈕改用影片的原生全螢幕；
 *   連影片全螢幕都沒有時隱藏按鈕。
 * - 只切換全螢幕、按鈕文字與 #watch-player 的 is-fullscreen class（樣式在 player-fullscreen.css），
 *   不碰播放、連線、延遲與 getStats；和劇場模式（theater.js）各自獨立。
 */
export const FULLSCREEN_KEY = "f";
export const FULLSCREEN_CLASS = "is-fullscreen";
// 有些瀏覽器用 Esc 離開全螢幕後，會把同一個 Esc 交給頁面：這段時間內的 Esc 不讓劇場模式跟著關掉。
export const ESC_GRACE_MS = 500;
export const LABELS = Object.freeze({
  enter: { text: "全螢幕", title: "讓整個播放器全螢幕，彈幕、字幕與禮物特效都看得到（F 鍵）" },
  exit: { text: "離開全螢幕", title: "離開全螢幕（F 或 Esc）" },
  video: { text: "全螢幕", title: "讓影片全螢幕（這個瀏覽器只能讓影片本身全螢幕，彈幕、字幕與特效看不到）" },
});

const EDITABLE = "input, textarea, select, [contenteditable]:not([contenteditable='false'])";

// 正在輸入文字的地方（聊天室、輸入框、選單、可編輯區）：F 鍵是打字，不是快捷鍵。
export function isTypingTarget(target) {
  try {
    return target?.isContentEditable === true || !!target?.closest?.(EDITABLE);
  } catch {
    return false;
  }
}

/** 元素全螢幕的 API（含舊版 Safari 的 webkit 前綴）；不支援或被停用（例如 iframe 沒有 allowfullscreen）時回傳 null。 */
export function fullscreenApi(doc, element) {
  const standard = typeof element?.requestFullscreen === "function" && typeof doc?.exitFullscreen === "function";
  const prefixed = typeof element?.webkitRequestFullscreen === "function" && typeof doc?.webkitExitFullscreen === "function";
  if (!standard && !prefixed) return null;
  if ((standard ? doc.fullscreenEnabled : doc.webkitFullscreenEnabled) === false) return null;
  return standard ? {
    request: () => element.requestFullscreen({ navigationUI: "hide" }),
    exit: () => doc.exitFullscreen(),
    current: () => doc.fullscreenElement ?? null,
    event: "fullscreenchange",
  } : {
    request: () => element.webkitRequestFullscreen(),
    exit: () => doc.webkitExitFullscreen(),
    current: () => doc.webkitFullscreenElement ?? null,
    event: "webkitfullscreenchange",
  };
}

export class PlayerFullscreen {
  constructor({ doc = globalThis.document, player, video = null, button = null, now = () => Date.now() }) {
    this.doc = doc;
    this.player = player;
    this.video = video;
    this.button = button;
    this.now = now;
    this.api = fullscreenApi(doc, player);
    // "player"：整個播放器全螢幕；"video"：只有影片的原生全螢幕（iPhone Safari）；"none"：都不支援。
    this.mode = this.api ? "player" : typeof video?.webkitEnterFullscreen === "function" ? "video" : "none";
    this.active = false;
    this.exitedAt = -Infinity;
    if (this.mode === "player") {
      this.hideNativeButton();
      doc.addEventListener?.(this.api.event, () => this.changed());
      video?.addEventListener?.("dblclick", (event) => this.dblclick(event));
    }
    button?.addEventListener?.("click", () => { void this.toggle(); });
    doc.addEventListener?.("keydown", (event) => this.keydown(event));
    this.render();
  }

  // 原生控制列不再顯示全螢幕按鈕；不支援 controlsList 的瀏覽器照舊（雙擊仍由這裡處理）。
  hideNativeButton() {
    try {
      this.video?.controlsList?.add?.("nofullscreen");
    } catch {
      // 舊瀏覽器沒有 controlsList：原生按鈕留著，不影響這裡的全螢幕。
    }
  }

  isFullscreen() {
    return this.mode === "player" && this.api.current() === this.player;
  }

  toggle() {
    if (this.mode === "video") {
      try {
        this.video.webkitEnterFullscreen();
      } catch {
        // 影片還沒有畫面時 iOS 會拒絕；按鈕照舊，下次再按。
      }
      return Promise.resolve();
    }
    if (this.mode !== "player") return Promise.resolve();
    const request = this.isFullscreen() ? this.api.exit : this.api.request;
    try {
      // 被瀏覽器拒絕（例如不是使用者操作）時按鈕維持原狀。
      return Promise.resolve(request()).catch(() => this.render());
    } catch {
      this.render();
      return Promise.resolve();
    }
  }

  changed() {
    const active = this.isFullscreen();
    if (this.active && !active) this.exitedAt = this.now();
    this.active = active;
    this.render();
  }

  keydown(event) {
    if (event.key === "Escape") {
      // 全螢幕中（或剛用 Esc 離開）的 Esc 屬於全螢幕；標成已處理，劇場模式（theater.js）就不會跟著關掉。
      if (this.isFullscreen() || this.now() - this.exitedAt < ESC_GRACE_MS) event.preventDefault();
      return;
    }
    if (this.mode === "none" || event.defaultPrevented || event.repeat || event.isComposing) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (String(event.key).toLowerCase() !== FULLSCREEN_KEY) return;
    if (isTypingTarget(event.target) || isTypingTarget(this.doc.activeElement)) return;
    event.preventDefault();
    void this.toggle();
  }

  // 雙擊影片：改成整個播放器全螢幕（攔下瀏覽器的影片全螢幕）。
  dblclick(event) {
    event.preventDefault();
    void this.toggle();
  }

  render() {
    const active = this.isFullscreen();
    this.player?.classList?.toggle?.(FULLSCREEN_CLASS, active);
    const button = this.button;
    if (!button) return;
    button.hidden = this.mode === "none";
    const label = this.mode === "video" ? LABELS.video : active ? LABELS.exit : LABELS.enter;
    // 只有圖示的控制列按鈕：文字寫進按鈕內的隱藏文字 .control-label（PREMIUM-PLAYER.md），沒有時寫進按鈕本身。
    (button.querySelector?.(".control-label") || button).textContent = label.text;
    button.setAttribute("aria-label", label.text);
    button.title = label.title;
  }
}

export function initPlayerFullscreen(doc = globalThis.document, options = {}) {
  const player = doc?.getElementById?.("watch-player");
  const button = doc?.getElementById?.("fullscreen-toggle");
  if (!player || !button) return null;
  return new PlayerFullscreen({ doc, player, video: doc.getElementById("remote-video"), button, ...options });
}

const pageFullscreen = initPlayerFullscreen();
if (pageFullscreen) globalThis.StreamTogetherPlayerFullscreen = pageFullscreen;
