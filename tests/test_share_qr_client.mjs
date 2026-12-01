/** 分享直播 QR code（SHARE-QR.md）前端測試：假 DOM、假剪貼簿、假 canvas 與假全螢幕，不開瀏覽器、不連網路。
 *  QR 用 static/js/vendor/qrcode.js 產生，再用這個檔案裡獨立寫的解碼器讀回網址，並和函式庫直接算出的已知向量比對。 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

import {
  COPIED_MESSAGE, COPY_FALLBACK_MESSAGE, LOCAL_WARNING, PNG_MODULE_PIXELS, QR_ERROR_CORRECTION, QR_QUIET_ZONE,
  SCAN_HINT, ShareDialog, copyLink, drawQr, initSharePage, isLocalAddress, qrFileName, qrMatrix, qrPath, renderQrSvg,
  shareUrl,
} from "../static/js/share-qr.js";

const ROOT = new URL("../", import.meta.url);
const settle = () => new Promise((resolve) => setImmediate(resolve));

// 和瀏覽器一樣當一般 script 執行：檔案在全域建立 qrcode（沙箱裡沒有 module、exports、define）。
async function loadLibrary() {
  const sandbox = {};
  const source = await readFile(new URL("static/js/vendor/qrcode.js", ROOT), "utf8");
  vm.runInNewContext(source, sandbox, { filename: "qrcode.js" });
  return sandbox.qrcode;
}

// 直接用 qrcode-generator 2.0.4（不經過 share-qr.js）算出的參考值：錯誤修正 M、自動選版本；
// 矩陣以 "1"（深色）／"0"（淺色）逐列、換行串接後取 SHA-256。
const VECTORS = [
  { text: "http://127.0.0.1:5004/watch", version: 3,
    sha256: "9d9234aad23605691bf1548d09239f9bb7555c5e5513dc8baa8bba44ded33374" },
  { text: "http://[::1]:5004/watch", version: 2,
    sha256: "7b63454535d781fb953fcdae8987c3938d38fabc7c0b4c8cc8665928ab3f432d" },
  { text: "https://streamtogether.example.com/watch", version: 3,
    sha256: "b6d727a61ef54582aa0ceac702c621aaf3c6da03fcb21acab11ba6048c43dfa3" },
  { text: "https://streamtogether.example.com/channels/demo-room", version: 4,
    sha256: "50b9167b42f1701c7d8e796aab2694e57b797043f24f2e469e84b044017505ce" },
];

const matrixHash = (matrix) => createHash("sha256")
  .update(matrix.map((row) => row.map((dark) => (dark ? "1" : "0")).join("")).join("\n")).digest("hex");

// ---- 獨立的 QR 解碼器 ----------------------------------------------------------------------------
// 只處理這裡用到的版本 1～6、位元組模式，照 ISO/IEC 18004 的擺放規則讀；不呼叫函式庫的任何程式。
// 用來確認矩陣真的是這個網址、錯誤修正等級是 M，而且錯誤修正碼正確（掃描器才能容錯）。
const FORMAT_MASK = 0b101010000010010;
const ALIGNMENT_CENTERS = [[], [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34]];
// 錯誤修正 M 的區塊：[每塊總碼字數, 每塊資料碼字數, 塊數]，索引是版本。
const BLOCKS_M = [null, [26, 16, 1], [44, 28, 1], [70, 44, 1], [50, 32, 2], [67, 43, 2], [43, 27, 4]];
const MASKS = [
  (i, j) => (i + j) % 2 === 0,
  (i) => i % 2 === 0,
  (i, j) => j % 3 === 0,
  (i, j) => (i + j) % 3 === 0,
  (i, j) => (Math.floor(i / 2) + Math.floor(j / 3)) % 2 === 0,
  (i, j) => ((i * j) % 2) + ((i * j) % 3) === 0,
  (i, j) => (((i * j) % 2) + ((i * j) % 3)) % 2 === 0,
  (i, j) => (((i + j) % 2) + ((i * j) % 3)) % 2 === 0,
];
const EXP = new Array(512);
const LOG = new Array(256);
{
  let value = 1;
  for (let power = 0; power < 255; power += 1) {
    EXP[power] = value;
    LOG[value] = power;
    value <<= 1;
    if (value & 0x100) value ^= 0x11d;
  }
  for (let power = 255; power < 512; power += 1) EXP[power] = EXP[power - 255];
}
const gfMultiply = (a, b) => (a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]);

function finderAt(matrix, top, left) {
  for (let row = 0; row < 7; row += 1) {
    for (let col = 0; col < 7; col += 1) {
      // 外框與中心 3×3 是深色，中間那一圈是淺色。
      const ring = Math.max(Math.abs(row - 3), Math.abs(col - 3));
      if (matrix[top + row][left + col] !== (ring !== 2)) return false;
    }
  }
  return true;
}

function timingIsValid(matrix) {
  const size = matrix.length;
  for (let index = 8; index < size - 8; index += 1) {
    if (matrix[6][index] !== (index % 2 === 0) || matrix[index][6] !== (index % 2 === 0)) return false;
  }
  return true;
}

function readFormat(matrix) {
  const size = matrix.length;
  const bit = (row, col) => (matrix[row][col] ? 1 : 0);
  // 第一份：第 8 列的第 0～5、7、8 行是 bit14～7，第 8 行的第 7、5～0 列是 bit6～0。
  let first = 0;
  for (const col of [0, 1, 2, 3, 4, 5, 7, 8]) first = (first << 1) | bit(8, col);
  for (const row of [7, 5, 4, 3, 2, 1, 0]) first = (first << 1) | bit(row, 8);
  // 第二份：第 8 行由最下面往上是 bit14～8，第 8 列右邊 8 格由左到右是 bit7～0。
  let second = 0;
  for (let row = size - 1; row >= size - 7; row -= 1) second = (second << 1) | bit(row, 8);
  for (let col = size - 8; col < size; col += 1) second = (second << 1) | bit(8, col);
  return { first, second };
}

function decodeFormat(raw) {
  const value = raw ^ FORMAT_MASK;
  const data = value >> 10;
  // BCH(15,5)：生成多項式 x^10+x^8+x^5+x^4+x^2+x+1。
  let remainder = data << 10;
  for (let bit = 14; bit >= 10; bit -= 1) {
    if (remainder & (1 << bit)) remainder ^= 0b10100110111 << (bit - 10);
  }
  return { level: data >> 3, mask: data & 7, valid: remainder === (value & 0x3ff) };
}

function functionModules(size, version) {
  const reserved = Array.from({ length: size }, () => new Array(size).fill(false));
  const mark = (top, left, height, width) => {
    for (let row = top; row < top + height; row += 1) {
      for (let col = left; col < left + width; col += 1) reserved[row][col] = true;
    }
  };
  // 三個定位圖形＋分隔線＋格式資訊（含固定的深色格），以及兩條時序圖形。
  mark(0, 0, 9, 9);
  mark(0, size - 8, 9, 8);
  mark(size - 8, 0, 8, 9);
  mark(6, 0, 1, size);
  mark(0, 6, size, 1);
  const centers = ALIGNMENT_CENTERS[version];
  const last = centers.at(-1);
  for (const row of centers) {
    for (const col of centers) {
      if ((row === 6 && col === 6) || (row === 6 && col === last) || (row === last && col === 6)) continue;
      mark(row - 2, col - 2, 5, 5);
    }
  }
  return reserved;
}

function readCodewords(matrix, reserved, mask) {
  const size = matrix.length;
  const bits = [];
  let upward = true;
  // 從右下角開始，每次兩行、上下來回；第 6 行是時序圖形，整行跳過。
  for (let right = size - 1; right > 0; right -= 2) {
    if (right === 6) right -= 1;
    for (let step = 0; step < size; step += 1) {
      const row = upward ? size - 1 - step : step;
      for (const col of [right, right - 1]) {
        if (!reserved[row][col]) bits.push((matrix[row][col] ? 1 : 0) ^ (MASKS[mask](row, col) ? 1 : 0));
      }
    }
    upward = !upward;
  }
  const codewords = [];
  for (let index = 0; index + 8 <= bits.length; index += 8) {
    codewords.push(bits.slice(index, index + 8).reduce((value, bit) => (value << 1) | bit, 0));
  }
  return codewords;
}

function syndromesAreZero(block, ecCount) {
  // 碼字多項式（第一個資料碼字是最高次項）代入 α^0…α^(ec-1) 都必須是 0。
  for (let power = 0; power < ecCount; power += 1) {
    let value = 0;
    for (const codeword of block) value = gfMultiply(value, EXP[power]) ^ codeword;
    if (value !== 0) return false;
  }
  return true;
}

function decodeQr(matrix) {
  const size = matrix.length;
  const version = (size - 17) / 4;
  assert.ok(Number.isInteger(version) && version >= 1 && version <= 6, `版本 ${version} 超出解碼器範圍`);
  const { first, second } = readFormat(matrix);
  const format = decodeFormat(first);
  const [total, dataCount, blocks] = BLOCKS_M[version];
  const codewords = readCodewords(matrix, functionModules(size, version), format.mask);
  const data = [];
  let rsValid = codewords.length === total * blocks;
  for (let block = 0; block < blocks; block += 1) {
    const own = [];
    for (let index = 0; index < dataCount; index += 1) own.push(codewords[index * blocks + block]);
    const ec = [];
    for (let index = 0; index < total - dataCount; index += 1) ec.push(codewords[dataCount * blocks + index * blocks + block]);
    rsValid &&= syndromesAreZero([...own, ...ec], total - dataCount);
    data.push(...own);
  }
  const bits = data.flatMap((byte) => Array.from({ length: 8 }, (_, index) => (byte >> (7 - index)) & 1));
  let cursor = 0;
  const read = (count) => {
    let value = 0;
    for (let index = 0; index < count; index += 1) value = (value << 1) | bits[cursor++];
    return value;
  };
  const mode = read(4);
  const length = read(8); // 位元組模式在版本 1～9 用 8 位元記錄長度
  const bytes = Uint8Array.from({ length }, () => read(8));
  return {
    version, sameFormat: first === second, formatValid: format.valid, level: format.level, mask: format.mask,
    finders: finderAt(matrix, 0, 0) && finderAt(matrix, 0, size - 7) && finderAt(matrix, size - 7, 0),
    timing: timingIsValid(matrix), darkModule: matrix[size - 8][8] === true, rsValid, mode,
    text: new TextDecoder().decode(bytes), terminator: read(4),
  };
}

// ---- 假 DOM ----------------------------------------------------------------------------------------
const PAGE_IDS = [
  "share-open", "share-dialog", "share-panel", "share-title", "share-close", "share-channel", "share-local-warning",
  "share-qr", "share-url", "share-copy", "share-fullscreen-open", "share-download", "share-status", "share-fullscreen",
  "share-fullscreen-warning", "share-fullscreen-qr", "share-fullscreen-url", "share-fullscreen-hint",
  "share-fullscreen-close",
];

function makeDocument() {
  const listeners = new Map();
  const doc = {
    nodes: new Map(), activeElement: null, fullscreenElement: null, exited: 0, created: [],
    getElementById: (id) => doc.nodes.get(id) || null,
    createElement: (tag) => { const node = makeElement(doc, tag); doc.created.push(node); return node; },
    createElementNS: (namespace, tag) => Object.assign(makeElement(doc, tag), { namespaceURI: namespace }),
    addEventListener(name, listener) { listeners.set(name, [...(listeners.get(name) || []), listener]); },
    dispatch(name) { for (const listener of listeners.get(name) || []) listener({ type: name }); },
    exitFullscreen() {
      doc.exited += 1;
      doc.fullscreenElement = null;
      doc.dispatch("fullscreenchange");
      return Promise.resolve();
    },
  };
  doc.body = makeElement(doc, "body");
  return doc;
}

function makeElement(doc, tag = "div", id = "") {
  const listeners = new Map();
  const classes = new Set();
  const node = {
    tagName: tag.toUpperCase(), id, textContent: "", value: "", hidden: false, disabled: false, children: [],
    attributes: new Map(), dataset: {}, focused: 0, selected: 0, clicked: 0, removed: 0, selection: null,
    classList: {
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
      contains: (name) => classes.has(name),
      toggle: (name, force) => {
        const active = force === undefined ? !classes.has(name) : !!force;
        if (active) classes.add(name); else classes.delete(name);
        return active;
      },
    },
    setAttribute(name, value) { this.attributes.set(name, String(value)); },
    getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; },
    hasAttribute(name) { return this.attributes.has(name); },
    removeAttribute(name) { this.attributes.delete(name); },
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = [...children]; },
    addEventListener(name, listener) { listeners.set(name, [...(listeners.get(name) || []), listener]); },
    dispatch(name, init = {}) {
      const event = {
        type: name, target: node, defaultPrevented: false, propagationStopped: false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() { this.propagationStopped = true; }, ...init,
      };
      for (const listener of listeners.get(name) || []) listener(event);
      return event;
    },
    click() {
      this.clicked += 1;
      if (!this.disabled) this.dispatch("click");
    },
    focus() { this.focused += 1; doc.activeElement = node; },
    select() { this.selected += 1; },
    setSelectionRange(start, end) { this.selection = [start, end]; },
    remove() { this.removed += 1; },
  };
  return node;
}

function makeDialog(doc, { native = true } = {}) {
  const dialog = makeElement(doc, "dialog", "share-dialog");
  if (native) {
    dialog.open = false;
    dialog.shown = 0;
    dialog.showModal = function showModal() {
      if (this.open) throw new Error("InvalidStateError: already open");
      this.open = true;
      this.shown += 1;
    };
    dialog.close = function close() {
      if (!this.open) return;
      this.open = false;
      this.dispatch("close");
    };
  }
  return dialog;
}

// 建一個有分享視窗的假頁面；path／name／slug 對應模板的 data-share-*。
function makePage({ path = "/watch", name = "StreamTogether 直播間", slug = "", native = true, fullscreen = "ok" } = {}) {
  const doc = makeDocument();
  for (const id of PAGE_IDS) {
    const tag = { "share-url": "input", "share-open": "button", "share-close": "button", "share-copy": "button",
      "share-fullscreen-open": "button", "share-download": "button", "share-fullscreen-close": "button" }[id] || "div";
    doc.nodes.set(id, id === "share-dialog" ? makeDialog(doc, { native }) : makeElement(doc, tag, id));
  }
  const dialog = doc.nodes.get("share-dialog");
  Object.assign(dialog.dataset, { sharePath: path, shareName: name, shareSlug: slug });
  doc.nodes.get("share-open").hidden = true;
  for (const id of ["share-local-warning", "share-fullscreen-warning", "share-fullscreen"]) doc.nodes.get(id).hidden = true;
  const overlay = doc.nodes.get("share-fullscreen");
  overlay.requested = 0;
  if (fullscreen === "ok") {
    overlay.requestFullscreen = async () => {
      overlay.requested += 1;
      doc.fullscreenElement = overlay;
      doc.dispatch("fullscreenchange");
    };
  } else if (fullscreen === "reject") {
    overlay.requestFullscreen = async () => { overlay.requested += 1; throw new Error("test-only: fullscreen denied"); };
  }
  return { doc, dialog, overlay, node: (id) => doc.nodes.get(id) };
}

function makeClipboard(mode = "ok") {
  const written = [];
  return {
    written,
    writeText: async (text) => {
      written.push(text);
      if (mode === "reject") throw new Error("test-only: clipboard denied");
    },
  };
}

function makeUrlApi() {
  const created = [];
  const revoked = [];
  return {
    created, revoked,
    createObjectURL: (blob) => { created.push(blob); return `blob:test/${created.length}`; },
    revokeObjectURL: (href) => revoked.push(href),
  };
}

function makeTimers() {
  const queued = [];
  return { queued, setTimeout: (callback, delay) => { queued.push({ callback, delay }); return queued.length; } };
}

// 假 canvas：記錄每次 fillStyle 與 fillRect。
function installCanvas(doc, { toBlob = true } = {}) {
  const original = doc.createElement;
  const canvases = [];
  doc.createElement = (tag) => {
    const node = original(tag);
    if (tag !== "canvas") return node;
    const calls = [];
    const context = {
      fillStyle: "",
      fillRect(x, y, width, height) { calls.push({ fill: this.fillStyle, x, y, width, height }); },
    };
    Object.assign(node, { width: 0, height: 0, calls, getContext: (kind) => (kind === "2d" ? context : null) });
    node.toDataURL = (type) => `data:${type};base64,dGVzdA==`;
    if (toBlob) node.toBlob = (callback, type) => callback({ type, size: 1 });
    canvases.push(node);
    return node;
  };
  return canvases;
}

async function openShare(options = {}) {
  const page = makePage(options);
  const clipboard = options.clipboard || makeClipboard();
  const urlApi = makeUrlApi();
  const timers = makeTimers();
  const factory = await loadLibrary();
  const share = initSharePage(page.doc, {
    location: { origin: options.origin || "http://127.0.0.1:5004" },
    factory, clipboard, urlApi, setTimeout: timers.setTimeout,
  });
  return { ...page, share, clipboard, urlApi, timers, factory };
}

// ---- 觀看網址 --------------------------------------------------------------------------------------
test("觀看網址：單房間是 location.origin 加上 /watch", () => {
  assert.equal(shareUrl("http://127.0.0.1:5004", "/watch"), "http://127.0.0.1:5004/watch");
  assert.equal(shareUrl("https://streamtogether.example.com", "/watch"), "https://streamtogether.example.com/watch");
});

test("觀看網址：多房間用該頻道的固定網址", () => {
  assert.equal(shareUrl("https://streamtogether.example.com", "/channels/demo-room"),
    "https://streamtogether.example.com/channels/demo-room");
  assert.equal(shareUrl("http://192.168.1.20:5004", "/channels/demo-room"), "http://192.168.1.20:5004/channels/demo-room");
});

test("觀看網址只放路徑：不帶查詢參數、#、帳號密碼，也不能指到別的網站", () => {
  assert.equal(shareUrl("https://streamtogether.example.com", "/watch?channel=demo-room&next=%2Fsettings#chat"),
    "https://streamtogether.example.com/watch");
  assert.equal(shareUrl("https://streamtogether.example.com/broadcast?channel=x", "/watch"),
    "https://streamtogether.example.com/watch", "只取 origin，目前頁面的路徑與參數不會帶進去");
  const withCredentials = shareUrl("https://streamtogether.example.com", "//user:secret@streamtogether.example.com/watch");
  assert.equal(withCredentials, "https://streamtogether.example.com/watch");
  for (const path of ["//evil.example/watch", "https://evil.example/watch", "javascript:alert(1)"]) {
    assert.throws(() => shareUrl("https://streamtogether.example.com", path), path);
  }
});

test("本機與私有 IP 的判斷", () => {
  for (const host of ["localhost", "LOCALHOST", "studio.localhost", "127.0.0.1", "127.10.0.5", "[::1]", "::1",
    "10.0.0.1", "10.255.255.255", "172.16.0.1", "172.31.255.255", "192.168.0.10", "192.168.1.20"]) {
    assert.equal(isLocalAddress(host), true, host);
  }
  for (const host of ["172.15.0.1", "172.32.0.1", "192.169.0.1", "11.0.0.1", "8.8.8.8", "100.64.0.1", "256.1.1.1",
    "10.0.0", "10.example.com", "example.com", "streamtogether.example.com", "[2001:db8::1]", ""]) {
    assert.equal(isLocalAddress(host), false, host);
  }
  assert.equal(isLocalAddress(new URL("http://[::1]:5004/watch").hostname), true, "URL 的 IPv6 主機名稱有中括號");
});

// ---- QR 矩陣 ---------------------------------------------------------------------------------------
test("QR：錯誤修正 M；四組網址的模組矩陣和已知向量一致，重複產生也一樣", async () => {
  const factory = await loadLibrary();
  assert.equal(QR_ERROR_CORRECTION, "M");
  for (const vector of VECTORS) {
    const matrix = qrMatrix(vector.text, factory);
    assert.equal(matrix.length, vector.version * 4 + 17, vector.text);
    assert.ok(matrix.every((row) => row.length === matrix.length && row.every((cell) => typeof cell === "boolean")));
    assert.equal(matrixHash(matrix), vector.sha256, vector.text);
    assert.deepEqual(qrMatrix(vector.text, factory), matrix, "同一個網址每次產生的矩陣相同");
  }
});

test("QR：獨立解碼器讀回原本的網址，等級是 M，錯誤修正碼正確", async () => {
  const factory = await loadLibrary();
  for (const vector of VECTORS) {
    const decoded = decodeQr(qrMatrix(vector.text, factory));
    assert.equal(decoded.text, vector.text);
    assert.equal(decoded.version, vector.version);
    assert.equal(decoded.mode, 0b0100, "位元組模式");
    assert.equal(decoded.level, 0b00, "格式資訊的錯誤修正等級 00 代表 M");
    assert.ok(decoded.sameFormat && decoded.formatValid, "兩份格式資訊相同且 BCH 正確");
    assert.ok(decoded.finders && decoded.timing && decoded.darkModule, "定位、時序圖形與固定深色格");
    assert.ok(decoded.rsValid, "每個區塊的錯誤修正碼正確");
    assert.equal(decoded.terminator, 0);
  }
});

test("QR 的 SVG：白底、深色模組、四周留白 4 格", async () => {
  const factory = await loadLibrary();
  const doc = makeDocument();
  const matrix = qrMatrix(VECTORS[0].text, factory);
  const size = matrix.length + QR_QUIET_ZONE * 2;
  assert.equal(QR_QUIET_ZONE, 4);
  const svg = renderQrSvg(doc, matrix, { label: "觀看網址的 QR code" });
  assert.equal(svg.namespaceURI, "http://www.w3.org/2000/svg");
  assert.equal(svg.getAttribute("viewBox"), `0 0 ${size} ${size}`);
  assert.equal(svg.getAttribute("role"), "img");
  assert.equal(svg.getAttribute("aria-label"), "觀看網址的 QR code");
  const [background, modules] = svg.children;
  assert.equal(background.tagName, "RECT");
  assert.equal(background.getAttribute("width"), String(size));
  assert.equal(background.getAttribute("height"), String(size));
  assert.equal(background.getAttribute("fill"), "#ffffff", "深色主題也是白底");
  assert.equal(modules.tagName, "PATH");
  assert.equal(modules.getAttribute("fill"), "#000000");
  assert.equal(modules.getAttribute("d"), qrPath(matrix, QR_QUIET_ZONE));
  // 把 path 還原成格子，必須和矩陣完全一樣，而且都在留白之內。
  const drawn = Array.from({ length: matrix.length }, () => new Array(matrix.length).fill(false));
  for (const [, x, y, width] of modules.getAttribute("d").matchAll(/M(\d+) (\d+)h(\d+)v1h-\3z/g)) {
    for (let col = Number(x); col < Number(x) + Number(width); col += 1) {
      assert.ok(col >= QR_QUIET_ZONE && col < size - QR_QUIET_ZONE && Number(y) >= QR_QUIET_ZONE && Number(y) < size - QR_QUIET_ZONE);
      drawn[Number(y) - QR_QUIET_ZONE][col - QR_QUIET_ZONE] = true;
    }
  }
  assert.deepEqual(drawn, matrix);
});

// ---- 對話框 ----------------------------------------------------------------------------------------
test("頁面初始化：有分享視窗而且函式庫載入後才顯示分享按鈕", async () => {
  const { node, share } = await openShare();
  assert.ok(share instanceof ShareDialog);
  assert.equal(node("share-open").hidden, false);
  assert.equal(node("share-url").value, "http://127.0.0.1:5004/watch");
  assert.equal(node("share-channel").textContent, "StreamTogether 直播間");
  assert.equal(node("share-fullscreen-url").textContent, "http://127.0.0.1:5004/watch");
  assert.equal(node("share-fullscreen-hint").textContent, SCAN_HINT);
  assert.equal(SCAN_HINT, "用手機掃描加入直播");
  assert.equal(node("share-qr").children.length, 1);
  assert.equal(node("share-fullscreen-qr").children.length, 1);

  const factory = await loadLibrary();
  const missingLibrary = makePage();
  assert.equal(initSharePage(missingLibrary.doc, { location: { origin: "http://127.0.0.1:5004" }, factory: undefined }), null);
  assert.equal(missingLibrary.node("share-open").hidden, true, "函式庫沒載入時不顯示按鈕");

  const otherSite = makePage({ path: "//evil.example/watch" });
  assert.equal(initSharePage(otherSite.doc, { location: { origin: "http://127.0.0.1:5004" }, factory }), null);
  assert.equal(otherSite.node("share-open").hidden, true);

  const noDialog = makeDocument();
  assert.equal(initSharePage(noDialog, { location: { origin: "http://127.0.0.1:5004" }, factory }), null);
  assert.equal(initSharePage(undefined), null, "沒有 document（測試環境）時不做事");
});

test("本機或私有 IP 的網址在 QR 上方顯示提醒；公開網址不顯示", async () => {
  assert.equal(LOCAL_WARNING, "這是本機網址，其他裝置可能無法連線；部署到 Azure 後再用手機掃描加入。");
  for (const origin of ["http://127.0.0.1:5004", "http://localhost:5004", "http://[::1]:5004", "http://192.168.1.20:5004"]) {
    const { node } = await openShare({ origin });
    for (const id of ["share-local-warning", "share-fullscreen-warning"]) {
      assert.equal(node(id).hidden, false, `${origin} ${id}`);
      assert.equal(node(id).textContent, LOCAL_WARNING);
    }
  }
  const { node } = await openShare({ origin: "https://streamtogether.example.com" });
  assert.equal(node("share-local-warning").hidden, true);
  assert.equal(node("share-fullscreen-warning").hidden, true);
});

test("對話框：按分享開啟；按關閉、Esc 或點外面關閉，焦點回到分享按鈕", async () => {
  const { node, dialog, share } = await openShare();
  const opener = node("share-open");
  opener.click();
  assert.equal(dialog.open, true);
  assert.equal(dialog.shown, 1, "用真正的 <dialog> showModal");
  assert.equal(share.isOpen, true);
  assert.ok(node("share-copy").focused > 0, "開啟後焦點在「複製連結」");

  const escape = dialog.dispatch("keydown", { key: "Escape" });
  assert.equal(escape.defaultPrevented, true, "劇場模式（theater.js）與選單（shell.js）看到 defaultPrevented 就不處理");
  assert.equal(escape.propagationStopped, true);
  assert.equal(dialog.open, false);
  assert.equal(share.isOpen, false);
  assert.ok(opener.focused > 0, "關閉後焦點回到分享按鈕");

  opener.click();
  node("share-close").click();
  assert.equal(dialog.open, false);

  opener.click();
  const cancel = dialog.dispatch("cancel");
  assert.equal(cancel.defaultPrevented, true, "瀏覽器的關閉要求也由這裡處理");
  assert.equal(dialog.open, false);

  opener.click();
  dialog.dispatch("click", { target: node("share-panel") });
  assert.equal(dialog.open, true, "點視窗內部不關閉");
  dialog.dispatch("click", { target: dialog });
  assert.equal(dialog.open, false, "點視窗外面（背景）關閉");

  opener.click();
  dialog.dispatch("keydown", { key: "Enter" });
  assert.equal(dialog.open, true, "其他按鍵不影響");
  // 視窗裡的按鍵不往頁面傳：主播後台歌詞的方向鍵、劇場模式的 Esc 不會一起動作。
  const arrow = dialog.dispatch("keydown", { key: "ArrowDown" });
  assert.equal(arrow.propagationStopped, true);
  assert.equal(arrow.defaultPrevented, false, "方向鍵在網址欄裡照常移動游標");
  dialog.close();
  assert.equal(share.isOpen, false, "被其他方式關閉時也同步狀態");
  opener.click();
  assert.equal(dialog.open, true, "可以再打開");
});

test("沒有 showModal 的瀏覽器：用 open 屬性顯示，Esc 一樣可以關閉", async () => {
  const { node, dialog } = await openShare({ native: false });
  node("share-open").click();
  assert.equal(dialog.hasAttribute("open"), true);
  dialog.dispatch("keydown", { key: "Escape" });
  assert.equal(dialog.hasAttribute("open"), false);
  assert.ok(node("share-open").focused > 0);
});

test("全螢幕顯示：QR、網址與提示；Esc 先離開全螢幕，再按一次才關閉視窗", async () => {
  const { node, dialog, overlay, doc } = await openShare();
  node("share-open").click();
  node("share-fullscreen-open").click();
  await settle();
  assert.equal(overlay.hidden, false);
  assert.equal(node("share-panel").hidden, true, "全螢幕時隱藏一般內容");
  assert.equal(overlay.requested, 1, "用瀏覽器的全螢幕");
  assert.equal(doc.fullscreenElement, overlay);
  assert.ok(node("share-fullscreen-close").focused > 0);

  // 瀏覽器自己離開全螢幕（例如按 Esc）：收起全螢幕畫面，分享視窗還在。
  doc.fullscreenElement = null;
  doc.dispatch("fullscreenchange");
  assert.equal(overlay.hidden, true);
  assert.equal(node("share-panel").hidden, false);
  assert.equal(dialog.open, true);
  assert.ok(node("share-fullscreen-open").focused > 0);

  node("share-fullscreen-open").click();
  await settle();
  dialog.dispatch("keydown", { key: "Escape" });
  assert.equal(overlay.hidden, true, "第一次 Esc 只離開全螢幕");
  assert.equal(doc.exited, 1, "離開瀏覽器的全螢幕");
  assert.equal(dialog.open, true);
  dialog.dispatch("keydown", { key: "Escape" });
  assert.equal(dialog.open, false, "第二次 Esc 關閉視窗");

  node("share-open").click();
  node("share-fullscreen-open").click();
  await settle();
  node("share-close").click();
  assert.equal(overlay.hidden, true, "關閉視窗時一併離開全螢幕");
  assert.equal(doc.exited, 2);
});

test("全螢幕被瀏覽器拒絕或不支援時，仍以蓋滿視窗的畫面顯示", async () => {
  for (const fullscreen of ["reject", "missing"]) {
    const { node, overlay, dialog } = await openShare({ fullscreen });
    node("share-open").click();
    node("share-fullscreen-open").click();
    await settle();
    assert.equal(overlay.hidden, false, fullscreen);
    node("share-fullscreen-close").click();
    assert.equal(overlay.hidden, true, fullscreen);
    assert.equal(dialog.open, true, fullscreen);
  }
});

// ---- 複製 ------------------------------------------------------------------------------------------
test("複製連結：用 navigator.clipboard，成功時提示已複製", async () => {
  const { node, clipboard } = await openShare();
  node("share-open").click();
  node("share-copy").click();
  await settle();
  assert.deepEqual(clipboard.written, ["http://127.0.0.1:5004/watch"]);
  assert.equal(node("share-status").textContent, COPIED_MESSAGE);
});

test("複製失敗或瀏覽器不支援時，改為選取文字並提示手動複製", async () => {
  // null：沒有 navigator.clipboard（例如用私有 IP 的 http 網址開啟）；{}：有物件但沒有 writeText。
  for (const clipboard of [makeClipboard("reject"), null, {}]) {
    const page = makePage();
    const factory = await loadLibrary();
    const share = initSharePage(page.doc, { location: { origin: "http://192.168.1.20:5004" }, factory, clipboard });
    page.node("share-open").click();
    const result = await share.copy();
    const input = page.node("share-url");
    assert.equal(result.ok, false);
    assert.ok(input.focused > 0 && input.selected > 0);
    assert.deepEqual(input.selection, [0, input.value.length]);
    assert.equal(page.node("share-status").textContent, COPY_FALLBACK_MESSAGE);
  }
  const input = makeElement(makeDocument(), "input");
  input.value = "http://127.0.0.1:5004/watch";
  assert.deepEqual(await copyLink({ clipboard: makeClipboard(), input, url: input.value }),
    { ok: true, message: COPIED_MESSAGE });
  assert.match(COPY_FALLBACK_MESSAGE, /手動複製/);
});

// ---- 下載 PNG --------------------------------------------------------------------------------------
test("下載 QR（PNG）：檔名 streamtogether-<頻道>-qr.png，白底、四周留白", async () => {
  assert.equal(qrFileName("demo-room"), "streamtogether-demo-room-qr.png");
  assert.equal(qrFileName(""), "streamtogether-watch-qr.png", "單房間沒有頻道代號，用 watch（保留字，不會和頻道撞名）");
  assert.equal(qrFileName("Demo-Room"), "streamtogether-demo-room-qr.png");
  assert.equal(qrFileName("../a b/c"), "streamtogether-a-b-c-qr.png", "只留英數與連字號");

  const page = makePage({ path: "/channels/demo-room", name: "示範頻道", slug: "demo-room" });
  const canvases = installCanvas(page.doc);
  const urlApi = makeUrlApi();
  const timers = makeTimers();
  const factory = await loadLibrary();
  const share = initSharePage(page.doc, {
    location: { origin: "https://streamtogether.example.com" }, factory, urlApi, setTimeout: timers.setTimeout,
  });
  assert.equal(page.node("share-channel").textContent, "示範頻道");
  page.node("share-open").click();
  page.node("share-download").click();
  const matrix = qrMatrix("https://streamtogether.example.com/channels/demo-room", factory);
  const size = (matrix.length + QR_QUIET_ZONE * 2) * PNG_MODULE_PIXELS;
  const [canvas] = canvases;
  assert.equal(canvas.width, size);
  assert.equal(canvas.height, size);
  assert.deepEqual(canvas.calls[0], { fill: "#ffffff", x: 0, y: 0, width: size, height: size });
  const dark = canvas.calls.slice(1);
  assert.equal(dark.length, matrix.flat().filter(Boolean).length);
  for (const call of dark) {
    assert.equal(call.fill, "#000000");
    assert.ok(call.x >= QR_QUIET_ZONE * PNG_MODULE_PIXELS && call.y >= QR_QUIET_ZONE * PNG_MODULE_PIXELS);
    assert.ok(call.x + call.width <= size - QR_QUIET_ZONE * PNG_MODULE_PIXELS);
    const row = call.y / PNG_MODULE_PIXELS - QR_QUIET_ZONE;
    const col = call.x / PNG_MODULE_PIXELS - QR_QUIET_ZONE;
    assert.equal(matrix[row][col], true);
  }
  const link = page.doc.created.find((node) => node.tagName === "A");
  assert.equal(link.download, "streamtogether-demo-room-qr.png");
  assert.equal(link.href, "blob:test/1");
  assert.equal(link.clicked, 1);
  assert.equal(link.removed, 1);
  assert.equal(urlApi.created[0].type, "image/png");
  assert.equal(timers.queued.length, 1, "稍後才釋放 blob 網址，避免下載被取消");
  timers.queued[0].callback();
  assert.deepEqual(urlApi.revoked, ["blob:test/1"]);
  assert.match(page.node("share-status").textContent, /streamtogether-demo-room-qr\.png/);
  assert.ok(share);
});

test("沒有 canvas.toBlob 的瀏覽器改用 data URL 下載", async () => {
  const page = makePage();
  installCanvas(page.doc, { toBlob: false });
  const factory = await loadLibrary();
  initSharePage(page.doc, { location: { origin: "http://127.0.0.1:5004" }, factory, urlApi: makeUrlApi() });
  page.node("share-open").click();
  page.node("share-download").click();
  const link = page.doc.created.find((node) => node.tagName === "A");
  assert.equal(link.download, "streamtogether-watch-qr.png");
  assert.match(link.href, /^data:image\/png;base64,/);
});

test("drawQr 每格 PNG_MODULE_PIXELS 像素，回傳邊長", async () => {
  const factory = await loadLibrary();
  const matrix = qrMatrix(VECTORS[1].text, factory);
  const calls = [];
  const context = { fillStyle: "", fillRect(x, y, width, height) { calls.push([this.fillStyle, x, y, width, height]); } };
  const size = drawQr(context, matrix, { scale: 2, quiet: QR_QUIET_ZONE });
  assert.equal(size, (matrix.length + 8) * 2);
  assert.deepEqual(calls[0], ["#ffffff", 0, 0, size, size]);
  assert.ok(calls.slice(1).every(([fill, , , width, height]) => fill === "#000000" && width === 2 && height === 2));
});

// ---- 函式庫檔案 ------------------------------------------------------------------------------------
test("函式庫：保留原授權聲明，SHA-256 和 SHARE-QR.md 記錄的相同", async () => {
  const bytes = await readFile(new URL("static/js/vendor/qrcode.js", ROOT));
  const text = bytes.toString("utf8");
  assert.ok(text.startsWith("//---------------------------------------------------------------------\n//\n// QR Code Generator for JavaScript\n"));
  assert.match(text.slice(0, 600), /Copyright \(c\) 2009 Kazuhiko Arase/);
  assert.match(text.slice(0, 600), /Licensed under the MIT license/);
  const doc = await readFile(new URL("SHARE-QR.md", ROOT), "utf8");
  const recorded = doc.match(/SHA-256[^`\n]*`([0-9a-f]{64})`/);
  assert.ok(recorded, "SHARE-QR.md 要寫出 SHA-256");
  assert.equal(createHash("sha256").update(bytes).digest("hex"), recorded[1]);
});
