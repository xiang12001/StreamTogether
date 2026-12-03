// 禮物斗內的畫面元件：只顯示伺服器送來的資料；價格與扣點一律由伺服器決定。
// 使用者名稱與禮物文字只透過 textContent 顯示，不交給 HTML parser。

// 與伺服器 database.LEADERBOARD_LIMIT 一致。
export const LEADERBOARD_SIZE = 5;

// 金額一律用新台幣顯示（固定 1 點 = NT$1，只改顯示、不改資料）：整數顯示「NT$1,000」，其他顯示「—」。
// chat.js 是一般 script、不能 import，裡面有一份規則相同的 formatTWD（tests/test_gifts_client.mjs 比對兩者）。
export function formatTWD(value) {
  return Number.isInteger(value) ? `NT$${value.toLocaleString("zh-TW")}` : "—";
}

// 舊名稱：其他分支可能還在 import formatPoints；轉呼叫 formatTWD，新程式請直接用 formatTWD。
export function formatPoints(value) {
  return formatTWD(value);
}

// ===== 禮物特效 =====
// 疊在播放器上方的 DOM 動畫，不畫進送給觀眾的影像（主播端 canvas 只畫鏡頭／螢幕）。
// 一次播一則、其餘排隊；同一人連送同一種禮物併成「×N」。停留時間依價格，
// 後面還有人排隊時一律縮短，避免擋住畫面太久。時間到用計時器移除，減少動態效果時也能清掉。
export const GIFT_ALERT_LEVELS = [
  { minPrice: 500, duration: 4500 },
  { minPrice: 200, duration: 3500 },
  { minPrice: 0, duration: 2500 },
];
export const GIFT_ALERT_RUSH_MS = 1500;
// 佇列滿了丟掉新的（聊天室與排行榜仍有紀錄）；最久約 4.5＋10×1.5 秒就播完。
export const MAX_QUEUED_GIFT_ALERTS = 10;
export const MAX_GIFT_COMBO = 99;
// 名字顏色由伺服器依帳號算出（chat.NAME_COLORS）；格式不符時不套用，改用 CSS 預設色。
const NAME_COLOR_PATTERN = /^#[0-9a-f]{6}$/;

// waiting：這則開始播放時，後面還有幾則在排隊。
export function giftAlertDuration(price, waiting = 0) {
  if (waiting > 0) return GIFT_ALERT_RUSH_MS;
  const level = GIFT_ALERT_LEVELS.find((item) => Number.isInteger(price) && price >= item.minPrice);
  return (level || GIFT_ALERT_LEVELS.at(-1)).duration;
}

// 只接受形狀正確的事件；缺欄位或型別錯誤時不顯示。
function alertEvent(data) {
  const gift = data?.gift;
  if (typeof data?.sender !== "string" || typeof gift?.name !== "string" || typeof gift?.emoji !== "string") return null;
  return {
    sender: data.sender,
    color: typeof data.color === "string" && NAME_COLOR_PATTERN.test(data.color) ? data.color : null,
    // 併成 ×N 的判斷依據；舊格式沒有代號時改用名稱。
    code: typeof gift.code === "string" ? gift.code : gift.name,
    name: gift.name, emoji: gift.emoji,
    price: Number.isInteger(gift.price) && gift.price > 0 ? gift.price : 0,
    count: 1,
  };
}

export class GiftAlerts {
  constructor(container, { enabled = true, queueLimit = MAX_QUEUED_GIFT_ALERTS } = {}) {
    this.container = container;
    this.enabled = enabled;
    this.queueLimit = queueLimit;
    // 正在播放的一則：{ event, element, count, timer }
    this.current = null;
    this.queue = [];
  }

  // 回傳 "shown"、"queued"、"combo"、"dropped" 或 "off"（特效已關閉），方便測試與除錯。
  show(data) {
    const event = alertEvent(data);
    if (!event || !this.container) return "dropped";
    if (!this.enabled) return "off";
    // 和最後一則（還在排隊的，或正在播的）同一人、同一種禮物時只加次數，不多排一則、也不延長時間。
    const last = this.queue.length ? this.queue.at(-1) : this.current?.event;
    if (last && last.sender === event.sender && last.code === event.code && last.count < MAX_GIFT_COMBO) {
      last.count += 1;
      if (last === this.current?.event) this.renderCount(this.current);
      return "combo";
    }
    if (!this.current) {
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
    const duration = giftAlertDuration(event.price, this.queue.length);
    const element = doc.createElement("div");
    // 等級與主播頁斗內大卡片相同：越貴外框越醒目（對應 media.css 的 gift-alert-tier-N）。
    element.className = `gift-alert gift-alert-tier-${superchatTier(event.price)}`;
    // CSS 動畫的長度跟著這則的停留時間（百分比關鍵影格：淡入、停留、淡出）。
    element.style.animationDuration = `${duration}ms`;
    const emoji = doc.createElement("span");
    emoji.className = "gift-alert-emoji";
    emoji.textContent = event.emoji;
    const body = doc.createElement("span");
    body.className = "gift-alert-body";
    const sender = doc.createElement("strong");
    sender.className = "gift-alert-sender";
    sender.textContent = event.sender;
    if (event.color) sender.style.color = event.color;
    const action = doc.createElement("span");
    action.className = "gift-alert-action";
    action.textContent = `送了 ${event.name}`;
    const count = doc.createElement("span");
    count.className = "gift-alert-count";
    // 質感主題（PREMIUM-THEME.md）：金色的「禮物・NT$金額」；放在最後（前三個節點的順序不變），畫面上由 CSS 排到禮物名稱後面。
    const price = doc.createElement("span");
    price.className = "gift-alert-price";
    // 價格不明時 alertEvent 給 0：不顯示金額。
    price.hidden = !(Number.isInteger(event.price) && event.price > 0);
    price.textContent = price.hidden ? "" : `・${formatTWD(event.price)}`;
    body.append(sender, action, count, price);
    element.append(emoji, body);
    this.container.replaceChildren(element);
    this.current = { event, element, count, timer: globalThis.setTimeout(() => this.next(), duration) };
    this.renderCount(this.current);
  }

  renderCount(current) {
    current.count.hidden = current.event.count < 2;
    current.count.textContent = current.event.count < 2 ? "" : `×${current.event.count}`;
  }

  next() {
    if (!this.current) return;
    globalThis.clearTimeout(this.current.timer);
    this.current = null;
    this.container.replaceChildren();
    const following = this.queue.shift();
    if (following) this.display(following);
  }

  // 觀眾或主播按「禮物特效：關」時立即清掉畫面與佇列；之後的禮物只出現在聊天室、排行榜（與主播的大卡片、語音）。
  setEnabled(enabled) {
    this.enabled = enabled === true;
    if (!this.enabled) this.clear();
  }

  // 停播、換場、斷線或關閉特效時立即清掉畫面、佇列與計時器。
  clear() {
    this.queue.length = 0;
    if (this.current) globalThis.clearTimeout(this.current.timer);
    this.current = null;
    this.container?.replaceChildren();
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
    gift.textContent = `送了 ${event.name}・${formatTWD(event.price)}`;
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
      total.textContent = formatTWD(entry.total);
      item.append(name, total);
      return item;
    });
    this.list.replaceChildren(...items);
    this.empty.hidden = items.length > 0;
    this.empty.textContent = this.streamId ? "本場還沒有人送禮，成為第一位吧！" : "開播後顯示本場排行榜。";
  }
}
