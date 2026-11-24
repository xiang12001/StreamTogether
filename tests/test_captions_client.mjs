/** 即時字幕（#26）前端測試：假的語音辨識引擎、假計時器與假 DOM，不開麥克風、不連網路。 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  CAPTION_FADE_MS, CAPTION_PREFERENCE_KEY, DEFAULT_CAPTION_LANG, INTERIM_INTERVAL_MS, MAX_CAPTION_LENGTH,
  MAX_INTERIM_LENGTH, RETRY_INITIAL_MS, RETRY_MAX_MS,
  CaptionOverlay, CaptionRecognizer, CaptionSender, StudioCaptions, captionSupport, initCaptionPage, normalizeCaption,
} from "../static/js/captions.js";

const settle = () => new Promise((resolve) => setImmediate(resolve));

// 可手動前進的時鐘與計時器；advance 依到期順序執行計時器。
function makeClock(start = 10_000) {
  let now = start;
  let nextId = 0;
  const timers = new Map();
  return {
    timers,
    now: () => now,
    setTimeout: (callback, delay = 0) => {
      nextId += 1;
      timers.set(nextId, { callback, delay, at: now + delay });
      return nextId;
    },
    clearTimeout: (id) => { timers.delete(id); },
    delays: () => [...timers.values()].map((timer) => timer.delay),
    advance(ms) {
      const target = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= target)
          .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].callback();
      }
      now = target;
    },
  };
}

// 假的 SpeechRecognition：記錄每個實例的設定與 start／abort；測試以 result／fail／end 模擬瀏覽器事件。
function makeRecognition({ availability, availableError = false } = {}) {
  class FakeRecognition {
    constructor() {
      this.continuous = false;
      this.interimResults = false;
      this.lang = "";
      this.started = 0;
      this.aborted = 0;
      FakeRecognition.instances.push(this);
    }

    start() { this.started += 1; }
    abort() { this.aborted += 1; }
    stop() { this.aborted += 1; }

    result(items, resultIndex = 0) {
      const results = items.map(([transcript, isFinal]) => Object.assign([{ transcript }], { isFinal }));
      this.onresult?.({ resultIndex, results });
    }

    fail(error) { this.onerror?.({ error }); }
    end() { this.onend?.(); }
  }
  FakeRecognition.instances = [];
  FakeRecognition.queries = [];
  FakeRecognition.installs = 0;
  if (availability !== undefined || availableError) {
    FakeRecognition.available = async (options) => {
      FakeRecognition.queries.push(options);
      if (availableError) throw new Error("test-only availability failure");
      return availability;
    };
    FakeRecognition.install = async () => { FakeRecognition.installs += 1; return true; };
  }
  return FakeRecognition;
}

function makeRecognizer(options = {}) {
  const clock = options.clock || makeClock();
  const Recognition = options.Recognition || makeRecognition();
  const texts = [];
  const statuses = [];
  const recognizer = new CaptionRecognizer({
    Recognition, lang: options.lang,
    onText: (text, final) => texts.push([text, final]),
    onStatus: (status) => statuses.push(status),
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, now: clock.now,
  });
  const latest = () => Recognition.instances.at(-1);
  return { recognizer, Recognition, clock, texts, statuses, latest };
}

// 最小的假 DOM 元素：textContent、屬性、classList、子節點與事件。
function element(tag = "div") {
  const listeners = new Map();
  const classes = new Set();
  const node = {
    tagName: tag.toUpperCase(), textContent: "", value: "", disabled: false, hidden: false, children: [],
    attributes: new Map(), classes,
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
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = [...children]; },
    addEventListener(name, listener) { listeners.set(name, [...(listeners.get(name) || []), listener]); },
    dispatch(name) { return (listeners.get(name) || []).map((listener) => listener({ type: name })); },
    click() { return this.disabled ? [] : this.dispatch("click"); },
  };
  return node;
}

function makeLayer() {
  const layer = element("div");
  layer.ownerDocument = { createElement: element };
  return layer;
}

const lines = (layer) => layer.children.flatMap((box) => box.children).filter((line) => !line.hidden)
  .map((line) => line.textContent);
const visible = (layer) => layer.classList.contains("is-visible");

function fakeStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => { values.set(key, String(value)); },
  };
}

function throwingStorage() {
  return {
    getItem() { throw new Error("test-only storage blocked"); },
    setItem() { throw new Error("test-only storage blocked"); },
  };
}

function makeSocket() {
  const socket = {
    connected: true, sent: [], acks: [],
    timeout(ms) {
      return {
        emit: (event, payload, callback) => {
          socket.sent.push({ event, payload, ms });
          socket.acks.push(callback);
        },
      };
    },
  };
  return socket;
}

const caption = (seq, text, final = false, streamId = "stream-a") => ({ stream_id: streamId, seq, text, final });

// ===== 支援偵測與裝置端／雲端 =====

test("支援偵測：優先用標準 SpeechRecognition，其次 webkitSpeechRecognition；都沒有時說明原因", () => {
  const Standard = makeRecognition();
  const Prefixed = makeRecognition();
  assert.equal(captionSupport({ SpeechRecognition: Standard, webkitSpeechRecognition: Prefixed }).Recognition, Standard);
  const prefixed = captionSupport({ webkitSpeechRecognition: Prefixed });
  assert.equal(prefixed.supported, true);
  assert.equal(prefixed.Recognition, Prefixed);
  for (const win of [{}, undefined, { SpeechRecognition: "not-a-constructor" }]) {
    const none = captionSupport(win);
    assert.equal(none.supported, false);
    assert.equal(none.Recognition, null);
    assert.match(none.reason, /不支援語音辨識/);
  }
});

test("裝置端可用時設 processLocally（不外送）；否則用雲端並在狀態說明，不自動下載語言包", async () => {
  const local = makeRecognizer({ Recognition: makeRecognition({ availability: "available" }) });
  await local.recognizer.start();
  assert.deepEqual(local.Recognition.queries, [{ langs: [DEFAULT_CAPTION_LANG], processLocally: true }]);
  assert.equal(local.latest().processLocally, true);
  assert.equal(local.recognizer.mode, "local");
  assert.match(local.statuses.at(-1).message, /裝置端/);
  for (const options of [{ availability: "downloadable" }, { availability: "unavailable" }, { availableError: true }, {}]) {
    const cloud = makeRecognizer({ Recognition: makeRecognition(options) });
    await cloud.recognizer.start();
    assert.notEqual(cloud.latest().processLocally, true, JSON.stringify(options));
    assert.equal(cloud.recognizer.mode, "cloud");
    assert.match(cloud.statuses.at(-1).message, /雲端/);
    assert.equal(cloud.Recognition.installs, 0, "不自動下載語言包");
  }
});

test("連續辨識並回報暫時結果；語言預設 zh-TW，切換 en-US 時重新開始", async () => {
  const { recognizer, Recognition, latest } = makeRecognizer({ Recognition: makeRecognition({ availability: "unavailable" }) });
  await recognizer.start();
  const first = latest();
  assert.equal(first.continuous, true);
  assert.equal(first.interimResults, true);
  assert.equal(first.lang, "zh-TW");
  assert.equal(first.started, 1);
  await recognizer.setLang("en-US");
  assert.equal(first.aborted, 1);
  assert.equal(latest().lang, "en-US");
  assert.equal(latest().started, 1);
  assert.deepEqual(Recognition.queries.at(-1), { langs: ["en-US"], processLocally: true });
  await recognizer.setLang("fr-FR");
  assert.equal(latest().lang, "en-US", "不在清單內的語言不採用");
});

// ===== 結果節流 =====

test("定稿句子立即回報；暫時文字最多每 250 ms 回報一次，並送出最後一次的文字", async () => {
  const { recognizer, clock, texts, latest } = makeRecognizer();
  await recognizer.start();
  latest().result([["大", false]]);
  assert.deepEqual(texts, [["大", false]], "第一則暫時文字立即回報");
  clock.advance(100);
  latest().result([["大家", false]]);
  clock.advance(100);
  latest().result([["大家好", false]]);
  assert.deepEqual(texts, [["大", false]], "250 ms 內不再回報");
  assert.deepEqual(clock.delays(), [INTERIM_INTERVAL_MS - 100]);
  clock.advance(50);
  assert.deepEqual(texts.at(-1), ["大家好", false], "時間到送出最新的文字");
  latest().result([["大家好歡迎", false]]);
  latest().result([["大家好，歡迎。", true], ["今天", false]]);
  assert.deepEqual(texts.slice(-1), [["大家好，歡迎。", true]], "定稿立即回報，並取消排隊中的暫時文字");
  clock.advance(INTERIM_INTERVAL_MS);
  assert.deepEqual(texts.at(-1), ["今天", false]);
  // resultIndex 之前的結果已經回報過，不再重複。
  latest().result([["大家好，歡迎。", true], ["今天天氣", true]], 1);
  assert.deepEqual(texts.at(-1), ["今天天氣", true]);
  assert.equal(texts.filter(([, final]) => final).length, 2);
});

// ===== 自動重啟與錯誤 =====

test("結束後仍在執行就自動重啟；1 秒內沒有結果就結束時改用退避，避免兩個分頁互相中斷時一直重啟", async () => {
  const { recognizer, Recognition, clock, latest } = makeRecognizer();
  await recognizer.start();
  clock.advance(3000);
  latest().result([["你好", true]]);
  latest().end();
  assert.equal(Recognition.instances.length, 2, "有結果的辨識結束後立即重啟");
  assert.equal(latest().started, 1);
  latest().end();
  assert.equal(Recognition.instances.length, 2, "剛開始就結束：等待退避");
  assert.deepEqual(clock.delays(), [RETRY_INITIAL_MS]);
  clock.advance(RETRY_INITIAL_MS);
  assert.equal(Recognition.instances.length, 3);
  clock.advance(5000);
  latest().end();
  assert.equal(Recognition.instances.length, 4, "執行超過 1 秒的辨識結束後立即重啟");
});

test("network 錯誤以 250 ms 起逐次加倍退避，最多 5 秒；收到結果後重設", async () => {
  const { recognizer, Recognition, clock, statuses, latest } = makeRecognizer();
  await recognizer.start();
  const waits = [];
  for (let round = 0; round < 7; round += 1) {
    latest().fail("network");
    latest().end();
    waits.push(clock.delays()[0]);
    clock.advance(clock.delays()[0]);
  }
  assert.deepEqual(waits, [250, 500, 1000, 2000, 4000, RETRY_MAX_MS, RETRY_MAX_MS]);
  assert.equal(Recognition.instances.length, 8);
  assert.ok(statuses.some((status) => status.state === "retrying"));
  latest().result([["恢復了", false]]);
  latest().fail("network");
  assert.deepEqual(clock.delays(), [RETRY_INITIAL_MS], "收到結果後從 250 ms 重新開始");
  // 已中斷的舊實例之後才回報 end，不影響新的實例。
  const stale = latest();
  clock.advance(RETRY_INITIAL_MS);
  stale.end();
  assert.equal(Recognition.instances.length, 9);
  assert.equal(clock.timers.size, 0);
});

test("no-speech 與 aborted 直接重啟，不增加退避", async () => {
  const { recognizer, Recognition, clock, latest } = makeRecognizer();
  await recognizer.start();
  for (const error of ["no-speech", "aborted"]) {
    clock.advance(6000);
    // 錯誤之後瀏覽器才送 end；那是舊的實例，新的實例已經開始。
    const current = latest();
    current.fail(error);
    current.end();
    assert.equal(clock.timers.size, 0, error);
  }
  assert.equal(Recognition.instances.length, 3);
  assert.equal(recognizer.running, true);
});

test("權限被拒、找不到麥克風或語言不支援時停止並說明原因，不再重啟", async () => {
  const cases = [
    ["not-allowed", /麥克風或語音辨識權限被拒/],
    ["service-not-allowed", /麥克風或語音辨識權限被拒/],
    ["audio-capture", /找不到麥克風/],
    ["language-not-supported", /不支援/],
  ];
  for (const [error, message] of cases) {
    const { recognizer, Recognition, clock, statuses, latest } = makeRecognizer();
    await recognizer.start();
    latest().fail(error);
    latest().end();
    clock.advance(RETRY_MAX_MS * 2);
    assert.equal(recognizer.running, false, error);
    assert.equal(Recognition.instances.length, 1, error);
    assert.equal(statuses.at(-1).state, "error");
    assert.match(statuses.at(-1).message, message);
  }
});

test("pause 中斷辨識且不回報排隊中的文字；resume 重新開始；stop 後不再重啟", async () => {
  const { recognizer, Recognition, clock, texts, statuses, latest } = makeRecognizer();
  await recognizer.start();
  latest().result([["第一句", false]]);
  latest().result([["第一句還沒", false]]);
  const before = latest();
  recognizer.pause();
  assert.equal(before.aborted, 1);
  assert.equal(statuses.at(-1).state, "paused");
  clock.advance(RETRY_MAX_MS);
  before.result([["靜音後的結果", true]]);
  before.end();
  assert.deepEqual(texts, [["第一句", false]], "靜音後不送出任何文字");
  assert.equal(Recognition.instances.length, 1, "暫停中不重啟");
  recognizer.resume();
  assert.equal(Recognition.instances.length, 2);
  assert.equal(latest().started, 1);
  recognizer.stop();
  assert.equal(latest().aborted, 1);
  latest().end();
  clock.advance(RETRY_MAX_MS * 2);
  assert.equal(Recognition.instances.length, 2);
  assert.equal(recognizer.running, false);
  assert.equal(statuses.at(-1).state, "stopped");
  // 靜音時才開始：等取消靜音再啟動辨識。
  const muted = makeRecognizer();
  muted.recognizer.pause();
  await muted.recognizer.start();
  assert.equal(muted.Recognition.instances.length, 0);
  muted.recognizer.resume();
  assert.equal(muted.Recognition.instances.length, 1);
});

test("start 丟出例外時退避後重試", async () => {
  const Recognition = makeRecognition();
  let failures = 1;
  const original = Recognition.prototype.start;
  Recognition.prototype.start = function start() {
    if (failures > 0) { failures -= 1; throw new Error("test-only InvalidStateError"); }
    original.call(this);
  };
  const { recognizer, clock } = makeRecognizer({ Recognition });
  await recognizer.start();
  assert.deepEqual(clock.delays(), [RETRY_INITIAL_MS]);
  clock.advance(RETRY_INITIAL_MS);
  assert.equal(Recognition.instances.length, 2);
  assert.equal(Recognition.instances[1].started, 1);
});

// ===== 送出 =====

test("CaptionSender：seq 從目前時間遞增；暫時文字只送最後 120 字；定稿最多 200 字；未開播不送", () => {
  const delivered = [];
  let streamId = null;
  const sender = new CaptionSender({ deliver: (payload) => delivered.push(payload), streamId: () => streamId, now: () => 1_800_000_000_000 });
  assert.equal(sender.caption("還沒開播", true), null);
  assert.equal(delivered.length, 0);
  streamId = "stream-a";
  sender.caption("  大家\n好  ", false);
  sender.caption("大家好。", true);
  assert.deepEqual(delivered, [
    { stream_id: "stream-a", seq: 1_800_000_000_001, text: "大家 好", final: false },
    { stream_id: "stream-a", seq: 1_800_000_000_002, text: "大家好。", final: true },
  ]);
  const long = `${"前".repeat(50)}${"後".repeat(MAX_INTERIM_LENGTH)}`;
  assert.equal(sender.caption(long, false).text, "後".repeat(MAX_INTERIM_LENGTH));
  assert.equal(Array.from(sender.caption("😀".repeat(130), false).text).length, MAX_INTERIM_LENGTH, "以 code point 計算");
  assert.equal(Array.from(sender.caption("字".repeat(250), true).text).length, MAX_CAPTION_LENGTH);
  assert.equal(sender.caption("   ", false), null, "空白不送");
  assert.equal(sender.caption("\x07", true), null, "只有控制字元也不送（清除字幕要用 clear）");
  assert.deepEqual(sender.clear(), { stream_id: "stream-a", seq: 1_800_000_000_006, text: "", final: true });
  assert.deepEqual(delivered.map((item) => item.seq), [1, 2, 3, 4, 5, 6].map((step) => 1_800_000_000_000 + step));
  assert.equal(normalizeCaption("a\x00b\u0007 \t c"), "ab c");
});

// ===== 觀眾端圖層 =====

test("CaptionOverlay：只顯示目前這一場；用 textContent；最多兩行（上一句定稿＋目前的暫時文字）", () => {
  const clock = makeClock();
  const layer = makeLayer();
  const overlay = new CaptionOverlay(layer, { storage: () => fakeStorage(), setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  assert.equal(overlay.show(caption(1, "還沒換場")), false, "還沒設定場次時不顯示");
  overlay.setStream("stream-a");
  assert.equal(overlay.show(caption(2, "其他場次", false, "stream-b")), false);
  assert.equal(overlay.show(caption(3, "<img src=x onerror=alert(1)>", false)), true);
  assert.deepEqual(lines(layer), ["<img src=x onerror=alert(1)>"]);
  assert.equal(layer.children[0].innerHTML, undefined, "不使用 innerHTML");
  assert.ok(visible(layer));
  overlay.show(caption(4, "第一句。", true));
  overlay.show(caption(5, "第二", false));
  assert.deepEqual(lines(layer), ["第一句。", "第二"]);
  overlay.show(caption(6, "第二句。", true));
  overlay.show(caption(7, "第三", false));
  assert.deepEqual(lines(layer), ["第二句。", "第三"], "只留上一句定稿");
  assert.equal(layer.children.length, 1);
  assert.equal(layer.children[0].children.length, 2);
  // 暫時文字的行不給螢幕閱讀器朗讀（一直在變），只念定稿。
  assert.equal(layer.children[0].children[1].getAttribute("aria-hidden"), "true");
  for (const bad of [null, {}, caption(-1, "x"), caption(8, 5), { ...caption(9, "x"), final: "yes" }]) {
    assert.equal(overlay.show(bad), false);
  }
});

test("CaptionOverlay：晚到的舊訊息只補上定稿行；清除字幕、換場與 clear 都清空", () => {
  const clock = makeClock();
  const layer = makeLayer();
  const overlay = new CaptionOverlay(layer, { storage: () => fakeStorage(), setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  overlay.setStream("stream-a");
  overlay.show(caption(11, "新的暫時", false));
  assert.equal(overlay.show(caption(10, "舊的暫時", false)), false, "比較舊的暫時文字直接丟掉");
  assert.equal(overlay.show(caption(9, "晚到的定稿。", true)), true);
  assert.deepEqual(lines(layer), ["晚到的定稿。", "新的暫時"]);
  overlay.show(caption(12, "", true));
  assert.deepEqual(lines(layer), []);
  assert.equal(visible(layer), false);
  overlay.show(caption(13, "再說一句", false));
  overlay.setStream("stream-b");
  assert.deepEqual(lines(layer), [], "換場清除");
  assert.equal(overlay.show(caption(14, "上一場", false)), false);
  // 新的一場重新計算 seq：主播重新整理頁面後，seq 可能比上一場小。
  assert.equal(overlay.show(caption(1, "新場次", false, "stream-b")), true);
  overlay.clear();
  assert.deepEqual(lines(layer), []);
  assert.equal(clock.timers.size, 0, "clear 取消淡出計時器");
});

test("CaptionOverlay：暫時文字更新時不重寫定稿那一行，aria-live 不會重念同一句", () => {
  const clock = makeClock();
  const layer = makeLayer();
  const overlay = new CaptionOverlay(layer, { storage: () => fakeStorage(), setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  overlay.setStream("stream-a");
  overlay.show(caption(1, "大家好。", true));
  const finalLine = layer.children[0].children[0];
  let text = finalLine.textContent;
  let writes = 0;
  Object.defineProperty(finalLine, "textContent", { get: () => text, set: (value) => { writes += 1; text = value; } });
  for (let seq = 2; seq < 6; seq += 1) overlay.show(caption(seq, "今天".repeat(seq), false));
  assert.equal(writes, 0);
  overlay.show(caption(6, "今天天氣很好。", true));
  assert.equal(writes, 1);
  assert.equal(text, "今天天氣很好。");
});

test("CaptionOverlay：最後一次更新 5 秒後淡出，之後的新字幕不帶舊的定稿", () => {
  const clock = makeClock();
  const layer = makeLayer();
  const overlay = new CaptionOverlay(layer, { storage: () => fakeStorage(), setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  overlay.setStream("stream-a");
  overlay.show(caption(1, "大家好。", true));
  clock.advance(CAPTION_FADE_MS - 1000);
  overlay.show(caption(2, "今天", false));
  clock.advance(CAPTION_FADE_MS - 1);
  assert.ok(visible(layer), "從最後一次更新開始計時");
  clock.advance(1);
  assert.equal(visible(layer), false);
  assert.equal(clock.timers.size, 0);
  overlay.show(caption(3, "很久以後", false));
  assert.deepEqual(lines(layer), ["很久以後"]);
  assert.ok(visible(layer));
});

test("CaptionOverlay：開關記在 localStorage；關閉時不顯示；localStorage 丟出例外時預設開啟", () => {
  const clock = makeClock();
  const storage = fakeStorage();
  const layer = makeLayer();
  const overlay = new CaptionOverlay(layer, { storage: () => storage, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  assert.equal(overlay.enabled, true, "預設開啟");
  overlay.setStream("stream-a");
  overlay.show(caption(1, "看得到", false));
  overlay.setEnabled(false);
  assert.equal(storage.values.get(CAPTION_PREFERENCE_KEY), "off");
  assert.equal(visible(layer), false);
  assert.equal(overlay.show(caption(2, "關閉中", false)), false);
  assert.deepEqual(lines(layer), []);
  const reloaded = new CaptionOverlay(makeLayer(), { storage: () => storage });
  assert.equal(reloaded.enabled, false, "下次載入記得關閉");
  overlay.setEnabled(true);
  assert.equal(storage.values.get(CAPTION_PREFERENCE_KEY), "on");
  assert.equal(overlay.show(caption(3, "又看得到", false)), true);
  for (const blocked of [() => throwingStorage(), () => undefined, () => { throw new Error("test-only no storage"); }]) {
    const safe = new CaptionOverlay(makeLayer(), { storage: blocked });
    assert.equal(safe.enabled, true);
    safe.setEnabled(false);
    assert.equal(safe.enabled, false, "無法保存時本頁仍照目前選擇運作");
  }
});

// ===== 主播頁 =====

function makeStudio({ supported = true, availability = "unavailable" } = {}) {
  const clock = makeClock();
  const Recognition = makeRecognition({ availability });
  const elements = {
    start: element("button"), lang: Object.assign(element("select"), { value: "zh-TW" }),
    status: element("p"), preview: element("p"), clear: element("button"),
  };
  const support = supported ? captionSupport({ SpeechRecognition: Recognition }) : captionSupport({});
  const studio = new StudioCaptions(elements, {
    support, now: () => 1_800_000_000_000,
    recognizer: { setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, now: clock.now },
  });
  const socket = makeSocket();
  const latest = () => Recognition.instances.at(-1);
  return { studio, elements, Recognition, clock, socket, latest };
}

test("主播頁：不支援的瀏覽器停用按鈕並說明；只有直播中才能開始字幕", () => {
  const unsupported = makeStudio({ supported: false });
  unsupported.studio.sync({ socket: unsupported.socket, streamId: "stream-a", micEnabled: true });
  assert.equal(unsupported.elements.start.disabled, true);
  assert.match(unsupported.elements.status.textContent, /不支援語音辨識/);
  const { studio, elements, socket, Recognition } = makeStudio();
  assert.equal(elements.start.disabled, true);
  assert.match(elements.status.textContent, /開播後/);
  elements.start.click();
  assert.equal(Recognition.instances.length, 0);
  studio.sync({ socket, streamId: "stream-a", micEnabled: true });
  assert.equal(elements.start.disabled, false);
  assert.equal(elements.clear.disabled, false);
  // 網站連線中斷視同未開播。
  studio.sync({ socket: { ...socket, connected: false }, streamId: "stream-a", micEnabled: true });
  assert.equal(elements.start.disabled, true);
});

test("主播頁：開始後送出 caption:send、更新預覽；伺服器拒絕時顯示原因", async () => {
  const { studio, elements, socket, latest } = makeStudio();
  studio.sync({ socket, streamId: "stream-a", micEnabled: true });
  elements.start.click();
  await settle();
  assert.equal(elements.start.textContent, "停止字幕");
  assert.equal(elements.start.getAttribute("aria-pressed"), "true");
  assert.match(elements.status.textContent, /雲端/);
  latest().result([["大家好", true]]);
  assert.deepEqual(socket.sent.map(({ event, payload }) => [event, payload.stream_id, payload.text, payload.final]),
    [["caption:send", "stream-a", "大家好", true]]);
  assert.equal(socket.sent[0].ms, 7000);
  assert.equal(elements.preview.textContent, "大家好");
  socket.acks[0](null, { ok: false, code: "RATE_LIMITED", error: "字幕送出太頻繁，請稍候再試。" });
  assert.match(elements.status.textContent, /太頻繁/);
  latest().result([["再一次", true]]);
  socket.acks[1](null, { ok: true });
  assert.match(elements.status.textContent, /雲端/, "成功後回到辨識狀態");
  latest().result([["逾時", true]]);
  socket.acks[2](new Error("test-only timeout"));
  assert.match(elements.status.textContent, /沒有確認/);
});

test("主播頁：麥克風靜音時暫停辨識，取消靜音後恢復", async () => {
  const { studio, elements, socket, Recognition, latest } = makeStudio();
  studio.sync({ socket, streamId: "stream-a", micEnabled: true });
  elements.start.click();
  await settle();
  const before = latest();
  studio.sync({ socket, streamId: "stream-a", micEnabled: false });
  assert.equal(before.aborted, 1);
  assert.match(elements.status.textContent, /靜音/);
  before.result([["靜音中", true]]);
  assert.equal(socket.sent.length, 0);
  studio.sync({ socket, streamId: "stream-a", micEnabled: true });
  assert.equal(Recognition.instances.length, 2);
  latest().result([["恢復", true]]);
  assert.equal(socket.sent.at(-1).payload.text, "恢復");
});

test("主播頁：停播、換場或離開頁面時停止辨識並送出清除；沒送過字幕時不必清除", async () => {
  const { studio, elements, socket, latest } = makeStudio();
  studio.sync({ socket, streamId: "stream-a", micEnabled: true });
  elements.start.click();
  await settle();
  latest().result([["要清掉", true]]);
  const recognition = latest();
  studio.sync({ socket, streamId: null, micEnabled: true });
  assert.equal(recognition.aborted, 1);
  assert.deepEqual(socket.sent.at(-1).payload, { stream_id: "stream-a", seq: socket.sent.at(-1).payload.seq, text: "", final: true },
    "清除用的是剛結束的那一場");
  assert.equal(elements.preview.textContent, "");
  assert.equal(elements.start.textContent, "開始字幕");
  const count = socket.sent.length;
  studio.stop();
  studio.sync({ socket, streamId: null, micEnabled: true });
  assert.equal(socket.sent.length, count, "已清除過，不重複送出");
  // 離開頁面（pagehide）：先停止並清除，之後才停播。
  studio.sync({ socket, streamId: "stream-b", micEnabled: true });
  elements.start.click();
  await settle();
  latest().result([["第二場", false]]);
  studio.stop();
  assert.deepEqual([socket.sent.at(-1).payload.stream_id, socket.sent.at(-1).payload.text], ["stream-b", ""]);
  // 清除字幕按鈕。
  studio.sync({ socket, streamId: "stream-c", micEnabled: true });
  elements.clear.click();
  assert.deepEqual([socket.sent.at(-1).payload.stream_id, socket.sent.at(-1).payload.text], ["stream-c", ""]);
  // 斷線時不送。
  const disconnected = makeStudio();
  disconnected.studio.sync({ socket: disconnected.socket, streamId: "stream-a", micEnabled: true });
  disconnected.elements.start.click();
  await settle();
  disconnected.latest().result([["斷線前", true]]);
  disconnected.socket.connected = false;
  disconnected.studio.sync({ socket: disconnected.socket, streamId: "stream-a", micEnabled: true });
  assert.equal(disconnected.socket.sent.length, 1);
});

// ===== 頁面掛勾 =====

test("initCaptionPage：觀眾頁建立字幕圖層與開關；主播頁建立字幕區塊；其他頁面不動作", () => {
  assert.equal(globalThis.StreamTogetherCaptions, undefined, "Node 沒有 document：載入模組時不建立掛勾");
  const storage = fakeStorage({ [CAPTION_PREFERENCE_KEY]: "off" });
  const watch = new Map([["caption-layer", makeLayer()], ["caption-toggle", element("button")]]);
  const hooks = initCaptionPage({ getElementById: (id) => watch.get(id) || null }, { overlay: { storage: () => storage } });
  const toggle = watch.get("caption-toggle");
  assert.equal(toggle.textContent, "字幕：關");
  assert.equal(toggle.getAttribute("aria-pressed"), "false");
  toggle.click();
  assert.equal(toggle.textContent, "字幕：開");
  assert.equal(storage.values.get(CAPTION_PREFERENCE_KEY), "on");
  hooks.setStream("stream-a");
  assert.equal(hooks.show(caption(1, "掛勾", false)), true);
  assert.deepEqual(lines(watch.get("caption-layer")), ["掛勾"]);
  hooks.setStream(null);
  assert.deepEqual(lines(watch.get("caption-layer")), []);
  hooks.sync({ streamId: "stream-a" });
  hooks.stop();

  const broadcast = new Map(["caption-panel", "caption-start", "caption-lang", "caption-status", "caption-preview",
    "caption-clear"].map((id) => [id, element(id === "caption-lang" ? "select" : "div")]));
  const studioHooks = initCaptionPage({ getElementById: (id) => broadcast.get(id) || null },
    { studio: { support: captionSupport({}) } });
  assert.equal(studioHooks.show(caption(1, "主播頁沒有圖層")), false);
  studioHooks.sync({ socket: makeSocket(), streamId: "stream-a", micEnabled: true });
  assert.equal(broadcast.get("caption-start").disabled, true);
  assert.equal(initCaptionPage({ getElementById: () => null }), null);
  assert.equal(initCaptionPage(undefined), null);
});

test("頁面程式只透過 globalThis.StreamTogetherCaptions 掛勾；captions.js 用到的 id 都在 template", async () => {
  const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");
  const source = await read("static/js/captions.js");
  const watchHtml = await read("templates/watch.html");
  const broadcastHtml = await read("templates/broadcast.html");
  const ids = [...source.matchAll(/getElementById\("([^"]+)"\)/g)].map((match) => match[1]);
  assert.ok(ids.length >= 8);
  for (const id of ["caption-layer", "caption-toggle"]) assert.ok(watchHtml.includes(`id="${id}"`), `watch.html 缺少 ${id}`);
  for (const id of ids.filter((name) => !["caption-layer", "caption-toggle"].includes(name))) {
    assert.ok(broadcastHtml.includes(`id="${id}"`), `broadcast.html 缺少 ${id}`);
  }
  for (const [page, html] of [["watch", watchHtml], ["broadcast", broadcastHtml]]) {
    const script = await read(`static/js/${page}.js`);
    // tests/test_media_pages.mjs 以 data URL 載入頁面程式、只改寫既有的 import，所以不能 import captions.js。
    assert.equal(script.includes('from "./captions.js"'), false, `${page}.js 不 import captions.js`);
    assert.ok(script.includes("globalThis.StreamTogetherCaptions?."), `${page}.js 經 globalThis 掛勾`);
    assert.ok(html.indexOf("js/captions.js") < html.indexOf(`js/${page}.js`), `${page}.html 先載入 captions.js`);
  }
});
