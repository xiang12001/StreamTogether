// AR 禮物特效（AR-GIFTS.md，#108）的觀看端：主播開著 AR（stream:state 的 ar_effects）時，gift-fx.js 改成精簡演出
// ——平面橫幅的寄件人與 ×N 加一圈粒子，不播大型 3D 模型。假的 DOM 與 socket，不需要瀏覽器或 Three.js。
import test from "node:test";
import assert from "node:assert/strict";

import { COMPACT_BURST_MS, COMPACT_PARTICLES, GiftFx, attachGiftFx } from "../static/js/gift-fx.js";

class FakeElement {
  constructor(tag = "div") {
    this.tag = tag;
    this.className = "";
    this.children = [];
    this.attributes = {};
    this.styles = {};
    this.removed = false;
    this.style = { setProperty: (name, value) => { this.styles[name] = value; } };
  }

  setAttribute(name, value) {
    this.attributes[name] = value;
  }

  append(...items) {
    this.children.push(...items);
  }

  remove() {
    this.removed = true;
  }
}

function setup({ mode = null, reduced = false } = {}) {
  const layer = new FakeElement();
  const doc = {
    readyState: "loading",
    getElementById: (id) => (id === "gift-layer" ? layer : null),
    createElement: (tag) => new FakeElement(tag),
    addEventListener() {},
  };
  const store = new Map(mode ? [["streamtogether.giftfx.mode", mode]] : []);
  const storage = { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => store.set(key, value) };
  const shown = [];
  const alerts = { show: (data) => shown.push(data), setEnabled() {}, clear() {} };
  const timers = [];
  let engineLoads = 0;
  const handlers = {};
  const socket = { on: (name, handler) => { handlers[name] = handler; } };
  const fx = attachGiftFx({
    page: "watch", alerts, doc, win: { addEventListener() {} }, storage, session: null,
    loadEngine: async () => { engineLoads += 1; return null; },
    setTimeout: (callback, delay) => { timers.push({ callback, delay }); return timers.length; },
    clearTimeout() {}, webgl: () => true, reducedMotion: () => reduced, random: () => 0.5,
  });
  fx.listen(socket);
  return { fx, layer, shown, timers, handlers, engineLoads: () => engineLoads };
}

const gift = (price, sender = "小明") => ({ stream_id: "s1", sender, color: null, gift: { code: `g${price}`, name: "禮物", emoji: "🎁", price } });

test("主播開著 AR：觀看頁的禮物改成精簡演出（寄件人、×N 的平面橫幅＋粒子），不載入 3D", () => {
  const { fx, layer, shown, timers, handlers, engineLoads } = setup();
  assert.ok(fx instanceof GiftFx);
  handlers["stream:state"]({ live: true, ar_effects: true, stream_id: "s1" });
  assert.equal(fx.arEffects, true);
  assert.equal(fx.show(gift(600)), "compact");
  assert.equal(shown.length, 1, "寄件人與 ×N 用平面橫幅（GiftAlerts 照常合併連送）");
  const burst = layer.children[0];
  assert.equal(burst.className, "gift-fx-burst gift-fx-burst-crown");
  assert.equal(burst.attributes["aria-hidden"], "true");
  assert.equal(burst.children.length, COMPACT_PARTICLES.crown);
  assert.ok(burst.children.every((item) => item.className === "gift-fx-particle" && "--dx" in item.styles && "--dy" in item.styles));
  assert.equal(timers.at(-1).delay, COMPACT_BURST_MS);
  timers.at(-1).callback();
  assert.equal(burst.removed, true, "動畫結束後移除");
  assert.equal(fx.show(gift(10)), "compact");
  assert.equal(layer.children[1].children.length, COMPACT_PARTICLES.rose, "粒子數依等級");
  assert.equal(engineLoads(), 0, "不載入 3D");
});

test("AR 關掉或停播：回到原本的演出；減少動態時只有橫幅", () => {
  const { fx, handlers, layer } = setup();
  handlers["stream:state"]({ live: true, ar_effects: true });
  handlers["stream:state"]({ live: true, ar_effects: false });
  assert.equal(fx.arEffects, false);
  assert.equal(fx.show(gift(600)), "flat", "還沒暖機：照原本的規則先用平面");
  handlers["stream:state"]({ live: true, ar_effects: true });
  handlers["stream:state"]({ live: false, ar_effects: true });
  assert.equal(fx.arEffects, false, "停播一律關");
  handlers["stream:state"]({ live: true });
  assert.equal(fx.arEffects, false, "沒帶欄位（舊版伺服器）當作關");
  assert.equal(layer.children.length, 0);

  const calm = setup({ reduced: true });
  calm.handlers["stream:state"]({ live: true, ar_effects: true });
  assert.equal(calm.fx.show(gift(300)), "compact");
  assert.equal(calm.shown.length, 1);
  assert.equal(calm.layer.children.length, 0, "減少動態：不放粒子");
});

test("觀眾選「關」或「簡易」時照自己的設定；主播頁由 ar-studio.js 設定", () => {
  const off = setup({ mode: "off" });
  off.handlers["stream:state"]({ live: true, ar_effects: true });
  assert.equal(off.fx.show(gift(600)), "off");
  const simple = setup({ mode: "simple" });
  simple.handlers["stream:state"]({ live: true, ar_effects: true });
  assert.equal(simple.fx.show(gift(600)), "flat", "簡易本來就是平面橫幅");
  assert.equal(simple.layer.children.length, 0);
  const studio = setup();
  globalThis.StreamTogetherGiftFx.setArEffects(true);
  assert.equal(studio.fx.arEffects, true);
  assert.equal(globalThis.StreamTogetherGiftFx.stats().ar, true);
  globalThis.StreamTogetherGiftFx.setArEffects(false);
  assert.equal(studio.fx.arEffects, false);
});
