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

// ===== 主播頁斗內大卡片 =====
// 依價格分級：越貴顯示越久、顏色越醒目（對應 media.css 的 superchat-tier-N）。用價格判斷，不寫死禮物代號。
export const SUPERCHAT_TIERS = [
  { tier: 4, minPrice: 500, duration: 20000 },
  { tier: 3, minPrice: 200, duration: 12000 },
  { tier: 2, minPrice: 50, duration: 8000 },
  { tier: 1, minPrice: 0, duration: 5000 },
];
// 一次只顯示一張，其餘排隊；排隊滿了才丟棄（聊天室仍有紀錄）。
export const MAX_QUEUED_SUPERCHATS = 20;
// 與伺服器 database.GIFT_MESSAGE_MAX_LENGTH 一致；以 Unicode code point 計算，同 Python len。
export const GIFT_MESSAGE_MAX_LENGTH = 50;

export function messageLength(value) {
  return typeof value === "string" ? Array.from(value.trim()).length : 0;
}

function superchatLevel(price) {
  return SUPERCHAT_TIERS.find((level) => price >= level.minPrice) || SUPERCHAT_TIERS.at(-1);
}

export function superchatTier(price) {
  return superchatLevel(price).tier;
}

export function superchatDuration(price) {
  return superchatLevel(price).duration;
}

// 只接受形狀正確的事件；留言不是字串或只有空白時視為沒有留言。
function superchatEvent(data) {
  const gift = data?.gift;
  if (typeof data?.sender !== "string" || typeof gift?.name !== "string" || typeof gift?.emoji !== "string"
    || !Number.isInteger(gift?.price) || gift.price <= 0) return null;
  const message = typeof data.message === "string" ? data.message.trim() : "";
  return { sender: data.sender, name: gift.name, emoji: gift.emoji, price: gift.price, message };
}

export class SuperchatQueue {
  // stage：放卡片的容器；empty：沒有卡片時的提示；queueNote：「還有 N 則排隊」。
  constructor({ stage, empty, queueNote }, { queueLimit = MAX_QUEUED_SUPERCHATS } = {}) {
    this.stage = stage;
    this.empty = empty;
    this.queueNote = queueNote;
    this.queueLimit = queueLimit;
    this.current = null;
    this.timer = null;
    this.queue = [];
    this.renderQueue();
  }

  // 回傳 "shown"、"queued" 或 "dropped"，方便測試與除錯。
  show(data) {
    const event = superchatEvent(data);
    if (!event || !this.stage) return "dropped";
    if (!this.current) {
      this.display(event);
      return "shown";
    }
    if (this.queue.length >= this.queueLimit) return "dropped";
    this.queue.push(event);
    this.renderQueue();
    return "queued";
  }

  display(event) {
    // document／setTimeout 在呼叫當下才取得，配合測試替換的假物件。
    const doc = globalThis.document;
    const duration = superchatDuration(event.price);
    const card = doc.createElement("div");
    card.className = `superchat superchat-tier-${superchatTier(event.price)}`;
    const emoji = doc.createElement("span");
    emoji.className = "superchat-emoji";
    emoji.textContent = event.emoji;
    const body = doc.createElement("div");
    body.className = "superchat-body";
    const sender = doc.createElement("strong");
    sender.className = "superchat-sender";
    sender.textContent = event.sender;
    const gift = doc.createElement("span");
    gift.className = "superchat-gift";
    gift.textContent = `送了 ${event.name}・${formatPoints(event.price)}`;
    body.append(sender, gift);
    if (event.message) {
      // 留言只作為文字節點顯示，絕不交給 HTML parser。
      const message = doc.createElement("p");
      message.className = "superchat-message";
      message.textContent = event.message;
      body.append(message);
    }
    // 進度條長度與顯示時間一致；減少動態效果時由 CSS 關閉動畫，計時器照常移除。
    const progress = doc.createElement("span");
    progress.className = "superchat-progress";
    progress.style.animationDuration = `${duration}ms`;
    card.append(emoji, body, progress);
    this.stage.replaceChildren(card);
    if (this.empty) this.empty.hidden = true;
    this.current = card;
    this.timer = globalThis.setTimeout(() => this.next(), duration);
    this.renderQueue();
  }

  next() {
    globalThis.clearTimeout(this.timer);
    this.timer = null;
    this.current = null;
    this.stage.replaceChildren();
    const following = this.queue.shift();
    if (following) this.display(following);
    else {
      if (this.empty) this.empty.hidden = false;
      this.renderQueue();
    }
  }

  renderQueue() {
    if (!this.queueNote) return;
    const waiting = this.queue.length;
    this.queueNote.hidden = waiting === 0;
    this.queueNote.textContent = waiting ? `還有 ${waiting} 則排隊` : "";
  }

  // 停播、換場或斷線時立即清掉卡片、佇列與計時器。
  clear() {
    this.queue.length = 0;
    globalThis.clearTimeout(this.timer);
    this.timer = null;
    this.current = null;
    this.stage?.replaceChildren();
    if (this.empty) this.empty.hidden = false;
    this.renderQueue();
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
