/** 質感播放器（PREMIUM-PLAYER.md）的前端測試：假的 DOM、假計時器與假 storage，不開瀏覽器。 */
import assert from "node:assert/strict";
import test from "node:test";

import { IDLE_DELAY_MS, IdleControls, mirrorLabel, shouldStayVisible } from "../static/js/watch-ui.js";
import { GearMenu, PlaybackControls, VOLUME_KEY, loadVolume } from "../static/js/player-controls.js";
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
