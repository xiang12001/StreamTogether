// 濾鏡加強：柔焦、暗角、像素化、漫畫的定義與繪製（含沒有 ctx.filter 的相容模式），以及進階濾鏡按鈕。
import test from "node:test";
import assert from "node:assert/strict";

import { ALL_FILTERS, EXTRA_FILTERS, FILTERS, FilterPipeline, findFilter } from "../static/js/studio-effects.js";
import { ExtraFilterBar } from "../static/js/filters-plus.js";

function fakeContext({ withFilter = true } = {}) {
  const ops = [];
  const stack = [];
  const context = {
    ops, globalAlpha: 1, globalCompositeOperation: "source-over", fillStyle: "", imageSmoothingEnabled: true,
    gradients: 0, patterns: 0,
    drawImage(source, ...args) {
      ops.push({ type: "draw", source, args, filter: this.filter, op: this.globalCompositeOperation,
        alpha: this.globalAlpha, smoothing: this.imageSmoothingEnabled });
    },
    fillRect(...args) { ops.push({ type: "fill", style: this.fillStyle, op: this.globalCompositeOperation, alpha: this.globalAlpha, args }); },
    save() { stack.push({ alpha: this.globalAlpha, op: this.globalCompositeOperation, filter: this.filter }); },
    restore() { const saved = stack.pop(); this.globalAlpha = saved.alpha; this.globalCompositeOperation = saved.op; if (withFilter) this.filter = saved.filter; },
    createRadialGradient(...args) { this.gradients += 1; return { kind: "gradient", args, stops: [], addColorStop(at, color) { this.stops.push([at, color]); } }; },
    createPattern(tile, repeat) { this.patterns += 1; return { kind: "pattern", tile, repeat }; },
    beginPath() {}, arc() {}, closePath() {}, clip() {}, fill() {},
  };
  if (withFilter) context.filter = "none";
  return context;
}

function fakeCanvas(options) {
  const context = fakeContext(options);
  return {
    width: 0, height: 0, context,
    getContext: () => context,
    captureStream: () => ({ getVideoTracks: () => [{ kind: "video", stop() {} }], getTracks: () => [] }),
  };
}

function scratchFactory() {
  const made = [];
  return { made, create: () => { const canvas = { width: 1, height: 1, ...(() => { const c = fakeContext(); return { context: c, getContext: () => c }; })() }; made.push(canvas); return canvas; } };
}

// 每個測試建立的 pipeline 在測試結束時停止，否則定時繪製的計時器會讓測試一直不結束。
const started = [];
test.afterEach(() => { for (const pipeline of started.splice(0)) pipeline.stop(); });

async function pipelineFor(code, { withFilter = true, createScratch } = {}) {
  const canvas = fakeCanvas({ withFilter });
  const source = { videoWidth: 1280, videoHeight: 720 };
  const pipeline = new FilterPipeline(source, canvas, { createWorker: () => null, createScratch });
  started.push(pipeline);
  await pipeline.start(code);
  return { pipeline, canvas, source, ops: canvas.context.ops };
}

test("進階濾鏡的定義：四種、不可修改；基本六種不變；findFilter 找得到", () => {
  assert.deepEqual(FILTERS.map((item) => item.code), ["original", "grayscale", "vintage", "warm", "cool", "contrast"]);
  assert.deepEqual(EXTRA_FILTERS.map((item) => [item.code, item.label]),
    [["softfocus", "柔焦"], ["vignette", "暗角"], ["pixelate", "像素化"], ["comic", "漫畫"]]);
  assert.equal(ALL_FILTERS.length, 10);
  assert.ok(Object.isFrozen(EXTRA_FILTERS) && EXTRA_FILTERS.every((item) => Object.isFrozen(item) && Object.isFrozen(item.effects)));
  for (const item of EXTRA_FILTERS) assert.equal(findFilter(item.code), item);
  assert.equal(findFilter("__proto__"), null);
});

test("柔焦：畫面縮到 1/8 再放大，以 screen 疊 35%；相容模式效果相同", async () => {
  for (const withFilter of [true, false]) {
    const scratch = scratchFactory();
    const { ops, source } = await pipelineFor("softfocus", { withFilter, createScratch: scratch.create });
    const [base, glow] = ops.filter((item) => item.type === "draw");
    assert.equal(base.source, source);
    if (withFilter) assert.equal(base.filter, "brightness(1.04) saturate(1.05)");
    assert.equal(glow.source, scratch.made[0]);
    assert.deepEqual(glow.args, [0, 0, 160, 90, 0, 0, 1280, 720]);
    assert.equal(glow.op, "screen");
    assert.equal(glow.alpha, 0.35);
    if (withFilter) assert.equal(glow.filter, "none", "疊上去時不再套 CSS 濾鏡");
    assert.deepEqual(scratch.made[0].context.ops[0].args, [0, 0, 160, 90]);
  }
});

test("暗角：放射狀漸層填滿畫面，漸層快取不每格重建", async () => {
  const { pipeline, canvas, ops } = await pipelineFor("vignette", { createScratch: scratchFactory().create });
  const fill = ops.find((item) => item.type === "fill");
  assert.equal(fill.style.kind, "gradient");
  assert.deepEqual(fill.style.stops, [[0, "rgba(0, 0, 0, 0)"], [1, "rgba(0, 0, 0, 0.62)"]]);
  pipeline.draw();
  pipeline.draw();
  assert.equal(canvas.context.gradients, 1);
  pipeline.stop();
});

test("像素化：縮到每格 16 像素再不平滑放大，畫完恢復平滑；沒有小 canvas 時改回一般畫法", async () => {
  const scratch = scratchFactory();
  const { canvas, ops, source } = await pipelineFor("pixelate", { createScratch: scratch.create });
  const draws = ops.filter((item) => item.type === "draw");
  assert.equal(draws.length, 1);
  assert.equal(draws[0].source, scratch.made[0]);
  assert.deepEqual(draws[0].args, [0, 0, 80, 45, 0, 0, 1280, 720]);
  assert.equal(draws[0].smoothing, false);
  assert.equal(canvas.context.imageSmoothingEnabled, true);
  const fallback = await pipelineFor("pixelate", { createScratch: () => null });
  const plain = fallback.ops.filter((item) => item.type === "draw");
  assert.equal(plain.length, 1);
  assert.equal(plain[0].source, fallback.source);
  assert.equal(source.videoWidth, 1280);
});

test("漫畫：提高對比與飽和，再以 multiply 疊 22% 網點；相容模式以 overlay 自疊近似", async () => {
  const filtered = await pipelineFor("comic", { createScratch: scratchFactory().create });
  assert.equal(filtered.ops[0].filter, "contrast(1.5) saturate(1.6)");
  const dots = filtered.ops.find((item) => item.type === "fill");
  assert.equal(dots.style.kind, "pattern");
  assert.equal(dots.op, "multiply");
  assert.equal(dots.alpha, 0.22);
  const compat = await pipelineFor("comic", { withFilter: false, createScratch: scratchFactory().create });
  const self = compat.ops.filter((item) => item.type === "draw");
  assert.equal(self.length, 2, "原畫面＋overlay 自疊");
  assert.equal(self[1].op, "overlay");
  assert.equal(self[1].alpha, 0.5);
  assert.ok(compat.ops.some((item) => item.type === "fill" && item.op === "multiply"));
});

test("單一效果失敗只略過那一步，畫面照常送出", async () => {
  const { pipeline, canvas } = await pipelineFor("vignette", { createScratch: scratchFactory().create });
  canvas.context.createRadialGradient = () => { throw new Error("test-only"); };
  pipeline.effectCache = null;
  assert.equal(pipeline.draw(), true);
  assert.equal(canvas.context.globalAlpha, 1);
  pipeline.stop();
});

test("進階濾鏡按鈕：直播中才能按、顯示目前選取，按下交給 broadcast.js", () => {
  const element = (tag) => ({ tagName: tag, dataset: {}, attributes: {}, listeners: {}, disabled: false, textContent: "",
    setAttribute(name, value) { this.attributes[name] = value; },
    addEventListener(name, callback) { this.listeners[name] = callback; } });
  const container = { children: [], replaceChildren(...nodes) { this.children = nodes; } };
  const bar = new ExtraFilterBar(container, { doc: { createElement: element } });
  assert.deepEqual(container.children.map((button) => button.textContent), ["柔焦", "暗角", "像素化", "漫畫"]);
  assert.ok(container.children.every((button) => button.disabled));
  const chosen = [];
  let usable = false;
  let current = "original";
  bar.attach({ select: (code) => chosen.push(code), usable: () => usable, current: () => current });
  container.children[0].listeners.click();
  assert.deepEqual(chosen, [], "停用時按了沒反應");
  usable = true;
  current = "pixelate";
  bar.sync();
  assert.equal(container.children[2].attributes["aria-pressed"], "true");
  container.children[3].listeners.click();
  assert.deepEqual(chosen, ["comic"]);
});
