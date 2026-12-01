/**
 * AR 禮物特效的繪製（AR-GIFTS.md，#108）：皇冠、火箭、派對帽、玫瑰畫在送出畫面的 canvas 2D 上。
 *
 * 外觀和 3D 禮物特效一致：暖機時用 gift-3d.js 的模型與 matcap 材質（同一個 Gift3DEngine），以 Three.js 預先算繪成圖片
 * （皇冠 7 個左右轉頭的角度、火箭、玫瑰）；派對帽沒有對應的 3D 模型，用同一組顏色畫成圖片。
 * 暖機用的 WebGLRenderer 算完就釋放，播放時每一格只用 drawImage 與少量 2D 粒子，不跑 WebGL。
 */
import { earPoint, facePose, headTop, shoulderPoint } from "./ar-gifts.js";

// 皇冠預先算繪的左右轉頭角度（度）；播放時取最接近 yaw 的一張。
export const CROWN_YAWS = Object.freeze([-60, -40, -20, 0, 20, 40, 60]);
export const SPRITE_SIZE = 320;
// gift-3d.js 的配色（派對帽、火焰與 ×N 用）。
export const PALETTE = Object.freeze({
  gold: "#ffc94d", goldLight: "#ffe8a3", purple: "#7c3aed", lavender: "#c4b5fd", pink: "#f9a8d4",
  cream: "#fff7ed", flame: "#ffa53b", flameCore: "#fff1b8", smoke: "#e5e7eb",
});
// 大小（相對臉框）：皇冠寬度、派對帽寬度、玫瑰高度、火箭高度。
export const SIZE_RATIOS = Object.freeze({ crown: 1.05, hat: 0.62, rose: 0.62, rocket: 0.95 });
export const MAX_FLAME_PARTICLES = 160;

const clamp01 = (value) => Math.min(1, Math.max(0, value));
const easeOutCubic = (x) => 1 - (1 - x) ** 3;
const easeInCubic = (x) => x ** 3;
function easeOutBounce(x) {
  const n = 7.5625;
  const d = 2.75;
  if (x < 1 / d) return n * x * x;
  if (x < 2 / d) return n * (x -= 1.5 / d) * x + 0.75;
  if (x < 2.5 / d) return n * (x -= 2.25 / d) * x + 0.9375;
  return n * (x -= 2.625 / d) * x + 0.984375;
}

/** 不透明像素的範圍（暖機時算一次）：決定縮放比例。 */
export function opaqueBounds(data, width, height, threshold = 8) {
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (data[(y * width + x) * 4 + 3] > threshold) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  return maxX < 0 ? null : { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

/** 皇冠圖片：取最接近 yaw（弧度）的角度。 */
export function nearestCrown(crowns, yaw) {
  const degrees = (yaw * 180) / Math.PI;
  let best = crowns[0];
  for (const item of crowns) if (Math.abs(item.yaw - degrees) < Math.abs(best.yaw - degrees)) best = item;
  return best;
}

function newCanvas(doc, width, height) {
  const canvas = doc.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

/** 派對帽：圓錐、斜條紋（粉、薰衣草、淺金）、帽緣與頂端毛球；anchor 是帽底中點。 */
export function paintPartyHat(doc, size = SPRITE_SIZE) {
  const canvas = newCanvas(doc, size, size);
  const g = canvas.getContext("2d");
  const apex = { x: size * 0.5, y: size * 0.12 };
  const left = { x: size * 0.25, y: size * 0.84 };
  const right = { x: size * 0.75, y: size * 0.84 };
  g.save();
  g.beginPath();
  g.moveTo(apex.x, apex.y);
  g.lineTo(right.x, right.y);
  g.quadraticCurveTo(size * 0.5, size * 0.9, left.x, left.y);
  g.closePath();
  g.clip();
  const colors = [PALETTE.pink, PALETTE.lavender, PALETTE.goldLight];
  const band = size * 0.11;
  for (let index = -8; index < 14; index += 1) {
    g.fillStyle = colors[((index % 3) + 3) % 3];
    g.beginPath();
    g.moveTo(index * band, size);
    g.lineTo(index * band + band, size);
    g.lineTo(index * band + band + size * 0.6, 0);
    g.lineTo(index * band + size * 0.6, 0);
    g.closePath();
    g.fill();
  }
  // 圓錐的明暗：左亮右暗。
  const shade = g.createLinearGradient(left.x, 0, right.x, 0);
  shade.addColorStop(0, "rgba(255,255,255,0.28)");
  shade.addColorStop(0.55, "rgba(255,255,255,0)");
  shade.addColorStop(1, "rgba(60,20,90,0.32)");
  g.fillStyle = shade;
  g.fillRect(0, 0, size, size);
  g.restore();
  // 帽緣與毛球。
  g.fillStyle = PALETTE.cream;
  g.beginPath();
  g.ellipse(size * 0.5, size * 0.85, size * 0.27, size * 0.045, 0, 0, Math.PI * 2);
  g.fill();
  const pom = g.createRadialGradient(apex.x - size * 0.02, apex.y - size * 0.03, size * 0.01, apex.x, apex.y, size * 0.07);
  pom.addColorStop(0, "#ffffff");
  pom.addColorStop(0.5, PALETTE.goldLight);
  pom.addColorStop(1, PALETTE.gold);
  g.fillStyle = pom;
  g.beginPath();
  g.arc(apex.x, apex.y, size * 0.07, 0, Math.PI * 2);
  g.fill();
  return { image: canvas, anchor: { x: size * 0.5, y: size * 0.85 }, bounds: { x: size * 0.23, y: size * 0.05, w: size * 0.54, h: size * 0.85 } };
}

// 分段做：每算一張圖、每暖機一級之後讓瀏覽器喘口氣（處理一格畫面），不會一次佔住主執行緒太久。
function defaultPause() {
  return new Promise((resolve) => globalThis.setTimeout(resolve, 0));
}

/**
 * 暖機：載入 Three.js 與 gift-3d.js，用 Gift3DEngine 的材質把三個模型算繪成圖片後釋放 renderer，最後暖機 2D 繪製。
 * 回傳 { crowns: [{ yaw, image, anchor, bounds }], rocket, rose, hat, warmUpMs, preparedMs }；
 * anchor 是模型上的掛點在圖片裡的位置。
 */
export async function createArSprites({
  doc = globalThis.document,
  loadThree = () => import("./vendor/three/three.module.min.js"),
  loadGift3d = () => import("./gift-3d.js"),
  size = SPRITE_SIZE,
  pause = defaultPause,
  now = () => globalThis.performance?.now?.() ?? Date.now(),
} = {}) {
  const started = now();
  const THREE = await loadThree();
  const gift3d = await loadGift3d();
  const canvas = newCanvas(doc, size, size);
  const engine = new gift3d.Gift3DEngine({
    THREE, canvas, pixelRatio: 1, requestAnimationFrame: () => 0, cancelAnimationFrame: () => {},
  });
  const shows = [];
  try {
    engine.renderer.setSize(size, size, false);
    const camera = new THREE.PerspectiveCamera(30, 1, 0.1, 100);
    camera.position.set(0, 0, 7);
    camera.lookAt(0, 0, 0);
    const scene = new THREE.Scene();
    const shoot = (model, anchorLocal) => {
      engine.renderer.setClearColor(0x000000, 0);
      engine.renderer.clear();
      engine.renderer.render(scene, camera);
      const image = newCanvas(doc, size, size);
      const g = image.getContext("2d", { willReadFrequently: true });
      g.drawImage(engine.renderer.domElement, 0, 0, size, size);
      model.updateMatrixWorld(true);
      const point = model.localToWorld(anchorLocal.clone()).project(camera);
      const bounds = opaqueBounds(g.getImageData(0, 0, size, size).data, size, size)
        ?? { x: 0, y: 0, w: size, h: size };
      return { image, anchor: { x: ((point.x + 1) / 2) * size, y: ((1 - point.y) / 2) * size }, bounds };
    };
    // 每個演出只留主角：光束、光暈 sprite、粒子都藏起來（加法混合疊在影片上會變成色塊）。
    const only = (show, model) => {
      shows.push(show);
      show.group.traverse((child) => {
        if (child.isSprite || child.isPoints || child.isInstancedMesh) child.visible = false;
      });
      show.group.children.forEach((child) => { child.visible = child === model; });
      show.group.position.set(0, 0, 0);
      show.group.rotation.set(0, 0, 0);
      show.group.scale.set(1, 1, 1);
      model.position.set(0, 0, 0);
      model.scale.set(1, 1, 1);
      scene.add(show.group);
      return model;
    };

    const crownShow = new gift3d.SHOWS.crown(engine);
    const crown = only(crownShow, crownShow.crown);
    const crowns = [];
    for (const yaw of CROWN_YAWS) {
      crown.rotation.set(0.28, (yaw * Math.PI) / 180, 0);
      // 掛點：下緣金邊的中心（戴在頭頂的位置）。
      crowns.push({ yaw, ...shoot(crown, new THREE.Vector3(0, -0.42, 0)) });
      await pause();
    }
    scene.remove(crownShow.group);

    const rocketShow = new gift3d.SHOWS.rocket(engine);
    const rocket = only(rocketShow, rocketShow.rocket);
    rocket.rotation.set(0.15, 0.6, 0);
    // 掛點：噴嘴（火焰從這裡噴出）；機身朝上。
    const rocketSprite = shoot(rocket, new THREE.Vector3(0, -0.95, 0));
    scene.remove(rocketShow.group);
    await pause();

    const roseShow = new gift3d.SHOWS.rose(engine);
    const rose = only(roseShow, roseShow.rose);
    // 花苞朝鏡頭多傾一點，看得到一圈圈的花瓣（太側面時像一片扁平的花）。
    rose.rotation.set(0.85, 0.2, -0.25);
    // 掛點：花苞中心（別在耳邊的位置）。
    const roseSprite = shoot(rose, new THREE.Vector3(0, 0, 0));
    scene.remove(roseShow.group);
    await pause();

    const sprites = { crowns, rocket: rocketSprite, rose: roseSprite, hat: paintPartyHat(doc, size) };
    try {
      sprites.warmUpMs = await warmUpDrawing(doc, sprites, { pause, now });
    } catch {
      // 暖機失敗不影響載入：第一次播放時才準備，可能卡一下。
      sprites.warmUpMs = null;
    }
    sprites.preparedMs = Math.round((now() - started) * 10) / 10;
    return sprites;
  } finally {
    for (const show of shows) {
      try { show.dispose?.(); } catch { /* 釋放失敗不影響圖片 */ }
    }
    engine.dispose();
  }
}

// 暖機用的假臉（0～1 的比例）：臉在畫面中間偏下，四級都畫得出來。
const WARM_FACE = Object.freeze({
  box: { x: 0.42, y: 0.4, w: 0.16, h: 0.3 },
  keypoints: [{ x: 0.47, y: 0.48 }, { x: 0.53, y: 0.48 }, { x: 0.5, y: 0.55 }, { x: 0.5, y: 0.62 }, { x: 0.43, y: 0.52 }, { x: 0.57, y: 0.52 }],
  score: 1,
});

/**
 * 在一個看不見的 canvas 上把四級各畫幾格，每一級讀一個像素讓 GPU 真的執行，之後讓瀏覽器喘口氣。
 * 實測（AR-GIFTS.md 的量測）：沒有暖機時，直播中第一次播火箭會讓送出的畫面停約 0.25 秒（第一次用到放射狀漸層與
 * "lighter" 混合時 GPU 準備著色器），觀眾端凍結一次；之後的火箭不會。暖機把這段準備移到開播前（頁面載入後閒置時）。
 * canvas 要夠大（640×360）才會走 GPU 加速，和送出畫面的 canvas 相同。回傳耗時（ms，含喘口氣的時間）。
 */
export async function warmUpDrawing(doc, sprites, {
  pause = defaultPause, now = () => globalThis.performance?.now?.() ?? Date.now(),
} = {}) {
  const started = now();
  const canvas = newCanvas(doc, 640, 360);
  const context = canvas.getContext("2d");
  if (!context) return null;
  const pose = facePose(WARM_FACE, 640, 360);
  const random = () => 0.5;
  for (const [name, duration] of [["crown", 5000], ["cake", 3500], ["rose", 2500], ["rocket", 4000]]) {
    const state = {};
    for (const elapsed of name === "rocket" ? [0, 400, 800, 1200, 1600] : [200, 1500, duration - 200]) {
      const show = {
        show: { name }, elapsed, duration, count: 2, event: null,
        envelope: { phase: elapsed < 450 ? "enter" : elapsed > duration - 400 ? "exit" : "hold", progress: 0.5, opacity: 0.8 },
      };
      drawArShow(context, { show, pose, sprites, width: 640, height: 360, time: elapsed, state, random });
    }
    context.getImageData(0, 0, 1, 1);
    await pause();
  }
  canvas.width = 0;
  canvas.height = 0;
  return Math.round((now() - started) * 10) / 10;
}

// ===== 每一格的繪製 =====

function drawSprite(context, sprite, x, y, angle, targetSize, { axis = "w", opacity = 1, flip = false } = {}) {
  const scale = targetSize / (axis === "h" ? sprite.bounds.h : sprite.bounds.w);
  const width = sprite.image.width * scale;
  const height = sprite.image.height * scale;
  context.save();
  context.globalAlpha = clamp01(opacity);
  context.translate(x, y);
  context.rotate(angle);
  if (flip) context.scale(-1, 1);
  context.drawImage(sprite.image, -sprite.anchor.x * scale, -sprite.anchor.y * scale, width, height);
  context.restore();
}

function drawCount(context, count, x, y, size, opacity) {
  if (!(count >= 2)) return;
  context.save();
  context.globalAlpha = clamp01(opacity);
  context.font = `800 ${Math.max(12, Math.round(size))}px system-ui, sans-serif`;
  context.textAlign = "left";
  context.textBaseline = "middle";
  context.lineWidth = Math.max(2, size * 0.14);
  context.strokeStyle = "rgba(30, 12, 60, 0.85)";
  context.fillStyle = PALETTE.goldLight;
  const text = `×${count}`;
  context.strokeText(text, x, y);
  context.fillText(text, x, y);
  context.restore();
}

function twinkles(context, x, y, radius, time, opacity) {
  context.save();
  context.globalAlpha = clamp01(opacity) * 0.9;
  context.fillStyle = PALETTE.goldLight;
  for (let index = 0; index < 5; index += 1) {
    const phase = time / 260 + index * 1.7;
    const size = radius * 0.07 * (0.5 + 0.5 * Math.sin(phase));
    const angle = index * 1.26 + time / 1800;
    const px = x + Math.cos(angle) * radius;
    const py = y + Math.sin(angle) * radius * 0.45 - radius * 0.35;
    context.beginPath();
    context.moveTo(px, py - size * 2);
    context.lineTo(px + size * 0.5, py - size * 0.5);
    context.lineTo(px + size * 2, py);
    context.lineTo(px + size * 0.5, py + size * 0.5);
    context.lineTo(px, py + size * 2);
    context.lineTo(px - size * 0.5, py + size * 0.5);
    context.lineTo(px - size * 2, py);
    context.lineTo(px - size * 0.5, py - size * 0.5);
    context.closePath();
    context.fill();
  }
  context.restore();
}

function drawCrown(context, { pose, show, sprites, time }) {
  const top = headTop(pose);
  const { phase, progress, opacity } = show.envelope;
  let offset = 0;
  if (phase === "enter") offset = -(1 - easeOutBounce(progress)) * 1.2 * pose.height;
  else if (phase === "exit") offset = -easeInCubic(progress) * 0.8 * pose.height;
  else offset = Math.sin(time / 420) * 0.015 * pose.height;
  // 往「臉的上方」偏移，歪頭時沿著頭的方向落下。
  const x = top.x + Math.sin(top.angle) * -offset;
  const y = top.y + Math.cos(top.angle) * offset;
  const sprite = nearestCrown(sprites.crowns, pose.yaw);
  drawSprite(context, sprite, x, y, top.angle, pose.width * SIZE_RATIOS.crown, { opacity });
  if (phase === "hold") twinkles(context, x, y, pose.width * 0.62, time, opacity);
  drawCount(context, show.count, x + pose.width * 0.55, y - pose.height * 0.35, pose.height * 0.22, opacity);
}

function drawHat(context, { pose, show, sprites, time }) {
  const top = headTop(pose);
  const { phase, progress, opacity } = show.envelope;
  let lift = 0;
  if (phase === "enter") lift = (1 - easeOutBounce(progress)) * pose.height;
  else if (phase === "exit") lift = easeInCubic(progress) * 0.7 * pose.height;
  // 歪戴一點、輕輕搖。
  const angle = top.angle + 0.18 + (phase === "hold" ? Math.sin(time / 300) * 0.05 : 0);
  const x = top.x + Math.sin(top.angle) * lift + pose.width * 0.08;
  const y = top.y - Math.cos(top.angle) * lift;
  drawSprite(context, sprites.hat, x, y, angle, pose.width * SIZE_RATIOS.hat, { opacity });
  drawCount(context, show.count, x + pose.width * 0.38, y - pose.height * 0.5, pose.height * 0.22, opacity);
}

function drawRose(context, { pose, show, sprites, time }) {
  const ear = earPoint(pose);
  const { phase, progress, opacity } = show.envelope;
  let grow = 1;
  if (phase === "enter") grow = easeOutCubic(progress);
  else if (phase === "exit") grow = 1 - progress * 0.4;
  const sway = phase === "hold" ? Math.sin(time / 350) * 0.06 : 0;
  const flip = ear.side === "left";
  drawSprite(context, sprites.rose, ear.x, ear.y, ear.angle + sway, pose.height * SIZE_RATIOS.rose * grow,
    { axis: "h", opacity, flip });
  const side = flip ? -1 : 1;
  drawCount(context, show.count, ear.x + side * pose.width * 0.22 - (flip ? pose.height * 0.3 : 0), ear.y - pose.height * 0.3,
    pose.height * 0.2, opacity);
}

/** 火箭：從肩膀點火，沿弧線加速飛出畫面上方，沿路留下火焰與煙；發射點在開演時決定，之後不跟著頭。 */
function drawRocket(context, { pose, show, sprites, width, height, time, state, random }) {
  if (!state.launch) {
    const shoulder = shoulderPoint(pose, width, height);
    state.launch = { ...shoulder, size: pose.height * SIZE_RATIOS.rocket };
    state.particles = [];
    state.lastTime = time;
  }
  const { launch } = state;
  const elapsed = show.elapsed;
  const duration = show.duration;
  const ignition = duration * 0.15;
  const flightEnd = duration * 0.8;
  const t = clamp01((elapsed - ignition) / (flightEnd - ignition));
  const travel = easeInCubic(t);
  // 往畫面中間偏、飛出上緣（終點在畫面外）。
  const targetX = launch.x + (launch.side === "right" ? -1 : 1) * width * 0.18;
  const startY = launch.y;
  const endY = -launch.size * 1.5;
  const x = launch.x + (targetX - launch.x) * travel + Math.sin(t * Math.PI) * width * 0.03;
  const y = startY + (endY - startY) * travel;
  const dx = (targetX - launch.x) * 3 * t * t;
  const dy = (endY - startY) * 3 * t * t;
  const angle = t > 0 ? Math.atan2(dx, -dy) : 0;
  const shake = elapsed < ignition ? Math.sin(time / 18) * launch.size * 0.02 : 0;
  const appear = clamp01(elapsed / Math.max(1, ignition * 0.7));
  const fade = elapsed > flightEnd ? 1 - clamp01((elapsed - flightEnd) / (duration - flightEnd)) : 1;
  // 火焰粒子：從噴嘴往飛行的反方向噴。
  const step = Math.max(0, Math.min(100, time - state.lastTime));
  state.lastTime = time;
  if (elapsed < flightEnd) {
    const count = Math.min(6, Math.round(step / 6) + 1);
    for (let index = 0; index < count && state.particles.length < MAX_FLAME_PARTICLES; index += 1) {
      const spread = (random() - 0.5) * 0.6;
      const speed = launch.size * (0.6 + random() * 0.8);
      state.particles.push({
        x: x + shake, y, vx: Math.sin(angle + Math.PI + spread) * speed, vy: -Math.cos(angle + Math.PI + spread) * speed,
        life: 0, maxLife: 260 + random() * 320, radius: launch.size * (0.09 + random() * 0.07), smoke: random() < 0.3,
      });
    }
  }
  context.save();
  for (const particle of state.particles) {
    particle.life += step;
    particle.x += (particle.vx * step) / 1000;
    particle.y += (particle.vy * step) / 1000;
  }
  state.particles = state.particles.filter((particle) => particle.life < particle.maxLife);
  for (const particle of state.particles) {
    const left = 1 - particle.life / particle.maxLife;
    const radius = particle.radius * (particle.smoke ? 1.6 - left * 0.6 : 0.5 + left * 0.5);
    context.globalAlpha = (particle.smoke ? 0.35 : 0.9) * left * fade;
    context.globalCompositeOperation = particle.smoke ? "source-over" : "lighter";
    const glow = context.createRadialGradient(particle.x, particle.y, 0, particle.x, particle.y, radius);
    glow.addColorStop(0, particle.smoke ? PALETTE.smoke : PALETTE.flameCore);
    glow.addColorStop(0.45, particle.smoke ? "rgba(229,231,235,0.6)" : PALETTE.flame);
    glow.addColorStop(1, "rgba(255,165,59,0)");
    context.fillStyle = glow;
    context.beginPath();
    context.arc(particle.x, particle.y, radius, 0, Math.PI * 2);
    context.fill();
  }
  context.restore();
  if (y > endY && elapsed < flightEnd) {
    drawSprite(context, sprites.rocket, x + shake, y, angle, launch.size * (0.6 + 0.4 * appear), { axis: "h", opacity: appear * fade });
  }
  if (elapsed < ignition + duration * 0.2) {
    drawCount(context, show.count, launch.x + (launch.side === "right" ? -1 : 0.3) * launch.size * 0.9, launch.y - launch.size * 0.4,
      launch.size * 0.22, appear * fade);
  }
}

const DRAWERS = Object.freeze({ crown: drawCrown, cake: drawHat, rose: drawRose, rocket: drawRocket });

/**
 * 畫目前的演出（呼叫端已確認有臉）。show 來自 ArShowQueue.current（含 envelope、elapsed、count）；
 * state 是這一段演出自己的狀態（火箭的發射點與粒子），由呼叫端以 show.event 為 key 保存。
 */
export function drawArShow(context, { show, pose, sprites, width, height, time, state = {}, random = Math.random }) {
  const draw = DRAWERS[show?.show?.name];
  if (!draw || !pose || !sprites || show.envelope.phase === "done") return false;
  draw(context, { pose, show, sprites, width, height, time, state, random });
  return true;
}
