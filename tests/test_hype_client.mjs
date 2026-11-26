// #59 熱度列車（前端）：下降預測、熱度條、升級特效、減少動態效果、定時同步。全部用假物件。
import test from "node:test";
import assert from "node:assert/strict";

import { CELEBRATION_MS, HypeMeter, POLL_MS, TICK_MS, predictHeat } from "../static/js/hype.js";

const flush = async () => { for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

function element(tag = "div") {
  return {
    tagName: tag, textContent: "", hidden: false, className: "", children: [], style: {}, dataset: {}, attributes: {},
    setAttribute(name, value) { this.attributes[name] = value; },
    replaceChildren(...nodes) { this.children = nodes; },
  };
}

const VIEW = { ok: true, stream_id: "s1", level: 1, max_level: 5, heat: 30, goal: 60, updated_at: 10_000,
  last_activity_at: 10_000, decay_after_ms: 15_000, decay_per_second: 3, server_time: 10_000, levelled_up: null };

function setup({ reduced = false, reply = VIEW } = {}) {
  let now = 10_000;
  const timers = new Map();
  let next = 1;
  const handlers = new Map();
  const sent = [];
  const socket = {
    connected: true,
    on(event, callback) { handlers.set(event, callback); },
    timeout() { return { emit(event, payload, callback) { sent.push(event); queueMicrotask(() => callback(null, typeof reply === "function" ? reply() : reply)); } }; },
  };
  const el = { meter: element(), level: element(), track: element(), fill: element(), layer: element() };
  let live = null;
  const meter = new HypeMeter(el, {
    doc: { createElement: (tag) => element(tag) }, now: () => now,
    setTimer: (callback, delay) => { const id = next++; timers.set(id, { callback, delay }); return id; },
    clearTimer: (id) => timers.delete(id), random: () => 0.5, reducedMotion: () => reduced, visible: () => true,
  });
  meter.attach({ socket, live: () => live });
  return {
    meter, el, sent, timers,
    fire: (event, data) => handlers.get(event)?.(data),
    setLive(value) { live = value; meter.check(); },
    advance(ms) { now += ms; },
    runTick() { const [id, timer] = [...timers.entries()].find(([, item]) => item.delay === TICK_MS); timers.delete(id); timer.callback(); },
  };
}

test("predictHeat：最後一次互動 15 秒後才開始下降，不會小於 0", () => {
  assert.equal(predictHeat(VIEW, 20_000), 30);
  assert.equal(predictHeat(VIEW, 25_000), 30);
  assert.equal(predictHeat(VIEW, 27_000), 24);
  assert.equal(predictHeat(VIEW, 100_000), 0);
  assert.equal(predictHeat(null, 1), 0);
});

test("開播時同步並顯示熱度條；停播時隱藏並停止", async () => {
  const f = setup();
  assert.equal(f.el.meter.hidden, true);
  f.setLive("s1");
  await flush();
  assert.deepEqual(f.sent, ["hype:sync"]);
  assert.equal(f.el.meter.hidden, false);
  assert.equal(f.el.level.textContent, "熱度列車 1 級");
  assert.equal(f.el.fill.style.width, "50%");
  assert.equal(f.el.track.attributes["aria-valuenow"], "50");
  // 預測下降：20 秒後（互動後 20 秒）少 15。
  f.advance(20_000);
  f.meter.render();
  assert.equal(f.el.fill.style.width, "25%");
  f.setLive(null);
  assert.equal(f.el.meter.hidden, true);
  assert.equal(f.timers.size, 0, "停止定時更新");
});

test("每 3 秒同步一次；預測的條空了而且有級數時立即同步", async () => {
  const f = setup();
  f.setLive("s1");
  await flush();
  for (let index = 1; index < POLL_MS / TICK_MS; index += 1) f.runTick();
  assert.equal(f.sent.length, 1);
  f.runTick();
  await flush();
  assert.equal(f.sent.length, 2, "第 6 個 tick（3 秒）同步");
  f.advance(60_000);
  f.runTick();
  await flush();
  assert.equal(f.sent.length, 3, "預測空了：立即同步取得掉級後的狀態");
});

test("升級廣播播放慶祝特效；減少動態效果時只有文字；其他場次不採用", async () => {
  const f = setup();
  f.setLive("s1");
  await flush();
  f.fire("hype:state", { ...VIEW, stream_id: "舊場", levelled_up: 3, level: 3 });
  assert.equal(f.el.layer.children.length, 0);
  f.fire("hype:state", { ...VIEW, level: 2, levelled_up: 2 });
  assert.equal(f.el.layer.children[0].textContent, "🚂 熱度列車 第 2 級！");
  assert.ok(f.el.layer.children.length > 1, "有彩帶");
  const removal = [...f.timers.values()].find((timer) => timer.delay === CELEBRATION_MS);
  removal.callback();
  assert.equal(f.el.layer.children.length, 0);

  const calm = setup({ reduced: true });
  calm.setLive("s1");
  await flush();
  calm.fire("hype:state", { ...VIEW, level: 5, levelled_up: 5 });
  assert.equal(calm.el.layer.children.length, 1, "只有文字");
  assert.equal(calm.el.level.textContent, "熱度列車 最高 5 級");
  assert.equal(calm.el.fill.style.width, "100%");
});
