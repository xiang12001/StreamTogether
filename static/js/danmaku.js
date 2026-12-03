// 彈幕圖層：聊天訊息由右往左飄過影片。只顯示伺服器送來的文字，一律透過 textContent，不交給 HTML parser。

// 與 media.css 的 danmaku-fly 動畫長度一致；用計時器移除，減少動態效果時（沒有動畫事件）也能清掉。
export const DANMAKU_DURATION_MS = 8000;
// 同時顯示的上限；聊天很熱絡時直接丟掉新的，不替換舊的（聊天室仍有完整紀錄）。
export const MAX_ACTIVE_DANMAKU = 30;
// 軌道數與每條軌道的垂直位置（影片高度百分比）；避開底部的播放器控制列。
export const DANMAKU_LANES = 6;
const LANE_TOP_START = 4;
const LANE_TOP_STEP = 12;
// 單則最多顯示字數（Unicode code point），超過以「…」截斷；完整內容在聊天室。
export const DANMAKU_MAX_CHARS = 40;

// 換行與連續空白壓成單一空白，彈幕只顯示一行；空白訊息回傳空字串。
export function danmakuText(content) {
  if (typeof content !== "string") return "";
  const characters = Array.from(content.replace(/\s+/g, " ").trim());
  if (characters.length <= DANMAKU_MAX_CHARS) return characters.join("");
  return `${characters.slice(0, DANMAKU_MAX_CHARS).join("")}…`;
}

// 彈幕開關偏好（觀眾頁與主播頁各用自己的 key）。無痕視窗或封鎖網站資料時 localStorage
// 可能不存在或丟出例外，此時預設開啟、不記住。
export function loadDanmakuPreference(key) {
  try {
    return globalThis.localStorage?.getItem(key) !== "off";
  } catch {
    return true;
  }
}

export function storeDanmakuPreference(key, enabled) {
  try {
    globalThis.localStorage?.setItem(key, enabled ? "on" : "off");
  } catch {
    // 無法保存只影響下次載入，本頁仍照目前選擇運作。
  }
}

/**
 * 只有圖示的開關（主播預覽的「彈幕」「語音」，PREMIUM-PLAYER.md）：「彈幕：開」這類文字寫進按鈕內的隱藏文字 .control-label
 * （沒有時寫進按鈕本身），名稱（aria-label）與滑鼠提示（title）跟著狀態。一律以 textContent 寫入。
 * 放在這裡是因為 broadcast.js 已經 import 這個檔案（偏好存取也在這裡）；Codex 的頁面測試只認得原本的 import。
 */
export function renderToggleLabel(button, text) {
  if (!button) return;
  (button.querySelector?.(".control-label") || button).textContent = text;
  button.setAttribute?.("aria-label", text);
  button.title = text;
}

export class DanmakuLayer {
  constructor(container, { limit = MAX_ACTIVE_DANMAKU, lanes = DANMAKU_LANES } = {}) {
    this.container = container;
    this.limit = limit;
    this.lanes = lanes;
    this.nextLane = 0;
    this.active = new Map();
    this.deleted = new Set();
  }

  // 回傳是否真的顯示；格式不符、內容空白或已達上限時不動作。
  show(data) {
    if (this.deleted.has(data?.id)) return false;
    const text = danmakuText(data?.content);
    if (!text || !this.container || this.active.size >= this.limit) return false;
    // document／setTimeout 在呼叫當下才取得，配合測試替換的假物件。
    const element = globalThis.document.createElement("span");
    element.className = "danmaku";
    if (Number.isInteger(data?.id)) element.dataset.messageId = String(data.id);
    element.textContent = text;
    // 軌道輪流使用，讓連續訊息分散在不同高度。
    const lane = this.nextLane;
    this.nextLane = (lane + 1) % this.lanes;
    element.dataset.lane = String(lane);
    element.style.top = `${LANE_TOP_START + lane * LANE_TOP_STEP}%`;
    this.container.append(element);
    const timer = globalThis.setTimeout(() => this.remove(element), DANMAKU_DURATION_MS);
    this.active.set(element, timer);
    return true;
  }

  remove(element) {
    if (!this.active.has(element)) return;
    globalThis.clearTimeout(this.active.get(element));
    this.active.delete(element);
    element.remove();
  }

  // 刪留言時，同步移除正在飛的彈幕；遲到的同一則訊息也不再顯示。
  removeMessage(id) {
    if (!Number.isInteger(id)) return;
    this.deleted.add(id);
    for (const element of [...this.active.keys()]) {
      if (element.dataset.messageId === String(id)) this.remove(element);
    }
  }

  // 停播、換場、斷線或觀眾關閉彈幕時，立即清掉畫面與計時器。
  clear() {
    for (const element of [...this.active.keys()]) this.remove(element);
  }
}
