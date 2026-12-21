import * as THREE from 'three';
import type { GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MURAL } from '../config';
import type {
  CompoundShardPart,
  PhysicsImpactEvent,
  RapierPhysicsWorld,
} from '../physics/rapierWorld';
import type { DemolitionImpact } from '../physics/heroPhysicsController';
import type { ShatterResult } from './muralGrid';

export interface MuralShardAnchors {
  bottom: boolean;
  top: boolean;
  left: boolean;
  right: boolean;
}

export interface MuralShardMeta {
  id: number;
  name: string;
  layer: 'front' | 'deep';
  center: [number, number, number];
  halfExtents: [number, number, number];
  uvCenter: [number, number];
  volume: number;
  massKg: number;
  inertia: [number, number, number];
  hasRebar: boolean;
  anchors: MuralShardAnchors;
  bonds: [number, number][];
  maxHp: number;
}

export interface MuralShardsManifest {
  version: number;
  width: number;
  height: number;
  depth: number;
  count: number;
  layers?: { front: number; deep: number };
  shards: MuralShardMeta[];
}

export interface VoronoiPhysicsReaction {
  action: 'split' | 'fracture';
  pos: THREE.Vector3;
  count: number;
  massKg: number;
}

export interface MuralSystem {
  readonly mode: 'voronoi' | 'grid';
  readonly total: number;
  intactCount: number;
  readonly intact: Uint8Array;
  readonly hitPlane: THREE.Mesh;
  applyImpact(impact: DemolitionImpact): ShatterResult;
  getHitTargets(): THREE.Object3D[];
  raycastIntactBlock(raycaster: THREE.Raycaster, maxDist: number): THREE.Intersection | null;
  isIntactAtUV(uv: THREE.Vector2): boolean;
  getOutNormal(): THREE.Vector3;
  sprayUV(uv: THREE.Vector2, color: string, radiusPx?: number): void;
  update(dt: number): void;
  syncFromPhysics(): void;
  setPortraitBaseY(baseY: number): void;
  setImpactListener(cb: (res: ShatterResult, impact: DemolitionImpact) => void): void;
  shatterAt(
    worldPoint: THREE.Vector3,
    radiusM?: number,
    forceScale?: number,
    baseDamage?: number
  ): ShatterResult;
  shatterFromProjectile(worldPos: THREE.Vector3, speed: number): ShatterResult | null;
  reset(): void;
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

interface SlotBucket {
  pos: number[];
  norm: number[];
  uv: number[];
  shardId: number[];
  idx: number[];
  vCount: number;
}

interface SubChunkProto {
  geometry: THREE.BufferGeometry;
  hullVertices: Float32Array;
  halfExtents: THREE.Vector3;
  volume: number;
}

interface ShardAsset {
  meta: MuralShardMeta;
  localCenter: THREE.Vector3;
  localBox: THREE.Box3;
  hullVertices: Float32Array; // concrete + front vertices only (NO Slot 2 Rebar_Steel)
  rayTris: Float32Array; // front tris (or concrete tris if no Mural_Front) in mural-local space
  sourceParts: Array<{ slot: 0 | 1 | 2; geometry: THREE.BufferGeometry }>;
}

const COMPOUND_ID_BASE = 100_000;
const SUBCHUNK_ID_BASE = 200_000;
const MAX_SUBCHUNKS = 180;
const BOND_SHEAR_FACTOR = 0.00045; // overhangs / unsupported islands shear below islandMassKg * 0.00045
const WHOLE_WALL_FRAME_SHEAR = 0.00018; // intact multi-anchor main wall (~0.000393 at 100% intact)
const COMPOUND_SPLIT_FORCE = 280;
const SECONDARY_FRACTURE_MASS = 28;
const SECONDARY_FRACTURE_SPEED = 5.0;
const SECONDARY_FRACTURE_FORCE = 320;
const VORONOI_MAX_DYNAMIC_BODIES = 120;

const _tmpVec = new THREE.Vector3();
const _tmpVec2 = new THREE.Vector3();
const _tmpQuat = new THREE.Quaternion();
const _triA = new THREE.Vector3();
const _triB = new THREE.Vector3();
const _triC = new THREE.Vector3();
const _triHit = new THREE.Vector3();

function slotForMaterialName(name: string): 0 | 1 | 2 {
  if (/Mural_Front/i.test(name)) return 0;
  if (/Rebar_Steel/i.test(name)) return 2;
  return 1;
}

function createEmptyBucket(): SlotBucket {
  return { pos: [], norm: [], uv: [], shardId: [], idx: [], vCount: 0 };
}

function pushGeometryIntoBucket(
  bucket: SlotBucket,
  geo: THREE.BufferGeometry,
  offset: THREE.Vector3,
  shardId: number
): void {
  const posAttr = geo.getAttribute('position');
  if (!posAttr) return;
  const normAttr = geo.getAttribute('normal');
  const uvAttr = geo.getAttribute('uv');
  const baseV = bucket.vCount;

  for (let i = 0; i < posAttr.count; i++) {
    bucket.pos.push(
      posAttr.getX(i) + offset.x,
      posAttr.getY(i) + offset.y,
      posAttr.getZ(i) + offset.z
    );
    if (normAttr) {
      bucket.norm.push(normAttr.getX(i), normAttr.getY(i), normAttr.getZ(i));
    } else {
      bucket.norm.push(0, 0, 1);
    }
    if (uvAttr) {
      bucket.uv.push(uvAttr.getX(i), uvAttr.getY(i));
    } else {
      bucket.uv.push(0, 0);
    }
    bucket.shardId.push(shardId);
  }

  const index = geo.getIndex();
  if (index) {
    for (let i = 0; i < index.count; i++) {
      bucket.idx.push(baseV + index.getX(i));
    }
  } else {
    for (let i = 0; i < posAttr.count; i++) {
      bucket.idx.push(baseV + i);
    }
  }
  bucket.vCount += posAttr.count;
}

/** Deduplicate slightly-quantized vertices so Rapier convexHull stays compact and stable */
function compactHullVertices(raw: number[], maxVerts = 64): Float32Array {
  const seen = new Set<string>();
  const pts: number[] = [];
  for (let i = 0; i < raw.length; i += 3) {
    const x = raw[i];
    const y = raw[i + 1];
    const z = raw[i + 2];
    const key = `${Math.round(x * 500)},${Math.round(y * 500)},${Math.round(z * 500)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    pts.push(x, y, z);
  }
  const n = pts.length / 3;
  if (n <= maxVerts) return new Float32Array(pts);
  const step = Math.ceil(n / maxVerts);
  const out: number[] = [];
  for (let i = 0; i < n; i += step) {
    out.push(pts[i * 3], pts[i * 3 + 1], pts[i * 3 + 2]);
  }
  return new Float32Array(out);
}

function extractTriangles(
  geo: THREE.BufferGeometry,
  offset: THREE.Vector3,
  target: number[]
): void {
  const posAttr = geo.getAttribute('position');
  if (!posAttr) return;
  const index = geo.getIndex();
  const count = index ? index.count : posAttr.count;
  for (let i = 0; i + 2 < count; i += 3) {
    const a = index ? index.getX(i) : i;
    const b = index ? index.getX(i + 1) : i + 1;
    const c = index ? index.getX(i + 2) : i + 2;
    target.push(
      posAttr.getX(a) + offset.x, posAttr.getY(a) + offset.y, posAttr.getZ(a) + offset.z,
      posAttr.getX(b) + offset.x, posAttr.getY(b) + offset.y, posAttr.getZ(b) + offset.z,
      posAttr.getX(c) + offset.x, posAttr.getY(c) + offset.y, posAttr.getZ(c) + offset.z
    );
  }
}

export class VoronoiMuralSystem implements MuralSystem {
  public readonly mode = 'voronoi' as const;
  public readonly total: number;
  public readonly intact: Uint8Array;
  public intactCount: number;
  public readonly hitPlane: THREE.Mesh;
  public readonly wallMesh: THREE.Mesh;

  private readonly scene: THREE.Scene;
  private readonly physics: RapierPhysicsWorld;
  private readonly manifest: MuralShardsManifest;
  private readonly shards: ShardAsset[] = [];
  private readonly shardHp: Float32Array;
  private readonly shardMaxHp: Float32Array;
  private readonly worldCenters: THREE.Vector3[];
  private readonly rootQuat: THREE.Quaternion;
  private readonly rootPos: THREE.Vector3;
  private readonly invRootMatrix = new THREE.Matrix4();
  private readonly rootMatrix = new THREE.Matrix4();

  private readonly stateData: Uint8Array;
  private readonly stateTex: THREE.DataTexture;

  private readonly sprayCanvas: HTMLCanvasElement;
  private readonly sprayCtx: CanvasRenderingContext2D;
  private readonly sprayTex: THREE.CanvasTexture;
  private readonly wetness: Float32Array;
  private readonly activeDrips: PaintDrip[] = [];
  private readonly wetGridW = 64;
  private readonly wetGridH = 96;

  private readonly detachedFrontMat: THREE.ShaderMaterial;
  private readonly detachedConcreteMat: THREE.MeshStandardMaterial;
  private readonly detachedRebarMat: THREE.MeshStandardMaterial;

  private readonly detachedShardMeshes = new Map<number, THREE.Group>();
  private readonly compoundGroups = new Map<number, THREE.Group>();
  private readonly subChunkMeshes = new Map<number, THREE.Mesh>();
  private readonly subChunkProtos: SubChunkProto[] = [];
  private nextCompoundId = COMPOUND_ID_BASE;
  private nextSubChunkId = SUBCHUNK_ID_BASE;

  private readonly clusterCols = 8;
  private readonly clusterRows = 12;
  private readonly clusterProxies: THREE.Mesh[] = [];
  private readonly clusterShardIds: number[][];
  private readonly clusterCounts: Uint16Array;
  private activeHitTargets: THREE.Object3D[] = [];
  private hitTargetsDirty = true;

  private portraitBaseY = 2.50;
  private onImpactCallback: ((res: ShatterResult, impact: DemolitionImpact) => void) | null = null;
  private activeWallWidth: number;
  private activeWallHeight: number;
  private wallLocalBox: THREE.Box3;

  constructor(
    scene: THREE.Scene,
    physics: RapierPhysicsWorld,
    muralGltf: GLTF,
    manifest: MuralShardsManifest,
    seamCracksTex: THREE.Texture,
    subChunksGltf: GLTF | null,
    initialBaseY = 2.50
  ) {
    this.scene = scene;
    this.physics = physics;
    this.manifest = manifest;
    this.total = manifest.shards.length;
    this.activeWallWidth = manifest.width || MURAL.portraitW;
    this.activeWallHeight = manifest.height || MURAL.portraitH;
    this.portraitBaseY = initialBaseY;

    this.physics.setPersistentFrozenRubble(true);
    this.physics.setMaxActiveDynamicChunks(VORONOI_MAX_DYNAMIC_BODIES);

    this.intact = new Uint8Array(this.total);
    this.shardHp = new Float32Array(this.total);
    this.shardMaxHp = new Float32Array(this.total);
    this.intactCount = this.total;

    this.rootQuat = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), MURAL.yaw);
    this.rootPos = new THREE.Vector3(MURAL.frontX, this.portraitBaseY, MURAL.frontZ);
    this.worldCenters = Array.from({ length: this.total }, () => new THREE.Vector3());

    // Persistent spray canvas shared between intact merged wall AND detached Voronoi shards
    this.sprayCanvas = document.createElement('canvas');
    this.sprayCanvas.width = 512;
    this.sprayCanvas.height = 768;
    this.sprayCtx = this.sprayCanvas.getContext('2d')!;
    this.sprayTex = new THREE.CanvasTexture(this.sprayCanvas);
    this.sprayTex.colorSpace = THREE.SRGBColorSpace;
    this.wetness = new Float32Array(this.wetGridW * this.wetGridH);

    // 936 x 1 RGBA UnsignedByte DataTexture: (visible, damage01, 0, 255)
    this.stateData = new Uint8Array(this.total * 4);
    this.stateTex = new THREE.DataTexture(
      this.stateData,
      this.total,
      1,
      THREE.RGBAFormat,
      THREE.UnsignedByteType
    );
    this.stateTex.minFilter = THREE.NearestFilter;
    this.stateTex.magFilter = THREE.NearestFilter;
    this.stateTex.generateMipmaps = false;
    this.stateTex.flipY = false;

    // Verified directly against Shard_000 UV data: mural-seam-cracks.png matches glTF TEXCOORD_0 (flipY=false)
    seamCracksTex.flipY = false;
    seamCracksTex.colorSpace = THREE.SRGBColorSpace;
    seamCracksTex.needsUpdate = true;

    // Extract source GLB textures from embedded materials
    let photoTex: THREE.Texture | null = null;
    let concreteAlbedo: THREE.Texture | null = null;
    let concreteNormal: THREE.Texture | null = null;
    let concreteRough: THREE.Texture | null = null;
    let rebarColor = new THREE.Color(0x3d1f14);

    muralGltf.scene.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      const mat = obj.material;
      if (!(mat instanceof THREE.MeshStandardMaterial)) return;
      if (/Mural_Front/i.test(mat.name) && mat.map && !photoTex) {
        photoTex = mat.map;
        photoTex.colorSpace = THREE.SRGBColorSpace;
        photoTex.anisotropy = 4;
      } else if (/Concrete_Interior/i.test(mat.name) && !concreteAlbedo) {
        if (mat.map) {
          concreteAlbedo = mat.map;
          concreteAlbedo.colorSpace = THREE.SRGBColorSpace;
        }
        if (mat.normalMap) concreteNormal = mat.normalMap;
        if (mat.roughnessMap) concreteRough = mat.roughnessMap;
      } else if (/Rebar_Steel/i.test(mat.name)) {
        rebarColor.copy(mat.color);
      }
    });

    if (!photoTex) {
      photoTex = new THREE.TextureLoader().load('assets/mural_cropped.jpg');
      photoTex.colorSpace = THREE.SRGBColorSpace;
      photoTex.flipY = false;
    }

    // Group shard meshes from GLB by Shard_NNN name
    const shardNodes = new Map<number, THREE.Object3D>();
    for (const child of muralGltf.scene.children) {
      const m = /^Shard_(\d+)$/i.exec(child.name);
      if (m) shardNodes.set(parseInt(m[1], 10), child);
    }

    const buckets: [SlotBucket, SlotBucket, SlotBucket] = [
      createEmptyBucket(),
      createEmptyBucket(),
      createEmptyBucket(),
    ];

    this.clusterShardIds = Array.from(
      { length: this.clusterCols * this.clusterRows },
      () => []
    );
    this.clusterCounts = new Uint16Array(this.clusterCols * this.clusterRows);

    for (let id = 0; id < this.total; id++) {
      const meta = manifest.shards[id];
      const node = shardNodes.get(id);
      const localCenter = new THREE.Vector3(meta.center[0], meta.center[1], meta.center[2]);
      const localBox = new THREE.Box3().setFromCenterAndSize(
        localCenter,
        new THREE.Vector3(meta.halfExtents[0] * 2, meta.halfExtents[1] * 2, meta.halfExtents[2] * 2)
      );

      const sourceParts: Array<{ slot: 0 | 1 | 2; geometry: THREE.BufferGeometry }> = [];
      const concreteRawVerts: number[] = [];
      const frontTris: number[] = [];
      const fallbackTris: number[] = [];
      const zeroOffset = new THREE.Vector3(0, 0, 0);

      if (node) {
        const meshes: THREE.Mesh[] = [];
        if (node instanceof THREE.Mesh) meshes.push(node);
        else {
          node.traverse((c) => {
            if (c instanceof THREE.Mesh) meshes.push(c);
          });
        }
        // Shift shard primitives by node.position into mural-root space (all 936 nodes have translation only)
        const nodePos = node.position;
        for (const m of meshes) {
          const matName =
            m.material instanceof THREE.Material ? m.material.name : 'Concrete_Interior';
          const slot = slotForMaterialName(matName);
          const g = m.geometry.clone();
          if (!g.getAttribute('normal')) g.computeVertexNormals();
          sourceParts.push({ slot, geometry: g });

          pushGeometryIntoBucket(buckets[slot], g, nodePos, id);

          // Concrete hull EXCLUDES Slot 2 Rebar_Steel so rebar stubs never bloat the convex hull
          if (slot !== 2) {
            const pAttr = g.getAttribute('position');
            if (pAttr) {
              for (let k = 0; k < pAttr.count; k++) {
                concreteRawVerts.push(pAttr.getX(k), pAttr.getY(k), pAttr.getZ(k));
              }
            }
          }
          if (slot === 0) extractTriangles(g, nodePos, frontTris);
          else if (slot === 1) extractTriangles(g, nodePos, fallbackTris);
        }
      }

      const hullVertices = compactHullVertices(concreteRawVerts, 48);
      const rayTris = new Float32Array(frontTris.length > 0 ? frontTris : fallbackTris);
      this.shards.push({ meta, localCenter, localBox, hullVertices, rayTris, sourceParts });
      void zeroOffset;

      // Register shard into spatial cluster grid (8 x 12)
      const cc = Math.max(
        0,
        Math.min(
          this.clusterCols - 1,
          Math.floor(((meta.center[0] + this.activeWallWidth * 0.5) / this.activeWallWidth) * this.clusterCols)
        )
      );
      const cr = Math.max(
        0,
        Math.min(
          this.clusterRows - 1,
          Math.floor((meta.center[1] / this.activeWallHeight) * this.clusterRows)
        )
      );
      this.clusterShardIds[cr * this.clusterCols + cc].push(id);
    }

    // Build ONE merged BufferGeometry with 3 material groups (<= 3 draw calls total!)
    const totalPos: number[] = [];
    const totalNorm: number[] = [];
    const totalUv: number[] = [];
    const totalShardId: number[] = [];
    const totalIdx: number[] = [];
    const mergedGeo = new THREE.BufferGeometry();
    let vCursor = 0;
    let iCursor = 0;

    for (let slot = 0; slot < 3; slot++) {
      const b = buckets[slot];
      if (b.idx.length === 0) {
        mergedGeo.addGroup(iCursor, 0, slot);
        continue;
      }
      for (let k = 0; k < b.pos.length; k++) totalPos.push(b.pos[k]);
      for (let k = 0; k < b.norm.length; k++) totalNorm.push(b.norm[k]);
      for (let k = 0; k < b.uv.length; k++) totalUv.push(b.uv[k]);
      for (let k = 0; k < b.shardId.length; k++) totalShardId.push(b.shardId[k]);
      for (let k = 0; k < b.idx.length; k++) totalIdx.push(b.idx[k] + vCursor);
      mergedGeo.addGroup(iCursor, b.idx.length, slot);
      vCursor += b.vCount;
      iCursor += b.idx.length;
    }

    mergedGeo.setAttribute('position', new THREE.Float32BufferAttribute(totalPos, 3));
    mergedGeo.setAttribute('normal', new THREE.Float32BufferAttribute(totalNorm, 3));
    mergedGeo.setAttribute('uv', new THREE.Float32BufferAttribute(totalUv, 2));
    mergedGeo.setAttribute('aShardId', new THREE.Float32BufferAttribute(totalShardId, 1));
    mergedGeo.setIndex(new THREE.Uint32BufferAttribute(totalIdx, 1));
    mergedGeo.computeBoundingSphere();

    const sunDir = new THREE.Vector3(0.70, 0.62, 0.36).normalize();

    const slot0Mat = new THREE.ShaderMaterial({
      side: THREE.DoubleSide,
      uniforms: {
        uPhoto: { value: photoTex },
        uSeamCracks: { value: seamCracksTex },
        uSpray: { value: this.sprayTex },
        uShardState: { value: this.stateTex },
        uShardCount: { value: this.total },
        uSunDir: { value: sunDir },
      },
      vertexShader: /* glsl */ `
        attribute float aShardId;
        uniform sampler2D uShardState;
        uniform float uShardCount;
        varying vec2 vUv;
        varying vec3 vWorldPos;
        varying vec3 vWorldNorm;
        varying float vDamage;
        void main() {
          vec4 st = texture2D(uShardState, vec2((aShardId + 0.5) / uShardCount, 0.5));
          vDamage = st.g;
          vUv = uv;
          if (st.r < 0.5) {
            vWorldPos = vec3(0.0);
            vWorldNorm = vec3(0.0, 1.0, 0.0);
            gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
            return;
          }
          vec4 worldPos = modelMatrix * vec4(position, 1.0);
          vWorldPos = worldPos.xyz;
          vWorldNorm = normalize(mat3(modelMatrix) * normal);
          gl_Position = projectionMatrix * viewMatrix * worldPos;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform sampler2D uPhoto;
        uniform sampler2D uSeamCracks;
        uniform sampler2D uSpray;
        uniform vec3 uSunDir;
        varying vec2 vUv;
        varying vec3 vWorldPos;
        varying vec3 vWorldNorm;
        varying float vDamage;
        void main() {
          vec3 N = normalize(vWorldNorm);
          if (!gl_FrontFacing) N = -N;
          vec3 V = normalize(cameraPosition - vWorldPos);
          vec3 L = normalize(uSunDir);

          vec3 photo = texture2D(uPhoto, vUv).rgb;
          vec4 seam = texture2D(uSeamCracks, vUv);
          // uSpray is CanvasTexture (flipY=true), whereas glTF vUv has v=0 at top
          vec4 spray = texture2D(uSpray, vec2(vUv.x, 1.0 - vUv.y));

          // Seam cracks nearly invisible when undamaged (alpha * 0.04), ramping sharply to dark jagged cracks
          float crackRamp = pow(clamp(vDamage, 0.0, 1.0), 0.72);
          float seamAlpha = seam.a * mix(0.04, 0.96, crackRamp);
          vec3 base = mix(photo, seam.rgb * 0.22, seamAlpha);
          vec3 spallTint = vec3(0.18, 0.16, 0.14);
          base = mix(base, spallTint, vDamage * 0.34);
          base *= (1.0 - vDamage * 0.28);

          vec3 albedo = mix(base, spray.rgb, spray.a);
          // Heavy fractures crack through dried spray paint as well
          albedo = mix(albedo, seam.rgb * 0.18, seam.a * crackRamp * spray.a * 0.75);

          float roughness = mix(0.54, 0.24, spray.a);
          roughness = mix(roughness, 0.92, vDamage * 0.85);

          float ndl = max(dot(N, L), 0.0);
          float hemi = 0.5 + 0.5 * N.y;
          vec3 skyAmbient = vec3(0.32, 0.38, 0.46) * hemi;
          vec3 groundBounce = vec3(0.16, 0.14, 0.11) * (1.0 - hemi);
          vec3 sunLight = vec3(1.12, 1.04, 0.92) * ndl;

          vec3 H = normalize(L + V);
          float specPow = mix(84.0, 14.0, roughness);
          float specStrength = mix(0.18, 0.02, roughness);
          float spec = pow(max(dot(N, H), 0.0), specPow) * specStrength * ndl;

          gl_FragColor = vec4(albedo * (skyAmbient + groundBounce + sunLight) + vec3(spec), 1.0);
        }
      `,
    });

    const slot1Mat = new THREE.ShaderMaterial({
      side: THREE.DoubleSide,
      uniforms: {
        uConcrete: { value: concreteAlbedo },
        uHasMap: { value: concreteAlbedo ? 1.0 : 0.0 },
        uShardState: { value: this.stateTex },
        uShardCount: { value: this.total },
        uSunDir: { value: sunDir },
      },
      vertexShader: /* glsl */ `
        attribute float aShardId;
        uniform sampler2D uShardState;
        uniform float uShardCount;
        varying vec2 vUv;
        varying vec3 vWorldPos;
        varying vec3 vWorldNorm;
        varying float vDamage;
        void main() {
          vec4 st = texture2D(uShardState, vec2((aShardId + 0.5) / uShardCount, 0.5));
          vDamage = st.g;
          vUv = uv;
          if (st.r < 0.5) {
            vWorldPos = vec3(0.0);
            vWorldNorm = vec3(0.0, 1.0, 0.0);
            gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
            return;
          }
          vec4 worldPos = modelMatrix * vec4(position, 1.0);
          vWorldPos = worldPos.xyz;
          vWorldNorm = normalize(mat3(modelMatrix) * normal);
          gl_Position = projectionMatrix * viewMatrix * worldPos;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform sampler2D uConcrete;
        uniform float uHasMap;
        uniform vec3 uSunDir;
        varying vec2 vUv;
        varying vec3 vWorldPos;
        varying vec3 vWorldNorm;
        varying float vDamage;
        void main() {
          vec3 N = normalize(vWorldNorm);
          if (!gl_FrontFacing) N = -N;
          vec3 L = normalize(uSunDir);
          vec3 albedo = uHasMap > 0.5 ? texture2D(uConcrete, vUv).rgb : vec3(0.32, 0.30, 0.27);
          albedo *= (1.0 - vDamage * 0.22);
          float ndl = max(dot(N, L), 0.0);
          float hemi = 0.5 + 0.5 * N.y;
          vec3 light = vec3(0.30, 0.35, 0.42) * hemi + vec3(0.15, 0.13, 0.11) * (1.0 - hemi) + vec3(1.05, 0.98, 0.88) * ndl;
          gl_FragColor = vec4(albedo * light, 1.0);
        }
      `,
    });

    const slot2Mat = new THREE.ShaderMaterial({
      side: THREE.DoubleSide,
      uniforms: {
        uColor: { value: rebarColor },
        uShardState: { value: this.stateTex },
        uShardCount: { value: this.total },
        uSunDir: { value: sunDir },
      },
      vertexShader: /* glsl */ `
        attribute float aShardId;
        uniform sampler2D uShardState;
        uniform float uShardCount;
        varying vec3 vWorldPos;
        varying vec3 vWorldNorm;
        void main() {
          vec4 st = texture2D(uShardState, vec2((aShardId + 0.5) / uShardCount, 0.5));
          if (st.r < 0.5) {
            vWorldPos = vec3(0.0);
            vWorldNorm = vec3(0.0, 1.0, 0.0);
            gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
            return;
          }
          vec4 worldPos = modelMatrix * vec4(position, 1.0);
          vWorldPos = worldPos.xyz;
          vWorldNorm = normalize(mat3(modelMatrix) * normal);
          gl_Position = projectionMatrix * viewMatrix * worldPos;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec3 uColor;
        uniform vec3 uSunDir;
        varying vec3 vWorldPos;
        varying vec3 vWorldNorm;
        void main() {
          vec3 N = normalize(vWorldNorm);
          if (!gl_FrontFacing) N = -N;
          vec3 V = normalize(cameraPosition - vWorldPos);
          vec3 L = normalize(uSunDir);
          float ndl = max(dot(N, L), 0.0);
          float hemi = 0.5 + 0.5 * N.y;
          vec3 H = normalize(L + V);
          float spec = pow(max(dot(N, H), 0.0), 32.0) * 0.45 * ndl;
          vec3 light = vec3(0.28, 0.34, 0.42) * hemi + vec3(0.14, 0.12, 0.10) * (1.0 - hemi) + vec3(1.1, 1.02, 0.92) * ndl;
          gl_FragColor = vec4(uColor * light + vec3(spec), 1.0);
        }
      `,
    });

    // Shared materials for detached flying/fallen Voronoi shards (keeps spray paint!)
    this.detachedFrontMat = new THREE.ShaderMaterial({
      side: THREE.DoubleSide,
      uniforms: {
        uPhoto: { value: photoTex },
        uSeamCracks: { value: seamCracksTex },
        uSpray: { value: this.sprayTex },
        uSunDir: { value: sunDir },
      },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        varying vec3 vWorldPos;
        varying vec3 vWorldNorm;
        void main() {
          vUv = uv;
          vec4 worldPos = modelMatrix * vec4(position, 1.0);
          vWorldPos = worldPos.xyz;
          vWorldNorm = normalize(mat3(modelMatrix) * normal);
          gl_Position = projectionMatrix * viewMatrix * worldPos;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform sampler2D uPhoto;
        uniform sampler2D uSeamCracks;
        uniform sampler2D uSpray;
        uniform vec3 uSunDir;
        varying vec2 vUv;
        varying vec3 vWorldPos;
        varying vec3 vWorldNorm;
        void main() {
          vec3 N = normalize(vWorldNorm);
          if (!gl_FrontFacing) N = -N;
          vec3 V = normalize(cameraPosition - vWorldPos);
          vec3 L = normalize(uSunDir);
          vec3 photo = texture2D(uPhoto, vUv).rgb;
          vec4 seam = texture2D(uSeamCracks, vUv);
          vec4 spray = texture2D(uSpray, vec2(vUv.x, 1.0 - vUv.y));
          vec3 albedo = mix(mix(photo, seam.rgb * 0.22, seam.a * 0.45), spray.rgb, spray.a);
          float ndl = max(dot(N, L), 0.0);
          float hemi = 0.5 + 0.5 * N.y;
          vec3 H = normalize(L + V);
          float spec = pow(max(dot(N, H), 0.0), 42.0) * mix(0.14, 0.02, 0.5) * ndl;
          vec3 light = vec3(0.32, 0.38, 0.46) * hemi + vec3(0.16, 0.14, 0.11) * (1.0 - hemi) + vec3(1.12, 1.04, 0.92) * ndl;
          gl_FragColor = vec4(albedo * light + vec3(spec), 1.0);
        }
      `,
    });

    this.detachedConcreteMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      map: concreteAlbedo,
      normalMap: concreteNormal,
      roughnessMap: concreteRough,
      roughness: 0.92,
      metalness: 0.0,
      side: THREE.DoubleSide,
      envMapIntensity: 0.28,
    });

    this.detachedRebarMat = new THREE.MeshStandardMaterial({
      color: rebarColor,
      roughness: 0.56,
      metalness: 0.78,
      side: THREE.DoubleSide,
      envMapIntensity: 0.55,
    });

    // Build ONE static Mesh (3 material groups = 3 draw calls total for all 936 intact shards!)
    this.wallMesh = new THREE.Mesh(mergedGeo, [slot0Mat, slot1Mat, slot2Mat]);
    this.wallMesh.name = 'voronoi-mural-merged-wall';
    this.wallMesh.castShadow = true;
    this.wallMesh.receiveShadow = true;
    this.wallMesh.frustumCulled = false;

    // Matching depth shader so cast shadows reveal jagged Voronoi holes cleanly
    this.wallMesh.customDepthMaterial = new THREE.MeshDepthMaterial({
      depthPacking: THREE.RGBADepthPacking,
    });
    this.wallMesh.customDepthMaterial.onBeforeCompile = (shader) => {
      shader.uniforms.uShardState = { value: this.stateTex };
      shader.uniforms.uShardCount = { value: this.total };
      shader.vertexShader =
        `attribute float aShardId;\nuniform sampler2D uShardState;\nuniform float uShardCount;\n` +
        shader.vertexShader.replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>\nvec4 _bbSt = texture2D(uShardState, vec2((aShardId + 0.5) / uShardCount, 0.5));\nif (_bbSt.r < 0.5) { transformed = vec3(0.0); }`
        );
    };

    scene.add(this.wallMesh);

    this.wallLocalBox = new THREE.Box3(
      new THREE.Vector3(-this.activeWallWidth * 0.5 - 0.1, -0.05, -this.manifest.depth * 0.5 - 0.12),
      new THREE.Vector3(this.activeWallWidth * 0.5 + 0.1, this.activeWallHeight + 0.05, this.manifest.depth * 0.5 + 0.12)
    );

    this.hitPlane = new THREE.Mesh(
      new THREE.PlaneGeometry(this.activeWallWidth, this.activeWallHeight),
      new THREE.MeshBasicMaterial({ visible: false })
    );
    this.hitPlane.rotation.y = MURAL.yaw;
    scene.add(this.hitPlane);

    // Lightweight 8x12 cluster hit-target proxies for swept hero/excavator contact checks
    const cw = this.activeWallWidth / this.clusterCols;
    const ch = this.activeWallHeight / this.clusterRows;
    const proxyGeo = new THREE.BoxGeometry(cw, ch, this.manifest.depth + 0.16);
    const proxyMat = new THREE.MeshBasicMaterial({ visible: false });
    for (let cr = 0; cr < this.clusterRows; cr++) {
      for (let cc = 0; cc < this.clusterCols; cc++) {
        const m = new THREE.Mesh(proxyGeo, proxyMat);
        m.rotation.y = MURAL.yaw;
        m.userData.clusterRow = cr;
        m.userData.clusterCol = cc;
        scene.add(m);
        this.clusterProxies.push(m);
      }
    }

    if (subChunksGltf) this.loadSubChunkProtos(subChunksGltf);

    this.syncRootTransform();
    this.reset();
    this.syncWallColliders();
  }

  loadSubChunkProtos(subChunksGltf: GLTF): void {
    this.subChunkProtos.length = 0;
    const box = new THREE.Box3();
    const size = new THREE.Vector3();
    const center = new THREE.Vector3();
    subChunksGltf.scene.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      const g = obj.geometry.clone();
      g.computeBoundingBox();
      if (!g.boundingBox) return;
      box.copy(g.boundingBox);
      box.getCenter(center);
      // Center prototype geometry at origin so physics COM matches mesh origin
      g.translate(-center.x, -center.y, -center.z);
      if (!g.getAttribute('normal')) g.computeVertexNormals();
      g.computeBoundingBox();
      g.boundingBox!.getSize(size);
      const rawVerts: number[] = [];
      const pAttr = g.getAttribute('position');
      if (pAttr) {
        for (let i = 0; i < pAttr.count; i++) {
          rawVerts.push(pAttr.getX(i), pAttr.getY(i), pAttr.getZ(i));
        }
      }
      const vol = Math.max(0.0002, size.x * size.y * size.z * 0.55);
      this.subChunkProtos.push({
        geometry: g,
        hullVertices: compactHullVertices(rawVerts, 32),
        halfExtents: size.clone().multiplyScalar(0.5),
        volume: vol,
      });
    });
  }

  private syncRootTransform(): void {
    this.rootPos.set(MURAL.frontX, this.portraitBaseY, MURAL.frontZ);
    this.wallMesh.position.copy(this.rootPos);
    this.wallMesh.quaternion.copy(this.rootQuat);
    this.wallMesh.updateMatrixWorld(true);
    this.rootMatrix.copy(this.wallMesh.matrixWorld);
    this.invRootMatrix.copy(this.rootMatrix).invert();

    this.hitPlane.position.set(
      MURAL.frontX,
      this.portraitBaseY + this.activeWallHeight * 0.5,
      MURAL.frontZ
    );
    this.hitPlane.quaternion.copy(this.rootQuat);
    this.hitPlane.updateMatrixWorld(true);

    for (let i = 0; i < this.total; i++) {
      this.worldCenters[i]
        .copy(this.shards[i].localCenter)
        .applyQuaternion(this.rootQuat)
        .add(this.rootPos);
    }

    const right = new THREE.Vector3(1, 0, 0).applyQuaternion(this.rootQuat);
    const cw = this.activeWallWidth / this.clusterCols;
    const ch = this.activeWallHeight / this.clusterRows;
    for (let cr = 0; cr < this.clusterRows; cr++) {
      for (let cc = 0; cc < this.clusterCols; cc++) {
        const idx = cr * this.clusterCols + cc;
        const m = this.clusterProxies[idx];
        const lx = -this.activeWallWidth * 0.5 + (cc + 0.5) * cw;
        const py = this.portraitBaseY + (cr + 0.5) * ch;
        m.position.set(MURAL.frontX, py, MURAL.frontZ).addScaledVector(right, lx);
        m.quaternion.copy(this.rootQuat);
        m.updateMatrixWorld(true);
      }
    }
  }

  private syncWallColliders(): void {
    this.physics.setMuralWallGrid(
      { x: MURAL.frontX, y: this.portraitBaseY, z: MURAL.frontZ },
      MURAL.yaw,
      this.clusterCols,
      this.clusterRows,
      this.activeWallWidth,
      this.activeWallHeight,
      0.24
    );
    this.physics.resetMuralWallGrid(this.clusterCounts);
  }

  setPortraitBaseY(baseY: number): void {
    if (Math.abs(this.portraitBaseY - baseY) < 1e-4) return;
    this.portraitBaseY = baseY;
    this.syncRootTransform();
    this.syncWallColliders();
  }

  setImpactListener(cb: (res: ShatterResult, impact: DemolitionImpact) => void): void {
    this.onImpactCallback = cb;
  }

  getOutNormal(): THREE.Vector3 {
    return new THREE.Vector3(0, 0, 1).applyQuaternion(this.rootQuat);
  }

  setVisible(visible: boolean): void {
    this.wallMesh.visible = visible;
    for (const g of this.detachedShardMeshes.values()) g.visible = visible;
    for (const g of this.compoundGroups.values()) g.visible = visible;
    for (const m of this.subChunkMeshes.values()) m.visible = visible;
  }

  private clearDetachedVisuals(): void {
    for (const g of this.detachedShardMeshes.values()) this.scene.remove(g);
    this.detachedShardMeshes.clear();
    for (const g of this.compoundGroups.values()) this.scene.remove(g);
    this.compoundGroups.clear();
    for (const m of this.subChunkMeshes.values()) this.scene.remove(m);
    this.subChunkMeshes.clear();
  }

  reset(): void {
    this.physics.clearAllChunks();
    this.clearDetachedVisuals();
    this.sprayCtx.clearRect(0, 0, this.sprayCanvas.width, this.sprayCanvas.height);
    this.sprayTex.needsUpdate = true;
    this.wetness.fill(0);
    this.activeDrips.length = 0;

    this.intact.fill(1);
    this.intactCount = this.total;
    for (let i = 0; i < this.total; i++) {
      const maxHp = this.shards[i].meta.maxHp;
      this.shardMaxHp[i] = maxHp;
      this.shardHp[i] = maxHp;
      this.stateData[i * 4] = 255;
      this.stateData[i * 4 + 1] = 0;
      this.stateData[i * 4 + 2] = 0;
      this.stateData[i * 4 + 3] = 255;
    }
    this.stateTex.needsUpdate = true;

    for (let ci = 0; ci < this.clusterShardIds.length; ci++) {
      this.clusterCounts[ci] = this.clusterShardIds[ci].length;
    }
    this.physics.resetMuralWallGrid(this.clusterCounts);
    this.hitTargetsDirty = true;
  }

  private setShardStateVisual(id: number, visible: boolean, damage01: number): void {
    const off = id * 4;
    this.stateData[off] = visible ? 255 : 0;
    this.stateData[off + 1] = Math.max(0, Math.min(255, Math.round(damage01 * 255)));
  }

  private decrementClusterCount(id: number): void {
    const m = this.shards[id].meta;
    const cc = Math.max(
      0,
      Math.min(
        this.clusterCols - 1,
        Math.floor(((m.center[0] + this.activeWallWidth * 0.5) / this.activeWallWidth) * this.clusterCols)
      )
    );
    const cr = Math.max(
      0,
      Math.min(
        this.clusterRows - 1,
        Math.floor((m.center[1] / this.activeWallHeight) * this.clusterRows)
      )
    );
    const ci = cr * this.clusterCols + cc;
    if (this.clusterCounts[ci] > 0) {
      this.clusterCounts[ci]--;
      if (this.clusterCounts[ci] === 0) {
        this.hitTargetsDirty = true;
        this.physics.setMuralWallCellEnabled(ci, false);
      }
    }
  }

  private buildDetachedShardGroup(id: number): THREE.Group {
    const shard = this.shards[id];
    const g = new THREE.Group();
    g.name = `detached-${shard.meta.name}`;
    for (const part of shard.sourceParts) {
      const mat =
        part.slot === 0
          ? this.detachedFrontMat
          : part.slot === 2
            ? this.detachedRebarMat
            : this.detachedConcreteMat;
      const m = new THREE.Mesh(part.geometry, mat);
      m.castShadow = true;
      m.receiveShadow = true;
      g.add(m);
    }
    return g;
  }

  private getOrCreateShardMesh(id: number): THREE.Group {
    let g = this.detachedShardMeshes.get(id);
    if (!g) {
      g = this.buildDetachedShardGroup(id);
      this.detachedShardMeshes.set(id, g);
      this.scene.add(g);
    }
    return g;
  }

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

  isIntactAtUV(uv: THREE.Vector2): boolean {
    const lx = (uv.x - 0.5) * this.activeWallWidth;
    const ly = uv.y * this.activeWallHeight;
    let bestD = 0.25;
    let bestId = -1;
    for (let i = 0; i < this.total; i++) {
      if (!this.intact[i]) continue;
      const c = this.shards[i].localCenter;
      const d = Math.hypot(c.x - lx, c.y - ly);
      if (d < bestD) {
        bestD = d;
        bestId = i;
      }
    }
    return bestId >= 0;
  }

  /**
   * Exact Voronoi-aware intact shard raycast: transforms ray into mural-local space,
   * tests only intact shards in front-to-back cluster order against actual shard triangles,
   * so rays pass cleanly through jagged holes!
   */
  raycastIntactBlock(raycaster: THREE.Raycaster, maxDist: number): THREE.Intersection | null {
    const localRay = new THREE.Ray().copy(raycaster.ray).applyMatrix4(this.invRootMatrix);
    if (!localRay.intersectBox(this.wallLocalBox, _tmpVec)) return null;

    let bestDist = maxDist;
    let bestLocalHit: THREE.Vector3 | null = null;
    let bestShardId = -1;

    for (let i = 0; i < this.total; i++) {
      if (!this.intact[i]) continue;
      const shard = this.shards[i];
      if (!localRay.intersectBox(shard.localBox, _tmpVec)) continue;
      const boxDist = _tmpVec.distanceTo(localRay.origin);
      if (boxDist > bestDist) continue;

      const tris = shard.rayTris;
      if (tris.length === 0) {
        if (boxDist < bestDist) {
          bestDist = boxDist;
          bestLocalHit = _tmpVec.clone();
          bestShardId = i;
        }
        continue;
      }
      for (let t = 0; t < tris.length; t += 9) {
        _triA.set(tris[t], tris[t + 1], tris[t + 2]);
        _triB.set(tris[t + 3], tris[t + 4], tris[t + 5]);
        _triC.set(tris[t + 6], tris[t + 7], tris[t + 8]);
        const hit = localRay.intersectTriangle(_triA, _triB, _triC, false, _triHit);
        if (!hit) continue;
        const d = hit.distanceTo(localRay.origin);
        if (d < bestDist) {
          bestDist = d;
          bestLocalHit = hit.clone();
          bestShardId = i;
        }
      }
    }

    if (bestShardId < 0 || !bestLocalHit) return null;

    const worldHit = bestLocalHit.clone().applyMatrix4(this.rootMatrix);
    const uv = new THREE.Vector2(
      THREE.MathUtils.clamp((bestLocalHit.x + this.activeWallWidth * 0.5) / this.activeWallWidth, 0, 1),
      THREE.MathUtils.clamp(bestLocalHit.y / this.activeWallHeight, 0, 1)
    );
    return {
      distance: worldHit.distanceTo(raycaster.ray.origin),
      point: worldHit,
      object: this.wallMesh,
      uv,
    };
  }

  applyImpact(impact: DemolitionImpact): ShatterResult {
    let defaultRadius = 0.42;
    let baseDamage = 65;
    let forceScale = 1.0;

    if (impact.tool === 'excavator') {
      defaultRadius = 0.98;
      baseDamage = 165;
      forceScale = 1.48;
    } else if (impact.tool === 'breaker') {
      defaultRadius = 0.34;
      baseDamage = 38;
      forceScale = 0.92;
    } else if (impact.heavy) {
      defaultRadius = 0.56;
      const speedFactor = THREE.MathUtils.clamp(impact.force / 105, 0.5, 1.15);
      baseDamage = 118 * speedFactor;
      forceScale = 1.15 * speedFactor;
    } else {
      defaultRadius = 0.42;
      const speedFactor = THREE.MathUtils.clamp(impact.force / 58, 0.5, 1.15);
      baseDamage = 65 * speedFactor;
      forceScale = 0.92 * speedFactor;
    }

    const radius = impact.radius ?? defaultRadius;
    const res = this.shatterInternal(
      impact.point,
      radius,
      forceScale,
      baseDamage,
      impact.tool === 'excavator'
    );
    this.onImpactCallback?.(res, impact);
    return res;
  }

  shatterAt(
    worldPoint: THREE.Vector3,
    radiusM = 0.42,
    forceScale = 1.0,
    baseDamage = 100
  ): ShatterResult {
    return this.shatterInternal(worldPoint, radiusM, forceScale, baseDamage, false);
  }

  private shatterInternal(
    worldPoint: THREE.Vector3,
    radiusM: number,
    forceScale: number,
    baseDamage: number,
    allowCluster: boolean
  ): ShatterResult {
    let broken = 0;
    let cracked = 0;
    let stateDirty = false;
    const impactPositions: THREE.Vector3[] = [];
    const detachedThisStrike: Array<{ id: number; falloff: number }> = [];
    const outNormal = this.getOutNormal();
    const safeRadius = Math.max(radiusM, 1e-4);

    for (let i = 0; i < this.total; i++) {
      if (!this.intact[i]) continue;
      const wp = this.worldCenters[i];
      const dist = wp.distanceTo(worldPoint);
      if (dist > safeRadius) continue;

      const falloff = Math.max(0, 1 - Math.pow(dist / safeRadius, 1.55));
      if (falloff <= 0) continue;

      const dmg = baseDamage * falloff * (0.88 + Math.random() * 0.24);
      this.shardHp[i] -= dmg;

      if (this.shardHp[i] <= 0) {
        this.shardHp[i] = 0;
        this.intact[i] = 0;
        this.intactCount--;
        this.decrementClusterCount(i);
        this.setShardStateVisual(i, false, 1.0);
        stateDirty = true;
        detachedThisStrike.push({ id: i, falloff });
        impactPositions.push(wp.clone());
        broken++;
      } else {
        const dmg01 = Math.min(1, 1 - this.shardHp[i] / Math.max(1, this.shardMaxHp[i]));
        this.setShardStateVisual(i, true, dmg01);
        stateDirty = true;
        cracked++;
      }
    }

    // Spawn physics bodies: excavator >= 3 mutually bonded shards -> compound cluster!
    if (detachedThisStrike.length > 0) {
      if (allowCluster && detachedThisStrike.length >= 3) {
        const detachedSet = new Set(detachedThisStrike.map((d) => d.id));
        const falloffById = new Map(detachedThisStrike.map((d) => [d.id, d.falloff]));
        const visited = new Set<number>();

        for (const { id } of detachedThisStrike) {
          if (visited.has(id)) continue;
          const comp: number[] = [];
          const queue: number[] = [id];
          visited.add(id);
          while (queue.length > 0) {
            const cur = queue.shift()!;
            comp.push(cur);
            for (const [nid] of this.shards[cur].meta.bonds) {
              if (detachedSet.has(nid) && !visited.has(nid)) {
                visited.add(nid);
                queue.push(nid);
              }
            }
          }
          if (comp.length >= 3) {
            this.spawnCompoundFromShards(comp, outNormal, forceScale, worldPoint);
          } else {
            for (const sid of comp) {
              this.spawnIndividualShardBody(
                sid,
                outNormal,
                forceScale,
                falloffById.get(sid) ?? 0.6,
                worldPoint,
                false
              );
            }
          }
        }
      } else {
        for (const { id, falloff } of detachedThisStrike) {
          this.spawnIndividualShardBody(id, outNormal, forceScale, falloff, worldPoint, false);
        }
      }
    }

    let collapsed = 0;
    if (broken > 0) {
      collapsed = this.runBondAreaCollapse(outNormal, impactPositions);
      stateDirty = true;
    }
    if (stateDirty) this.stateTex.needsUpdate = true;

    return { broken, collapsed, cracked, impactPositions };
  }

  private spawnIndividualShardBody(
    id: number,
    outNormal: THREE.Vector3,
    forceScale: number,
    falloff: number,
    impactPoint?: THREE.Vector3,
    isCollapse = false
  ): void {
    const shard = this.shards[id];
    const wp = this.worldCenters[id];
    const m = shard.meta.massKg;
    let imp: { x: number; y: number; z: number };
    let ang: { x: number; y: number; z: number };

    if (isCollapse) {
      const outVel = 0.12 + Math.random() * 0.08;
      imp = {
        x: (outNormal.x * outVel + (Math.random() - 0.5) * 0.22) * m,
        y: -0.04 * m,
        z: (outNormal.z * outVel + (Math.random() - 0.5) * 0.22) * m,
      };
      ang = {
        x: (Math.random() - 0.5) * 1.4,
        y: (Math.random() - 0.5) * 1.4,
        z: (Math.random() - 0.5) * 1.4,
      };
    } else {
      const velWeight = 0.35 + 0.65 * Math.max(0, Math.min(1, falloff));
      const outVel = (1.3 + Math.random() * 1.4) * Math.min(1.65, forceScale) * velWeight;
      let sx = 0, sy = 0, sz = 0;
      if (impactPoint) {
        const dx = wp.x - impactPoint.x;
        const dy = wp.y - impactPoint.y;
        const dz = wp.z - impactPoint.z;
        const len = Math.hypot(dx, dy, dz);
        if (len > 1e-4) {
          const scatter = 0.68 * velWeight * Math.min(1.3, forceScale);
          sx = (dx / len) * scatter;
          sy = (dy / len) * scatter * 0.6;
          sz = (dz / len) * scatter;
        }
      }
      imp = {
        x: (outNormal.x * outVel + sx + (Math.random() - 0.5) * 0.4 * velWeight) * m,
        y: (0.12 + Math.random() * 0.5) * Math.min(1.4, forceScale) * velWeight * m + sy * m,
        z: (outNormal.z * outVel + sz + (Math.random() - 0.5) * 0.4 * velWeight) * m,
      };
      const spin = 2.0 + 4.2 * velWeight;
      ang = {
        x: (Math.random() - 0.5) * spin,
        y: (Math.random() - 0.5) * spin,
        z: (Math.random() - 0.5) * spin,
      };
    }

    const mesh = this.getOrCreateShardMesh(id);
    mesh.position.copy(wp);
    mesh.quaternion.copy(this.rootQuat);
    mesh.visible = true;

    this.physics.spawnDynamicChunk(
      id,
      wp,
      this.rootQuat,
      {
        x: shard.meta.halfExtents[0],
        y: shard.meta.halfExtents[1],
        z: shard.meta.halfExtents[2],
      },
      imp,
      ang,
      {
        hullVertices: shard.hullVertices,
        massKg: m,
        kind: 'shard',
      }
    );
  }

  private spawnCompoundFromShards(
    shardIds: number[],
    outNormal: THREE.Vector3,
    forceScale: number,
    impactPoint: THREE.Vector3
  ): number {
    const clusterId = this.nextCompoundId++;
    let totalMass = 0;
    const localCenterAvg = new THREE.Vector3();
    for (const id of shardIds) {
      const m = this.shards[id].meta.massKg;
      localCenterAvg.addScaledVector(this.shards[id].localCenter, m);
      totalMass += m;
    }
    localCenterAvg.divideScalar(Math.max(0.01, totalMass));

    const worldCenter = localCenterAvg
      .clone()
      .applyQuaternion(this.rootQuat)
      .add(this.rootPos);

    const parts: CompoundShardPart[] = [];
    const group = new THREE.Group();
    group.name = `compound-cluster-${clusterId}`;
    group.position.copy(worldCenter);
    group.quaternion.copy(this.rootQuat);

    for (const id of shardIds) {
      const s = this.shards[id];
      const lp = s.localCenter.clone().sub(localCenterAvg);
      parts.push({
        shardId: id,
        localPos: { x: lp.x, y: lp.y, z: lp.z },
        hullVertices: s.hullVertices,
        halfExtents: {
          x: s.meta.halfExtents[0],
          y: s.meta.halfExtents[1],
          z: s.meta.halfExtents[2],
        },
        massKg: s.meta.massKg,
      });
      const sm = this.buildDetachedShardGroup(id);
      sm.position.copy(lp);
      group.add(sm);
    }

    this.scene.add(group);
    this.compoundGroups.set(clusterId, group);

    const dx = worldCenter.x - impactPoint.x;
    const dy = worldCenter.y - impactPoint.y;
    const dz = worldCenter.z - impactPoint.z;
    const len = Math.hypot(dx, dy, dz) || 1;
    const outVel = 2.0 * Math.min(1.65, forceScale);
    const imp = {
      x: (outNormal.x * outVel + (dx / len) * 0.45) * totalMass,
      y: (0.25 + (dy / len) * 0.35) * totalMass,
      z: (outNormal.z * outVel + (dz / len) * 0.45) * totalMass,
    };
    const ang = {
      x: (Math.random() - 0.5) * 2.4,
      y: (Math.random() - 0.5) * 1.8,
      z: (Math.random() - 0.5) * 2.4,
    };

    this.physics.spawnCompoundCluster(clusterId, parts, worldCenter, this.rootQuat, imp, ang);
    return clusterId;
  }

  /**
   * Bond-area structural collapse:
   * - Seeds BFS from frame-anchored intact shards (bottom/top/left/right).
   * - Tears off completely disconnected islands immediately.
   * - Checks weakest bonds & non-anchored island bond capacity against `islandMassKg * 0.00045`
   *   so weak overhangs shear off cleanly while well-bonded frame sections hold!
   */
  private runBondAreaCollapse(outNormal: THREE.Vector3, impactPositions: THREE.Vector3[]): number {
    let collapsed = 0;

    // Iteratively shear off unsupported/under-bonded shards until equilibrium
    for (let iter = 0; iter < 6; iter++) {
      const anchored = new Uint8Array(this.total);
      const q = new Int32Array(this.total);
      let head = 0;
      let tail = 0;

      for (let i = 0; i < this.total; i++) {
        if (!this.intact[i]) continue;
        const a = this.shards[i].meta.anchors;
        if (a.bottom || a.top || a.left || a.right) {
          anchored[i] = 1;
          q[tail++] = i;
        }
      }

      // BFS through active bonds from anchored frame shards
      while (head < tail) {
        const cur = q[head++];
        const bonds = this.shards[cur].meta.bonds;
        for (let b = 0; b < bonds.length; b++) {
          const nid = bonds[b][0];
          if (nid >= 0 && nid < this.total && this.intact[nid] && !anchored[nid]) {
            anchored[nid] = 1;
            q[tail++] = nid;
          }
        }
      }

      const toDrop = new Set<number>();

      // 1. Disconnected intact shards drop immediately
      for (let i = 0; i < this.total; i++) {
        if (this.intact[i] && !anchored[i]) toDrop.add(i);
      }

      // 2. Weakly-bonded non-anchored shards (total remaining intact bond area < massKg * 0.00045)
      //    plus greedy bond check for cantilever overhangs connected ONLY to other non-anchored shards
      for (let i = 0; i < this.total; i++) {
        if (!this.intact[i] || toDrop.has(i)) continue;
        const meta = this.shards[i].meta;
        const isFrameSeed =
          meta.anchors.bottom || meta.anchors.top || meta.anchors.left || meta.anchors.right;
        if (isFrameSeed) continue;
        let totalBondArea = 0;
        for (let b = 0; b < meta.bonds.length; b++) {
          const nid = meta.bonds[b][0];
          if (nid >= 0 && nid < this.total && this.intact[nid] && !toDrop.has(nid)) {
            totalBondArea += meta.bonds[b][1];
          }
        }
        if (totalBondArea < meta.massKg * BOND_SHEAR_FACTOR) {
          toDrop.add(i);
        }
      }

      // 3. Check connected non-frame islands: if their boundary bond area to frame-anchored
      //    shards falls below the weight-proportional threshold, tear weakest bonds and shear.
      //    Note: intact 21-ton interior has frameBondArea / mass ≈ 0.000393 across all 4 frame
      //    edges, so the full braced main wall uses WHOLE_WALL_FRAME_SHEAR while smaller islands
      //    or unbraced overhangs use the exact BOND_SHEAR_FACTOR (0.00045).
      const islandSeen = new Uint8Array(this.total);
      for (let i = 0; i < this.total; i++) {
        if (!this.intact[i] || toDrop.has(i) || islandSeen[i]) continue;
        const m0 = this.shards[i].meta;
        if (m0.anchors.bottom || m0.anchors.top || m0.anchors.left || m0.anchors.right) continue;

        const comp: number[] = [];
        let islandMass = 0;
        let frameBondArea = 0;
        let touchesBottom = false;
        let touchesLeft = false;
        let touchesRight = false;
        head = 0;
        tail = 0;
        islandSeen[i] = 1;
        q[tail++] = i;

        while (head < tail) {
          const cur = q[head++];
          comp.push(cur);
          const meta = this.shards[cur].meta;
          islandMass += meta.massKg;
          for (let b = 0; b < meta.bonds.length; b++) {
            const nid = meta.bonds[b][0];
            const area = meta.bonds[b][1];
            if (nid < 0 || nid >= this.total || !this.intact[nid] || toDrop.has(nid)) continue;
            const nm = this.shards[nid].meta;
            const nIsFrame = nm.anchors.bottom || nm.anchors.top || nm.anchors.left || nm.anchors.right;
            if (nIsFrame) {
              frameBondArea += area;
              if (nm.anchors.bottom) touchesBottom = true;
              if (nm.anchors.left) touchesLeft = true;
              if (nm.anchors.right) touchesRight = true;
            } else if (!islandSeen[nid]) {
              islandSeen[nid] = 1;
              q[tail++] = nid;
            }
          }
        }

        const bracedMainWall = comp.length > 150 && (touchesBottom || (touchesLeft && touchesRight));
        const shearFactor = bracedMainWall ? WHOLE_WALL_FRAME_SHEAR : BOND_SHEAR_FACTOR;
        if (frameBondArea > 0 && frameBondArea < islandMass * shearFactor) {
          for (const sid of comp) toDrop.add(sid);
        }
      }

      if (toDrop.size === 0) break;

      for (const sid of toDrop) {
        if (!this.intact[sid]) continue;
        this.intact[sid] = 0;
        this.intactCount--;
        this.decrementClusterCount(sid);
        this.setShardStateVisual(sid, false, 1.0);
        this.spawnIndividualShardBody(sid, outNormal, 1.0, 0.0, undefined, true);
        if (collapsed < 8) impactPositions.push(this.worldCenters[sid].clone());
        collapsed++;
      }
    }

    return collapsed;
  }

  shatterFromProjectile(worldPos: THREE.Vector3, speed: number): ShatterResult | null {
    if (speed < 4.0) return null;
    const hitDist = 0.88;
    let closestId = -1;
    let closestD = hitDist;
    for (let i = 0; i < this.total; i++) {
      if (!this.intact[i]) continue;
      const d = this.worldCenters[i].distanceTo(worldPos);
      if (d < closestD) {
        closestD = d;
        closestId = i;
      }
    }
    if (closestId < 0) return null;

    const s = THREE.MathUtils.clamp((speed - 4.0) / 18.0, 0, 1);
    const radius = THREE.MathUtils.lerp(0.45, 0.72, s);
    const baseDamage = THREE.MathUtils.lerp(40, 105, s);
    const force = THREE.MathUtils.lerp(0.55, 1.15, s);
    const res = this.shatterAt(this.worldCenters[closestId], radius, force, baseDamage);
    if (res.broken > 0 || res.cracked > 0) return res;
    return null;
  }

  /**
   * Handle compound cluster splitting (> 280 force) and heavy shard secondary fracture
   * (massKg >= 28, speed > 5.0 m/s, magnitude > 320 -> 2-4 rubble-subchunks.glb pieces).
   */
  handlePhysicsImpact(ev: PhysicsImpactEvent): VoronoiPhysicsReaction | null {
    if (ev.kind === 'compound' && ev.magnitude > COMPOUND_SPLIT_FORCE) {
      const compGroup = this.compoundGroups.get(ev.blockIdx);
      const spawned = this.physics.splitCompound(ev.blockIdx, 1.75);
      if (compGroup) {
        this.scene.remove(compGroup);
        this.compoundGroups.delete(ev.blockIdx);
      }
      if (spawned.length > 0) {
        for (const s of spawned) {
          const m = this.getOrCreateShardMesh(s.shardId);
          m.position.set(s.pos.x, s.pos.y, s.pos.z);
          m.quaternion.set(s.quat.x, s.quat.y, s.quat.z, s.quat.w);
          m.visible = true;
        }
        return {
          action: 'split',
          pos: new THREE.Vector3(ev.pos.x, ev.pos.y, ev.pos.z),
          count: spawned.length,
          massKg: ev.massKg,
        };
      }
      return null;
    }

    if (
      ev.kind === 'shard' &&
      ev.hitWorld &&
      ev.massKg >= SECONDARY_FRACTURE_MASS &&
      ev.speed > SECONDARY_FRACTURE_SPEED &&
      ev.magnitude > SECONDARY_FRACTURE_FORCE &&
      this.subChunkProtos.length > 0 &&
      this.subChunkMeshes.size < MAX_SUBCHUNKS
    ) {
      const shard = this.shards[ev.blockIdx];
      if (!shard) return null;
      const k = 2 + Math.floor(Math.random() * 3); // 2-4 pieces
      const shardPos = new THREE.Vector3(ev.pos.x, ev.pos.y, ev.pos.z);
      const shardVol = Math.max(0.004, shard.meta.volume);
      const pieceMass = Math.max(2.0, shard.meta.massKg / k);

      this.physics.removeBody(ev.blockIdx);
      const oldMesh = this.detachedShardMeshes.get(ev.blockIdx);
      if (oldMesh) {
        this.scene.remove(oldMesh);
        this.detachedShardMeshes.delete(ev.blockIdx);
      }

      for (let i = 0; i < k; i++) {
        const proto =
          this.subChunkProtos[Math.floor(Math.random() * this.subChunkProtos.length)];
        const pieceVol = (shardVol / k) * (0.8 + Math.random() * 0.4);
        const scale = THREE.MathUtils.clamp(Math.cbrt(pieceVol / proto.volume), 0.65, 2.3);
        const scaledHull = new Float32Array(proto.hullVertices.length);
        for (let v = 0; v < proto.hullVertices.length; v++) {
          scaledHull[v] = proto.hullVertices[v] * scale;
        }
        const halfExtents = proto.halfExtents.clone().multiplyScalar(scale);

        const ang = (i / k) * Math.PI * 2 + Math.random() * 0.8;
        const rOff = 0.08 + Math.random() * 0.1;
        const wp = _tmpVec2.set(
          shardPos.x + Math.cos(ang) * rOff,
          Math.max(halfExtents.y + 0.03, shardPos.y + Math.random() * 0.08),
          shardPos.z + Math.sin(ang) * rOff
        );
        _tmpQuat.setFromEuler(
          new THREE.Euler(Math.random() * 6.28, Math.random() * 6.28, Math.random() * 6.28)
        );
        const subId = this.nextSubChunkId++;
        const mesh = new THREE.Mesh(proto.geometry, this.detachedConcreteMat);
        mesh.scale.setScalar(scale);
        mesh.position.copy(wp);
        mesh.quaternion.copy(_tmpQuat);
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        this.scene.add(mesh);
        this.subChunkMeshes.set(subId, mesh);

        this.physics.spawnDynamicChunk(
          subId,
          wp,
          _tmpQuat,
          halfExtents,
          { x: 0, y: 0, z: 0 },
          {
            x: (Math.random() - 0.5) * 9,
            y: (Math.random() - 0.5) * 9,
            z: (Math.random() - 0.5) * 9,
          },
          {
            hullVertices: scaledHull,
            massKg: pieceMass,
            kind: 'subchunk',
            linvel: {
              x: ev.vel.x * 0.35 + Math.cos(ang) * (1.2 + Math.random() * 1.4),
              y: 1.0 + Math.random() * 1.8,
              z: ev.vel.z * 0.35 + Math.sin(ang) * (1.2 + Math.random() * 1.4),
            },
          }
        );
      }

      return {
        action: 'fracture',
        pos: shardPos,
        count: k,
        massKg: ev.massKg,
      };
    }

    return null;
  }

  /** Continuous soft aerosol spray with wetness tracking & automatic gravity paint drips */
  sprayUV(uv: THREE.Vector2, color: string, radiusPx = 18): void {
    const w = this.sprayCanvas.width;
    const h = this.sprayCanvas.height;
    const px = uv.x * w;
    const py = (1 - uv.y) * h;
    const cx = px + (Math.random() - 0.5) * radiusPx * 0.22;
    const cy = py + (Math.random() - 0.5) * radiusPx * 0.22;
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

    this.sprayCtx.fillStyle = color;
    for (let i = 0; i < 6; i++) {
      const a = Math.random() * Math.PI * 2;
      const dist = radiusPx * (0.45 + Math.random() * 0.72);
      const dr = 0.8 + Math.random() * 1.8;
      this.sprayCtx.globalAlpha = 0.35 + Math.random() * 0.45;
      this.sprayCtx.beginPath();
      this.sprayCtx.arc(cx + Math.cos(a) * dist, cy + Math.sin(a) * dist, dr, 0, Math.PI * 2);
      this.sprayCtx.fill();
    }
    this.sprayCtx.globalAlpha = 1.0;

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
      if (t < 0.92) {
        this.sprayCtx.beginPath();
        this.sprayCtx.arc(d.x, d.y + w * 0.45, w * 1.15, 0, Math.PI * 2);
        this.sprayCtx.fill();
      }
      this.sprayCtx.globalAlpha = 1.0;
      dirty = true;
      if (d.len >= d.maxLen || d.y >= h - 2) this.activeDrips.splice(i, 1);
    }
    if (dirty) this.sprayTex.needsUpdate = true;
  }

  syncFromPhysics(): void {
    for (const [id, rec] of this.physics.dynamicChunks.entries()) {
      if (!rec.body.isDynamic() || rec.body.isSleeping()) continue;
      const t = rec.body.translation();
      const r = rec.body.rotation();
      if (rec.kind === 'compound') {
        const g = this.compoundGroups.get(id);
        if (g) {
          g.position.set(t.x, t.y, t.z);
          g.quaternion.set(r.x, r.y, r.z, r.w);
        }
      } else if (rec.kind === 'subchunk') {
        const m = this.subChunkMeshes.get(id);
        if (m) {
          m.position.set(t.x, t.y, t.z);
          m.quaternion.set(r.x, r.y, r.z, r.w);
        }
      } else {
        const m = this.detachedShardMeshes.get(id);
        if (m) {
          m.position.set(t.x, t.y, t.z);
          m.quaternion.set(r.x, r.y, r.z, r.w);
        }
      }
    }
  }

  getDebugInfo(): {
    wallGroups: number;
    detachedShards: number;
    compoundGroups: number;
    subChunkMeshes: number;
    subChunkProtos: number;
    stateTexSize: [number, number];
  } {
    return {
      wallGroups: this.wallMesh.geometry.groups.filter((g) => g.count > 0).length,
      detachedShards: this.detachedShardMeshes.size,
      compoundGroups: this.compoundGroups.size,
      subChunkMeshes: this.subChunkMeshes.size,
      subChunkProtos: this.subChunkProtos.length,
      stateTexSize: [this.total, 1],
    };
  }
}
