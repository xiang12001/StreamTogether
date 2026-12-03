/** 質感播放器（PREMIUM-PLAYER.md）的前端測試：假的 DOM、假計時器與假 storage，不開瀏覽器。 */
import assert from "node:assert/strict";
import test from "node:test";

import { IDLE_DELAY_MS, IdleControls, mirrorLabel, shouldStayVisible } from "../static/js/watch-ui.js";
import {
  GearMenu, PlaybackControls, STATS_KEY, StatsPanel, VOLUME_KEY, loadStatsEnabled, loadVolume,
} from "../static/js/player-controls.js";
import {
  COUNT_THRESHOLD, initChatTidy, parseCount, shouldShowCount, tidyCharacterCount,
} from "../static/js/chat-tidy.js";
import { clampRegion, encodeThumbnail } from "../static/js/thumbnail.js";
import { FilterPipeline, splitPanel } from "../static/js/studio-effects.js";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { TheaterMode } from "../static/js/theater.js";

function fakeElement(tag = "div") {
  const classes = new Set();
  const attributes = new Map();
  const listeners = new Map();
  const element = {
    tagName: tag.toUpperCase(), textContent: "", hidden: false, disabled: false, value: "", dataset: {}, style: {},
    children: [], classes, attributes, listeners,
    classList: {
      add: (name) => classes.add(name), remove: (name) => classes.delete(name), contains: (name) => classes.has(name),
      toggle: (name, active = !classes.has(name)) => (active ? classes.add(name) : classes.delete(name), active),
    },
    setAttribute(name, value) { attributes.set(name, String(value)); },
    getAttribute(name) { return attributes.has(name) ? attributes.get(name) : null; },
    hasAttribute(name) { return attributes.has(name); },
    removeAttribute(name) { attributes.delete(name); },
    addEventListener(name, listener) { if (!listeners.has(name)) listeners.set(name, []); listeners.get(name).push(listener); },
    fire(name, event = {}) { for (const listener of listeners.get(name) || []) listener({ type: name, ...event }); },
    append(...nodes) { for (const node of nodes) { node.parent = this; this.children.push(node); } },
    contains(node) { for (let current = node; current; current = current.parent) if (current === this) return true; return false; },
    querySelector(selector) {
      const name = selector.startsWith(".") ? selector.slice(1) : null;
      const stack = [...this.children];
      while (stack.length) {
        const node = stack.shift();
        if (name && node.classes?.has(name)) return node;
        stack.push(...(node.children || []));
      }
      return null;
    },
  };
  Object.defineProperty(element, "innerHTML", { set() { throw new Error("不可交給 HTML parser"); } });
  return element;
}

/** 只有圖示的控制列按鈕：圖示＋隱藏文字 .control-label。 */
function iconButton(label = "") {
  const button = fakeElement("button");
  const text = fakeElement("span");
  text.classes.add("control-label");
  text.textContent = label;
  button.append(fakeElement("svg"), text);
  return { button, text };
}

function withTimers(body) {
  const saved = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
  const timers = new Map();
  let next = 0;
  globalThis.setTimeout = (callback, delay) => { const id = ++next; timers.set(id, { callback, delay }); return id; };
  globalThis.clearTimeout = (id) => { timers.delete(id); };
  const fire = () => {
    const [[id, timer]] = [...timers];
    timers.delete(id);
    timer.callback();
  };
  try {
    return body({ timers, fire });
  } finally {
    Object.assign(globalThis, saved);
  }
}

// ===== 控制列淡出與保持顯示 =====
test("保持顯示的條件：暫停、齒輪選單打開、鍵盤焦點在控制列裡（只認 focus-visible）", () => {
  assert.equal(shouldStayVisible({}), false);
  assert.equal(shouldStayVisible({ paused: true }), true);
  assert.equal(shouldStayVisible({ menuOpen: true }), true);
  assert.equal(shouldStayVisible({ keyboardFocus: true }), true);
  assert.equal(shouldStayVisible({ paused: false, menuOpen: false, keyboardFocus: false }), false);
});

test("滑鼠停住 3 秒淡出；必須保持顯示時重新計時、不淡出；條件解除後再過 3 秒淡出", () => withTimers(({ timers, fire }) => {
  const root = fakeElement();
  let keep = false;
  new IdleControls(root, { keepVisible: () => keep });
  root.fire("pointermove", { pointerType: "mouse" });
  assert.equal(timers.size, 1);
  assert.equal([...timers.values()][0].delay, IDLE_DELAY_MS);
  keep = true;
  fire();
  assert.equal(root.classes.has("is-idle"), false, "暫停或選單打開時不淡出");
  assert.equal(timers.size, 1, "重新計時");
  keep = false;
  fire();
  assert.equal(root.classes.has("is-idle"), true);
}));

test("滑鼠離開播放器時立即淡出；必須保持顯示時不淡出", () => withTimers(({ timers }) => {
  const root = fakeElement();
  let keep = false;
  new IdleControls(root, { keepVisible: () => keep });
  root.fire("pointermove", { pointerType: "mouse" });
  root.fire("pointerleave", { pointerType: "mouse" });
  assert.equal(root.classes.has("is-idle"), true);
  assert.equal(timers.size, 0);
  keep = true;
  root.fire("pointermove", { pointerType: "mouse" });
  root.fire("pointerleave", { pointerType: "mouse" });
  assert.equal(root.classes.has("is-idle"), false);
}));

test("觸控：點一下影片顯示或隱藏；點控制列只是操作按鈕，保持顯示；觸控的移動不會叫出控制列", () => withTimers(({ timers }) => {
  const root = fakeElement();
  const bar = fakeElement();
  const button = fakeElement("button");
  const video = fakeElement("video");
  bar.append(button);
  root.append(video, bar);
  let keep = false;
  const idle = new IdleControls(root, { bar, keepVisible: () => keep });
  idle.setIdle(true);
  root.fire("pointermove", { pointerType: "touch" });
  assert.equal(root.classes.has("is-idle"), true, "手指滑過不算");
  root.fire("pointerup", { pointerType: "touch", target: video });
  assert.equal(root.classes.has("is-idle"), false, "點影片：顯示");
  assert.equal(timers.size, 1);
  root.fire("pointerup", { pointerType: "touch", target: video });
  assert.equal(root.classes.has("is-idle"), true, "再點一次：隱藏");
  assert.equal(timers.size, 0);
  root.fire("pointerup", { pointerType: "touch", target: video });
  root.fire("pointerup", { pointerType: "touch", target: button });
  assert.equal(root.classes.has("is-idle"), false, "點控制列的按鈕：保持顯示");
  keep = true;
  root.fire("pointerup", { pointerType: "touch", target: video });
  assert.equal(root.classes.has("is-idle"), false, "暫停或選單打開時，點影片不隱藏");
}));

// ===== 開關的狀態與 aria =====
test("只有圖示的按鈕：aria-label 與 title 跟著按鈕內的隱藏文字（名稱與狀態）", () => {
  const { button, text } = iconButton("字幕：開");
  button.setAttribute("aria-label", "字幕");
  button.title = "開關影片上的即時字幕";
  let notify;
  class Observer { constructor(callback) { notify = callback; } observe(node, options) { this.node = node; this.options = options; } }
  const observer = mirrorLabel(button, Observer);
  assert.equal(observer.options.subtree, true, "隱藏文字在按鈕裡面：監看子節點");
  assert.equal(button.getAttribute("aria-label"), "字幕：開");
  assert.equal(button.title, "字幕：開");
  text.textContent = "字幕：關";
  notify();
  assert.equal(button.getAttribute("aria-label"), "字幕：關");
  assert.equal(button.title, "字幕：關");
});

test("原本的程式把文字寫進按鈕內的隱藏文字，圖示留著；沒有隱藏文字的按鈕照舊寫進按鈕本身", () => {
  const { button, text } = iconButton("劇場模式：關");
  const theater = new TheaterMode({ root: fakeElement(), button, storage: null });
  theater.apply(true);
  assert.equal(text.textContent, "劇場模式：開");
  assert.equal(button.children.length, 2, "圖示（svg）還在");
  assert.equal(button.getAttribute("aria-pressed"), "true");
  const plain = { textContent: "", attributes: new Map(), setAttribute(name, value) { this.attributes.set(name, value); },
    addEventListener() {} };
  new TheaterMode({ root: fakeElement(), button: plain, storage: null }).apply(false);
  assert.equal(plain.textContent, "劇場模式：關");
});

// ===== 播放／暫停、靜音與音量 =====
function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return { data, getItem: (key) => (data.has(key) ? data.get(key) : null), setItem: (key, value) => data.set(key, String(value)) };
}

function fakeVideo() {
  const video = fakeElement("video");
  Object.assign(video, {
    paused: true, muted: false, volume: 1, controls: true, srcObject: null, currentSrc: "", plays: 0,
    play() { this.plays += 1; this.paused = false; this.fire("play"); return Promise.resolve(); },
    pause() { this.paused = true; this.fire("pause"); },
  });
  video.setAttribute("controls", "");
  return video;
}

function playback(storage = memoryStorage()) {
  const video = fakeVideo();
  const play = iconButton("播放");
  const mute = iconButton("靜音");
  const volume = fakeElement("input");
  volume.style.setProperty = (name, value) => { volume.style[name] = value; };
  const controls = new PlaybackControls({ video, play: play.button, mute: mute.button, volume }, { storage });
  return { video, play, mute, volume, controls, storage };
}

test("取代原生控制：載入後關掉 <video controls>；沒有影音時播放鍵停用", () => {
  const { video, play } = playback();
  assert.equal(video.controls, false);
  assert.equal(video.hasAttribute("controls"), false);
  assert.equal(play.button.disabled, true, "還沒開播：沒有東西可以播");
  assert.equal(play.text.textContent, "播放");
  assert.equal(play.button.dataset.state, "paused");
});

test("播放／暫停：切換 <video>，按鈕的狀態與文字跟著更新；被瀏覽器擋下時不丟出錯誤", async () => {
  const { video, play } = playback();
  video.srcObject = {};
  video.fire("loadstart");
  assert.equal(play.button.disabled, false);
  play.button.fire("click");
  assert.equal(video.plays, 1);
  assert.equal(play.button.dataset.state, "playing");
  assert.equal(play.text.textContent, "暫停");
  play.button.fire("click");
  assert.equal(video.paused, true);
  assert.equal(play.text.textContent, "播放");
  video.play = () => Promise.reject(new Error("NotAllowedError"));
  play.button.fire("click");
  await new Promise((resolve) => setImmediate(resolve));
});

test("靜音與音量：滑桿改音量並記住；拉到 0 等於靜音；取消靜音時音量是 0 就回到 50%", () => {
  const { video, mute, volume, storage } = playback();
  volume.value = "40";
  volume.fire("input");
  assert.equal(video.volume, 0.4);
  assert.equal(video.muted, false);
  assert.equal(storage.data.get(VOLUME_KEY), "0.4");
  assert.equal(volume.style["--volume"], "40%");
  mute.button.fire("click");
  assert.equal(video.muted, true);
  assert.equal(mute.button.dataset.state, "muted");
  assert.equal(mute.text.textContent, "取消靜音");
  assert.equal(volume.value, "0", "靜音時滑桿在最左邊");
  assert.equal(volume.getAttribute("aria-valuetext"), "靜音");
  mute.button.fire("click");
  assert.equal(video.muted, false);
  assert.equal(volume.value, "40", "取消靜音回到原本的音量");
  volume.value = "0";
  volume.fire("input");
  assert.equal(video.muted, true);
  mute.button.fire("click");
  assert.equal(video.volume, 0.5);
  assert.equal(mute.text.textContent, "靜音");
});

test("記住的音量：格式不符或讀取失敗時用 100%", () => {
  assert.equal(loadVolume(memoryStorage({ [VOLUME_KEY]: "0.3" })), 0.3);
  for (const raw of ["", "abc", "-1", "2"]) assert.equal(loadVolume(memoryStorage({ [VOLUME_KEY]: raw })), 1, raw);
  assert.equal(loadVolume(memoryStorage()), 1);
  assert.equal(loadVolume({ getItem() { throw new Error("blocked"); } }), 1);
  const { video } = playback(memoryStorage({ [VOLUME_KEY]: "0.25" }));
  assert.equal(video.volume, 0.25);
});

// ===== 齒輪選單的鍵盤操作 =====
function gearMenu({ navBottom = 64, menuTop = 520, fullscreen = false } = {}) {
  let focused = null;
  const item = (tagName, extra = {}) => ({
    tagName, disabled: false, hidden: false, closest: () => null, focus() { focused = this; }, ...extra,
  });
  const select = item("SELECT");
  const tts = item("BUTTON");
  const notify = item("BUTTON", { disabled: true });
  const crowd = item("INPUT");
  const badge = item("INPUT", { closest: (selector) => (selector === "[hidden]" ? {} : null) });
  const stats = item("INPUT");
  const panel = fakeElement();
  panel.querySelectorAll = () => [select, tts, notify, crowd, badge, stats];
  const summary = fakeElement("summary");
  summary.focus = () => { focused = summary; };
  const menu = fakeElement("details");
  menu.open = true;
  menu.getBoundingClientRect = () => ({ top: menuTop });
  const nav = { getBoundingClientRect: () => ({ bottom: navBottom }) };
  const gear = new GearMenu({ menu, summary, panel, nav }, { doc: { fullscreenElement: fullscreen ? {} : null } });
  const key = (target, name) => {
    const event = { key: name, target, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    for (const listener of (target === summary ? summary : panel).listeners.get("keydown") || []) listener(event);
    return event;
  };
  return { gear, menu, panel, summary, items: { select, tts, notify, crowd, badge, stats }, key, focused: () => focused };
}

test("齒輪選單：上下鍵在項目之間移動（跳過停用與收起的），Home／End 到頭尾；畫質清單的上下鍵留給清單本身", () => {
  const { items, key, focused, summary } = gearMenu();
  let event = key(items.tts, "ArrowDown");
  assert.equal(focused(), items.crowd, "跳過停用的提示音");
  assert.equal(event.defaultPrevented, true);
  key(items.crowd, "ArrowDown");
  assert.equal(focused(), items.stats, "跳過收起的畫質徽章開關");
  key(items.stats, "ArrowDown");
  assert.equal(focused(), items.select, "最後一項往下回到第一項");
  key(items.select, "ArrowUp");
  assert.equal(focused(), items.select, "畫質清單裡的上下鍵不移出清單");
  event = key(items.select, "ArrowDown");
  assert.equal(event.defaultPrevented, false, "交給清單本身換選項");
  key(items.crowd, "End");
  assert.equal(focused(), items.stats);
  key(items.stats, "Home");
  assert.equal(focused(), items.select);
  key(items.select, "Tab");
  assert.equal(focused(), items.select, "其他按鍵照常");
  key(summary, "ArrowDown");
  assert.equal(focused(), items.select, "在齒輪上按向下鍵進入選單");
});

test("齒輪選單：Esc 收起並把焦點放回齒輪；這個 Esc 標記為已處理（劇場模式不跟著離開）", () => {
  const { menu, items, key, focused, summary } = gearMenu();
  const event = key(items.crowd, "Escape");
  assert.equal(menu.open, false);
  assert.equal(focused(), summary);
  assert.equal(event.defaultPrevented, true);
});

test("齒輪選單：打開時限制高度，放在控制列與導覽列之間；全螢幕時不扣導覽列；至少 160px", () => {
  let fixture = gearMenu({ navBottom: 64, menuTop: 520 });
  fixture.menu.fire("toggle");
  assert.equal(fixture.panel.style.maxHeight, `${520 - 10 - 64 - 12}px`);
  fixture = gearMenu({ navBottom: 64, menuTop: 520, fullscreen: true });
  fixture.menu.fire("toggle");
  assert.equal(fixture.panel.style.maxHeight, `${520 - 10 - 12}px`);
  fixture = gearMenu({ navBottom: 64, menuTop: 150 });
  fixture.menu.fire("toggle");
  assert.equal(fixture.panel.style.maxHeight, "160px");
  fixture.menu.open = false;
  fixture.panel.style.maxHeight = "";
  fixture.menu.fire("toggle");
  assert.equal(fixture.panel.style.maxHeight, "", "收起時不計算");
});

// ===== 詳細統計資料 =====
function statsFixture(storage = memoryStorage()) {
  const page = fakeElement("main");
  const toggle = fakeElement("input");
  toggle.checked = false;
  const panel = fakeElement();
  panel.hidden = true;
  const close = fakeElement("button");
  const details = fakeElement("details");
  details.open = false;
  const badgeToggle = fakeElement("input");
  badgeToggle.checked = false;
  badgeToggle.dispatchEvent = (event) => badgeToggle.fire(event.type);
  const changes = [];
  badgeToggle.addEventListener("change", () => changes.push(badgeToggle.checked));
  let focused = null;
  const gear = { focus() { focused = "gear"; } };
  const stats = new StatsPanel({ page, toggle, panel, close, details, badgeToggle, gear }, { storage });
  return { stats, page, toggle, panel, close, details, badgeToggle, changes, storage, focused: () => focused };
}

test("詳細統計資料：預設關；打開時面板、畫質徽章與延遲數字一起出現，連線數據展開，記在這個瀏覽器", () => {
  const fixture = statsFixture();
  assert.equal(fixture.toggle.checked, false);
  assert.equal(fixture.panel.hidden, true);
  assert.equal(fixture.page.dataset.stats, "off", "畫質徽章與應援棒旁的延遲數字由 CSS 依 data-stats 隱藏");
  fixture.toggle.checked = true;
  fixture.toggle.fire("change");
  assert.equal(fixture.panel.hidden, false);
  assert.equal(fixture.page.dataset.stats, "on");
  assert.equal(fixture.details.open, true);
  assert.deepEqual(fixture.changes, [true], "畫質徽章的舊開關勾回來，quality-badge.js 才會顯示徽章");
  assert.equal(fixture.storage.data.get(STATS_KEY), "on");
  assert.equal(statsFixture(fixture.storage).panel.hidden, false, "下次開頁沿用");
});

test("詳細統計資料：面板的「關閉」與 Esc 關掉開關，焦點回到齒輪", () => {
  const fixture = statsFixture(memoryStorage({ [STATS_KEY]: "on" }));
  assert.equal(fixture.panel.hidden, false);
  fixture.close.fire("click");
  assert.equal(fixture.panel.hidden, true);
  assert.equal(fixture.toggle.checked, false);
  assert.equal(fixture.page.dataset.stats, "off");
  assert.equal(fixture.focused(), "gear");
  fixture.stats.set(true);
  const event = { key: "Escape", defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
  for (const listener of fixture.panel.listeners.get("keydown")) listener(event);
  assert.equal(fixture.panel.hidden, true);
  assert.equal(event.defaultPrevented, true, "這個 Esc 不再讓劇場模式離開");
});

test("詳細統計資料：讀不到儲存時當作關", () => {
  assert.equal(loadStatsEnabled({ getItem() { throw new Error("blocked"); } }), false);
  assert.equal(loadStatsEnabled(memoryStorage({ [STATS_KEY]: "yes" })), false);
});

// ===== 聊天室的字數 =====
test("字數只在超過 160 字時顯示：讀 chat.js 寫的「N / 200 字」", () => {
  assert.equal(COUNT_THRESHOLD, 160);
  assert.equal(parseCount("0 / 200 字"), 0);
  assert.equal(parseCount("161 / 200 字"), 161);
  assert.equal(parseCount("—"), 0);
  assert.equal(shouldShowCount(160), false);
  assert.equal(shouldShowCount(161), true);
  const output = fakeElement("output");
  output.textContent = "12 / 200 字";
  let notify;
  class Observer { constructor(callback) { notify = callback; } observe(node, options) { this.options = options; } }
  const observer = tidyCharacterCount(output, Observer);
  assert.equal(observer.options.characterData, true);
  assert.equal(output.dataset.show, "false");
  output.textContent = "171 / 200 字";
  notify();
  assert.equal(output.dataset.show, "true");
  output.textContent = "0 / 200 字";
  notify();
  assert.equal(output.dataset.show, "false", "送出後清空，字數又收起來");
});

test("聊天室整理只處理範本標了 data-tidy 的發言表單（觀看頁與聊天室頁共用）", () => {
  const output = fakeElement("output");
  output.textContent = "171 / 200 字";
  const page = (form) => ({ getElementById: (id) => ({ "chat-form": form, "character-count": output })[id] ?? null });
  const untidy = fakeElement("form");
  assert.equal(initChatTidy(page(untidy)), null);
  assert.equal(output.dataset.show, undefined, "沒標 data-tidy 的表單照舊");
  assert.equal(initChatTidy(page(null)), null, "訪客沒有發言表單");
  const tidy = fakeElement("form");
  tidy.dataset.tidy = "true";
  initChatTidy(page(tidy));
  assert.equal(output.dataset.show, "true");
});

// ===== 首頁縮圖：連麥並排只取中間兩格 =====
test("連麥並排時縮圖只取中間兩格（上下的底色不放進縮圖）；其他時候是整個畫面", () => {
  assert.deepEqual(splitPanel(1280, 720), { width: 640, height: 360, y: 180 });
  const canvas = { width: 1280, height: 720 };
  const pipeline = new FilterPipeline({}, canvas, { relay: null });
  assert.equal(pipeline.contentRegion(), null);
  pipeline.setGuest(null, null, { split: true });
  assert.deepEqual(pipeline.contentRegion(), { x: 0, y: 180, width: 1280, height: 360 }, "來賓暫時關鏡頭也是並排");
  pipeline.setGuest({}, null, { split: false });
  assert.equal(pipeline.contentRegion(), null, "分享螢幕時來賓在小視窗，畫面是完整的");
  canvas.width = 0;
  pipeline.setGuest({}, null, { split: true });
  assert.equal(pipeline.contentRegion(), null, "還沒有畫面");
});

test("縮圖的 region：夾在來源範圍內，畫出來是兩格並排的寬圖", async () => {
  assert.equal(clampRegion(null, 1280, 720), null);
  assert.deepEqual(clampRegion({ x: -5, y: 180, width: 2000, height: 360 }, 1280, 720), { x: 0, y: 180, width: 1280, height: 360 });
  assert.equal(clampRegion({ x: 0, y: 720, width: 1280, height: 360 }, 1280, 720), null, "沒有面積時用整張");
  const calls = [];
  const canvas = {
    getContext: () => ({
      set fillStyle(value) { calls.push(["fillStyle", value]); },
      fillRect: (...args) => calls.push(["fillRect", ...args]),
      drawImage: (...args) => calls.push(["drawImage", ...args]),
    }),
    toBlob: (callback) => callback({ type: "image/jpeg", size: 1000, arrayBuffer: async () => new ArrayBuffer(8) }),
  };
  const source = { width: 1280, height: 720 };
  const result = await encodeThumbnail(source, { createCanvas: () => canvas, region: { x: 0, y: 180, width: 1280, height: 360 } });
  assert.deepEqual([result.width, result.height], [640, 180]);
  assert.deepEqual(calls.at(-1), ["drawImage", source, 0, 180, 1280, 360, 0, 0, 640, 180]);
  calls.length = 0;
  const whole = await encodeThumbnail(source, { createCanvas: () => canvas });
  assert.deepEqual([whole.width, whole.height], [640, 360]);
  assert.deepEqual(calls.at(-1), ["drawImage", source, 0, 0, 640, 360], "沒有 region 時照舊");
});

// ===== 聊天室的禮物行 =====
test("禮物行：文字不變，畫面上拆成三段（🎁 只是裝飾、禮物、金額不拆行）", async () => {
  const source = await readFile(new URL("../static/js/chat.js", import.meta.url), "utf8");
  const node = () => {
    const element = {
      textContent: "", className: "", hidden: false, dataset: {}, style: {}, children: [], attributes: new Map(),
      scrollHeight: 0, scrollTop: 0, clientHeight: 0, listeners: new Map(),
      append(...nodes) { this.children.push(...nodes); },
      replaceChildren(...nodes) { this.children = nodes.length === 1 && nodes[0]?.isFragment ? [...nodes[0].children] : nodes; },
      setAttribute(name, value) { this.attributes.set(name, String(value)); },
      removeAttribute(name) { this.attributes.delete(name); },
      addEventListener(name, listener) { this.listeners.set(name, listener); },
      classList: { toggle() {} },
    };
    return element;
  };
  const elements = new Map(["messages", "connection-status", "empty-chat", "chat-pinned"].map((id) => [id, node()]));
  const handlers = new Map();
  const socket = {
    connected: false, id: "chat-1",
    on(name, callback) { handlers.set(name, callback); return this; },
    off() { return this; },
    connect() { this.connected = true; handlers.get("connect")?.(); return this; },
    disconnect() { this.connected = false; return this; },
    timeout() { return { emit() {} }; },
  };
  const context = vm.createContext({
    document: {
      body: { dataset: {} },
      getElementById: (id) => elements.get(id) ?? null,
      querySelector: () => node(),
      createElement: () => node(),
      createDocumentFragment: () => ({ isFragment: true, children: [], append(...nodes) { this.children.push(...nodes); } }),
      addEventListener() {}, removeEventListener() {}, dispatchEvent() {},
    },
    window: { addEventListener() {}, removeEventListener() {} },
    io: () => socket,
    setTimeout, clearTimeout, console,
  });
  vm.runInContext(source, context);
  handlers.get("chat:history")({ messages: [{ id: 1, nickname: "甲", content: "嗨", created_at: "2026-12-01T00:00:00.000+00:00" }] });
  handlers.get("chat:gift")({ id: 7, nickname: "乙", gift_code: "rocket", gift_name: "火箭", emoji: "🚀", price: 200,
    created_at: "2026-12-01T00:00:01.000+00:00" });
  const row = elements.get("messages").children.find((item) => item.dataset.giftId === "7");
  const body = row.children[1];
  assert.equal(body.textContent, "🎁 送了 🚀 火箭（NT$200）", "整行文字不變（Codex 的測試也檢查）");
  assert.deepEqual(body.children.map((part) => [part.className, part.textContent]), [
    ["gift-line-icon", "🎁 "], ["gift-line-name", "送了 🚀 火箭"], ["gift-line-amount", "（NT$200）"],
  ]);
  assert.equal(body.children[0].attributes.get("aria-hidden"), "true", "🎁 不給螢幕閱讀器重複念");
});

// ===== 環境光 =====
const { AMBIENT_INTERVAL_MS, AMBIENT_KEY, AmbientLight, loadAmbientEnabled, shouldRun } = await import("../static/js/ambient-light.js");

function ambientFixture({ storage = memoryStorage(), reducedMotion = false } = {}) {
  const intervals = new Map();
  let next = 0;
  const saved = { setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval };
  globalThis.setInterval = (callback, delay) => { const id = ++next; intervals.set(id, { callback, delay }); return id; };
  globalThis.clearInterval = (id) => { intervals.delete(id); };
  const video = fakeElement("video");
  Object.assign(video, { paused: true, ended: false, readyState: 0 });
  const draws = [];
  const canvas = fakeElement("canvas");
  canvas.hidden = true;
  canvas.getContext = () => ({ drawImage: (...args) => draws.push(args) });
  const doc = fakeElement();
  doc.visibilityState = "visible";
  doc.fullscreenElement = null;
  const player = fakeElement();
  const toggle = fakeElement("input");
  const light = new AmbientLight({ video, canvas, player, toggle }, { doc, storage, reducedMotion: () => reducedMotion });
  const play = () => { video.paused = false; video.readyState = 4; video.fire("playing"); };
  const restore = () => Object.assign(globalThis, saved);
  return { light, video, canvas, doc, player, toggle, draws, intervals, play, storage, restore };
}

test("環境光：開著、分頁在前景、影片在播、不是全螢幕時才持續更新", () => {
  assert.equal(shouldRun({ enabled: true, playing: true }), true);
  for (const off of [{ enabled: false }, { hidden: true }, { playing: false }, { fullscreen: true }]) {
    assert.equal(shouldRun({ enabled: true, playing: true, ...off }), false, JSON.stringify(off));
  }
});

test("環境光：影片開始播放後每 250 ms 畫一次 16×9；暫停、背景、全螢幕時停止，回來時繼續", () => {
  const f = ambientFixture();
  try {
    assert.equal(f.canvas.width, 16);
    assert.equal(f.canvas.height, 9);
    assert.equal(f.intervals.size, 0, "還沒播放：不更新");
    assert.equal(f.canvas.hidden, true, "還沒有畫面：不顯示");
    f.play();
    assert.equal(f.intervals.size, 1);
    assert.equal([...f.intervals.values()][0].delay, AMBIENT_INTERVAL_MS);
    assert.deepEqual(f.draws[0].slice(1), [0, 0, 16, 9]);
    assert.equal(f.canvas.hidden, false);
    f.video.paused = true;
    f.video.fire("pause");
    assert.equal(f.intervals.size, 0, "暫停：停止更新");
    assert.equal(f.canvas.hidden, false, "最後一張留著");
    f.video.paused = false;
    f.video.fire("play");
    assert.equal(f.intervals.size, 1);
    f.doc.visibilityState = "hidden";
    f.doc.fire("visibilitychange");
    assert.equal(f.intervals.size, 0, "分頁在背景：停止");
    f.doc.visibilityState = "visible";
    f.doc.fire("visibilitychange");
    assert.equal(f.intervals.size, 1);
    f.doc.fullscreenElement = f.player;
    f.doc.fire("fullscreenchange");
    assert.equal(f.intervals.size, 0, "全螢幕：停止");
    f.doc.fullscreenElement = null;
    f.doc.fire("fullscreenchange");
    assert.equal(f.intervals.size, 1);
    f.video.fire("emptied");
    f.video.paused = true;
    f.video.fire("pause");
    assert.equal(f.canvas.hidden, true, "沒有影音（停播、換場）：收起光暈");
  } finally {
    f.restore();
  }
});

test("環境光：齒輪選單可以關閉，偏好記在這個瀏覽器；讀不到儲存時照常開著", () => {
  const f = ambientFixture();
  try {
    f.play();
    assert.equal(f.toggle.checked, true, "預設開");
    f.toggle.checked = false;
    f.toggle.fire("change");
    assert.equal(f.intervals.size, 0);
    assert.equal(f.canvas.hidden, true);
    assert.equal(f.storage.data.get(AMBIENT_KEY), "off");
  } finally {
    f.restore();
  }
  const g = ambientFixture({ storage: memoryStorage({ [AMBIENT_KEY]: "off" }) });
  try {
    g.play();
    assert.equal(g.toggle.checked, false);
    assert.equal(g.intervals.size, 0);
    assert.equal(g.draws.length, 0);
  } finally {
    g.restore();
  }
  assert.equal(loadAmbientEnabled({ getItem() { throw new Error("blocked"); } }), true);
});

test("環境光：減少動態時只取一次、不更新", () => {
  const f = ambientFixture({ reducedMotion: true });
  try {
    f.play();
    assert.equal(f.draws.length, 1);
    assert.equal(f.intervals.size, 0);
    f.video.fire("playing");
    f.video.fire("loadeddata");
    assert.equal(f.draws.length, 1, "之後不再畫");
    assert.equal(f.canvas.hidden, false);
  } finally {
    f.restore();
  }
});

// ===== 主播預覽的圖示開關 =====
const { renderToggleLabel } = await import("../static/js/danmaku.js");

test("主播預覽的圖示開關：文字寫進隱藏文字，名稱與滑鼠提示跟著狀態；沒有隱藏文字時照舊寫進按鈕", () => {
  const { button, text } = iconButton("彈幕：開");
  renderToggleLabel(button, "彈幕：關");
  assert.equal(text.textContent, "彈幕：關");
  assert.equal(button.children.length, 2, "圖示還在");
  assert.equal(button.getAttribute("aria-label"), "彈幕：關");
  assert.equal(button.title, "彈幕：關");
  const plain = { textContent: "", attributes: new Map(), setAttribute(name, value) { this.attributes.set(name, value); } };
  renderToggleLabel(plain, "語音：不支援");
  assert.equal(plain.textContent, "語音：不支援");
  assert.equal(plain.attributes.get("aria-label"), "語音：不支援");
  assert.doesNotThrow(() => renderToggleLabel(null, "x"));
});
