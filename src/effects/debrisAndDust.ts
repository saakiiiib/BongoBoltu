import * as THREE from 'three';

interface DustParticle {
  active: boolean;
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  age: number;
  life: number;
  startSize: number;
  endSize: number;
  rot: number;
  rotSpeed: number;
  baseOpacity: number;
  tint: THREE.Color;
}

interface ChipParticle {
  active: boolean;
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  rot: THREE.Euler;
  angVel: THREE.Vector3;
  age: number;
  life: number;
  scale: number;
  resting: boolean;
}

/** Soft layered radial puff CanvasTexture for dust billboards */
function createDustPuffTexture(): THREE.CanvasTexture {
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const half = size * 0.5;

  ctx.clearRect(0, 0, size, size);

  // Soft overlapping cloudy puffs for organic concrete dust
  const lobes: [number, number, number, number][] = [
    [half, half, half * 0.88, 0.55],
    [half - 18, half + 8, half * 0.52, 0.35],
    [half + 16, half - 10, half * 0.54, 0.34],
    [half + 10, half + 16, half * 0.45, 0.28],
    [half - 12, half - 16, half * 0.46, 0.26],
  ];
  for (const [cx, cy, r, a] of lobes) {
    const g = ctx.createRadialGradient(cx, cy, 2, cx, cy, r);
    g.addColorStop(0.0, `rgba(232, 224, 212, ${a})`);
    g.addColorStop(0.55, `rgba(196, 188, 176, ${a * 0.45})`);
    g.addColorStop(1.0, 'rgba(180, 172, 160, 0.0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fill();
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

const CHIP_PALETTE = [
  new THREE.Color(0x9b9286),
  new THREE.Color(0x7d756b),
  new THREE.Color(0xb8aea0),
  new THREE.Color(0x6b635a),
  new THREE.Color(0x9f6c4a), // subtle terracotta mortar chip
  new THREE.Color(0x9ec4cf), // subtle mosaic ceramic shard
];

/** Pooled dust billboard particles + micro-debris chip physics (zero per-frame GC allocations) */
export class DebrisAndDustPool {
  private readonly dustSprites: THREE.Sprite[] = [];
  private readonly dustState: DustParticle[] = [];
  private dustCursor = 0;

  private readonly chipMesh: THREE.InstancedMesh;
  private readonly chipState: ChipParticle[] = [];
  private chipCursor = 0;

  private readonly dummy = new THREE.Object3D();
  private readonly dustTex: THREE.CanvasTexture;
  private readonly getGroundHeight?: (x: number, z: number) => number;

  constructor(
    scene: THREE.Scene,
    maxDust = 110,
    maxChips = 180,
    getGroundHeight?: (x: number, z: number) => number
  ) {
    this.getGroundHeight = getGroundHeight;
    this.dustTex = createDustPuffTexture();

    // Dust sprite pool (uses Three.js native camera-facing billboarding cleanly)
    for (let i = 0; i < maxDust; i++) {
      const mat = new THREE.SpriteMaterial({
        map: this.dustTex,
        transparent: true,
        opacity: 0,
        depthWrite: false,
        color: 0xd8cfc2,
      });
      const sprite = new THREE.Sprite(mat);
      sprite.visible = false;
      sprite.frustumCulled = false;
      scene.add(sprite);
      this.dustSprites.push(sprite);
      this.dustState.push({
        active: false,
        pos: new THREE.Vector3(),
        vel: new THREE.Vector3(),
        age: 0,
        life: 1,
        startSize: 0.3,
        endSize: 1.8,
        rot: 0,
        rotSpeed: 0,
        baseOpacity: 0.55,
        tint: new THREE.Color(0xd8cfc2),
      });
    }

    // Micro-debris angular chip pool
    const chipGeo = new THREE.DodecahedronGeometry(0.048, 0);
    // Slightly flatten chips so they tumble like fractured plaster/ceramic shards
    chipGeo.scale(1.25, 0.58, 0.92);
    const chipMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.88,
      metalness: 0.04,
      envMapIntensity: 0.35,
    });
    this.chipMesh = new THREE.InstancedMesh(chipGeo, chipMat, maxChips);
    this.chipMesh.castShadow = false;
    this.chipMesh.receiveShadow = true;
    this.chipMesh.frustumCulled = false;

    const zeroMat = new THREE.Matrix4().makeScale(0, 0, 0);
    for (let i = 0; i < maxChips; i++) {
      this.chipMesh.setMatrixAt(i, zeroMat);
      this.chipMesh.setColorAt(i, CHIP_PALETTE[i % CHIP_PALETTE.length]);
      this.chipState.push({
        active: false,
        pos: new THREE.Vector3(),
        vel: new THREE.Vector3(),
        rot: new THREE.Euler(),
        angVel: new THREE.Vector3(),
        age: 0,
        life: 4,
        scale: 1,
        resting: false,
      });
    }
    this.chipMesh.instanceMatrix.needsUpdate = true;
    if (this.chipMesh.instanceColor) this.chipMesh.instanceColor.needsUpdate = true;
    scene.add(this.chipMesh);
  }

  /** Burst concrete dust clouds + angular micro-debris shards at an impact point */
  spawnShatterBurst(
    worldPoint: THREE.Vector3,
    normal: THREE.Vector3,
    intensity = 1.0
  ): void {
    const dustCount = Math.min(18, Math.max(4, Math.round(7 * intensity)));
    for (let i = 0; i < dustCount; i++) {
      const idx = this.dustCursor;
      this.dustCursor = (this.dustCursor + 1) % this.dustState.length;
      const p = this.dustState[idx];
      const sprite = this.dustSprites[idx];

      p.active = true;
      p.age = 0;
      p.life = 0.85 + Math.random() * 1.15;
      p.startSize = (0.28 + Math.random() * 0.25) * Math.min(1.6, 0.75 + intensity * 0.35);
      p.endSize = p.startSize * (3.2 + Math.random() * 1.9);
      p.rot = Math.random() * Math.PI * 2;
      p.rotSpeed = (Math.random() - 0.5) * 1.4;
      p.baseOpacity = 0.34 + Math.random() * 0.24;

      p.pos.copy(worldPoint);
      p.pos.x += (Math.random() - 0.5) * 0.45;
      p.pos.y += (Math.random() - 0.5) * 0.45;
      p.pos.z += (Math.random() - 0.5) * 0.45;

      const outSpd = (1.1 + Math.random() * 2.2) * Math.min(1.8, 0.7 + intensity * 0.4);
      p.vel.copy(normal).multiplyScalar(outSpd);
      p.vel.x += (Math.random() - 0.5) * 2.2;
      p.vel.y += 0.35 + Math.random() * 1.6;
      p.vel.z += (Math.random() - 0.5) * 2.2;

      const shade = 0.78 + Math.random() * 0.2;
      p.tint.setRGB(shade, shade * 0.96, shade * 0.9);
      const mat = sprite.material;
      mat.color.copy(p.tint);
      mat.rotation = p.rot;
      mat.opacity = p.baseOpacity;
      sprite.position.copy(p.pos);
      sprite.scale.set(p.startSize, p.startSize, 1);
      sprite.visible = true;
    }

    const chipCount = Math.min(28, Math.max(6, Math.round(11 * intensity)));
    for (let i = 0; i < chipCount; i++) {
      const idx = this.chipCursor;
      this.chipCursor = (this.chipCursor + 1) % this.chipState.length;
      const c = this.chipState[idx];

      c.active = true;
      c.resting = false;
      c.age = 0;
      c.life = 3.8 + Math.random() * 3.0;
      c.scale = 0.55 + Math.random() * 1.25;
      c.pos.copy(worldPoint);
      c.pos.x += (Math.random() - 0.5) * 0.36;
      c.pos.y += (Math.random() - 0.5) * 0.36;
      c.pos.z += (Math.random() - 0.5) * 0.36;

      const spd = (2.8 + Math.random() * 4.8) * Math.min(1.6, 0.75 + intensity * 0.3);
      c.vel.copy(normal).multiplyScalar(spd);
      c.vel.x += (Math.random() - 0.5) * 4.2;
      c.vel.y += 1.0 + Math.random() * 3.8;
      c.vel.z += (Math.random() - 0.5) * 4.2;

      c.rot.set(Math.random() * 6, Math.random() * 6, Math.random() * 6);
      c.angVel.set(
        (Math.random() - 0.5) * 18,
        (Math.random() - 0.5) * 18,
        (Math.random() - 0.5) * 18
      );
    }
  }

  /** Subtle light dust puff when a falling chunk bounces hard on stone/ground */
  spawnGroundPuff(worldPoint: THREE.Vector3, strength = 0.5): void {
    const idx = this.dustCursor;
    this.dustCursor = (this.dustCursor + 1) % this.dustState.length;
    const p = this.dustState[idx];
    const sprite = this.dustSprites[idx];

    p.active = true;
    p.age = 0;
    p.life = 0.65 + Math.random() * 0.45;
    p.startSize = 0.16 + strength * 0.18;
    p.endSize = p.startSize * 3.0;
    p.rot = Math.random() * Math.PI * 2;
    p.rotSpeed = (Math.random() - 0.5) * 1.1;
    p.baseOpacity = Math.min(0.42, 0.16 + strength * 0.24);
    p.pos.copy(worldPoint);
    p.pos.y += 0.08;
    p.vel.set((Math.random() - 0.5) * 0.9, 0.4 + Math.random() * 0.6, (Math.random() - 0.5) * 0.9);
    p.tint.setRGB(0.84, 0.80, 0.74);

    const mat = sprite.material;
    mat.color.copy(p.tint);
    mat.rotation = p.rot;
    mat.opacity = p.baseOpacity;
    sprite.position.copy(p.pos);
    sprite.scale.set(p.startSize, p.startSize, 1);
    sprite.visible = true;
  }

  /** Fine colored aerosol mist puff while actively holding spray paint */
  spawnSprayMist(worldPoint: THREE.Vector3, normal: THREE.Vector3, hexColor: string): void {
    const idx = this.dustCursor;
    this.dustCursor = (this.dustCursor + 1) % this.dustState.length;
    const p = this.dustState[idx];
    const sprite = this.dustSprites[idx];

    p.active = true;
    p.age = 0;
    p.life = 0.26 + Math.random() * 0.16;
    p.startSize = 0.14;
    p.endSize = 0.42;
    p.rot = Math.random() * Math.PI * 2;
    p.rotSpeed = (Math.random() - 0.5) * 2.0;
    p.baseOpacity = 0.24;
    p.pos.copy(worldPoint).addScaledVector(normal, 0.08);
    p.vel.copy(normal).multiplyScalar(0.55);
    p.vel.x += (Math.random() - 0.5) * 0.45;
    p.vel.y += 0.1 + Math.random() * 0.25;
    p.vel.z += (Math.random() - 0.5) * 0.45;
    p.tint.set(hexColor);

    const mat = sprite.material;
    mat.color.copy(p.tint);
    mat.rotation = p.rot;
    mat.opacity = p.baseOpacity;
    sprite.position.copy(p.pos);
    sprite.scale.set(p.startSize, p.startSize, 1);
    sprite.visible = true;
  }

  update(dt: number): void {
    // Update dust sprites
    for (let i = 0; i < this.dustState.length; i++) {
      const p = this.dustState[i];
      if (!p.active) continue;
      p.age += dt;
      if (p.age >= p.life) {
        p.active = false;
        this.dustSprites[i].visible = false;
        continue;
      }
      const t = p.age / p.life;
      const damp = Math.exp(-2.8 * dt);
      p.vel.multiplyScalar(damp);
      p.vel.y += 0.35 * dt; // warm concrete dust gently rises
      p.pos.addScaledVector(p.vel, dt);
      p.rot += p.rotSpeed * dt;

      const size = p.startSize + (p.endSize - p.startSize) * (1 - Math.pow(1 - t, 2));
      const fade = Math.pow(1 - t, 1.5);
      const sprite = this.dustSprites[i];
      sprite.position.copy(p.pos);
      sprite.scale.set(size, size, 1);
      sprite.material.rotation = p.rot;
      sprite.material.opacity = p.baseOpacity * fade;
    }

    // Update ballistic micro-debris chips
    let chipsDirty = false;
    for (let i = 0; i < this.chipState.length; i++) {
      const c = this.chipState[i];
      if (!c.active) continue;
      chipsDirty = true;
      c.age += dt;
      if (c.age >= c.life) {
        c.active = false;
        this.dummy.scale.set(0, 0, 0);
        this.dummy.updateMatrix();
        this.chipMesh.setMatrixAt(i, this.dummy.matrix);
        continue;
      }

      if (!c.resting) {
        c.vel.y -= 16.5 * dt;
        c.pos.addScaledVector(c.vel, dt);
        c.rot.x += c.angVel.x * dt;
        c.rot.y += c.angVel.y * dt;
        c.rot.z += c.angVel.z * dt;

        // Bounce off steps/plinth/ground at local surface height + 0.03 m
        const floorY = (this.getGroundHeight ? this.getGroundHeight(c.pos.x, c.pos.z) : 0) + 0.03;
        if (c.pos.y < floorY) {
          c.pos.y = floorY;
          c.vel.y = -c.vel.y * 0.32;
          c.vel.x *= 0.65;
          c.vel.z *= 0.65;
          c.angVel.multiplyScalar(0.55);
          if (Math.abs(c.vel.y) < 0.35 && c.vel.lengthSq() < 0.25) {
            c.resting = true;
          }
        }
      }

      // Smooth fade-out shrink in the final 25% of lifetime
      const t = c.age / c.life;
      const shrink = t > 0.75 ? Math.max(0.01, (1 - t) / 0.25) : 1;
      const s = c.scale * shrink;
      this.dummy.position.copy(c.pos);
      this.dummy.rotation.copy(c.rot);
      this.dummy.scale.set(s, s, s);
      this.dummy.updateMatrix();
      this.chipMesh.setMatrixAt(i, this.dummy.matrix);
    }
    if (chipsDirty) {
      this.chipMesh.instanceMatrix.needsUpdate = true;
    }
  }

  clear(): void {
    for (let i = 0; i < this.dustState.length; i++) {
      this.dustState[i].active = false;
      this.dustSprites[i].visible = false;
    }
    const zeroMat = new THREE.Matrix4().makeScale(0, 0, 0);
    for (let i = 0; i < this.chipState.length; i++) {
      this.chipState[i].active = false;
      this.chipMesh.setMatrixAt(i, zeroMat);
    }
    this.chipMesh.instanceMatrix.needsUpdate = true;
  }
}
