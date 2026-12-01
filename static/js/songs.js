/** 點歌系統（#57）：觀看頁點歌（花點數）、主播後台的點歌清單（開始唱、跳過退點、唱完）。
 *
 * - 伺服器廣播 song:queue {stream_id, price, current, queue}；只有編號、歌名與點歌人名稱。文字一律用 textContent。
 * - 觀看頁：watch.js 經 globalThis.StreamTogetherSongs.attachViewer 提供 socket 與直播狀態；點歌成功或被退點時，
 *   以 streamtogether:points 事件通知 watch.js 更新點數。
 * - 主播頁：broadcast.js 經 attachHost 提供 socket 與 live()（自己正在直播的 stream_id），每次更新畫面時呼叫 sync()。
 */
import { formatTWD } from "./gifts.js";
import { mediaErrorMessage, request } from "./webrtc-common.js";

export const SONG_PRICE = 100;
export const MAX_TITLE_LENGTH = 40;

export function normalizeTitle(value) {
  return String(value ?? "").split(/\s+/).filter(Boolean).join(" ");
}

export function titleLength(value) {
  return Array.from(normalizeTitle(value)).length;
}

function validView(view) {
  return !!view && typeof view === "object" && Array.isArray(view.queue);
}

function item(doc, className) {
  const node = doc.createElement("li");
  node.className = className;
  return node;
}

function songLabel(doc, entry) {
  const title = doc.createElement("span");
  title.className = "song-title";
  title.textContent = entry.title;
  const who = doc.createElement("span");
  who.className = "song-by";
  who.textContent = `點歌：${entry.name}`;
  return [title, who];
}

function notifyPoints(balance) {
  if (!Number.isInteger(balance)) return;
  globalThis.dispatchEvent?.(new CustomEvent("streamtogether:points", { detail: { balance } }));
}

// ===== 觀看頁 =====
export class SongRequestPanel {
  constructor(elements, {
    doc = globalThis.document, loggedIn = false, onPoints = notifyPoints,
    // 即時通知（notify.js）：沒載入時是 null，行為與原本相同。
    notifier = () => globalThis.StreamTogetherNotify ?? null,
  } = {}) {
    this.el = elements;
    this.doc = doc;
    this.loggedIn = loggedIn;
    this.notifier = notifier;
    this.refunds = 0;
    this.onPoints = (balance) => { if (Number.isInteger(balance)) onPoints(balance); };
    this.page = null;
    this.view = null;
    this.pending = false;
    this.message = "";
    this.errorText = "";
    elements.input?.addEventListener("input", () => this.render());
    elements.form?.addEventListener("submit", (event) => {
      event.preventDefault?.();
      void this.submit();
    });
  }

  attach(page) {
    this.page = page;
    const { socket } = page;
    socket.on("song:queue", (view) => {
      if (validView(view) && view.stream_id === this.stream()) {
        this.view = view;
        this.render();
      }
    });
    socket.on("song:refunded", (data) => {
      if (typeof data?.title !== "string") return;
      this.message = data.reason === "skipped"
        ? `主播跳過了「${data.title}」，已退回 ${formatTWD(data.amount)}。`
        : `直播結束，「${data.title}」沒有唱到，已退回 ${formatTWD(data.amount)}。`;
      this.onPoints(data.balance);
      // 即時通知：一般資訊，幾秒後消失。
      this.refunds += 1;
      this.notifier()?.show({ key: `song-refund:${this.refunds}`, kind: "info", title: "點歌已退款", body: this.message });
      this.render();
    });
    socket.on("stream:state", () => {
      const stream = this.stream();
      if (stream !== this.view?.stream_id) {
        this.view = null;
        if (stream) void this.sync();
      }
      this.render();
    });
    socket.on("connect", () => { void this.sync(); });
    this.render();
  }

  stream() {
    const state = this.page?.state();
    return state?.live ? state.stream_id : null;
  }

  async sync() {
    const stream = this.stream();
    if (!stream || !this.page?.socket.connected) return;
    try {
      const view = await request(this.page.socket, "song:sync", {});
      if (validView(view) && view.stream_id === this.stream()) this.view = view;
    } catch {
      // 讀不到清單只影響顯示；下一次廣播會更新。
    }
    this.render();
  }

  async submit() {
    const stream = this.stream();
    const title = normalizeTitle(this.el.input?.value);
    if (!stream || this.pending || !this.loggedIn || !title || titleLength(title) > MAX_TITLE_LENGTH) return;
    this.pending = true;
    this.errorText = "";
    this.render();
    try {
      const result = await request(this.page.socket, "song:request", { stream_id: stream, title });
      if (this.el.input) this.el.input.value = "";
      this.message = `已點歌「${result.song?.title ?? title}」，扣款 ${formatTWD(result.price ?? SONG_PRICE)}。`;
      this.onPoints(result.balance);
    } catch (failure) {
      this.errorText = mediaErrorMessage(failure);
      this.onPoints(failure?.response?.balance);
    } finally {
      this.pending = false;
      this.render();
    }
  }

  render() {
    const { el, view } = this;
    const live = !!this.stream();
    if (el.root) el.root.hidden = !live;
    if (el.now) el.now.textContent = view?.current ? `${view.current.title}（點歌：${view.current.name}）` : "—";
    if (el.list) {
      el.list.replaceChildren(...(view?.queue || []).map((entry) => {
        const node = item(this.doc, "song-item");
        node.append(...songLabel(this.doc, entry));
        return node;
      }));
    }
    if (el.empty) el.empty.hidden = !!view?.queue?.length;
    const length = titleLength(el.input?.value);
    if (el.count) {
      el.count.textContent = `${length} / ${MAX_TITLE_LENGTH} 字`;
      el.count.classList?.toggle("over-limit", length > MAX_TITLE_LENGTH);
    }
    if (el.input) el.input.disabled = !live || !this.loggedIn || this.pending;
    if (el.submit) {
      el.submit.disabled = !live || !this.loggedIn || this.pending || length === 0 || length > MAX_TITLE_LENGTH;
      el.submit.textContent = this.pending ? "點歌中…" : `點歌（${formatTWD(view?.price ?? SONG_PRICE)}）`;
    }
    let status = this.message;
    if (!status && live && !this.loggedIn) status = "登入後可以用 Demo 金額點歌。";
    if (el.status && el.status.textContent !== status) el.status.textContent = status;
    if (el.error && el.error.textContent !== this.errorText) el.error.textContent = this.errorText;
  }
}

// ===== 主播後台 =====
export class SongQueuePanel {
  constructor(elements, {
    doc = globalThis.document,
    // 即時通知（notify.js）：沒載入時是 null，行為與原本相同。
    notifier = () => globalThis.StreamTogetherNotify ?? null,
  } = {}) {
    this.el = elements;
    this.doc = doc;
    this.notifier = notifier;
    this.host = null;
    this.stream = null;
    this.view = null;
    this.busy = false;
    this.message = "";
    // 這一場看過的點歌編號（null：還沒讀到第一份清單）與目前跳出的點歌通知 key。
    this.knownSongs = null;
    this.songKeys = new Set();
    // 重新整理前就在排的歌：不跳通知，只記到活動紀錄（notify.js 的 record，STUDIO-DASHBOARD.md）。
    this.recordKeys = new Set();
    elements.finish?.addEventListener("click", () => { void this.act("song:finish", {}); });
    elements.skipCurrent?.addEventListener("click", () => {
      if (this.view?.current) void this.act("song:skip", { song_id: this.view.current.id });
    });
  }

  attachHost(host) {
    this.host = host;
    host.socket.on("song:queue", (view) => {
      if (validView(view) && view.stream_id === this.stream) {
        this.view = view;
        this.render();
      }
    });
    this.render();
  }

  // broadcast.js 每次更新畫面時呼叫：開播時讀一次清單，停播時清空。
  sync() {
    const live = this.host?.live() ?? null;
    if (live === this.stream) return;
    this.stream = live;
    this.view = null;
    this.message = "";
    this.knownSongs = null;
    if (live) void this.load();
    this.render();
  }

  async load() {
    const stream = this.stream;
    try {
      const view = await request(this.host.socket, "song:sync", {});
      if (validView(view) && view.stream_id === this.stream) this.view = view;
    } catch {
      // 下一次廣播會更新。
    }
    if (stream === this.stream) this.render();
  }

  async act(event, payload) {
    const stream = this.stream;
    if (!stream || this.busy) return;
    this.busy = true;
    this.render();
    try {
      const result = await request(this.host.socket, event, { stream_id: stream, ...payload });
      if (validView(result) && result.stream_id === this.stream) this.view = result;
      this.message = event === "song:skip" ? `已跳過，退回 ${formatTWD(result.refunded ?? SONG_PRICE)} 給點歌的觀眾。` : "";
    } catch (failure) {
      this.message = mediaErrorMessage(failure);
    } finally {
      this.busy = false;
      this.render();
    }
  }

  button(label, className, onClick) {
    const node = this.doc.createElement("button");
    node.type = "button";
    node.className = className;
    node.textContent = label;
    node.disabled = this.busy || !this.stream;
    node.addEventListener("click", () => { if (!node.disabled) onClick(); });
    return node;
  }

  render() {
    const { el, view } = this;
    const current = view?.current;
    if (el.now) el.now.textContent = current ? `${current.title}（點歌：${current.name}）` : "—";
    if (el.finish) el.finish.disabled = !current || this.busy;
    if (el.skipCurrent) el.skipCurrent.disabled = !current || this.busy;
    const queue = this.stream ? view?.queue || [] : [];
    if (el.list) {
      el.list.replaceChildren(...queue.map((entry) => {
        const node = item(this.doc, "song-item");
        const actions = this.doc.createElement("span");
        actions.className = "song-actions";
        actions.append(
          this.button("開始唱", "song-start", () => { void this.act("song:start", { song_id: entry.id }); }),
          this.button("跳過（退款）", "secondary-button song-skip", () => { void this.act("song:skip", { song_id: entry.id }); }),
        );
        node.append(...songLabel(this.doc, entry), actions);
        return node;
      }));
    }
    if (el.empty) {
      el.empty.hidden = queue.length > 0;
      el.empty.textContent = this.stream ? "目前沒有人點歌。" : "開播後，觀眾點的歌會出現在這裡。";
    }
    if (el.count) el.count.textContent = queue.length ? `${queue.length} 首等待中` : "";
    if (el.status && el.status.textContent !== this.message) el.status.textContent = this.message;
    this.syncSongNotices(queue);
  }

  // 即時通知：開播後新來的點歌各一則，按鈕和清單相同（開始唱、跳過（退款）），直接呼叫上面的 act。
  // 第一次讀到的清單（例如重新整理後已經在排的歌）不跳，只記到活動紀錄（record）；歌離開清單（開始唱、跳過、停播）時移除。
  syncSongNotices(queue) {
    const center = this.notifier();
    if (!center) return;
    if (!this.stream || !this.view) {
      for (const key of this.songKeys) center.remove(key);
      this.songKeys.clear();
      for (const key of this.recordKeys) center.remove(key);
      this.recordKeys.clear();
      return;
    }
    this.knownSongs ??= new Set(queue.map((entry) => entry.id));
    const keys = new Set();
    const recorded = new Set();
    for (const entry of queue) {
      const key = `song:${this.stream}:${entry.id}`;
      if (!this.knownSongs.has(entry.id)) {
        this.knownSongs.add(entry.id);
        this.songKeys.add(key);
      }
      const notice = {
        key, kind: "action", title: `${entry.name} 點了《${entry.title}》`,
        actions: [
          { label: "開始唱", primary: true, disabled: this.busy, onClick: () => { void this.act("song:start", { song_id: entry.id }); } },
          { label: "跳過（退款）", disabled: this.busy, onClick: () => { void this.act("song:skip", { song_id: entry.id }); } },
        ],
      };
      if (!this.songKeys.has(key)) {
        // 通知中心沒有 record（例如舊版或測試替身）時照原本的做法：不跳也不記。
        if (typeof center.record === "function") {
          recorded.add(key);
          center.record(notice);
        }
        continue;
      }
      keys.add(key);
      center.show(notice);
    }
    for (const key of this.songKeys) {
      if (keys.has(key)) continue;
      center.remove(key);
      this.songKeys.delete(key);
    }
    for (const key of this.recordKeys) if (!recorded.has(key)) center.remove(key);
    this.recordKeys = recorded;
  }
}

export function initSongs(doc = globalThis.document) {
  const byId = (id) => doc?.getElementById?.(id);
  const panel = byId("song-panel");
  const queue = byId("song-queue");
  const api = {};
  if (panel) {
    const viewer = new SongRequestPanel({
      root: panel, form: byId("song-form"), input: byId("song-title"), count: byId("song-title-count"),
      submit: byId("song-submit"), status: byId("song-status"), error: byId("song-error"),
      now: byId("song-now"), list: byId("song-upcoming"), empty: byId("song-upcoming-empty"),
    }, { doc, loggedIn: panel.dataset?.loggedIn === "1" });
    api.attachViewer = (page) => viewer.attach(page);
    api.viewer = viewer;
  }
  if (queue) {
    const host = new SongQueuePanel({
      now: byId("song-queue-now"), finish: byId("song-finish"), skipCurrent: byId("song-skip-current"),
      list: byId("song-queue-list"),
      empty: byId("song-queue-empty"), status: byId("song-queue-status"), count: byId("song-queue-count"),
    }, { doc });
    api.attachHost = (page) => host.attachHost(page);
    api.sync = () => host.sync();
    api.host = host;
  }
  return panel || queue ? api : null;
}

const pageSongs = initSongs(globalThis.document);
if (pageSongs) globalThis.StreamTogetherSongs = pageSongs;
