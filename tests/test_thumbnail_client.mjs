/** 首頁直播縮圖：thumbnail.js 的模組測試，只用假的 canvas、圖片與計時器，不開啟瀏覽器。 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  AUTO_INTERVAL_MS, AUTO_MODE, FIXED_MODE, IDLE_NOTE, MAX_THUMBNAIL_BYTES, MAX_UPLOAD_FILE_BYTES, MODE_NOTES,
  RETRY_DELAY_MS, ThumbnailController, UPLOAD_MODE, decodeImageFile, encodeImageFile, encodeThumbnail, fitWithin,
  sourceSize,
} from "../static/js/thumbnail.js";

// 假的 canvas：記錄繪製步驟；toBlob 依品質回傳指定大小的假 JPEG。
function fakeCanvas({ sizes = {}, type = "image/jpeg", context = true } = {}) {
  const calls = [];
  const canvas = {
    width: 300, height: 150, calls, qualities: [],
    getContext(kind) {
      if (!context || kind !== "2d") return null;
      return {
        set fillStyle(value) { calls.push(["fillStyle", value]); },
        fillRect: (...args) => calls.push(["fillRect", ...args]),
        drawImage: (...args) => calls.push(["drawImage", ...args]),
      };
    },
    toBlob(callback, mime, quality) {
      assert.equal(mime, "image/jpeg");
      canvas.qualities.push(quality);
      const size = sizes[quality] ?? 1000;
      const bytes = new Uint8Array([0xff, 0xd8, quality * 100, 0xff, 0xd9]).buffer;
      callback({ type, size, arrayBuffer: async () => bytes });
    },
  };
  return canvas;
}

test("縮圖尺寸：保持比例縮到 640×360 以內、不放大；尺寸不是正數時沒有畫面", () => {
  assert.deepEqual(fitWithin(1280, 720), { width: 640, height: 360 });
  assert.deepEqual(fitWithin(1920, 1080), { width: 640, height: 360 });
  assert.deepEqual(fitWithin(720, 1280), { width: 203, height: 360 }, "直式手機畫面：高度 360，不裁切");
  assert.deepEqual(fitWithin(4000, 100), { width: 640, height: 16 });
  assert.deepEqual(fitWithin(320, 180), { width: 320, height: 180 }, "小圖不放大");
  assert.deepEqual(fitWithin(1, 100000), { width: 1, height: 360 });
  for (const [width, height] of [[0, 720], [1280, 0], [NaN, 1], [-5, 5], [Infinity, 5]]) {
    assert.equal(fitWithin(width, height), null, `${width}×${height}`);
  }
  assert.deepEqual(sourceSize({ videoWidth: 0, videoHeight: 0, width: 300, height: 150 }), { width: 0, height: 0 },
    "video 還沒有畫面時不看元素的版面寬度");
  assert.deepEqual(sourceSize({ naturalWidth: 800, naturalHeight: 600, width: 10, height: 10 }), { width: 800, height: 600 });
  assert.deepEqual(sourceSize({ width: 1280, height: 720 }), { width: 1280, height: 720 });
  assert.deepEqual(sourceSize(null), { width: 0, height: 0 });
});

test("壓成 JPEG：先鋪黑底再縮小繪製；太大時逐步降低品質，仍太大就說明原因", async () => {
  const source = { videoWidth: 1280, videoHeight: 720 };
  const canvas = fakeCanvas();
  const result = await encodeThumbnail(source, { createCanvas: () => canvas });
  assert.deepEqual([canvas.width, canvas.height], [640, 360]);
  assert.deepEqual(canvas.calls, [["fillStyle", "#000000"], ["fillRect", 0, 0, 640, 360], ["drawImage", source, 0, 0, 640, 360]]);
  assert.equal(result.width, 640);
  assert.equal(result.height, 360);
  assert.ok(result.bytes instanceof ArrayBuffer);
  assert.deepEqual(canvas.qualities, [0.82], "第一個品質就夠小時不再壓");

  const big = fakeCanvas({ sizes: { 0.82: MAX_THUMBNAIL_BYTES + 1, 0.7: MAX_THUMBNAIL_BYTES + 1, 0.55: 9000 } });
  assert.equal((await encodeThumbnail(source, { createCanvas: () => big })).size, 9000);
  assert.deepEqual(big.qualities, [0.82, 0.7, 0.55]);
  const huge = fakeCanvas({ sizes: { 0.82: 1e9, 0.7: 1e9, 0.55: 1e9, 0.4: 1e9 } });
  await assert.rejects(encodeThumbnail(source, { createCanvas: () => huge }), { code: "TOO_LARGE" });
});

test("沒有畫面時不建立 canvas；瀏覽器不能輸出 JPEG 時丟出 UNSUPPORTED", async () => {
  let created = 0;
  assert.equal(await encodeThumbnail({ videoWidth: 0, videoHeight: 0 }, { createCanvas: () => { created += 1; } }), null);
  assert.equal(created, 0);
  const source = { width: 640, height: 360 };
  for (const createCanvas of [
    () => null, () => fakeCanvas({ context: false }), () => ({ getContext: () => ({}) }),
    () => fakeCanvas({ type: "image/png" }),
    () => Object.assign(fakeCanvas(), { toBlob: (callback) => callback(null) }),
    () => Object.assign(fakeCanvas(), { toBlob: () => { throw new Error("test-only tainted canvas"); } }),
  ]) {
    await assert.rejects(encodeThumbnail(source, { createCanvas }), { code: "UNSUPPORTED" });
  }
});

test("上傳圖片：只收圖片檔、限制檔案大小；優先用 createImageBitmap 並依照片方向轉正，失敗時改用 <img>", async () => {
  await assert.rejects(decodeImageFile({ type: "text/html", size: 10 }), { code: "NOT_IMAGE" });
  await assert.rejects(decodeImageFile({ type: "image/png", size: 0 }), { code: "NOT_IMAGE" });
  await assert.rejects(decodeImageFile({ type: "image/jpeg", size: MAX_UPLOAD_FILE_BYTES + 1 }), { code: "FILE_TOO_LARGE" });
  await assert.rejects(decodeImageFile(null), { code: "NOT_IMAGE" });

  const file = { type: "image/jpeg", size: 2048 };
  const bitmap = { width: 3000, height: 4000, closed: 0, close() { this.closed += 1; } };
  let options;
  const decoded = await decodeImageFile(file, { createBitmap: async (input, settings) => { options = settings; assert.equal(input, file); return bitmap; } });
  assert.equal(decoded.source, bitmap);
  assert.deepEqual(options, { imageOrientation: "from-image" });
  decoded.close();
  assert.equal(bitmap.closed, 1);

  const urls = { created: [], revoked: [], createObjectURL(value) { this.created.push(value); return "blob:test-only"; }, revokeObjectURL(url) { this.revoked.push(url); } };
  const image = { decode: async () => {}, naturalWidth: 800, naturalHeight: 600 };
  const fallback = await decodeImageFile(file, {
    createBitmap: async () => { throw new Error("test-only unsupported"); }, createImage: () => image, urls,
  });
  assert.equal(fallback.source, image);
  assert.equal(image.src, "blob:test-only");
  assert.deepEqual(urls.revoked, []);
  fallback.close();
  assert.deepEqual(urls.revoked, ["blob:test-only"]);

  const broken = { decode: async () => { throw new Error("test-only broken"); } };
  const brokenUrls = { ...urls, revoked: [] };
  await assert.rejects(decodeImageFile(file, { createBitmap: undefined, createImage: () => broken, urls: brokenUrls }),
    { code: "DECODE_FAILED" });
  assert.deepEqual(brokenUrls.revoked, ["blob:test-only"], "讀不到時也釋放 object URL");
});

test("上傳圖片：縮小後重新壓成 JPEG，不論成功或失敗都釋放解碼後的圖片", async () => {
  const file = { type: "image/png", size: 4096 };
  const bitmap = { width: 1600, height: 1600, closed: 0, close() { this.closed += 1; } };
  const canvas = fakeCanvas();
  const result = await encodeImageFile(file, { createBitmap: async () => bitmap, createCanvas: () => canvas });
  assert.deepEqual([result.width, result.height], [360, 360]);
  assert.deepEqual(canvas.calls.slice(0, 2), [["fillStyle", "#000000"], ["fillRect", 0, 0, 360, 360]], "透明 PNG 鋪黑底");
  assert.equal(bitmap.closed, 1);
  const huge = fakeCanvas({ sizes: { 0.82: 1e9, 0.7: 1e9, 0.55: 1e9, 0.4: 1e9 } });
  await assert.rejects(encodeImageFile(file, { createBitmap: async () => bitmap, createCanvas: () => huge }), { code: "TOO_LARGE" });
  assert.equal(bitmap.closed, 2);
  const empty = { width: 0, height: 0, close() {} };
  await assert.rejects(encodeImageFile(file, { createBitmap: async () => empty, createCanvas: () => fakeCanvas() }), { code: "DECODE_FAILED" });
});

// ===== ThumbnailController =====
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((accept, fail) => { resolve = accept; reject = fail; });
  return { promise, resolve, reject };
}

async function settle() {
  for (let index = 0; index < 10; index += 1) await Promise.resolve();
}

function controller({ capture, upload } = {}) {
  const timers = new Map();
  let next = 0;
  const uploads = [];
  const changes = [];
  const frames = [];
  const thumbnails = new ThumbnailController({
    capture: capture || (async () => { const frame = { id: frames.length + 1 }; frames.push(frame); return frame; }),
    upload: upload || (async (image) => { uploads.push(image); return { ok: true }; }),
    onChange: () => changes.push(thumbnails.mode),
    setTimer: (callback, delay) => { const id = ++next; timers.set(id, { callback, delay }); return id; },
    clearTimer: (id) => timers.delete(id),
  });
  const fire = async () => {
    assert.equal(timers.size, 1, "同一時間只有一個計時器");
    const [[id, timer]] = [...timers];
    timers.delete(id);
    timer.callback();
    await settle();
    return timer.delay;
  };
  return { thumbnails, timers, uploads, changes, frames, fire };
}

test("自動模式：開播後約 1.5 秒抓第一張，之後每 30 秒一次；沒有畫面時較快重試；上傳失敗也繼續", async () => {
  let failNext = false;
  let empty = false;
  const uploads = [];
  const f = controller({
    capture: async () => (empty ? null : { id: uploads.length + 1 }),
    upload: async (image) => {
      if (failNext) throw Object.assign(new Error("縮圖更新太頻繁，請稍候再試。"), { code: "RATE_LIMITED" });
      uploads.push(image);
    },
  });
  const { thumbnails, timers } = f;
  assert.equal(thumbnails.note, IDLE_NOTE);
  thumbnails.start();
  assert.equal(thumbnails.active, true);
  assert.equal(thumbnails.mode, AUTO_MODE);
  assert.equal(thumbnails.note, MODE_NOTES[AUTO_MODE]);
  assert.equal([...timers.values()][0].delay, RETRY_DELAY_MS);
  assert.equal(await f.fire(), RETRY_DELAY_MS);
  assert.deepEqual(uploads, [{ id: 1 }]);
  assert.deepEqual(thumbnails.current, { id: 1 });
  assert.equal(thumbnails.message, "首頁縮圖已更新。");
  assert.equal([...timers.values()][0].delay, AUTO_INTERVAL_MS);
  empty = true;
  await f.fire();
  assert.equal(uploads.length, 1, "沒有畫面時不上傳");
  assert.equal([...timers.values()][0].delay, RETRY_DELAY_MS, "較快重試");
  empty = false;
  failNext = true;
  await f.fire();
  assert.equal(thumbnails.message, "縮圖更新太頻繁，請稍候再試。");
  assert.deepEqual(thumbnails.current, { id: 1 }, "失敗時保留上一張");
  assert.equal([...timers.values()][0].delay, AUTO_INTERVAL_MS, "失敗後照常排下一次");
});

test("固定畫面：立即抓一張並停止自動更新；改回自動時立即抓一張並恢復每 30 秒", async () => {
  const f = controller();
  const { thumbnails, timers, uploads } = f;
  thumbnails.start();
  await thumbnails.fixCurrentFrame();
  assert.equal(thumbnails.mode, FIXED_MODE);
  assert.equal(timers.size, 0, "固定後沒有自動計時器");
  assert.deepEqual(uploads, [{ id: 1 }]);
  assert.equal(thumbnails.message, "已固定成目前的直播畫面。");
  assert.equal(thumbnails.note, MODE_NOTES[FIXED_MODE]);
  await thumbnails.fixCurrentFrame();
  assert.deepEqual(uploads, [{ id: 1 }, { id: 2 }], "再按一次換成新的畫面");
  await thumbnails.useAuto();
  assert.equal(thumbnails.mode, AUTO_MODE);
  assert.deepEqual(uploads.at(-1), { id: 3 });
  assert.equal([...timers.values()][0].delay, AUTO_INTERVAL_MS);
});

test("固定畫面沒有可用畫面時說明原因（例如延遲測試進行中），不上傳", async () => {
  const f = controller({ capture: async () => null });
  f.thumbnails.start();
  await f.thumbnails.fixCurrentFrame();
  assert.equal(f.uploads.length, 0);
  assert.match(f.thumbnails.message, /目前沒有可用的直播畫面/);
  assert.equal(f.timers.size, 0);
});

test("較舊的操作在送出前發現已被取代就丟棄：自動抓圖途中按固定畫面，只送固定的那一張", async () => {
  const slow = deferred();
  let calls = 0;
  const f = controller({ capture: async () => (++calls === 1 ? slow.promise : { id: "fixed" }) });
  f.thumbnails.start();
  const [[id, timer]] = [...f.timers];
  f.timers.delete(id);
  timer.callback();
  await settle();
  await f.thumbnails.fixCurrentFrame();
  slow.resolve({ id: "auto-late" });
  await settle();
  assert.deepEqual(f.uploads, [{ id: "fixed" }]);
  assert.equal(f.thumbnails.mode, FIXED_MODE);
  assert.equal(f.timers.size, 0, "被取代的自動抓圖不會再排計時器");
});

test("上傳圖片：處理好才切換模式並停止自動更新；讀不到時維持原本的模式；處理中再選圖不會同時處理兩張", async () => {
  const f = controller();
  const { thumbnails, timers, uploads } = f;
  thumbnails.start();
  await thumbnails.useImage(async () => { throw Object.assign(new Error("請選擇圖片檔（例如 JPEG、PNG、WebP）。"), { code: "NOT_IMAGE" }); });
  assert.equal(thumbnails.mode, AUTO_MODE, "讀不到時維持自動");
  assert.equal(thumbnails.message, "請選擇圖片檔（例如 JPEG、PNG、WebP）。");
  assert.equal(timers.size, 1, "自動計時器照常");
  const pending = deferred();
  const first = thumbnails.useImage(() => pending.promise);
  assert.equal(thumbnails.preparing, true);
  assert.equal(thumbnails.message, "正在縮小並重新壓縮圖片…");
  let secondCalled = false;
  await thumbnails.useImage(async () => { secondCalled = true; return { id: "second" }; });
  assert.equal(secondCalled, false, "處理中不接受第二張");
  pending.resolve({ id: "cover" });
  await first;
  assert.equal(thumbnails.preparing, false);
  assert.equal(thumbnails.mode, UPLOAD_MODE);
  assert.deepEqual(uploads, [{ id: "cover" }]);
  assert.deepEqual(thumbnails.current, { id: "cover" });
  assert.equal(thumbnails.message, "已換成你上傳的圖片。");
  assert.equal(thumbnails.note, MODE_NOTES[UPLOAD_MODE]);
  assert.equal(timers.size, 0);
});

test("圖片處理期間改按固定畫面或停播：這張圖直接放棄", async () => {
  const f = controller();
  f.thumbnails.start();
  const pending = deferred();
  const upload = f.thumbnails.useImage(() => pending.promise);
  await f.thumbnails.fixCurrentFrame();
  pending.resolve({ id: "late-cover" });
  await upload;
  assert.deepEqual(f.uploads, [{ id: 1 }]);
  assert.equal(f.thumbnails.mode, FIXED_MODE);

  const g = controller();
  g.thumbnails.start();
  const later = deferred();
  const stopped = g.thumbnails.useImage(() => later.promise);
  g.thumbnails.stop();
  later.resolve({ id: "after-stop" });
  await stopped;
  assert.deepEqual(g.uploads, []);
  assert.equal(g.thumbnails.preparing, false);
});

test("停播：取消計時器與進行中的操作，回到自動、清掉預覽；停播後的操作一律忽略", async () => {
  const slow = deferred();
  const f = controller({ capture: () => slow.promise });
  const { thumbnails, timers, uploads } = f;
  thumbnails.start();
  const pending = thumbnails.fixCurrentFrame();
  thumbnails.current = { id: "shown" };
  thumbnails.stop();
  slow.resolve({ id: "late" });
  await pending;
  assert.deepEqual(uploads, []);
  assert.equal(timers.size, 0);
  assert.equal(thumbnails.active, false);
  assert.equal(thumbnails.mode, AUTO_MODE);
  assert.equal(thumbnails.current, null);
  assert.equal(thumbnails.message, "");
  assert.equal(thumbnails.note, IDLE_NOTE);
  await thumbnails.fixCurrentFrame();
  await thumbnails.useAuto();
  await thumbnails.useImage(async () => ({ id: "x" }));
  assert.equal(thumbnails.mode, AUTO_MODE);
  assert.deepEqual(uploads, []);
  assert.equal(timers.size, 0);
});
