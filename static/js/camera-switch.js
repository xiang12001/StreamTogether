/** 前後鏡頭切換（#65），主播後台。
 *
 * - 直播中、而且這台裝置有兩個以上的鏡頭時才顯示「切換鏡頭」按鈕；只有一個鏡頭時不顯示。
 *   鏡頭數量要等開播（取得權限）後才讀得到，所以開播前一律不顯示。
 * - 先用前後鏡頭（facingMode）切換；瀏覽器沒有回報前後（例如電腦的外接鏡頭）或不支援時，改用下一個鏡頭。
 * - 先開新的鏡頭再關舊的；手機不允許同時開兩個鏡頭時，才先關掉舊的再開（畫面會停一下）。
 *   新的鏡頭開不了時換回原本的鏡頭；連原本的也開不了時停止直播（與鏡頭中斷時相同）。
 * - 換軌由 broadcast.js 的 replaceCamera() 完成：直接送鏡頭時以 replaceTrack 換給所有觀眾，
 *   經 canvas（濾鏡、鏡頭小視窗、連麥、頻譜）時只換畫面來源；都不重新協商，觀眾不斷線。
 * - broadcast.js 只經 globalThis.StreamTogetherCameraSwitch 使用：attach() 與 sync()；沒載入時行為與原本相同。
 */
import { PREFERRED_MEDIA_CONSTRAINTS } from "./webrtc-common.js";

// 換鏡頭時沿用直播延遲模式（latency-mode.js，#80）的解析度與幀率；沒載入時與開播的預設相同。
const baseVideo = () => globalThis.StreamTogetherLatencyMode?.captureVideo?.() ?? PREFERRED_MEDIA_CONSTRAINTS.video;
// 鏡頭被占用（多半是手機不能同時開兩個鏡頭）的錯誤：先關掉目前的鏡頭再試。
const BUSY_ERRORS = new Set(["NotReadableError", "AbortError", "TrackStartError"]);
const PERMISSION_ERRORS = new Set(["NotAllowedError", "SecurityError", "PermissionDeniedError"]);
const FACING_LABELS = { user: "前鏡頭", environment: "後鏡頭" };

export function cameraDevices(devices) {
  return (devices || []).filter((device) => device?.kind === "videoinput");
}

export function oppositeFacing(facing) {
  if (facing === "user") return "environment";
  if (facing === "environment") return "user";
  return null;
}

/** 目前鏡頭之後的下一個鏡頭（循環）；沒有其他鏡頭或讀不到 deviceId 時回傳 null。 */
export function nextCameraId(devices, currentId) {
  const ids = cameraDevices(devices).map((device) => device.deviceId).filter(Boolean);
  if (ids.length < 2) return null;
  const index = ids.indexOf(currentId);
  if (index === -1) return ids.find((id) => id !== currentId) ?? null;
  return ids[(index + 1) % ids.length];
}

/** 依序嘗試的影像設定：先換前後，再換下一個鏡頭。畫質要求與開播時相同。 */
export function switchPlans(track, devices) {
  const settings = track?.getSettings?.() || {};
  const plans = [];
  const facing = oppositeFacing(settings.facingMode);
  if (facing) plans.push({ ...baseVideo(), facingMode: { exact: facing } });
  const next = nextCameraId(devices, settings.deviceId);
  if (next) plans.push({ ...baseVideo(), deviceId: { exact: next } });
  return plans;
}

function stopStream(stream) {
  for (const track of stream?.getTracks?.() || []) track.stop();
}

function videoTrack(stream) {
  return stream?.getVideoTracks?.()[0] || null;
}

export class CameraSwitch {
  constructor(elements, {
    mediaDevices = () => globalThis.navigator?.mediaDevices,
  } = {}) {
    this.el = elements;
    this.mediaDevices = mediaDevices;
    this.host = null;
    this.count = 0;
    this.pending = false;
    this.message = "";
    this.wasLive = null;
    this.counting = null;
    elements.button?.addEventListener("click", () => { void this.switchCamera(); });
    const devices = mediaDevices();
    devices?.addEventListener?.("devicechange", () => { void this.refresh(); });
    this.render();
  }

  // broadcast.js 提供：live()（自己正在直播的 stream_id 或 null）、token()、camera()（目前的鏡頭軌）、
  // replaceCamera(stream)（換上新的鏡頭，回傳是否換上）、lost(message)（停止直播）。
  attach(host) {
    this.host = host;
    this.sync();
  }

  get live() {
    return !!this.host?.live();
  }

  // 每次 broadcast.js 更新按鈕時呼叫；開播後（已取得權限）重新數一次鏡頭。
  sync() {
    const live = this.live;
    if (live !== this.wasLive) {
      this.wasLive = live;
      if (live) void this.refresh();
      else this.message = "";
    }
    this.render();
  }

  async refresh() {
    const devices = this.mediaDevices();
    if (!devices?.enumerateDevices) {
      this.count = 0;
      this.render();
      return this.count;
    }
    const counting = (async () => {
      try {
        return cameraDevices(await devices.enumerateDevices()).length;
      } catch {
        return 0;
      }
    })();
    this.counting = counting;
    const count = await counting;
    if (this.counting === counting) {
      this.count = count;
      this.counting = null;
      this.render();
    }
    return count;
  }

  render() {
    const { button, note } = this.el;
    if (button) {
      button.hidden = !(this.live && this.count >= 2);
      button.disabled = this.pending;
      button.textContent = this.pending ? "切換中…" : "切換鏡頭";
      button.setAttribute?.("aria-label", this.pending ? "正在切換鏡頭" : "切換前後鏡頭");
    }
    if (note) {
      const text = this.live ? this.message : "";
      if (note.textContent !== text) note.textContent = text;
      note.hidden = !text;
    }
  }

  async switchCamera() {
    if (this.pending || !this.live) return;
    const track = this.host.camera();
    const devices = this.mediaDevices();
    if (!track || track.readyState === "ended" || !devices?.getUserMedia) return;
    const token = this.host.token();
    const cancelled = () => this.host.token() !== token || !this.live;
    const previousId = track.getSettings?.().deviceId;
    // 切換期間舊的鏡頭可能被瀏覽器關掉（iOS 一次只能開一個鏡頭）：先拿掉 onended，避免直接停播。
    const onended = track.onended;
    track.onended = null;
    this.pending = true;
    this.message = "";
    this.render();
    let stream = null;
    try {
      let list = [];
      try {
        list = await devices.enumerateDevices?.() ?? [];
      } catch { /* 讀不到清單時只能換前後 */ }
      this.count = cameraDevices(list).length || this.count;
      const plans = switchPlans(track, list);
      if (!plans.length) {
        this.message = "找不到其他鏡頭，維持原本的鏡頭。";
        return;
      }
      let failure = null;
      ({ stream, failure } = await this.open(plans, previousId, cancelled));
      if (!stream && !cancelled() && !PERMISSION_ERRORS.has(failure?.name)
        && (BUSY_ERRORS.has(failure?.name) || track.readyState === "ended")) {
        // 手機不能同時開兩個鏡頭：先關掉目前的鏡頭再開（畫面會停一下）。
        track.stop();
        ({ stream, failure } = await this.open(plans, previousId, cancelled));
      }
      if (cancelled()) {
        stopStream(stream);
        stream = null;
        return;
      }
      if (stream) {
        const next = videoTrack(stream);
        if (!await this.host.replaceCamera(stream)) {
          stopStream(stream);
          stream = null;
          if (!cancelled()) this.message = "鏡頭切換失敗，維持原本的鏡頭。";
          return;
        }
        stream = null;
        const label = FACING_LABELS[next.getSettings?.().facingMode];
        this.message = label ? `已切換到${label}。` : "已切換鏡頭。";
        return;
      }
      if (track.readyState !== "ended") {
        this.message = PERMISSION_ERRORS.has(failure?.name)
          ? "沒有鏡頭權限，維持原本的鏡頭。" : "這個鏡頭無法使用，維持原本的鏡頭。";
        return;
      }
      // 舊的鏡頭已經關掉、新的又開不了：換回原本的鏡頭。
      const restored = await this.reopen(previousId);
      if (cancelled()) {
        stopStream(restored);
        return;
      }
      if (restored && await this.host.replaceCamera(restored)) {
        this.message = "無法切換到另一個鏡頭，已換回原本的鏡頭。";
        return;
      }
      stopStream(restored);
      this.message = "";
      this.host.lost("鏡頭切換失敗，也無法重新開啟原本的鏡頭，直播已停止。請確認裝置後重新開播。");
    } finally {
      stopStream(stream);
      if (track.readyState !== "ended" && this.host.camera() === track) track.onended = onended;
      this.pending = false;
      this.render();
    }
  }

  // 依序嘗試每個設定；拿到的鏡頭和原本的是同一個時不算（例如瀏覽器不理會 facingMode）。
  async open(plans, previousId, cancelled) {
    const devices = this.mediaDevices();
    let failure = null;
    for (const video of plans) {
      if (cancelled()) break;
      try {
        const stream = await devices.getUserMedia({ video, audio: false });
        const settings = videoTrack(stream)?.getSettings?.() || {};
        if (!videoTrack(stream) || (previousId && settings.deviceId === previousId)) {
          stopStream(stream);
          failure = Object.assign(new Error("same camera"), { name: "SameCameraError" });
          continue;
        }
        return { stream, failure: null };
      } catch (error) {
        failure = error;
        if (PERMISSION_ERRORS.has(error?.name)) break;
      }
    }
    return { stream: null, failure };
  }

  async reopen(previousId) {
    const devices = this.mediaDevices();
    const device = previousId ? { deviceId: { exact: previousId } } : {};
    for (const video of [{ ...baseVideo(), ...device }, previousId ? device : true]) {
      try {
        return await devices.getUserMedia({ video, audio: false });
      } catch { /* 再試較寬鬆的要求 */ }
    }
    return null;
  }
}

export function initCameraSwitch(doc = globalThis.document, options = {}) {
  const button = doc?.getElementById?.("switch-camera");
  if (!button) return null;
  return new CameraSwitch({ button, note: doc.getElementById("switch-camera-note") }, options);
}

const pageSwitch = initCameraSwitch(globalThis.document);
if (pageSwitch) globalThis.StreamTogetherCameraSwitch = pageSwitch;
