/** 歌詞字幕（#46）前端測試：假的 DOM、計時器、Socket 與語音辨識，不開瀏覽器、不連網路。 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { CAPTION_FADE_MS, CaptionOverlay, StudioCaptions, captionSupport, initCaptionPage } from "../static/js/captions.js";
import {
  KEEPALIVE_MS, MAX_LINE_WIDTH, MAX_LYRIC_LINES, RETRY_MS, LyricsController, displayWidth, initLyrics, isEditable,
  parseLyrics, splitLine,
} from "../static/js/lyrics.js";

const settle = () => new Promise((resolve) => setImmediate(resolve));

function makeClock() {
  const timers = new Map();
  let next = 0;
  return {
    timers,
    setTimeout: (callback, delay) => { next += 1; timers.set(next, { callback, delay }); return next; },
    clearTimeout: (id) => { timers.delete(id); },
    delays: () => [...timers.values()].map((timer) => timer.delay),
    fire() {
      const [[id, timer]] = [...timers];
      timers.delete(id);
      timer.callback();
    },
  };
}

function element(id = "", extra = {}) {
  const listeners = new Map();
  return {
    id, textContent: "", value: "", disabled: false, hidden: false, checked: true, open: true, children: [], attributes: new Map(),
    classes: new Set(), classList: { toggle() {} }, writes: 0,
    setAttribute(name, value) { this.attributes.set(name, String(value)); },
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
    addEventListener(name, handler) { listeners.set(name, handler); },
    fire(name) { if (!this.disabled) listeners.get(name)?.({ type: name }); },
    ...extra,
  };
}

// ===== 歌詞整理 =====
test("一行一句：略過空白行、去掉 LRC 時間標記、壓掉多餘空白，保留原本的字", () => {
  assert.deepEqual(parseLyrics("第一句\r\n\r\n  第二句　 後半 \n[00:12.34]第三句[01:02]\n\t\n[ar:某人]"), ["第一句", "第二句 後半", "第三句", "[ar:某人]"]);
  assert.deepEqual(parseLyrics(""), []);
  assert.deepEqual(parseLyrics(undefined), []);
  assert.equal(parseLyrics(Array.from({ length: 900 }, (_, index) => `行${index}`).join("\n")).length, MAX_LYRIC_LINES);
});

test("太長的一句拆成觀眾畫面放得下的多行，優先在標點或空白後斷開，不漏字", () => {
  assert.equal(displayWidth("中a"), 3);
  const long = "這是一句很長很長的歌詞測試，後面還有很多很多字要唱，所以一定要拆成好幾行才放得下觀眾的字幕畫面喔";
  const parts = splitLine(long);
  assert.ok(parts.length > 1);
  assert.equal(parts.join(""), long);
  assert.ok(parts.every((part) => displayWidth(part) <= MAX_LINE_WIDTH));
  assert.ok(parts[0].endsWith("，"));
  const plain = "啊".repeat(100);
  assert.deepEqual(splitLine(plain).map((part) => part.length), [36, 36, 28], "沒有標點時直接斷字");
  const english = splitLine(`${"word ".repeat(30)}end`);
  assert.ok(english.every((part) => !part.startsWith(" ") && !part.endsWith(" ")));
  assert.equal(english.join(" "), `${"word ".repeat(30)}end`);
  assert.deepEqual(splitLine("短"), ["短"]);
  assert.deepEqual(splitLine("👨‍👩‍👧".repeat(3)), ["👨‍👩‍👧".repeat(3)]);
});

// ===== 與語音字幕共用的送出 =====
class FakeRecognition {
  constructor() { FakeRecognition.last = this; }
  start() {}
  abort() {}
  stop() {}
  result(text, isFinal = true) { this.onresult?.({ resultIndex: 0, results: [Object.assign([{ transcript: text }], { isFinal })] }); }
}

function makeStudio({ supported = true } = {}) {
  const elements = Object.fromEntries(["start", "lang", "status", "preview", "clear"].map((name) => [name, element(name)]));
  elements.lang.value = "zh-TW";
  const clock = makeClock();
  const studio = new StudioCaptions(elements, {
    support: supported ? captionSupport({ SpeechRecognition: FakeRecognition }) : captionSupport({}),
    now: () => 1000, recognizer: { setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, now: () => 1000 },
  });
  const socket = {
    connected: true, sent: [], acks: [],
    timeout() { return { emit: (event, payload, callback) => { socket.sent.push({ event, ...payload }); socket.acks.push(callback); } }; },
  };
  return { studio, elements, socket };
}

const texts = (socket) => socket.sent.map(({ text, final }) => [text, final]);

test("歌詞以定稿送出，與語音字幕共用遞增的 seq；顯示中不送語音字幕，清除後恢復", async () => {
  const { studio, elements, socket } = makeStudio();
  assert.equal(studio.sendLyric("還沒開播"), false);
  studio.sync({ socket, streamId: "stream-a" });
  elements.start.fire("click");
  await settle();
  FakeRecognition.last.result("講話");
  assert.equal(studio.sendLyric("  第一句 \n"), true);
  FakeRecognition.last.result("被辨識到的歌聲");
  FakeRecognition.last.result("暫時文字", false);
  assert.deepEqual(texts(socket), [["講話", true], ["第一句", true]], "歌詞優先，語音字幕不送");
  assert.match(elements.status.textContent, /歌詞顯示中/);
  assert.equal(elements.preview.textContent, "第一句");
  assert.equal(studio.clearLyric(), true);
  assert.equal(studio.clearLyric(), false, "沒有歌詞時不重複清除");
  FakeRecognition.last.result("恢復講話");
  assert.deepEqual(texts(socket).slice(2), [["", true], ["恢復講話", true]]);
  const seqs = socket.sent.map((item) => item.seq);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
  assert.equal(new Set(seqs).size, seqs.length);
  assert.deepEqual(Object.keys(socket.sent[1]).sort(), ["event", "final", "seq", "stream_id", "text"], "沒有多送欄位");
  assert.equal(studio.sendLyric(" \t "), false, "空白不送");
});

test("停止語音字幕不影響歌詞；「清除字幕」、停播、換場都會清掉歌詞並通知", async () => {
  const { studio, elements, socket } = makeStudio();
  const states = [];
  studio.subscribeLyric((state) => states.push(state));
  assert.deepEqual(states.at(-1), { live: false, lyric: null });
  studio.sync({ socket, streamId: "stream-a" });
  elements.start.fire("click");
  await settle();
  studio.sendLyric("第一句");
  elements.start.fire("click");
  await settle();
  assert.equal(elements.start.textContent, "開始字幕");
  assert.deepEqual(texts(socket), [["第一句", true]], "停止語音字幕沒有清掉歌詞");
  studio.sync({ socket, streamId: "stream-a" });
  assert.deepEqual(states.at(-1), { live: true, lyric: "第一句" });
  elements.clear.fire("click");
  assert.deepEqual(states.at(-1), { live: true, lyric: null });
  assert.deepEqual(texts(socket).at(-1), ["", true]);
  studio.sendLyric("第二句");
  studio.sync({ socket, streamId: null });
  assert.deepEqual(states.at(-1), { live: false, lyric: null });
  assert.deepEqual([socket.sent.at(-1).stream_id, socket.sent.at(-1).text], ["stream-a", ""], "清除用的是剛結束的那一場");
  const count = socket.sent.length;
  studio.sync({ socket: { ...socket, connected: false }, streamId: "stream-b" });
  assert.equal(studio.sendLyric("斷線中"), false);
  assert.equal(socket.sent.length, count);
});

test("不支援語音辨識的瀏覽器也能送歌詞；伺服器的回應交給歌詞模組", () => {
  const { studio, elements, socket } = makeStudio({ supported: false });
  studio.sync({ socket, streamId: "stream-a" });
  assert.equal(elements.start.disabled, true);
  const results = [];
  assert.equal(studio.sendLyric("可以送", (result) => results.push(result)), true);
  socket.acks[0](null, { ok: true });
  studio.sendLyric("太快", (result) => results.push(result));
  socket.acks[1](null, { ok: false, code: "RATE_LIMITED", error: "太頻繁" });
  studio.sendLyric("逾時", (result) => results.push(result));
  socket.acks[2](new Error("test-only timeout"));
  assert.deepEqual(results, [{ ok: true, code: undefined, error: "" }, { ok: false, code: "RATE_LIMITED", error: "太頻繁" },
    { ok: false, error: "伺服器沒有確認歌詞，請檢查網路連線。" }]);
});

test("觀眾端：重送同一行會延後淡出、不重寫文字；沒有重送就照原本 5 秒淡出", () => {
  const clock = makeClock();
  const created = [];
  const layer = element("layer", { visible: null });
  layer.classList = { toggle: (name, on) => { layer.visible = on; } };
  layer.ownerDocument = { createElement: () => {
    let text = "";
    const node = element();
    Object.defineProperty(node, "textContent", { get: () => text, set: (value) => { text = value; node.writes += 1; } });
    created.push(node);
    return node;
  } };
  const overlay = new CaptionOverlay(layer, { storage: () => undefined, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  overlay.setStream("stream-a");
  const line = (seq) => overlay.show({ stream_id: "stream-a", seq, text: "慢慢唱的一句", final: true });
  assert.equal(line(1), true);
  const writes = () => created.reduce((total, node) => total + node.writes, 0);
  const before = writes();
  assert.ok(KEEPALIVE_MS < CAPTION_FADE_MS, "重送的間隔要短於淡出");
  assert.equal(line(2), true);
  assert.equal(writes(), before, "同一行不重寫，螢幕閱讀器不會重念");
  assert.deepEqual(clock.delays(), [CAPTION_FADE_MS], "重新計時");
  assert.equal(layer.visible, true);
  clock.fire();
  assert.equal(layer.visible, false);
});

// ===== 主播的控制 =====
function makeLyrics({ text = "第一句\n第二句\n\n第三句", live = true, results = [] } = {}) {
  const elements = Object.fromEntries(["text", "group", "advance", "previous", "clear", "restart", "keys", "current", "upcoming", "status"]
    .map((name) => [name, element(name)]));
  elements.text.value = text;
  const clock = makeClock();
  const captions = {
    sent: [], cleared: 0, callbacks: [], available: true, listener: null,
    send(value, callback) { if (!this.available) return false; this.sent.push(value); this.callbacks.push(callback); const result = results.shift(); if (result) callback(result); return true; },
    clear() { this.cleared += 1; this.listener?.({ live: controller.live, lyric: null }); },
    subscribe(listener) { this.listener = listener; },
  };
  const controller = new LyricsController(elements, { captions: () => captions, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  captions.listener({ live, lyric: null });
  return { controller, elements, captions, clock };
}

test("下一行依序送出，上一行退回；到底提醒、退到開頭就清除", () => {
  const { controller, elements, captions } = makeLyrics();
  assert.match(elements.status.textContent, /共 3 行；按「下一行」/);
  assert.equal(elements.previous.disabled, true);
  elements.advance.fire("click");
  elements.advance.fire("click");
  assert.deepEqual(captions.sent, ["第一句", "第二句"]);
  assert.equal(elements.current.textContent, "第二句");
  assert.equal(elements.upcoming.textContent, "第三句");
  elements.previous.fire("click");
  assert.equal(captions.sent.at(-1), "第一句");
  controller.next();
  controller.next();
  controller.next();
  assert.deepEqual(captions.sent.slice(3), ["第二句", "第三句"], "最後一行不重複送");
  assert.match(elements.status.textContent, /已經是最後一行/);
  elements.previous.fire("click");
  elements.previous.fire("click");
  elements.previous.fire("click");
  assert.equal(controller.index, -1);
  assert.equal(captions.cleared, 1, "第一行再往上就清除");
  assert.equal(elements.current.textContent, "");
});

test("清除只清畫面、位置不變：按下一行繼續，按上一行放回剛才那一行；從頭開始回到第一行", () => {
  const { elements, captions } = makeLyrics();
  elements.advance.fire("click");
  elements.clear.fire("click");
  assert.equal(elements.clear.disabled, true);
  assert.match(elements.status.textContent, /第 1／3 行之後已清除/);
  elements.previous.fire("click");
  assert.equal(captions.sent.at(-1), "第一句");
  elements.clear.fire("click");
  elements.advance.fire("click");
  assert.equal(captions.sent.at(-1), "第二句");
  elements.restart.fire("click");
  assert.equal(elements.restart.disabled, true);
  elements.advance.fire("click");
  assert.equal(captions.sent.at(-1), "第一句");
  assert.equal(captions.cleared, 3);
});

test("顯示中每 3 秒重送同一行；清除、停播後停止；換行重新計時，只有一個計時器", () => {
  const { elements, captions, clock } = makeLyrics();
  elements.advance.fire("click");
  assert.deepEqual(clock.delays(), [KEEPALIVE_MS]);
  clock.fire();
  clock.fire();
  assert.deepEqual(captions.sent, ["第一句", "第一句", "第一句"]);
  elements.advance.fire("click");
  assert.deepEqual(clock.delays(), [KEEPALIVE_MS]);
  elements.clear.fire("click");
  assert.equal(clock.timers.size, 0);
  elements.advance.fire("click");
  captions.listener({ live: false, lyric: null });
  assert.equal(clock.timers.size, 0);
  assert.equal(elements.advance.disabled, true);
  assert.match(elements.status.textContent, /開播後才能送出/);
  captions.listener({ live: true, lyric: null });
  elements.advance.fire("click");
  assert.equal(captions.sent.at(-1), "第一句", "下一場從第一行開始");
});

test("按太快被限流：稍後自動補送目前這一行；其他失敗也會自動再試", () => {
  const { elements, captions, clock } = makeLyrics({ results: [{ ok: false, code: "RATE_LIMITED", error: "太頻繁" }] });
  elements.advance.fire("click");
  assert.match(elements.status.textContent, /按得太快/);
  assert.deepEqual(clock.delays(), [RETRY_MS]);
  clock.fire();
  assert.deepEqual(captions.sent, ["第一句", "第一句"]);
  captions.callbacks.at(-1)({ ok: true });
  assert.match(elements.status.textContent, /第 1／3 行/);
  captions.callbacks[0]({ ok: false, error: "舊的回應" });
  captions.available = false;
  elements.advance.fire("click");
  assert.match(elements.status.textContent, /自動再試/);
  captions.available = true;
  clock.fire();
  assert.equal(captions.sent.at(-1), "第二句");
  captions.callbacks.at(-1)({ ok: false, error: "伺服器沒有確認歌詞，請檢查網路連線。" });
  assert.match(elements.status.textContent, /沒有確認/);
  captions.listener({ live: false, lyric: null });
  assert.match(elements.status.textContent, /開播後才能送出/, "停播或斷線後不留舊的錯誤");
});

test("開播前不能送；改歌詞時停在同一句，那一句不見了就從頭", () => {
  const waiting = makeLyrics({ live: false });
  for (const name of ["advance", "previous", "clear", "restart"]) assert.equal(waiting.elements[name].disabled, true, name);
  waiting.controller.next();
  assert.deepEqual(waiting.captions.sent, []);
  const { controller, elements, captions } = makeLyrics();
  controller.next();
  controller.next();
  elements.text.value = "前奏\n第一句\n第二句\n尾聲";
  elements.text.fire("input");
  assert.equal(controller.index, 2);
  assert.equal(elements.upcoming.textContent, "尾聲");
  elements.text.value = "完全不同";
  elements.text.fire("input");
  assert.equal(controller.index, -1);
  assert.equal(elements.current.textContent, "第二句", "觀眾看到的字等下一次按鍵才換");
  elements.text.value = "";
  elements.text.fire("input");
  assert.equal(elements.advance.disabled, true);
  assert.equal(captions.sent.length, 2);
  assert.equal(elements.clear.disabled, false, "仍可清除正在顯示的那一行");
});

test("方向鍵：↓ → 下一行、↑ ← 上一行；打字、組字、組合鍵、收合或關閉時不攔截，按住不放不連跳", () => {
  const { controller, elements, captions } = makeLyrics();
  const press = (key, extra = {}) => {
    const event = { key, prevented: false, preventDefault() { event.prevented = true; }, target: { tagName: "BODY" }, ...extra };
    return [controller.handleKey(event), event.prevented];
  };
  assert.deepEqual(press("ArrowDown"), [true, true]);
  assert.deepEqual(press("ArrowRight"), [true, true]);
  assert.deepEqual(press("ArrowDown", { repeat: true }), [true, true]);
  assert.deepEqual(captions.sent, ["第一句", "第二句"]);
  press("ArrowUp");
  press("ArrowLeft");
  assert.equal(controller.index, -1);
  const ignored = [["Enter"], ["ArrowDown", { ctrlKey: true }], ["ArrowDown", { shiftKey: true }], ["ArrowDown", { altKey: true }], ["ArrowDown", { metaKey: true }],
    ["ArrowDown", { isComposing: true }], ["ArrowDown", { defaultPrevented: true }],
    ...["INPUT", "TEXTAREA", "SELECT"].map((tagName) => ["ArrowDown", { target: { tagName } }]), ["ArrowDown", { target: { tagName: "DIV", isContentEditable: true } }]];
  const sent = captions.sent.length;
  for (const [key, extra] of ignored) assert.deepEqual(press(key, extra), [false, false], JSON.stringify([key, extra]));
  elements.keys.checked = false;
  assert.deepEqual(press("ArrowDown"), [false, false]);
  elements.keys.checked = true;
  elements.group.open = false;
  assert.deepEqual(press("ArrowDown"), [false, false]);
  elements.group.open = true;
  captions.listener({ live: false, lyric: null });
  assert.deepEqual(press("ArrowDown"), [false, false]);
  assert.equal(captions.sent.length, sent);
  assert.equal(isEditable(null), false);
});

// ===== 頁面 =====
test("掛勾：主播頁才有歌詞；沒有歌詞區塊的頁面不動作", () => {
  const studio = initCaptionPage({ getElementById: (id) => (id.startsWith("caption-") && !id.startsWith("caption-layer") ? element(id) : null) }, { studio: { support: captionSupport({}) } });
  assert.equal(typeof studio.lyrics.send, "function");
  const watch = initCaptionPage({ getElementById: (id) => (id === "caption-layer" ? element(id) : null) }, { overlay: { storage: () => undefined } });
  assert.equal(watch.lyrics, null);
  assert.equal(initLyrics(undefined), null);
  assert.equal(initLyrics({ getElementById: () => null }), null);
  const listeners = [];
  const controller = initLyrics({ getElementById: (id) => element(id), addEventListener: (name) => listeners.push(name) }, { captions: () => null });
  assert.deepEqual(listeners, ["keydown"]);
  controller.next();
  assert.equal(controller.elements.advance.disabled, true);
});

test("用到的 id 都在 broadcast.html，而且在 captions.js 之後載入；歌詞不寫入 localStorage", async () => {
  const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");
  const source = await read("static/js/lyrics.js");
  const markup = await read("templates/broadcast.html");
  const ids = [...source.matchAll(/getElementById(?:\?\.)?\("([^"]+)"\)/g)].map((match) => match[1]);
  assert.ok(ids.length >= 10);
  for (const id of ids) assert.ok(markup.includes(`id="${id}"`), id);
  assert.ok(markup.indexOf("js/captions.js") < markup.indexOf("js/lyrics.js"));
  assert.doesNotMatch(source, /localStorage|sessionStorage|indexedDB|fetch\(/);
});
