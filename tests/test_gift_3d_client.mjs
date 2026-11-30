/** 3D 禮物特效的演出（gift-3d.js，#94）前端測試：用真的 Three.js（vendor r185）組場景，
 *  WebGL 的部分（renderer、requestAnimationFrame、畫布）用假物件，不需要顯示卡。 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import * as THREE from "../static/js/vendor/three/three.module.min.js";
import { Gift3DEngine, MATCAP_STYLES, MAX_PARTICLES, SHOWS, matcapColor } from "../static/js/gift-3d.js";

const TIERS = ["crown", "rocket", "cake", "rose"];
const DURATIONS = { crown: 5000, rocket: 4000, cake: 3500, rose: 2500 };

// 固定種子的亂數：每次測試的粒子位置都一樣。
function seeded(seed = 7) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value ^= value + Math.imul(value ^ (value >>> 7), 61 | value);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function makeRenderer() {
  return {
    pixelRatio: null, sizes: [], clearAlphas: [], renders: 0, cleared: 0, disposed: 0, lost: 0, compiled: [],
    compileAsync(scene, camera, target) { this.compiled.push({ scene, camera, target }); return Promise.resolve(scene); },
    setPixelRatio(ratio) { this.pixelRatio = ratio; },
    setSize(width, height, updateStyle) { this.sizes.push([width, height, updateStyle]); },
    setClearColor(color, alpha) { this.clearAlphas.push(alpha); },
    render() { this.renders += 1; },
    clear() { this.cleared += 1; },
    dispose() { this.disposed += 1; },
    forceContextLoss() { this.lost += 1; },
  };
}

function makeCanvas(width = 1280, height = 720) {
  const listeners = new Map();
  return {
    clientWidth: width, clientHeight: height, listeners,
    addEventListener(name, listener) { listeners.set(name, listener); },
    removeEventListener(name, listener) { if (listeners.get(name) === listener) listeners.delete(name); },
  };
}

// 手動推進的 requestAnimationFrame：step(ms) 執行目前排定的那一幀。
function makeFrames() {
  let nextId = 0;
  let time = 0;
  const pending = new Map();
  return {
    pending,
    request: (callback) => { nextId += 1; pending.set(nextId, callback); return nextId; },
    cancel: (id) => { pending.delete(id); },
    step(ms = 16) {
      time += ms;
      const callbacks = [...pending.values()];
      pending.clear();
      for (const callback of callbacks) callback(time);
      return callbacks.length;
    },
    run(ms, frameMs = 16) {
      let frames = 0;
      for (let elapsed = 0; elapsed < ms; elapsed += frameMs) frames += this.step(frameMs);
      return frames;
    },
  };
}

function makeEngine(options = {}) {
  const renderer = makeRenderer();
  const canvas = options.canvas || makeCanvas();
  const frames = makeFrames();
  const glow = new THREE.Texture();
  // Node 沒有 canvas：matcap 貼圖用空的 Texture 代替（顏色另外用 matcapColor 測）。
  const matcaps = Object.fromEntries(Object.keys(MATCAP_STYLES).map((name) => [name, new THREE.Texture()]));
  const events = { frames: [], lost: 0, errors: [] };
  const engine = new Gift3DEngine({
    THREE, canvas, pixelRatio: options.pixelRatio ?? 1.5, renderer, random: seeded(),
    glowTexture: () => glow, matcaps: () => matcaps,
    requestAnimationFrame: frames.request, cancelAnimationFrame: frames.cancel,
    onFrame: (time) => events.frames.push(time), onContextLost: () => { events.lost += 1; },
    onError: (error) => events.errors.push(error),
  });
  return { engine, renderer, canvas, frames, glow, matcaps, events };
}

// 估計要編譯幾種著色器：材質種類、雙面、透明、instanced（含每個的顏色）、頂點顏色、貼圖與 matcap 的組合。
function shaderVariants(root) {
  const keys = new Set();
  root.traverse((object) => {
    const material = object.material;
    if (!material) return;
    keys.add([material.type, material.side, material.transparent, Boolean(object.isInstancedMesh),
      Boolean(object.instanceColor), material.vertexColors, Boolean(material.map), Boolean(material.matcap)].join("|"));
  });
  return keys;
}

const isShared = (resource) => resource.isMaterial && resource.userData?.shared === true;

// 收集這段演出建立的所有 geometry、material 與 InstancedMesh，並記錄哪些被 dispose。
function trackDisposal(group) {
  const resources = new Set();
  group.traverse((object) => {
    if (object.geometry && !object.isSprite) resources.add(object.geometry);
    for (const material of [object.material].flat()) if (material) resources.add(material);
    if (object.isInstancedMesh) resources.add(object);
  });
  const disposed = new Set();
  for (const resource of resources) resource.addEventListener("dispose", () => disposed.add(resource));
  return { resources, disposed };
}

test("四種等級都能播放：用 Three.js 幾何體組出模型，結束後釋放自己的 geometry／material（共用的 matcap material 留著）", () => {
  for (const tier of TIERS) {
    const { engine, renderer, frames } = makeEngine();
    engine.play({ tier, duration: DURATIONS[tier] });
    const group = engine.show.group;
    assert.ok(group.children.length > 0, tier);
    const meshes = [];
    group.traverse((object) => { if (object.isMesh || object.isPoints || object.isSprite) meshes.push(object); });
    assert.ok(meshes.length >= 5, `${tier} 有模型與粒子`);
    frames.run(DURATIONS[tier] / 2);
    const { resources, disposed } = trackDisposal(group);
    const own = [...resources].filter((resource) => !isShared(resource));
    const shared = [...resources].filter(isShared);
    assert.ok(own.length > 0 && shared.length > 0, tier);
    engine.stop();
    assert.ok(own.every((resource) => disposed.has(resource)), `${tier}：自己的每個 geometry／material 都 dispose`);
    assert.ok(shared.every((material) => !disposed.has(material)), `${tier}：共用的 matcap material 留著`);
    assert.equal(group.parent, null, "從場景移除");
    assert.equal(engine.scene.children.filter((child) => child.isGroup).length, 0);
    assert.ok(renderer.cleared >= 1, "畫布清成透明");
    assert.equal(renderer.clearAlphas.at(-1), 0);
  }
});

test("暖機：編譯四種演出的著色器（只有幾種），在隱藏的畫布上畫一次後清掉；material 都留著，dispose 時才釋放", async () => {
  const { engine, renderer } = makeEngine();
  const types = new Set();
  const original = renderer.compileAsync.bind(renderer);
  let tracked;
  let variants;
  renderer.compileAsync = (scene, camera, target) => {
    scene.traverse((object) => { if (object.material) types.add(object.material.type); });
    tracked = trackDisposal(scene);
    variants = shaderVariants(scene);
    return original(scene, camera, target);
  };
  const rendered = renderer.renders;
  await engine.prepare();
  assert.equal(renderer.compiled.length, 1);
  assert.equal(renderer.compiled[0].target, engine.scene, "以實際場景編譯，程式快取的鍵和演出時相同");
  assert.equal(renderer.compiled[0].camera, engine.camera);
  assert.deepEqual([...types].sort(), ["MeshBasicMaterial", "MeshMatcapMaterial", "PointsMaterial", "SpriteMaterial"]);
  assert.ok(variants.size <= 5, `著色器只有幾種（${variants.size}）：${[...variants].join(" / ")}`);
  assert.equal(renderer.renders, rendered + 1, "實際畫一次");
  assert.ok(renderer.cleared >= 1 && renderer.clearAlphas.at(-1) === 0, "畫完清成透明");
  assert.equal(engine.scene.children.length, 0, "暖機用的物件不留在場景（也沒有燈光）");
  assert.ok(engine.timings.compileMs >= 0 && engine.timings.warmRenderMs >= 0);
  const geometries = [...tracked.resources].filter((resource) => resource.isBufferGeometry);
  const materials = [...tracked.resources].filter((resource) => resource.isMaterial);
  assert.ok(geometries.length > 10 && geometries.every((geometry) => tracked.disposed.has(geometry)), "暖機的 geometry 釋放");
  assert.ok(materials.every((material) => !tracked.disposed.has(material)), "material 都留著（著色器程式不被刪）");
  assert.equal(engine.keepAlive.size, materials.filter((material) => !isShared(material)).length, "演出自己的 material 留一組");
  assert.equal(engine.particleCount(), 0);
  assert.equal(await engine.prepare(), undefined, "只暖機一次");
  assert.equal(renderer.compiled.length, 1);
  engine.play({ tier: "crown", duration: 5000 });
  const show = trackDisposal(engine.show.group);
  engine.stop();
  assert.ok([...show.resources].filter((resource) => !isShared(resource)).every((resource) => show.disposed.has(resource)),
    "每段演出自己的資源照樣釋放");
  engine.dispose();
  assert.ok(materials.every((material) => tracked.disposed.has(material)), "整個 3D 元件釋放時才釋放");
  assert.equal(engine.keepAlive.size, 0);
  assert.equal(engine.materials.size, 0);
});

test("同色共用 material：同一張 matcap＋同一個顏色只建一個，跨演出共用；全部雙面的 MeshMatcapMaterial", () => {
  const { engine } = makeEngine();
  assert.equal(engine.material("gold"), engine.material("gold"));
  assert.notEqual(engine.material("satin", 0xff0000), engine.material("satin", 0x00ff00));
  const gold = engine.material("gold");
  assert.equal(gold.type, "MeshMatcapMaterial");
  assert.equal(gold.matcap, engine.matcaps.gold);
  assert.equal(gold.side, THREE.DoubleSide);
  engine.play({ tier: "crown", duration: 5000 });
  const crownGold = new Set();
  engine.show.group.traverse((object) => { if (object.material?.matcap === engine.matcaps.gold) crownGold.add(object.material); });
  assert.deepEqual([...crownGold], [gold], "皇冠的金色部分與金幣共用一個 material");
  engine.stop();
  engine.play({ tier: "cake", duration: 3500 });
  let plate = false;
  engine.show.group.traverse((object) => { if (object.material === gold) plate = true; });
  assert.ok(plate, "蛋糕的金盤子也共用");
  engine.stop();
  let disposed = false;
  gold.addEventListener("dispose", () => { disposed = true; });
  assert.equal(disposed, false, "演出結束不釋放");
  engine.dispose();
  assert.equal(disposed, true);
});

test("matcap 貼圖是程式畫的：金、銀、紫、寶石、satin；金屬上亮下暗、左上有高光，寶石整體偏亮", () => {
  assert.deepEqual(Object.keys(MATCAP_STYLES).sort(), ["gem", "gold", "purple", "satin", "silver"]);
  const brightness = ([r, g, b]) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
  for (const name of ["gold", "silver", "purple"]) {
    const style = MATCAP_STYLES[name];
    assert.ok(brightness(matcapColor(style, 0, 0.6)) > brightness(matcapColor(style, 0, -0.6)) + 60, `${name}：上亮下暗`);
    assert.ok(brightness(matcapColor(style, -0.25, 0.36)) > brightness(matcapColor(style, 0, 0)) + 40, `${name}：左上有高光`);
  }
  assert.ok(brightness(matcapColor(MATCAP_STYLES.gem, 0, 0)) > brightness(matcapColor(MATCAP_STYLES.purple, 0, 0)) + 40,
    "寶石中心比紫色金屬亮（發光感）");
  const [r, g, b] = matcapColor(MATCAP_STYLES.gold, 0, 0);
  assert.ok(r > g && g > b, "金色偏暖");
  for (const style of Object.values(MATCAP_STYLES)) {
    for (const [x, y] of [[0, 0], [0.9, 0], [-0.7, -0.7], [0, 1], [1, 0]]) {
      for (const value of matcapColor(style, x, y)) assert.ok(Number.isInteger(value) && value >= 0 && value <= 255);
    }
  }
});

test("只在演出時跑 requestAnimationFrame：結束、暫停就停，恢復再跑", () => {
  const { engine, renderer, frames } = makeEngine();
  assert.equal(frames.pending.size, 0, "建立時不跑");
  engine.play({ tier: "rose", duration: 2500 });
  assert.equal(frames.pending.size, 1);
  frames.run(500);
  const rendered = renderer.renders;
  assert.ok(rendered >= 30);
  engine.pause();
  assert.equal(frames.pending.size, 0);
  frames.run(500);
  assert.equal(renderer.renders, rendered, "暫停時不畫");
  engine.resume();
  assert.equal(frames.pending.size, 1);
  frames.run(100);
  assert.ok(renderer.renders > rendered);
  engine.stop();
  assert.equal(frames.pending.size, 0);
  assert.equal(frames.step(), 0, "結束後沒有排定的幀");
});

test("粒子數有上限：長時間播放加大量連送，同時存在的粒子（含金幣、彩帶、花瓣）不超過上限", () => {
  assert.equal(MAX_PARTICLES, 600);
  for (const tier of TIERS) {
    const { engine, frames } = makeEngine();
    engine.play({ tier, duration: DURATIONS[tier], count: 99 });
    let peak = engine.particleCount();
    for (let frame = 0; frame < 400; frame += 1) {
      if (frame % 3 === 0) engine.combo(2 + frame);
      frames.step(16);
      peak = Math.max(peak, engine.particleCount());
      let drawn = 0;
      engine.show?.group.traverse((object) => {
        if (object.isPoints) drawn += object.geometry.drawRange.count;
        if (object.isInstancedMesh) drawn += object.count;
      });
      assert.ok(drawn <= MAX_PARTICLES, `${tier} 第 ${frame} 幀畫了 ${drawn} 個`);
    }
    assert.ok(peak <= MAX_PARTICLES, `${tier} 最多 ${peak}`);
    assert.ok(peak > 100, `${tier} 連送確實加了粒子（${peak}）`);
    engine.stop();
    assert.equal(engine.particleCount(), 0);
  }
});

test("連送不重播：只加粒子，不換掉正在播的模型", () => {
  const { engine, frames } = makeEngine();
  engine.play({ tier: "cake", duration: 3500 });
  frames.run(400);
  const show = engine.show;
  const before = engine.particleCount();
  engine.combo(2);
  assert.equal(engine.show, show);
  assert.ok(engine.particleCount() > before);
});

test("pixelRatio 照 gift-fx.js 給的上限；畫布大小改變時重設 renderer 與鏡頭比例", () => {
  const canvas = makeCanvas(1280, 720);
  const { engine, renderer } = makeEngine({ canvas, pixelRatio: 1.5 });
  assert.equal(renderer.pixelRatio, 1.5);
  engine.play({ tier: "rose", duration: 2500 });
  assert.deepEqual(renderer.sizes.at(-1), [1280, 720, false], "不改畫布的 CSS 尺寸");
  assert.ok(Math.abs(engine.camera.aspect - 16 / 9) < 1e-9);
  canvas.clientWidth = 390;
  canvas.clientHeight = 600;
  engine.play({ tier: "rose", duration: 2500 });
  assert.deepEqual(renderer.sizes.at(-1), [390, 600, false]);
  assert.ok(engine.view.halfWidth < 4, "直式的畫面：可見寬度變小");
  assert.ok(engine.show.fit(1.15) < 1, "模型跟著縮小，放得下");
  assert.equal(makeEngine({ pixelRatio: 1 }).renderer.pixelRatio, 1);
});

test("畫布大小改變時用 ResizeObserver 的通知重設；動畫每一幀都不讀版面（不在 rAF 裡強迫重新排版）", () => {
  const observers = [];
  globalThis.ResizeObserver = class {
    constructor(callback) { this.callback = callback; this.disconnected = false; observers.push(this); }
    observe(target) { this.target = target; }
    disconnect() { this.disconnected = true; }
  };
  try {
    let reads = 0;
    const canvas = makeCanvas();
    for (const [name, value] of [["clientWidth", 1280], ["clientHeight", 720]]) {
      Object.defineProperty(canvas, name, { get: () => { reads += 1; return value; } });
    }
    const { engine, renderer, frames } = makeEngine({ canvas });
    assert.equal(observers[0].target, canvas);
    engine.play({ tier: "rose", duration: 2500 });
    const afterPlay = reads;
    frames.run(300);
    assert.equal(reads, afterPlay, "演出中不讀 clientWidth／clientHeight");
    observers[0].callback([{ contentRect: { width: 1600, height: 900 } }]);
    frames.step();
    assert.deepEqual(renderer.sizes.at(-1), [1600, 900, false]);
    engine.dispose();
    assert.equal(observers[0].disconnected, true);
  } finally {
    delete globalThis.ResizeObserver;
  }
});

test("皇冠：畫面變暗、落地後才有輕微鏡頭震動；其他等級不變暗", () => {
  const crown = makeEngine();
  crown.engine.play({ tier: "crown", duration: 5000 });
  crown.frames.run(1000);
  assert.equal(crown.engine.camera.position.x, 0, "降落前不震動");
  crown.frames.run(1000);
  const dimmed = crown.renderer.clearAlphas.at(-1);
  assert.ok(dimmed > 0.4 && dimmed <= 0.55, `中段變暗（${dimmed}）`);
  const shake = Math.hypot(crown.engine.camera.position.x, crown.engine.camera.position.y);
  assert.ok(shake > 0 && shake < 0.2, `落地後輕微震動（${shake}）`);
  crown.frames.run(1500);
  assert.equal(Math.hypot(crown.engine.camera.position.x, crown.engine.camera.position.y), 0, "震動只有一下");
  crown.frames.run(1600);
  assert.ok(crown.renderer.clearAlphas.at(-1) < 0.05, "結束前恢復亮度");
  for (const tier of ["rocket", "cake", "rose"]) {
    const other = makeEngine();
    other.engine.play({ tier, duration: DURATIONS[tier] });
    other.frames.run(DURATIONS[tier]);
    assert.ok(other.renderer.clearAlphas.every((alpha) => alpha === 0), tier);
  }
});

test("排隊縮短成 1.5 秒時，四種演出都能播到最後（金幣、彩帶、花瓣都有出場）", () => {
  for (const tier of TIERS) {
    const { engine, frames } = makeEngine();
    engine.play({ tier, duration: 1500 });
    frames.run(1500);
    assert.ok(engine.elapsed >= 1500, tier);
    const pieces = engine.show.pieces.flatMap((group) => group.items);
    if (pieces.length) assert.ok(pieces.some((item) => Number.isFinite(item.start)), `${tier} 的小物件有出場`);
  }
});

test("webglcontextlost：阻止預設處理、停止演出並通知 gift-fx.js", () => {
  const { engine, canvas, events, frames } = makeEngine();
  engine.play({ tier: "rocket", duration: 4000 });
  let prevented = false;
  canvas.listeners.get("webglcontextlost")({ preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(events.lost, 1);
  assert.equal(engine.show, null);
  assert.equal(frames.pending.size, 0);
});

test("演出中發生錯誤：停下來並通知 gift-fx.js 改用平面特效，不丟出例外", () => {
  const { engine, events, frames } = makeEngine();
  const error = console.error;
  console.error = () => {};
  try {
    engine.play({ tier: "crown", duration: 5000 });
    engine.show.update = () => { throw new Error("test-only: broken frame"); };
    assert.doesNotThrow(() => frames.step());
    assert.equal(events.errors.length, 1);
    assert.equal(engine.show, null);
    assert.equal(frames.pending.size, 0);
  } finally {
    console.error = error;
  }
});

test("每幀回報時間給 gift-fx.js（幀時間監看）；卡頓後一次最多前進 50 ms", () => {
  const { engine, events, frames } = makeEngine();
  engine.play({ tier: "rose", duration: 2500 });
  frames.step(16);
  frames.step(16);
  assert.deepEqual(events.frames, [16, 32]);
  const before = engine.elapsed;
  frames.step(1000);
  assert.ok(engine.elapsed - before <= 50 + 1e-9);
});

test("dispose：釋放 renderer、共用的光暈與 matcap 貼圖並移除事件；不認識的等級用玫瑰級", () => {
  const { engine, renderer, canvas, glow, matcaps } = makeEngine();
  let glowDisposed = false;
  glow.addEventListener("dispose", () => { glowDisposed = true; });
  const matcapsDisposed = new Set();
  for (const [name, texture] of Object.entries(matcaps)) texture.addEventListener("dispose", () => matcapsDisposed.add(name));
  engine.play({ tier: "unknown", duration: 2500 });
  assert.ok(engine.show instanceof SHOWS.rose);
  engine.stop();
  assert.equal(glowDisposed, false, "每段結束不釋放共用貼圖");
  assert.equal(matcapsDisposed.size, 0);
  engine.dispose();
  assert.equal(glowDisposed, true);
  assert.equal(matcapsDisposed.size, Object.keys(MATCAP_STYLES).length);
  assert.equal(renderer.disposed, 1);
  assert.equal(renderer.lost, 1, "立刻釋放 WebGL context");
  assert.equal(canvas.listeners.has("webglcontextlost"), false);
});

test("gift-3d.js 不 import Three.js、不下載模型或貼圖，也不碰主播送出的影像", async () => {
  const source = await readFile(new URL("../static/js/gift-3d.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /^\s*import\s/m, "THREE 由 gift-fx.js 傳入");
  assert.doesNotMatch(source, /Loader\(|fetch\(|\.glb|\.gltf|\.png|\.jpg/, "模型與貼圖都在程式裡產生");
  assert.doesNotMatch(source, /filter-canvas|captureStream|localStream/);
  assert.doesNotMatch(source, /new\s+EffectComposer|UnrealBloomPass|postprocessing\//, "不用後製");
  assert.doesNotMatch(source, /MeshStandardMaterial|MeshPhysicalMaterial|PMREMGenerator|RoomEnvironment|AmbientLight|DirectionalLight/,
    "金屬感用 matcap：不需要 PBR 材質、燈光與環境圖");
});
