// 觀眾自選畫質：觀眾頁只送代號（經伺服器轉給主播），主播端為「那一位觀眾」的影像 sender
// 降低解析度（scaleResolutionDownBy）與位元率上限（maxBitrate）。網狀架構下每位觀眾本來就各有一個
// sender，所以只影響選擇的那位觀眾，其他觀眾不變。不 import 其他檔案。
//
// 只能往下調：每一級的位元率都取「自動」與該級上限的較小值、縮小倍率永遠 ≥ 1（不放大），
// 因此主播的上傳頻寬與編碼負擔不會比全部觀眾都選「自動」時更重。

// 代號與伺服器 quality.py 的 QUALITY_CODES 一致。
export const AUTO_QUALITY = "auto";

// 「自動」就是原本的行為：原解析度、位元率依觀眾數平分（webrtc-common.js 的 videoBitrateForViewers，
// 500 kbps～2.5 Mbps）。其餘三級以目前 720p／30fps 的輸出為基準：
//   高：解析度不變，位元率最高 1.5 Mbps（只省流量）。
//   中：短邊最多 480（720p → 約 854×480），最高 800 kbps。
//   低：短邊最多 360（720p → 640×360），最高 400 kbps。
// 以「短邊」計算，手機直拍（720×1280）與螢幕分享（1080p 以上）也縮到同樣的高度；來源本來就比較小時不再縮。
export const QUALITY_LEVELS = Object.freeze({
  auto: Object.freeze({ code: "auto", label: "自動（預設）", short: "自動", maxShortEdge: null, maxBitrate: null }),
  high: Object.freeze({ code: "high", label: "高：原解析度，最高 1.5 Mbps", short: "高", maxShortEdge: null, maxBitrate: 1_500_000 }),
  medium: Object.freeze({ code: "medium", label: "中：約 480p，最高 800 kbps", short: "中", maxShortEdge: 480, maxBitrate: 800_000 }),
  low: Object.freeze({ code: "low", label: "低：約 360p，最高 400 kbps", short: "低", maxShortEdge: 360, maxBitrate: 400_000 }),
});
export const QUALITY_CODES = Object.freeze(Object.keys(QUALITY_LEVELS));

// 開播時要求 720p（webrtc-common.js 的 PREFERRED_MEDIA_CONSTRAINTS）；讀不到實際尺寸時以此估算縮放倍率。
export const REFERENCE_SHORT_EDGE = 720;

// 偏好只存在這個瀏覽器（與彈幕、語音開關相同）；localStorage 被封鎖時一律當作「自動」。
export const QUALITY_PREFERENCE_KEY = "streamtogether.quality";

export function isQuality(value) {
  return typeof value === "string" && Object.hasOwn(QUALITY_LEVELS, value);
}

// 未知代號（含 __proto__ 等原型鍵）一律視為「自動」。
export function normalizeQuality(value) {
  return isQuality(value) ? value : AUTO_QUALITY;
}

function shortEdge(size) {
  const width = Number(size?.width);
  const height = Number(size?.height);
  if (!(width > 0) || !(height > 0)) return null;
  return Math.min(width, height);
}

// 縮小倍率：短邊超過該級上限才縮，永遠 ≥ 1；「自動」與「高」不縮。
export function resolutionScale(quality, size) {
  const level = QUALITY_LEVELS[normalizeQuality(quality)];
  if (!level.maxShortEdge) return 1;
  const edge = shortEdge(size) ?? REFERENCE_SHORT_EDGE;
  return Math.max(1, Math.round((edge / level.maxShortEdge) * 1000) / 1000);
}

// 主播端：某位觀眾的影像 sender 參數。autoBitrate 是這位觀眾選「自動」時的上限。
// 不需要縮小時不帶 scaleResolutionDownBy，limitSenders 會把先前縮小過的 sender 還原成 1。
export function qualityLimits(quality, { autoBitrate, size } = {}) {
  const code = normalizeQuality(quality);
  if (code === AUTO_QUALITY) return { maxBitrate: autoBitrate };
  const level = QUALITY_LEVELS[code];
  const limits = { maxBitrate: Math.min(autoBitrate, level.maxBitrate) };
  const scale = resolutionScale(code, size);
  if (scale > 1) limits.scaleResolutionDownBy = scale;
  return limits;
}

export function qualityLabel(quality) {
  return QUALITY_LEVELS[normalizeQuality(quality)].short;
}

export function loadQualityPreference(key = QUALITY_PREFERENCE_KEY) {
  try {
    return normalizeQuality(globalThis.localStorage?.getItem(key));
  } catch {
    return AUTO_QUALITY;
  }
}

export function storeQualityPreference(quality, key = QUALITY_PREFERENCE_KEY) {
  try {
    globalThis.localStorage?.setItem(key, normalizeQuality(quality));
  } catch {
    // 封鎖網站資料時只在這次瀏覽有效。
  }
}

// ===== 觀眾頁的說明文字 =====
// state：{ desired, accepted, sending, connected, live, paired, applied, notice }
//   desired：選單上的選擇；accepted：伺服器已為這條連線記住的值；applied：主播回報已套用的值。
export const QUALITY_UNSUPPORTED_MESSAGE = "主播端的瀏覽器不支援調整畫質，已改回「自動」。";
export const QUALITY_RATE_LIMITED_MESSAGE = "畫質切換太頻繁，請稍候再試。";

export function qualityNoteText(state) {
  const desired = normalizeQuality(state?.desired);
  const name = `「${qualityLabel(desired)}」`;
  let text;
  if (!state?.connected) {
    text = desired === AUTO_QUALITY ? "自動：與其他觀眾相同，由主播端依觀眾人數分配畫質。" : `連線後套用${name}。`;
  } else if (state.sending || desired !== normalizeQuality(state.accepted)) {
    text = `正在送出${name}…`;
  } else if (desired === AUTO_QUALITY) {
    text = "自動：與其他觀眾相同，由主播端依觀眾人數分配畫質（預設）。";
  } else if (!state.live) {
    text = `已記住${name}，開播後由主播端套用。`;
  } else if (!state.paired || normalizeQuality(state.applied) !== desired) {
    // 直播中但影音連線還在建立，或主播尚未回報：主播建立連線時會依伺服器記住的值套用。
    text = `等待主播端套用${name}…`;
  } else {
    text = `已套用${name}：主播只為你降低畫質，其他觀眾不受影響；實際解析度見下方「連線數據」。`;
  }
  return state?.notice ? `${state.notice}${text}` : text;
}
