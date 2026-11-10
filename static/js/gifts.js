// 禮物斗內的畫面元件：只顯示伺服器送來的資料；價格與扣點一律由伺服器決定。
// 使用者名稱與禮物文字只透過 textContent 顯示，不交給 HTML parser。

// 與 media.css 的 gift-pop 動畫長度一致；用計時器移除，減少動態效果時也能清掉。
export const GIFT_DURATION_MS = 3000;
// 同時顯示的橫幅上限；超過的排隊依序顯示，佇列滿了才丟棄（聊天室仍有紀錄）。
export const MAX_VISIBLE_GIFTS = 3;
export const MAX_QUEUED_GIFTS = 20;
// 與伺服器 database.LEADERBOARD_LIMIT 一致。
export const LEADERBOARD_SIZE = 5;

export function formatPoints(value) {
  return Number.isInteger(value) ? `${value.toLocaleString("zh-TW")} 點` : "—";
}

// 只接受形狀正確的事件；缺欄位或型別錯誤時不顯示。
function giftEvent(data) {
  const gift = data?.gift;
  if (typeof data?.sender !== "string" || typeof gift?.name !== "string" || typeof gift?.emoji !== "string") return null;
  return { sender: data.sender, name: gift.name, emoji: gift.emoji };
}

export class GiftLayer {
  constructor(container, { limit = MAX_VISIBLE_GIFTS, queueLimit = MAX_QUEUED_GIFTS } = {}) {
    this.container = container;
    this.limit = limit;
    this.queueLimit = queueLimit;
    this.active = new Map();
    this.queue = [];
  }

  // 回傳 "shown"、"queued" 或 "dropped"，方便測試與除錯。
  show(data) {
    const event = giftEvent(data);
    if (!event || !this.container) return "dropped";
    if (this.active.size < this.limit) {
      this.display(event);
      return "shown";
    }
    if (this.queue.length >= this.queueLimit) return "dropped";
    this.queue.push(event);
    return "queued";
  }

  display(event) {
    // document／setTimeout 在呼叫當下才取得，配合測試替換的假物件。
    const doc = globalThis.document;
    const banner = doc.createElement("div");
    banner.className = "gift-banner";
    const emoji = doc.createElement("span");
    emoji.className = "gift-emoji";
    emoji.textContent = event.emoji;
    const text = doc.createElement("span");
    text.className = "gift-text";
    text.textContent = `${event.sender} 送了 ${event.name}`;
    banner.append(emoji, text);
    this.container.append(banner);
    this.active.set(banner, globalThis.setTimeout(() => this.remove(banner), GIFT_DURATION_MS));
  }

  remove(banner) {
    if (!this.active.has(banner)) return;
    globalThis.clearTimeout(this.active.get(banner));
    this.active.delete(banner);
    banner.remove();
    const next = this.queue.shift();
    if (next) this.display(next);
  }

  // 停播、換場或斷線時立即清掉橫幅、佇列與計時器。
  clear() {
    this.queue.length = 0;
    for (const banner of [...this.active.keys()]) this.remove(banner);
  }
}

function validEntry(entry) {
  return Number.isInteger(entry?.rank) && typeof entry?.username === "string" && Number.isInteger(entry?.total);
}

// 本場斗內排行榜：只接受目前場次、且 version 不比目前舊的資料，
// 避免 gift:sync 的 ACK 晚於推播抵達時，把新排行榜蓋回舊的。
export class Leaderboard {
  constructor(list, empty) {
    this.list = list;
    this.empty = empty;
    this.streamId = null;
    this.version = 0;
    this.entries = [];
    this.render();
  }

  reset(streamId) {
    this.streamId = typeof streamId === "string" && streamId ? streamId : null;
    this.version = 0;
    this.entries = [];
    this.render();
  }

  apply(update) {
    if (!this.streamId || update?.stream_id !== this.streamId) return false;
    if (!Number.isInteger(update.version) || update.version < this.version || !Array.isArray(update.entries)) return false;
    this.version = update.version;
    this.entries = update.entries.filter(validEntry).slice(0, LEADERBOARD_SIZE);
    this.render();
    return true;
  }

  render() {
    const doc = globalThis.document;
    const items = this.entries.map((entry) => {
      const item = doc.createElement("li");
      item.className = "gift-rank";
      const name = doc.createElement("span");
      name.className = "gift-rank-name";
      name.textContent = entry.username;
      const total = doc.createElement("span");
      total.className = "gift-rank-total";
      total.textContent = formatPoints(entry.total);
      item.append(name, total);
      return item;
    });
    this.list.replaceChildren(...items);
    this.empty.hidden = items.length > 0;
    this.empty.textContent = this.streamId ? "本場還沒有人送禮，成為第一位吧！" : "開播後顯示本場排行榜。";
  }
}
