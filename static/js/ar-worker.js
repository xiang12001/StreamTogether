/**
 * AR 禮物特效的臉部偵測（AR-GIFTS.md，#108）：在 module worker 執行 MediaPipe FaceDetector（blaze_face_short_range）。
 *
 * - 主執行緒（ar-gifts.js 的 FaceDetectionClient）約每 66 ms 傳一張寬 320 的 ImageBitmap（transfer，不複製），
 *   這裡偵測後回傳 0～1 的臉框與 6 個關鍵點，並關閉影格。一次只處理一張，主執行緒不等結果。
 * - 影像只在這個分頁裡：不上傳、不保存，偵測結果也不寫日誌。
 * - 只允許同源請求：MediaPipe 建立任務後會每 60 秒把使用統計送到 odml.pa.googleapis.com，這裡直接拒絕，
 *   MediaPipe 收到失敗後就停止重試。模型與 wasm 都由網站自己的 /static 提供。
 *
 * 在瀏覽器以 new Worker(url, { type: "module" }) 啟動時自動開始；node:test 匯入時不會啟動，可注入假的 MediaPipe。
 */

export const VENDOR_BASE = "./vendor/mediapipe/";
export const MODEL_FILE = "blaze_face_short_range.tflite";
export const MAX_WORKER_FACES = 2;
export const DETECTOR_OPTIONS = Object.freeze({ delegate: "CPU", runningMode: "VIDEO" });

function clamp01(value) {
  return Math.min(1, Math.max(0, value));
}

function round(value) {
  return Math.round(value * 10000) / 10000;
}

/** 只允許和這個工作執行緒同源的 fetch 與 XMLHttpRequest；其他網址直接拒絕。回傳判斷函式（測試用）。 */
export function installSameOriginGuard(scope) {
  const base = scope?.location?.href;
  const origin = scope?.location?.origin;
  const allowed = (input) => {
    try {
      const target = typeof input === "string" ? input : (input?.url ?? String(input));
      return new URL(target, base).origin === origin;
    } catch {
      return false;
    }
  };
  if (typeof scope?.fetch === "function") {
    const nativeFetch = scope.fetch.bind(scope);
    scope.fetch = (input, init) => (allowed(input)
      ? nativeFetch(input, init)
      : Promise.reject(new TypeError("AR 偵測只允許同源請求。")));
  }
  const open = scope?.XMLHttpRequest?.prototype?.open;
  if (typeof open === "function") {
    scope.XMLHttpRequest.prototype.open = function guardedOpen(method, url, ...rest) {
      if (!allowed(url)) throw new TypeError("AR 偵測只允許同源請求。");
      return open.call(this, method, url, ...rest);
    };
  }
  return allowed;
}

/** MediaPipe 的偵測結果（臉框是像素、關鍵點是 0～1）→ 0～1 的臉，面積大的在前，最多 MAX_WORKER_FACES 張。 */
export function normalizeDetections(detections, width, height) {
  if (!Array.isArray(detections) || !(width > 0 && height > 0)) return [];
  const faces = [];
  for (const detection of detections) {
    const box = detection?.boundingBox;
    const keypoints = Array.isArray(detection?.keypoints) ? detection.keypoints : [];
    if (!box || keypoints.length < 6) continue;
    const values = [box.originX, box.originY, box.width, box.height].map(Number);
    if (!values.every(Number.isFinite) || !(values[2] > 0 && values[3] > 0)) continue;
    const points = keypoints.slice(0, 6).map((item) => ({ x: round(clamp01(Number(item?.x))), y: round(clamp01(Number(item?.y))) }));
    if (points.some((item) => !Number.isFinite(item.x) || !Number.isFinite(item.y))) continue;
    const score = Number(detection.categories?.[0]?.score);
    faces.push({
      box: { x: round(values[0] / width), y: round(values[1] / height), w: round(values[2] / width), h: round(values[3] / height) },
      keypoints: points,
      score: Number.isFinite(score) ? round(score) : null,
    });
  }
  return faces.sort((a, b) => b.box.w * b.box.h - a.box.w * a.box.h).slice(0, MAX_WORKER_FACES);
}

/**
 * 訊息處理：init（載入 MediaPipe 與模型）→ ready／error；detect → result（一定回覆，失敗時 faces 為空陣列）；close。
 * loadVision 回傳 MediaPipe 模組（FilesetResolver、FaceDetector）；base 是 vendor 資料夾的網址。
 */
export function createDetectorHost({ scope, loadVision, base, now = () => globalThis.performance?.now?.() ?? Date.now() }) {
  let detector = null;
  let loading = null;
  let lastTimestamp = 0;
  const post = (message) => scope.postMessage(message);

  async function init(message) {
    if (detector) {
      post({ type: "ready" });
      return;
    }
    loading ??= (async () => {
      const vision = await loadVision();
      const fileset = await vision.FilesetResolver.forVisionTasks(new URL("wasm", base).href, true);
      return vision.FaceDetector.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: new URL(MODEL_FILE, base).href, delegate: DETECTOR_OPTIONS.delegate },
        runningMode: DETECTOR_OPTIONS.runningMode,
        minDetectionConfidence: Number.isFinite(message?.minDetectionConfidence) ? message.minDetectionConfidence : 0.5,
      });
    })();
    try {
      detector = await loading;
      post({ type: "ready" });
    } catch {
      loading = null;
      post({ type: "error", code: "LOAD_FAILED" });
    }
  }

  function detect(message) {
    const frame = message?.frame;
    const id = Number.isInteger(message?.id) ? message.id : 0;
    try {
      if (!detector) {
        post({ type: "result", id, faces: [], error: "NOT_READY" });
        return;
      }
      // VIDEO 模式要求時間戳記遞增（毫秒）。
      const timestamp = Math.max(lastTimestamp + 1, Math.round(Number(message.timestamp) || 0));
      lastTimestamp = timestamp;
      const started = now();
      const result = detector.detectForVideo(frame, timestamp);
      const faces = normalizeDetections(result?.detections, Number(message.width), Number(message.height));
      post({ type: "result", id, faces, elapsed: now() - started });
    } catch {
      post({ type: "result", id, faces: [], error: "DETECT_FAILED" });
    } finally {
      frame?.close?.();
    }
  }

  function close() {
    try {
      detector?.close?.();
    } catch {
      // 已經關閉。
    }
    detector = null;
    loading = null;
  }

  const onMessage = (event) => {
    const message = event?.data;
    if (message?.type === "init") void init(message);
    else if (message?.type === "detect") detect(message);
    else if (message?.type === "close") close();
  };
  scope.addEventListener("message", onMessage);
  return { onMessage, close };
}

// 在瀏覽器的工作執行緒裡才啟動：先裝上同源限制，再處理訊息（MediaPipe 在 init 時才 dynamic import）。
if (typeof WorkerGlobalScope !== "undefined" && globalThis instanceof WorkerGlobalScope) {
  installSameOriginGuard(globalThis);
  const base = new URL(VENDOR_BASE, import.meta.url);
  createDetectorHost({ scope: globalThis, base, loadVision: () => import("./vendor/mediapipe/vision_bundle.mjs") });
}
