import * as THREE from 'three';
import { TOOL_TABLE } from '../config';
import {
  extractLocalColliders,
  loadGlbSafe,
  type BoxColliderDef,
  type WalkObstacleDef,
  type WorldGlbPlacement,
} from './glbModels';

export type ToolKind = 'hammer' | 'spray' | 'breaker';

const ALL_TOOL_KINDS: ToolKind[] = ['hammer', 'breaker', 'spray'];

// Top-level beacon visual constants (faintly visible from Main Gate ~46 m away)
const BEACON_HEIGHT = 5.0;
const BEACON_RADIUS = 0.35;
const BEACON_BASE_OPACITY = 0.17;
const SLOT_HALO_RADIUS = 0.24;
const SLOT_BOB_AMPLITUDE = 0.02;
const PROP_REST_EPS = 0.002;

const DEFAULT_SLOT_POS: Record<ToolKind, [number, number, number]> = {
  hammer: [-0.22, TOOL_TABLE.h, 0.2],
  breaker: [0.18, TOOL_TABLE.h, -0.18],
  spray: [0.68, TOOL_TABLE.h, 0.18],
};

const SLOT_NODE_NAME: Record<ToolKind, string> = {
  hammer: 'Slot_Hammer',
  breaker: 'Slot_Breaker',
  spray: 'Slot_Spray',
};

const SLOT_COLOR: Record<ToolKind, number> = {
  hammer: 0xfbbf24,
  breaker: 0xf97316,
  spray: 0x38bdf8,
};

interface SlotEntry {
  kind: ToolKind;
  anchor: THREE.Object3D;
  propHolder: THREE.Group | null;
  basePropY: number;
  taken: boolean;
  haloMesh: THREE.Mesh;
  haloMat: THREE.MeshBasicMaterial;
}

export interface ToolTable {
  readonly isFallback: boolean;
  readonly x: number;
  readonly z: number;
  readonly yaw: number;
  readonly placement: WorldGlbPlacement;
  readonly colliders: BoxColliderDef[];
  readonly walkObstacles: WalkObstacleDef[];
  readonly sprayableMeshes: THREE.Mesh[];
  slotWorldPos(kind: ToolKind, out?: THREE.Vector3): THREE.Vector3;
  hasProp(kind: ToolKind): boolean;
  isTaken(kind: ToolKind): boolean;
  mountTool(kind: ToolKind, object: THREE.Object3D, inHandScale: number): void;
  setTaken(kind: ToolKind, taken: boolean): void;
  update(time: number, playerNear: boolean, focusKind: ToolKind | null, beaconOn: boolean): void;
  getPropBoundsLocal(): Partial<Record<ToolKind, THREE.Box3>>;
}

function createSoftHaloTexture(): THREE.CanvasTexture {
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const half = size * 0.5;
    const g = ctx.createRadialGradient(half, half, 4, half, half, half);
    g.addColorStop(0.0, 'rgba(255,255,255,0.95)');
    g.addColorStop(0.42, 'rgba(255,255,255,0.45)');
    g.addColorStop(0.75, 'rgba(255,255,255,0.12)');
    g.addColorStop(1.0, 'rgba(255,255,255,0.0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, size, size);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createClothTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#334155';
    ctx.fillRect(0, 0, 256, 128);
    // Subtle woven crease lines
    ctx.fillStyle = 'rgba(255,255,255,0.05)';
    for (let x = 0; x < 256; x += 16) ctx.fillRect(x, 0, 2, 128);
    for (let y = 0; y < 128; y += 16) ctx.fillRect(0, y, 256, 2);
    // Paint splatters clear of tool silhouettes
    const splatters: [number, number, number, string][] = [
      [26, 24, 9, '#dc2626'],
      [38, 92, 7, '#facc15'],
      [212, 32, 8, '#2563eb'],
      [196, 102, 6, '#16a34a'],
      [120, 66, 5, '#f8fafc'],
      [78, 22, 6, '#dc2626'],
      [152, 98, 7, '#f97316'],
    ];
    for (const [x, y, r, color] of splatters) {
      ctx.fillStyle = color;
      ctx.globalAlpha = 0.72;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(x + r * 0.9, y + r * 0.4, r * 0.42, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1.0;
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function freezeStaticMesh(mesh: THREE.Mesh): void {
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  mesh.matrixAutoUpdate = false;
  mesh.updateMatrix();
}

function buildProceduralFallbackTable(): {
  model: THREE.Group;
  colliders: BoxColliderDef[];
  walkObstacles: WalkObstacleDef[];
  slots: Record<ToolKind, THREE.Object3D>;
} {
  const model = new THREE.Group();
  model.name = 'tool-table-procedural';

  const w = TOOL_TABLE.w;
  const d = TOOL_TABLE.d;
  const h = TOOL_TABLE.h;
  const topThick = 0.04;

  const steelMat = new THREE.MeshStandardMaterial({
    color: 0x3b424c,
    roughness: 0.52,
    metalness: 0.78,
    envMapIntensity: 0.55,
  });
  const woodMat = new THREE.MeshStandardMaterial({
    color: 0x6b4f35,
    roughness: 0.85,
    metalness: 0.04,
    envMapIntensity: 0.25,
  });
  const clothMat = new THREE.MeshStandardMaterial({
    map: createClothTexture(),
    roughness: 0.92,
    metalness: 0.0,
    envMapIntensity: 0.22,
  });
  const propMat = new THREE.MeshStandardMaterial({
    color: 0xd97706,
    roughness: 0.65,
    metalness: 0.12,
    envMapIntensity: 0.3,
  });

  // Tabletop (top face exact y = 0.86)
  const top = new THREE.Mesh(new THREE.BoxGeometry(w, topThick, d), woodMat);
  top.position.set(0, h - topThick * 0.5, 0);
  freezeStaticMesh(top);
  model.add(top);

  // Draped paint-splattered cloth sheet (2 mm proud, skirts hanging on front/sides)
  const clothTop = new THREE.Mesh(new THREE.BoxGeometry(w * 0.94, 0.004, d * 0.94), clothMat);
  clothTop.position.set(0, h - 0.001, 0);
  clothTop.receiveShadow = true;
  clothTop.castShadow = false;
  clothTop.matrixAutoUpdate = false;
  clothTop.updateMatrix();
  model.add(clothTop);

  const skirtGeo = new THREE.BoxGeometry(w * 0.94, 0.2, 0.012);
  for (const sz of [-d * 0.47, d * 0.47]) {
    const skirt = new THREE.Mesh(skirtGeo, clothMat);
    skirt.position.set(0, h - 0.11, sz);
    freezeStaticMesh(skirt);
    model.add(skirt);
  }

  // 4 steel legs + lower cross braces
  const legH = h - topThick;
  const legGeo = new THREE.BoxGeometry(0.055, legH, 0.055);
  const lxOff = w * 0.5 - 0.08;
  const lzOff = d * 0.5 - 0.08;
  for (const lx of [-lxOff, lxOff]) {
    for (const lz of [-lzOff, lzOff]) {
      const leg = new THREE.Mesh(legGeo, steelMat);
      leg.position.set(lx, legH * 0.5, lz);
      freezeStaticMesh(leg);
      model.add(leg);
    }
  }
  const longBraceGeo = new THREE.BoxGeometry(w - 0.16, 0.04, 0.04);
  for (const lz of [-lzOff, lzOff]) {
    const b = new THREE.Mesh(longBraceGeo, steelMat);
    b.position.set(0, 0.22, lz);
    freezeStaticMesh(b);
    model.add(b);
  }
  const sideBraceGeo = new THREE.BoxGeometry(0.04, 0.04, d - 0.16);
  for (const lx of [-lxOff, lxOff]) {
    const b = new THREE.Mesh(sideBraceGeo, steelMat);
    b.position.set(lx, 0.22, 0);
    freezeStaticMesh(b);
    model.add(b);
  }

  // Small set dressing tucked well clear of all 3 tool slots (far -X/-Z corner)
  const rag = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.03, 0.11), propMat);
  rag.position.set(-0.84, h + 0.015, -0.32);
  rag.rotation.y = 0.25;
  freezeStaticMesh(rag);
  model.add(rag);

  // Invisible COL_ToolTable box so extractLocalColliders produces exact shared collider & walk obstacle
  const colMesh = new THREE.Mesh(
    new THREE.BoxGeometry(w, h, d),
    new THREE.MeshBasicMaterial({ visible: false })
  );
  colMesh.name = 'COL_ToolTable';
  colMesh.position.set(0, h * 0.5, 0);
  model.add(colMesh);

  const yaw = Math.atan2(TOOL_TABLE.faceX - TOOL_TABLE.x, TOOL_TABLE.faceZ - TOOL_TABLE.z);
  const { colliders, walkObstacles } = extractLocalColliders(
    model,
    { x: TOOL_TABLE.x, y: 0, z: TOOL_TABLE.z },
    yaw,
    undefined,
    () => true
  );

  const slots = {} as Record<ToolKind, THREE.Object3D>;
  for (const kind of ALL_TOOL_KINDS) {
    const anchor = new THREE.Object3D();
    anchor.name = SLOT_NODE_NAME[kind];
    anchor.position.set(...DEFAULT_SLOT_POS[kind]);
    model.add(anchor);
    slots[kind] = anchor;
  }

  return { model, colliders, walkObstacles, slots };
}

function cloneMaterialsOnTree(root: THREE.Object3D): void {
  root.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh)) return;
    if (Array.isArray(obj.material)) {
      obj.material = obj.material.map((m) => m.clone());
    } else if (obj.material) {
      obj.material = obj.material.clone();
    }
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    for (const m of mats) {
      if (m instanceof THREE.MeshStandardMaterial) {
        if (m.metalness > 0.45 || m.roughness < 0.28) {
          m.envMapIntensity = Math.min(0.85, Math.max(m.envMapIntensity, 0.55));
        } else {
          m.envMapIntensity = Math.min(0.42, Math.max(m.envMapIntensity, 0.25));
        }
      }
    }
    obj.castShadow = true;
    obj.receiveShadow = true;
    obj.frustumCulled = false;
  });
}

export async function createToolTable(): Promise<ToolTable> {
  const x = TOOL_TABLE.x;
  const z = TOOL_TABLE.z;
  const yaw = Math.atan2(TOOL_TABLE.faceX - x, TOOL_TABLE.faceZ - z);

  const root = new THREE.Group();
  root.name = 'tool-table-root';
  root.position.set(x, 0, z);
  root.rotation.y = yaw;

  const gltf = await loadGlbSafe('assets/models/tool-table.glb');
  let isFallback = false;
  let colliders: BoxColliderDef[] = [];
  let walkObstacles: WalkObstacleDef[] = [];
  const slotAnchors = {} as Record<ToolKind, THREE.Object3D>;

  if (gltf) {
    const extracted = extractLocalColliders(
      gltf.scene,
      { x, y: 0, z },
      yaw,
      undefined,
      () => true
    );
    colliders = extracted.colliders;
    walkObstacles = extracted.walkObstacles;

    gltf.scene.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      if (/^COL_/i.test(obj.name)) {
        obj.visible = false;
        return;
      }
      obj.castShadow = true;
      obj.receiveShadow = true;
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const m of mats) {
        if (m instanceof THREE.MeshStandardMaterial) {
          m.envMapIntensity = m.metalness > 0.45 ? 0.55 : 0.28;
        }
      }
      obj.matrixAutoUpdate = false;
      obj.updateMatrix();
    });

    root.add(gltf.scene);

    for (const kind of ALL_TOOL_KINDS) {
      let node = gltf.scene.getObjectByName(SLOT_NODE_NAME[kind]);
      if (!node) {
        node = new THREE.Object3D();
        node.name = SLOT_NODE_NAME[kind];
        node.position.set(...DEFAULT_SLOT_POS[kind]);
        gltf.scene.add(node);
      }
      slotAnchors[kind] = node;
    }
  } else {
    isFallback = true;
    const proc = buildProceduralFallbackTable();
    colliders = proc.colliders;
    walkObstacles = proc.walkObstacles;
    root.add(proc.model);
    for (const kind of ALL_TOOL_KINDS) {
      slotAnchors[kind] = proc.slots[kind];
    }
  }

  // Ensure world matrices on anchors are initialized before mounting props
  root.updateMatrixWorld(true);

  const haloTex = createSoftHaloTexture();
  const haloGeo = new THREE.PlaneGeometry(SLOT_HALO_RADIUS * 2, SLOT_HALO_RADIUS * 2);
  haloGeo.rotateX(-Math.PI / 2);

  const slots = {} as Record<ToolKind, SlotEntry>;
  for (const kind of ALL_TOOL_KINDS) {
    const anchor = slotAnchors[kind];
    const haloMat = new THREE.MeshBasicMaterial({
      map: haloTex,
      color: SLOT_COLOR[kind],
      transparent: true,
      opacity: 0.28,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    const haloMesh = new THREE.Mesh(haloGeo, haloMat);
    haloMesh.position.set(0, 0.005, 0);
    haloMesh.renderOrder = 4;
    anchor.add(haloMesh);

    slots[kind] = {
      kind,
      anchor,
      propHolder: null,
      basePropY: 0,
      taken: false,
      haloMesh,
      haloMat,
    };
  }

  // Subtle vertical pulsing beacon visible from Main Gate (~46 m); hidden after first pickup
  const beaconGeo = new THREE.CylinderGeometry(
    BEACON_RADIUS * 0.55,
    BEACON_RADIUS,
    BEACON_HEIGHT,
    18,
    1,
    true
  );
  const beaconMat = new THREE.MeshBasicMaterial({
    color: 0xfbbf24,
    transparent: true,
    opacity: BEACON_BASE_OPACITY,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
  });
  const beaconMesh = new THREE.Mesh(beaconGeo, beaconMat);
  beaconMesh.name = 'tool-table-beacon';
  beaconMesh.position.set(0, TOOL_TABLE.h + BEACON_HEIGHT * 0.5, 0);
  beaconMesh.renderOrder = 3;
  root.add(beaconMesh);

  const placement: WorldGlbPlacement = {
    root,
    colliders,
    walkObstacles,
    sprayableMeshes: [],
    clipNames: gltf ? gltf.animations.map((a) => a.name) : [],
  };

  function mountTool(kind: ToolKind, object: THREE.Object3D, inHandScale: number): void {
    const entry = slots[kind];
    if (entry.propHolder) {
      entry.anchor.remove(entry.propHolder);
      entry.propHolder = null;
    }

    // Clone materials so hero sprayTintMats recoloring never tints the table copy
    cloneMaterialsOnTree(object);

    const holder = new THREE.Group();
    holder.name = `table-prop-${kind}`;
    object.scale.setScalar(inHandScale);
    object.position.set(0, 0, 0);

    if (kind === 'spray') {
      // Spray can stands upright
      object.rotation.set(0, 0, 0);
    } else if (kind === 'hammer') {
      // Sledgehammer lies flat along table X (head width along Z, thin handle profile along Y)
      object.rotation.order = 'XYZ';
      object.rotation.set(0, 0, -Math.PI * 0.5);
    } else {
      // Concrete breaker lies flat on its broad face along table X (handles wide along Z)
      object.rotation.order = 'YXZ';
      object.rotation.set(-Math.PI * 0.5, Math.PI * 0.5, 0);
    }

    holder.add(object);
    entry.anchor.add(holder);

    // Measure oriented bounds strictly in slot-local space
    holder.updateMatrixWorld(true);
    const invAnchor = new THREE.Matrix4().copy(entry.anchor.matrixWorld).invert();
    const box = new THREE.Box3();
    const v = new THREE.Vector3();
    holder.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      const posAttr = obj.geometry.getAttribute('position');
      if (!posAttr) return;
      const toSlot = new THREE.Matrix4().multiplyMatrices(invAnchor, obj.matrixWorld);
      for (let i = 0; i < posAttr.count; i++) {
        v.fromBufferAttribute(posAttr, i).applyMatrix4(toSlot);
        box.expandByPoint(v);
      }
    });

    if (!box.isEmpty()) {
      // Center flat-lying long tools horizontally inside the table footprint with clean separation
      let shiftX = kind === 'spray' ? 0 : -(box.min.x + box.max.x) * 0.5;
      let shiftZ = 0;
      const shiftY = PROP_REST_EPS - box.min.y;
      if (kind === 'hammer') {
        shiftZ = 0.06; // keep head well clear of breaker behind it (+0.154..+0.366 inside +0.45 edge)
      } else if (kind === 'breaker') {
        shiftX -= 0.12; // clear spray can at (+0.68, +0.18) with generous margin
        shiftZ = 0.03; // keep T-bar handle 2.5 cm inside back edge (-0.45)
      }
      holder.position.set(shiftX, shiftY, shiftZ);
    } else {
      holder.position.set(0, PROP_REST_EPS, 0);
    }

    entry.basePropY = holder.position.y;
    entry.propHolder = holder;
    holder.visible = !entry.taken;
    entry.haloMesh.visible = !entry.taken;
  }

  function setTaken(kind: ToolKind, taken: boolean): void {
    const entry = slots[kind];
    entry.taken = taken;
    if (entry.propHolder) entry.propHolder.visible = !taken;
    entry.haloMesh.visible = !taken;
  }

  function slotWorldPos(kind: ToolKind, out = new THREE.Vector3()): THREE.Vector3 {
    root.updateMatrixWorld(true);
    return slots[kind].anchor.getWorldPosition(out);
  }

  function update(
    time: number,
    playerNear: boolean,
    focusKind: ToolKind | null,
    beaconOn: boolean
  ): void {
    if (beaconOn) {
      beaconMesh.visible = true;
      beaconMat.opacity = BEACON_BASE_OPACITY * (0.78 + 0.22 * Math.sin(time * 2.4));
    } else {
      beaconMesh.visible = false;
    }

    const bob = SLOT_BOB_AMPLITUDE * (0.5 + 0.5 * Math.sin(time * 4.0));
    for (const kind of ALL_TOOL_KINDS) {
      const entry = slots[kind];
      if (entry.taken) {
        entry.haloMesh.visible = false;
        continue;
      }
      entry.haloMesh.visible = true;
      const focused = playerNear && focusKind === kind;
      if (focused) {
        entry.haloMat.opacity = 0.62 + 0.16 * Math.sin(time * 6.0);
        entry.haloMesh.scale.setScalar(1.22);
        if (entry.propHolder) entry.propHolder.position.y = entry.basePropY + bob;
      } else {
        entry.haloMat.opacity = playerNear ? 0.34 : 0.22 + 0.06 * Math.sin(time * 2.6);
        entry.haloMesh.scale.setScalar(1.0);
        if (entry.propHolder) entry.propHolder.position.y = entry.basePropY;
      }
    }
  }

  function getPropBoundsLocal(): Partial<Record<ToolKind, THREE.Box3>> {
    root.updateMatrixWorld(true);
    const invRoot = new THREE.Matrix4().copy(root.matrixWorld).invert();
    const out: Partial<Record<ToolKind, THREE.Box3>> = {};
    const v = new THREE.Vector3();
    for (const kind of ALL_TOOL_KINDS) {
      const holder = slots[kind].propHolder;
      if (!holder) continue;
      const box = new THREE.Box3();
      holder.traverse((obj) => {
        if (!(obj instanceof THREE.Mesh)) return;
        const posAttr = obj.geometry.getAttribute('position');
        if (!posAttr) return;
        const toRoot = new THREE.Matrix4().multiplyMatrices(invRoot, obj.matrixWorld);
        for (let i = 0; i < posAttr.count; i++) {
          v.fromBufferAttribute(posAttr, i).applyMatrix4(toRoot);
          box.expandByPoint(v);
        }
      });
      if (!box.isEmpty()) out[kind] = box;
    }
    return out;
  }

  return {
    isFallback,
    x,
    z,
    yaw,
    placement,
    colliders,
    walkObstacles,
    sprayableMeshes: [],
    slotWorldPos,
    hasProp: (kind) => slots[kind].propHolder !== null,
    isTaken: (kind) => slots[kind].taken,
    mountTool,
    setTaken,
    update,
    getPropBoundsLocal,
  };
}
