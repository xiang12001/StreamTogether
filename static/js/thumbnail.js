/** 首頁直播縮圖（主播後台）：自動、固定畫面、上傳圖片三種模式，以及縮小與重新壓縮的工具。
 *
 * - 自動（預設）：開播後約 1.5 秒抓第一張，之後每 30 秒抓一次「送給觀眾的畫面」：開濾鏡或鏡頭小視窗時是 canvas，
 *   分享螢幕時是螢幕畫面，其餘是鏡頭；所以濾鏡與螢幕分享都會出現在縮圖上，和觀眾看到的一樣。
 * - 固定畫面：按一下就把當下的直播畫面固定成縮圖，自動更新停止；再按一次換成新的畫面。
 * - 上傳圖片：主播選一張圖，在瀏覽器縮小後重新壓成 JPEG。canvas 只輸出像素，照片的 EXIF（含 GPS 位置）、
 *   拍攝裝置等中繼資料不會帶過去；伺服器（thumbnail.py）也會檢查格式並再移除一次。
 *
 * 三種都縮成最多 640×360（保持比例、不放大），壓成 JPEG 後以 broadcast:thumbnail 上傳。
 * 縮圖只存在伺服器記憶體、只屬於這一場：停播後伺服器清除，這裡也回到「自動」。
 */

export const AUTO_MODE = "auto";
export const FIXED_MODE = "fixed";
export const UPLOAD_MODE = "upload";
export const AUTO_INTERVAL_MS = 30000;
// 開播後的第一張，以及「這次沒有畫面」（尚未就緒、延遲測試的標記還在畫面上）時的重試間隔。
export const RETRY_DELAY_MS = 1500;
export const MAX_WIDTH = 640;
export const MAX_HEIGHT = 360;
// 與伺服器 thumbnail.MAX_THUMBNAIL_BYTES 相同；先用較高品質，太大才逐步降低。
export const MAX_THUMBNAIL_BYTES = 256 * 1024;
export const JPEG_QUALITIES = Object.freeze([0.82, 0.7, 0.55, 0.4]);
// 上傳圖片：解碼前先擋掉過大的檔案，避免手機記憶體不足。
export const MAX_UPLOAD_FILE_BYTES = 20 * 1024 * 1024;

export const MODE_NOTES = Object.freeze({
  [AUTO_MODE]: "自動：每 30 秒抓一次送給觀眾的畫面（含濾鏡與螢幕分享）當作首頁縮圖。",
  [FIXED_MODE]: "固定畫面：首頁停在按下當時的直播畫面；再按一次「固定目前畫面」可以換一張。",
  [UPLOAD_MODE]: "上傳圖片：首頁顯示你選的圖片；已在瀏覽器縮小並重新壓縮，不含照片的位置等資訊。",
});
export const IDLE_NOTE = "開播後可設定首頁直播卡片的縮圖；縮圖只在這一場有效，停播後清除。";

function failure(message, code) {
  return Object.assign(new Error(message), { code });
}

/** 保持比例縮到 maxWidth × maxHeight 以內，不放大；尺寸不是正數時回傳 null。 */
export function fitWithin(width, height, maxWidth = MAX_WIDTH, maxHeight = MAX_HEIGHT) {
  if (!(Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0)) return null;
  const scale = Math.min(1, maxWidth / width, maxHeight / height);
  return {
    width: Math.max(1, Math.min(maxWidth, Math.round(width * scale))),
    height: Math.max(1, Math.min(maxHeight, Math.round(height * scale))),
  };
}

/** video 用 videoWidth／videoHeight（還沒有畫面時是 0），img 用 naturalWidth，canvas 與 ImageBitmap 用 width。 */
export function sourceSize(source) {
  const width = source?.videoWidth ?? source?.naturalWidth ?? source?.width;
  const height = source?.videoHeight ?? source?.naturalHeight ?? source?.height;
  return { width: Number(width) || 0, height: Number(height) || 0 };
}

function toBlob(canvas, quality) {
  return new Promise((resolve) => {
    try {
      canvas.toBlob(resolve, "image/jpeg", quality);
    } catch {
      // 例如 canvas 被跨來源內容污染；當作瀏覽器無法輸出。
      resolve(null);
    }
  });
}

/** 來源像素的 { x, y, width, height } 夾在 width × height 之內；沒有給或夾完沒有面積時回傳 null（用整張）。 */
export function clampRegion(region, width, height) {
  if (!region) return null;
  const x = Math.max(0, Math.min(width, Number(region.x) || 0));
  const y = Math.max(0, Math.min(height, Number(region.y) || 0));
  const regionWidth = Math.min(width - x, Number(region.width) || 0);
  const regionHeight = Math.min(height - y, Number(region.height) || 0);
  return regionWidth > 0 && regionHeight > 0 ? { x, y, width: regionWidth, height: regionHeight } : null;
}

/**
 * 把來源縮小畫進新的 canvas，再壓成 JPEG：回傳 { bytes: ArrayBuffer, width, height, size }。
 * 來源還沒有畫面（尺寸為 0）時回傳 null；瀏覽器不能輸出 JPEG、或最低品質仍超過上限時丟出錯誤（帶 code）。
 * region：只取來源的一塊（來源像素），例如連麥並排時只取中間的兩格，縮圖就是兩格並排的寬圖、不含上下的底色。
 */
export async function encodeThumbnail(source, {
  createCanvas, qualities = JPEG_QUALITIES, maxBytes = MAX_THUMBNAIL_BYTES, region = null,
} = {}) {
  const { width, height } = sourceSize(source);
  const area = clampRegion(region, width, height);
  const size = area ? fitWithin(area.width, area.height) : fitWithin(width, height);
  if (!size) return null;
  const canvas = createCanvas?.();
  const context = canvas?.getContext?.("2d");
  if (!context || typeof canvas.toBlob !== "function") {
    throw failure("這個瀏覽器無法製作縮圖（不支援 canvas 輸出 JPEG）。", "UNSUPPORTED");
  }
  canvas.width = size.width;
  canvas.height = size.height;
  // JPEG 沒有透明度：先鋪黑底（與播放器底色相同），透明的 PNG 不會變成雜色。
  context.fillStyle = "#000000";
  context.fillRect(0, 0, size.width, size.height);
  if (area) context.drawImage(source, area.x, area.y, area.width, area.height, 0, 0, size.width, size.height);
  else context.drawImage(source, 0, 0, size.width, size.height);
  for (const quality of qualities) {
    const blob = await toBlob(canvas, quality);
    // 不支援 JPEG 的瀏覽器會改輸出 PNG；伺服器只收 JPEG，直接說明原因。
    if (!blob || (blob.type && blob.type !== "image/jpeg")) {
      throw failure("這個瀏覽器無法製作縮圖（不支援 canvas 輸出 JPEG）。", "UNSUPPORTED");
    }
    if (blob.size <= maxBytes) {
      return { bytes: await blob.arrayBuffer(), width: size.width, height: size.height, size: blob.size };
    }
  }
  throw failure(`縮圖壓縮後仍超過 ${Math.round(maxBytes / 1024)} KB，請換一張圖。`, "TOO_LARGE");
}

/**
 * 解碼主播選的圖片檔：回傳 { source, close }，用完呼叫 close 釋放記憶體。
 * 優先用 createImageBitmap（依照片的方向資訊轉正）；不支援或失敗時改用 <img>。檔案只在本機讀取。
 */
export async function decodeImageFile(file, {
  createBitmap = globalThis.createImageBitmap,
  createImage = () => new Image(),
  urls = globalThis.URL,
} = {}) {
  if (!file || typeof file.type !== "string" || !file.type.startsWith("image/")) {
    throw failure("請選擇圖片檔（例如 JPEG、PNG、WebP）。", "NOT_IMAGE");
  }
  if (!(file.size > 0)) throw failure("圖片檔是空的，請換一張圖。", "NOT_IMAGE");
  if (file.size > MAX_UPLOAD_FILE_BYTES) {
    throw failure(`圖片檔最多 ${MAX_UPLOAD_FILE_BYTES / 1024 / 1024} MB，請換一張較小的圖。`, "FILE_TOO_LARGE");
  }
  if (typeof createBitmap === "function") {
    try {
      const bitmap = await createBitmap(file, { imageOrientation: "from-image" });
      return { source: bitmap, close: () => bitmap.close?.() };
    } catch {
      // 改用 <img> 再試一次（例如舊版 Safari）。
    }
  }
  const url = urls.createObjectURL(file);
  const image = createImage();
  try {
    image.src = url;
    await image.decode();
  } catch {
    urls.revokeObjectURL(url);
    throw failure("無法讀取這張圖片，請換一個 JPEG、PNG 或 WebP 檔。", "DECODE_FAILED");
  }
  return { source: image, close: () => urls.revokeObjectURL(url) };
}

/** 解碼、縮小並重新壓成 JPEG；不論成功與否都會釋放解碼後的圖片。 */
export async function encodeImageFile(file, { createCanvas, ...options } = {}) {
  const decoded = await decodeImageFile(file, options);
  try {
    const result = await encodeThumbnail(decoded.source, { createCanvas });
    if (!result) throw failure("無法讀取這張圖片，請換一個 JPEG、PNG 或 WebP 檔。", "DECODE_FAILED");
    return result;
  } finally {
    decoded.close();
  }
}

/**
 * 模式與上傳順序：
 * - capture()：抓目前的直播畫面並壓成 JPEG；null 代表這次沒有畫面（稍後重試）。
 * - upload(image)：送出 broadcast:thumbnail，呼叫當下就送出；失敗時 reject（帶伺服器的 code）。
 * 每次切換模式、按「固定目前畫面」、選了新圖片或停播都會換一個 token：較舊的操作在送出前發現 token 已換，
 * 就直接丟棄，不會蓋掉較新的縮圖。自動模式同一時間只有一個計時器。
 */
export class ThumbnailController {
  constructor({
    capture, upload, onChange = () => {},
    setTimer = (callback, delay) => setTimeout(callback, delay),
    clearTimer = (timer) => clearTimeout(timer),
  }) {
    this.capture = capture;
    this.upload = upload;
    this.onChange = onChange;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.active = false;
    this.mode = AUTO_MODE;
    this.token = 0;
    this.timer = null;
    this.busy = false;
    // 正在縮小、壓縮主播選的圖片；期間「上傳圖片」停用，避免同時處理兩張。
    this.preparing = false;
    // 最近一次伺服器接受的縮圖 { bytes, width, height, size }；主播後台以它顯示預覽。
    this.current = null;
    this.message = "";
  }

  get note() {
    return this.active ? MODE_NOTES[this.mode] : IDLE_NOTE;
  }

  /** 開播成功後呼叫：回到自動模式，約 1.5 秒後抓第一張。 */
  start() {
    this.reset();
    this.active = true;
    this.schedule(RETRY_DELAY_MS);
    this.onChange();
  }

  /** 停播、斷線或離開頁面：取消計時器與進行中的操作，回到自動模式並清掉預覽。 */
  stop() {
    this.reset();
    this.onChange();
  }

  reset() {
    this.cancelTimer();
    this.token += 1;
    this.active = false;
    this.mode = AUTO_MODE;
    this.busy = false;
    this.preparing = false;
    this.current = null;
    this.message = "";
  }

  cancelTimer() {
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
  }

  schedule(delay) {
    this.cancelTimer();
    const token = this.token;
    this.timer = this.setTimer(() => {
      this.timer = null;
      if (this.active && this.mode === AUTO_MODE && token === this.token) void this.run(token, () => this.capture());
    }, delay);
  }

  // 換成新的操作：較舊、還沒送出的操作一律丟棄。
  begin(mode) {
    if (!this.active) return null;
    this.cancelTimer();
    this.token += 1;
    this.mode = mode;
    this.message = "";
    return this.token;
  }

  /** 改回自動：立即抓一張，之後每 30 秒一次。 */
  useAuto() {
    const token = this.begin(AUTO_MODE);
    if (token === null) return Promise.resolve();
    return this.run(token, () => this.capture());
  }

  /** 固定畫面：把當下的直播畫面固定成縮圖；自動更新停止。 */
  fixCurrentFrame() {
    const token = this.begin(FIXED_MODE);
    if (token === null) return Promise.resolve();
    return this.run(token, () => this.capture());
  }

  /**
   * 上傳圖片：prepare() 回傳已縮小、重新壓縮的 JPEG（encodeImageFile）。圖片處理好才切換模式並停止自動更新；
   * 讀不到或太大時維持原本的模式。處理期間主播按了別的模式、或停播時，這張圖直接放棄。
   */
  async useImage(prepare) {
    if (!this.active || this.preparing) return;
    const token = this.token;
    this.preparing = true;
    this.message = "正在縮小並重新壓縮圖片…";
    this.onChange();
    let image;
    try {
      image = await prepare();
    } catch (error) {
      if (token !== this.token) return;
      this.message = error?.message || "無法讀取這張圖片，請換一張。";
      return;
    } finally {
      if (token === this.token) {
        this.preparing = false;
        this.onChange();
      }
    }
    if (token !== this.token) return;
    const next = this.begin(UPLOAD_MODE);
    await this.run(next, () => image);
  }

  async run(token, produce) {
    const mode = this.mode;
    this.busy = true;
    this.onChange();
    let retry = false;
    try {
      const image = await produce();
      if (token !== this.token) return;
      if (!image) {
        // 自動模式靜靜地稍後再試；主播按下的操作說明原因。
        retry = mode === AUTO_MODE;
        if (!retry) this.message = "目前沒有可用的直播畫面（延遲測試進行中或畫面尚未就緒），請稍後再按一次。";
        return;
      }
      // 送出前最後一次確認：之後到送出之間沒有 await，送出順序與操作順序相同。
      await this.upload(image);
      if (token !== this.token) return;
      this.current = image;
      this.message = mode === UPLOAD_MODE ? "已換成你上傳的圖片。"
        : mode === FIXED_MODE ? "已固定成目前的直播畫面。" : "首頁縮圖已更新。";
    } catch (error) {
      if (token !== this.token) return;
      this.message = error?.message || "縮圖未能更新，請稍後再試。";
    } finally {
      if (token === this.token) {
        this.busy = false;
        // 自動模式不論成功或失敗都繼續排下一次；沒有畫面時較快重試。
        if (this.active && mode === AUTO_MODE) this.schedule(retry ? RETRY_DELAY_MS : AUTO_INTERVAL_MS);
        this.onChange();
      }
    }
  }
}
