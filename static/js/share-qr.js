/**
 * 分享直播（SHARE-QR.md）：「分享」按鈕開啟 <dialog>，顯示頻道名稱、觀看網址與 QR code，可以複製連結、
 * 全螢幕顯示（方便投影）與下載 PNG。
 *
 * 觀看網址＝location.origin＋伺服器給的觀看路徑（data-share-path：單房間 /watch，多房間 /channels/<slug>）；
 * 只放路徑，不帶查詢參數、#或登入資訊。QR 由 qrcode-generator（static/js/vendor/qrcode.js，MIT）產生：
 * 頁面先以一般 <script defer> 載入，提供全域的 qrcode。
 *
 * 這個檔案不 import 其他模組，也不碰 broadcast.js、watch.js 與訊號流程；頁面沒有分享視窗時什麼都不做。
 */

export const QR_ERROR_CORRECTION = "M";
// 四周留白（模組數）：QR 規格要求至少 4 格，手機才找得到邊界。
export const QR_QUIET_ZONE = 4;
// 下載的 PNG 每格幾個像素：版本 3（29 格＋留白）是 592 px，投影或列印都夠清楚。
export const PNG_MODULE_PIXELS = 16;
// blob 網址保留多久才釋放：太早釋放，部分瀏覽器會取消下載。
export const DOWNLOAD_URL_LIFETIME_MS = 40_000;
export const LOCAL_WARNING = "這是本機網址，其他裝置可能無法連線；部署到 Azure 後再用手機掃描加入。";
export const SCAN_HINT = "用手機掃描加入直播";
export const COPIED_MESSAGE = "已複製連結。";
export const COPY_FALLBACK_MESSAGE = "無法自動複製，已選取連結，請按 Ctrl＋C（手機請長按）手動複製。";
const DEFAULT_CHANNEL_NAME = "StreamTogether 直播間";
const SVG_NS = "http://www.w3.org/2000/svg";
// QR 固定白底黑格，不跟著深色／淺色主題變；手機相機對比不夠會掃不到。
const LIGHT = "#ffffff";
const DARK = "#000000";

/** 觀看網址：頁面來源加上觀看路徑；去掉查詢參數、#、帳號密碼，也不能指到別的網站。 */
export function shareUrl(origin, path) {
  const base = new URL(origin).origin;
  const value = String(path ?? "");
  if (!value.startsWith("/")) throw new Error("觀看路徑必須以 / 開頭。");
  const url = new URL(value, base);
  if (url.origin !== base) throw new Error("觀看路徑不屬於這個網站。");
  url.username = "";
  url.password = "";
  url.search = "";
  url.hash = "";
  return url.href;
}

/** 本機或私有網路的主機：localhost、127.x、::1、10.x、172.16–31.x、192.168.x。其他裝置通常連不到。 */
export function isLocalAddress(hostname) {
  const host = String(hostname ?? "").trim().toLowerCase().replace(/^\[(.*)\]$/, "$1").replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost") || host === "::1") return true;
  const parts = host.split(".");
  if (parts.length !== 4 || !parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)) return false;
  const [first, second] = parts.map(Number);
  return first === 127 || first === 10 || (first === 172 && second >= 16 && second <= 31)
    || (first === 192 && second === 168);
}

/** QR 模組矩陣（true＝深色）：錯誤修正 M、自動選最小的版本、位元組模式。 */
export function qrMatrix(text, factory) {
  const qr = factory(0, QR_ERROR_CORRECTION);
  // 函式庫預設把每個字元當成一個位元組；先轉成 UTF-8 位元組字串，萬一有非 ASCII 也不會編錯。
  qr.addData(String.fromCharCode(...new TextEncoder().encode(text)), "Byte");
  qr.make();
  const size = qr.getModuleCount();
  return Array.from({ length: size }, (_, row) => Array.from({ length: size }, (_, col) => qr.isDark(row, col) === true));
}

/** SVG path：每一列連續的深色格合成一個長方形；座標已加上四周留白。 */
export function qrPath(matrix, quiet = QR_QUIET_ZONE) {
  const parts = [];
  matrix.forEach((row, y) => {
    for (let x = 0; x < row.length; x += 1) {
      if (!row[x]) continue;
      let end = x;
      while (end + 1 < row.length && row[end + 1]) end += 1;
      const width = end - x + 1;
      parts.push(`M${x + quiet} ${y + quiet}h${width}v1h-${width}z`);
      x = end;
    }
  });
  return parts.join("");
}

/** QR 的 SVG：整片白底（含留白）上畫黑色模組。 */
export function renderQrSvg(doc, matrix, { label, quiet = QR_QUIET_ZONE } = {}) {
  const size = matrix.length + quiet * 2;
  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "share-qr-code");
  svg.setAttribute("viewBox", `0 0 ${size} ${size}`);
  svg.setAttribute("shape-rendering", "crispEdges");
  svg.setAttribute("role", "img");
  if (label) svg.setAttribute("aria-label", label);
  const background = doc.createElementNS(SVG_NS, "rect");
  background.setAttribute("width", String(size));
  background.setAttribute("height", String(size));
  background.setAttribute("fill", LIGHT);
  const modules = doc.createElementNS(SVG_NS, "path");
  modules.setAttribute("d", qrPath(matrix, quiet));
  modules.setAttribute("fill", DARK);
  svg.append(background, modules);
  return svg;
}

/** 畫到 canvas（下載 PNG 用）：先整張白底，再畫黑色模組；回傳邊長（像素）。 */
export function drawQr(context, matrix, { scale = PNG_MODULE_PIXELS, quiet = QR_QUIET_ZONE } = {}) {
  const size = (matrix.length + quiet * 2) * scale;
  context.fillStyle = LIGHT;
  context.fillRect(0, 0, size, size);
  context.fillStyle = DARK;
  matrix.forEach((row, y) => row.forEach((dark, x) => {
    if (dark) context.fillRect((x + quiet) * scale, (y + quiet) * scale, scale, scale);
  }));
  return size;
}

/** 下載檔名 streamtogether-<頻道>-qr.png；單房間沒有頻道代號，用 watch（系統保留字，不會和頻道撞名）。 */
export function qrFileName(slug) {
  const name = String(slug ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 48).replace(/^-+|-+$/g, "");
  return `streamtogether-${name || "watch"}-qr.png`;
}

/** 複製連結：用 navigator.clipboard；失敗或不支援（例如私有 IP 的 http 網址）時選取網址文字，請使用者手動複製。 */
export async function copyLink({ clipboard, input, url }) {
  try {
    if (typeof clipboard?.writeText !== "function") throw new Error("clipboard unavailable");
    await clipboard.writeText(url);
    return { ok: true, message: COPIED_MESSAGE };
  } catch {
    input.focus?.();
    input.select?.();
    input.setSelectionRange?.(0, input.value.length);
    return { ok: false, message: COPY_FALLBACK_MESSAGE };
  }
}

/** 分享視窗：開關、Esc、全螢幕、複製與下載。元素由 initSharePage 依 id 取得。 */
export class ShareDialog {
  constructor({ doc, elements, url, name, slug, factory, clipboard, urlApi, setTimeout }) {
    this.doc = doc;
    this.elements = elements;
    this.url = url;
    this.slug = slug || "";
    this.clipboard = clipboard;
    this.urlApi = urlApi;
    this.setTimeout = setTimeout;
    this.matrix = qrMatrix(url, factory);
    this.isOpen = false;
    this.opener = null;
    this.pressedBackdrop = undefined;

    const local = isLocalAddress(new URL(url).hostname);
    const label = `觀看網址的 QR code：${url}`;
    elements.channel.textContent = name || DEFAULT_CHANNEL_NAME;
    elements.url.value = url;
    elements.fullscreenUrl.textContent = url;
    elements.fullscreenHint.textContent = SCAN_HINT;
    for (const warning of [elements.warning, elements.fullscreenWarning]) {
      warning.textContent = LOCAL_WARNING;
      warning.hidden = !local;
    }
    elements.qr.replaceChildren(renderQrSvg(doc, this.matrix, { label }));
    elements.fullscreenQr.replaceChildren(renderQrSvg(doc, this.matrix, { label }));
    this.bind();
  }

  bind() {
    const { dialog, opener, close, copy, fullscreenOpen, fullscreenClose, download, fullscreen } = this.elements;
    opener.addEventListener("click", () => this.open(opener));
    close.addEventListener("click", () => this.close());
    copy.addEventListener("click", () => { void this.copy(); });
    fullscreenOpen.addEventListener("click", () => { void this.openFullscreen(); });
    fullscreenClose.addEventListener("click", () => this.closeFullscreen());
    download.addEventListener("click", () => this.download());
    dialog.addEventListener("keydown", (event) => {
      // 視窗開著時按鍵只屬於這個視窗：頁面的快捷鍵（例如主播後台歌詞的方向鍵）不會一起動作。
      event.stopPropagation();
      if (event.key !== "Escape") return;
      event.preventDefault();
      this.escape();
    });
    // 瀏覽器自己的關閉要求（Esc、Android 返回鍵）：一樣先離開全螢幕，再按一次才關閉視窗。
    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      this.escape();
    });
    // 被其他方式關閉時同步狀態（這裡的 close() 已經處理過的會直接略過）。
    dialog.addEventListener("close", () => this.closed());
    // 點視窗外面（背景）關閉；在網址欄拖曳選字、放開在背景上不算。
    dialog.addEventListener("pointerdown", (event) => { this.pressedBackdrop = event.target === dialog; });
    dialog.addEventListener("click", (event) => {
      const backdrop = event.target === dialog && this.pressedBackdrop !== false;
      this.pressedBackdrop = undefined;
      if (backdrop) this.close();
    });
    // 瀏覽器離開全螢幕（例如按 Esc）時收起全螢幕畫面，分享視窗留著。
    this.doc.addEventListener?.("fullscreenchange", () => {
      if (!this.doc.fullscreenElement && !fullscreen.hidden) this.closeFullscreen({ exit: false });
    });
  }

  open(opener = null) {
    if (this.isOpen) return;
    const { dialog, status, copy } = this.elements;
    this.opener = opener;
    this.isOpen = true;
    status.textContent = "";
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
    copy.focus?.();
  }

  close() {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.closeFullscreen({ focus: false });
    const { dialog } = this.elements;
    if (typeof dialog.close === "function") dialog.close();
    else dialog.removeAttribute("open");
    this.opener?.focus?.();
  }

  closed() {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.closeFullscreen({ focus: false });
    this.opener?.focus?.();
  }

  escape() {
    if (!this.elements.fullscreen.hidden) this.closeFullscreen();
    else this.close();
  }

  async openFullscreen() {
    const { fullscreen, panel, fullscreenClose } = this.elements;
    if (!this.isOpen || !fullscreen.hidden) return;
    fullscreen.hidden = false;
    panel.hidden = true;
    fullscreenClose.focus?.();
    try {
      await fullscreen.requestFullscreen?.();
    } catch {
      // 瀏覽器不允許或不支援（例如 iPhone）：維持蓋滿視窗的畫面，一樣可以投影或給手機掃。
    }
    // 全螢幕還沒生效前就被關掉：離開瀏覽器的全螢幕，不留空白畫面。
    if (fullscreen.hidden && this.doc.fullscreenElement === fullscreen) this.exitBrowserFullscreen();
  }

  closeFullscreen({ focus = true, exit = true } = {}) {
    const { fullscreen, panel, fullscreenOpen } = this.elements;
    if (fullscreen.hidden) return;
    fullscreen.hidden = true;
    panel.hidden = false;
    if (exit && this.doc.fullscreenElement === fullscreen) this.exitBrowserFullscreen();
    if (focus) fullscreenOpen.focus?.();
  }

  exitBrowserFullscreen() {
    try {
      Promise.resolve(this.doc.exitFullscreen?.()).catch(() => {});
    } catch {
      // 已經不在全螢幕：不用處理。
    }
  }

  async copy() {
    const result = await copyLink({ clipboard: this.clipboard, input: this.elements.url, url: this.url });
    this.elements.status.textContent = result.message;
    return result;
  }

  download() {
    const { doc, matrix } = this;
    const { status } = this.elements;
    const canvas = doc.createElement("canvas");
    const size = (matrix.length + QR_QUIET_ZONE * 2) * PNG_MODULE_PIXELS;
    canvas.width = size;
    canvas.height = size;
    const context = canvas.getContext?.("2d");
    if (!context) {
      status.textContent = "這個瀏覽器無法產生圖檔，請改用截圖。";
      return;
    }
    drawQr(context, matrix);
    const name = qrFileName(this.slug);
    const save = (href) => {
      const link = doc.createElement("a");
      link.href = href;
      link.download = name;
      link.hidden = true;
      doc.body.append(link);
      link.click();
      link.remove();
      status.textContent = `已開始下載 ${name}。`;
    };
    if (typeof canvas.toBlob === "function") {
      canvas.toBlob((blob) => {
        if (!blob) {
          status.textContent = "無法產生圖檔，請改用截圖。";
          return;
        }
        const href = this.urlApi.createObjectURL(blob);
        save(href);
        this.setTimeout(() => this.urlApi.revokeObjectURL(href), DOWNLOAD_URL_LIFETIME_MS);
      }, "image/png");
    } else {
      save(canvas.toDataURL("image/png"));
    }
  }
}

const ELEMENT_IDS = {
  opener: "share-open", dialog: "share-dialog", panel: "share-panel", close: "share-close",
  channel: "share-channel", warning: "share-local-warning", qr: "share-qr", url: "share-url", copy: "share-copy",
  fullscreenOpen: "share-fullscreen-open", download: "share-download", status: "share-status",
  fullscreen: "share-fullscreen", fullscreenWarning: "share-fullscreen-warning", fullscreenQr: "share-fullscreen-qr",
  fullscreenUrl: "share-fullscreen-url", fullscreenHint: "share-fullscreen-hint",
  fullscreenClose: "share-fullscreen-close",
};

/**
 * 頁面初始化：模板有分享視窗、函式庫已載入、觀看路徑正確時才顯示「分享」按鈕；否則按鈕維持隱藏。
 * 多房間但頻道頁沒啟用時，模板不輸出分享元素（只有帶 ?channel= 的網址），這裡直接略過。
 */
export function initSharePage(doc, {
  location = globalThis.location,
  factory = globalThis.qrcode,
  clipboard = globalThis.navigator?.clipboard,
  urlApi = globalThis.URL,
  setTimeout = (callback, delay) => globalThis.setTimeout(callback, delay),
} = {}) {
  if (typeof doc?.getElementById !== "function") return null;
  const elements = {};
  for (const [key, id] of Object.entries(ELEMENT_IDS)) {
    elements[key] = doc.getElementById(id);
    if (!elements[key]) return null;
  }
  if (typeof factory !== "function") return null;
  const { sharePath, shareName, shareSlug } = elements.dialog.dataset;
  let url;
  try {
    url = shareUrl(location.origin, sharePath);
  } catch {
    return null;
  }
  const share = new ShareDialog({
    doc, elements, url, name: shareName, slug: shareSlug, factory, clipboard, urlApi, setTimeout,
  });
  elements.opener.hidden = false;
  return share;
}

initSharePage(globalThis.document);
