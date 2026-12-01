/** 播放器全螢幕（player-fullscreen.js，#106）前端測試：假的 DOM 與全螢幕 API，不開瀏覽器。 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  ESC_GRACE_MS, FULLSCREEN_CLASS, LABELS, PlayerFullscreen, fullscreenApi, initPlayerFullscreen, isTypingTarget,
} from "../static/js/player-fullscreen.js";
import { THEATER_CLASS, TheaterMode } from "../static/js/theater.js";

const settle = () => new Promise((resolve) => { setImmediate(resolve); });

function makeEvent(type, props = {}) {
  return {
    type, key: undefined, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, repeat: false,
    isComposing: false, defaultPrevented: false, target: null, ...props,
    preventDefault() { this.defaultPrevented = true; },
  };
}

function makeClassList() {
  const names = new Set();
  return {
    names,
    add: (...items) => { for (const item of items) names.add(item); },
    remove: (...items) => { for (const item of items) names.delete(item); },
    contains: (name) => names.has(name),
    toggle(name, force) {
      const on = force ?? !names.has(name);
      if (on) names.add(name);
      else names.delete(name);
      return on;
    },
  };
}

const EDITABLE_TAGS = new Set(["INPUT", "TEXTAREA", "SELECT"]);

function makeElement(tag, parent = null) {
  const listeners = new Map();
  const element = {
    tagName: tag.toUpperCase(), parent, hidden: false, textContent: "", title: "", isContentEditable: false,
    attributes: new Map(), classList: makeClassList(),
    setAttribute(name, value) { this.attributes.set(name, String(value)); },
    getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; },
    addEventListener(name, listener) { listeners.set(name, [...(listeners.get(name) || []), listener]); },
    dispatch(name, props = {}) {
      const event = makeEvent(name, { target: this, ...props });
      for (const listener of listeners.get(name) || []) listener(event);
      return event;
    },
    click() { return this.dispatch("click"); },
    // 只認 player-fullscreen.js 用到的那個選擇器：輸入框、文字區、選單、可編輯區（往上找）。
    closest() {
      for (let node = this; node; node = node.parent) {
        const editable = node.attributes.has("contenteditable") && node.attributes.get("contenteditable") !== "false";
        if (EDITABLE_TAGS.has(node.tagName) || editable) return node;
      }
      return null;
    },
  };
  return element;
}

// standard：fullscreenEnabled／exitFullscreen；prefixed：webkit 前綴（舊版 Safari）。
function makeDocument({ standard = true, prefixed = false, enabled = true } = {}) {
  const listeners = new Map();
  const doc = {
    fullscreenElement: null, webkitFullscreenElement: null, activeElement: null, exits: 0,
    addEventListener(name, listener) { listeners.set(name, [...(listeners.get(name) || []), listener]); },
    dispatch(name, props = {}) {
      const event = makeEvent(name, props);
      for (const listener of listeners.get(name) || []) listener(event);
      return event;
    },
  };
  if (standard) {
    doc.fullscreenEnabled = enabled;
    doc.exitFullscreen = () => { doc.exits += 1; return Promise.resolve(); };
  }
  if (prefixed) {
    doc.webkitFullscreenEnabled = enabled;
    doc.webkitExitFullscreen = () => { doc.exits += 1; };
  }
  return doc;
}

function makePlayer({ standard = true, prefixed = false, reject = false } = {}) {
  const player = makeElement("section");
  player.requests = [];
  if (standard) {
    player.requestFullscreen = (options) => {
      player.requests.push(options);
      return reject ? Promise.reject(new Error("test-only: permission denied")) : Promise.resolve();
    };
  }
  if (prefixed) player.webkitRequestFullscreen = () => { player.requests.push("webkit"); };
  return player;
}

function makeVideo({ nativeFullscreen = false } = {}) {
  const video = makeElement("video");
  video.controlsList = makeClassList();
  video.nativeCalls = 0;
  if (nativeFullscreen) video.webkitEnterFullscreen = () => { video.nativeCalls += 1; };
  return video;
}

function setup(options = {}) {
  const doc = makeDocument(options);
  const player = makePlayer(options);
  const video = makeVideo(options);
  const button = makeElement("button");
  let time = 10_000;
  const clock = { now: () => time, advance: (ms) => { time += ms; } };
  const fullscreen = new PlayerFullscreen({ doc, player, video, button, now: clock.now });
  // 瀏覽器真的進入／離開全螢幕（例如按 Esc）：改 fullscreenElement 並發出事件。
  const enter = (prefixed = false) => {
    if (prefixed) doc.webkitFullscreenElement = player;
    else doc.fullscreenElement = player;
    doc.dispatch(prefixed ? "webkitfullscreenchange" : "fullscreenchange");
  };
  const leave = (prefixed = false) => {
    doc.fullscreenElement = null;
    doc.webkitFullscreenElement = null;
    doc.dispatch(prefixed ? "webkitfullscreenchange" : "fullscreenchange");
  };
  const key = (key, props = {}) => doc.dispatch("keydown", { key, target: props.target ?? player, ...props });
  return { doc, player, video, button, fullscreen, clock, enter, leave, key };
}

test("支援元素全螢幕：顯示按鈕、隱藏原生的全螢幕按鈕；按下時讓 #watch-player 全螢幕，再按一次離開", async () => {
  const { player, video, button, doc, enter, leave } = setup();
  assert.equal(button.hidden, false);
  assert.equal(video.controlsList.contains("nofullscreen"), true, "原生控制列不再有全螢幕按鈕");
  assert.deepEqual([button.textContent, button.getAttribute("aria-label"), button.title],
    [LABELS.enter.text, LABELS.enter.text, LABELS.enter.title]);
  button.click();
  await settle();
  assert.deepEqual(player.requests, [{ navigationUI: "hide" }], "對整個播放器（不是 <video>）要求全螢幕");
  enter();
  assert.equal(player.classList.contains(FULLSCREEN_CLASS), true);
  assert.deepEqual([button.textContent, button.getAttribute("aria-label"), button.title],
    [LABELS.exit.text, LABELS.exit.text, LABELS.exit.title]);
  button.click();
  await settle();
  assert.equal(doc.exits, 1);
  leave();
  assert.equal(player.classList.contains(FULLSCREEN_CLASS), false);
  assert.equal(button.textContent, LABELS.enter.text);
});

test("瀏覽器自己離開全螢幕（Esc）：按鈕回到「全螢幕」、拿掉 is-fullscreen；別的元素全螢幕不算", () => {
  const { player, button, doc, enter, leave } = setup();
  enter();
  leave();
  assert.deepEqual([button.textContent, button.getAttribute("aria-label")], [LABELS.enter.text, LABELS.enter.text]);
  assert.equal(player.classList.contains(FULLSCREEN_CLASS), false);
  doc.fullscreenElement = makeElement("div");
  doc.dispatch("fullscreenchange");
  assert.equal(button.textContent, LABELS.enter.text, "是別的元素全螢幕");
});

test("F 鍵切換全螢幕；在輸入框、聊天室、選單、可編輯區打字，或按著 Ctrl／Alt／Meta、輸入法組字、長按時不觸發", async () => {
  const { player, doc, key, enter } = setup();
  const pressed = key("f");
  assert.equal(pressed.defaultPrevented, true);
  assert.equal(player.requests.length, 1);
  enter();
  key("F", { shiftKey: true });
  await settle();
  assert.equal(doc.exits, 1, "大寫 F 也可以，全螢幕中按是離開");

  const chat = makeElement("form");
  const typing = [
    ["聊天輸入框", makeElement("input", chat)],
    ["文字區", makeElement("textarea")],
    ["畫質選單", makeElement("select")],
    ["可編輯區裡的文字", makeElement("span", Object.assign(makeElement("div"), {}))],
  ];
  typing[3][1].parent.setAttribute("contenteditable", "true");
  const before = [player.requests.length, doc.exits];
  for (const [label, target] of typing) {
    const event = key("f", { target });
    assert.equal(event.defaultPrevented, false, label);
  }
  for (const [label, props] of [
    ["Ctrl+F 是瀏覽器的尋找", { ctrlKey: true }], ["Meta+F", { metaKey: true }], ["Alt+F", { altKey: true }],
    ["輸入法組字中", { isComposing: true }], ["長按重複", { repeat: true }], ["其他快捷鍵已處理", { defaultPrevented: true }],
  ]) {
    key("f", props);
    assert.deepEqual([player.requests.length, doc.exits], before, label);
  }
  doc.activeElement = makeElement("textarea");
  key("f", { target: player });
  assert.deepEqual([player.requests.length, doc.exits], before, "焦點在文字區");
  assert.equal(isTypingTarget(null), false);
});

test("雙擊影片：攔下影片自己的全螢幕，改成整個播放器全螢幕；全螢幕中雙擊離開", async () => {
  const { player, video, doc, enter } = setup();
  const first = video.dispatch("dblclick");
  assert.equal(first.defaultPrevented, true, "不進入只有影片的原生全螢幕");
  assert.equal(player.requests.length, 1);
  enter();
  video.dispatch("dblclick");
  await settle();
  assert.equal(doc.exits, 1);
});

test("全螢幕中按 Esc 不讓劇場模式跟著關掉；離開全螢幕後，劇場模式照舊；沒有全螢幕時 Esc 照舊離開劇場模式", () => {
  const { doc, player, enter, leave, clock } = setup();
  const root = makeElement("main");
  const theaterButton = makeElement("button");
  const theater = new TheaterMode({ root, button: theaterButton }, { enabled: true, key: "test-only-theater" });
  // watch.js 在 window 上處理 keydown（劇場模式的 Esc），document 上的 player-fullscreen.js 先處理。
  const escape = () => {
    const event = doc.dispatch("keydown", { key: "Escape", target: player });
    theater.handleKey(event);
    return event;
  };
  enter();
  assert.equal(root.classList.contains(THEATER_CLASS), true, "進入全螢幕不改劇場模式");
  assert.equal(escape().defaultPrevented, true);
  assert.equal(theater.enabled, true, "全螢幕中的 Esc 屬於全螢幕");
  leave();
  assert.equal(escape().defaultPrevented, true, "剛用 Esc 離開全螢幕，同一個 Esc 不關劇場模式");
  assert.equal(theater.enabled, true);
  assert.equal(root.classList.contains(THEATER_CLASS), true, "離開全螢幕後劇場模式照舊");
  clock.advance(ESC_GRACE_MS);
  assert.equal(escape().defaultPrevented, false);
  assert.equal(theater.enabled, false, "之後的 Esc 照舊離開劇場模式");
  theaterButton.click();
  assert.equal(player.classList.contains(FULLSCREEN_CLASS), false, "切換劇場模式不會進入全螢幕");
});

test("不支援元素全螢幕（iPhone Safari）：保留原生影片全螢幕，不隱藏原生按鈕、不攔截雙擊；按鈕與 F 鍵改用影片的原生全螢幕", () => {
  const { video, button, key } = setup({ standard: false, nativeFullscreen: true });
  assert.equal(video.controlsList.contains("nofullscreen"), false, "原生的全螢幕按鈕留著");
  assert.equal(button.hidden, false);
  assert.deepEqual([button.textContent, button.title], [LABELS.video.text, LABELS.video.title]);
  button.click();
  assert.equal(video.nativeCalls, 1);
  key("f");
  assert.equal(video.nativeCalls, 2);
  const tap = video.dispatch("dblclick");
  assert.equal(tap.defaultPrevented, false, "雙擊照瀏覽器原本的行為");
  assert.equal(video.nativeCalls, 2);

  const none = setup({ standard: false });
  assert.equal(none.button.hidden, true, "連影片全螢幕都沒有：不顯示按鈕");
  assert.equal(none.key("f").defaultPrevented, false, "F 鍵不做事");
  assert.equal(none.video.controlsList.contains("nofullscreen"), false);
});

test("舊版 Safari 的 webkit 前綴；fullscreenEnabled 是 false（iframe 沒有 allowfullscreen）時當作不支援", async () => {
  const prefixed = setup({ standard: false, prefixed: true });
  assert.equal(prefixed.button.hidden, false);
  prefixed.button.click();
  await settle();
  assert.deepEqual(prefixed.player.requests, ["webkit"]);
  prefixed.enter(true);
  assert.equal(prefixed.button.textContent, LABELS.exit.text);
  prefixed.button.click();
  await settle();
  assert.equal(prefixed.doc.exits, 1);
  prefixed.leave(true);
  assert.equal(prefixed.button.textContent, LABELS.enter.text);

  const blocked = setup({ enabled: false, nativeFullscreen: true });
  assert.equal(fullscreenApi(blocked.doc, blocked.player), null);
  assert.equal(blocked.button.textContent, LABELS.video.text, "改用影片的原生全螢幕");
  assert.equal(fullscreenApi(makeDocument(), makeElement("div")), null, "元素沒有 requestFullscreen");
});

test("瀏覽器拒絕全螢幕時不丟出例外，按鈕維持「全螢幕」", async () => {
  const { button, player, fullscreen } = setup({ reject: true });
  button.click();
  await settle();
  assert.equal(player.requests.length, 1);
  assert.equal(button.textContent, LABELS.enter.text);
  await assert.doesNotReject(fullscreen.toggle());
});

test("只切換全螢幕，不碰播放、連線與 getStats；找不到播放器時不啟用", async () => {
  const source = await readFile(new URL("../static/js/player-fullscreen.js", import.meta.url), "utf8");
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  assert.doesNotMatch(code, /srcObject|\.play\(|\.pause\(|getStats|RTCPeerConnection|socket|innerHTML/);
  const doc = makeDocument();
  doc.getElementById = () => null;
  assert.equal(initPlayerFullscreen(doc), null);
  assert.equal(initPlayerFullscreen(undefined), null);
  assert.equal(globalThis.StreamTogetherPlayerFullscreen, undefined, "node 裡沒有 document，不自動啟用");
});
