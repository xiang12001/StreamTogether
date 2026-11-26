/** 低延遲播放（觀看頁）。
 *
 * 預設開啟：影像與聲音不強制對齊（webrtc-common.js 的 withoutAudioSync），畫面不必等聲音，
 * 實測（Chrome 假鏡頭）影像少等 40～60 ms；聲音也不必等畫面。代價是聲音可能比畫面晚一點點（約數十 ms）。
 * 勾選狀態記在這個瀏覽器；直播中切換時按一次「重新連線」，新的連線才會套用（不影響其他觀眾）。
 * watch.js 只經 globalThis.StreamTogetherLowLatency.offer(description) 使用；沒載入時照原本的 offer。
 */
import { withoutAudioSync } from "./webrtc-common.js";

export const LOW_LATENCY_KEY = "streamtogether.lowLatencyPlayback";

export function readPreference(storage) {
  try {
    return storage?.getItem(LOW_LATENCY_KEY) !== "0";
  } catch {
    return true;
  }
}

export function storePreference(storage, enabled) {
  try {
    storage?.setItem(LOW_LATENCY_KEY, enabled ? "1" : "0");
  } catch { /* 無痕或停用儲存時只在這一頁有效 */ }
}

export function noteText(enabled) {
  return enabled
    ? "畫面與聲音各自用最快的速度播放（延遲較低）；聲音可能比畫面晚一點點。"
    : "畫面與聲音對齊後再播放；延遲會多一些。";
}

export class LowLatencyPlayback {
  constructor(elements, { storage = globalThis.localStorage } = {}) {
    this.el = elements;
    this.storage = storage;
    this.enabled = readPreference(storage);
    if (elements.toggle) {
      elements.toggle.checked = this.enabled;
      elements.toggle.addEventListener("change", () => this.change(!!elements.toggle.checked));
    }
    this.render();
  }

  // watch.js 回覆主播的 offer 前呼叫。
  offer(description) {
    return this.enabled ? withoutAudioSync(description) : description;
  }

  change(enabled) {
    if (enabled === this.enabled) return;
    this.enabled = enabled;
    storePreference(this.storage, enabled);
    this.render();
    // 直播中：重新建立連線才會套用（「重新連線」停用代表目前沒有可重連的直播）。
    const retry = this.el.retry;
    if (retry && !retry.disabled) retry.click();
  }

  render() {
    if (this.el.note) this.el.note.textContent = noteText(this.enabled);
  }
}

export function initLowLatency(doc = globalThis.document, options = {}) {
  const toggle = doc?.getElementById?.("low-latency");
  if (!toggle) return null;
  return new LowLatencyPlayback({
    toggle, note: doc.getElementById("low-latency-note"), retry: doc.getElementById("retry-watch"),
  }, options);
}

const pageLowLatency = initLowLatency(globalThis.document);
if (pageLowLatency) globalThis.StreamTogetherLowLatency = pageLowLatency;
