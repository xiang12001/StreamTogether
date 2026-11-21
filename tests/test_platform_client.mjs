/** 主題控制器：使用隔離 VM 與假 DOM，不操作瀏覽器、帳號或實際儲存。 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = await readFile(new URL("../static/js/platform.js", import.meta.url), "utf8");

function harness({ stored = null, dark = true, blocked = false, legacy = false, mainId = "watch-page", images = [] } = {}) {
  const events = {}, systemEvents = {}, buttonEvents = {}, attributes = {}, writes = [];
  const root = { dataset: {} };
  const main = {
    id: mainId,
    hasAttribute: () => false,
    setAttribute: (name, value) => { attributes[`main-${name}`] = value; },
  };
  const button = {
    hidden: true,
    textContent: "",
    setAttribute: (name, value) => { attributes[name] = value; },
    addEventListener: (name, handler) => { buttonEvents[name] = handler; },
  };
  const skip = { setAttribute: (name, value) => { attributes[`skip-${name}`] = value; } };
  const system = { matches: dark };
  if (legacy) system.addListener = (handler) => { systemEvents.change = handler; };
  else system.addEventListener = (name, handler) => { systemEvents[name] = handler; };
  const localStorage = {
    getItem() { if (blocked) throw new Error("test storage disabled"); return stored; },
    setItem(name, value) { if (blocked) throw new Error("test storage disabled"); writes.push([name, value]); },
  };
  const window = {
    localStorage,
    matchMedia: () => system,
    addEventListener: (name, handler) => { events[name] = handler; },
  };
  const imageListeners = new Map();
  const document = {
    documentElement: root,
    querySelectorAll: (selector) => selector === "img[data-channel-image]" ? images : [],
    addEventListener(name, handler, capture) {
      assert.equal(capture, true, "圖片事件不冒泡，必須使用 capture");
      if (!imageListeners.has(name)) imageListeners.set(name, new Set());
      imageListeners.get(name).add(handler);
    },
    dispatch(name, target) { for (const handler of [...(imageListeners.get(name) || [])]) handler({ target }); },
    listenerCount(name) { return imageListeners.get(name)?.size || 0; },
    getElementById: (id) => id === "theme-toggle" ? button : id === "skip-navigation" ? skip : null,
    querySelector: () => main,
  };
  const initialize = () => runInNewContext(source, { window, document });
  initialize();
  return { root, button, attributes, writes, events, buttonEvents, system, systemEvents, main, document, images, initialize };
}

test("主題依系統初始化，切換更新可存取名稱並保存合法值", () => {
  const page = harness();
  assert.equal(page.root.dataset.theme, "dark");
  assert.equal(page.button.hidden, false);
  assert.equal(page.attributes["aria-pressed"], "true");
  assert.equal(page.attributes["aria-label"], "切換為淺色模式");
  assert.equal(page.attributes["skip-href"], "#watch-page");
  page.buttonEvents.click();
  assert.equal(page.root.dataset.theme, "light");
  assert.equal(page.attributes["aria-pressed"], "false");
  assert.equal(page.attributes["aria-label"], "切換為深色模式");
  assert.deepEqual(page.writes, [["streamtogether.theme", "light"]]);
});

test("已保存的使用者選擇優先於系統主題變更", () => {
  const page = harness({ stored: "dark", dark: false });
  assert.equal(page.root.dataset.theme, "dark");
  page.systemEvents.change();
  assert.equal(page.root.dataset.theme, "dark");
});

test("非法儲存字串不寫入 DOM，未指定偏好時追蹤系統主題", () => {
  const page = harness({ stored: '<img src=x onerror="alert(1)">', dark: false });
  assert.equal(page.root.dataset.theme, "light");
  assert.equal(page.button.textContent, "☾ 深色");
  page.system.matches = true;
  page.systemEvents.change();
  assert.equal(page.root.dataset.theme, "dark");
});

test("儲存被停用或拋出例外仍能在本頁切換", () => {
  const page = harness({ blocked: true });
  page.buttonEvents.click();
  assert.equal(page.root.dataset.theme, "light");
  assert.deepEqual(page.writes, []);
});

test("只同步主題儲存鍵；跨分頁清除或非法值恢復系統主題", () => {
  const page = harness();
  page.events.storage({ key: "unrelated", newValue: "light" });
  assert.equal(page.root.dataset.theme, "dark");
  page.events.storage({ key: "streamtogether.theme", newValue: "light" });
  assert.equal(page.root.dataset.theme, "light");
  page.events.storage({ key: "streamtogether.theme", newValue: null });
  assert.equal(page.root.dataset.theme, "dark");
  page.events.storage({ key: "streamtogether.theme", newValue: "invalid" });
  assert.equal(page.root.dataset.theme, "dark");
  page.events.storage({ key: "streamtogether.theme", newValue: "light" });
  page.events.storage({ key: null, newValue: null });
  assert.equal(page.root.dataset.theme, "dark");
});

test("舊 Safari 使用 addListener，略過導覽保留播放器 id 或建立可聚焦主內容", () => {
  const page = harness({ legacy: true, dark: false, mainId: "" });
  assert.equal(page.main.id, "main-content");
  assert.equal(page.attributes["skip-href"], "#main-content");
  assert.equal(page.attributes["main-tabindex"], "-1");
  page.system.matches = true;
  page.systemEvents.change();
  assert.equal(page.root.dataset.theme, "dark");
});

function channelImage({ complete = false, naturalWidth = 0, marked = true } = {}) {
  const placeholder = { attributes: { "aria-hidden": "true" },
    setAttribute(name, value) { this.attributes[name] = value; } };
  let sourceWrites = 0;
  const image = { complete, naturalWidth, hidden: false, alt: "測試頻道的頭像", width: 80, height: 80,
    matches: (selector) => marked && selector === "img[data-channel-image]",
    parentElement: { querySelector: (selector) => selector === ".channel-image-fallback" ? placeholder : null },
    get src() { return "/channels/ch-safe/media/avatar"; },
    set src(_) { sourceWrites++; throw new Error("圖片備援不得更換來源或重試請求"); },
  };
  return { image, placeholder, get sourceWrites() { return sourceWrites; } };
}

test("正常 SSR 頭像保留 alt、尺寸及來源，文字備援不重複朗讀", () => {
  const item = channelImage({ complete: true, naturalWidth: 80 });
  harness({ images: [item.image] });
  assert.equal(item.image.hidden, false);
  assert.equal(item.placeholder.attributes["aria-hidden"], "true");
  assert.equal(item.image.alt, "測試頻道的頭像");
  assert.deepEqual([item.image.width, item.image.height], [80, 80]);
  assert.equal(item.sourceWrites, 0);
});

test("圖片 404 與解碼失敗顯示預設 DOM，重複錯誤不產生備援請求循環", () => {
  for (const reason of ["404", "decode"]) {
    const item = channelImage();
    const page = harness({ images: [item.image] });
    page.document.dispatch("error", item.image);
    page.document.dispatch("error", item.image);
    assert.equal(item.image.hidden, true, reason);
    assert.equal(item.placeholder.attributes["aria-hidden"], "false", reason);
    page.document.dispatch("error", item.placeholder);
    assert.equal(item.sourceWrites, 0);
    assert.equal("src" in item.placeholder, false, "占位本身不依賴另一張圖片");
  }
});

test("SSR 在 defer 程式執行前已載入失敗也會由 complete/naturalWidth 偵測", () => {
  const item = channelImage({ complete: true, naturalWidth: 0 });
  harness({ images: [item.image] });
  assert.equal(item.image.hidden, true);
  assert.equal(item.placeholder.attributes["aria-hidden"], "false");
  assert.equal(item.sourceWrites, 0);
});

test("延後插入的圖片事件仍由同一組 capture listeners 處理", () => {
  const page = harness();
  const item = channelImage();
  page.images.push(item.image);
  page.document.dispatch("error", item.image);
  assert.equal(item.image.hidden, true);
  assert.equal(item.placeholder.attributes["aria-hidden"], "false");
  item.image.naturalWidth = 80;
  page.document.dispatch("load", item.image);
  assert.equal(item.image.hidden, false);
  assert.equal(item.placeholder.attributes["aria-hidden"], "true");
});

test("重複初始化不累加圖片 listeners，不干涉未標記的播放器預覽", () => {
  const item = channelImage({ complete: true, naturalWidth: 0 });
  const other = channelImage({ marked: false });
  const page = harness({ images: [item.image] });
  page.initialize();
  page.initialize();
  assert.equal(page.document.listenerCount("error"), 1);
  assert.equal(page.document.listenerCount("load"), 1);
  assert.equal(item.image.hidden, true);
  page.document.dispatch("error", other.image);
  assert.equal(other.image.hidden, false);
  assert.equal(other.placeholder.attributes["aria-hidden"], "true");
  assert.equal(item.sourceWrites, 0);
});
