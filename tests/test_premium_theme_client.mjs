/** 質感主題（PREMIUM-THEME.md）的前端行為：禮物名稱卡的金額。使用假的 DOM 與計時器，不開啟瀏覽器。 */
import assert from "node:assert/strict";
import test from "node:test";

import { GiftAlerts } from "../static/js/gifts.js";

function node(tag = "div") {
  const element = {
    tagName: tag.toUpperCase(), className: "", textContent: "", hidden: false, style: {}, children: [], parent: null,
    append(...children) {
      for (const child of children) { child.parent = this; this.children.push(child); }
    },
    replaceChildren(...children) {
      for (const child of this.children) child.parent = null;
      this.children = [];
      this.append(...children);
    },
  };
  Object.defineProperty(element, "innerHTML", { set() { throw new Error("使用者文字不可交給 HTML parser"); } });
  return element;
}

function withFakeDom(body) {
  const saved = ["document", "setTimeout", "clearTimeout"].map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
  const install = (name, value) => Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  install("document", { createElement: node });
  install("setTimeout", () => 1);
  install("clearTimeout", () => {});
  try {
    return body();
  } finally {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  }
}

const giftEvent = (gift, extra = {}) => ({ id: 1, stream_id: "stream-one", sender: "觀眾小美", gift, ...extra });

test("禮物名稱卡：金額是第四個節點（前三個的順序不變），以 textContent 寫「・NT$金額」", () => withFakeDom(() => {
  const layer = node();
  const alerts = new GiftAlerts(layer);
  assert.equal(alerts.show(giftEvent({ code: "crown", name: "皇冠", emoji: "👑", price: 500 })), "shown");
  const [emoji, body] = layer.children[0].children;
  assert.equal(emoji.textContent, "👑");
  assert.deepEqual(body.children.map((child) => child.className),
    ["gift-alert-sender", "gift-alert-action", "gift-alert-count", "gift-alert-price"]);
  const price = body.children[3];
  assert.equal(price.hidden, false);
  assert.equal(price.textContent, "・NT$500");
  assert.equal(body.children[1].textContent, "送了 皇冠", "禮物名稱的文字不變");
}));

test("禮物名稱卡：價格不明時不顯示金額", () => withFakeDom(() => {
  for (const price of [undefined, 0, -5, "500", 1.5]) {
    const layer = node();
    new GiftAlerts(layer).show(giftEvent({ code: "rose", name: "玫瑰", emoji: "🌹", price }));
    const price_ = layer.children[0].children[1].children[3];
    assert.equal(price_.hidden, true, String(price));
    assert.equal(price_.textContent, "");
  }
}));
