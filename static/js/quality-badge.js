/** 觀看頁的畫質徽章（#80）：播放器右上角顯示「解析度 · 幀率 · 畫面延遲 · 聲音延遲 · 延遲模式」。
 *
 * - 沿用 watch.js 每秒讀到的 getStats 報告（streamtogether:playback-stats 事件），不另外讀取。
 * - 延遲是估計值：網路單程（RTT/2）＋接收緩衝＋解碼（影像），不含主播端的擷取與編碼；完整的延遲請用主播的「延遲測試」。
 * - 齒輪選單裡可以關掉；偏好記在這個瀏覽器（localStorage，讀寫失敗時照常顯示）。
 * - 延遲模式來自 latency-mode.js（主播選的模式，經 stream:state 轉來）。不 import 其他檔案以外的模組。
 */
import { LATENCY_MODES } from "./latency-mode.js";

export const STATS_EVENT = "streamtogether:playback-stats";
export const BADGE_PREFERENCE_KEY = "streamtogether.qualityBadge";

export function loadBadgeEnabled(storage = globalThis.localStorage, key = BADGE_PREFERENCE_KEY) {
  try {
    return storage?.getItem(key) !== "off";
  } catch {
    return true;
  }
}

export function storeBadgeEnabled(enabled, storage = globalThis.localStorage, key = BADGE_PREFERENCE_KEY) {
  try {
    storage?.setItem(key, enabled ? "on" : "off");
  } catch {
    // 只影響下次載入。
  }
}

function snapshot(stat) {
  if (!stat) return null;
  const pick = (name) => (Number.isFinite(stat[name]) ? stat[name] : null);
  return {
    jitterBufferDelay: pick("jitterBufferDelay"), jitterBufferEmittedCount: pick("jitterBufferEmittedCount"),
    totalDecodeTime: pick("totalDecodeTime"), framesDecoded: pick("framesDecoded"),
  };
}

// 兩次讀數之間平均每格（每個樣本）的毫秒數；計數器沒前進時用累計平均。
function perItem(current, previous, sumField, countField) {
  if (!current || current[sumField] === null || current[countField] === null) return null;
  const usable = previous && previous[sumField] !== null && previous[countField] !== null;
  const count = usable ? current[countField] - previous[countField] : 0;
  const sum = usable ? current[sumField] - previous[sumField] : 0;
  if (count > 0 && sum >= 0) return (sum / count) * 1000;
  return current[countField] > 0 ? (current[sumField] / current[countField]) * 1000 : null;
}

/** 從 getStats 報告算出徽章需要的數字；previous 是上一次的 sample。 */
export function readBadge(report, previous = null) {
  let video = null;
  let audio = null;
  let pair = null;
  let transport = null;
  const pairs = [];
  for (const stat of report?.values?.() || []) {
    const kind = stat.kind || stat.mediaType;
    if (stat.type === "inbound-rtp" && kind === "video") video ||= stat;
    else if (stat.type === "inbound-rtp" && kind === "audio") audio ||= stat;
    else if (stat.type === "transport") transport ||= stat;
    else if (stat.type === "candidate-pair") pairs.push(stat);
  }
  pair = (transport?.selectedCandidatePairId && report.get(transport.selectedCandidatePairId))
    || pairs.find((item) => item.selected) || pairs.find((item) => item.nominated && item.state === "succeeded") || null;
  const sample = { video: snapshot(video), audio: snapshot(audio) };
  const oneWay = Number.isFinite(pair?.currentRoundTripTime) ? (pair.currentRoundTripTime * 1000) / 2 : null;
  const videoBuffer = perItem(sample.video, previous?.video, "jitterBufferDelay", "jitterBufferEmittedCount");
  const decode = perItem(sample.video, previous?.video, "totalDecodeTime", "framesDecoded");
  const audioBuffer = perItem(sample.audio, previous?.audio, "jitterBufferDelay", "jitterBufferEmittedCount");
  return {
    sample,
    view: {
      height: Number.isFinite(video?.frameHeight) ? video.frameHeight : null,
      fps: Number.isFinite(video?.framesPerSecond) ? video.framesPerSecond : null,
      videoMs: oneWay !== null && videoBuffer !== null ? oneWay + videoBuffer + (decode ?? 0) : null,
      audioMs: oneWay !== null && audioBuffer !== null ? oneWay + audioBuffer : null,
    },
  };
}

export function formatBadge(view, mode = null) {
  if (!view?.height) return "";
  const parts = [`${view.height}p`];
  if (view.fps !== null) parts.push(`${Math.round(view.fps)}fps`);
  if (view.videoMs !== null) parts.push(`畫面 ${Math.round(view.videoMs)} ms`);
  if (view.audioMs !== null) parts.push(`聲音 ${Math.round(view.audioMs)} ms`);
  const label = mode && LATENCY_MODES[mode]?.label;
  if (label) parts.push(label);
  return parts.join(" · ");
}

export class QualityBadge {
  constructor({ badge, toggle = null }, { storage = globalThis.localStorage, mode = () => globalThis.StreamTogetherLatencyMode?.current ?? null } = {}) {
    this.badge = badge;
    this.toggle = toggle;
    this.storage = storage;
    this.mode = mode;
    this.previous = null;
    this.text = "";
    this.enabled = loadBadgeEnabled(storage);
    if (toggle) {
      toggle.checked = this.enabled;
      toggle.addEventListener("change", () => {
        this.enabled = !!toggle.checked;
        storeBadgeEnabled(this.enabled, this.storage);
        this.render();
      });
    }
    this.render();
  }

  update(report) {
    if (!report) {
      this.previous = null;
      this.text = "";
      this.render();
      return;
    }
    const { sample, view } = readBadge(report, this.previous);
    this.previous = sample;
    this.text = formatBadge(view, this.mode());
    this.render();
  }

  render() {
    if (this.badge.textContent !== this.text) this.badge.textContent = this.text;
    this.badge.hidden = !this.enabled || !this.text;
  }
}

export function initQualityBadge(doc = globalThis.document, target = globalThis.window) {
  const badge = doc?.getElementById?.("quality-badge");
  if (!badge || typeof target?.addEventListener !== "function") return null;
  const view = new QualityBadge({ badge, toggle: doc.getElementById("quality-badge-toggle") });
  target.addEventListener(STATS_EVENT, (event) => view.update(event.detail));
  return view;
}

initQualityBadge();
