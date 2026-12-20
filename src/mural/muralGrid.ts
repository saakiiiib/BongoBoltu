import * as THREE from 'three';
import { MURAL, PHYSICS } from '../config';
import type { RapierPhysicsWorld } from '../physics/rapierWorld';
import type { DemolitionImpact } from '../physics/heroPhysicsController';

interface RestTransform {
  pos: THREE.Vector3;
  quat: THREE.Quaternion;
}

interface PaintDrip {
  x: number;
  y: number;
  len: number;
  maxLen: number;
  radius: number;
  speed: number;
  color: string;
}

export interface ShatterResult {
  broken: number;
  collapsed: number;
  impactPositions: THREE.Vector3[];
}

export class MuralDestructionGrid {
  public readonly cols = MURAL.cols;
  public readonly rows = MURAL.rows;
  public readonly total = MURAL.cols * MURAL.rows;
  public readonly blkW = MURAL.portraitW / MURAL.cols;
  public readonly blkH = MURAL.portraitH / MURAL.rows;
  public readonly blkD = MURAL.blockDepth;
  public readonly intact: Uint8Array;
  public intactCount: number;
  public readonly mesh: THREE.InstancedMesh;
  public readonly hitPlane: THREE.Mesh;

  private readonly physics: RapierPhysicsWorld;
  private restTransforms: RestTransform[] = [];
  private readonly dummy = new THREE.Object3D();

  // Persistent 2D spray canvas (paint stays on individual broken/thrown chunks!)
  private readonly sprayCanvas: HTMLCanvasElement;
  private readonly sprayCtx: CanvasRenderingContext2D;
  private readonly sprayTex: THREE.CanvasTexture;
  private readonly wetness: Float32Array;
  private readonly activeDrips: PaintDrip[] = [];
  private readonly wetGridW = 64;
  private readonly wetGridH = 96;
  private portraitBaseY = MURAL.stepH + MURAL.plinthH;
  private readonly scene: THREE.Scene;

  // Lightweight live cluster hit-target proxies (8x12 = 96 boxes) so swept weapon/bucket
  // raycasts and Box3 sphere tests hit ONLY intact mural regions (never empty holes or fallen rubble!)
  private readonly clusterCols = 8;
  private readonly clusterRows = 12;
  private readonly clusterProxies: THREE.Mesh[] = [];
  private readonly clusterCounts: Uint8Array;
  private activeHitTargets: THREE.Object3D[] = [];
  private hitTargetsDirty = true;
  private onImpactCallback: ((res: ShatterResult, impact: DemolitionImpact) => void) | null = null;

  constructor(scene: THREE.Scene, physicsWorld: RapierPhysicsWorld) {
    this.scene = scene;
    this.physics = physicsWorld;
    this.intact = new Uint8Array(this.total);
    this.intactCount = this.total;
    this.clusterCounts = new Uint8Array(this.clusterCols * this.clusterRows);

    this.sprayCanvas = document.createElement('canvas');
    this.sprayCanvas.width = 512;
    this.sprayCanvas.height = 768;
    this.sprayCtx = this.sprayCanvas.getContext('2d')!;
    this.sprayTex = new THREE.CanvasTexture(this.sprayCanvas);
    this.sprayTex.colorSpace = THREE.SRGBColorSpace;
    this.wetness = new Float32Array(this.wetGridW * this.wetGridH);

    const photoTex = new THREE.TextureLoader().load('assets/mural_cropped.jpg');
    photoTex.colorSpace = THREE.SRGBColorSpace;
    photoTex.anisotropy = 4;

    const geo = new THREE.BoxGeometry(this.blkW * 0.985, this.blkH * 0.985, this.blkD);
    const gridAttr = new Float32Array(this.total * 2);
    for (let r = 0; r < this.rows; r++) {
      for (let c = 0; c < this.cols; c++) {
        const idx = r * this.cols + c;
        gridAttr[idx * 2] = c;
        gridAttr[idx * 2 + 1] = r;
      }
    }
    geo.setAttribute('aGrid', new THREE.InstancedBufferAttribute(gridAttr, 2));

    // Rage-Room-inspired custom GLSL shader:
    // - Front face: real photo mosaic + ceramic grout micro-relief + persistent glossy spray paint
    // - Broken side & back faces: procedural fractured concrete (FBM + Voronoi cracks + aggregate + edge AO)
    // Outputs linear-space color ready for EffectComposer + ACESFilmic OutputPass.
    const mat = new THREE.ShaderMaterial({
      uniforms: {
        uPhoto: { value: photoTex },
        uSpray: { value: this.sprayTex },
        uCols: { value: this.cols },
        uRows: { value: this.rows },
        uSunDir: { value: new THREE.Vector3(0.72, 0.58, 0.38).normalize() },
      },
      vertexShader: /* glsl */ `
        attribute vec2 aGrid;
        varying vec2 vUv;
        varying vec3 vLocalPos;
        varying vec3 vLocalNorm;
        varying vec3 vWorldPos;
        varying vec3 vWorldNorm;
        varying vec2 vGrid;
        void main() {
          vUv = uv;
          vLocalPos = position;
          vLocalNorm = normal;
          vGrid = aGrid;
          vec4 worldPos = modelMatrix * instanceMatrix * vec4(position, 1.0);
          vWorldPos = worldPos.xyz;
          vWorldNorm = normalize(mat3(modelMatrix) * mat3(instanceMatrix) * normal);
          gl_Position = projectionMatrix * viewMatrix * worldPos;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform sampler2D uPhoto;
        uniform sampler2D uSpray;
        uniform float uCols;
        uniform float uRows;
        uniform vec3 uSunDir;

        varying vec2 vUv;
        varying vec3 vLocalPos;
        varying vec3 vLocalNorm;
        varying vec3 vWorldPos;
        varying vec3 vWorldNorm;
        varying vec2 vGrid;

        float hash21(vec2 p) {
          p = fract(p * vec2(127.1, 311.7));
          p += dot(p, p + 34.53);
          return fract(p.x * p.y);
        }

        vec2 hash22(vec2 p) {
          vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
          p3 += dot(p3, p3.yzx + 33.33);
          return fract((p3.xx + p3.yz) * p3.zy);
        }

        float valueNoise(vec2 p) {
          vec2 i = floor(p);
          vec2 f = fract(p);
          vec2 u = f * f * (3.0 - 2.0 * f);
          float a = hash21(i);
          float b = hash21(i + vec2(1.0, 0.0));
          float c = hash21(i + vec2(0.0, 1.0));
          float d = hash21(i + vec2(1.0, 1.0));
          return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
        }

        float fbm(vec2 p) {
          float v = 0.0;
          float amp = 0.5;
          mat2 rot = mat2(0.80, 0.60, -0.60, 0.80);
          for (int i = 0; i < 4; i++) {
            v += amp * valueNoise(p);
            p = rot * p * 2.06 + vec2(13.7, 7.3);
            amp *= 0.5;
          }
          return v;
        }

        // Voronoi edge distance for jagged masonry fracture cracks (x = edge dist, y = cell id)
        vec2 voronoiCrack(vec2 p) {
          vec2 n = floor(p);
          vec2 f = fract(p);
          float md1 = 8.0;
          float md2 = 8.0;
          float cellId = 0.0;
          for (int j = -1; j <= 1; j++) {
            for (int i = -1; i <= 1; i++) {
              vec2 g = vec2(float(i), float(j));
              vec2 o = hash22(n + g);
              vec2 r = g + o - f;
              float d = dot(r, r);
              if (d < md1) {
                md2 = md1;
                md1 = d;
                cellId = hash21(n + g);
              } else if (d < md2) {
                md2 = d;
              }
            }
          }
          return vec2(sqrt(md2) - sqrt(md1), cellId);
        }

        void main() {
          vec3 N = normalize(vWorldNorm);
          vec3 V = normalize(cameraPosition - vWorldPos);
          vec3 L = normalize(uSunDir);

          vec3 albedo;
          float roughness = 0.62;
          float bumpShade = 1.0;

          if (vLocalNorm.z > 0.5) {
            // Front mosaic portrait face + persistent spray paint
            vec2 suv = vec2((vGrid.x + vUv.x) / uCols, (vGrid.y + vUv.y) / uRows);
            vec3 photo = texture2D(uPhoto, suv).rgb;
            vec4 spray = texture2D(uSpray, suv);

            // Subtle ceramic mosaic tile grout micro-grid
            vec2 tile = fract(suv * vec2(128.0, 192.0));
            float grout = smoothstep(0.0, 0.09, min(tile.x, 1.0 - tile.x))
                        * smoothstep(0.0, 0.09, min(tile.y, 1.0 - tile.y));
            photo *= mix(0.84, 1.0, grout);

            // Subtle chipped mortar lip around the very perimeter of each breakable block
            float edgeDist = min(min(vUv.x, 1.0 - vUv.x), min(vUv.y, 1.0 - vUv.y));
            float bevel = smoothstep(0.0, 0.055, edgeDist);
            photo *= mix(0.88, 1.0, bevel);

            albedo = mix(photo, spray.rgb, spray.a);
            roughness = mix(0.55, 0.24, spray.a); // fresh spray paint dries slightly glossier
          } else {
            // Fractured concrete/masonry look for broken block sides & rear structural slab
            bool isBack = vLocalNorm.z < -0.5;
            vec2 seedOff = vGrid * vec2(1.73, 2.41);
            vec2 p = vUv * (isBack ? vec2(3.4, 3.4) : vec2(5.2, 3.0)) + seedOff;

            // Warped multi-octave concrete texture
            float warp = fbm(p * 1.4);
            float baseNoise = fbm(p * 2.2 + warp * 0.65);
            vec2 crack = voronoiCrack(p * 2.8 + vec2(warp * 0.55));
            float crackLine = 1.0 - smoothstep(0.015, 0.085, crack.x);

            // Mineral aggregate pebbles & fine mortar grit
            float agg = hash21(floor(p * 26.0));
            float speck = step(0.82, agg);
            float darkPit = step(agg, 0.14);

            // Linear-space concrete palette (warm grey cement + lighter limestone + faint brick mortar dust)
            vec3 cementDark = vec3(0.11, 0.10, 0.09);
            vec3 cementMid  = vec3(0.24, 0.22, 0.20);
            vec3 cementPale = vec3(0.39, 0.36, 0.32);
            vec3 brickDust  = vec3(0.28, 0.14, 0.09);

            albedo = mix(cementDark, cementMid, smoothstep(0.15, 0.72, baseNoise));
            albedo = mix(albedo, cementPale, speck * 0.65);
            albedo = mix(albedo, cementDark * 0.65, darkPit * 0.7);
            albedo = mix(albedo, brickDust, smoothstep(0.72, 0.94, crack.y) * 0.28);

            // Deep dark jagged fracture cracks
            albedo = mix(albedo, cementDark * 0.35, crackLine * 0.88);

            // Subtle procedural relief shading for fractured side facets
            float hL = fbm((p + vec2(0.06, 0.0)) * 2.2);
            float hU = fbm((p + vec2(0.0, 0.06)) * 2.2);
            vec3 fakeSlope = normalize(vec3((baseNoise - hL) * 4.5, (baseNoise - hU) * 4.5, 1.0));
            float microNdl = clamp(dot(fakeSlope, normalize(vec3(0.4, 0.5, 0.75))), 0.45, 1.25);
            bumpShade = mix(microNdl, 0.48, crackLine * 0.7);

            // Darken crevices near outer block edges for chunk depth readability
            float edgeDist = min(min(vUv.x, 1.0 - vUv.x), min(vUv.y, 1.0 - vUv.y));
            float edgeAO = mix(0.68, 1.0, smoothstep(0.0, 0.18, edgeDist));
            // Slightly brighter pale dusty rim right behind the front mosaic tile layer
            float frontSeam = (!isBack && vUv.x > 0.78) ? 1.0 : 0.0;
            albedo = mix(albedo, cementPale * 1.12, frontSeam * 0.25) * edgeAO;
            roughness = 0.92;
          }

          // Balanced outdoor daylight shading (readable shadows, vivid photo/spray, no washout)
          float ndl = max(dot(N, L), 0.0);
          float hemi = 0.5 + 0.5 * N.y;
          vec3 skyAmbient = vec3(0.32, 0.38, 0.46) * hemi;
          vec3 groundBounce = vec3(0.16, 0.14, 0.11) * (1.0 - hemi);
          vec3 sunLight = vec3(1.12, 1.04, 0.92) * ndl;

          // Subtle specular sheen for wet spray paint & ceramic mosaic glaze
          vec3 H = normalize(L + V);
          float specPow = mix(84.0, 14.0, roughness);
          float specStrength = mix(0.20, 0.02, roughness);
          float spec = pow(max(dot(N, H), 0.0), specPow) * specStrength * ndl;

          vec3 color = albedo * (skyAmbient + groundBounce + sunLight) * bumpShade + vec3(spec);
          gl_FragColor = vec4(color, 1.0);
        }
      `,
    });

    this.mesh = new THREE.InstancedMesh(geo, mat, this.total);
    this.mesh.castShadow = true;
    this.mesh.receiveShadow = true;
    this.mesh.frustumCulled = false;
    scene.add(this.mesh);

    // Invisible raycast plane aligned flush with front mosaic surface
    this.hitPlane = new THREE.Mesh(
      new THREE.PlaneGeometry(MURAL.portraitW, MURAL.portraitH),
      new THREE.MeshBasicMaterial({ visible: false })
    );
    this.hitPlane.position.set(MURAL.frontX, this.portraitBaseY + MURAL.portraitH / 2, MURAL.frontZ);
    this.hitPlane.rotation.y = MURAL.yaw;
    scene.add(this.hitPlane);

    // Build 8x12 lightweight invisible proxy boxes covering the intact portrait
    const cw = MURAL.portraitW / this.clusterCols;
    const ch = MURAL.portraitH / this.clusterRows;
    const proxyGeo = new THREE.BoxGeometry(cw, ch, this.blkD + 0.14);
    const proxyMat = new THREE.MeshBasicMaterial({ visible: false });
    for (let cr = 0; cr < this.clusterRows; cr++) {
      for (let cc = 0; cc < this.clusterCols; cc++) {
        const m = new THREE.Mesh(proxyGeo, proxyMat);
        m.rotation.y = MURAL.yaw;
        m.userData.clusterRow = cr;
        m.userData.clusterCol = cc;
        this.scene.add(m);
        this.clusterProxies.push(m);
      }
    }

    this.reset();
    // Hide instance matrices immediately if the physics engine despawns an old settled chunk
    this.physics.setChunkDespawnListener((blockIdx) => this.hideChunkInstance(blockIdx));
  }

  /** Zero-scale a despawned chunk's instance matrix so no ghost brick remains visible */
  hideChunkInstance(idx: number): void {
    this.dummy.position.set(0, -100, 0);
    this.dummy.quaternion.identity();
    this.dummy.scale.set(0, 0, 0);
    this.dummy.updateMatrix();
    this.mesh.setMatrixAt(idx, this.dummy.matrix);
    this.mesh.instanceMatrix.needsUpdate = true;
  }

  setImpactListener(cb: (res: ShatterResult, impact: DemolitionImpact) => void): void {
    this.onImpactCallback = cb;
  }

  /** Exact DemolitionSystem contract called natively by HeroPhysicsController and BecoPhysicsController */
  applyImpact(impact: DemolitionImpact): ShatterResult {
    const defaultRadius =
      impact.tool === 'excavator' ? 1.45 : impact.heavy ? 0.82 : impact.tool === 'breaker' ? 0.56 : 0.62;
    const radius = impact.radius ?? defaultRadius;
    const forceScale =
      impact.tool === 'excavator' ? 1.65 : impact.heavy ? 1.55 : Math.min(1.6, Math.max(0.85, impact.force / 95));
    const res = this.shatterAt(impact.point, radius, forceScale);
    this.onImpactCallback?.(res, impact);
    return res;
  }

  /** Returns live intact mural cluster proxy meshes for Hero & Beco swept impact checks every frame */
  getHitTargets(): THREE.Object3D[] {
    if (this.hitTargetsDirty) {
      this.activeHitTargets = [];
      for (let i = 0; i < this.clusterProxies.length; i++) {
        if (this.clusterCounts[i] > 0) this.activeHitTargets.push(this.clusterProxies[i]);
      }
      this.hitTargetsDirty = false;
    }
    return this.activeHitTargets;
  }

  private positionClusterProxies(): void {
    const baseQ = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), MURAL.yaw);
    const right = new THREE.Vector3(1, 0, 0).applyQuaternion(baseQ);
    const cw = MURAL.portraitW / this.clusterCols;
    const ch = MURAL.portraitH / this.clusterRows;
    for (let cr = 0; cr < this.clusterRows; cr++) {
      for (let cc = 0; cc < this.clusterCols; cc++) {
        const idx = cr * this.clusterCols + cc;
        const m = this.clusterProxies[idx];
        const lx = -MURAL.portraitW * 0.5 + (cc + 0.5) * cw;
        const py = this.portraitBaseY + (cr + 0.5) * ch;
        m.position.set(MURAL.frontX, py, MURAL.frontZ).addScaledVector(right, lx);
        m.rotation.y = MURAL.yaw;
        m.updateMatrixWorld(true);
      }
    }
  }

  /** Re-anchor portrait vertical base (e.g. y = 2.50 m when mural-structure.glb replaces procedural plinth) */
  setPortraitBaseY(baseY: number): void {
    if (Math.abs(this.portraitBaseY - baseY) < 1e-4) return;
    this.portraitBaseY = baseY;
    this.hitPlane.position.y = baseY + MURAL.portraitH / 2;
    this.reset();
  }

  getOutNormal(): THREE.Vector3 {
    return new THREE.Vector3(0, 0, 1).applyAxisAngle(new THREE.Vector3(0, 1, 0), MURAL.yaw);
  }

  reset(): void {
    this.physics.clearAllChunks();
    this.sprayCtx.clearRect(0, 0, this.sprayCanvas.width, this.sprayCanvas.height);
    this.sprayTex.needsUpdate = true;
    this.wetness.fill(0);
    this.activeDrips.length = 0;
    this.intact.fill(1);
    this.intactCount = this.total;
    this.restTransforms = [];

    const baseQ = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), MURAL.yaw);
    const right = new THREE.Vector3(1, 0, 0).applyQuaternion(baseQ);
    const baseY = this.portraitBaseY;

    for (let r = 0; r < this.rows; r++) {
      for (let c = 0; c < this.cols; c++) {
        const idx = r * this.cols + c;
        const localX = -MURAL.portraitW / 2 + (c + 0.5) * this.blkW;
        const pos = new THREE.Vector3(MURAL.frontX, baseY + (r + 0.5) * this.blkH, MURAL.frontZ)
          .addScaledVector(right, localX);
        this.restTransforms.push({ pos, quat: baseQ.clone() });
        this.dummy.position.copy(pos);
        this.dummy.quaternion.copy(baseQ);
        this.dummy.scale.set(1, 1, 1);
        this.dummy.updateMatrix();
        this.mesh.setMatrixAt(idx, this.dummy.matrix);
      }
    }
    this.mesh.instanceMatrix.needsUpdate = true;

    // Reset live cluster counts (4x4 = 16 blocks per cluster)
    const blkPerClusterCol = this.cols / this.clusterCols;
    const blkPerClusterRow = this.rows / this.clusterRows;
    this.clusterCounts.fill(blkPerClusterCol * blkPerClusterRow);
    this.positionClusterProxies();
    this.hitTargetsDirty = true;
  }

  shatterAt(worldPoint: THREE.Vector3, radiusM = 0.58, forceScale = 2.2): ShatterResult {
    let broken = 0;
    const impactPositions: THREE.Vector3[] = [];
    const outNormal = this.getOutNormal();

    for (let i = 0; i < this.total; i++) {
      if (!this.intact[i]) continue;
      const t = this.restTransforms[i];
      if (t.pos.distanceTo(worldPoint) <= radiusM) {
        this.detachBlock(i, outNormal, forceScale);
        impactPositions.push(t.pos.clone());
        broken++;
      }
    }

    let collapsed = 0;
    if (broken > 0) {
      collapsed = this.runStructuralCollapse(outNormal, impactPositions);
    }
    return { broken, collapsed, impactPositions };
  }

  /** Test if a fast-moving thrown rubble chunk slammed into intact mural blocks */
  shatterFromProjectile(worldPos: THREE.Vector3, speed: number): ShatterResult | null {
    if (speed < 4.0) return null;
    const hitDist = 0.92;
    let closestIdx = -1;
    let closestD = hitDist;

    for (let i = 0; i < this.total; i++) {
      if (!this.intact[i]) continue;
      const d = this.restTransforms[i].pos.distanceTo(worldPos);
      if (d < closestD) {
        closestD = d;
        closestIdx = i;
      }
    }
    if (closestIdx === -1) return null;

    const radius = Math.min(1.18, 0.60 + speed * 0.028);
    const force = Math.min(1.85, 0.95 + speed * 0.042);
    const res = this.shatterAt(this.restTransforms[closestIdx].pos, radius, force);
    if (res.broken > 0) return res;
    return null;
  }

  private detachBlock(idx: number, outNormal: THREE.Vector3, forceScale = 1.0): void {
    if (!this.intact[idx]) return;
    this.intact[idx] = 0;
    this.intactCount--;
    const r = Math.floor(idx / this.cols);
    const c = idx % this.cols;
    const cr = Math.min(this.clusterRows - 1, Math.floor((r * this.clusterRows) / this.rows));
    const cc = Math.min(this.clusterCols - 1, Math.floor((c * this.clusterCols) / this.cols));
    const ci = cr * this.clusterCols + cc;
    if (this.clusterCounts[ci] > 0) {
      this.clusterCounts[ci]--;
      if (this.clusterCounts[ci] === 0) this.hitTargetsDirty = true;
    }
    const t = this.restTransforms[idx];
    // Impulses scaled directly by real concrete chunk mass (~18 kg) for realistic heavy tumble & piling
    const m = PHYSICS.chunkMass;
    const outVel = (1.6 + Math.random() * 1.9) * Math.min(1.8, forceScale);
    const imp = {
      x: (outNormal.x * outVel + (Math.random() - 0.5) * 1.1) * m,
      y: (0.25 + Math.random() * 0.85) * Math.min(1.6, forceScale) * m,
      z: (outNormal.z * outVel + (Math.random() - 0.5) * 1.1) * m,
    };
    const ang = {
      x: (Math.random() - 0.5) * 6.5,
      y: (Math.random() - 0.5) * 6.5,
      z: (Math.random() - 0.5) * 6.5,
    };
    this.physics.spawnDynamicChunk(
      idx,
      t.pos,
      t.quat,
      { x: this.blkW * 0.49, y: this.blkH * 0.49, z: this.blkD * 0.49 },
      imp,
      ang
    );
  }

  private runStructuralCollapse(outNormal: THREE.Vector3, impactPositions: THREE.Vector3[]): number {
    const visited = new Uint8Array(this.total);
    const q = new Int32Array(this.total);
    let head = 0;
    let tail = 0;
    for (let c = 0; c < this.cols; c++) {
      if (this.intact[c]) {
        visited[c] = 1;
        q[tail++] = c;
      }
    }
    while (head < tail) {
      const cur = q[head++];
      const r = Math.floor(cur / this.cols);
      const c = cur % this.cols;
      if (r + 1 < this.rows) {
        const n = (r + 1) * this.cols + c;
        if (this.intact[n] && !visited[n]) { visited[n] = 1; q[tail++] = n; }
      }
      if (r - 1 >= 0) {
        const n = (r - 1) * this.cols + c;
        if (this.intact[n] && !visited[n]) { visited[n] = 1; q[tail++] = n; }
      }
      if (c + 1 < this.cols) {
        const n = r * this.cols + (c + 1);
        if (this.intact[n] && !visited[n]) { visited[n] = 1; q[tail++] = n; }
      }
      if (c - 1 >= 0) {
        const n = r * this.cols + (c - 1);
        if (this.intact[n] && !visited[n]) { visited[n] = 1; q[tail++] = n; }
      }
    }
    let collapsed = 0;
    for (let i = 0; i < this.total; i++) {
      if (this.intact[i] && !visited[i]) {
        this.detachBlock(i, outNormal, 0.55);
        if (collapsed < 8) impactPositions.push(this.restTransforms[i].pos.clone());
        collapsed++;
      }
    }
    return collapsed;
  }

  /** Continuous soft aerosol spray with wetness tracking & automatic gravity paint drips */
  sprayUV(uv: THREE.Vector2, color: string, radiusPx = 18): void {
    const w = this.sprayCanvas.width;
    const h = this.sprayCanvas.height;
    const px = uv.x * w;
    const py = (1 - uv.y) * h;

    // Vivid opaque aerosol spray core + feathered edge so paint reads strongly across the mosaic
    const jitterX = (Math.random() - 0.5) * radiusPx * 0.22;
    const jitterY = (Math.random() - 0.5) * radiusPx * 0.22;
    const cx = px + jitterX;
    const cy = py + jitterY;
    const drawR = radiusPx * 1.18;

    const g = this.sprayCtx.createRadialGradient(cx, cy, Math.max(2, drawR * 0.22), cx, cy, drawR);
    g.addColorStop(0.0, color);
    g.addColorStop(0.58, color + 'e8');
    g.addColorStop(0.84, color + '88');
    g.addColorStop(1.0, color + '00');
    this.sprayCtx.fillStyle = g;
    this.sprayCtx.beginPath();
    this.sprayCtx.arc(cx, cy, drawR, 0, Math.PI * 2);
    this.sprayCtx.fill();

    // Fine speckled aerosol droplets around rim
    this.sprayCtx.fillStyle = color;
    const dots = 6;
    for (let i = 0; i < dots; i++) {
      const a = Math.random() * Math.PI * 2;
      const dist = radiusPx * (0.45 + Math.random() * 0.72);
      const dr = 0.8 + Math.random() * 1.8;
      this.sprayCtx.globalAlpha = 0.35 + Math.random() * 0.45;
      this.sprayCtx.beginPath();
      this.sprayCtx.arc(cx + Math.cos(a) * dist, cy + Math.sin(a) * dist, dr, 0, Math.PI * 2);
      this.sprayCtx.fill();
    }
    this.sprayCtx.globalAlpha = 1.0;

    // Accumulate local wetness to trigger realistic gravity drips
    const gx = Math.max(0, Math.min(this.wetGridW - 1, Math.floor(uv.x * this.wetGridW)));
    const gy = Math.max(0, Math.min(this.wetGridH - 1, Math.floor((1 - uv.y) * this.wetGridH)));
    const wi = gy * this.wetGridW + gx;
    this.wetness[wi] = Math.min(3.5, this.wetness[wi] + 0.35);

    if (this.wetness[wi] > 0.85 && this.activeDrips.length < 48 && Math.random() < 0.5) {
      this.activeDrips.push({
        x: cx + (Math.random() - 0.5) * radiusPx * 0.55,
        y: cy + radiusPx * 0.15,
        len: 0,
        maxLen: 26 + Math.random() * 78 + this.wetness[wi] * 18,
        radius: 1.6 + Math.random() * 2.4,
        speed: 18 + Math.random() * 34,
        color,
      });
      this.wetness[wi] *= 0.45;
    }

    this.sprayTex.needsUpdate = true;
  }

  /** Step active paint drips downward under gravity */
  update(dt: number): void {
    if (this.activeDrips.length === 0) return;
    let dirty = false;
    const h = this.sprayCanvas.height;

    for (let i = this.activeDrips.length - 1; i >= 0; i--) {
      const d = this.activeDrips[i];
      const step = d.speed * dt;
      d.speed = Math.max(7, d.speed * Math.exp(-0.55 * dt));
      d.y += step;
      d.len += step;
      d.x += (Math.random() - 0.5) * 0.55;

      const t = d.len / d.maxLen;
      const w = Math.max(0.9, d.radius * (1 - t * 0.55));
      this.sprayCtx.fillStyle = d.color;
      this.sprayCtx.globalAlpha = Math.max(0.35, 0.92 - t * 0.45);
      this.sprayCtx.beginPath();
      this.sprayCtx.arc(d.x, d.y, w, 0, Math.PI * 2);
      this.sprayCtx.fill();

      // Tiny glossy drip bead at tip
      if (t < 0.92) {
        this.sprayCtx.beginPath();
        this.sprayCtx.arc(d.x, d.y + w * 0.45, w * 1.15, 0, Math.PI * 2);
        this.sprayCtx.fill();
      }
      this.sprayCtx.globalAlpha = 1.0;
      dirty = true;

      if (d.len >= d.maxLen || d.y >= h - 2) {
        this.activeDrips.splice(i, 1);
      }
    }

    if (dirty) this.sprayTex.needsUpdate = true;
  }

  syncFromPhysics(): void {
    let dirty = false;
    for (const [idx, { body }] of this.physics.dynamicChunks.entries()) {
      if (body.isSleeping()) continue;
      const t = body.translation();
      const r = body.rotation();
      this.dummy.position.set(t.x, t.y, t.z);
      this.dummy.quaternion.set(r.x, r.y, r.z, r.w);
      this.dummy.scale.set(1, 1, 1);
      this.dummy.updateMatrix();
      this.mesh.setMatrixAt(idx, this.dummy.matrix);
      dirty = true;
    }
    if (dirty) this.mesh.instanceMatrix.needsUpdate = true;
  }
}
