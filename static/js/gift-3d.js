/**
 * 3D 禮物特效的演出（GIFT-3D.md，#94）：皇冠、火箭、蛋糕、玫瑰四級。模型全部用 Three.js 幾何體在程式裡組出來，
 * 不下載模型或貼圖檔（光暈貼圖是程式畫的漸層）。由 gift-fx.js 在第一次需要 3D 時 dynamic import，
 * 並傳入 THREE 與 RoomEnvironment；這個檔案自己不 import Three.js，測試可以換成假的 renderer。
 *
 * 效能：
 * - 整頁只用一個 WebGLRenderer、重複使用；只在演出時跑 requestAnimationFrame，暫停或結束就停。
 * - 粒子（含金幣、彩帶、花瓣）同時最多 MAX_PARTICLES 個；連送加的粒子也受這個上限約束。
 * - 每段演出結束釋放這一段的 geometry／material，並把畫布清成透明。
 * - 光暈用加法混合的 sprite／points，不用 EffectComposer／bloom 後製。
 * 畫布只疊在頁面上，不畫進主播送出的影像。動畫都以 0～1 的進度撰寫：排隊時縮短成 1.5 秒也會完整播完。
 */

export const MAX_PARTICLES = 600;
// 預先編譯著色器最多等這麼久；超過就照舊在第一次使用時編譯，第一個禮物不會一直等。
export const PREPARE_TIMEOUT_MS = 4000;
// 每幀最多前進 50 ms：卡頓後不會一次跳太多，物理也比較穩。
const MAX_STEP_SECONDS = 0.05;
const CAMERA_Z = 10;
const CAMERA_FOV = 40;

// 紫色主題（--accent #7C3AED）與金色。
const COLORS = {
  gold: 0xffc94d, goldDeep: 0xf5b942, goldLight: 0xffe8a3,
  purple: 0x7c3aed, violet: 0x8b5cf6, lavender: 0xc4b5fd, lilac: 0xa78bfa,
  pink: 0xf9a8d4, rose: 0xe11d48, roseLight: 0xfb7185, cream: 0xfff7ed, white: 0xffffff,
  green: 0x16a34a, leaf: 0x22c55e, smoke: 0xe5e7eb, flame: 0xffa53b, flameCore: 0xfff1b8,
};

const clamp01 = (value) => Math.min(1, Math.max(0, value));
// t 在 [start, end] 之間的進度（0～1）。
const range = (t, start, end) => clamp01((t - start) / (end - start));
const easeOutCubic = (x) => 1 - (1 - x) ** 3;
const easeInCubic = (x) => x ** 3;
const easeOutBack = (x) => 1 + 2.70158 * (x - 1) ** 3 + 1.70158 * (x - 1) ** 2;
function easeOutBounce(x) {
  if (x < 1 / 2.75) return 7.5625 * x * x;
  if (x < 2 / 2.75) return 7.5625 * (x -= 1.5 / 2.75) * x + 0.75;
  if (x < 2.5 / 2.75) return 7.5625 * (x -= 2.25 / 2.75) * x + 0.9375;
  return 7.5625 * (x -= 2.625 / 2.75) * x + 0.984375;
}
// 淡入淡出包絡：開頭 fadeIn 內淡入，fadeOutStart 之後淡出。
const envelope = (t, fadeIn, fadeOutStart) => Math.min(range(t, 0, fadeIn), 1 - range(t, fadeOutStart, 1));

/** 粒子額度：同一段演出所有粒子系統與小物件共用，上限 MAX_PARTICLES。 */
class ParticleBudget {
  constructor(max) {
    this.max = max;
    this.used = 0;
  }

  take(count) {
    const granted = Math.max(0, Math.min(count, this.max - this.used));
    this.used += granted;
    return granted;
  }

  give(count) {
    this.used = Math.max(0, this.used - count);
  }
}

/** 一組 Points 粒子：固定容量的 BufferGeometry，每粒有位置、速度、壽命與 RGBA 顏色（越接近壽命終點越淡）。 */
class Particles {
  constructor(THREE, { capacity, size, texture, blending, budget, random }) {
    this.capacity = capacity;
    this.budget = budget;
    this.random = random;
    this.count = 0;
    this.position = new Float32Array(capacity * 3);
    this.velocity = new Float32Array(capacity * 3);
    this.color = new Float32Array(capacity * 4);
    this.base = new Float32Array(capacity * 4);
    this.life = new Float32Array(capacity);
    this.maxLife = new Float32Array(capacity);
    const geometry = new THREE.BufferGeometry();
    this.positionAttribute = new THREE.BufferAttribute(this.position, 3).setUsage(THREE.DynamicDrawUsage);
    this.colorAttribute = new THREE.BufferAttribute(this.color, 4).setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute("position", this.positionAttribute);
    geometry.setAttribute("color", this.colorAttribute);
    geometry.setDrawRange(0, 0);
    const material = new THREE.PointsMaterial({
      size, map: texture, vertexColors: true, transparent: true, depthWrite: false, blending, sizeAttenuation: true,
    });
    this.points = new THREE.Points(geometry, material);
    // 粒子會飛出原本的範圍，不做視錐剔除。
    this.points.frustumCulled = false;
  }

  // color 是 THREE.Color（線性色）；額度或容量用完就不發，回傳 false。
  emit(x, y, z, vx, vy, vz, life, color, alpha = 1) {
    if (this.count >= this.capacity || this.budget.take(1) === 0) return false;
    const index = this.count;
    this.count += 1;
    this.position.set([x, y, z], index * 3);
    this.velocity.set([vx, vy, vz], index * 3);
    this.base.set([color.r, color.g, color.b, alpha], index * 4);
    this.color.set([color.r, color.g, color.b, alpha], index * 4);
    this.life[index] = life;
    this.maxLife[index] = life;
    return true;
  }

  update(dt, { gravity = 0, drag = 0 } = {}) {
    const damping = Math.max(0, 1 - drag * dt);
    for (let index = 0; index < this.count;) {
      this.life[index] -= dt;
      if (this.life[index] <= 0) {
        this.kill(index);
        continue;
      }
      const p = index * 3;
      this.velocity[p + 1] -= gravity * dt;
      for (let axis = 0; axis < 3; axis += 1) {
        this.velocity[p + axis] *= damping;
        this.position[p + axis] += this.velocity[p + axis] * dt;
      }
      const c = index * 4;
      this.color[c + 3] = this.base[c + 3] * (this.life[index] / this.maxLife[index]);
      index += 1;
    }
    this.points.geometry.setDrawRange(0, this.count);
    this.positionAttribute.needsUpdate = true;
    this.colorAttribute.needsUpdate = true;
  }

  // 用最後一粒填補，維持連續的繪製範圍。
  kill(index) {
    const last = this.count - 1;
    if (index !== last) {
      this.position.copyWithin(index * 3, last * 3, last * 3 + 3);
      this.velocity.copyWithin(index * 3, last * 3, last * 3 + 3);
      this.color.copyWithin(index * 4, last * 4, last * 4 + 4);
      this.base.copyWithin(index * 4, last * 4, last * 4 + 4);
      this.life[index] = this.life[last];
      this.maxLife[index] = this.maxLife[last];
    }
    this.count -= 1;
    this.budget.give(1);
  }

  // 一次往四面八方噴出最多 count 粒；回傳實際噴出的數量。
  burst(origin, count, { speed, spread = 0.4, life, colors, alpha = 1, depth = 0.6 }) {
    let emitted = 0;
    for (let index = 0; index < count; index += 1) {
      const theta = this.random() * Math.PI * 2;
      const phi = Math.acos(2 * this.random() - 1);
      const velocity = speed * (1 - spread / 2 + this.random() * spread);
      const color = colors[Math.floor(this.random() * colors.length)];
      if (!this.emit(origin.x, origin.y, origin.z,
        velocity * Math.sin(phi) * Math.cos(theta), velocity * Math.sin(phi) * Math.sin(theta),
        velocity * Math.cos(phi) * depth, life * (0.7 + this.random() * 0.6), color, alpha)) break;
      emitted += 1;
    }
    return emitted;
  }
}

/** 用 InstancedMesh 畫的一群小物件（金幣、彩帶、花瓣）：每個有位置、速度、旋轉與開始時間（秒）。 */
class Pieces {
  constructor(THREE, { geometry, material, count, budget, colors = null }) {
    this.budget = budget;
    this.count = budget.take(count);
    this.mesh = new THREE.InstancedMesh(geometry, material, Math.max(1, this.count));
    this.mesh.count = this.count;
    this.mesh.frustumCulled = false;
    this.dummy = new THREE.Object3D();
    // start 是 Infinity 時還沒出場；由各演出在適當時機（例如落地）設定。
    this.items = Array.from({ length: this.count }, () => ({
      position: new THREE.Vector3(), velocity: new THREE.Vector3(), rotation: new THREE.Vector3(),
      spin: new THREE.Vector3(), scale: 1, start: Infinity,
    }));
    if (colors) {
      const color = new THREE.Color();
      for (let index = 0; index < this.count; index += 1) this.mesh.setColorAt(index, color.setHex(colors[index % colors.length]));
      if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
    }
  }

  update(elapsed, dt, { gravity = 0, drag = 0, flutter = 0, scale = 1 } = {}) {
    const damping = Math.max(0, 1 - drag * dt);
    this.items.forEach((item, index) => {
      const active = elapsed >= item.start;
      if (active) {
        item.velocity.y -= gravity * dt;
        item.velocity.multiplyScalar(damping);
        if (flutter) item.velocity.x += Math.sin(elapsed * 6 + index) * flutter * dt;
        item.position.addScaledVector(item.velocity, dt);
        item.rotation.addScaledVector(item.spin, dt);
      }
      this.dummy.position.copy(item.position);
      this.dummy.rotation.set(item.rotation.x, item.rotation.y, item.rotation.z);
      this.dummy.scale.setScalar(active ? item.scale * scale : 0);
      this.dummy.updateMatrix();
      this.mesh.setMatrixAt(index, this.dummy.matrix);
    });
    this.mesh.instanceMatrix.needsUpdate = true;
  }

  release() {
    this.budget.give(this.count);
    this.count = 0;
  }
}

/** 一段演出的共同部分：群組、粒子額度、連送、釋放資源。update(t, dt) 的 t 是 0～1 的進度，dt 是秒。 */
class Show {
  constructor(engine) {
    this.engine = engine;
    this.THREE = engine.THREE;
    this.random = engine.random;
    this.budget = new ParticleBudget(MAX_PARTICLES);
    this.group = new this.THREE.Group();
    this.pieces = [];
    this.elapsed = 0;
    this.sparkles = null;
    this.comboColors = [];
  }

  color(hex) {
    return new this.THREE.Color(hex);
  }

  // 主角的大小跟著畫面寬度：窄的播放器也放得下。
  fit(base) {
    return Math.min(base, this.engine.view.halfWidth / 3);
  }

  particles(options) {
    const system = new Particles(this.THREE, { ...options, budget: this.budget, random: this.random });
    this.group.add(system.points);
    return system;
  }

  instanced(options) {
    const pieces = new Pieces(this.THREE, { ...options, budget: this.budget });
    this.group.add(pieces.mesh);
    this.pieces.push(pieces);
    return pieces;
  }

  glowSprite(color, scale, opacity = 1) {
    const THREE = this.THREE;
    const sprite = new THREE.Sprite(new THREE.SpriteMaterial({
      map: this.engine.glowTexture, color, blending: THREE.AdditiveBlending, transparent: true, depthWrite: false, opacity,
    }));
    sprite.scale.set(scale, scale, 1);
    return sprite;
  }

  focus() {
    return new this.THREE.Vector3(0, 0, 0.5);
  }

  // 連送：在主角附近加一圈亮點（受額度上限約束）；×N 跳動由 gift-fx.js 的 DOM 處理。
  combo(count) {
    this.sparkles?.burst(this.focus(), Math.min(40, 12 + count * 2), { speed: 2.4, life: 0.9, colors: this.comboColors });
  }

  dim() {
    return 0;
  }

  shake() {
    return 0;
  }

  // keep：預熱用的那一組把 material 收進 keep（不釋放），讓編譯好的著色器程式留著；一般演出全部釋放。
  dispose(keep = null) {
    for (const pieces of this.pieces) pieces.release();
    this.group.traverse((object) => {
      // Sprite 的 geometry 是 Three.js 所有 sprite 共用的，不能釋放。
      if (!object.isSprite) object.geometry?.dispose?.();
      const materials = Array.isArray(object.material) ? object.material : [object.material];
      for (const material of materials) {
        if (!material) continue;
        if (keep) keep.add(material);
        else material.dispose?.();
      }
      if (object.isInstancedMesh) object.dispose?.();
    });
    this.group.removeFromParent();
    this.pieces = [];
  }
}

/** 皇冠級（約 5 秒）：畫面變暗、光束、金屬皇冠旋轉降落、寶石光暈、金幣雨、輕微鏡頭震動。 */
class CrownShow extends Show {
  constructor(engine) {
    super(engine);
    const THREE = this.THREE;
    // 金屬感來自 RoomEnvironment 的環境圖（scene.environment）。
    const gold = new THREE.MeshStandardMaterial({ color: COLORS.gold, metalness: 1, roughness: 0.22, envMapIntensity: 1.3,
      side: THREE.DoubleSide });
    const gem = new THREE.MeshStandardMaterial({ color: COLORS.violet, emissive: COLORS.purple, emissiveIntensity: 0.7,
      metalness: 0.15, roughness: 0.08 });
    const pearl = new THREE.MeshStandardMaterial({ color: COLORS.white, metalness: 0.4, roughness: 0.15 });
    // 光束：從上方打下的半透明圓錐，加法混合，在皇冠後面慢慢擺動。
    this.beams = new THREE.Group();
    [COLORS.goldLight, COLORS.lavender, COLORS.goldLight, COLORS.lilac, COLORS.goldLight].forEach((color, index) => {
      const beam = new THREE.Mesh(new THREE.ConeGeometry(1.4, 9, 32, 1, true), new THREE.MeshBasicMaterial({
        color, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide,
      }));
      beam.position.set((index - 2) * 1.6, 1.2, -3);
      this.beams.add(beam);
    });
    this.group.add(this.beams);
    // 皇冠：錐形的環＋上下金邊＋五個尖角（頂端珍珠）＋正面大寶石與側面小寶石。
    this.crown = new THREE.Group();
    this.crown.add(new THREE.Mesh(new THREE.CylinderGeometry(1.15, 1, 0.75, 48, 1, true), gold));
    const topRim = new THREE.Mesh(new THREE.TorusGeometry(1.15, 0.08, 12, 48), gold);
    topRim.position.y = 0.375;
    topRim.rotation.x = Math.PI / 2;
    const bottomRim = new THREE.Mesh(new THREE.TorusGeometry(1, 0.1, 12, 48), gold);
    bottomRim.position.y = -0.375;
    bottomRim.rotation.x = Math.PI / 2;
    this.crown.add(topRim, bottomRim);
    for (let index = 0; index < 5; index += 1) {
      const angle = (index / 5) * Math.PI * 2;
      const spike = new THREE.Mesh(new THREE.ConeGeometry(0.26, 0.95, 16), gold);
      spike.position.set(Math.sin(angle) * 1.08, 0.85, Math.cos(angle) * 1.08);
      spike.rotation.set(Math.cos(angle) * 0.18, 0, -Math.sin(angle) * 0.18);
      const tip = new THREE.Mesh(new THREE.SphereGeometry(0.13, 16, 12), pearl);
      tip.position.set(Math.sin(angle) * 1.16, 1.36, Math.cos(angle) * 1.16);
      const side = new THREE.Mesh(new THREE.OctahedronGeometry(0.14), gem);
      side.position.set(Math.sin(angle + Math.PI / 5) * 1.1, 0, Math.cos(angle + Math.PI / 5) * 1.1);
      this.crown.add(spike, tip, side);
    }
    const jewel = new THREE.Mesh(new THREE.OctahedronGeometry(0.32), gem);
    jewel.position.set(0, 0.02, 1.12);
    jewel.scale.set(0.8, 1, 0.55);
    // 寶石光暈：加法混合的 sprite，跟著閃爍。
    this.jewelGlow = this.glowSprite(this.color(COLORS.lilac), 1.6, 0.9);
    this.jewelGlow.position.set(0, 0.02, 1.3);
    this.crown.add(jewel, this.jewelGlow);
    this.crown.rotation.x = 0.28;
    this.group.add(this.crown);
    // 皇冠背後的大光暈。
    this.halo = this.glowSprite(this.color(COLORS.goldDeep), 5, 0);
    this.halo.position.z = -1;
    this.group.add(this.halo);
    // 金幣雨：薄圓柱，落地後從上方分批落下並翻轉。
    this.coins = this.instanced({
      geometry: new THREE.CylinderGeometry(0.17, 0.17, 0.05, 20),
      material: new THREE.MeshStandardMaterial({ color: COLORS.goldDeep, metalness: 1, roughness: 0.3 }), count: 40,
    });
    this.sparkles = this.particles({ capacity: 360, size: 0.28, texture: engine.glowTexture, blending: THREE.AdditiveBlending });
    this.comboColors = [this.color(COLORS.gold), this.color(COLORS.goldLight), this.color(COLORS.lilac)];
    this.angle = 0;
    this.landed = false;
  }

  focus() {
    return this.crown.position.clone().add(new this.THREE.Vector3(0, 0.4, 0.5));
  }

  land() {
    const view = this.engine.view;
    // 金幣在剩下約 45% 的時間內分批落下（排隊縮短時也一樣）。
    const stagger = (this.engine.duration / 1000) * 0.45;
    this.coins.items.forEach((coin) => {
      coin.position.set((this.random() * 2 - 1) * view.halfWidth, view.halfHeight + 0.5 + this.random() * 1.5,
        -0.5 - this.random() * 2);
      coin.velocity.set(0, -1 - this.random() * 1.5, 0);
      coin.spin.set(3 + this.random() * 5, this.random() * 4, 2 + this.random() * 3);
      coin.start = this.elapsed + this.random() * stagger;
    });
    this.sparkles.burst(this.focus(), 90, { speed: 3.4, life: 1.1, colors: this.comboColors });
  }

  update(t, dt) {
    this.elapsed += dt;
    const view = this.engine.view;
    const glow = envelope(t, 0.12, 0.85);
    // 前 36% 從畫面上方旋轉降到中間（略為回彈），之後輕輕浮動；最後 12% 縮小離場。轉速先快後慢。
    const fall = easeOutBack(range(t, 0, 0.36));
    const top = view.halfHeight + 2.5;
    const rest = 0.35;
    this.crown.position.y = top - (top - rest) * fall + Math.sin(this.elapsed * 2.2) * 0.06 * range(t, 0.36, 0.5);
    this.angle += dt * (0.8 + 6 * (1 - range(t, 0, 0.4)));
    this.crown.rotation.y = this.angle;
    const exit = easeInCubic(range(t, 0.88, 1));
    this.crown.scale.setScalar(this.fit(1.15) * (1 - exit * 0.9));
    this.jewelGlow.material.opacity = 0.6 + Math.sin(this.elapsed * 7) * 0.3;
    this.halo.material.opacity = 0.55 * glow * range(t, 0.25, 0.4);
    this.halo.position.y = this.crown.position.y;
    this.beams.children.forEach((beam, index) => {
      beam.material.opacity = 0.16 * glow;
      beam.rotation.z = (index - 2) * -0.18 + Math.sin(this.elapsed * 0.8 + index) * 0.08;
    });
    if (!this.landed && t >= 0.36) {
      this.landed = true;
      this.land();
    }
    // 浮動期間寶石附近持續冒出少量亮點。
    if (this.landed && t < 0.85 && this.random() < 0.6) {
      const origin = this.focus();
      this.sparkles.emit(origin.x + (this.random() - 0.5) * 2.4, origin.y + (this.random() - 0.5) * 1.6, origin.z,
        (this.random() - 0.5) * 0.4, 0.4 + this.random() * 0.6, 0, 0.9, this.comboColors[Math.floor(this.random() * 3)]);
    }
    this.sparkles.update(dt, { gravity: 0.6, drag: 0.8 });
    this.coins.update(this.elapsed, dt, { gravity: 3.2, scale: 1 - exit });
  }

  // 畫面變暗：前 12% 漸暗到 55%，最後 15% 恢復。
  dim(t) {
    return 0.55 * envelope(t, 0.12, 0.85);
  }

  // 落地後一小段時間的輕微鏡頭震動。
  shake(t) {
    return t < 0.36 ? 0 : 0.09 * (1 - range(t, 0.36, 0.47));
  }
}

/** 火箭級（約 4 秒）：火箭從左下飛過，有火焰與煙霧粒子，在空中炸成紫金色煙火。 */
class RocketShow extends Show {
  constructor(engine) {
    super(engine);
    const THREE = this.THREE;
    this.rocket = new THREE.Group();
    // 先繞機身自轉（本地 Y）再轉向飛行方向（Z）。
    this.rocket.rotation.order = "ZYX";
    const hull = new THREE.MeshStandardMaterial({ color: 0xf3f0ff, metalness: 0.35, roughness: 0.35 });
    const accent = new THREE.MeshStandardMaterial({ color: COLORS.purple, metalness: 0.4, roughness: 0.3 });
    const glass = new THREE.MeshStandardMaterial({ color: COLORS.goldLight, emissive: COLORS.goldDeep, emissiveIntensity: 0.5,
      metalness: 0.2, roughness: 0.1 });
    const body = new THREE.Mesh(new THREE.CylinderGeometry(0.3, 0.34, 1.5, 28), hull);
    const nose = new THREE.Mesh(new THREE.ConeGeometry(0.3, 0.7, 28), accent);
    nose.position.y = 1.1;
    const porthole = new THREE.Mesh(new THREE.SphereGeometry(0.14, 16, 12), glass);
    porthole.position.set(0, 0.25, 0.29);
    const nozzle = new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.27, 0.2, 18),
      new THREE.MeshStandardMaterial({ color: 0x4b5563, metalness: 0.8, roughness: 0.4 }));
    nozzle.position.y = -0.85;
    this.rocket.add(body, nose, porthole, nozzle);
    for (let index = 0; index < 3; index += 1) {
      const angle = (index / 3) * Math.PI * 2;
      const fin = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.5, 0.36), accent);
      fin.position.set(Math.sin(angle) * 0.34, -0.55, Math.cos(angle) * 0.34);
      fin.rotation.y = angle;
      this.rocket.add(fin);
    }
    // 火焰：兩層加法混合的光暈，閃爍。
    this.flameOuter = this.glowSprite(this.color(COLORS.lilac), 1.1);
    this.flameCore = this.glowSprite(this.color(COLORS.flameCore), 0.7);
    this.flameOuter.position.y = -1.15;
    this.flameCore.position.y = -1.05;
    this.rocket.add(this.flameOuter, this.flameCore);
    this.group.add(this.rocket);
    this.smoke = this.particles({ capacity: 160, size: 0.75, texture: engine.glowTexture, blending: THREE.NormalBlending });
    this.sparks = this.particles({ capacity: 120, size: 0.2, texture: engine.glowTexture, blending: THREE.AdditiveBlending });
    this.sparkles = this.particles({ capacity: 300, size: 0.3, texture: engine.glowTexture, blending: THREE.AdditiveBlending });
    this.flash = this.glowSprite(this.color(COLORS.goldLight), 0.1, 0);
    this.group.add(this.flash);
    this.comboColors = [this.color(COLORS.lilac), this.color(COLORS.purple), this.color(COLORS.gold),
      this.color(COLORS.goldLight)];
    this.smokeColor = this.color(COLORS.smoke);
    this.sparkColors = [this.color(COLORS.flame), this.color(COLORS.flameCore)];
    this.exploded = 0;
    this.point = new THREE.Vector3();
    this.nozzle = new THREE.Vector3();
  }

  // 二次貝茲曲線：左下畫面外 → 左側 → 右上方（爆炸點）；回傳位置與切線（火箭朝向）。
  path(u) {
    const view = this.engine.view;
    const start = [-view.halfWidth - 1.5, -view.halfHeight - 1];
    const control = [-view.halfWidth * 0.25, -view.halfHeight * 0.3];
    const end = [view.halfWidth * 0.3, view.halfHeight * 0.45];
    const a = (1 - u) ** 2;
    const b = 2 * (1 - u) * u;
    const c = u ** 2;
    return [a * start[0] + b * control[0] + c * end[0], a * start[1] + b * control[1] + c * end[1],
      2 * (1 - u) * (control[0] - start[0]) + 2 * u * (end[0] - control[0]),
      2 * (1 - u) * (control[1] - start[1]) + 2 * u * (end[1] - control[1])];
  }

  focus() {
    return this.exploded ? this.point.clone() : this.rocket.position.clone();
  }

  update(t, dt) {
    this.elapsed += dt;
    if (t < 0.55) {
      // 前 55% 加速飛行，切線方向就是機頭方向。
      const progress = range(t, 0, 0.55);
      const [x, y, dx, dy] = this.path(easeInCubic(progress) * 0.35 + progress * 0.65);
      this.rocket.position.set(x, y, 0);
      this.rocket.rotation.set(0, this.elapsed * 3, Math.atan2(dy, dx) - Math.PI / 2);
      this.rocket.scale.setScalar(this.fit(1));
      const flicker = 0.85 + Math.sin(this.elapsed * 40) * 0.12 + this.random() * 0.1;
      this.flameOuter.scale.set(1.1 * flicker, 1.6 * flicker, 1);
      this.flameCore.scale.set(0.6 * flicker, 0.9 * flicker, 1);
      // 噴嘴（本地座標往下 1.2）冒煙與火花。
      this.nozzle.set(0, -1.2, 0).applyEuler(this.rocket.rotation).add(this.rocket.position);
      for (let index = 0; index < 3; index += 1) {
        this.smoke.emit(this.nozzle.x, this.nozzle.y, this.nozzle.z - 0.2, (this.random() - 0.5) * 0.6,
          (this.random() - 0.5) * 0.6, -0.2, 1.2 + this.random() * 0.5, this.smokeColor, 0.32);
      }
      this.sparks.emit(this.nozzle.x, this.nozzle.y, this.nozzle.z, (this.random() - 0.5) * 1.2,
        (this.random() - 0.5) * 1.2, 0, 0.35, this.sparkColors[Math.floor(this.random() * 2)]);
    } else if (!this.exploded) {
      // 在空中炸開：火箭消失、閃光，接著兩波紫金色煙火。
      this.exploded = 1;
      this.point.copy(this.rocket.position);
      this.rocket.visible = false;
      this.sparkles.burst(this.point, 170, { speed: 4.2, spread: 0.5, life: 1.5, colors: this.comboColors });
      this.flash.position.copy(this.point);
    }
    if (this.exploded === 1 && t >= 0.66) {
      this.exploded = 2;
      const second = this.point.clone().add(new this.THREE.Vector3(-1.2, -0.4, 0));
      this.sparkles.burst(second, 90, { speed: 3.2, spread: 0.5, life: 1.3, colors: this.comboColors });
    }
    const flash = range(t, 0.55, 0.6) * (1 - range(t, 0.6, 0.75));
    this.flash.material.opacity = flash;
    this.flash.scale.setScalar(0.1 + flash * 5);
    this.smoke.update(dt, { drag: 0.6 });
    this.sparks.update(dt, { drag: 1.5 });
    this.sparkles.update(dt, { gravity: 1.4, drag: 0.9 });
  }
}

/** 蛋糕級（約 3.5 秒）：彈跳落下、蠟燭火焰閃爍、兩側噴彩帶。 */
class CakeShow extends Show {
  constructor(engine) {
    super(engine);
    const THREE = this.THREE;
    const standard = (color, extra = {}) => new THREE.MeshStandardMaterial({ color, roughness: 0.55, metalness: 0, ...extra });
    this.cake = new THREE.Group();
    const plate = new THREE.Mesh(new THREE.CylinderGeometry(1.35, 1.3, 0.08, 48), standard(COLORS.gold, { metalness: 0.9,
      roughness: 0.25 }));
    plate.position.y = -0.32;
    const bottom = new THREE.Mesh(new THREE.CylinderGeometry(1.05, 1.05, 0.55, 48), standard(COLORS.pink));
    const bottomIcing = new THREE.Mesh(new THREE.TorusGeometry(1.05, 0.08, 10, 48), standard(COLORS.cream));
    bottomIcing.position.y = 0.27;
    bottomIcing.rotation.x = Math.PI / 2;
    const top = new THREE.Mesh(new THREE.CylinderGeometry(0.72, 0.72, 0.45, 48), standard(COLORS.lavender));
    top.position.y = 0.5;
    const topIcing = new THREE.Mesh(new THREE.TorusGeometry(0.72, 0.07, 10, 48), standard(COLORS.cream));
    topIcing.position.y = 0.72;
    topIcing.rotation.x = Math.PI / 2;
    this.cake.add(plate, bottom, bottomIcing, top, topIcing);
    const berry = standard(COLORS.rose, { roughness: 0.3 });
    for (let index = 0; index < 8; index += 1) {
      const angle = (index / 8) * Math.PI * 2;
      const dot = new THREE.Mesh(new THREE.SphereGeometry(0.09, 12, 10), berry);
      dot.position.set(Math.sin(angle) * 0.92, 0.33, Math.cos(angle) * 0.92);
      this.cake.add(dot);
    }
    // 三根蠟燭與閃爍的火焰（加法混合的光暈）。
    this.flames = [];
    [COLORS.white, COLORS.lilac, COLORS.white].forEach((color, index) => {
      const x = (index - 1) * 0.32;
      const candle = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, 0.42, 12), standard(color));
      candle.position.set(x, 0.93, 0.05 * index);
      const flame = this.glowSprite(this.color(COLORS.flame), 0.38);
      flame.position.set(x, 1.25, 0.05 * index);
      const core = this.glowSprite(this.color(COLORS.flameCore), 0.18);
      core.position.set(x, 1.22, 0.05 * index + 0.01);
      this.flames.push({ flame, core, phase: index * 1.7 });
      this.cake.add(candle, flame, core);
    });
    this.cake.rotation.x = 0.32;
    this.group.add(this.cake);
    // 兩側噴出的彩帶：細長的雙面平面，紫、金、粉、白。落地時才噴。
    this.confetti = this.instanced({
      geometry: new THREE.PlaneGeometry(0.1, 0.28), material: new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }),
      count: 90, colors: [COLORS.purple, COLORS.gold, COLORS.pink, COLORS.white, COLORS.lavender, COLORS.goldLight],
    });
    this.sparkles = this.particles({ capacity: 160, size: 0.26, texture: engine.glowTexture, blending: THREE.AdditiveBlending });
    this.comboColors = [this.color(COLORS.pink), this.color(COLORS.goldLight), this.color(COLORS.lilac)];
    this.landed = false;
  }

  focus() {
    return this.cake.position.clone().add(new this.THREE.Vector3(0, 1.1, 0.4));
  }

  land() {
    const view = this.engine.view;
    this.confetti.items.forEach((piece, index) => {
      const left = index % 2 === 0;
      piece.position.set(left ? -view.halfWidth - 0.2 : view.halfWidth + 0.2, -view.halfHeight * 0.4, (this.random() - 0.5) * 2);
      const speed = 6 + this.random() * 4;
      const angle = (left ? 1 : -1) * (0.35 + this.random() * 0.5);
      piece.velocity.set(Math.sin(angle) * speed, Math.cos(angle) * speed, 0);
      piece.spin.set(this.random() * 12, this.random() * 12, this.random() * 6);
      piece.start = this.elapsed + this.random() * 0.15;
    });
    this.sparkles.burst(this.focus(), 50, { speed: 2.6, life: 0.9, colors: this.comboColors });
  }

  update(t, dt) {
    this.elapsed += dt;
    const view = this.engine.view;
    // 前 35% 從上方彈跳落下；第一次碰到時壓扁一下；最後 12% 縮小離場。
    const top = view.halfHeight + 2.2;
    const rest = -0.6;
    this.cake.position.y = top - (top - rest) * easeOutBounce(range(t, 0, 0.35));
    const impact = t >= 0.13 && t < 0.24 ? Math.sin(range(t, 0.13, 0.24) * Math.PI) : 0;
    const exit = easeInCubic(range(t, 0.88, 1));
    const size = this.fit(1.1) * (1 - exit * 0.9);
    this.cake.scale.set(size * (1 + impact * 0.12), size * (1 - impact * 0.15), size * (1 + impact * 0.12));
    this.cake.rotation.y = Math.sin(this.elapsed * 1.3) * 0.4;
    for (const { flame, core, phase } of this.flames) {
      const flicker = 0.8 + Math.sin(this.elapsed * 18 + phase) * 0.15 + this.random() * 0.12;
      flame.scale.set(0.3 * flicker, 0.42 * flicker, 1);
      core.scale.set(0.15 * flicker, 0.22 * flicker, 1);
    }
    if (!this.landed && t >= 0.13) {
      this.landed = true;
      this.land();
    }
    this.sparkles.update(dt, { gravity: 1.2, drag: 0.8 });
    this.confetti.update(this.elapsed, dt, { gravity: 5.5, drag: 1.1, flutter: 4, scale: 1 - exit });
  }
}

/** 玫瑰級（約 2.5 秒）：旋轉飛入，花瓣炸開飄落。 */
class RoseShow extends Show {
  constructor(engine) {
    super(engine);
    const THREE = this.THREE;
    this.rose = new THREE.Group();
    const petal = (color) => new THREE.MeshStandardMaterial({ color, roughness: 0.45, metalness: 0, side: THREE.DoubleSide });
    const red = petal(COLORS.rose);
    const light = petal(COLORS.roseLight);
    this.bloom = new THREE.Group();
    // 花苞：一顆小球，外面兩圈球面片當花瓣，一層比一層大、往外翻。
    this.bloom.add(new THREE.Mesh(new THREE.SphereGeometry(0.22, 16, 12), red));
    for (let ring = 0; ring < 2; ring += 1) {
      const petals = ring === 0 ? 4 : 6;
      for (let index = 0; index < petals; index += 1) {
        const angle = (index / petals) * Math.PI * 2 + ring * 0.4;
        const mesh = new THREE.Mesh(new THREE.SphereGeometry(0.32 + ring * 0.12, 14, 10, 0, Math.PI * 0.75, 0,
          Math.PI * 0.55), ring === 0 ? red : light);
        mesh.rotation.set(-0.3 - ring * 0.35, angle, 0);
        mesh.position.set(Math.sin(angle) * (0.08 + ring * 0.1), -0.05 * ring, Math.cos(angle) * (0.08 + ring * 0.1));
        this.bloom.add(mesh);
      }
    }
    const stem = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.045, 1.5, 8),
      new THREE.MeshStandardMaterial({ color: COLORS.green, roughness: 0.6 }));
    stem.position.y = -0.85;
    const leaf = new THREE.Mesh(new THREE.SphereGeometry(0.2, 12, 8), new THREE.MeshStandardMaterial({ color: COLORS.leaf,
      roughness: 0.5 }));
    leaf.scale.set(1.4, 0.35, 0.6);
    leaf.position.set(0.18, -0.8, 0);
    leaf.rotation.z = 0.5;
    this.rose.add(this.bloom, stem, leaf);
    this.group.add(this.rose);
    // 炸開後飄落的花瓣：彎曲的小球面片。
    this.petals = this.instanced({
      geometry: new THREE.SphereGeometry(0.16, 8, 6, 0, Math.PI * 0.7, 0, Math.PI * 0.5),
      material: new THREE.MeshStandardMaterial({ roughness: 0.5, side: THREE.DoubleSide }), count: 48,
      colors: [COLORS.rose, COLORS.roseLight, COLORS.pink, COLORS.lilac],
    });
    this.sparkles = this.particles({ capacity: 140, size: 0.24, texture: engine.glowTexture, blending: THREE.AdditiveBlending });
    this.comboColors = [this.color(COLORS.roseLight), this.color(COLORS.pink), this.color(COLORS.goldLight)];
    this.angle = 0;
    this.burst = false;
  }

  focus() {
    return this.rose.position.clone().add(new this.THREE.Vector3(0, 0.1, 0.4));
  }

  explode() {
    const origin = this.focus();
    this.petals.items.forEach((piece) => {
      piece.position.copy(origin);
      const theta = this.random() * Math.PI * 2;
      const speed = 1.5 + this.random() * 2.5;
      piece.velocity.set(Math.cos(theta) * speed, Math.sin(theta) * speed + 1, (this.random() - 0.5) * 1.5);
      piece.spin.set(this.random() * 5, this.random() * 5, this.random() * 5);
      piece.start = this.elapsed;
    });
    this.sparkles.burst(origin, 60, { speed: 2.8, life: 0.8, colors: this.comboColors });
  }

  update(t, dt) {
    this.elapsed += dt;
    const view = this.engine.view;
    // 前 40% 從右上方旋轉飛到中間（越近越慢）；45% 時花瓣炸開，花朵縮小消失。
    const enter = easeOutCubic(range(t, 0, 0.4));
    this.rose.position.set((view.halfWidth + 1.5) * (1 - enter), view.halfHeight * 0.6 * (1 - enter) + 0.3, 0);
    this.angle += dt * (1.5 + 7 * (1 - enter));
    this.rose.rotation.set(0.2, this.angle, (1 - enter) * 2.5);
    const vanish = range(t, 0.45, 0.6);
    this.bloom.scale.setScalar((1 + vanish * 0.4) * (1 - vanish));
    this.rose.scale.setScalar(this.fit(1.15) * (1 - easeInCubic(range(t, 0.5, 0.75))));
    if (!this.burst && t >= 0.45) {
      this.burst = true;
      this.explode();
    }
    this.petals.update(this.elapsed, dt, { gravity: 1.6, drag: 1.6, flutter: 3, scale: 1 - range(t, 0.9, 1) });
    this.sparkles.update(dt, { gravity: 0.8, drag: 1 });
  }
}

export const SHOWS = Object.freeze({ crown: CrownShow, rocket: RocketShow, cake: CakeShow, rose: RoseShow });

// 加法混合用的圓形光暈貼圖：程式畫的放射漸層（不下載貼圖檔）。
function defaultGlowTexture(THREE, doc = globalThis.document) {
  const canvas = doc.createElement("canvas");
  canvas.width = 64;
  canvas.height = 64;
  const context = canvas.getContext("2d");
  const gradient = context.createRadialGradient(32, 32, 0, 32, 32, 32);
  gradient.addColorStop(0, "rgba(255,255,255,1)");
  gradient.addColorStop(0.25, "rgba(255,255,255,0.75)");
  gradient.addColorStop(0.6, "rgba(255,255,255,0.18)");
  gradient.addColorStop(1, "rgba(255,255,255,0)");
  context.fillStyle = gradient;
  context.fillRect(0, 0, 64, 64);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

// RoomEnvironment 產生反光用的環境圖（皇冠的金屬感）；整頁只做一次。失敗時沒有反光，其他照常。
function defaultEnvironment(THREE, RoomEnvironment, renderer) {
  if (!RoomEnvironment) return null;
  try {
    const generator = new THREE.PMREMGenerator(renderer);
    const room = new RoomEnvironment();
    const target = generator.fromScene(room, 0.04);
    room.dispose?.();
    generator.dispose();
    return target;
  } catch {
    return null;
  }
}

export class Gift3DEngine {
  constructor({
    THREE, RoomEnvironment = null, canvas, pixelRatio = 1,
    onFrame = () => {}, onContextLost = () => {}, onError = () => {},
    renderer = null, environment = null, glowTexture = null, random = Math.random,
    requestAnimationFrame = (callback) => globalThis.requestAnimationFrame(callback),
    cancelAnimationFrame = (id) => globalThis.cancelAnimationFrame(id),
  }) {
    this.THREE = THREE;
    this.canvas = canvas;
    this.onFrame = onFrame;
    this.onContextLost = onContextLost;
    this.onError = onError;
    this.random = random;
    this.requestFrame = requestAnimationFrame;
    this.cancelFrame = cancelAnimationFrame;
    this.renderer = renderer || new THREE.WebGLRenderer({
      canvas, alpha: true, antialias: true, premultipliedAlpha: true, powerPreference: "low-power",
    });
    this.renderer.setPixelRatio(pixelRatio);
    this.renderer.setClearColor(0x000000, 0);
    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(CAMERA_FOV, 16 / 9, 0.1, 100);
    this.camera.position.set(0, 0, CAMERA_Z);
    const ambient = new THREE.AmbientLight(0xffffff, 0.7);
    const key = new THREE.DirectionalLight(0xffffff, 2.2);
    key.position.set(3, 5, 6);
    const rim = new THREE.DirectionalLight(COLORS.lavender, 1.2);
    rim.position.set(-4, 2, -3);
    this.scene.add(ambient, key, rim);
    this.glowTexture = glowTexture ? glowTexture() : defaultGlowTexture(THREE);
    this.environmentTarget = environment ? environment() : defaultEnvironment(THREE, RoomEnvironment, this.renderer);
    this.scene.environment = this.environmentTarget?.texture ?? null;
    const halfHeight = CAMERA_Z * Math.tan((CAMERA_FOV * Math.PI) / 360);
    this.view = { halfWidth: (halfHeight * 16) / 9, halfHeight, width: 0, height: 0 };
    this.show = null;
    this.frameId = null;
    this.paused = false;
    this.lastTime = null;
    this.elapsed = 0;
    this.duration = 1;
    // 預熱留下的 material：只用來留住已編譯的著色器程式，dispose() 時才釋放。
    this.keepAlive = new Set();
    this.preparing = null;
    // 畫布大小改變（劇場模式、視窗縮放）時由瀏覽器通知；動畫每一幀都不讀版面，避免在 rAF 裡強迫重新排版。
    this.pendingSize = null;
    if (typeof globalThis.ResizeObserver === "function") {
      this.resizeObserver = new globalThis.ResizeObserver((entries) => {
        const box = entries.at(-1)?.contentRect;
        if (box) this.pendingSize = [box.width, box.height];
      });
      this.resizeObserver.observe(canvas);
    }
    this.contextLost = (event) => {
      event?.preventDefault?.();
      this.stop();
      this.onContextLost();
    };
    canvas.addEventListener?.("webglcontextlost", this.contextLost);
  }

  // 依畫布的實際大小調整 renderer 與鏡頭。size 來自 ResizeObserver；沒有時（每段開場）才讀一次畫布大小。
  resize(size = null) {
    const [rawWidth, rawHeight] = size ?? [this.canvas.clientWidth, this.canvas.clientHeight];
    const width = Math.max(1, Math.round(rawWidth || 0));
    const height = Math.max(1, Math.round(rawHeight || 0));
    if (width === this.view.width && height === this.view.height) return;
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    const halfHeight = CAMERA_Z * Math.tan((CAMERA_FOV * Math.PI) / 360);
    this.view = { halfWidth: halfHeight * this.camera.aspect, halfHeight, width, height };
  }

  /**
   * 預熱：第一個 3D 禮物前把四種演出用到的著色器編譯好，並留住一組 material。
   * 有 compileAsync（KHR_parallel_shader_compile）就用它，但實測 Chrome＋ANGLE（D3D11）編譯時仍會卡住
   * 主執行緒與 GPU 程序，整頁（含直播影像）停頓約 0.8 秒，所以整頁只做一次。量測見 GIFT-3D.md。
   * Three.js 在最後一個使用者釋放時會刪掉著色器程式；沒有這一步，每段演出結束釋放 material 後，
   * 下一段開場都要重新編譯（實測約 90～240 ms 的卡頓）。每段演出自己的 geometry／material 照樣在結束時釋放。
   */
  prepare() {
    if (!this.preparing) {
      let timer;
      const limit = new Promise((resolve) => { timer = globalThis.setTimeout(resolve, PREPARE_TIMEOUT_MS); });
      const warmUp = this.warmUp().catch(() => {}).finally(() => globalThis.clearTimeout(timer));
      this.preparing = Promise.race([warmUp, limit]);
    }
    return this.preparing;
  }

  async warmUp() {
    const THREE = this.THREE;
    this.resize();
    const group = new THREE.Group();
    const shows = Object.values(SHOWS).map((Show) => new Show(this));
    for (const show of shows) group.add(show.group);
    // 以實際場景（燈光、環境圖）為準編譯，程式快取的鍵才會和真正演出時相同。
    if (typeof this.renderer.compileAsync === "function") await this.renderer.compileAsync(group, this.camera, this.scene);
    else this.renderer.compile?.(group, this.camera, this.scene);
    for (const show of shows) show.dispose(this.keepAlive);
  }

  play({ tier, duration, count = 1 }) {
    this.stop();
    this.duration = Math.max(1, duration);
    this.elapsed = 0;
    this.lastTime = null;
    this.paused = false;
    try {
      this.resize();
      const Show = SHOWS[tier] || RoseShow;
      this.show = new Show(this);
      this.scene.add(this.show.group);
      // 載入或排隊期間已經連送的次數：開場就多一些亮點。
      for (let index = 1; index < count; index += 1) this.show.combo(index + 1);
    } catch (error) {
      this.fail(error);
      return;
    }
    this.startLoop();
  }

  combo(count) {
    try {
      this.show?.combo(count);
    } catch (error) {
      this.fail(error);
    }
  }

  startLoop() {
    if (this.frameId === null && this.show && !this.paused) this.frameId = this.requestFrame((time) => this.frame(time));
  }

  frame(time) {
    this.frameId = null;
    const show = this.show;
    if (!show || this.paused) return;
    const dt = this.lastTime === null ? 1 / 60 : Math.min(MAX_STEP_SECONDS, Math.max(0, (time - this.lastTime) / 1000));
    this.lastTime = time;
    this.elapsed += dt * 1000;
    const t = Math.min(1, this.elapsed / this.duration);
    try {
      // 演出中切換劇場模式或縮放視窗：用 ResizeObserver 給的大小重設，不在這裡讀版面。
      if (this.pendingSize) {
        this.resize(this.pendingSize);
        this.pendingSize = null;
      }
      show.update(t, dt);
      const shake = show.shake(t);
      const offset = () => (shake > 0 ? (this.random() - 0.5) * 2 * shake : 0);
      this.camera.position.set(offset(), offset(), CAMERA_Z);
      this.renderer.setClearColor(0x000000, show.dim(t));
      this.renderer.render(this.scene, this.camera);
    } catch (error) {
      this.fail(error);
      return;
    }
    this.onFrame(time);
    this.startLoop();
  }

  // 演出中發生錯誤：停下來並通知 gift-fx.js 改用平面特效，頁面照常運作。
  fail(error) {
    this.stop();
    globalThis.console?.error?.("3D 禮物特效發生錯誤，改用平面特效。", error);
    this.onError(error);
  }

  pause() {
    this.paused = true;
    this.lastTime = null;
    if (this.frameId !== null) this.cancelFrame(this.frameId);
    this.frameId = null;
  }

  resume() {
    this.paused = false;
    this.startLoop();
  }

  particleCount() {
    return this.show?.budget.used ?? 0;
  }

  // 結束這一段：停 requestAnimationFrame、釋放這一段的 geometry／material，畫布清成透明。
  stop() {
    if (this.frameId !== null) this.cancelFrame(this.frameId);
    this.frameId = null;
    this.lastTime = null;
    if (!this.show) return;
    this.show.dispose();
    this.show = null;
    this.camera.position.set(0, 0, CAMERA_Z);
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.clear();
  }

  // 整個 3D 元件不用了（關閉頁面、context lost 或降級）：釋放 renderer 與共用資源。
  dispose() {
    this.stop();
    this.canvas.removeEventListener?.("webglcontextlost", this.contextLost);
    this.resizeObserver?.disconnect();
    for (const material of this.keepAlive) material.dispose?.();
    this.keepAlive.clear();
    this.glowTexture?.dispose?.();
    this.environmentTarget?.dispose?.();
    this.scene.environment = null;
    this.renderer.dispose();
    this.renderer.forceContextLoss?.();
  }
}
