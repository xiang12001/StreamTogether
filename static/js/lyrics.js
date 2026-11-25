/** 歌詞字幕（#46）：主播貼上歌詞，唱歌時用按鈕或方向鍵一行一行送出，觀眾在現有的字幕圖層看到。
 *
 * - 沿用即時字幕的送出、限流與觀眾端顯示（captions.js／captions.py），不需要語音辨識，不存檔。
 * - 歌詞顯示中，語音字幕暫停送出（captions.js 的 StudioCaptions 負責），清除後恢復。
 * - 觀眾端的字幕 5 秒沒更新就淡出，所以顯示中每 3 秒重送同一行：唱得慢也不會消失，中途進來的觀眾也看得到。
 *
 * 歌詞只在這一頁的輸入框裡，重新整理就沒有了。本模組不 import 其他檔案，只經 globalThis.StreamTogetherCaptions.lyrics 送出。
 */
export const KEEPALIVE_MS = 3000;
export const RETRY_MS = 800;
export const MAX_LYRIC_LINES = 500;
// 觀眾畫面最多兩行；一行約 36 個全形字，手機上也放得下。全形算 2、半形算 1。
export const MAX_LINE_WIDTH = 72;

const TIMESTAMP = /\[\d{1,2}:\d{2}(?:[.:]\d{1,3})?\]/g;
const BREAK_AFTER = new Set([" ", "，", "。", "、", "；", "！", "？", ",", ".", ";", "!", "?", "　"]);

export function displayWidth(text) {
  let width = 0;
  for (const character of text) width += character.codePointAt(0) >= 0x2e80 ? 2 : 1;
  return width;
}

/** 太長的一句拆成多行，優先在空白或標點之後斷開。 */
export function splitLine(line, limit = MAX_LINE_WIDTH) {
  const parts = [];
  let rest = Array.from(line);
  while (displayWidth(rest.join("")) > limit) {
    let width = 0;
    let end = 0;
    let cut = 0;
    for (const character of rest) {
      width += displayWidth(character);
      if (width > limit) break;
      end += 1;
      if (BREAK_AFTER.has(character)) cut = end;
    }
    // 標點太前面時寧可直接斷字，不會留下只有幾個字的一行。
    const at = Math.max(1, cut >= end / 2 ? cut : end);
    parts.push(rest.slice(0, at).join("").trim());
    rest = rest.slice(at);
  }
  parts.push(rest.join("").trim());
  return parts.filter(Boolean);
}

/** 一行一句；略過空白行，去掉 LRC 的時間標記，壓掉多餘的空白。 */
export function parseLyrics(text) {
  if (typeof text !== "string") return [];
  return text.split(/\r\n|\r|\n/)
    .map((line) => line.replace(TIMESTAMP, "").replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .flatMap((line) => splitLine(line))
    .slice(0, MAX_LYRIC_LINES);
}

const EDITABLE = new Set(["INPUT", "TEXTAREA", "SELECT"]);

/** 正在輸入文字、拉滑桿或選單時，方向鍵照原本的用途。 */
export function isEditable(target) {
  return !!target && (EDITABLE.has(target.tagName) || target.isContentEditable === true);
}

export class LyricsController {
  constructor(elements, {
    captions = () => globalThis.StreamTogetherCaptions?.lyrics,
    setTimeout: setTimer = (callback, delay) => globalThis.setTimeout(callback, delay),
    clearTimeout: clearTimer = (id) => globalThis.clearTimeout(id),
  } = {}) {
    this.elements = elements;
    this.captions = captions;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.lines = [];
    this.index = -1;
    // 觀眾目前看到的那一行；null 代表沒有顯示歌詞。
    this.shown = null;
    this.live = false;
    this.message = "";
    this.timer = null;
    elements.text?.addEventListener("input", () => this.load());
    elements.advance?.addEventListener("click", () => this.next());
    elements.previous?.addEventListener("click", () => this.previous());
    elements.clear?.addEventListener("click", () => this.clear());
    elements.restart?.addEventListener("click", () => this.restart());
    captions()?.subscribe((state) => this.sync(state));
    this.load();
  }

  // 歌詞改動時盡量停在同一句；那一句不見了就從頭開始，觀眾看到的字等下一次按鍵才換。
  load() {
    const current = this.lines[this.index];
    this.lines = parseLyrics(this.elements.text?.value ?? "");
    if (current === undefined || this.lines[this.index] !== current) this.index = this.lines.indexOf(current);
    this.render();
  }

  // captions.js 通知直播狀態；live 為 false（停播、斷線）或歌詞被「清除字幕」清掉時同步。
  sync({ live, lyric }) {
    if (!live) {
      this.index = -1;
      this.message = "";
    }
    this.live = live === true;
    if (!this.live || lyric === null) this.stopShowing();
    this.render();
  }

  stopShowing() {
    this.shown = null;
    this.schedule(null);
  }

  schedule(delay) {
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = delay === null ? null : this.setTimer(() => {
      this.timer = null;
      this.transmit();
    }, delay);
  }

  // 送出（或重送）目前顯示的那一行。
  transmit() {
    const text = this.shown;
    if (text === null || !this.live) return;
    this.schedule(KEEPALIVE_MS);
    const sent = this.captions()?.send(text, (result) => {
      if (this.shown !== text) return;
      if (result.ok) this.message = "";
      else if (result.code === "RATE_LIMITED") {
        // 按太快：稍後自動補送目前這一行，不用主播再按一次。
        this.message = "按得太快，稍後自動補送這一行。";
        this.schedule(RETRY_MS);
      } else this.message = result.error || "歌詞沒有送出，會自動再試。";
      this.render();
    });
    if (!sent) this.message = "歌詞沒有送出，會自動再試。";
  }

  show(index) {
    this.index = index;
    this.shown = this.lines[index];
    this.message = "";
    this.transmit();
    this.render();
  }

  next() {
    if (!this.live || !this.lines.length) return;
    if (this.index + 1 < this.lines.length) this.show(this.index + 1);
    else {
      this.message = "已經是最後一行；唱完請按「清除」。";
      this.render();
    }
  }

  previous() {
    if (!this.live || this.index < 0) return;
    // 清除之後按上一行：先把剛才那一行放回來。
    if (this.shown === null) this.show(this.index);
    else if (this.index > 0) this.show(this.index - 1);
    else this.restart();
  }

  // 間奏時清掉觀眾的字幕；位置不變，下一次從下一行繼續。
  clear() {
    this.stopShowing();
    this.message = "";
    this.captions()?.clear();
    this.render();
  }

  restart() {
    this.index = -1;
    this.clear();
  }

  // 方向鍵：↓ → 下一行，↑ ← 上一行。回傳是否處理了這個按鍵。
  handleKey(event) {
    const forward = event.key === "ArrowDown" || event.key === "ArrowRight";
    const back = event.key === "ArrowUp" || event.key === "ArrowLeft";
    if (!forward && !back) return false;
    if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return false;
    if (!this.live || !this.lines.length || !this.elements.keys?.checked || !this.elements.group?.open || isEditable(event.target)) return false;
    event.preventDefault();
    // 按住不放不會一路跳下去。
    if (!event.repeat) {
      if (forward) this.next();
      else this.previous();
    }
    return true;
  }

  statusText() {
    if (this.message) return this.message;
    if (!this.lines.length) return "貼上歌詞後，開播時就能一行一行送出。";
    if (!this.live) return `共 ${this.lines.length} 行；開播後才能送出。`;
    if (this.index < 0) return `共 ${this.lines.length} 行；按「下一行」送出第一行。`;
    return this.shown === null
      ? `第 ${this.index + 1}／${this.lines.length} 行之後已清除；按「下一行」繼續。`
      : `第 ${this.index + 1}／${this.lines.length} 行，觀眾看得到；語音字幕暫停送出。`;
  }

  render() {
    const { advance, previous, clear, restart, current, upcoming, status } = this.elements;
    const ready = this.live && this.lines.length > 0;
    if (advance) advance.disabled = !ready;
    if (previous) previous.disabled = !ready || this.index < 0;
    if (clear) clear.disabled = !this.live || this.shown === null;
    if (restart) restart.disabled = !ready || (this.index < 0 && this.shown === null);
    if (current) current.textContent = this.shown ?? "";
    if (upcoming) upcoming.textContent = this.lines[this.index + 1] ?? "";
    // aria-live 區域：內容有變才寫入，避免重複朗讀。
    const text = this.statusText();
    if (status && status.textContent !== text) status.textContent = text;
  }
}

export function initLyrics(doc = globalThis.document, options = {}) {
  const text = doc?.getElementById?.("lyrics-text");
  if (!text) return null;
  const controller = new LyricsController({
    text,
    group: doc.getElementById("lyrics-group"),
    advance: doc.getElementById("lyrics-advance"),
    previous: doc.getElementById("lyrics-previous"),
    clear: doc.getElementById("lyrics-clear"),
    restart: doc.getElementById("lyrics-restart"),
    keys: doc.getElementById("lyrics-keys"),
    current: doc.getElementById("lyrics-current"),
    upcoming: doc.getElementById("lyrics-upcoming"),
    status: doc.getElementById("lyrics-status"),
  }, options);
  doc.addEventListener("keydown", (event) => { controller.handleKey(event); });
  return controller;
}

initLyrics();
