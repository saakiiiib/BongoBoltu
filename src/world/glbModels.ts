import * as THREE from 'three';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MAIN_GATE, MURAL } from '../config';

export interface BoxColliderDef {
  name: string;
  center: [number, number, number];
  halfExtents: [number, number, number];
  yaw: number;
  isLowStep?: boolean;
}

export interface WalkObstacleDef {
  id: string;
  x: number;
  z: number;
  polygon?: [number, number][];
  radius?: number;
}

export interface WorldGlbPlacement {
  root: THREE.Group;
  colliders: BoxColliderDef[];
  walkObstacles: WalkObstacleDef[];
  sprayableMeshes: THREE.Mesh[];
  mixer?: THREE.AnimationMixer;
  clipNames: string[];
}

export const WORLD_PLACEMENTS = {
  mainGate: { x: MAIN_GATE.x, y: 0, z: MAIN_GATE.z, yaw: MAIN_GATE.yaw, scale: 1.0 },
  mainGateSurroundings: { x: MAIN_GATE.x, y: 0, z: MAIN_GATE.z, yaw: MAIN_GATE.yaw, scale: 1.0 },
  dianaChattar: { x: MURAL.centerX, y: 0, z: MURAL.centerZ, yaw: 0, scale: 1.0 },
  // Offset mural-structure.glb so its Tile front (local z = +0.34, back +0.08) matches our 1536 blocks at MURAL.frontX/Z
  muralStructure: {
    x: MURAL.frontX - 0.21 * Math.sin(MURAL.yaw),
    y: 0,
    z: MURAL.frontZ - 0.21 * Math.cos(MURAL.yaw),
    yaw: MURAL.yaw,
    scale: 1.0,
    portraitBaseY: 2.50, // exact bottom of frame opening inside mural-structure.glb (2.50..10.42 = 7.92 m)
  },
  // Parked cleanly beside the south-east plaza apron of Diana Chattar, facing toward the mural portrait
  excavator: {
    x: 272.2,
    y: 0.015, // GLB min.y is -0.015 so tracks rest flush at y = 0
    z: -49.6,
    yaw: Math.atan2(MURAL.frontX - 272.2, MURAL.frontZ - (-49.6)), // local +Z boom points toward mural
    scale: 1.0,
  },
} as const;

const loader = new GLTFLoader();

export function loadGlbSafe(url: string): Promise<GLTF | null> {
  return new Promise((resolve) => {
    loader.load(
      url,
      (gltf) => resolve(gltf),
      undefined,
      (err) => {
        console.warn(`[GLB] Failed to load ${url}; keeping fallback.`, err);
        resolve(null);
      }
    );
  });
}

function tuneGlbMeshes(
  sceneRoot: THREE.Object3D,
  opts: {
    hidePattern?: RegExp;
    castShadow?: boolean;
    receiveShadow?: boolean;
    freezeStatic?: boolean;
    onMesh?: (mesh: THREE.Mesh) => void;
  }
): void {
  sceneRoot.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh)) return;
    if (opts.hidePattern && opts.hidePattern.test(obj.name)) {
      obj.visible = false;
      return;
    }
    obj.castShadow = opts.castShadow ?? true;
    obj.receiveShadow = opts.receiveShadow ?? true;
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    for (const m of mats) {
      if (m instanceof THREE.MeshStandardMaterial) {
        if (m.metalness > 0.45 || m.roughness < 0.28) {
          m.envMapIntensity = Math.min(0.85, Math.max(m.envMapIntensity, 0.55));
        } else {
          m.envMapIntensity = Math.min(0.42, Math.max(m.envMapIntensity, 0.25));
        }
        // Keep emissive accents natural in daytime without bloom blowout
        if (m.emissiveIntensity > 1.2) m.emissiveIntensity = 0.85;
      }
    }
    opts.onMesh?.(obj);
    if (opts.freezeStatic) {
      obj.matrixAutoUpdate = false;
      obj.updateMatrix();
    }
  });
}

/**
 * Extract rotated Rapier box colliders + optional XZ walkability polygons directly from
 * a GLB's local `COL_*` mesh nodes before placing the wrapper at world yaw.
 */
export function extractLocalColliders(
  modelScene: THREE.Object3D,
  worldPos: { x: number; y: number; z: number },
  worldYaw: number,
  skipPattern?: RegExp,
  walkFilter?: (name: string) => boolean
): { colliders: BoxColliderDef[]; walkObstacles: WalkObstacleDef[] } {
  const colliders: BoxColliderDef[] = [];
  const walkObstacles: WalkObstacleDef[] = [];

  // Measure COL_* meshes strictly in model-local space (zero wrapper transform)
  modelScene.updateMatrixWorld(true);
  const cY = Math.cos(worldYaw);
  const sY = Math.sin(worldYaw);
  const tmpBox = new THREE.Box3();
  const tmpCenter = new THREE.Vector3();
  const tmpSize = new THREE.Vector3();

  modelScene.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh)) return;
    if (!/^COL_/i.test(obj.name)) return;
    obj.visible = false;
    if (skipPattern && skipPattern.test(obj.name)) return;

    tmpBox.setFromObject(obj);
    if (tmpBox.isEmpty()) return;
    tmpBox.getCenter(tmpCenter);
    tmpBox.getSize(tmpSize);

    const hx = Math.max(0.05, tmpSize.x * 0.5);
    const hy = Math.max(0.05, tmpSize.y * 0.5);
    const hz = Math.max(0.05, tmpSize.z * 0.5);

    const wx = worldPos.x + tmpCenter.x * cY + tmpCenter.z * sY;
    const wy = worldPos.y + tmpCenter.y;
    const wz = worldPos.z - tmpCenter.x * sY + tmpCenter.z * cY;

    colliders.push({
      name: obj.name,
      center: [wx, wy, wz],
      halfExtents: [hx, hy, hz],
      yaw: worldYaw,
      isLowStep: /^COL_Mural_Step[123]$/i.test(obj.name),
    });

    if (walkFilter && walkFilter(obj.name)) {
      const corners: [number, number][] = [
        [-hx, -hz],
        [hx, -hz],
        [hx, hz],
        [-hx, hz],
      ].map(([u, v]) => [wx + u * cY + v * sY, wz - u * sY + v * cY]);
      corners.push([...corners[0]]);
      walkObstacles.push({
        id: obj.name,
        x: wx,
        z: wz,
        polygon: corners,
      });
    }
  });

  return { colliders, walkObstacles };
}

export async function loadMainGateGlb(): Promise<WorldGlbPlacement | null> {
  const gltf = await loadGlbSafe('assets/models/main-gate.glb');
  if (!gltf) return null;
  const p = WORLD_PLACEMENTS.mainGate;
  const { colliders, walkObstacles } = extractLocalColliders(
    gltf.scene,
    p,
    p.yaw,
    undefined,
    () => true
  );
  tuneGlbMeshes(gltf.scene, { hidePattern: /^COL_/i, castShadow: true, receiveShadow: true, freezeStatic: true });

  const root = new THREE.Group();
  root.name = 'main-gate-glb';
  root.position.set(p.x, p.y, p.z);
  root.rotation.y = p.yaw;
  root.add(gltf.scene);

  return { root, colliders, walkObstacles, sprayableMeshes: [], clipNames: gltf.animations.map((a) => a.name) };
}

export async function loadMainGateSurroundingsGlb(): Promise<WorldGlbPlacement | null> {
  const gltf = await loadGlbSafe('assets/models/main-gate-surroundings.glb');
  if (!gltf) return null;
  const p = WORLD_PLACEMENTS.mainGateSurroundings;
  const { colliders, walkObstacles } = extractLocalColliders(
    gltf.scene,
    p,
    p.yaw,
    /^COL_ground_floor$/i,
    (name) => /^COL_(boundary_wall|krishnachura_island)/i.test(name)
  );
  const sprayableMeshes: THREE.Mesh[] = [];
  tuneGlbMeshes(gltf.scene, {
    hidePattern: /^COL_/i,
    castShadow: true,
    receiveShadow: true,
    freezeStatic: true,
    onMesh: (m) => {
      if (/^Floor_|^Highway_Shoulder/i.test(m.name)) {
        m.castShadow = false;
        sprayableMeshes.push(m);
      }
    },
  });

  const root = new THREE.Group();
  root.name = 'main-gate-surroundings-glb';
  root.position.set(p.x, p.y, p.z);
  root.rotation.y = p.yaw;
  root.add(gltf.scene);

  return { root, colliders, walkObstacles, sprayableMeshes, clipNames: gltf.animations.map((a) => a.name) };
}

export async function loadDianaChattarGlb(): Promise<WorldGlbPlacement | null> {
  const gltf = await loadGlbSafe('assets/models/diana-chattar.glb');
  if (!gltf) return null;
  const p = WORLD_PLACEMENTS.dianaChattar;
  const { colliders, walkObstacles } = extractLocalColliders(
    gltf.scene,
    p,
    p.yaw,
    /^COL_Diana_Ground$/i,
    (name) => /^COL_(Bench|LampPost|TreeTrunk)/i.test(name)
  );
  const sprayableMeshes: THREE.Mesh[] = [];
  const tmpBox = new THREE.Box3();
  const tmpCenter = new THREE.Vector3();
  gltf.scene.updateMatrixWorld(true);
  tuneGlbMeshes(gltf.scene, {
    hidePattern: /^(COL_|Diana_Mural_WhitePlinthDeck|Diana_Mural_TerracottaApron)/i,
    castShadow: true,
    receiveShadow: true,
    freezeStatic: true,
    onMesh: (m) => {
      if (/Asphalt|Lawn|Grass|Walkway|Dropoff/i.test(m.name)) {
        m.castShadow = false;
        sprayableMeshes.push(m);
      } else {
        // Skip shadow casting on far west outer props (>58 m from corridor) for zero-loss shadow speedup
        tmpBox.setFromObject(m);
        tmpBox.getCenter(tmpCenter);
        if (Math.hypot(tmpCenter.x - 16, tmpCenter.z) > 58) m.castShadow = false;
      }
      if (m.name === 'Diana_Island1_Lawn') {
        m.position.y -= 0.04;
      }
    },
  });

  const root = new THREE.Group();
  root.name = 'diana-chattar-glb';
  root.position.set(p.x, p.y, p.z);
  root.rotation.y = p.yaw;
  root.add(gltf.scene);

  return { root, colliders, walkObstacles, sprayableMeshes, clipNames: gltf.animations.map((a) => a.name) };
}

export async function loadMuralStructureGlb(): Promise<WorldGlbPlacement | null> {
  const gltf = await loadGlbSafe('assets/models/mural-structure.glb');
  if (!gltf) return null;
  const p = WORLD_PLACEMENTS.muralStructure;
  const { colliders, walkObstacles } = extractLocalColliders(
    gltf.scene,
    p,
    p.yaw,
    undefined,
    // Do NOT block Plinth_Tier1 as a 2D wall — vertical step-up/jump collision handles climbing onto the plinth!
    () => false
  );
  const sprayableMeshes: THREE.Mesh[] = [];
  tuneGlbMeshes(gltf.scene, {
    hidePattern: /^(COL_|Mural_Tile_|Mural_Backing|Rubble_Prefab)/i,
    castShadow: true,
    receiveShadow: true,
    freezeStatic: true,
    onMesh: (m) => {
      if (/Step|Plinth/i.test(m.name)) sprayableMeshes.push(m);
    },
  });

  const root = new THREE.Group();
  root.name = 'mural-structure-glb';
  root.position.set(p.x, p.y, p.z);
  root.rotation.y = p.yaw;
  root.add(gltf.scene);

  return { root, colliders, walkObstacles, sprayableMeshes, clipNames: gltf.animations.map((a) => a.name) };
}

/** Load raw beco-excavator GLTF so BecoPhysicsController owns its rig, hydraulics, and anti-tip body */
export async function loadExcavatorGltf(): Promise<GLTF | null> {
  return loadGlbSafe('assets/models/beco-excavator.glb');
}

export async function loadStudentHeroGltf(): Promise<GLTF | null> {
  return loadGlbSafe('assets/models/student-hero.glb');
}

export async function loadToolGltf(kind: 'hammer' | 'spray' | 'breaker'): Promise<GLTF | null> {
  const file =
    kind === 'hammer'
      ? 'sledgehammer.glb'
      : kind === 'spray'
        ? 'spray-can.glb'
        : 'concrete-breaker.glb';
  return loadGlbSafe(`assets/models/${file}`);
}

export async function loadMuralFracturedGltf(): Promise<GLTF | null> {
  return loadGlbSafe('assets/models/mural-fractured.glb');
}

export async function loadRubbleSubChunksGltf(): Promise<GLTF | null> {
  return loadGlbSafe('assets/models/rubble-subchunks.glb');
}

export async function loadJsonSafe<T>(url: string): Promise<T | null> {
  try {
    const res = await fetch(url);
    if (!res.ok) {
      console.warn(`[JSON] Failed to load ${url} (HTTP ${res.status}); keeping fallback.`);
      return null;
    }
    return (await res.json()) as T;
  } catch (err) {
    console.warn(`[JSON] Failed to load ${url}; keeping fallback.`, err);
    return null;
  }
}

export async function loadTextureSafe(url: string): Promise<THREE.Texture | null> {
  const texLoader = new THREE.TextureLoader();
  return new Promise((resolve) => {
    texLoader.load(
      url,
      (tex) => resolve(tex),
      undefined,
      (err) => {
        console.warn(`[TEX] Failed to load ${url}; keeping fallback.`, err);
        resolve(null);
      }
    );
  });
}

export async function loadExcavatorGlb(): Promise<WorldGlbPlacement | null> {
  const gltf = await loadGlbSafe('assets/models/beco-excavator.glb');
  if (!gltf) return null;
  const p = WORLD_PLACEMENTS.excavator;
  const { colliders, walkObstacles } = extractLocalColliders(
    gltf.scene,
    p,
    p.yaw,
    undefined,
    (name) => /^COL_Beco_(Tracks|House)$/i.test(name)
  );
  tuneGlbMeshes(gltf.scene, { hidePattern: /^COL_/i, castShadow: true, receiveShadow: true });

  const root = new THREE.Group();
  root.name = 'beco-excavator-glb';
  root.position.set(p.x, p.y, p.z);
  root.rotation.y = p.yaw;
  root.add(gltf.scene);

  let mixer: THREE.AnimationMixer | undefined;
  const clipNames = gltf.animations.map((a) => a.name);
  if (gltf.animations.length > 0) {
    mixer = new THREE.AnimationMixer(gltf.scene);
    const idleClip = gltf.animations.find((a) => /idle/i.test(a.name)) ?? gltf.animations[0];
    const action = mixer.clipAction(idleClip);
    action.play();
  }

  return { root, colliders, walkObstacles, sprayableMeshes: [], mixer, clipNames };
}
