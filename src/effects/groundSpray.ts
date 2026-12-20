import * as THREE from 'three';

function createSpraySplatTexture(): THREE.CanvasTexture {
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const half = size * 0.5;

  ctx.clearRect(0, 0, size, size);

  // Rich solid aerosol center fading softly into a speckled overspray ring
  const g = ctx.createRadialGradient(half, half, 4, half, half, half * 0.86);
  g.addColorStop(0.0, 'rgba(255,255,255,0.98)');
  g.addColorStop(0.42, 'rgba(255,255,255,0.88)');
  g.addColorStop(0.75, 'rgba(255,255,255,0.32)');
  g.addColorStop(1.0, 'rgba(255,255,255,0.0)');
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.arc(half, half, half * 0.86, 0, Math.PI * 2);
  ctx.fill();

  // Crisp edge overspray droplets (deterministic pattern)
  let seed = 4219;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  ctx.fillStyle = 'rgba(255,255,255,0.85)';
  for (let i = 0; i < 28; i++) {
    const a = rand() * Math.PI * 2;
    const dist = half * (0.45 + rand() * 0.48);
    const r = 1.4 + rand() * 3.0;
    ctx.beginPath();
    ctx.arc(half + Math.cos(a) * dist, half + Math.sin(a) * dist, r, 0, Math.PI * 2);
    ctx.fill();
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/**
 * Pooled single-draw-call spray paint decal system for ground, asphalt, steps, and plinth surfaces.
 * Uses polygonOffset + depthWrite:false so paint stays crisp with zero Z-fighting.
 */
export class GroundSprayLayer {
  public readonly mesh: THREE.InstancedMesh;
  private readonly maxSplats: number;
  private cursor = 0;
  private readonly dummy = new THREE.Object3D();
  private readonly up = new THREE.Vector3(0, 0, 1);
  private readonly tmpColor = new THREE.Color();
  private readonly tmpPos = new THREE.Vector3();
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly spinQuat = new THREE.Quaternion();

  constructor(scene: THREE.Scene, maxSplats = 480) {
    this.maxSplats = maxSplats;
    const geo = new THREE.PlaneGeometry(1, 1);
    const mat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      map: createSpraySplatTexture(),
      transparent: true,
      depthWrite: false,
      roughness: 0.35,
      metalness: 0.05,
      envMapIntensity: 0.25,
      polygonOffset: true,
      polygonOffsetFactor: -4,
      polygonOffsetUnits: -4,
    });
    this.mesh = new THREE.InstancedMesh(geo, mat, maxSplats);
    this.mesh.receiveShadow = true;
    this.mesh.castShadow = false;
    this.mesh.frustumCulled = false;

    this.clear();
    scene.add(this.mesh);
  }

  /** Stamp an aerosol paint splat flush onto any world surface point + normal */
  stamp(point: THREE.Vector3, normal: THREE.Vector3, colorHex: string, diameterM = 0.42): void {
    const idx = this.cursor;
    this.cursor = (this.cursor + 1) % this.maxSplats;

    // Tiny offset along normal avoids depth fighting while remaining flush visually
    this.tmpPos.copy(point).addScaledVector(normal, 0.012 + (idx % 5) * 0.0008);
    this.tmpQuat.setFromUnitVectors(this.up, normal);
    this.spinQuat.setFromAxisAngle(this.up, Math.random() * Math.PI * 2);
    this.tmpQuat.multiply(this.spinQuat);

    this.dummy.position.copy(this.tmpPos);
    this.dummy.quaternion.copy(this.tmpQuat);
    const jitter = 0.85 + Math.random() * 0.32;
    this.dummy.scale.set(diameterM * jitter, diameterM * jitter, 1);
    this.dummy.updateMatrix();
    this.mesh.setMatrixAt(idx, this.dummy.matrix);

    this.tmpColor.set(colorHex);
    this.mesh.setColorAt(idx, this.tmpColor);

    this.mesh.instanceMatrix.needsUpdate = true;
    if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
  }

  clear(): void {
    this.cursor = 0;
    const zero = new THREE.Matrix4().makeScale(0, 0, 0);
    const white = new THREE.Color(0xffffff);
    for (let i = 0; i < this.maxSplats; i++) {
      this.mesh.setMatrixAt(i, zero);
      this.mesh.setColorAt(i, white);
    }
    this.mesh.instanceMatrix.needsUpdate = true;
    if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
  }
}
