/** 劇場模式模組測試：假的根元素、按鈕與 localStorage，不開啟瀏覽器。 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  THEATER_CLASS, THEATER_PREFERENCE_KEY, TheaterMode, loadTheaterPreference, storeTheaterPreference,
} from "../static/js/theater.js";

function fakeRoot() {
  const classes = new Set();
  return { classes, classList: { toggle: (name, active) => (active ? classes.add(name) : classes.delete(name), active) } };
}

function fakeButton() {
  return {
    textContent: "", title: "", attributes: new Map(), listeners: new Map(),
    setAttribute(name, value) { this.attributes.set(name, value); },
    addEventListener(name, listener) { this.listeners.set(name, listener); },
    click() { this.listeners.get("click")?.({ type: "click" }); },
  };
}

function withStorage(storage, body) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, writable: true, value: storage });
  try {
    return body();
  } finally {
    if (saved) Object.defineProperty(globalThis, "localStorage", saved);
    else delete globalThis.localStorage;
  }
}

function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return { values, getItem: (key) => (values.has(key) ? values.get(key) : null), setItem: (key, value) => values.set(key, String(value)) };
}

test("預設關閉；只有存成 on 才開啟，localStorage 不存在或丟例外時維持關閉", () => {
  withStorage(memoryStorage(), () => assert.equal(loadTheaterPreference(), false));
  withStorage(memoryStorage({ [THEATER_PREFERENCE_KEY]: "on" }), () => assert.equal(loadTheaterPreference(), true));
  withStorage(memoryStorage({ [THEATER_PREFERENCE_KEY]: "yes" }), () => assert.equal(loadTheaterPreference(), false));
  withStorage(undefined, () => {
    assert.equal(loadTheaterPreference(), false);
    assert.doesNotThrow(() => storeTheaterPreference(true));
  });
  const blocked = { getItem() { throw new Error("test-only blocked"); }, setItem() { throw new Error("test-only blocked"); } };
  withStorage(blocked, () => {
    assert.equal(loadTheaterPreference(), false);
    assert.doesNotThrow(() => storeTheaterPreference(true));
  });
});

test("按鈕切換根元素的 class、文字與 aria-pressed，並記住偏好", () => withStorage(memoryStorage(), () => {
  const root = fakeRoot();
  const button = fakeButton();
  const theater = new TheaterMode({ root, button });
  assert.equal(theater.enabled, false);
  assert.equal(button.textContent, "劇場模式：關");
  assert.equal(button.attributes.get("aria-pressed"), "false");
  button.click();
  assert.ok(root.classes.has(THEATER_CLASS));
  assert.equal(button.textContent, "劇場模式：開");
  assert.equal(button.attributes.get("aria-pressed"), "true");
  assert.match(button.title, /Esc/);
  assert.equal(globalThis.localStorage.values.get(THEATER_PREFERENCE_KEY), "on");
  button.click();
  assert.equal(root.classes.has(THEATER_CLASS), false);
  assert.equal(globalThis.localStorage.values.get(THEATER_PREFERENCE_KEY), "off");
}));

test("Esc 只在劇場模式中離開；其他按鍵、已被處理的按鍵不動作", () => withStorage(memoryStorage(), () => {
  const root = fakeRoot();
  const theater = new TheaterMode({ root, button: fakeButton() }, { enabled: true });
  assert.ok(root.classes.has(THEATER_CLASS), "依偏好直接開啟");
  assert.equal(theater.handleKey({ key: "Enter" }), false);
  assert.equal(theater.handleKey({ key: "Escape", defaultPrevented: true }), false);
  assert.equal(theater.handleKey(undefined), false);
  assert.ok(root.classes.has(THEATER_CLASS));
  assert.equal(theater.handleKey({ key: "Escape" }), true);
  assert.equal(root.classes.has(THEATER_CLASS), false);
  assert.equal(theater.handleKey({ key: "Escape" }), false, "已經是一般版面");
}));

test("頁面缺少按鈕或根元素時不出錯", () => withStorage(undefined, () => {
  const theater = new TheaterMode({ root: null, button: null }, { enabled: true });
  assert.equal(theater.enabled, true);
  assert.doesNotThrow(() => theater.toggle());
  assert.equal(theater.enabled, false);
}));
