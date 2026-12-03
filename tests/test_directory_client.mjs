/** 頻道目錄與直播中儲存表單：假 DOM／網路，只測安全輸出及生命週期。 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { channelPath, DirectoryController, initializeDirectory, renderChannelCard } from "../static/js/directory.js";

const origin = "https://stream.test";
const settingsSource = await readFile(new URL("../static/js/channel-settings.js", import.meta.url), "utf8");
const sample = (extra = {}) => ({ slug: "ch-safe", display_name: "測試頻道", host_name: "測試主播",
  title: "一起測試", category: "technology", viewers: 3, tags: [], live: true, ...extra });
const response = (payload, { ok = true, type = "application/json; charset=utf-8" } = {}) => ({
  ok, headers: { get: () => type }, json: async () => payload,
});
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const turn = () => new Promise((resolve) => setImmediate(resolve));

function element(tag = "div") {
  return {
    tag, children: [], className: "", textContent: "", hidden: false, attributes: {}, events: {},
    set innerHTML(_) { throw new Error("不允許將使用者內容當作 HTML"); },
    setAttribute(name, value) { this.attributes[name] = value; },
    appendChild(child) { this.children.push(child); return child; },
    replaceChildren(...children) { this.children = children; },
    addEventListener(name, handler) { this.events[name] = handler; },
  };
}

function nodes(node) { return [node, ...node.children.flatMap(nodes)]; }
function byClass(node, className) { return nodes(node).find((item) => item.className.split(" ").includes(className)); }

function directoryDocument() {
  const ids = Object.fromEntries(["directory-status", "directory-grid", "directory-empty", "directory-pagination"].map((id) => [id, element()]));
  const document = { visibilityState: "visible", createElement: element, getElementById: (id) => ids[id] };
  return { ids, document };
}

function directory(fetcher, search = "") {
  const { ids, document } = directoryDocument();
  const timers = new Map(), canceled = [];
  let sequence = 0;
  const options = { document, location: { origin, search }, fetcher,
    schedule(callback, delay) { const id = ++sequence; timers.set(id, { callback, delay }); return id; },
    cancel(id) { canceled.push(id); timers.delete(id); },
  };
  const controller = new DirectoryController(options);
  return { ids, document, controller, timers, canceled, options,
    fire() { const [id, timer] = timers.entries().next().value; timers.delete(id); timer.callback(); },
  };
}

test("固定頻道路徑只允許安全 slug，拒絕編碼繞過與任意網址", () => {
  assert.equal(channelPath("ch-safe-123"), "/channels/ch-safe-123");
  for (const slug of ["x", "CH-safe", "中文頻道", "with space", "ch/a", "ch%2Fa", "ch?room=other", "ch#other",
    "//evil.test", "https://evil.test", "<script>", "a".repeat(49), null, 42]) {
    assert.equal(channelPath(slug), null, String(slug));
    assert.equal(renderChannelCard({ createElement: element }, sample({ slug }), origin), null);
  }
});

test("直播卡片將惡意標題、名稱與標籤當文字，最多顯示五個標籤", () => {
  const attack = '<img src=x onerror="alert(1)">';
  const card = renderChannelCard({ createElement: element }, sample({ title: attack, display_name: attack,
    host_name: "<script>bad()</script>", tags: [attack, "二", "三", "四", "五", "六"], url: "javascript:bad()" }), origin);
  assert.equal(card.href, "/channels/ch-safe");
  assert.equal(byClass(card, "channel-card-title").textContent, attack);
  assert.equal(byClass(card, "channel-name").textContent, `${attack} · <script>bad()</script>`);
  assert.equal(byClass(card, "channel-tags").children.length, 5);
  assert.equal(byClass(card, "channel-tags").children[0].textContent, `#${attack}`);
  assert.equal(nodes(card).filter((item) => item.tag === "script" || item.tag === "img").length, 0);
});

test("縮圖只能來自同來源、同頻道與有效版本，圖片錯誤保留安全備援", () => {
  const document = { createElement: element };
  const good = `/api/live/thumbnail?v=valid_version-1&channel=ch-safe`;
  const card = renderChannelCard(document, sample({ thumbnail_url: origin + good }), origin);
  const image = nodes(card).find((item) => item.tag === "img");
  assert.equal(image.src, good);
  assert.equal(image.loading, "lazy");
  image.events.error();
  assert.equal(image.hidden, true);
  assert.equal(byClass(card, "channel-card-initial").textContent, "測");
  for (const url of ["https://evil.test" + good, "//evil.test" + good, "javascript:alert(1)",
    "/api/live/thumbnail?v=valid&channel=ch-other", "/api/live/thumbnail?channel=ch-safe",
    "/api/live/thumbnail?v=%3Cscript%3E&channel=ch-safe", "/elsewhere?v=valid&channel=ch-safe"]) {
    assert.equal(nodes(renderChannelCard(document, sample({ thumbnail_url: url }), origin)).some((item) => item.tag === "img"), false, url);
  }
});

test("觀看人數只顯示非負整數，分類不明時有預設文字", () => {
  for (const viewers of [-1, 1.5, NaN, Infinity, "12", null]) {
    const card = renderChannelCard({ createElement: element }, sample({ viewers, category: "unknown" }), origin);
    assert.equal(byClass(card, "muted").textContent, "其他 · 0 人觀看");
  }
  const card = renderChannelCard({ createElement: element }, sample({ viewers: 12, following: true }), origin);
  assert.equal(byClass(card, "muted").textContent, "科技 · 12 人觀看 · 已追蹤");
});

test("目錄的預設函式透過 globalThis 執行，並維持 15 秒輪詢", async () => {
  const { fetch, setTimeout, clearTimeout } = globalThis;
  const { ids, document } = directoryDocument();
  const location = { origin, search: "?q=test" };
  const timers = new Map();
  const canceled = [];
  const requests = [];
  let sequence = 0;

  try {
    globalThis.fetch = async function (url) {
      assert.equal(this, globalThis, "fetch receiver");
      requests.push(url);
      return response({ items: [sample()], total: 1, page: 1, pages: 1 });
    };
    globalThis.setTimeout = function (callback, delay) {
      assert.equal(this, globalThis, "setTimeout receiver");
      assert.equal(delay, 15000);
      const id = ++sequence;
      timers.set(id, callback);
      return id;
    };
    globalThis.clearTimeout = function (id) {
      assert.equal(this, globalThis, "clearTimeout receiver");
      canceled.push(id);
      timers.delete(id);
    };

    const controller = new DirectoryController({ document, location });
    controller.start();
    assert.deepEqual([...timers.keys()], [1]);
    assert.deepEqual(requests, []);

    controller.queue();
    assert.equal(canceled.at(-1), 1);
    assert.deepEqual([...timers.keys()], [2]);

    const refresh = timers.get(2);
    timers.delete(2);
    refresh();
    await turn();
    assert.deepEqual(requests, ["/api/channels?q=test"]);
    assert.equal(ids["directory-grid"].children[0].href, "/channels/ch-safe");
    assert.deepEqual([...timers.keys()], [3]);

    controller.stop();
    assert.equal(canceled.at(-1), 3);
    assert.equal(timers.size, 0);
  } finally {
    globalThis.fetch = fetch;
    globalThis.setTimeout = setTimeout;
    globalThis.clearTimeout = clearTimeout;
  }
});

test("目錄重複 start 與並行 refresh 不會重複抓取", async () => {
  const waiting = deferred(), requests = [];
  const page = directory((url, options) => { requests.push({ url, options }); return waiting.promise; }, "?q=test");
  page.controller.start();
  page.controller.start();
  assert.equal(page.timers.size, 1);
  const first = page.controller.refresh();
  await page.controller.refresh();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "/api/channels?q=test");
  assert.equal(requests[0].options.credentials, "same-origin");
  assert.equal(requests[0].options.cache, "no-store");
  waiting.resolve(response({ items: [], total: 0, page: 1, pages: 1 }));
  await first;
  assert.equal(page.timers.size, 1);
  page.controller.stop();
});

test("停止目錄會 abort 並清除計時器，較晚的回應不改動原卡片", async () => {
  const waiting = deferred();
  let signal;
  const page = directory((_url, options) => { signal = options.signal; return waiting.promise; });
  const old = element("a");
  page.ids["directory-grid"].children = [old];
  page.ids["directory-status"].textContent = "原狀態";
  page.controller.start();
  const job = page.controller.refresh();
  page.controller.stop();
  assert.equal(signal.aborted, true);
  assert.equal(page.timers.size, 0);
  waiting.resolve(response({ items: [sample()], total: 1, page: 1, pages: 1 }));
  await job;
  assert.deepEqual(page.ids["directory-grid"].children, [old]);
  assert.equal(page.ids["directory-status"].textContent, "原狀態");
  assert.equal(page.timers.size, 0);
});

test("目錄失敗保留已有卡片，顯示錯誤後依計時器重試", async () => {
  let calls = 0;
  const page = directory(async () => { if (++calls === 1) throw new Error("test network failure");
    return response({ items: [sample()], total: 1, page: 1, pages: 1 }); });
  const old = element("a");
  page.ids["directory-grid"].children = [old];
  page.controller.start();
  await page.controller.refresh();
  assert.deepEqual(page.ids["directory-grid"].children, [old]);
  assert.match(page.ids["directory-status"].textContent, /稍後會重試/);
  assert.equal(page.timers.size, 1);
  page.fire();
  await turn();
  assert.equal(calls, 2);
  assert.equal(page.ids["directory-grid"].children[0].href, "/channels/ch-safe");
  page.controller.stop();
});

test("更新目錄最多產生24張卡，分頁連結保留中文搜尋、分類與排序", async () => {
  const search = "?q=%E4%B8%AD%E6%96%87%20%E6%B8%AC%E8%A9%A6&category=technology&view=following&sort=viewers&page=2";
  const page = directory(async () => response({ items: Array.from({ length: 30 }, (_, n) => sample({ slug: `ch-room-${n}` })), total: 70, page: 2, pages: 3 }), search);
  page.controller.start();
  await page.controller.refresh();
  assert.equal(page.ids["directory-grid"].children.length, 24);
  assert.equal(page.ids["directory-empty"].hidden, true);
  const links = page.ids["directory-pagination"].children.filter((node) => node.tag === "a");
  assert.equal(links.length, 2);
  for (const [index, link] of links.entries()) {
    const url = new URL(link.href, origin);
    assert.equal(url.pathname, "/");
    assert.equal(url.searchParams.get("q"), "中文 測試");
    assert.equal(url.searchParams.get("category"), "technology");
    assert.equal(url.searchParams.get("view"), "following");
    assert.equal(url.searchParams.get("sort"), "viewers");
    assert.equal(url.searchParams.get("page"), index === 0 ? "1" : "3");
  }
  page.controller.stop();
});

test("沒有頻道時顯示空狀態，格式錯誤的回應不覆蓋有效卡片", async () => {
  const payloads = [{ items: [], total: 0, page: 1, pages: 1 }, { items: [sample()], total: -1 }];
  const page = directory(async () => response(payloads.shift()));
  page.controller.start();
  await page.controller.refresh();
  assert.equal(page.ids["directory-empty"].hidden, false);
  assert.deepEqual(page.ids["directory-grid"].children, []);
  assert.match(page.ids["directory-status"].textContent, /共 0 個頻道/);
  const old = element("a");
  page.ids["directory-grid"].children = [old];
  await page.controller.refresh();
  assert.deepEqual(page.ids["directory-grid"].children, [old]);
  page.controller.stop();
});

// 計數真實的註冊／移除行為，不能用單一 handler 欄位掩蓋重複監聽。
function eventTarget(target = {}) {
  const listeners = new Map();
  return Object.assign(target, {
    addEventListener(name, handler) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(handler);
    },
    removeEventListener(name, handler) { listeners.get(name)?.delete(handler); },
    dispatch(name, event = {}) { for (const handler of [...(listeners.get(name) || [])]) handler(event); },
    listenerCount(name) { return listeners.get(name)?.size || 0; },
  });
}

function directoryPage({ visibility = "visible", fetcher = async () => response({ items: [], total: 0, page: 1, pages: 1 }), search = "" } = {}) {
  const page = directory(fetcher, search);
  eventTarget(page.document);
  page.document.visibilityState = visibility;
  // 刻意不與 visibilityState 同步，確認正式程式使用標準的狀態值。
  page.document.hidden = false;
  const window = eventTarget({ location: page.options.location });
  return { ...page, window,
    initialize: () => initializeDirectory({ ...page.options, window }),
    visibility(value) { page.document.visibilityState = value; page.document.dispatch("visibilitychange"); },
  };
}

test("目錄初始 visible 只排一個輪詢，初始 hidden 不啟動任何請求", async () => {
  let calls = 0;
  const visible = directoryPage({ fetcher: async () => { calls++; return response({ items: [], total: 0, page: 1, pages: 1 }); } });
  const first = visible.initialize();
  assert.equal(visible.timers.size, 1);
  assert.equal(calls, 0, "保留伺服器初始卡片，第一次由輪詢更新");
  visible.fire();
  await turn();
  assert.equal(calls, 1);
  assert.equal(visible.timers.size, 1);
  first.dispose();
  assert.equal(visible.timers.size, 0);

  const hidden = directoryPage({ visibility: "hidden", fetcher: async () => { calls++; return response({ items: [], total: 0, page: 1, pages: 1 }); } });
  const second = hidden.initialize();
  assert.equal(hidden.timers.size, 0);
  await second.controller.refresh();
  assert.equal(calls, 1);
  hidden.visibility("visible");
  await turn();
  assert.equal(calls, 2);
  assert.equal(hidden.timers.size, 1);
  second.dispose();
});

test("目錄反覆初始化、快速前背景切換不累積 timer、請求或 listeners", async () => {
  const jobs = [], requests = [];
  const page = directoryPage({ fetcher: (_url, options) => {
    const job = deferred(); jobs.push(job); requests.push(options.signal); return job.promise;
  } });
  const instance = page.initialize();
  assert.equal(page.initialize(), instance);
  assert.equal(page.initialize(), instance);
  assert.equal(page.document.listenerCount("visibilitychange"), 1);
  assert.equal(page.window.listenerCount("pagehide"), 1);
  assert.equal(page.window.listenerCount("pageshow"), 1);
  assert.equal(page.timers.size, 1);
  for (let index = 0; index < 10; index++) {
    page.visibility("hidden");
    assert.equal(page.timers.size, 0);
    assert.equal(requests.filter((signal) => !signal.aborted).length, 0);
    page.visibility("visible");
    page.visibility("visible");
    assert.equal(requests.length, index + 1);
    assert.equal(requests.filter((signal) => !signal.aborted).length, 1);
    assert.equal(page.timers.size, 0, "請求進行中不另排輪詢");
  }
  assert.equal(page.document.listenerCount("visibilitychange"), 1);
  instance.dispose();
  for (const job of jobs) job.resolve(response({ items: [], total: 0, page: 1, pages: 1 }));
  await turn();
  assert.equal(page.timers.size, 0);
  assert.equal(requests.filter((signal) => !signal.aborted).length, 0);
  assert.equal(page.document.listenerCount("visibilitychange"), 0);
  assert.equal(page.window.listenerCount("pagehide"), 0);
  assert.equal(page.window.listenerCount("pageshow"), 0);
});

test("目錄完整離頁會移除所有生命週期 listeners，遲到事件不重啟", async () => {
  let calls = 0;
  const page = directoryPage({ fetcher: async () => { calls++; return response({ items: [], total: 0, page: 1, pages: 1 }); } });
  const instance = page.initialize();
  page.window.dispatch("pagehide", { persisted: false });
  assert.equal(page.timers.size, 0);
  assert.equal(page.document.listenerCount("visibilitychange"), 0);
  assert.equal(page.window.listenerCount("pagehide"), 0);
  assert.equal(page.window.listenerCount("pageshow"), 0);
  page.visibility("visible");
  page.window.dispatch("pageshow", { persisted: true });
  await turn();
  assert.equal(calls, 0);
  assert.equal(page.timers.size, 0);
  instance.dispose();
});

test("目錄 BFCache 僅保留單一恢復入口，隱藏還原不輪詢、可見還原只更新一次", async () => {
  let calls = 0;
  const page = directoryPage({ fetcher: async () => { calls++; return response({ items: [], total: 0, page: 1, pages: 1 }); } });
  const instance = page.initialize();
  for (const visibility of ["hidden", "visible", "visible"]) {
    page.window.dispatch("pagehide", { persisted: true });
    assert.equal(page.timers.size, 0);
    assert.equal(page.document.listenerCount("visibilitychange"), 0);
    assert.equal(page.window.listenerCount("pagehide"), 0);
    assert.equal(page.window.listenerCount("pageshow"), 1);
    page.document.visibilityState = visibility;
    const before = calls;
    page.window.dispatch("pageshow", { persisted: true });
    page.window.dispatch("pageshow", { persisted: true });
    await turn();
    assert.equal(calls, before + (visibility === "visible" ? 1 : 0));
    assert.equal(page.timers.size, visibility === "visible" ? 1 : 0);
    assert.equal(page.document.listenerCount("visibilitychange"), 1);
    assert.equal(page.window.listenerCount("pagehide"), 1);
    assert.equal(page.window.listenerCount("pageshow"), 1);
    assert.equal(page.initialize(), instance);
  }
  page.window.dispatch("pagehide", { persisted: false });
  assert.equal(page.window.listenerCount("pageshow"), 0);
});

test("停止後重新啟動的舊 fetch 錯誤不覆蓋新狀態或干擾新請求", async () => {
  const old = deferred(), current = deferred();
  let count = 0;
  const page = directory(() => (++count === 1 ? old.promise : current.promise));
  page.controller.start();
  const oldJob = page.controller.refresh();
  page.controller.stop();
  page.controller.start();
  const newJob = page.controller.refresh();
  const newRequest = page.controller.pending;
  page.ids["directory-status"].textContent = "新請求處理中";
  old.reject(new Error("遲到的舊網路錯誤"));
  await oldJob;
  assert.equal(page.controller.pending, newRequest);
  assert.equal(page.timers.size, 0);
  assert.equal(page.ids["directory-status"].textContent, "新請求處理中");
  current.resolve(response({ items: [sample({ slug: "ch-new" })], total: 1, page: 1, pages: 1 }));
  await newJob;
  assert.equal(page.ids["directory-grid"].children[0].href, "/channels/ch-new");
  assert.equal(page.timers.size, 1);
  page.controller.stop();
});

test("舊 response 的延遲 JSON 不覆寫新卡片、分頁或替換新 timer", async () => {
  const json = deferred();
  let count = 0;
  const page = directory(async () => ++count === 1
    ? { ok: true, json: () => json.promise }
    : response({ items: [sample({ slug: "ch-new" })], total: 1, page: 2, pages: 3 }), "?q=中文&category=music&sort=name&view=all&page=2");
  page.controller.start();
  const oldJob = page.controller.refresh();
  await turn();
  page.controller.stop();
  page.controller.start();
  await page.controller.refresh();
  const timerIds = [...page.timers.keys()];
  const pagination = page.ids["directory-pagination"].children;
  json.resolve({ items: [sample({ slug: "ch-old" })], total: 99, page: 1, pages: 9 });
  await oldJob;
  assert.equal(page.ids["directory-grid"].children[0].href, "/channels/ch-new");
  // 目錄狀態拿掉了「每頁最多 24 個」（PREMIUM-PLAYER.md）；仍是新 response 的 1 個，不是舊 response 的 99 個。
  assert.equal(page.ids["directory-status"].textContent, "共 1 個頻道");
  assert.equal(page.ids["directory-pagination"].children, pagination);
  assert.deepEqual([...page.timers.keys()], timerIds);
  const previous = new URL(pagination[0].href, origin);
  assert.equal(previous.searchParams.get("q"), "中文");
  assert.equal(previous.searchParams.get("category"), "music");
  assert.equal(previous.searchParams.get("sort"), "name");
  assert.equal(previous.searchParams.get("view"), "all");
  page.controller.stop();
});

function settings(fetcher) {
  const handlers = {}, windowEvents = {}, requests = [];
  const status = { textContent: "", dataset: {}, set innerHTML(_) { throw new Error("不得插入 HTML"); } };
  const button = { disabled: false };
  const form = {
    action: `${origin}/settings/channel`,
    fields: { csrf_token: "test-only-csrf", slug: "ch-safe", display_name: "新的頻道名稱" },
    querySelector: (selector) => selector === ".channel-save-status" ? status : button,
    addEventListener: (name, handler) => { handlers[name] = handler; },
    submit() { throw new Error("儲存不得導覽頁面"); },
  };
  class FormData {
    constructor(target) { this.target = target; this.entries = new Map(Object.entries(target.fields)); }
    get(name) { return this.entries.get(name); }
  }
  const location = {};
  Object.defineProperty(location, "href", { set() { throw new Error("儲存不得導覽頁面"); } });
  runInNewContext(settingsSource, {
    AbortController, FormData,
    document: { querySelectorAll: () => [form] },
    window: { location, addEventListener: (name, handler) => { windowEvents[name] = handler; } },
    fetch: (url, options) => { requests.push({ url, options }); return fetcher(url, options); },
  });
  let prevented = 0;
  return { form, status, button, requests, windowEvents,
    submit: () => handlers.submit({ preventDefault() { prevented++; } }),
    get prevented() { return prevented; },
  };
}

test("直播中儲存使用FormData與CSRF、JSON Accept且阻擋重複提交，不導覽", async () => {
  const waiting = deferred();
  const page = settings(() => waiting.promise);
  const job = page.submit();
  assert.equal(page.button.disabled, true);
  await page.submit();
  assert.equal(page.requests.length, 1);
  assert.equal(page.prevented, 2);
  const { url, options } = page.requests[0];
  assert.equal(url, page.form.action);
  assert.equal(options.method, "POST");
  assert.equal(options.body.target, page.form);
  assert.equal(options.body.get("csrf_token"), "test-only-csrf");
  assert.equal(options.body.get("slug"), "ch-safe");
  assert.equal(options.headers.Accept, "application/json");
  assert.equal(options.credentials, "same-origin");
  waiting.resolve(response({ ok: true }));
  await job;
  assert.match(page.status.textContent, /直播連線保持中/);
  assert.equal(page.status.dataset.error, "false");
  assert.equal(page.button.disabled, false);
});

test("儲存失敗訊息只寫文字，非JSON回應提供可重試提示", async () => {
  const attack = '<img src=x onerror="alert(1)">';
  const page = settings(async () => response({ ok: false, error: attack }, { ok: false }));
  await page.submit();
  assert.equal(page.status.textContent, attack);
  assert.equal(page.status.dataset.error, "true");
  assert.equal(page.button.disabled, false);
  const html = settings(async () => response(null, { ok: false, type: "text/html" }));
  await html.submit();
  assert.match(html.status.textContent, /確認登入及表單內容後重試/);
  assert.equal(html.status.dataset.error, "true");
});

test("離開控制台會中止尚未完成的儲存，Abort不顯示假錯誤", async () => {
  const page = settings((_url, options) => new Promise((_resolve, reject) => {
    options.signal.addEventListener("abort", () => reject(Object.assign(new Error("test aborted"), { name: "AbortError" })));
  }));
  const job = page.submit();
  const signal = page.requests[0].options.signal;
  page.windowEvents.pagehide();
  assert.equal(signal.aborted, true);
  await job;
  assert.equal(page.status.dataset.error, "false");
  assert.equal(page.button.disabled, false);
});

test("動態卡片頭像只接受同來源同頻道圖片，缺少或不合法來源維持文字備援", () => {
  for (const avatar_url of [undefined, "https://evil.test/channels/ch-safe/media/avatar", "javascript:alert(1)",
    "//evil.test/channels/ch-safe/media/avatar", "/channels/ch-other/media/avatar", "/channels/ch-safe/media/cover",
    "/channels/ch-safe/media/avatar?other=1", "/channels/ch-safe/media/avatar#bad", "/channels/ch-safe%2Fother/media/avatar"]) {
    const card = renderChannelCard({ createElement: element }, sample({ avatar_url }), origin);
    assert.equal(nodes(card).some((node) => node.tag === "img"), false, String(avatar_url));
    assert.equal(byClass(card, "channel-card-avatar").children[0].textContent, "ST");
    assert.equal(byClass(card, "channel-name").textContent, "測試頻道 · 測試主播");
  }
});

test("動態頭像與縮圖 404／解碼失敗只顯示 DOM 備援，不換網址或建立重試圖片", () => {
  const card = renderChannelCard({ createElement: element }, sample({
    avatar_url: origin + "/channels/ch-safe/media/avatar", thumbnail_url: "/api/live/thumbnail?channel=ch-safe&v=safe",
  }), origin);
  const images = nodes(card).filter((node) => node.tag === "img");
  assert.equal(images.length, 2);
  for (const image of images) {
    const source = image.src;
    assert.match(image.alt, /測試頻道/);
    assert.equal(image.attributes["data-channel-image"], "");
    image.naturalWidth = image.width;
    image.events.load();
    assert.equal(image.hidden, false);
    image.events.error();
    image.events.error();
    assert.equal(image.hidden, true);
    assert.equal(image.src, source);
    image.naturalWidth = 0;
    image.events.load();
    assert.equal(image.hidden, true, "解碼沒有尺寸時不能蓋住備援");
  }
  assert.equal(nodes(card).filter((node) => node.tag === "img").length, 2);
  assert.equal(byClass(card, "channel-card-initial").attributes["aria-hidden"], "false");
  assert.equal(byClass(card, "channel-card-avatar").children[0].attributes["aria-hidden"], "false");
});

test("動態卡片在插入前已快取失敗的圖片會立即顯示占位", () => {
  const document = { createElement: (tag) => Object.assign(element(tag), tag === "img" ? { complete: true, naturalWidth: 0 } : {}) };
  const card = renderChannelCard(document, sample({ avatar_url: "/channels/ch-safe/media/avatar",
    thumbnail_url: "/api/live/thumbnail?channel=ch-safe&v=safe" }), origin);
  const images = nodes(card).filter((node) => node.tag === "img");
  assert.equal(images.length, 2);
  assert.ok(images.every((image) => image.hidden));
  assert.equal(byClass(card, "channel-card-initial").textContent, "測");
  assert.equal(byClass(card, "channel-card-avatar").children[0].textContent, "ST");
});

test("頭像備援不依賴頻道名稱第一個字元是否可見", () => {
  for (const display_name of ["‍中文頻道", "️直播", "ㅤ頻道"]) {
    const card = renderChannelCard({ createElement: element }, sample({ display_name }), origin);
    assert.equal(byClass(card, "channel-card-avatar").children[0].textContent, "ST");
    assert.equal(nodes(card).some((node) => node.tag === "img"), false);
  }
});
