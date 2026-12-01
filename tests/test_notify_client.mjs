/** 即時通知（notify.js）前端測試：假的 DOM、假時鐘與假的桌面通知，不開瀏覽器。 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  DESKTOP_KEY, INFO_TIMEOUT_MS, MAX_VISIBLE, NotificationCenter, SOUND_KEYS, initNotify, remainingSeconds,
} from "../static/js/notify.js";

// 等目前排定的 Promise 都跑完（不推進假時鐘）。
const flush = () => new Promise((resolve) => { setImmediate(resolve); });

function makeClock(start = 100_000) {
  let now = start;
  let nextId = 0;
  const timers = new Map();
  return {
    timers,
    now: () => now,
    setTimeout: (callback, delay = 0) => { nextId += 1; timers.set(nextId, { callback, at: now + delay }); return nextId; },
    clearTimeout: (id) => { timers.delete(id); },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].callback();
      }
      now = target;
    },
  };
}

function makeElement(tag = "div") {
  const listeners = new Map();
  const classes = new Set();
  const node = {
    tagName: tag.toUpperCase(), className: "", textContent: "", hidden: false, title: "", type: "", disabled: false,
    dataset: {}, attributes: new Map(), children: [], parentNode: null, removed: false,
    classList: { add: (name) => classes.add(name), contains: (name) => classes.has(name) },
    setAttribute(name, value) { this.attributes.set(name, String(value)); },
    getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; },
    append(...children) {
      for (const child of children) {
        child.parentNode?.children.splice(child.parentNode.children.indexOf(child), 1);
        child.parentNode = this;
        this.children.push(child);
      }
    },
    replaceChildren(...children) {
      for (const child of this.children) child.parentNode = null;
      this.children = [];
      this.append(...children);
    },
    remove() {
      this.removed = true;
      if (!this.parentNode) return;
      this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1);
      this.parentNode = null;
    },
    addEventListener(name, listener) { listeners.set(name, [...(listeners.get(name) || []), listener]); },
    dispatch(name, event = {}) { for (const listener of listeners.get(name) || []) listener({ type: name, ...event }); },
    click() { this.dispatch("click"); },
  };
  return node;
}

function makeDocument({ studio = false, title = "主播後台｜StreamTogether" } = {}) {
  const listeners = new Map();
  const body = makeElement("body");
  const doc = {
    body, hidden: false, title, fullscreenElement: null, ids: new Map(),
    createElement: (tag) => makeElement(tag),
    getElementById: (id) => doc.ids.get(id) || null,
    querySelector: (selector) => (selector === ".studio-page" && studio ? body : null),
    addEventListener(name, listener) { listeners.set(name, [...(listeners.get(name) || []), listener]); },
    dispatch(name) { for (const listener of listeners.get(name) || []) listener({ type: name }); },
  };
  return doc;
}

function makeStorage(initial = {}, { broken = false } = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem(key) { if (broken) throw new Error("test-only: storage blocked"); return data.has(key) ? data.get(key) : null; },
    setItem(key, value) { if (broken) throw new Error("test-only: storage blocked"); data.set(key, String(value)); },
  };
}

// 假的桌面通知 API：記錄 requestPermission 次數與發出的通知。
function makeDesktop(permission = "default", answer = "granted") {
  const created = [];
  function FakeNotification(title, options) {
    this.title = title;
    this.options = options;
    this.closed = false;
    created.push(this);
  }
  FakeNotification.prototype.close = function close() { this.closed = true; };
  FakeNotification.permission = permission;
  FakeNotification.requests = 0;
  FakeNotification.requestPermission = () => {
    FakeNotification.requests += 1;
    FakeNotification.permission = answer;
    return Promise.resolve(answer);
  };
  FakeNotification.created = created;
  return FakeNotification;
}

function makeCenter({ page = "studio", storage = makeStorage(), desktop = null, maxVisible } = {}) {
  const doc = makeDocument({ studio: page === "studio" });
  const clock = makeClock();
  const beeps = [];
  const win = { focused: 0, focus() { this.focused += 1; } };
  const center = new NotificationCenter({
    page, doc, win, storage, now: clock.now, setTimer: clock.setTimeout, clearTimer: clock.clearTimeout,
    DesktopNotification: desktop, beep: (kind) => beeps.push(kind), ...(maxVisible ? { maxVisible } : {}),
  });
  return { center, doc, clock, beeps, win, storage };
}

const cards = (center) => center.list.children;
const visibleCards = (center) => center.list.children.filter((card) => !card.hidden);
const titleOf = (card) => card.children[0].children[0].textContent;
const buttonsOf = (card) => card.children[3].children;
const closeOf = (card) => card.children[0].children[1];
const countdownOf = (card) => card.children[2];

test("最多同時顯示 3 則，其餘顯示「還有 N 則」；前面的移除後下一則補上", () => {
  const { center } = makeCenter();
  assert.equal(MAX_VISIBLE, 3);
  assert.equal(center.root.hidden, true, "沒有通知時整個堆疊隱藏");
  for (let index = 1; index <= 5; index += 1) assert.equal(center.show({ key: `k${index}`, kind: "action", title: `第 ${index} 則` }), "shown");
  assert.equal(cards(center).length, 5);
  assert.deepEqual(visibleCards(center).map(titleOf), ["第 1 則", "第 2 則", "第 3 則"], "先到的先顯示");
  assert.equal(center.more.hidden, false);
  assert.equal(center.more.textContent, "還有 2 則");
  center.remove("k1");
  assert.deepEqual(visibleCards(center).map(titleOf), ["第 2 則", "第 3 則", "第 4 則"]);
  assert.equal(center.more.textContent, "還有 1 則");
  center.remove("k2");
  assert.equal(center.more.hidden, true);
  assert.equal(center.root.getAttribute("aria-live"), "polite");
});

test("同一個 key 只更新內容、不重複跳；使用者關掉的 key 在來源 remove 之前不再跳", () => {
  const { center, beeps } = makeCenter();
  center.setSound(true);
  beeps.length = 0;
  assert.equal(center.show({ key: "req", kind: "action", title: "甲 申請上台" }), "shown");
  const node = cards(center)[0];
  assert.equal(center.show({ key: "req", kind: "action", title: "甲 申請上台（更新）" }), "updated");
  assert.equal(cards(center).length, 1);
  assert.equal(cards(center)[0], node, "同一個節點");
  assert.equal(titleOf(node), "甲 申請上台（更新）");
  assert.deepEqual(beeps, ["action"], "更新不再響");
  closeOf(node).click();
  assert.equal(cards(center).length, 0);
  assert.equal(center.show({ key: "req", kind: "action", title: "甲 申請上台" }), "closed", "關掉後不再跳");
  center.remove("req");
  assert.equal(center.show({ key: "req", kind: "action", title: "甲 又申請上台" }), "shown", "來源移除（例如申請已處理）後可以再跳");
});

test("按 × 或 Esc 只關通知，不會呼叫拒絕；按鈕呼叫當下最新的函式，disabled 時不呼叫", () => {
  const { center } = makeCenter();
  const calls = [];
  const spec = (tag) => ({
    key: "req", kind: "action", title: "甲 申請上台",
    actions: [
      { label: "同意", primary: true, onClick: () => calls.push(`approve-${tag}`) },
      { label: "拒絕", onClick: () => calls.push(`reject-${tag}`) },
    ],
  });
  center.show(spec("v1"));
  const node = cards(center)[0];
  const [approve, reject] = buttonsOf(node);
  assert.deepEqual([approve.textContent, reject.textContent], ["同意", "拒絕"]);
  assert.equal(approve.type, "button", "原生按鈕：鍵盤可操作");
  center.show(spec("v2"));
  assert.equal(buttonsOf(cards(center)[0])[0], approve, "文字沒變時不重建按鈕（焦點不跳走）");
  approve.click();
  reject.click();
  assert.deepEqual(calls, ["approve-v2", "reject-v2"]);
  center.show({ ...spec("v3"), actions: [{ label: "同意", primary: true, disabled: true, onClick: () => calls.push("x") }, spec("v3").actions[1]] });
  approve.click();
  assert.equal(calls.length, 2, "disabled 的按鈕不呼叫");
  closeOf(node).click();
  assert.equal(calls.length, 2, "× 不呼叫任何按鈕");
  center.remove("req");
  center.show(spec("v4"));
  let prevented = false;
  cards(center)[0].dispatch("keydown", { key: "Escape", preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(cards(center).length, 0, "Esc 關掉");
  assert.equal(calls.length, 2, "Esc 不代表拒絕");
  assert.equal(closeOf(node).getAttribute("aria-label"), "關閉通知");
});

test("有期限的通知顯示倒數，每秒更新；到期自動移除並通知來源", () => {
  const { center, clock } = makeCenter();
  let expired = 0;
  center.show({ key: "invite", kind: "action", title: "主播 邀請你上台", deadline: clock.now() + 3000, onExpire: () => { expired += 1; } });
  const node = cards(center)[0];
  assert.equal(countdownOf(node).hidden, false);
  assert.equal(countdownOf(node).textContent, "剩 3 秒");
  clock.advance(1000);
  assert.equal(countdownOf(node).textContent, "剩 2 秒");
  clock.advance(1500);
  assert.equal(countdownOf(node).textContent, "剩 1 秒");
  clock.advance(500);
  assert.equal(cards(center).length, 0, "到期移除");
  assert.equal(expired, 1);
  assert.equal(clock.timers.size, 0, "沒有留下計時器");
  assert.equal(center.show({ key: "late", kind: "action", title: "已過期", deadline: clock.now() - 1 }), "expired", "已過期的不跳");
  assert.equal(remainingSeconds(clock.now() + 1, clock.now()), 1);
});

test("一般資訊幾秒後自動消失，沒有倒數與按鈕", () => {
  const { center, clock } = makeCenter();
  center.show({ key: "info", title: "「甲」已上台" });
  const node = cards(center)[0];
  assert.equal(node.className, "notify-card notify-info");
  assert.equal(countdownOf(node).hidden, true);
  assert.equal(node.children[3].hidden, true);
  clock.advance(INFO_TIMEOUT_MS - 1);
  assert.equal(cards(center).length, 1);
  clock.advance(1);
  assert.equal(cards(center).length, 0);
  assert.equal(center.show({ key: "info", title: "「甲」已上台" }), "closed", "同一則資訊不重複跳");
});

test("全螢幕時把容器移進 fullscreenElement；影片元素全螢幕時留在原處；離開後移回 body", () => {
  const { center, doc } = makeCenter({ page: "watch" });
  assert.equal(center.root.parentNode, doc.body);
  const player = makeElement("div");
  doc.fullscreenElement = player;
  doc.dispatch("fullscreenchange");
  assert.equal(center.root.parentNode, player);
  doc.fullscreenElement = null;
  doc.dispatch("fullscreenchange");
  assert.equal(center.root.parentNode, doc.body);
  doc.fullscreenElement = makeElement("video");
  doc.dispatch("fullscreenchange");
  assert.equal(center.root.parentNode, doc.body, "<video> 不能放子元素");
});

test("主播後台：分頁在背景時標題前加「(N) 」，回到分頁清除；觀看頁不改標題", () => {
  const { center, doc } = makeCenter({ page: "studio" });
  center.show({ key: "a", kind: "action", title: "前景時來的" });
  assert.equal(doc.title, "主播後台｜StreamTogether", "前景時不加");
  doc.hidden = true;
  center.show({ key: "b", kind: "action", title: "甲 申請上台" });
  center.show({ key: "c", title: "「甲」已上台" });
  center.show({ key: "b", kind: "action", title: "甲 申請上台" });
  assert.equal(doc.title, "(2) 主播後台｜StreamTogether", "同一個 key 更新不重複算");
  doc.hidden = false;
  doc.dispatch("visibilitychange");
  assert.equal(doc.title, "主播後台｜StreamTogether");
  const watch = makeCenter({ page: "watch" });
  watch.doc.hidden = true;
  watch.center.show({ key: "x", kind: "action", title: "主播 邀請你上台" });
  assert.equal(watch.doc.title, "主播後台｜StreamTogether");
});

test("桌面通知：沒按按鈕不呼叫 requestPermission；按了才請求；只在背景時發，點通知回到分頁；再按一次關閉", async () => {
  const desktop = makeDesktop("default", "granted");
  const storage = makeStorage();
  const { center, doc, win } = makeCenter({ page: "studio", desktop, storage });
  const button = makeElement("button");
  center.attachDesktopButton(button);
  doc.hidden = true;
  center.show({ key: "a", kind: "action", title: "甲 申請上台" });
  assert.equal(desktop.requests, 0, "沒有使用者動作不請求權限");
  assert.equal(desktop.created.length, 0);
  assert.equal(button.textContent, "開啟桌面通知");
  button.click();
  await flush();
  assert.equal(desktop.requests, 1);
  assert.equal(button.textContent, "桌面通知：開");
  assert.equal(storage.data.get(DESKTOP_KEY), "on");
  doc.hidden = false;
  center.show({ key: "b", kind: "action", title: "前景" });
  assert.equal(desktop.created.length, 0, "前景時不發桌面通知");
  doc.hidden = true;
  center.show({ key: "c", kind: "action", title: "乙 點了《小幸運》", body: "開始唱或跳過" });
  assert.equal(desktop.created.length, 1);
  assert.deepEqual([desktop.created[0].title, desktop.created[0].options.tag], ["乙 點了《小幸運》", "c"]);
  desktop.created[0].onclick();
  assert.equal(win.focused, 1, "點通知回到分頁");
  center.remove("c");
  assert.equal(desktop.created[0].closed, true, "來源移除時也關掉桌面通知");
  button.click();
  await flush();
  assert.equal(button.textContent, "開啟桌面通知");
  assert.equal(desktop.requests, 1, "關閉不需要再請求");
  center.show({ key: "d", kind: "action", title: "關掉後" });
  assert.equal(desktop.created.length, 1);
  const blocked = makeCenter({ page: "studio", desktop: makeDesktop("denied") });
  const blockedButton = makeElement("button");
  blocked.center.attachDesktopButton(blockedButton);
  assert.equal(blockedButton.disabled, true);
  assert.equal(blockedButton.textContent, "桌面通知已被瀏覽器封鎖");
  const none = makeCenter({ page: "studio", desktop: null });
  const noneButton = makeElement("button");
  none.center.attachDesktopButton(noneButton);
  assert.equal(noneButton.textContent, "這個瀏覽器不支援桌面通知");
});

test("提示音預設關；按鈕切換並存在 localStorage（兩頁分開）；開著時新通知才響；storage 壞掉也不會出錯", () => {
  const storage = makeStorage();
  const { center, beeps } = makeCenter({ page: "studio", storage });
  const button = makeElement("button");
  center.attachSoundButton(button);
  assert.equal(button.textContent, "提示音：關");
  assert.equal(button.getAttribute("aria-pressed"), "false");
  center.show({ key: "a", kind: "action", title: "不響" });
  assert.deepEqual(beeps, []);
  button.click();
  assert.equal(button.textContent, "提示音：開");
  assert.equal(storage.data.get(SOUND_KEYS.studio), "on");
  assert.deepEqual(beeps, ["info"], "打開時在點擊內響一聲");
  center.show({ key: "b", kind: "action", title: "響兩聲" });
  center.show({ key: "c", title: "響一聲" });
  assert.deepEqual(beeps, ["info", "action", "info"]);
  assert.equal(makeCenter({ page: "watch", storage }).center.soundOn, false, "觀看頁另存 key");
  const broken = makeCenter({ storage: makeStorage({}, { broken: true }) });
  assert.doesNotThrow(() => broken.center.setSound(true));
  assert.equal(broken.center.soundOn, true);
});

test("initNotify：依頁面接上按鈕，觀看頁沒有桌面通知；沒有 document 時不建立", () => {
  const studio = makeDocument({ studio: true });
  const sound = makeElement("button");
  const desktopButton = makeElement("button");
  studio.ids.set("notify-sound", sound);
  studio.ids.set("notify-desktop", desktopButton);
  const center = initNotify(studio, { storage: makeStorage(), DesktopNotification: makeDesktop(), beep: () => {} });
  assert.equal(center.page, "studio");
  assert.equal(sound.textContent, "提示音：關");
  assert.equal(desktopButton.textContent, "開啟桌面通知");
  assert.equal(center.root.parentNode, studio.body);
  const watchDoc = makeDocument();
  const watchDesktop = makeElement("button");
  watchDoc.ids.set("notify-desktop", watchDesktop);
  assert.equal(initNotify(watchDoc, { storage: makeStorage(), beep: () => {} }).page, "watch");
  assert.equal(watchDesktop.textContent, "", "觀看頁不接桌面通知");
  assert.equal(initNotify(undefined), null);
});

test("文字一律用 textContent：通知相關的程式都不使用 innerHTML", async () => {
  const { center } = makeCenter();
  center.show({ key: "xss", kind: "action", title: "<img src=x onerror=alert(1)> 申請上台", body: "<b>粗體</b>",
    actions: [{ label: "<i>同意</i>", onClick: () => {} }] });
  const node = cards(center)[0];
  assert.equal(titleOf(node), "<img src=x onerror=alert(1)> 申請上台");
  assert.equal(buttonsOf(node)[0].textContent, "<i>同意</i>");
  for (const name of ["notify.js", "cohost-host.js", "cohost-guest.js", "songs.js"]) {
    const source = await readFile(new URL(`../static/js/${name}`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /innerHTML|outerHTML|insertAdjacentHTML/, name);
  }
  const notify = await readFile(new URL("../static/js/notify.js", import.meta.url), "utf8");
  assert.doesNotMatch(notify, /captureStream|filter-canvas|getContext\(/, "通知不畫進送出的影像");
});
