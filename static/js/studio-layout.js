/** 主播後台的版面輔助（#78）：只處理顯示，不碰直播、連線與 Socket.IO（那些都在 broadcast.js 與各功能檔）。
 *
 * - 左欄分區（<details data-group>）：預設全部收合；展開與收合記在這個瀏覽器（localStorage 失敗時照常運作，只是不記住）。
 * - 分區標題旁的狀態小標：看各分區既有按鈕的狀態（aria-pressed、文字、hidden、disabled）決定，例如「播放中」「上台中」。
 *   三欄儀表板新增的分區（麥克風與鏡頭等）由 studio-dashboard.js 顯示，這裡只更新自己認得的小標。
 * - 預覽下方的分頁：「互動」「觀眾」「連線數據」「使用提示」；只切換 hidden，不移除元素。
 *   有新的連麥申請（觀眾）且該分頁沒在顯示時，標籤出現提示點，點開就消失。點歌清單已移到左欄，新的點歌在右欄活動紀錄。
 * 不 import 其他檔案；所有文字以 textContent 寫入。
 */
export const STUDIO_GROUPS_KEY = "streamtogether.studioGroups";
export const DEFAULT_TAB = "interact";

// ===== 收合記憶 =====

/** 讀取上次展開的分區名稱；沒有、格式不對或 localStorage 不能用時回傳空陣列（全部收合）。 */
export function loadOpenGroups(storage = globalThis.localStorage, key = STUDIO_GROUPS_KEY) {
  try {
    const value = JSON.parse(storage?.getItem(key) || "[]");
    return Array.isArray(value) ? value.filter((name) => typeof name === "string") : [];
  } catch {
    return [];
  }
}

export function storeOpenGroups(names, storage = globalThis.localStorage, key = STUDIO_GROUPS_KEY) {
  try {
    storage?.setItem(key, JSON.stringify(names));
  } catch {
    // 無痕視窗或封鎖網站資料：只影響下次載入。
  }
}

export class GroupMemory {
  constructor(groups, { storage = globalThis.localStorage, key = STUDIO_GROUPS_KEY } = {}) {
    this.groups = Array.from(groups || []).filter((group) => group?.dataset?.group);
    this.storage = storage;
    this.key = key;
    const open = new Set(loadOpenGroups(storage, key));
    for (const group of this.groups) {
      group.open = open.has(group.dataset.group);
      group.addEventListener?.("toggle", () => this.save());
    }
  }

  save() {
    storeOpenGroups(this.groups.filter((group) => group.open).map((group) => group.dataset.group), this.storage, this.key);
  }
}

// ===== 狀態小標 =====

const THUMBNAIL_LABELS = Object.freeze({ auto: "自動", fix: "固定", upload: "上傳" });
const COHOST_LABELS = Object.freeze({ live: "上台中", invited: "邀請中", connecting: "連線中" });

/** 由畫面狀態算出每個小標的文字；空字串代表不顯示。 */
export function chipTexts(view = {}) {
  return {
    music: view.musicPlaying ? "播放中" : "",
    lyrics: view.lyricsShown ? "顯示中" : "",
    captions: view.captionsOn ? "開" : "",
    filters: typeof view.filter === "string" ? view.filter : "",
    screen: view.screenSharing ? "分享中" : "",
    cohost: COHOST_LABELS[view.cohost] || "",
    poll: view.pollOpen ? "進行中" : "",
    thumbnail: THUMBNAIL_LABELS[view.thumbnail] || "",
  };
}

const pressed = (node) => node?.getAttribute?.("aria-pressed") === "true";
const text = (node) => (node?.textContent || "").trim();
const shown = (node) => !!node && !node.hidden;

/** 從主播後台讀出狀態小標需要的資料；找不到的元素一律當作沒有在用。 */
export function readStudio(doc) {
  const byId = (id) => doc.getElementById(id);
  const filterButtons = [...(byId("filter-bar")?.querySelectorAll?.("button") || []),
    ...(byId("filter-bar-extra")?.querySelectorAll?.("button") || [])];
  const active = filterButtons.find(pressed);
  // 第一顆是「原始」：沒有套濾鏡時不顯示小標。
  const filter = active && active !== filterButtons[0] ? text(active) : "";
  const controls = byId("cohost-controls");
  let cohost = "";
  if (shown(controls)) {
    if (text(byId("cohost-end")) === "取消邀請") cohost = "invited";
    else cohost = byId("cohost-mute")?.disabled === false ? "live" : "connecting";
  }
  const thumbnail = ["auto", "fix", "upload"].find((mode) => pressed(byId(`thumbnail-${mode}`))) || "";
  return {
    musicPlaying: text(byId("music-toggle")) === "暫停音樂",
    lyricsShown: !!text(byId("lyrics-current")),
    captionsOn: pressed(byId("caption-start")),
    filter,
    screenSharing: pressed(byId("toggle-screen")),
    cohost,
    pollOpen: shown(byId("poll-close")) && shown(byId("poll-result")),
    thumbnail,
  };
}

export class StatusChips {
  constructor(doc, { root = doc.querySelector?.(".studio-tools"), Observer = globalThis.MutationObserver } = {}) {
    this.doc = doc;
    this.chips = new Map(Array.from(doc.querySelectorAll?.("[data-chip]") || []).map((chip) => [chip.dataset.chip, chip]));
    this.performance = doc.getElementById?.("performance-state") || null;
    this.update();
    if (root && typeof Observer === "function") {
      this.observer = new Observer(() => this.update());
      this.observer.observe(root, {
        subtree: true, childList: true, characterData: true, attributes: true,
        attributeFilter: ["aria-pressed", "hidden", "disabled"],
      });
    }
  }

  update() {
    const texts = chipTexts(readStudio(this.doc));
    for (const [name, chip] of this.chips) {
      // 這裡不認得的小標（三欄儀表板新增的分區）由 studio-dashboard.js 負責，不動。
      if (!Object.hasOwn(texts, name)) continue;
      const value = texts[name] || "";
      if (chip.textContent !== value) chip.textContent = value;
      if (chip.hidden !== !value) chip.hidden = !value;
      chip.classList?.toggle("is-on", !!value);
    }
    // 演出模式原本就一直顯示「開／關」（performance.js 寫入）；開的時候加上強調色。
    if (this.performance) this.performance.classList?.toggle("is-on", text(this.performance) === "開");
  }
}

// ===== 分頁 =====

export class StudioTabs {
  constructor({ tabs, panels }, { initial = DEFAULT_TAB } = {}) {
    this.tabs = Array.from(tabs || []);
    this.panels = Array.from(panels || []);
    this.active = null;
    for (const tab of this.tabs) {
      tab.addEventListener?.("click", () => this.select(tab.dataset.tab));
      tab.addEventListener?.("keydown", (event) => this.keydown(event));
    }
    this.select(this.tabs.some((tab) => tab.dataset.tab === initial) ? initial : this.tabs[0]?.dataset.tab);
  }

  dot(key) {
    return this.tabs.find((tab) => tab.dataset.tab === key)?.querySelector?.(".tab-dot") || null;
  }

  select(key, { focus = false } = {}) {
    if (!key) return;
    this.active = key;
    for (const tab of this.tabs) {
      const selected = tab.dataset.tab === key;
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
      if (selected && focus) tab.focus?.();
    }
    for (const panel of this.panels) panel.hidden = panel.dataset.tab !== key;
    this.clear(key);
  }

  /** 方向鍵、Home、End 在分頁之間移動（WAI-ARIA 分頁的鍵盤操作）。 */
  keydown(event) {
    const index = this.tabs.findIndex((tab) => tab.dataset.tab === this.active);
    const last = this.tabs.length - 1;
    const next = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: last }[event.key];
    if (next === undefined || index < 0) return;
    event.preventDefault?.();
    const target = this.tabs[(next + this.tabs.length) % this.tabs.length];
    this.select(target.dataset.tab, { focus: true });
  }

  /** 有新項目：該分頁沒在顯示時亮提示點。 */
  notify(key) {
    if (key === this.active) return;
    const dot = this.dot(key);
    if (dot) dot.hidden = false;
  }

  clear(key) {
    const dot = this.dot(key);
    if (dot) dot.hidden = true;
  }
}

/** 清單項目變多時呼叫 onNew、清空時呼叫 onEmpty（例如點歌清單、上台申請）。 */
export function watchList(list, { onNew, onEmpty }, Observer = globalThis.MutationObserver) {
  if (!list || typeof Observer !== "function") return null;
  let count = list.children?.length || 0;
  const observer = new Observer(() => {
    const next = list.children?.length || 0;
    if (next > count) onNew();
    else if (next === 0) onEmpty();
    count = next;
  });
  observer.observe(list, { childList: true });
  return observer;
}

export function initStudioLayout(doc = globalThis.document) {
  const tools = doc?.querySelector?.(".studio-tools");
  if (!tools) return null;
  const memory = new GroupMemory(tools.querySelectorAll("details[data-group]"));
  const chips = new StatusChips(doc, { root: tools });
  const tabs = new StudioTabs({
    tabs: doc.querySelectorAll(".studio-tabs [role=tab]"), panels: doc.querySelectorAll(".studio-tab-panel"),
  });
  // 點歌清單已移到左欄（STUDIO-DASHBOARD.md），新的點歌在右欄活動紀錄；分頁只為連麥申請亮提示點。
  watchList(doc.getElementById("cohost-requests"), { onNew: () => tabs.notify("audience"), onEmpty: () => tabs.clear("audience") });
  return { memory, chips, tabs };
}

initStudioLayout();
