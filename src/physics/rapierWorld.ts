import RAPIER from '@dimforge/rapier3d-compat';
import { MAIN_GATE, MURAL, PHYSICS } from '../config';
import type { MonumentBoxCollider } from '../world/muralMonument';

export const COLLISION_GROUP_WORLD = 0x1;
export const COLLISION_GROUP_DEBRIS = 0x2;
export const COLLISION_GROUP_EXCAVATOR = 0x4;
export const COLLISION_GROUP_LOW_STEPS = 0x8;
export const COLLISION_GROUP_EXCAVATOR_RAMP = 0x10;
export const COLLISION_GROUP_HERO = 0x20;

/** Packs Rapier collision groups as `(membership << 16) | filter` in a single uint32. */
export function packCollisionGroups(membership: number, filter: number): number {
  return ((membership & 0xffff) << 16) | (filter & 0xffff);
}

export const WORLD_GROUPS = packCollisionGroups(COLLISION_GROUP_WORLD, 0xffff);
export const DEBRIS_GROUPS = packCollisionGroups(
  COLLISION_GROUP_DEBRIS,
  COLLISION_GROUP_WORLD | COLLISION_GROUP_DEBRIS | COLLISION_GROUP_LOW_STEPS | COLLISION_GROUP_HERO
);
export const LOW_STEPS_GROUPS = packCollisionGroups(
  COLLISION_GROUP_LOW_STEPS,
  COLLISION_GROUP_WORLD | COLLISION_GROUP_DEBRIS | COLLISION_GROUP_HERO
);
export const EXCAVATOR_GROUPS = packCollisionGroups(
  COLLISION_GROUP_EXCAVATOR,
  COLLISION_GROUP_WORLD | COLLISION_GROUP_EXCAVATOR_RAMP | COLLISION_GROUP_HERO
);
export const EXCAVATOR_RAMP_GROUPS = packCollisionGroups(
  COLLISION_GROUP_EXCAVATOR_RAMP,
  COLLISION_GROUP_EXCAVATOR
);
export const HERO_GROUPS = packCollisionGroups(
  COLLISION_GROUP_HERO,
  COLLISION_GROUP_WORLD |
    COLLISION_GROUP_DEBRIS |
    COLLISION_GROUP_LOW_STEPS |
    COLLISION_GROUP_EXCAVATOR |
    COLLISION_GROUP_HERO
);
// Intact mural portrait wall cells: WORLD membership so hero/excavator collide automatically,
// while excluding DEBRIS (detaching shards never explode against their own cell) and WORLD.
export const MURAL_WALL_GROUPS = packCollisionGroups(
  COLLISION_GROUP_WORLD,
  COLLISION_GROUP_HERO | COLLISION_GROUP_EXCAVATOR
);

export type ChunkBodyKind = 'block' | 'shard' | 'compound' | 'subchunk';

export interface CompoundShardPart {
  shardId: number;
  localPos: { x: number; y: number; z: number };
  hullVertices?: Float32Array;
  halfExtents: { x: number; y: number; z: number };
  massKg: number;
}

export interface DynamicChunkRecord {
  blockIdx: number;
  kind: ChunkBodyKind;
  massKg: number;
  body: RAPIER.RigidBody;
  collider: RAPIER.Collider;
  colliders: RAPIER.Collider[];
  thrown: boolean;
  thrownAge: number;
  lastImpactAt: number;
  slowFrames: number;
  prevSpeed: number;
  compoundParts?: CompoundShardPart[];
}

export interface FreezeLogEntry {
  blockIdx: number;
  speed: number;
  y: number;
  reason: 'sleeping' | 'slow20';
}

export interface PhysicsImpactEvent {
  blockIdx: number;
  kind: ChunkBodyKind;
  magnitude: number;
  speed: number;
  massKg: number;
  hitWorld: boolean;
  pos: { x: number; y: number; z: number };
  vel: { x: number; y: number; z: number };
  thrown: boolean;
}

interface GatePierDef {
  lx: number;
  ly: number;
  lz: number;
  hx: number;
  hy: number;
  hz: number;
}

const FREEZE_SPEED_THRESHOLD = 0.4;
const FREEZE_SLOW_FRAMES = 20;

export class RapierPhysicsWorld {
  public readonly rapier = RAPIER;
  public world: RAPIER.World | null = null;
  public eventQueue: RAPIER.EventQueue | null = null;
  public readonly dynamicChunks = new Map<number, DynamicChunkRecord>();
  public readonly freezeLog: FreezeLogEntry[] = [];
  private readonly colliderToBlock = new Map<number, number>();
  private readonly activeQueue: number[] = [];
  private readonly settledQueue: number[] = [];
  private readonly proceduralMonumentBodies: RAPIER.RigidBody[] = [];
  private readonly proceduralGateBodies: RAPIER.RigidBody[] = [];
  private muralWallBody: RAPIER.RigidBody | null = null;
  private muralWallColliders: RAPIER.Collider[] = [];
  private heldBlockIdx: number | null = null;
  private maxActiveDynamicChunks: number = PHYSICS.maxActiveDynamicChunks;
  private persistentFrozenRubble = false;
  private onChunkDespawned: ((blockIdx: number) => void) | null = null;

  setChunkDespawnListener(cb: (blockIdx: number) => void): void {
    this.onChunkDespawned = cb;
  }

  setMaxActiveDynamicChunks(cap: number): void {
    this.maxActiveDynamicChunks = Math.max(16, Math.floor(cap));
  }

  setPersistentFrozenRubble(enabled: boolean): void {
    this.persistentFrozenRubble = enabled;
  }

  async init(
    walkablePolygonXZ: [number, number][] | undefined,
    monumentColliders: MonumentBoxCollider[] = []
  ): Promise<void> {
    await RAPIER.init();
    this.world = new RAPIER.World({ x: 0, y: PHYSICS.gravity, z: 0 });
    this.eventQueue = new RAPIER.EventQueue(true);

    // Ground plane collider (WORLD collides with hero default, debris, and excavator)
    const groundDesc = RAPIER.RigidBodyDesc.fixed().setTranslation(280, -0.5, -60);
    const groundBody = this.world.createRigidBody(groundDesc);
    this.world.createCollider(
      RAPIER.ColliderDesc.cuboid(300, 0.5, 300)
        .setFriction(0.86)
        .setRestitution(0.12)
        .setCollisionGroups(WORLD_GROUPS),
      groundBody
    );

    // Mural monument colliders (3 steps, 2-tier black marble plinth, stele, granite pillar, frame beams)
    const muralQ = this.yawToQuat(MURAL.yaw);
    const cM = Math.cos(MURAL.yaw);
    const sM = Math.sin(MURAL.yaw);

    if (monumentColliders.length > 0) {
      for (const mc of monumentColliders) {
        const [lx, ly, lz] = mc.localCenter;
        const wx = MURAL.centerX + lx * cM + lz * sM;
        const wz = MURAL.centerZ - lx * sM + lz * cM;
        const body = this.world.createRigidBody(
          RAPIER.RigidBodyDesc.fixed().setTranslation(wx, ly, wz).setRotation(muralQ)
        );
        this.world.createCollider(
          RAPIER.ColliderDesc.cuboid(mc.halfExtents[0], mc.halfExtents[1], mc.halfExtents[2])
            .setFriction(0.78)
            .setRestitution(0.18)
            .setCollisionGroups(WORLD_GROUPS),
          body
        );
        this.proceduralMonumentBodies.push(body);
      }
    } else {
      const plinthBody = this.world.createRigidBody(
        RAPIER.RigidBodyDesc.fixed()
          .setTranslation(MURAL.centerX, (MURAL.stepH + MURAL.plinthH) / 2, MURAL.centerZ)
          .setRotation(muralQ)
      );
      this.world.createCollider(
        RAPIER.ColliderDesc.cuboid(4.5, (MURAL.stepH + MURAL.plinthH) / 2, 2.3)
          .setFriction(0.8)
          .setCollisionGroups(WORLD_GROUPS),
        plinthBody
      );
      this.proceduralMonumentBodies.push(plinthBody);
    }

    // Main Gate pier/pavilion fixed colliders
    const gateQ = this.yawToQuat(MAIN_GATE.yaw);
    const cG = Math.cos(MAIN_GATE.yaw);
    const sG = Math.sin(MAIN_GATE.yaw);
    const gatePiers: GatePierDef[] = [
      { lx: -9.56, ly: 2.8, lz: 0, hx: 0.37, hy: 2.8, hz: 0.58 },
      { lx: -6.975, ly: 4.3, lz: 0, hx: 0.425, hy: 4.3, hz: 0.74 },
      { lx: -2.425, ly: 4.3, lz: 0, hx: 0.425, hy: 4.3, hz: 0.74 },
      { lx: 0.0, ly: 2.8, lz: 0, hx: 2.0, hy: 2.8, hz: 0.6 },
      { lx: 2.425, ly: 4.3, lz: 0, hx: 0.425, hy: 4.3, hz: 0.74 },
      { lx: 6.975, ly: 4.3, lz: 0, hx: 0.425, hy: 4.3, hz: 0.74 },
      { lx: 9.56, ly: 2.8, lz: 0, hx: 0.37, hy: 2.8, hz: 0.58 },
    ];
    for (const p of gatePiers) {
      const wx = MAIN_GATE.x + p.lx * cG + p.lz * sG;
      const wz = MAIN_GATE.z - p.lx * sG + p.lz * cG;
      const b = this.world.createRigidBody(
        RAPIER.RigidBodyDesc.fixed().setTranslation(wx, p.ly, wz).setRotation(gateQ)
      );
      this.world.createCollider(
        RAPIER.ColliderDesc.cuboid(p.hx, p.hy, p.hz)
          .setFriction(0.75)
          .setCollisionGroups(WORLD_GROUPS),
        b
      );
      this.proceduralGateBodies.push(b);
    }

    // Invisible walkable corridor boundary walls
    if (walkablePolygonXZ && walkablePolygonXZ.length >= 3) {
      for (let i = 0; i < walkablePolygonXZ.length; i++) {
        const [x0, z0] = walkablePolygonXZ[i];
        const [x1, z1] = walkablePolygonXZ[(i + 1) % walkablePolygonXZ.length];
        const mx = (x0 + x1) / 2;
        const mz = (z0 + z1) / 2;
        const len = Math.hypot(x1 - x0, z1 - z0);
        const angle = Math.atan2(x1 - x0, z1 - z0);
        const wallBody = this.world.createRigidBody(
          RAPIER.RigidBodyDesc.fixed()
            .setTranslation(mx, 2.5, mz)
            .setRotation(this.yawToQuat(angle))
        );
        this.world.createCollider(
          RAPIER.ColliderDesc.cuboid(0.25, 2.5, len / 2).setCollisionGroups(WORLD_GROUPS),
          wallBody
        );
      }
    }
  }

  /** Remove procedural monument colliders once mural-structure.glb COL_* colliders take over */
  clearProceduralMonumentColliders(): void {
    if (!this.world) return;
    for (const b of this.proceduralMonumentBodies) this.world.removeRigidBody(b);
    this.proceduralMonumentBodies.length = 0;
  }

  /** Remove procedural Main Gate colliders once main-gate.glb COL_* colliders take over */
  clearProceduralGateColliders(): void {
    if (!this.world) return;
    for (const b of this.proceduralGateBodies) this.world.removeRigidBody(b);
    this.proceduralGateBodies.length = 0;
  }

  /** Dynamically register fixed box colliders extracted from loaded GLB COL_* meshes */
  addFixedBoxCollider(
    center: [number, number, number],
    halfExtents: [number, number, number],
    yaw: number,
    friction = 0.78,
    restitution = 0.16,
    collisionGroups = WORLD_GROUPS
  ): void {
    if (!this.world) return;
    const body = this.world.createRigidBody(
      RAPIER.RigidBodyDesc.fixed()
        .setTranslation(center[0], center[1], center[2])
        .setRotation(this.yawToQuat(yaw))
    );
    this.world.createCollider(
      RAPIER.ColliderDesc.cuboid(halfExtents[0], halfExtents[1], halfExtents[2])
        .setFriction(friction)
        .setRestitution(restitution)
        .setCollisionGroups(collisionGroups),
      body
    );
  }

  /**
   * Add a smooth invisible wedge ramp exclusively for the excavator crawler (EXCAVATOR_RAMP_GROUPS)
   * spanning the 3 low front mural stairs (y = 0 -> 0.60 m) so tracks climb effortlessly up to Plinth_Tier1.
   * Hero and debris ignore this ramp and collide with the stepped LOW_STEPS_GROUPS colliders instead.
   */
  addExcavatorStairRamp(origin: { x: number; y: number; z: number }, yaw: number): void {
    if (!this.world) return;
    const hull = RAPIER.ColliderDesc.convexHull(
      new Float32Array([
        // Base rectangle (slightly wider than Step1 so angled approaches climb smoothly)
        -6.6, 0.0, -3.15,
         6.6, 0.0, -3.15,
         6.6, 0.0,  4.55,
        -6.6, 0.0,  4.55,
        // Flat Step3-level apron leading straight into Plinth_Tier1 (z = 1.78, y = 0.60)
        -5.5, 0.60, -2.25,
         5.5, 0.60, -2.25,
         5.5, 0.60,  3.45,
        -5.5, 0.60,  3.45,
      ])
    );
    if (!hull) return;
    const body = this.world.createRigidBody(
      RAPIER.RigidBodyDesc.fixed()
        .setTranslation(origin.x, origin.y, origin.z)
        .setRotation(this.yawToQuat(yaw))
    );
    this.world.createCollider(
      hull.setFriction(1.2).setRestitution(0.0).setCollisionGroups(EXCAVATOR_RAMP_GROUPS),
      body
    );
  }

  private yawToQuat(yaw: number): { x: number; y: number; z: number; w: number } {
    return { x: 0, y: Math.sin(yaw / 2), z: 0, w: Math.cos(yaw / 2) };
  }

  /**
   * Create (or rebuild) one fixed Rapier body with cols*rows child cuboid colliders
   * matching the mural clusterCounts grid (row 0 = bottom, col 0 = -portraitW/2).
   */
  setMuralWallGrid(
    origin: { x: number; y: number; z: number },
    yaw: number,
    cols: number,
    rows: number,
    portraitW: number,
    portraitH: number,
    halfDepth: number
  ): void {
    if (!this.world) return;
    this.disposeMuralWallGrid();

    const body = this.world.createRigidBody(
      RAPIER.RigidBodyDesc.fixed()
        .setTranslation(origin.x, origin.y, origin.z)
        .setRotation(this.yawToQuat(yaw))
    );
    const cellW = portraitW / cols;
    const cellH = portraitH / rows;
    const total = cols * rows;
    const colliders: RAPIER.Collider[] = new Array(total);

    for (let ci = 0; ci < total; ci++) {
      const col = ci % cols;
      const row = Math.floor(ci / cols);
      const lx = (col + 0.5) * cellW - portraitW * 0.5;
      const ly = (row + 0.5) * cellH;
      const desc = RAPIER.ColliderDesc.cuboid(cellW * 0.5, cellH * 0.5, halfDepth)
        .setTranslation(lx, ly, 0)
        .setCollisionGroups(MURAL_WALL_GROUPS)
        .setFriction(0.6)
        .setRestitution(0);
      colliders[ci] = this.world.createCollider(desc, body);
    }

    this.muralWallBody = body;
    this.muralWallColliders = colliders;
  }

  setMuralWallCellEnabled(ci: number, enabled: boolean): void {
    this.muralWallColliders[ci]?.setEnabled(enabled);
  }

  resetMuralWallGrid(clusterCounts: ArrayLike<number>): void {
    for (let ci = 0; ci < this.muralWallColliders.length; ci++) {
      this.setMuralWallCellEnabled(ci, (clusterCounts[ci] ?? 0) > 0);
    }
  }

  disposeMuralWallGrid(): void {
    if (this.muralWallBody && this.world) {
      this.world.removeRigidBody(this.muralWallBody);
    }
    this.muralWallBody = null;
    this.muralWallColliders = [];
  }

  private isEligibleToFreeze(rec: DynamicChunkRecord): 'sleeping' | 'slow20' | null {
    if (!rec.body.isDynamic() || rec.blockIdx === this.heldBlockIdx || rec.thrown) return null;
    if (rec.body.isSleeping()) return 'sleeping';
    if (rec.slowFrames >= FREEZE_SLOW_FRAMES) return 'slow20';
    return null;
  }

  private buildDebrisColliderDesc(
    halfExtents: { x: number; y: number; z: number },
    massKg: number,
    hullVertices?: Float32Array
  ): RAPIER.ColliderDesc {
    let colDesc: RAPIER.ColliderDesc | null = null;
    if (hullVertices && hullVertices.length >= 12) {
      colDesc = RAPIER.ColliderDesc.convexHull(hullVertices);
    }
    if (!colDesc) {
      colDesc = RAPIER.ColliderDesc.cuboid(
        Math.max(0.02, halfExtents.x),
        Math.max(0.02, halfExtents.y),
        Math.max(0.02, halfExtents.z)
      );
    }
    // Debris collides with WORLD and DEBRIS (and hero), NEVER with EXCAVATOR
    return colDesc
      .setRestitution(PHYSICS.chunkRestitution)
      .setFriction(PHYSICS.chunkFriction)
      .setMass(Math.max(0.25, massKg))
      .setCollisionGroups(DEBRIS_GROUPS)
      .setActiveEvents(RAPIER.ActiveEvents.CONTACT_FORCE_EVENTS)
      .setContactForceEventThreshold(45.0);
  }

  /** Remove a body cleanly without invoking the grid despawn listener (used for fracture/split) */
  removeBody(blockIdx: number): void {
    const rec = this.dynamicChunks.get(blockIdx);
    if (!rec || !this.world) return;
    for (const c of rec.colliders) {
      this.colliderToBlock.delete(c.handle);
    }
    this.world.removeRigidBody(rec.body);
    this.dynamicChunks.delete(blockIdx);
    const ai = this.activeQueue.indexOf(blockIdx);
    if (ai >= 0) this.activeQueue.splice(ai, 1);
    const si = this.settledQueue.indexOf(blockIdx);
    if (si >= 0) this.settledQueue.splice(si, 1);
    if (this.heldBlockIdx === blockIdx) this.heldBlockIdx = null;
  }

  private despawnChunk(blockIdx: number): void {
    if (!this.dynamicChunks.has(blockIdx) || !this.world) return;
    this.removeBody(blockIdx);
    this.onChunkDespawned?.(blockIdx);
  }

  /**
   * Safe freeze budget:
   * - Only freeze chunks that are sleeping OR moving < 0.4 m/s for 20 consecutive frames.
   *   No height restriction: chunks resting on the plinth or steps are legitimately settled.
   * - In persistentFrozenRubble mode (Voronoi pack), settled rubble stays visible as Fixed
   *   and wakeable via pickChunk()/grabChunk() without despawning/vanishing.
   * - In legacy grid mode, beyond 1.5x maxActiveDynamicChunks, despawn the oldest settled chunk.
   * - Note: frozen bricks keep DEBRIS collision groups and are intentionally ghosted by the
   *   excavator tracks (EXCAVATOR -> WORLD only) so packed rubble seams never stall the crawler.
   */
  private enforceActiveBudget(forSpawn = false): void {
    const softCap = this.maxActiveDynamicChunks;
    const hardCap = Math.floor(softCap * 1.5);
    const freezeTarget = forSpawn ? softCap - 1 : softCap;

    // 1. Freeze eligible settled chunks oldest-first until dynamic count <= freezeTarget
    for (let i = 0; i < this.activeQueue.length && this.activeQueue.length > freezeTarget; ) {
      const idx = this.activeQueue[i];
      const rec = this.dynamicChunks.get(idx);
      if (!rec || !rec.body.isDynamic()) {
        this.activeQueue.splice(i, 1);
        continue;
      }
      const reason = this.isEligibleToFreeze(rec);
      if (reason) {
        const lv = rec.body.linvel();
        const speed = Math.hypot(lv.x, lv.y, lv.z);
        const y = rec.body.translation().y;
        rec.body.setBodyType(RAPIER.RigidBodyType.Fixed, true);
        rec.thrown = false;
        this.activeQueue.splice(i, 1);
        this.settledQueue.push(idx);
        this.freezeLog.push({
          blockIdx: idx,
          speed: +speed.toFixed(4),
          y: +y.toFixed(3),
          reason,
        });
        if (this.freezeLog.length > 512) this.freezeLog.shift();
      } else {
        i++;
      }
    }

    // 2. Legacy grid hard cap despawn (Voronoi mode keeps frozen rubble persistent instead of despawning)
    if (!this.persistentFrozenRubble && forSpawn && this.activeQueue.length >= hardCap) {
      if (this.settledQueue.length > 0) {
        this.despawnChunk(this.settledQueue[0]);
      }
      while (this.activeQueue.length >= hardCap) {
        const victimIdx = this.activeQueue.find((id) => id !== this.heldBlockIdx);
        if (victimIdx === undefined) break;
        this.despawnChunk(victimIdx);
      }
    }
  }

  /**
   * Push dynamic chunks caught inside the excavator track footprint (3.4 x 4.8 m, relative y < baseY + 1.1)
   * outward and forward (including tangential pivot-turn impulses when turning in place).
   * Frozen bricks are intentionally ghosted by the tracks (EXCAVATOR ignores DEBRIS).
   */
  pushChunksInFootprint(
    center: { x: number; y?: number; z: number },
    yaw: number,
    halfW: number,
    halfL: number,
    vel: { x: number; z: number },
    turnRate = 0
  ): number {
    const speed = Math.hypot(vel.x, vel.z);
    const hasLinear = speed >= 0.05;
    const hasTurn = Math.abs(turnRate) >= 0.05;
    if (!hasLinear && !hasTurn) return 0;

    const c = Math.cos(yaw);
    const s = Math.sin(yaw);
    const fx = hasLinear ? vel.x / speed : 0;
    const fz = hasLinear ? vel.z / speed : 0;
    const maxChunkY = (center.y ?? 0) + 1.1;
    let pushed = 0;

    for (const rec of this.dynamicChunks.values()) {
      if (rec.blockIdx === this.heldBlockIdx || !rec.body.isDynamic()) continue;
      const p = rec.body.translation();
      if (p.y >= maxChunkY) continue;

      const dx = p.x - center.x;
      const dz = p.z - center.z;
      const lx = dx * c - dz * s;
      const lz = dx * s + dz * c;
      if (Math.abs(lx) > halfW || Math.abs(lz) > halfL) continue;

      const sideSign = lx >= 0 ? 1 : -1;
      const rx = c * sideSign;
      const rz = -s * sideSign;

      // Tangential velocity induced by pivot rotation around excavator center
      let tx = 0;
      let tz = 0;
      let tangSpeed = 0;
      if (hasTurn) {
        const vxTurn = dz * turnRate;
        const vzTurn = -dx * turnRate;
        tangSpeed = Math.hypot(vxTurn, vzTurn);
        if (tangSpeed > 1e-4) {
          tx = vxTurn / tangSpeed;
          tz = vzTurn / tangSpeed;
        }
      }

      const effSpeed = Math.max(speed, tangSpeed * 0.7);
      const pushScale = rec.massKg * Math.min(3.5, 1.4 + effSpeed * 0.65);

      rec.body.wakeUp();
      rec.slowFrames = 0;
      rec.body.applyImpulse(
        {
          x: (rx * 0.8 + fx * 0.55 + tx * 0.6) * pushScale,
          y: rec.massKg * (0.45 + Math.random() * 0.35),
          z: (rz * 0.8 + fz * 0.55 + tz * 0.6) * pushScale,
        },
        true
      );
      pushed++;
    }
    return pushed;
  }

  getChunkStats(): { dynamic: number; fixed: number; total: number; freezeCount: number } {
    let dynamic = 0;
    let fixed = 0;
    for (const rec of this.dynamicChunks.values()) {
      if (rec.body.isDynamic()) dynamic++;
      else fixed++;
    }
    return {
      dynamic,
      fixed,
      total: this.dynamicChunks.size,
      freezeCount: this.freezeLog.length,
    };
  }

  getBodyStats(): {
    dynamic: number;
    fixed: number;
    total: number;
    compounds: number;
    subChunks: number;
    freezeCount: number;
  } {
    let dynamic = 0;
    let fixed = 0;
    let compounds = 0;
    let subChunks = 0;
    for (const rec of this.dynamicChunks.values()) {
      if (rec.body.isDynamic()) dynamic++;
      else fixed++;
      if (rec.kind === 'compound') compounds++;
      if (rec.kind === 'subchunk') subChunks++;
    }
    return {
      dynamic,
      fixed,
      total: this.dynamicChunks.size,
      compounds,
      subChunks,
      freezeCount: this.freezeLog.length,
    };
  }

  spawnDynamicChunk(
    blockIdx: number,
    pos: { x: number; y: number; z: number },
    quat: { x: number; y: number; z: number; w: number },
    halfExtents: { x: number; y: number; z: number },
    impulse: { x: number; y: number; z: number },
    angVel: { x: number; y: number; z: number },
    opts?: {
      hullVertices?: Float32Array;
      massKg?: number;
      kind?: ChunkBodyKind;
      linvel?: { x: number; y: number; z: number };
      skipBudget?: boolean;
    }
  ): boolean {
    if (!this.world || this.dynamicChunks.has(blockIdx)) return false;

    if (!opts?.skipBudget) this.enforceActiveBudget(true);

    const massKg = opts?.massKg ?? PHYSICS.chunkMass;
    const bodyDesc = RAPIER.RigidBodyDesc.dynamic()
      .setTranslation(pos.x, pos.y, pos.z)
      .setRotation({ x: quat.x, y: quat.y, z: quat.z, w: quat.w })
      .setLinearDamping(0.18)
      .setAngularDamping(0.42)
      .setCanSleep(true);
    const body = this.world.createRigidBody(bodyDesc);

    const colDesc = this.buildDebrisColliderDesc(halfExtents, massKg, opts?.hullVertices);
    const collider = this.world.createCollider(colDesc, body);

    if (opts?.linvel) body.setLinvel(opts.linvel, true);
    if (impulse.x !== 0 || impulse.y !== 0 || impulse.z !== 0) {
      body.applyImpulse(impulse, true);
    }
    body.setAngvel(angVel, true);

    const lv0 = body.linvel();
    this.dynamicChunks.set(blockIdx, {
      blockIdx,
      kind: opts?.kind ?? 'block',
      massKg,
      body,
      collider,
      colliders: [collider],
      thrown: false,
      thrownAge: 0,
      lastImpactAt: 0,
      slowFrames: 0,
      prevSpeed: Math.hypot(lv0.x, lv0.y, lv0.z),
    });
    this.colliderToBlock.set(collider.handle, blockIdx);
    this.activeQueue.push(blockIdx);
    return true;
  }

  /**
   * Spawn a bonded multi-shard cluster as one dynamic RigidBody with compound convexHull colliders.
   * Split into individual shard bodies via `splitCompound(clusterId)` on first high-impulse contact.
   */
  spawnCompoundCluster(
    clusterId: number,
    parts: CompoundShardPart[],
    center: { x: number; y: number; z: number },
    quat: { x: number; y: number; z: number; w: number },
    impulse: { x: number; y: number; z: number },
    angVel: { x: number; y: number; z: number }
  ): boolean {
    if (!this.world || parts.length === 0 || this.dynamicChunks.has(clusterId)) return false;

    this.enforceActiveBudget(true);

    const bodyDesc = RAPIER.RigidBodyDesc.dynamic()
      .setTranslation(center.x, center.y, center.z)
      .setRotation({ x: quat.x, y: quat.y, z: quat.z, w: quat.w })
      .setLinearDamping(0.16)
      .setAngularDamping(0.38)
      .setCanSleep(true);
    const body = this.world.createRigidBody(bodyDesc);

    const colliders: RAPIER.Collider[] = [];
    let totalMass = 0;
    for (const part of parts) {
      const colDesc = this.buildDebrisColliderDesc(part.halfExtents, part.massKg, part.hullVertices)
        .setTranslation(part.localPos.x, part.localPos.y, part.localPos.z);
      const col = this.world.createCollider(colDesc, body);
      colliders.push(col);
      this.colliderToBlock.set(col.handle, clusterId);
      totalMass += Math.max(0.25, part.massKg);
    }

    body.applyImpulse(impulse, true);
    body.setAngvel(angVel, true);

    const lv0 = body.linvel();
    this.dynamicChunks.set(clusterId, {
      blockIdx: clusterId,
      kind: 'compound',
      massKg: totalMass,
      body,
      collider: colliders[0],
      colliders,
      thrown: false,
      thrownAge: 0,
      lastImpactAt: 0,
      slowFrames: 0,
      prevSpeed: Math.hypot(lv0.x, lv0.y, lv0.z),
      compoundParts: parts,
    });
    this.activeQueue.push(clusterId);
    return true;
  }

  /**
   * Break a compound cluster body into individual dynamic shard bodies inheriting its pose & velocity.
   * Returns spawned shard descriptors so the visual layer swaps the compound group for shard meshes.
   */
  splitCompound(
    clusterId: number,
    scatterSpeed = 1.65
  ): Array<{
    shardId: number;
    pos: { x: number; y: number; z: number };
    quat: { x: number; y: number; z: number; w: number };
  }> {
    const rec = this.dynamicChunks.get(clusterId);
    if (!rec || rec.kind !== 'compound' || !rec.compoundParts || !this.world) return [];

    const cPos = rec.body.translation();
    const cRot = rec.body.rotation();
    const cVel = rec.body.linvel();
    const cAng = rec.body.angvel();
    const parts = rec.compoundParts;
    const wasHeld = this.heldBlockIdx === clusterId;

    this.removeBody(clusterId);
    if (wasHeld) this.heldBlockIdx = null;

    // Rotate localPos by quaternion cRot without extra allocation
    const qx = cRot.x, qy = cRot.y, qz = cRot.z, qw = cRot.w;
    const out: Array<{
      shardId: number;
      pos: { x: number; y: number; z: number };
      quat: { x: number; y: number; z: number; w: number };
    }> = [];

    for (const part of parts) {
      const lx = part.localPos.x, ly = part.localPos.y, lz = part.localPos.z;
      const ix = qw * lx + qy * lz - qz * ly;
      const iy = qw * ly + qz * lx - qx * lz;
      const iz = qw * lz + qx * ly - qy * lx;
      const iw = -qx * lx - qy * ly - qz * lz;
      const rx = ix * qw + iw * -qx + iy * -qz - iz * -qy;
      const ry = iy * qw + iw * -qy + iz * -qx - ix * -qz;
      const rz = iz * qw + iw * -qz + ix * -qy - iy * -qx;

      const worldPos = { x: cPos.x + rx, y: cPos.y + ry, z: cPos.z + rz };
      const rLen = Math.hypot(rx, ry, rz) || 1;
      const sMult = scatterSpeed * (0.6 + Math.random() * 0.75);
      const linvel = {
        x: cVel.x * 0.65 + (rx / rLen) * sMult + (Math.random() - 0.5) * 0.9,
        y: Math.max(0.6, Math.abs(cVel.y) * 0.35 + 0.55 + Math.random() * 1.1),
        z: cVel.z * 0.65 + (rz / rLen) * sMult + (Math.random() - 0.5) * 0.9,
      };
      const angvel = {
        x: cAng.x + (Math.random() - 0.5) * 5.0,
        y: cAng.y + (Math.random() - 0.5) * 5.0,
        z: cAng.z + (Math.random() - 0.5) * 5.0,
      };

      const ok = this.spawnDynamicChunk(
        part.shardId,
        worldPos,
        { x: qx, y: qy, z: qz, w: qw },
        part.halfExtents,
        { x: 0, y: 0, z: 0 },
        angvel,
        {
          hullVertices: part.hullVertices,
          massKg: part.massKg,
          kind: 'shard',
          linvel,
        }
      );
      if (ok) {
        out.push({ shardId: part.shardId, pos: worldPos, quat: { x: qx, y: qy, z: qz, w: qw } });
      }
    }
    return out;
  }

  /** Raycast to find a grabbable rubble chunk within reach (reactivates frozen chunks if grabbed) */
  pickChunk(
    origin: { x: number; y: number; z: number },
    dir: { x: number; y: number; z: number },
    maxDist = 6.5
  ): number | null {
    if (!this.world) return null;
    const ray = new RAPIER.Ray(origin, dir);
    const hit = this.world.castRay(
      ray,
      maxDist,
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      (col) => this.colliderToBlock.has(col.handle)
    );
    if (!hit) return null;
    const blockIdx = this.colliderToBlock.get(hit.collider.handle);
    return blockIdx ?? null;
  }

  /** Grab a chunk and prepare it for damped physics carrying */
  grabChunk(blockIdx: number): boolean {
    const rec = this.dynamicChunks.get(blockIdx);
    if (!rec) return false;
    if (!rec.body.isDynamic()) {
      this.enforceActiveBudget(true);
      rec.body.setBodyType(RAPIER.RigidBodyType.Dynamic, true);
      const si = this.settledQueue.indexOf(blockIdx);
      if (si >= 0) this.settledQueue.splice(si, 1);
      if (!this.activeQueue.includes(blockIdx)) this.activeQueue.push(blockIdx);
    }
    rec.thrown = false;
    rec.thrownAge = 0;
    rec.slowFrames = 0;
    rec.body.wakeUp();
    rec.body.setGravityScale(0, true);
    rec.body.setLinearDamping(6.0);
    rec.body.setAngularDamping(6.0);
    this.heldBlockIdx = blockIdx;
    return true;
  }

  /** Smoothly pull held chunk toward the hold anchor using damped PD velocity */
  holdChunk(blockIdx: number, target: { x: number; y: number; z: number }): boolean {
    const rec = this.dynamicChunks.get(blockIdx);
    if (!rec) return false;
    const p = rec.body.translation();
    const dx = target.x - p.x;
    const dy = target.y - p.y;
    const dz = target.z - p.z;
    const dist = Math.hypot(dx, dy, dz);
    if (dist > 6.0) {
      this.releaseChunk(blockIdx);
      return false;
    }
    const gain = 14.0;
    const maxSpd = 24.0;
    let vx = dx * gain;
    let vy = dy * gain;
    let vz = dz * gain;
    const spd = Math.hypot(vx, vy, vz);
    if (spd > maxSpd) {
      const s = maxSpd / spd;
      vx *= s;
      vy *= s;
      vz *= s;
    }
    rec.body.setLinvel({ x: vx, y: vy, z: vz }, true);
    rec.body.setAngvel({ x: 0, y: 0, z: 0 }, true);
    return true;
  }

  /** Drop or throw the currently held chunk */
  releaseChunk(
    blockIdx: number,
    throwVelocity?: { x: number; y: number; z: number }
  ): void {
    const rec = this.dynamicChunks.get(blockIdx);
    if (!rec) {
      if (this.heldBlockIdx === blockIdx) this.heldBlockIdx = null;
      return;
    }
    rec.body.setGravityScale(1.0, true);
    rec.body.setLinearDamping(0.18);
    rec.body.setAngularDamping(0.42);
    rec.slowFrames = 0;
    rec.body.wakeUp();
    if (throwVelocity) {
      rec.body.setLinvel(throwVelocity, true);
      rec.body.setAngvel(
        {
          x: (Math.random() - 0.5) * 14,
          y: (Math.random() - 0.5) * 10,
          z: (Math.random() - 0.5) * 14,
        },
        true
      );
      rec.thrown = true;
      rec.thrownAge = 0;
      rec.body.enableCcd(true);
    } else {
      rec.thrown = false;
    }
    if (this.heldBlockIdx === blockIdx) this.heldBlockIdx = null;
  }

  getHeldBlockIdx(): number | null {
    return this.heldBlockIdx;
  }

  clearAllChunks(): void {
    if (this.world) {
      for (const { body } of this.dynamicChunks.values()) {
        this.world.removeRigidBody(body);
      }
    }
    this.dynamicChunks.clear();
    this.colliderToBlock.clear();
    this.activeQueue.length = 0;
    this.settledQueue.length = 0;
    this.freezeLog.length = 0;
    this.heldBlockIdx = null;
  }

  step(dt: number): PhysicsImpactEvent[] {
    const impacts: PhysicsImpactEvent[] = [];
    if (!this.world || !this.eventQueue) return impacts;

    const now = performance.now();
    // Capture pre-step speed so contact force events see the true impact speed
    for (const rec of this.dynamicChunks.values()) {
      if (!rec.body.isDynamic() || rec.body.isSleeping()) {
        rec.prevSpeed = 0;
        continue;
      }
      const lv = rec.body.linvel();
      rec.prevSpeed = Math.hypot(lv.x, lv.y, lv.z);
    }

    this.world.step(this.eventQueue);

    // Update per-chunk slow-frame counter (used by safe freeze) & thrown timeout
    for (const rec of this.dynamicChunks.values()) {
      if (!rec.body.isDynamic()) continue;
      if (rec.body.isSleeping()) {
        rec.slowFrames = Math.max(rec.slowFrames, FREEZE_SLOW_FRAMES);
        continue;
      }
      const lv = rec.body.linvel();
      const spd = Math.hypot(lv.x, lv.y, lv.z);
      if (spd < FREEZE_SPEED_THRESHOLD && rec.blockIdx !== this.heldBlockIdx) {
        rec.slowFrames++;
      } else {
        rec.slowFrames = 0;
      }
      if (rec.thrown) {
        rec.thrownAge += dt;
        if (rec.thrownAge > 3.2 || spd < 2.2) {
          rec.thrown = false;
          rec.body.enableCcd(false);
        }
      }
    }

    // Drain eligible settled chunks whenever over soft budget
    if (this.activeQueue.length >= this.maxActiveDynamicChunks) {
      this.enforceActiveBudget(false);
    }

    // Drain Rapier contact force events for impact-scaled audio, dust puffs, splits & fracture
    this.eventQueue.drainContactForceEvents((ev) => {
      const mag = ev.totalForceMagnitude();
      if (mag < 38.0) return;

      const b1 = this.colliderToBlock.get(ev.collider1());
      const b2 = this.colliderToBlock.get(ev.collider2());
      const blockIdx = b1 ?? b2;
      if (blockIdx === undefined) return;
      if (blockIdx === this.heldBlockIdx) return;

      const rec = this.dynamicChunks.get(blockIdx);
      if (!rec || now - rec.lastImpactAt < 90) return;
      rec.lastImpactAt = now;

      const t = rec.body.translation();
      const lv = rec.body.linvel();
      const curSpd = Math.hypot(lv.x, lv.y, lv.z);
      impacts.push({
        blockIdx,
        kind: rec.kind,
        magnitude: mag,
        speed: Math.max(curSpd, rec.prevSpeed),
        massKg: rec.massKg,
        hitWorld: b1 === undefined || b2 === undefined,
        pos: { x: t.x, y: t.y, z: t.z },
        vel: { x: lv.x, y: lv.y, z: lv.z },
        thrown: rec.thrown,
      });
    });

    return impacts;
  }
}
