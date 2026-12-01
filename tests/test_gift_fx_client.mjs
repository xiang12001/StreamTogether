/** 3D 禮物特效的調度（gift-fx.js，#94）前端測試：假的 3D 元件、假計時器、假 DOM 與假 storage，不開 WebGL。 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { GIFT_ALERT_RUSH_MS, MAX_GIFT_COMBO, MAX_QUEUED_GIFT_ALERTS } from "../static/js/gifts.js";
import {
  DEFAULT_GIFT_FX_MODE, DEGRADE_REASONS, ENGINE_LOAD_TIMEOUT_MS, FRAME_BUDGET_MS, FrameMonitor, GIFT_3D_TIERS,
  GIFT_FX_DEGRADED_KEY, GIFT_FX_MODE_KEYS, GIFT_QUEUE_TTL_MS, GiftFx, LEGACY_GIFT_FX_KEYS, OUTBOUND_CPU_SAMPLES,
  OUTBOUND_FPS_RATIO, OUTBOUND_MIN_BASELINE_FPS, OUTBOUND_SAMPLE_MS, OUTBOUND_SLOW_SAMPLES, OutboundMonitor,
  PIXEL_RATIO_CAP, WARMUP_FALLBACK_DELAY_MS, WARMUP_IDLE_TIMEOUT_MS, attachGiftFx, giftFxDuration, giftTier,
  loadGiftFxMode, nextGiftFxMode, outboundVideo, storeGiftFxMode,
} from "../static/js/gift-fx.js";

// 等目前排定的 Promise 都跑完（macrotask 之前會先清空 microtask）；不會推進假時鐘。
const settle = () => new Promise((resolve) => { setImmediate(resolve); });

// 可手動前進的時鐘與計時器。
function makeClock(start = 1_000) {
  let now = start;
  let nextId = 0;
  const timers = new Map();
  return {
    timers,
    now: () => now,
    setTimeout: (callback, delay = 0) => { nextId += 1; timers.set(nextId, { callback, at: now + delay, delay }); return nextId; },
    clearTimeout: (id) => { timers.delete(id); },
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

function makeElement(tag = "div") {
  const listeners = new Map();
  const classes = new Set();
  const node = {
    tagName: tag.toUpperCase(), textContent: "", value: "", hidden: false, title: "", children: [], parent: null,
    attributes: new Map(), dataset: {}, style: {}, offsetWidth: 0, removed: false,
    classList: {
      add: (name) => classes.add(name), remove: (name) => classes.delete(name), contains: (name) => classes.has(name),
    },
    setAttribute(name, value) { this.attributes.set(name, String(value)); },
    getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; },
    removeAttribute(name) { this.attributes.delete(name); },
    append(...children) { for (const child of children) { child.parent = this; this.children.push(child); } },
    replaceChildren(...children) { this.children = []; this.append(...children); },
    after(sibling) {
      const siblings = this.parent.children;
      siblings.splice(siblings.indexOf(this) + 1, 0, sibling);
      sibling.parent = this.parent;
    },
    remove() {
      this.removed = true;
      if (!this.parent) return;
      this.parent.children.splice(this.parent.children.indexOf(this), 1);
      this.parent = null;
    },
    addEventListener(name, listener) { listeners.set(name, [...(listeners.get(name) || []), listener]); },
    dispatch(name, extra = {}) { for (const listener of listeners.get(name) || []) listener({ type: name, ...extra }); },
    click() { this.dispatch("click"); },
  };
  return node;
}

function makeDocument() {
  const listeners = new Map();
  const doc = {
    hidden: false, ids: new Map(),
    createElement: (tag) => makeElement(tag),
    getElementById: (id) => doc.ids.get(id) || null,
    addEventListener(name, listener) { listeners.set(name, [...(listeners.get(name) || []), listener]); },
    dispatch(name) { for (const listener of listeners.get(name) || []) listener({ type: name }); },
  };
  return doc;
}

// idle：給陣列時提供 requestIdleCallback（只記錄，由測試決定何時執行）；沒給時和沒有 requestIdleCallback 的瀏覽器一樣。
// frames：給陣列時提供 requestAnimationFrame（同樣只記錄）。
function makeWindow(devicePixelRatio = 2, { idle = null, frames = null } = {}) {
  const listeners = new Map();
  const win = {
    devicePixelRatio,
    addEventListener(name, listener) { listeners.set(name, [...(listeners.get(name) || []), listener]); },
    dispatch(name, extra = {}) { for (const listener of listeners.get(name) || []) listener({ type: name, ...extra }); },
  };
  if (idle) win.requestIdleCallback = (callback, options) => { idle.push({ callback, options }); return idle.length; };
  if (frames) win.requestAnimationFrame = (callback) => { frames.push(callback); return frames.length; };
  return win;
}

function makeStorage(initial = {}, { broken = false } = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem(key) { if (broken) throw new Error("test-only: storage blocked"); return data.has(key) ? data.get(key) : null; },
    setItem(key, value) { if (broken) throw new Error("test-only: storage blocked"); data.set(key, String(value)); },
  };
}

// 記錄呼叫的平面特效（介面同 GiftAlerts）。
function makeAlerts(doc) {
  const stage = makeElement("div");
  const container = makeElement("div");
  stage.append(container);
  return {
    container, stage, enabled: true, shown: [], cleared: 0,
    show(data) { this.shown.push(data); return this.enabled ? "shown" : "off"; },
    clear() { this.cleared += 1; },
    setEnabled(enabled) { this.enabled = enabled === true; },
  };
}

// 假的 3D 元件：記錄播放、連送、暫停與釋放；options 是 gift-fx.js 傳進來的畫布、pixelRatio 與回呼。
function makeEngineLoader({ fail = false, throwOnCreate = false, pending = false, prepare = null } = {}) {
  const engines = [];
  let release;
  const gate = pending ? new Promise((resolve) => { release = resolve; }) : null;
  const loader = async () => {
    loader.calls += 1;
    if (gate) await gate;
    if (fail) throw new Error("test-only: import failed");
    return (options) => {
      if (throwOnCreate) throw new Error("test-only: Error creating WebGL context");
      const engine = {
        options, plays: [], combos: [], stopped: 0, paused: 0, resumed: 0, disposed: 0,
        play(item) { this.plays.push(item); }, combo(count) { this.combos.push(count); },
        stop() { this.stopped += 1; }, pause() { this.paused += 1; }, resume() { this.resumed += 1; },
        dispose() { this.disposed += 1; },
      };
      if (prepare) engine.prepare = prepare;
      engines.push(engine);
      return engine;
    };
  };
  loader.calls = 0;
  loader.engines = engines;
  loader.release = () => release?.();
  return loader;
}

// warm（預設 true）：建立後先暖機完成，測試從「3D 已就緒」開始；false 時由測試自己控制暖機。
async function makeFx(options = {}) {
  const doc = options.doc || makeDocument();
  const win = options.win || makeWindow(options.devicePixelRatio ?? 2);
  const clock = options.clock || makeClock();
  const alerts = options.alerts || makeAlerts(doc);
  const storage = options.storage || makeStorage();
  const session = options.session || makeStorage();
  const loader = options.loader || makeEngineLoader();
  const toggle = makeElement("button");
  const fx = new GiftFx({
    page: options.page || "watch", alerts, toggle, preview: options.preview || null, doc, win, storage, session,
    loadEngine: loader, now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    webgl: () => options.webgl ?? true, reducedMotion: () => options.reducedMotion?.() ?? false,
    ...(options.sessions ? { sessions: options.sessions } : {}),
  });
  if (options.warm !== false) await fx.warmUp();
  return { fx, doc, win, clock, alerts, storage, session, loader, toggle, engine: () => loader.engines.at(-1) };
}

const gift = (sender, code, price, extra = {}) => ({
  sender, color: "#a970ff", gift: { code, name: code, emoji: "🎁", price }, ...extra,
});

// ===== 等級 =====
test("等級依價格選擇：500 皇冠、200 火箭、50 蛋糕、其他玫瑰（邊界值）", () => {
  const cases = [[10, "rose"], [49, "rose"], [50, "cake"], [199, "cake"], [200, "rocket"], [499, "rocket"],
    [500, "crown"], [100_000, "crown"]];
  for (const [price, name] of cases) assert.equal(giftTier(price).name, name, String(price));
  assert.deepEqual(GIFT_3D_TIERS.map((tier) => tier.duration), [5000, 4000, 3500, 2500]);
});

test("未知價格：缺少、非數字或負數用最低一級；不認識的禮物代號照價格分級", async () => {
  for (const price of [undefined, null, Number.NaN, "500", -1, 0]) assert.equal(giftTier(price).name, "rose", String(price));
  const { fx, engine } = await makeFx();
  assert.equal(fx.show(gift("甲", "unicorn", 300)), "shown");
  assert.equal(engine().plays[0].tier, "rocket", "沒寫死代號：300 點落在火箭級");
});

// ===== 排隊與連送 =====
test("排隊時縮短：開始播放時後面還有人排隊，就用 GiftAlerts 的 1.5 秒", () => {
  const rose = GIFT_3D_TIERS.at(-1);
  assert.equal(giftFxDuration(rose, 0), 2500);
  assert.equal(giftFxDuration(rose, 1), GIFT_ALERT_RUSH_MS);
});

test("一次播一則，其餘排隊；排隊中的下一則用縮短時間", async () => {
  const { fx, clock, engine } = await makeFx();
  assert.equal(fx.show(gift("甲", "crown", 500)), "shown");
  assert.equal(fx.show(gift("乙", "rose", 10)), "queued");
  assert.equal(fx.show(gift("丙", "cake", 50)), "queued");
  assert.equal(engine().plays.length, 1, "暖機後開演不用等");
  assert.equal(engine().plays[0].duration, 5000);
  clock.advance(5000);
  assert.equal(engine().plays.length, 2);
  assert.equal(engine().plays[1].tier, "rose");
  assert.equal(engine().plays[1].duration, GIFT_ALERT_RUSH_MS, "後面還有丙在排隊");
  clock.advance(GIFT_ALERT_RUSH_MS);
  assert.equal(engine().plays[2].duration, 3500, "最後一則沒人排隊，用原本長度");
  assert.ok(engine().stopped >= 2, "每段結束都會 stop（釋放這一段的資源）");
});

test("連送不重播：同一人同一種禮物只加次數、加粒子並讓 ×N 跳動", async () => {
  const { fx, engine } = await makeFx();
  fx.show(gift("甲", "rocket", 200));
  assert.equal(fx.show(gift("甲", "rocket", 200)), "combo");
  assert.equal(fx.show(gift("甲", "rocket", 200)), "combo");
  assert.equal(engine().plays.length, 1, "不重播");
  assert.deepEqual(engine().combos, [2, 3], "每次連送加一次粒子");
  assert.equal(fx.stage.count.textContent, "×3");
  assert.equal(fx.stage.count.hidden, false);
  assert.equal(fx.stage.count.classList.contains("is-bumped"), true);
  assert.equal(fx.show(gift("乙", "rocket", 200)), "queued", "不同人另外排隊");
  assert.equal(fx.show(gift("乙", "rocket", 200)), "combo", "排隊中的最後一則也能併");
  assert.equal(fx.queue[0].count, 2);
  assert.deepEqual(engine().combos, [2, 3], "排隊中的併入不加粒子");
});

test("連送上限 99：超過後另起一則", async () => {
  const { fx } = await makeFx();
  fx.show(gift("甲", "rose", 10));
  for (let index = 1; index < MAX_GIFT_COMBO; index += 1) assert.equal(fx.show(gift("甲", "rose", 10)), "combo");
  assert.equal(fx.current.event.count, MAX_GIFT_COMBO);
  assert.equal(fx.show(gift("甲", "rose", 10)), "queued");
});

test("佇列上限與 GiftAlerts 相同：播放 1 則＋排隊 10 則，第 12 則丟掉", async () => {
  const { fx } = await makeFx();
  assert.equal(MAX_QUEUED_GIFT_ALERTS, 10);
  fx.show(gift("觀眾0", "rose", 10));
  for (let index = 1; index <= MAX_QUEUED_GIFT_ALERTS; index += 1) {
    assert.equal(fx.show(gift(`觀眾${index}`, "rose", 10)), "queued");
  }
  assert.equal(fx.show(gift("觀眾11", "rose", 10)), "dropped");
  assert.equal(fx.queue.length, MAX_QUEUED_GIFT_ALERTS);
});

test("格式不對的事件不播；名稱與 ×N 只用 textContent", async () => {
  const { fx } = await makeFx();
  assert.equal(fx.show({ gift: { name: "玫瑰", emoji: "🌹" } }), "dropped");
  assert.equal(fx.show(null), "dropped");
  fx.show(gift("<img src=x onerror=alert(1)>", "cake", 50, { color: "red; background:url(x)" }));
  assert.equal(fx.stage.sender.textContent, "<img src=x onerror=alert(1)>");
  assert.equal(fx.stage.sender.style.color, "", "顏色格式不符時不套用");
  assert.equal(fx.stage.action.textContent, "送了 cake");
});

// ===== 暖機 =====
test("頁面 load 之後閒置時才暖機（requestIdleCallback，最多等 5 秒）；沒有 requestIdleCallback 就等 1.5 秒", async () => {
  const idle = [];
  const win = makeWindow(2, { idle });
  const { fx, loader } = await makeFx({ win, warm: false });
  assert.equal(loader.calls, 0, "頁面載入時不下載 Three.js");
  assert.equal(fx.warm.state, "idle");
  win.dispatch("load");
  assert.equal(fx.warm.state, "scheduled");
  assert.equal(idle.length, 1);
  assert.equal(idle[0].options.timeout, WARMUP_IDLE_TIMEOUT_MS);
  assert.equal(loader.calls, 0, "還沒閒置");
  idle[0].callback();
  await settle();
  assert.equal(loader.calls, 1);
  assert.equal(fx.warm.state, "ready");
  win.dispatch("load");
  assert.equal(idle.length, 1, "只暖機一次");
  fx.show(gift("甲", "rose", 10));
  fx.show(gift("乙", "cake", 50));
  assert.equal(loader.engines.length, 1, "整頁共用一個 3D 元件");

  const plain = await makeFx({ warm: false });
  plain.win.dispatch("load");
  plain.clock.advance(WARMUP_FALLBACK_DELAY_MS - 1);
  assert.equal(plain.loader.calls, 0);
  plain.clock.advance(1);
  await settle();
  assert.equal(plain.loader.calls, 1);
  assert.equal(plain.fx.warm.state, "ready");

  const loaded = makeDocument();
  loaded.readyState = "complete";
  const late = await makeFx({ doc: loaded, warm: false });
  assert.equal(late.fx.warm.state, "scheduled", "掛上時頁面已經 load 完：直接排");
});

test("暖機依序：載入 Three.js → 建立 3D 元件 → 編譯著色器；各段時間記在 warm.phases，並用 performance.mark 標出", async () => {
  const clock = makeClock();
  const loader = makeEngineLoader({ prepare: () => { clock.advance(30); return Promise.resolve(); } });
  const { fx } = await makeFx({ loader, clock, warm: false });
  const before = performance.getEntriesByName("gift-fx:warmup-end").length;
  const engine = await fx.warmUp();
  assert.equal(engine, loader.engines[0]);
  assert.equal(engine.options.canvas, fx.stage.canvas, "畫布在暖機時建立，交給 3D 元件");
  assert.equal(fx.warm.state, "ready");
  assert.equal(fx.warm.phases.compileMs, 30);
  assert.equal(fx.warm.phases.totalMs, 30);
  for (const name of ["warmup-start", "import-start", "import-end", "renderer-start", "renderer-end", "compile-start",
    "compile-end", "warmup-end"]) {
    assert.ok(performance.getEntriesByName(`gift-fx:${name}`).length > 0, name);
  }
  assert.equal(performance.getEntriesByName("gift-fx:warmup-end").length, before + 1);
  assert.equal(await fx.warmUp(), engine, "已就緒：直接回傳同一個 3D 元件");
  assert.equal(loader.calls, 1);
});

test("暖機最後讓文字層與畫布先出現一下（文字層 1% 不透明、不念給螢幕閱讀器），兩幀＋0.1 秒後收起；分頁隱藏時最多等 0.4 秒", async () => {
  const frames = [];
  const runFrame = () => { const callbacks = frames.splice(0); for (const callback of callbacks) callback(16); };
  const { fx, clock } = await makeFx({ win: makeWindow(2, { frames }), warm: false });
  const ready = fx.warmUp();
  await settle();
  const { root, caption, sender, action } = fx.stage;
  assert.equal(root.dataset.warming, "", "出現中（CSS 讓它 visibility: visible、文字層 opacity 0.01）");
  assert.equal(fx.warm.state, "loading");
  assert.equal(sender.textContent, "預覽");
  assert.equal(action.textContent, "送了 皇冠級");
  assert.deepEqual([caption.getAttribute("aria-live"), caption.getAttribute("aria-hidden")], ["off", "true"]);
  runFrame();
  runFrame();
  clock.advance(99);
  await settle();
  assert.equal(fx.warm.state, "loading", "兩幀之後再停 0.1 秒");
  clock.advance(1);
  assert.equal(await ready, fx.engine);
  assert.equal(root.dataset.warming, undefined);
  assert.equal(sender.textContent, "", "示範文字清掉");
  assert.deepEqual([caption.getAttribute("aria-live"), caption.getAttribute("aria-hidden")], ["polite", null]);
  assert.equal(fx.warm.state, "ready");
  assert.equal(clock.timers.size, 0, "沒有留下計時器");
  assert.equal(typeof fx.warm.phases.preshowMs, "number");

  const hidden = await makeFx({ win: makeWindow(2, { frames: [] }), warm: false });
  const hiddenReady = hidden.fx.warmUp();
  await settle();
  hidden.clock.advance(400);
  assert.equal(await hiddenReady, hidden.fx.engine, "畫面不更新（分頁隱藏）也會完成");
  assert.equal(hidden.fx.stage.root.dataset.warming, undefined);
});

test("暖機完成前收到的禮物用平面特效、不等；完成後的禮物用 3D；編譯失敗也照常就緒", async () => {
  let finish;
  const warming = new Promise((resolve) => { finish = resolve; });
  const loader = makeEngineLoader({ prepare: () => warming });
  const { fx, alerts } = await makeFx({ loader, warm: false });
  const ready = fx.warmUp();
  await settle();
  assert.equal(fx.warm.state, "loading", "還在編譯著色器");
  assert.equal(fx.show(gift("甲", "crown", 500)), "flat");
  assert.equal(alerts.shown.length, 1);
  assert.equal(loader.engines[0].plays.length, 0);
  finish();
  assert.equal(await ready, loader.engines[0]);
  assert.equal(fx.show(gift("乙", "crown", 500)), "shown");
  assert.equal(loader.engines[0].plays.length, 1);
  const failing = makeEngineLoader({ prepare: () => Promise.reject(new Error("test-only: compile failed")) });
  const other = await makeFx({ loader: failing });
  assert.equal(other.fx.warm.state, "ready");
  assert.equal(other.fx.show(gift("甲", "rose", 10)), "shown");
  assert.equal(other.fx.degradedReason, null);
});

test("偏好是簡易／關、減少動態、沒有 WebGL 或這次瀏覽已降級時不暖機，也不下載 Three.js；切回 3D 才暖機", async () => {
  for (const [label, options, reason] of [
    ["簡易", { storage: makeStorage({ [GIFT_FX_MODE_KEYS.watch]: "simple" }) }, "mode-simple"],
    ["關", { storage: makeStorage({ [GIFT_FX_MODE_KEYS.watch]: "off" }) }, "mode-off"],
    ["減少動態", { reducedMotion: () => true }, "reduced-motion"],
    ["沒有 WebGL", { webgl: false }, "no-webgl"],
    ["已降級", { session: makeStorage({ [GIFT_FX_DEGRADED_KEY]: "slow" }) }, "slow"],
  ]) {
    const { fx, win, loader, clock } = await makeFx({ ...options, warm: false });
    win.dispatch("load");
    clock.advance(WARMUP_FALLBACK_DELAY_MS * 2);
    await settle();
    assert.equal(loader.calls, 0, label);
    assert.deepEqual([fx.warm.state, fx.warm.reason], ["skipped", reason], label);
  }
  const { fx, win, loader, clock, toggle } = await makeFx({
    storage: makeStorage({ [GIFT_FX_MODE_KEYS.watch]: "simple" }), warm: false,
  });
  win.dispatch("load");
  toggle.click();
  assert.equal(fx.warm.state, "skipped", "切到關也不暖機");
  toggle.click();
  assert.equal(fx.mode, "3d");
  assert.equal(fx.warm.state, "scheduled", "切回 3D 時排暖機");
  clock.advance(WARMUP_FALLBACK_DELAY_MS);
  await settle();
  assert.equal(loader.calls, 1);
  assert.equal(fx.warm.state, "ready");
});

test("主播頁也在 load 之後用 requestIdleCallback 暖機，不等第一次預覽或送禮；存過簡易／關、減少動態、沒有 WebGL 時不暖機", async () => {
  const idle = [];
  const { fx, win, loader, toggle } = await makeFx({ page: "studio", win: makeWindow(1, { idle }), warm: false });
  assert.equal(toggle.textContent, "禮物特效：3D");
  assert.deepEqual([loader.calls, fx.warm.state], [0, "idle"], "load 之前不暖機");
  win.dispatch("load");
  assert.equal(fx.warm.state, "scheduled");
  assert.deepEqual(idle.map((entry) => entry.options), [{ timeout: WARMUP_IDLE_TIMEOUT_MS }]);
  idle[0].callback();
  await settle();
  assert.deepEqual([loader.calls, fx.warm.state], [1, "ready"]);
  assert.equal(fx.show(gift("甲", "crown", 500)), "shown", "開播後第一個禮物就是 3D");

  for (const [label, options, reason] of [
    ["存過簡易", { storage: makeStorage({ [GIFT_FX_MODE_KEYS.studio]: "simple" }) }, "mode-simple"],
    ["存過關", { storage: makeStorage({ [GIFT_FX_MODE_KEYS.studio]: "off" }) }, "mode-off"],
    ["舊的兩段開關選了關", { storage: makeStorage({ [LEGACY_GIFT_FX_KEYS.studio]: "off" }) }, "mode-off"],
    ["減少動態", { reducedMotion: () => true }, "reduced-motion"],
  ]) {
    const queued = [];
    const other = await makeFx({ page: "studio", win: makeWindow(1, { idle: queued }), warm: false, ...options });
    other.win.dispatch("load");
    assert.equal(queued.length, 0, label);
    assert.equal(other.loader.calls, 0, label);
    assert.deepEqual([other.fx.warm.state, other.fx.warm.reason], ["skipped", reason], label);
  }
  const queued = [];
  const noWebgl = await makeFx({ page: "studio", win: makeWindow(1, { idle: queued }), warm: false, webgl: false });
  noWebgl.win.dispatch("load");
  queued[0].callback();
  await settle();
  assert.equal(noWebgl.loader.calls, 0, "沒有 WebGL：不下載 Three.js");
  assert.deepEqual([noWebgl.fx.warm.state, noWebgl.fx.warm.reason], ["skipped", "no-webgl"]);
});

// ===== 退路 =====
test("沒有 WebGL：改用平面 GiftAlerts，不下載 Three.js", async () => {
  const { fx, alerts, loader, toggle } = await makeFx({ webgl: false });
  assert.equal(fx.show(gift("甲", "crown", 500)), "flat");
  assert.equal(alerts.shown.length, 1);
  assert.equal(loader.calls, 0);
  assert.equal(fx.degradedReason, "no-webgl");
  assert.match(toggle.title, /不支援 WebGL/);
});

test("prefers-reduced-motion：不暖機、改用平面；關掉減少動態後下一則先用平面並排暖機，完成後恢復 3D", async () => {
  let reduce = true;
  const { fx, alerts, loader, clock, engine } = await makeFx({ reducedMotion: () => reduce });
  assert.equal(loader.calls, 0);
  assert.deepEqual([fx.warm.state, fx.warm.reason], ["skipped", "reduced-motion"]);
  assert.equal(fx.show(gift("甲", "crown", 500)), "flat");
  reduce = false;
  assert.equal(fx.show(gift("乙", "crown", 500)), "flat", "暖機完成前不等");
  assert.equal(alerts.shown.length, 2);
  assert.equal(fx.warm.state, "scheduled");
  clock.advance(WARMUP_FALLBACK_DELAY_MS);
  await settle();
  assert.equal(fx.show(gift("丙", "crown", 500)), "shown");
  assert.equal(engine().plays.length, 1);
  reduce = true;
  assert.equal(fx.show(gift("丁", "rose", 10)), "flat", "就緒後每則仍看系統設定");
});

test("webglcontextlost：正在播與排隊的交給平面特效（含連送次數），之後都用平面，並釋放 WebGL", async () => {
  const { fx, alerts, engine } = await makeFx();
  fx.show(gift("甲", "crown", 500));
  fx.show(gift("甲", "crown", 500));
  fx.show(gift("乙", "rose", 10));
  engine().options.onContextLost();
  assert.equal(fx.degradedReason, "context-lost");
  assert.deepEqual(alerts.shown.map((data) => data.sender), ["甲", "甲", "乙"], "連送 2 次也交給平面特效併成 ×2");
  assert.equal(engine().disposed, 1);
  assert.equal(fx.stage, null, "畫布移除");
  assert.deepEqual([fx.warm.state, fx.warm.reason], ["skipped", "context-lost"]);
  assert.equal(fx.show(gift("丙", "cake", 50)), "flat");
});

test("幀時間過長：連續 3 秒平均每幀超過 33 ms 才降級，並記在這次瀏覽", async () => {
  const session = makeStorage();
  const { fx, alerts, engine } = await makeFx({ session });
  fx.show(gift("甲", "crown", 500));
  const { onFrame } = engine().options;
  let time = 0;
  const run = (seconds, frameMs) => {
    for (let elapsed = 0; elapsed < seconds * 1000; elapsed += frameMs) { time += frameMs; onFrame(time); }
  };
  run(2, 40);
  run(1, 16);
  assert.equal(fx.degradedReason, null, "中間有一秒正常就重算");
  run(2, 40);
  assert.equal(fx.degradedReason, null, "2 秒還不夠");
  run(1.2, 40);
  assert.equal(fx.degradedReason, "slow");
  assert.equal(session.data.get(GIFT_FX_DEGRADED_KEY), "slow");
  assert.equal(alerts.shown.length, 1, "正在播的皇冠改用平面特效");
  const reloaded = await makeFx({ session });
  assert.equal(reloaded.fx.show(gift("乙", "rose", 10)), "flat", "重新整理後這次瀏覽仍用平面");
  assert.equal(reloaded.loader.calls, 0, "也不暖機");
});

test("幀時間監看：分頁切換造成的長間隔不算，30 fps 剛好不降級", () => {
  const monitor = new FrameMonitor();
  let time = 0;
  monitor.frame(time);
  for (let index = 0; index < 400; index += 1) {
    time += index % 50 === 49 ? 5_000 : 33;
    assert.equal(monitor.frame(time), false);
  }
  assert.equal(FRAME_BUDGET_MS, 33);
});

test("暖機時 Three.js 載入失敗、逾時或建立 WebGLRenderer 失敗：改用平面特效、不再重試，頁面不會壞", async () => {
  const failed = await makeFx({ loader: makeEngineLoader({ fail: true }) });
  assert.equal(failed.fx.degradedReason, "load-failed");
  assert.deepEqual([failed.fx.warm.state, failed.fx.warm.reason], ["failed", "load-failed"]);
  assert.equal(failed.fx.show(gift("甲", "crown", 500)), "flat");
  assert.equal(await failed.fx.warmUp(), null);
  assert.equal(failed.loader.calls, 1, "不再重試");

  const slow = await makeFx({ loader: makeEngineLoader({ pending: true }), warm: false });
  const pendingWarm = slow.fx.warmUp();
  assert.equal(slow.fx.show(gift("甲", "crown", 500)), "flat", "暖機中的禮物不等");
  slow.clock.advance(ENGINE_LOAD_TIMEOUT_MS);
  assert.equal(await pendingWarm, null);
  assert.equal(slow.fx.degradedReason, "load-failed");
  assert.equal(slow.alerts.shown.length, 1);

  const noContext = await makeFx({ loader: makeEngineLoader({ throwOnCreate: true }) });
  assert.equal(noContext.fx.degradedReason, "no-webgl");
  assert.equal(noContext.fx.stage, null, "畫布移除");
  assert.equal(noContext.fx.show(gift("甲", "crown", 500)), "flat");
});

// ===== 三段偏好 =====
test("三段偏好：觀看頁與主播頁都預設 3D；按鈕依序 3D → 簡易 → 關，存在 localStorage", async () => {
  assert.deepEqual(DEFAULT_GIFT_FX_MODE, { watch: "3d", studio: "3d" });
  assert.equal(nextGiftFxMode("3d"), "simple");
  assert.equal(nextGiftFxMode("simple"), "off");
  assert.equal(nextGiftFxMode("off"), "3d");
  const storage = makeStorage();
  const watch = await makeFx({ storage });
  assert.equal(watch.toggle.textContent, "禮物特效：3D");
  assert.equal(watch.toggle.getAttribute("aria-pressed"), "true");
  watch.toggle.click();
  assert.equal(watch.toggle.textContent, "禮物特效：簡易");
  assert.equal(storage.data.get(GIFT_FX_MODE_KEYS.watch), "simple");
  watch.toggle.click();
  assert.equal(watch.toggle.textContent, "禮物特效：關");
  assert.equal(watch.toggle.getAttribute("aria-pressed"), "false");
  assert.equal(watch.alerts.enabled, false);
  assert.equal(storage.data.get(LEGACY_GIFT_FX_KEYS.watch), "off", "同步舊的兩段開關");
  assert.equal((await makeFx({ storage })).toggle.textContent, "禮物特效：關", "重新整理後沿用");
  const studio = await makeFx({ page: "studio", storage });
  assert.equal(studio.toggle.textContent, "禮物特效：3D", "主播頁另存 key，觀看頁選了關不影響；預設 3D");
});

test("主播頁預設 3D，但存過偏好的瀏覽器照舊用存的值（含舊的兩段開關選了關）", () => {
  assert.equal(loadGiftFxMode("studio", makeStorage()), "3d");
  for (const mode of ["3d", "simple", "off"]) {
    assert.equal(loadGiftFxMode("studio", makeStorage({ [GIFT_FX_MODE_KEYS.studio]: mode })), mode, mode);
  }
  assert.equal(loadGiftFxMode("studio", makeStorage({ [LEGACY_GIFT_FX_KEYS.studio]: "off" })), "off");
  assert.equal(loadGiftFxMode("studio", makeStorage({ [LEGACY_GIFT_FX_KEYS.studio]: "on" })), "3d",
    "舊開關的「開」沒有選過 3D／簡易，用新的預設");
});

test("偏好：舊的兩段開關選了關仍是關；localStorage 無法使用時用預設值、不會出錯", async () => {
  const legacy = makeStorage({ [LEGACY_GIFT_FX_KEYS.watch]: "off" });
  assert.equal(loadGiftFxMode("watch", legacy), "off");
  assert.equal(loadGiftFxMode("watch", makeStorage({ [LEGACY_GIFT_FX_KEYS.watch]: "on" })), "3d");
  assert.equal(loadGiftFxMode("studio", makeStorage({ [GIFT_FX_MODE_KEYS.studio]: "bogus" })), "3d");
  const broken = makeStorage({}, { broken: true });
  assert.equal(loadGiftFxMode("watch", broken), "3d");
  assert.doesNotThrow(() => storeGiftFxMode("watch", "off", broken));
  const { fx, toggle } = await makeFx({ storage: broken });
  toggle.click();
  assert.equal(fx.mode, "simple", "存不了也照樣切換");
});

test("簡易模式用平面特效；關閉時不播也不排隊", async () => {
  const storage = makeStorage({ [GIFT_FX_MODE_KEYS.watch]: "simple" });
  const simple = await makeFx({ storage });
  assert.equal(simple.fx.show(gift("甲", "crown", 500)), "flat");
  assert.equal(simple.loader.calls, 0);
  const off = await makeFx({ storage: makeStorage({ [GIFT_FX_MODE_KEYS.watch]: "off" }) });
  assert.equal(off.fx.show(gift("甲", "crown", 500)), "off");
  assert.equal(off.alerts.shown.length, 0);
});

// ===== 清除、隱藏與釋放 =====
test("停播或換場（clear）：停掉 3D 與平面、清空佇列與計時器；之後的禮物重新開始", async () => {
  const { fx, clock, alerts, engine } = await makeFx();
  fx.show(gift("甲", "crown", 500));
  fx.show(gift("乙", "rose", 10));
  fx.clear();
  assert.equal(fx.current, null);
  assert.equal(fx.queue.length, 0);
  assert.equal(clock.timers.size, 0, "沒有留下計時器");
  assert.equal(alerts.cleared, 1);
  assert.ok(engine().stopped >= 1);
  assert.equal(fx.stage.sender.textContent, "", "文字層清空");
  assert.equal(fx.show(gift("丙", "cake", 50)), "shown");
});

test("換模式時清掉正在播的；切到關時平面特效也停用", async () => {
  const { fx, alerts, engine, toggle } = await makeFx();
  fx.show(gift("甲", "crown", 500));
  toggle.click();
  assert.equal(fx.current, null);
  assert.ok(engine().stopped >= 1);
  assert.equal(alerts.cleared, 1);
  toggle.click();
  assert.equal(alerts.enabled, false);
});

test("關閉頁面（pagehide）：釋放 WebGLRenderer 並移除畫布；從往返快取回來（pageshow）時再暖機", async () => {
  const { fx, win, engine, alerts, loader, clock } = await makeFx();
  fx.show(gift("甲", "rose", 10));
  const canvasRoot = fx.stage.root;
  assert.equal(alerts.stage.children.includes(canvasRoot), true);
  win.dispatch("pagehide");
  assert.equal(engine().disposed, 1);
  assert.equal(canvasRoot.removed, true);
  assert.equal(fx.stage, null);
  assert.equal(fx.warm.state, "idle");
  win.dispatch("pageshow", { persisted: false });
  assert.equal(fx.warm.state, "idle", "一般的載入由 load 排暖機");
  win.dispatch("pageshow", { persisted: true });
  assert.equal(fx.warm.state, "scheduled");
  clock.advance(WARMUP_FALLBACK_DELAY_MS);
  await settle();
  assert.equal(loader.engines.length, 2);
  assert.equal(fx.show(gift("乙", "rose", 10)), "shown");
});

test("分頁隱藏：暫停演出與計時器、不開始新的、清掉排隊太久的；回來後接著播", async () => {
  const { fx, doc, clock, engine } = await makeFx();
  fx.show(gift("甲", "crown", 500));
  fx.show(gift("乙", "rose", 10));
  clock.advance(2000);
  doc.hidden = true;
  doc.dispatch("visibilitychange");
  assert.equal(engine().paused, 1);
  assert.equal(clock.timers.size, 0, "暫停時不計時");
  assert.equal(fx.show(gift("丙", "rose", 10)), "queued");
  clock.advance(GIFT_QUEUE_TTL_MS + 1000);
  doc.hidden = false;
  doc.dispatch("visibilitychange");
  assert.deepEqual(fx.queue.map((event) => event.sender), [], "隱藏期間排隊超過 20 秒的都清掉");
  assert.equal(engine().resumed, 1);
  clock.advance(2999);
  assert.ok(fx.current, "皇冠還剩約 3 秒");
  clock.advance(1);
  assert.equal(fx.current, null);
});

// ===== 畫布、pixelRatio、預覽與掛勾 =====
test("畫布放在 #gift-layer 後面、pointer 由 CSS 關閉；pixelRatio 觀看頁最多 1.5、主播頁 1", async () => {
  const watch = await makeFx({ devicePixelRatio: 3 });
  const siblings = watch.alerts.stage.children;
  assert.equal(siblings[siblings.indexOf(watch.alerts.container) + 1], watch.fx.stage.root);
  assert.equal(watch.fx.stage.canvas.getAttribute("aria-hidden"), "true");
  assert.equal(watch.fx.stage.caption.getAttribute("aria-live"), "polite");
  assert.equal(watch.engine().options.canvas, watch.fx.stage.canvas);
  assert.equal(watch.engine().options.pixelRatio, PIXEL_RATIO_CAP.watch);
  const studio = await makeFx({ page: "studio", devicePixelRatio: 3, storage: makeStorage({ [GIFT_FX_MODE_KEYS.studio]: "3d" }) });
  assert.equal(studio.engine().options.pixelRatio, 1);
  const lowDpi = await makeFx({ devicePixelRatio: 1 });
  assert.equal(lowDpi.engine().options.pixelRatio, 1);
});

test("主播後台預覽特效：不論目前模式；還沒暖機時先暖機再播（只在本機），選單回到預設", async () => {
  const doc = makeDocument();
  const select = makeElement("select");
  doc.ids.set("gift-preview", select);
  const alerts = makeAlerts(doc);
  const storage = makeStorage({ [GIFT_FX_MODE_KEYS.studio]: "off" });
  const loader = makeEngineLoader();
  const clock = makeClock();
  const fx = attachGiftFx({
    page: "studio", alerts, toggle: makeElement("button"), doc, win: makeWindow(2, { idle: [] }), storage,
    session: makeStorage(), loadEngine: loader, webgl: () => true, reducedMotion: () => false,
    now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
  });
  assert.equal(loader.calls, 0, "主播頁「關」：載入時不暖機");
  select.value = "crown";
  select.dispatch("change");
  assert.equal(select.value, "", "選完回到「預覽特效」");
  await settle();
  assert.equal(loader.calls, 1, "預覽時才暖機");
  assert.equal(loader.engines[0].plays[0].tier, "crown");
  assert.equal(fx.stage.sender.textContent, "預覽");
  for (const tier of GIFT_3D_TIERS) assert.ok(["shown", "queued", "combo"].includes(fx.preview(tier.name)), tier.name);
  assert.equal(fx.preview("unknown"), "dropped");
  assert.equal(alerts.shown.length, 0, "預覽不出現平面特效");
  const source = await readFile(new URL("../static/js/gift-fx.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /\bsocket\.|\.emit\(|\bio\(/, "預覽不送任何 socket 事件");
});

test("預覽時 3D 不能用：簡易模式改播平面，關閉模式不播", async () => {
  const storage = makeStorage({ [GIFT_FX_MODE_KEYS.studio]: "simple" });
  const simple = await makeFx({ page: "studio", storage, webgl: false });
  assert.equal(simple.fx.preview("rocket"), "flat");
  assert.equal(simple.alerts.shown[0].gift.name, "火箭級");
  const off = await makeFx({ page: "studio", webgl: false, storage: makeStorage({ [GIFT_FX_MODE_KEYS.studio]: "off" }) });
  assert.equal(off.fx.preview("rocket"), "off");
});

test("頁面掛勾：只接受觀看頁與主播頁，回傳和 GiftAlerts 用法相同的物件", () => {
  assert.equal(typeof globalThis.StreamTogetherGiftFx?.attach, "function");
  const doc = makeDocument();
  const alerts = makeAlerts(doc);
  assert.equal(attachGiftFx({ page: "home", alerts, doc }), null);
  assert.equal(attachGiftFx({ page: "watch", doc }), null);
  const fx = attachGiftFx({
    page: "watch", alerts, doc, win: makeWindow(2, { idle: [] }), storage: makeStorage(), session: makeStorage(),
  });
  for (const method of ["show", "clear", "setEnabled"]) assert.equal(typeof fx[method], "function", method);
  fx.setEnabled(false);
  assert.equal(fx.mode, "off");
  fx.setEnabled(true);
  assert.equal(fx.mode, "3d");
});

test("每段 3D 演出記下幀時間（量測用）；全域掛勾的 stats() 只回傳副本，含暖機狀態", async () => {
  const { fx, clock, engine } = await makeFx();
  fx.show(gift("甲", "rose", 10));
  for (let time = 0; time <= 1000; time += 20) engine().options.onFrame(time);
  clock.advance(2500);
  assert.deepEqual(fx.history.at(-1), { tier: "rose", frames: 50, averageMs: 20, maxMs: 20 });
  const doc = makeDocument();
  const attached = globalThis.StreamTogetherGiftFx.attach({
    page: "watch", alerts: makeAlerts(doc), doc, win: makeWindow(2, { idle: [] }), storage: makeStorage(),
    session: makeStorage(),
  });
  attached.history.push({ tier: "crown", frames: 10, averageMs: 16, maxMs: 17 });
  const stats = globalThis.StreamTogetherGiftFx.stats();
  assert.deepEqual(stats, {
    page: "watch", mode: "3d", degraded: null,
    warmup: { state: "idle", reason: null, startedMs: null, readyMs: null, phases: null },
    history: [{ tier: "crown", frames: 10, averageMs: 16, maxMs: 17 }],
    outbound: null,
    // AR 禮物特效（AR-GIFTS.md）：主播是否開著 AR（開著時禮物用精簡演出）。
    ar: false,
  });
  stats.history[0].frames = 0;
  stats.warmup.state = "ready";
  assert.equal(attached.history[0].frames, 10, "改副本不影響實際紀錄");
  assert.equal(attached.warm.state, "idle");
});

// ===== 主播頁的保險：播 3D 時看送出的影像 =====
// 假的 getStats 結果（和 RTCStatsReport 一樣可以 values()）：送出的影像、送出的聲音、收到的影像各一路。
const statsReport = ({ t, frames, fps = 30, reason = "none", kind = "video" }) => new Map([
  ["OT01V", { type: "outbound-rtp", kind, timestamp: t, framesEncoded: frames, framesPerSecond: fps, qualityLimitationReason: reason }],
  ["OT01A", { type: "outbound-rtp", kind: "audio", timestamp: t, packetsSent: 10 }],
  ["IT01V", { type: "inbound-rtp", kind: "video", timestamp: t, framesDecoded: 999 }],
]);

// 每秒一筆：第一筆是開演時（基準，Chrome 算的 framesPerSecond 是 baseline），之後每秒送出 perSecond[i] 個影格。
function secondsOf(baseline, perSecond, { reason = "none", reasons = [] } = {}) {
  let t = 50_000;
  let frames = 9_000;
  const entries = [{ t, frames, fps: baseline, reason }];
  perSecond.forEach((count, index) => {
    t += 1000;
    frames += count;
    entries.push({ t, frames, fps: count, reason: reasons[index] ?? reason });
  });
  return entries;
}

// 假的連線（PeerSession）：getStats() 依序回傳 script 的下一筆，用完就重複最後一筆；Error 會丟出。
function makePeer(script) {
  const peer = {
    calls: 0,
    async getStats() {
      const entry = script[Math.min(peer.calls, script.length - 1)];
      peer.calls += 1;
      if (entry instanceof Error) throw entry;
      return entry ? statsReport(entry) : null;
    },
  };
  return peer;
}

// 推進一秒並等取樣（getStats 是非同步的）完成。
async function nextSecond(clock, seconds = 1) {
  for (let index = 0; index < seconds; index += 1) {
    clock.advance(OUTBOUND_SAMPLE_MS);
    await settle();
  }
}

test("outboundVideo：只取送出的影像（outbound-rtp、video），有多路時取編碼最多的；取不到就是 null", () => {
  assert.deepEqual(outboundVideo(statsReport({ t: 1000, frames: 300, fps: 29, reason: "cpu" })),
    { timestamp: 1000, framesEncoded: 300, fps: 29, reason: "cpu" });
  const twoLayers = new Map([
    ["low", { type: "outbound-rtp", kind: "video", timestamp: 5, framesEncoded: 10, framesPerSecond: 15 }],
    ["high", { type: "outbound-rtp", kind: "video", timestamp: 5, framesEncoded: 90, framesPerSecond: 30 }],
  ]);
  assert.equal(outboundVideo(twoLayers).framesEncoded, 90);
  assert.equal(outboundVideo(statsReport({ t: 1, frames: 1, kind: "audio" })), null, "只有聲音");
  for (const report of [null, undefined, new Map(), { values: () => { throw new Error("test-only: stats"); } }]) {
    assert.equal(outboundVideo(report), null);
  }
  const noRate = new Map([["v", { type: "outbound-rtp", kind: "video", timestamp: 1, framesEncoded: 5 }]]);
  assert.deepEqual(outboundVideo(noRate), { timestamp: 1, framesEncoded: 5, fps: null, reason: null });
});

test("OutboundMonitor：基準是開演時的每秒影格；連續 2 秒低於 60% 才算；一秒的停頓、剛好 60%、頻寬受限、開演時影格太少都不算", () => {
  assert.deepEqual(
    [OUTBOUND_SAMPLE_MS, OUTBOUND_FPS_RATIO, OUTBOUND_SLOW_SAMPLES, OUTBOUND_CPU_SAMPLES, OUTBOUND_MIN_BASELINE_FPS],
    [1000, 0.6, 2, 2, 15],
  );
  const peer = {};
  const feed = (entries) => {
    const monitor = new OutboundMonitor();
    return entries.map((entry) => monitor.update(new Map([[peer, outboundVideo(statsReport(entry))]])));
  };
  assert.deepEqual(feed(secondsOf(30, [15, 29, 15, 30])), [null, null, null, null, null],
    "頁面第一個禮物那種一秒的停頓（量到最低 0.51）不算");
  assert.deepEqual(feed(secondsOf(30, [29, 17, 17])), [null, null, null, "fps"], "連續 2 秒 17（低於 18）");
  assert.deepEqual(feed(secondsOf(30, [18, 18, 18])), [null, null, null, null], "剛好 60% 不算");
  assert.deepEqual(feed(secondsOf(30, [8, 8, 8], { reason: "bandwidth" })), [null, null, null, null],
    "頻寬受限是網路的問題，不是特效");
  assert.deepEqual(feed(secondsOf(5, [0, 0, 0])), [null, null, null, null], "開演時只有 5 fps（畫面不動的螢幕分享）");
  const noBaseline = secondsOf(30, [5, 5, 5]);
  noBaseline[0].fps = null;
  assert.deepEqual(feed(noBaseline).at(-1), null, "沒有 framesPerSecond 就不比影格數");
});

test("OutboundMonitor：qualityLimitationReason 連續 2 次變成 cpu 才算，開演時就是 cpu 不算；多條連線要全部變慢才算", () => {
  const peer = {};
  const feed = (entries) => {
    const monitor = new OutboundMonitor();
    return entries.map((entry) => monitor.update(new Map([[peer, outboundVideo(statsReport(entry))]])));
  };
  assert.deepEqual(feed(secondsOf(30, [30, 30, 30], { reasons: ["cpu", "none", "cpu"] })), [null, null, null, null]);
  assert.deepEqual(feed(secondsOf(30, [30, 30], { reasons: ["cpu", "cpu"] })), [null, null, "cpu"]);
  assert.deepEqual(feed(secondsOf(30, [30, 30, 30], { reason: "cpu" })), [null, null, null, null], "開演時就受 CPU 限制");

  const monitor = new OutboundMonitor();
  const [slowViewer, fineViewer] = [{}, {}];
  const slow = secondsOf(30, [10, 10, 10, 10]);
  const fine = secondsOf(30, [30, 30]);
  const verdicts = slow.map((entry, index) => {
    const samples = new Map([[slowViewer, outboundVideo(statsReport(entry))]]);
    if (index < fine.length) samples.set(fineViewer, outboundVideo(statsReport(fine[index])));
    return monitor.update(samples);
  });
  assert.deepEqual(verdicts, [null, null, null, null, "fps"],
    "兩條都在時只有一條變慢（例如那位觀眾的網路）不算；另一條離開後，剩下的連續 2 秒變慢才算");
  assert.equal(monitor.baseline.has(fineViewer), false, "離開的連線不再追蹤");
});

test("主播頁的保險：播 3D 時送出的影格連續 2 秒少於 60%，改用平面、釋放 WebGL，記在這次瀏覽（不寫 localStorage）", async () => {
  const peer = makePeer(secondsOf(30, [29, 12, 11, 30]));
  const storage = makeStorage();
  const session = makeStorage();
  const { fx, clock, alerts, engine, toggle } = await makeFx({ page: "studio", storage, session, sessions: () => [peer] });
  assert.equal(fx.show(gift("甲", "crown", 500)), "shown");
  await settle();
  assert.equal(peer.calls, 1, "開演就取一次當基準");
  await nextSecond(clock, 2);
  assert.equal(fx.degradedReason, null, "29、12：只有一秒變慢");
  await nextSecond(clock);
  assert.equal(fx.degradedReason, "outbound", "12、11：連續 2 秒");
  assert.equal(engine().disposed, 1);
  assert.equal(fx.stage, null, "畫布移除");
  assert.deepEqual(alerts.shown.map((data) => data.sender), ["甲"], "正在播的皇冠改用平面特效");
  assert.equal(session.data.get(GIFT_FX_DEGRADED_KEY), "outbound");
  assert.deepEqual([...storage.data.keys()], [], "不寫 localStorage");
  assert.ok(toggle.title.includes(DEGRADE_REASONS.outbound), toggle.title);
  assert.equal(fx.mode, "3d", "偏好不變，只是這次改用平面");
  assert.equal(fx.show(gift("乙", "rose", 10)), "flat");
  assert.deepEqual(fx.outbound, { samples: 4, worstRatio: 11 / 30, cpuSamples: 0, trigger: "fps" });
  assert.equal(clock.timers.size, 0, "不再取樣");
  const calls = peer.calls;
  await nextSecond(clock, 5);
  assert.equal(peer.calls, calls);

  const reloaded = await makeFx({ page: "studio", session, sessions: () => [peer] });
  assert.equal(reloaded.loader.calls, 0, "重新整理後這次瀏覽仍用平面，也不暖機");
  assert.equal(reloaded.fx.show(gift("丙", "rose", 10)), "flat");
  const watch = await makeFx({ session });
  assert.equal(watch.fx.degradedReason, null, "觀看頁不受主播頁的保險影響");
});

test("主播頁的保險：受 CPU 限制連續 2 次就改用平面；開演時就受 CPU 限制不算", async () => {
  const cpu = makePeer(secondsOf(30, [30, 30, 30], { reasons: ["none", "cpu", "cpu"] }));
  const { fx, clock } = await makeFx({ page: "studio", sessions: () => [cpu] });
  fx.show(gift("甲", "crown", 500));
  await settle();
  await nextSecond(clock, 3);
  assert.deepEqual([fx.degradedReason, fx.outbound.trigger, fx.outbound.cpuSamples], ["outbound", "cpu", 2]);

  const already = makePeer(secondsOf(30, [30, 30, 30, 30], { reason: "cpu" }));
  const other = await makeFx({ page: "studio", sessions: () => [already] });
  other.fx.show(gift("甲", "crown", 500));
  await settle();
  await nextSecond(other.clock, 4);
  assert.equal(other.fx.degradedReason, null);
  assert.deepEqual([other.fx.outbound.samples, other.fx.outbound.cpuSamples, other.fx.outbound.trigger], [5, 0, null]);
});

test("主播頁的保險只在播 3D 時取樣：演出結束就停；連續播放時基準仍是第一則開演時；分頁隱藏時停、回來重記基準", async () => {
  const steady = makePeer(secondsOf(30, Array(10).fill(30)));
  const ended = await makeFx({ page: "studio", sessions: () => [steady] });
  ended.fx.show(gift("甲", "rose", 10));
  await settle();
  await nextSecond(ended.clock, 4);
  assert.equal(ended.fx.current, null, "玫瑰 2.5 秒演完");
  assert.equal(steady.calls, 3, "開演、1 秒、2 秒；演完就停");
  assert.equal(ended.clock.timers.size, 0);

  // 皇冠（5 秒）接著玫瑰：第 5、6 秒變慢，跨過兩則之間也照樣累計（沒有在第二則重記基準）。
  const across = makePeer(secondsOf(30, [30, 30, 30, 30, 12, 12, 30]));
  const queued = await makeFx({ page: "studio", sessions: () => [across] });
  queued.fx.show(gift("甲", "crown", 500));
  queued.fx.show(gift("乙", "rose", 10));
  await settle();
  await nextSecond(queued.clock, 6);
  assert.equal(queued.fx.degradedReason, "outbound");

  const hidden = makePeer(secondsOf(30, Array(10).fill(30)));
  const paused = await makeFx({ page: "studio", sessions: () => [hidden] });
  paused.fx.show(gift("甲", "crown", 500));
  await settle();
  await nextSecond(paused.clock);
  paused.doc.hidden = true;
  paused.doc.dispatch("visibilitychange");
  const before = hidden.calls;
  await nextSecond(paused.clock, 3);
  assert.equal(hidden.calls, before, "隱藏時不取樣");
  paused.doc.hidden = false;
  paused.doc.dispatch("visibilitychange");
  await settle();
  assert.equal(hidden.calls, before + 1, "回到前景立刻取一次，當新的基準");
  assert.equal(paused.fx.outboundMonitor.baseline.size, 1);
});

test("主播頁的保險不取樣的情況：觀看頁、平面特效、還沒有觀眾；getStats 或 sessions 出錯也不影響特效", async () => {
  const peer = makePeer(secondsOf(30, Array(10).fill(5)));
  const watch = await makeFx({ sessions: () => [peer] });
  watch.fx.show(gift("甲", "crown", 500));
  await settle();
  await nextSecond(watch.clock, 3);
  assert.equal(peer.calls, 0, "觀看頁沒有保險");
  assert.equal(watch.fx.outbound, null);

  const simple = await makeFx({ page: "studio", storage: makeStorage({ [GIFT_FX_MODE_KEYS.studio]: "simple" }),
    sessions: () => [peer] });
  assert.equal(simple.fx.show(gift("甲", "crown", 500)), "flat");
  await nextSecond(simple.clock, 3);
  assert.equal(peer.calls, 0, "平面特效不取樣");

  const empty = await makeFx({ page: "studio", sessions: () => [] });
  empty.fx.show(gift("甲", "crown", 500));
  await settle();
  await nextSecond(empty.clock, 3);
  assert.equal(empty.fx.degradedReason, null, "還沒開播（沒有觀眾）時沒有東西可比");

  const broken = makePeer([new Error("test-only: getStats failed")]);
  const failing = await makeFx({ page: "studio", sessions: () => [broken, null, {}] });
  failing.fx.show(gift("甲", "crown", 500));
  await settle();
  await nextSecond(failing.clock, 3);
  assert.equal(failing.fx.degradedReason, null);
  assert.ok(failing.fx.current, "特效照常播");

  const throwing = await makeFx({ page: "studio", sessions: () => { throw new Error("test-only: sessions"); } });
  throwing.fx.show(gift("甲", "crown", 500));
  await settle();
  await nextSecond(throwing.clock, 3);
  assert.equal(throwing.fx.degradedReason, null);
});

test("gift-fx.js 不碰主播送出的影像（filter-canvas／captureStream）", async () => {
  for (const name of ["gift-fx.js"]) {
    const source = await readFile(new URL(`../static/js/${name}`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /filter-canvas|captureStream|localStream/, name);
  }
});
