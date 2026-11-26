/** 直播資訊列（觀眾頁）與首頁直播卡片共用：已直播時間、觀看人數與主播名稱的顯示規則。
 *
 * 所有文字都由呼叫端以 textContent 寫入，這裡只產生字串，不碰 HTML。
 */

const pad = (value) => String(value).padStart(2, "0");

// 已直播時間：未滿 1 小時為「分:秒」（例如 5:07），之後為「時:分:秒」（例如 1:05:07）。
// 與伺服器 live_info.format_elapsed 相同；不是有限數字時顯示「—」。
export function formatElapsed(milliseconds) {
  if (typeof milliseconds !== "number" || !Number.isFinite(milliseconds)) return "—";
  const total = Math.max(0, Math.floor(milliseconds / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`;
}

export function formatViewers(count) {
  return Number.isInteger(count) && count >= 0 ? count.toLocaleString("zh-TW") : "—";
}

// 主播名稱是伺服器的帳號名稱（1～30 字）；格式不符時當作沒有，畫面顯示「—」。
export function hostNameOf(value) {
  if (typeof value !== "string") return "";
  const name = value.trim();
  return name && Array.from(name).length <= 30 ? name : "";
}

// 沒有標題時的預設名稱（#78）：首頁、觀看頁、左側欄統一成「{主播名稱} 的直播」；不知道主播名稱時用各頁原本的預設。
export function streamTitleOf(title, hostName, fallback) {
  const text = typeof title === "string" ? title.trim() : "";
  if (text) return text;
  // 多房間傳入的是頻道名稱（可能超過帳號名稱的 30 字），所以只去掉頭尾空白。
  const name = typeof hostName === "string" ? hostName.trim() : "";
  return name ? `${name} 的直播` : fallback;
}

// 頭像顯示主播名稱的第一個字（英文轉大寫）；沒有主播時顯示站名縮寫。
export function hostInitial(name) {
  const first = Array.from(hostNameOf(name))[0];
  return first ? first.toLocaleUpperCase("zh-TW") : "ST";
}

// 觀眾頁：stream:state 的開播時間（伺服器 Unix 毫秒）換算成已直播毫秒；offset 是「伺服器時間 − 這台裝置時間」。
export function elapsedSince(startedAt, { now = Date.now(), offset = 0 } = {}) {
  if (!Number.isFinite(startedAt) || !Number.isFinite(now) || !Number.isFinite(offset)) return null;
  return Math.max(0, now + offset - startedAt);
}

/**
 * 每秒更新「已直播時間」：start(elapsedMs) 以當下的單調時鐘（performance.now）為基準往上加，
 * 之後不受裝置時鐘調整影響。計時器對齊到下一個整秒（多等 20 ms 避開邊界），避免跳秒。
 * stop() 清除計時器並顯示「—」。顯示內容沒變時不重寫，計時器只有一個。
 */
export class UptimeClock {
  constructor(element, { now = () => performance.now() } = {}) {
    this.element = element;
    this.now = now;
    this.base = null;
    this.timer = undefined;
  }

  get running() {
    return this.base !== null;
  }

  start(elapsedMs) {
    if (typeof elapsedMs !== "number" || !Number.isFinite(elapsedMs)) {
      this.stop();
      return;
    }
    this.base = this.now() - Math.max(0, elapsedMs);
    this.render();
  }

  stop() {
    this.base = null;
    this.render();
  }

  elapsed() {
    return this.base === null ? null : Math.max(0, this.now() - this.base);
  }

  render() {
    clearTimeout(this.timer);
    this.timer = undefined;
    const elapsed = this.elapsed();
    const text = elapsed === null ? "—" : formatElapsed(elapsed);
    if (this.element && this.element.textContent !== text) this.element.textContent = text;
    if (elapsed === null) return;
    this.timer = setTimeout(() => this.render(), 1000 - (elapsed % 1000) + 20);
  }
}
