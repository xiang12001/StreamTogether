/** 即時通知：上台申請、邀請、點歌等需要回應的事件，在畫面右上角跳出通知，通知上可以直接操作。
 *
 * - 每頁一個 NotificationCenter，經 globalThis.StreamTogetherNotify 使用（show／remove）。cohost-host.js、
 *   cohost-guest.js、songs.js 只經這個掛勾呼叫，按鈕直接呼叫它們原本的功能；這個檔案沒載入時照舊。
 * - 兩種通知：
 *   - 需要回應的（kind: "action"）：有按鈕；有期限（deadline，毫秒時間）時顯示倒數，到期自動移除。
 *   - 一般資訊（kind: "info"）：幾秒後自動消失。
 * - 每則有唯一 key：同一個 key 只更新內容，不重複跳。使用者按 × 或 Esc 關掉的、到期的、自動消失的 key，
 *   在來源呼叫 remove(key)（例如申請已被處理）之前不再跳。× 與 Esc 只關通知，不代表拒絕。
 * - 最多同時顯示 MAX_VISIBLE 則（先到的先顯示），其餘顯示「還有 N 則」。
 * - 所有文字用 textContent；按鈕是原生 <button>（鍵盤可操作）；容器 aria-live="polite"。
 * - 全螢幕時把容器移進 document.fullscreenElement（影片等不能放子元素的元素除外），離開全螢幕再移回 body。
 * - 通知只是頁面上的 DOM，不畫進送給觀眾的 canvas。
 * - 主播後台另外：分頁在背景時標題前加「(N) 」，回到分頁後清除；使用者按「開啟桌面通知」才請求權限，
 *   只在分頁在背景時發桌面通知，點通知回到分頁。
 * - 提示音可開關，預設關（避免被主播的麥克風收進直播）；偏好存在 localStorage（讀寫都包在 try/catch）。
 * - 活動紀錄（主播後台右欄，studio-dashboard.js，STUDIO-DASHBOARD.md）經 subscribe 收到同一批事件：
 *   每次 show（含使用者已關掉的通知）、record（只記錄、不跳通知）都送出 "show"；來源 remove 或期限已過時送出 "remove"。
 *   只是多送一份資料，通知本身的行為不變；沒有訂閱者時什麼都不做。
 */

export const MAX_VISIBLE = 3;
export const INFO_TIMEOUT_MS = 6000;
export const SOUND_KEYS = Object.freeze({ watch: "streamtogether.notify.sound", studio: "streamtogether.notify.sound.studio" });
export const DESKTOP_KEY = "streamtogether.notify.desktop";
const TITLE_PREFIX = /^\(\d+\) /;
// 這些元素不能放子元素：它們自己全螢幕時，通知留在原處。
const NO_CHILDREN = new Set(["VIDEO", "CANVAS", "IMG", "IFRAME", "AUDIO", "OBJECT", "EMBED"]);

function storageOf(win) {
  try {
    return win?.localStorage ?? null;
  } catch {
    // 封鎖網站資料時，讀 localStorage 本身就會丟出例外。
    return null;
  }
}

export function remainingSeconds(deadline, now) {
  return Math.max(0, Math.ceil((deadline - now) / 1000));
}

// 短短的提示音（Web Audio）：需要回應的兩聲，一般資訊一聲。第一次用到時才建立 AudioContext。
function createBeep(win) {
  let context = null;
  return (kind = "info") => {
    const AudioContextClass = win?.AudioContext || win?.webkitAudioContext;
    if (!AudioContextClass) return;
    context ??= new AudioContextClass();
    void context.resume?.()?.catch?.(() => {});
    const start = context.currentTime;
    (kind === "action" ? [880, 1175] : [880]).forEach((frequency, index) => {
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      const at = start + index * 0.18;
      oscillator.type = "sine";
      oscillator.frequency.value = frequency;
      gain.gain.setValueAtTime(0.0001, at);
      gain.gain.exponentialRampToValueAtTime(0.12, at + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.16);
      oscillator.connect(gain).connect(context.destination);
      oscillator.start(at);
      oscillator.stop(at + 0.17);
    });
  };
}

export class NotificationCenter {
  constructor({
    page = "watch", doc = globalThis.document, win = globalThis, storage = storageOf(win),
    now = () => Date.now(),
    setTimer = (callback, delay) => globalThis.setTimeout(callback, delay),
    clearTimer = (id) => globalThis.clearTimeout(id),
    DesktopNotification = globalThis.Notification ?? null,
    beep = createBeep(win), maxVisible = MAX_VISIBLE, infoMs = INFO_TIMEOUT_MS,
  } = {}) {
    this.page = page === "studio" ? "studio" : "watch";
    this.doc = doc;
    this.win = win;
    this.storage = storage;
    this.now = now;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.DesktopNotification = DesktopNotification;
    this.beep = beep;
    this.maxVisible = maxVisible;
    this.infoMs = infoMs;
    // 依加入順序：先到的先顯示。
    this.items = new Map();
    // 使用者關掉、到期或自動消失的 key：來源 remove(key) 之前不再跳。
    this.closed = new Set();
    // 活動紀錄的訂閱者（subscribe）。
    this.listeners = new Set();
    this.unseen = 0;
    this.tickTimer = null;
    this.soundButton = null;
    this.desktopButton = null;
    this.soundOn = this.read(SOUND_KEYS[this.page]) === "on";
    this.desktopOn = this.read(DESKTOP_KEY) === "on" && this.permission() === "granted";
    this.root = this.createRoot();
    doc.addEventListener?.("fullscreenchange", () => this.placeRoot());
    doc.addEventListener?.("visibilitychange", () => {
      if (!doc.hidden) this.clearUnseen();
    });
  }

  read(key) {
    try {
      return this.storage?.getItem(key) ?? null;
    } catch {
      return null;
    }
  }

  write(key, value) {
    try {
      this.storage?.setItem(key, value);
    } catch {
      // 存不了只影響下次載入。
    }
  }

  createRoot() {
    const root = this.doc.createElement("section");
    root.className = "notify-stack";
    root.setAttribute("aria-live", "polite");
    root.setAttribute("aria-label", "通知");
    root.hidden = true;
    const list = this.doc.createElement("div");
    list.className = "notify-list";
    const more = this.doc.createElement("p");
    more.className = "notify-more";
    more.hidden = true;
    root.append(list, more);
    this.list = list;
    this.more = more;
    this.doc.body?.append(root);
    return root;
  }

  // ===== 給 cohost-host.js、cohost-guest.js、songs.js 用的介面 =====

  /**
   * 顯示或更新一則通知。actions：[{ label, onClick, primary, disabled }]；按下時呼叫當下最新的 onClick。
   * 回傳 "shown"（新跳出）、"updated"（同一個 key 已在畫面上）、"closed"（使用者關過，不再跳）、"expired" 或 "invalid"。
   */
  show({ key, kind = "info", title, body = "", actions = [], deadline = null, onExpire = null } = {}) {
    if (typeof key !== "string" || !key || typeof title !== "string" || !title) return "invalid";
    // 活動紀錄：使用者關掉的通知照樣更新（申請還在），期限已過的移除。
    this.feed({ key, kind, title, body, actions, deadline });
    if (this.closed.has(key)) return "closed";
    const existing = this.items.get(key);
    const item = existing ?? { key, node: null, parts: null, timer: null, desktop: null };
    item.kind = kind === "action" ? "action" : "info";
    item.title = title;
    item.body = typeof body === "string" ? body : "";
    item.actions = Array.isArray(actions) ? actions.filter((action) => typeof action?.label === "string") : [];
    item.deadline = Number.isFinite(deadline) ? deadline : null;
    item.onExpire = typeof onExpire === "function" ? onExpire : null;
    if (item.deadline !== null && item.deadline <= this.now()) {
      if (existing) this.close(key, { expired: true });
      else this.closed.add(key);
      return "expired";
    }
    this.renderItem(item);
    if (existing) {
      this.scheduleTick();
      return "updated";
    }
    this.items.set(key, item);
    this.list.append(item.node);
    if (item.kind === "info") item.timer = this.setTimer(() => this.close(key), this.infoMs);
    this.layout();
    this.scheduleTick();
    this.announce(item);
    return "shown";
  }

  // 來源已處理（例如申請被同意、拒絕、取消或過期）：移除通知，之後同一個 key 可以再跳。
  remove(key) {
    this.closed.delete(key);
    this.emit({ type: "remove", key });
    return this.drop(key);
  }

  /** 只記到活動紀錄、不跳通知（例如重新整理前就在排的點歌）；格式和 show 相同。回傳 "recorded" 或 "invalid"。 */
  record({ key, kind = "info", title, body = "", actions = [] } = {}) {
    if (typeof key !== "string" || !key || typeof title !== "string" || !title) return "invalid";
    this.feed({ key, kind, title, body, actions, deadline: null });
    return "recorded";
  }

  // ===== 活動紀錄的訂閱（studio-dashboard.js） =====

  /** 訂閱 show／record／remove；回傳取消訂閱的函式。 */
  subscribe(listener) {
    if (typeof listener !== "function") return () => false;
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(change) {
    for (const listener of this.listeners) {
      try {
        listener(change);
      } catch {
        // 訂閱者的錯誤不影響通知。
      }
    }
  }

  feed({ key, kind, title, body, actions, deadline }) {
    if (!this.listeners.size) return;
    if (Number.isFinite(deadline) && deadline <= this.now()) {
      this.emit({ type: "remove", key });
      return;
    }
    this.emit({
      type: "show", key, kind: kind === "action" ? "action" : "info", title,
      body: typeof body === "string" ? body : "",
      actions: Array.isArray(actions) ? actions.filter((action) => typeof action?.label === "string") : [],
    });
  }

  // 使用者按 × 或 Esc：只關通知，不代表拒絕；來源 remove(key) 之前不再跳。
  dismiss(key) {
    return this.close(key);
  }

  has(key) {
    return this.items.has(key);
  }

  // 自動消失、到期或使用者關掉：記住這個 key。到期的事件已經無效，活動紀錄一併移除；只是關掉的留在活動紀錄。
  close(key, { expired = false } = {}) {
    const item = this.items.get(key);
    this.closed.add(key);
    if (expired) this.emit({ type: "remove", key });
    if (!item) return false;
    this.drop(key);
    if (expired) {
      try {
        item.onExpire?.();
      } catch {
        // 來源的處理失敗不影響其他通知。
      }
    }
    return true;
  }

  drop(key) {
    const item = this.items.get(key);
    if (!item) return false;
    this.items.delete(key);
    this.clearTimer(item.timer);
    item.node?.remove?.();
    try {
      item.desktop?.close?.();
    } catch {
      // 桌面通知已被系統關掉。
    }
    this.layout();
    this.scheduleTick();
    return true;
  }

  // ===== 畫面 =====

  renderItem(item) {
    if (!item.node) this.buildItem(item);
    const { title, body, countdown } = item.parts;
    if (title.textContent !== item.title) title.textContent = item.title;
    if (body.textContent !== item.body) body.textContent = item.body;
    body.hidden = !item.body;
    item.node.className = `notify-card notify-${item.kind}`;
    countdown.hidden = item.deadline === null;
    this.renderCountdown(item);
    this.renderActions(item);
  }

  buildItem(item) {
    const doc = this.doc;
    const node = doc.createElement("article");
    node.dataset.key = item.key;
    const head = doc.createElement("div");
    head.className = "notify-head";
    const title = doc.createElement("p");
    title.className = "notify-title";
    const close = doc.createElement("button");
    close.type = "button";
    close.className = "notify-close";
    close.textContent = "×";
    close.setAttribute("aria-label", "關閉通知");
    close.title = "關閉通知（不會拒絕）";
    close.addEventListener("click", () => this.dismiss(item.key));
    head.append(title, close);
    const body = doc.createElement("p");
    body.className = "notify-body";
    const countdown = doc.createElement("p");
    countdown.className = "notify-countdown";
    const actions = doc.createElement("div");
    actions.className = "notify-actions";
    node.append(head, body, countdown, actions);
    // Esc：焦點在這則通知裡時關掉它（不代表拒絕）。
    node.addEventListener("keydown", (event) => {
      if (event?.key !== "Escape") return;
      event.preventDefault?.();
      event.stopPropagation?.();
      this.dismiss(item.key);
    });
    item.node = node;
    item.parts = { title, body, countdown, actions, close, buttons: [], labels: "" };
  }

  // 按鈕的文字與數量沒變時只更新 disabled，不重建：倒數或狀態更新時鍵盤焦點不會跳走。
  renderActions(item) {
    const parts = item.parts;
    const labels = JSON.stringify(item.actions.map((action) => [action.label, !!action.primary]));
    if (labels !== parts.labels) {
      parts.labels = labels;
      parts.buttons = item.actions.map((action, index) => {
        const button = this.doc.createElement("button");
        button.type = "button";
        button.className = action.primary ? "notify-primary" : "secondary-button";
        button.textContent = action.label;
        button.addEventListener("click", () => {
          const current = item.actions[index];
          if (button.disabled || !current) return;
          try {
            current.onClick?.();
          } catch {
            // 原本功能的錯誤由原本的區塊顯示。
          }
        });
        return button;
      });
      parts.actions.replaceChildren(...parts.buttons);
    }
    item.actions.forEach((action, index) => {
      const button = parts.buttons[index];
      if (button) button.disabled = !!action.disabled;
    });
    parts.actions.hidden = item.actions.length === 0;
  }

  renderCountdown(item) {
    if (item.deadline === null) return;
    const text = `剩 ${remainingSeconds(item.deadline, this.now())} 秒`;
    if (item.parts.countdown.textContent !== text) item.parts.countdown.textContent = text;
  }

  layout() {
    let index = 0;
    for (const item of this.items.values()) {
      item.node.hidden = index >= this.maxVisible;
      index += 1;
    }
    const extra = Math.max(0, this.items.size - this.maxVisible);
    this.more.hidden = extra === 0;
    this.more.textContent = extra ? `還有 ${extra} 則` : "";
    this.root.hidden = this.items.size === 0;
  }

  // 倒數：每秒更新一次；最早的期限不到一秒時，在期限當下更新，到期立刻移除。
  scheduleTick() {
    const deadlines = [...this.items.values()].map((item) => item.deadline).filter((deadline) => deadline !== null);
    if (this.tickTimer !== null) {
      this.clearTimer(this.tickTimer);
      this.tickTimer = null;
    }
    if (!deadlines.length) return;
    const delay = Math.max(0, Math.min(1000, Math.min(...deadlines) - this.now()));
    this.tickTimer = this.setTimer(() => {
      this.tickTimer = null;
      this.tick();
    }, delay);
  }

  tick() {
    const now = this.now();
    for (const item of [...this.items.values()]) {
      if (item.deadline === null) continue;
      if (item.deadline <= now) this.close(item.key, { expired: true });
      else this.renderCountdown(item);
    }
    this.scheduleTick();
  }

  // ===== 全螢幕 =====

  placeRoot() {
    const target = this.doc.fullscreenElement;
    const usable = target && !NO_CHILDREN.has(String(target.tagName || "").toUpperCase());
    const parent = usable ? target : this.doc.body;
    if (parent && this.root.parentNode !== parent) parent.append(this.root);
  }

  // ===== 新通知：提示音、背景分頁的標題計數與桌面通知 =====

  announce(item) {
    if (this.soundOn) {
      try {
        this.beep(item.kind);
      } catch {
        // 不能發聲（例如瀏覽器擋下）不影響通知。
      }
    }
    if (this.page !== "studio" || !this.doc.hidden) return;
    this.unseen += 1;
    this.renderTitle();
    this.sendDesktop(item);
  }

  renderTitle() {
    const base = String(this.doc.title ?? "").replace(TITLE_PREFIX, "");
    const title = this.unseen > 0 ? `(${this.unseen}) ${base}` : base;
    if (this.doc.title !== title) this.doc.title = title;
  }

  clearUnseen() {
    if (!this.unseen) return;
    this.unseen = 0;
    this.renderTitle();
  }

  permission() {
    try {
      return this.DesktopNotification ? String(this.DesktopNotification.permission || "default") : "unsupported";
    } catch {
      return "unsupported";
    }
  }

  sendDesktop(item) {
    const Api = this.DesktopNotification;
    if (!this.desktopOn || !Api || this.permission() !== "granted") return;
    try {
      const countdown = item.deadline === null ? "" : `剩 ${remainingSeconds(item.deadline, this.now())} 秒`;
      const note = new Api(item.title, { body: item.body || countdown, tag: item.key });
      note.onclick = () => {
        this.win?.focus?.();
        note.close?.();
      };
      item.desktop = note;
    } catch {
      // 有些瀏覽器只允許 service worker 發通知：發不出來就只留頁面上的通知。
    }
  }

  // ===== 控制按鈕 =====

  attachSoundButton(button) {
    this.soundButton = button ?? null;
    button?.addEventListener?.("click", () => this.setSound(!this.soundOn));
    this.renderSoundButton();
  }

  setSound(on) {
    this.soundOn = on === true;
    this.write(SOUND_KEYS[this.page], this.soundOn ? "on" : "off");
    // 打開時在這次點擊內響一聲：確認音量，也讓瀏覽器允許之後發聲。
    if (this.soundOn) {
      try {
        this.beep("info");
      } catch {
        // 不能發聲時照樣記住偏好。
      }
    }
    this.renderSoundButton();
  }

  renderSoundButton() {
    const button = this.soundButton;
    if (!button) return;
    // 只有圖示的控制列按鈕：文字寫進按鈕內的隱藏文字 .control-label（PREMIUM-PLAYER.md），沒有時寫進按鈕本身。
    (button.querySelector?.(".control-label") || button).textContent = `提示音：${this.soundOn ? "開" : "關"}`;
    button.setAttribute?.("aria-pressed", String(this.soundOn));
    button.title = "通知的提示音（預設關，避免被麥克風收進直播）";
  }

  attachDesktopButton(button) {
    this.desktopButton = button ?? null;
    button?.addEventListener?.("click", () => { void this.toggleDesktop(); });
    this.renderDesktopButton();
  }

  // 只在使用者按下按鈕時才請求權限；已經開啟時再按一次就關閉（瀏覽器的權限不變）。
  async toggleDesktop() {
    const Api = this.DesktopNotification;
    if (!Api) {
      this.renderDesktopButton();
      return;
    }
    if (this.desktopOn) {
      this.desktopOn = false;
    } else {
      let permission = this.permission();
      if (permission === "default") {
        permission = await new Promise((resolve) => {
          try {
            // 舊版 Safari 用 callback，新版回傳 Promise。
            const result = Api.requestPermission((value) => resolve(value));
            if (result?.then) result.then(resolve, () => resolve("denied"));
          } catch {
            resolve("denied");
          }
        });
      }
      this.desktopOn = permission === "granted";
    }
    this.write(DESKTOP_KEY, this.desktopOn ? "on" : "off");
    this.renderDesktopButton();
  }

  renderDesktopButton() {
    const button = this.desktopButton;
    if (!button) return;
    const permission = this.permission();
    let text = this.desktopOn ? "桌面通知：開" : "開啟桌面通知";
    let title = "分頁在背景時，用電腦的桌面通知提醒新的申請與點歌";
    if (permission === "unsupported") {
      text = "這個瀏覽器不支援桌面通知";
      title = "";
    } else if (permission === "denied") {
      text = "桌面通知已被瀏覽器封鎖";
      title = "請在瀏覽器的網站設定允許通知後重新整理";
    }
    button.textContent = text;
    button.title = title;
    button.disabled = permission === "unsupported" || permission === "denied";
    button.setAttribute?.("aria-pressed", String(this.desktopOn));
  }
}

/** 觀看頁與主播後台的掛勾：建立通知中心並接上提示音（兩頁都有）與桌面通知（只有主播後台）的按鈕。 */
export function initNotify(doc = globalThis.document, options = {}) {
  if (!doc?.body || typeof doc.createElement !== "function") return null;
  const page = doc.querySelector?.(".studio-page") ? "studio" : "watch";
  const center = new NotificationCenter({ page, doc, ...options });
  center.attachSoundButton(doc.getElementById?.("notify-sound") ?? null);
  if (page === "studio") center.attachDesktopButton(doc.getElementById?.("notify-desktop") ?? null);
  return center;
}

// 瀏覽器載入時建立；測試在 Node import 時沒有 document，不做任何事。
const pageNotify = initNotify(globalThis.document);
if (pageNotify) globalThis.StreamTogetherNotify = pageNotify;
