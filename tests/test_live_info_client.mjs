/** 直播資訊列與首頁直播卡片：live-info.js、home.js 的模組測試，只用假的 DOM 與計時器，不開啟瀏覽器。 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  UptimeClock, elapsedSince, formatElapsed, formatViewers, hostInitial, hostNameOf,
} from "../static/js/live-info.js";
import { LiveCard, LiveCardUpdater, REFRESH_MS, channelUrl, normalizeLiveInfo, thumbnailUrl } from "../static/js/home.js";

test("頻道資訊與縮圖網址保留同一個頻道，舊單房間網址相容", () => {
  assert.equal(channelUrl("/api/live", "ch-room-a"), "/api/live?channel=ch-room-a");
  assert.equal(channelUrl("/api/live"), "/api/live");
  assert.equal(thumbnailUrl({ live: true, thumbnail: "version123" }, "ch-room-b"),
    "/api/live/thumbnail?v=version123&channel=ch-room-b");
  assert.throws(() => channelUrl("/api/live", "bad&channel=other"));
});

// 與 tests/test_live_info.py 的 ELAPSED_SAMPLES 相同：前後端格式必須一致。
const ELAPSED_SAMPLES = [
  [0, "0:00"], [999, "0:00"], [1000, "0:01"], [65_000, "1:05"], [599_999, "9:59"],
  [3_599_999, "59:59"], [3_600_000, "1:00:00"], [3_665_000, "1:01:05"], [36_005_000, "10:00:05"],
  [-5_000, "0:00"],
];

// 假的 setTimeout／clearTimeout：只記錄，由測試手動觸發。
function withTimers(body) {
  const saved = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
  const timers = new Map();
  let next = 0;
  globalThis.setTimeout = (callback, delay) => { const id = ++next; timers.set(id, { callback, delay }); return id; };
  globalThis.clearTimeout = (id) => { timers.delete(id); };
  const run = () => {
    const [[id, timer]] = [...timers];
    timers.delete(id);
    return timer.callback();
  };
  return Promise.resolve(body({ timers, run })).finally(() => Object.assign(globalThis, saved));
}

function fakeElement() {
  const classes = new Set();
  const attributes = new Map();
  const listeners = new Map();
  return {
    textContent: "", hidden: false, classes, attributes, listeners,
    classList: { toggle: (name, active) => (active ? classes.add(name) : classes.delete(name), active) },
    setAttribute(name, value) { attributes.set(name, String(value)); },
    getAttribute(name) { return attributes.has(name) ? attributes.get(name) : null; },
    removeAttribute(name) { attributes.delete(name); if (name === "src") delete this.src; },
    addEventListener(name, listener) { listeners.set(name, listener); },
    set innerHTML(_value) { throw new Error("直播資訊不可交給 HTML parser"); },
  };
}

// thumb／dot：預覽框裡的縮圖 <img> 與沒有縮圖時的圓點（伺服器版面預設沒有縮圖）。
function cardElements() {
  const names = ["card", "badge", "thumb", "dot", "heading", "meta", "host", "viewers", "uptime", "summary"];
  const elements = Object.fromEntries(names.map((name) => [name, fakeElement()]));
  elements.thumb.hidden = true;
  return elements;
}

test("已直播時間：未滿 1 小時為分:秒，之後為時:分:秒；與伺服器相同，非數字顯示「—」", () => {
  for (const [milliseconds, expected] of ELAPSED_SAMPLES) assert.equal(formatElapsed(milliseconds), expected, String(milliseconds));
  for (const value of [null, undefined, "65000", NaN, Infinity, true]) assert.equal(formatElapsed(value), "—");
});

test("觀看人數、主播名稱與頭像：格式不符時顯示預設值", () => {
  assert.equal(formatViewers(1234), "1,234");
  for (const value of [-1, 1.5, "3", null]) assert.equal(formatViewers(value), "—");
  assert.equal(hostNameOf("  小明  "), "小明");
  for (const value of [null, 5, "", "   ", "名".repeat(31)]) assert.equal(hostNameOf(value), "");
  assert.equal(hostInitial("alice"), "A");
  assert.equal(hostInitial("😀主播"), "😀", "以 code point 取第一個字，不切開 emoji");
  assert.equal(hostInitial("<b>"), "<", "只是文字，由呼叫端以 textContent 顯示");
  assert.equal(hostInitial(""), "ST");
});

test("開播時間換算已直播毫秒：加上伺服器與裝置的時差，不會是負數", () => {
  assert.equal(elapsedSince(1_000, { now: 66_000 }), 65_000);
  assert.equal(elapsedSince(1_000, { now: 66_000, offset: 3_600_000 }), 3_665_000, "裝置時鐘慢 1 小時");
  assert.equal(elapsedSince(100_000, { now: 66_000 }), 0, "開播時間在未來時（時差誤差）顯示 0");
  for (const startedAt of [null, undefined, "1000", NaN]) assert.equal(elapsedSince(startedAt, { now: 66_000 }), null);
});

test("UptimeClock 以單調時鐘往上加，計時器對齊下一個整秒且只有一個；stop 清除並顯示「—」", () => withTimers(({ timers, run }) => {
  let now = 10_000;
  const element = fakeElement();
  const clock = new UptimeClock(element, { now: () => now });
  assert.equal(clock.running, false);
  clock.start(65_400);
  assert.equal(element.textContent, "1:05");
  assert.equal(timers.size, 1);
  assert.equal([...timers.values()][0].delay, 1000 - 400 + 20, "在下一個整秒後 20 ms 更新");
  now += 620;
  run();
  assert.equal(element.textContent, "1:06");
  assert.equal(timers.size, 1);
  // 同一場重新校正（例如收到新的 stream:state）：仍只有一個計時器。
  clock.start(3_600_000);
  assert.equal(element.textContent, "1:00:00");
  assert.equal(timers.size, 1);
  clock.stop();
  assert.equal(element.textContent, "—");
  assert.equal(timers.size, 0);
  clock.start(NaN);
  assert.equal(element.textContent, "—", "不是數字時視為沒有直播");
  assert.equal(timers.size, 0);
}));

test("首頁卡片資料只取需要的欄位，格式不符的欄位當作沒有", () => {
  assert.deepEqual(normalizeLiveInfo(null), { live: false });
  assert.deepEqual(normalizeLiveInfo({ live: "true", title: "x" }), { live: false });
  assert.deepEqual(normalizeLiveInfo({ live: true, title: "  期末  ", host_name: "甲", viewers: 3, elapsed_ms: 5 }),
    { live: true, title: "期末", hostName: "甲", viewers: 3, elapsed: 5 });
  assert.deepEqual(normalizeLiveInfo({ live: true, title: 5, host_name: {}, viewers: "3", elapsed_ms: -1 }),
    { live: true, title: "", hostName: "", viewers: null, elapsed: null });
});

test("首頁卡片：直播中顯示 LIVE、標題、主播、人數與已直播時間（皆為文字）；沒開播顯示「目前沒有直播」", () => withTimers(({ timers }) => {
  const elements = cardElements();
  const card = new LiveCard(elements, { now: () => 0 });
  const xss = '<img src=x onerror="alert(1)">';
  card.render({ live: true, title: xss, host_name: "主播甲", viewers: 1234, elapsed_ms: 3_665_000 });
  assert.ok(elements.card.classes.has("is-live"));
  assert.ok(elements.badge.classes.has("is-live"));
  assert.equal(elements.dot.textContent, "●");
  assert.equal(elements.heading.textContent, xss);
  assert.ok(elements.heading.classes.has("live-card-title"));
  assert.equal(elements.meta.hidden, false);
  assert.equal(elements.card.attributes.get("aria-describedby"), "live-card-meta");
  assert.equal(elements.host.textContent, "主播甲");
  assert.equal(elements.viewers.textContent, "1,234");
  assert.equal(elements.uptime.textContent, "1:01:05");
  assert.equal(timers.size, 1);
  card.render({ live: true, title: "", host_name: "", viewers: null, elapsed_ms: null });
  assert.equal(elements.heading.textContent, "主播正在直播");
  assert.equal(elements.heading.classes.has("live-card-title"), false);
  assert.equal(elements.host.textContent, "—");
  assert.equal(elements.uptime.textContent, "—");
  card.render({ live: false });
  assert.equal(elements.card.classes.has("is-live"), false);
  assert.equal(elements.badge.classes.has("is-live"), false);
  assert.equal(elements.dot.textContent, "◌");
  assert.equal(elements.heading.textContent, "目前沒有直播");
  assert.equal(elements.meta.hidden, true);
  assert.equal(elements.card.attributes.has("aria-describedby"), false);
  assert.match(elements.summary.textContent, /進入直播間等待/);
  assert.equal(timers.size, 0, "沒開播時沒有計時器");
}));

test("首頁縮圖網址：只有直播中且版本格式正確時才拼網址，其餘當作沒有縮圖", () => {
  assert.equal(thumbnailUrl({ live: true, thumbnail: "Abc_123-xyzXYZ09" }), "/api/live/thumbnail?v=Abc_123-xyzXYZ09");
  for (const value of [
    null, { live: false, thumbnail: "Abc_123-xyzXYZ09" }, { live: true }, { live: true, thumbnail: null },
    { live: true, thumbnail: 5 }, { live: true, thumbnail: "short" }, { live: true, thumbnail: "a".repeat(65) },
    { live: true, thumbnail: "../../logout?x=1" }, { live: true, thumbnail: "Abc_123-xyzXYZ0&v=1" },
  ]) assert.equal(thumbnailUrl(value), null, JSON.stringify(value));
});

test("首頁卡片縮圖：有縮圖時顯示圖片、版本不變不重新載入、換版本才換圖；停播或讀不到時改回圓點", () => withTimers(() => {
  const elements = cardElements();
  const card = new LiveCard(elements, { now: () => 0 });
  card.render({ live: true, title: "", host_name: "甲", viewers: 1, elapsed_ms: 0 });
  assert.equal(elements.thumb.hidden, true, "開播後還沒有縮圖");
  assert.equal(elements.dot.hidden, false);
  card.render({ live: true, title: "", host_name: "甲", viewers: 1, elapsed_ms: 0, thumbnail: "firstVersion0001" });
  assert.equal(elements.thumb.src, "/api/live/thumbnail?v=firstVersion0001");
  assert.equal(elements.thumb.hidden, false);
  assert.equal(elements.dot.hidden, true);
  // 同一個版本：不重新指定 src（不重新下載）。
  elements.thumb.src = "sentinel";
  card.render({ live: true, title: "", host_name: "甲", viewers: 2, elapsed_ms: 0, thumbnail: "firstVersion0001" });
  assert.equal(elements.thumb.src, "sentinel");
  card.render({ live: true, title: "", host_name: "甲", viewers: 2, elapsed_ms: 0, thumbnail: "secondVersion002" });
  assert.equal(elements.thumb.src, "/api/live/thumbnail?v=secondVersion002");
  // 讀圖失敗（例如剛好停播，舊網址 404）：改回圓點；同一版本不再重試。
  assert.equal(typeof elements.thumb.listeners.get("error"), "function", "有掛上讀圖失敗的處理");
  elements.thumb.listeners.get("error")();
  assert.equal(elements.thumb.hidden, true);
  assert.equal(elements.dot.hidden, false);
  card.render({ live: true, title: "", host_name: "甲", viewers: 2, elapsed_ms: 0, thumbnail: "secondVersion002" });
  assert.equal(elements.thumb.hidden, true);
  card.render({ live: false });
  assert.equal(elements.thumb.hidden, true);
  assert.equal("src" in elements.thumb, false, "停播後移除 src");
  assert.equal(elements.dot.hidden, false);
  assert.equal(elements.dot.textContent, "◌");
}));

test("首頁卡片縮圖：沿用伺服器版面已放好的縮圖；JavaScript 載入前就讀取失敗時改回圓點", () => withTimers(() => {
  const elements = cardElements();
  elements.thumb.hidden = false;
  elements.dot.hidden = true;
  elements.thumb.setAttribute("src", "/api/live/thumbnail?v=serverVersion001");
  elements.thumb.src = "/api/live/thumbnail?v=serverVersion001";
  elements.thumb.complete = true;
  elements.thumb.naturalWidth = 640;
  const card = new LiveCard(elements, { now: () => 0 });
  elements.thumb.src = "sentinel";
  card.render({ live: true, title: "", host_name: "甲", viewers: 1, elapsed_ms: 0, thumbnail: "serverVersion001" });
  assert.equal(elements.thumb.src, "sentinel", "與伺服器版面相同的版本不重新載入");
  assert.equal(elements.thumb.hidden, false);

  const broken = cardElements();
  broken.thumb.hidden = false;
  broken.dot.hidden = true;
  broken.thumb.setAttribute("src", "/api/live/thumbnail?v=serverVersion001");
  broken.thumb.complete = true;
  broken.thumb.naturalWidth = 0;
  new LiveCard(broken, { now: () => 0 });
  assert.equal(broken.thumb.hidden, true);
  assert.equal(broken.dot.hidden, false);
}));

test("首頁定期更新：前景每 15 秒一次；失敗保留畫面；背景暫停、回到前景立即更新；同時只有一個請求", () => withTimers(async ({ timers }) => {
  const rendered = [];
  const card = { render: (value) => rendered.push(value) };
  const responses = [{ live: true, title: "第一次" }, new Error("test-only offline"), { live: false }];
  let visible = true;
  let calls = 0;
  let release;
  const updater = new LiveCardUpdater(card, {
    isVisible: () => visible,
    fetchLive: async () => {
      calls += 1;
      const value = responses.shift();
      if (calls === 3) await new Promise((resolve) => { release = resolve; });
      if (value instanceof Error) throw value;
      return value;
    },
  });
  await updater.refresh();
  assert.deepEqual(rendered, [{ live: true, title: "第一次" }]);
  assert.equal(timers.size, 1);
  assert.equal([...timers.values()][0].delay, REFRESH_MS);
  await updater.refresh();
  assert.equal(rendered.length, 1, "讀取失敗時不改畫面");
  assert.equal(timers.size, 1, "失敗後照常排下一次");
  // 切到背景：取消排程；回到前景：立即更新。
  visible = false;
  updater.visibilityChanged();
  assert.equal(timers.size, 0);
  visible = true;
  updater.visibilityChanged();
  const pending = updater.refresh();
  assert.equal(calls, 3, "請求進行中再呼叫不會重複送出");
  release();
  await pending;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(rendered.at(-1), { live: false });
  assert.equal(timers.size, 1);
}));
