import RAPIER from '@dimforge/rapier3d-compat';
import { MAIN_GATE, MURAL, PHYSICS } from '../config';
import type { MonumentBoxCollider } from '../world/muralMonument';

export interface DynamicChunkRecord {
  blockIdx: number;
  body: RAPIER.RigidBody;
  collider: RAPIER.Collider;
  thrown: boolean;
  thrownAge: number;
  lastImpactAt: number;
}

export interface PhysicsImpactEvent {
  blockIdx: number;
  magnitude: number;
  pos: { x: number; y: number; z: number };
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

export class RapierPhysicsWorld {
  public readonly rapier = RAPIER;
  public world: RAPIER.World | null = null;
  public eventQueue: RAPIER.EventQueue | null = null;
  public readonly dynamicChunks = new Map<number, DynamicChunkRecord>();
  private readonly colliderToBlock = new Map<number, number>();
  private readonly activeQueue: number[] = [];
  private readonly proceduralMonumentBodies: RAPIER.RigidBody[] = [];
  private readonly proceduralGateBodies: RAPIER.RigidBody[] = [];
  private heldBlockIdx: number | null = null;

  async init(
    walkablePolygonXZ: [number, number][] | undefined,
    monumentColliders: MonumentBoxCollider[] = []
  ): Promise<void> {
    await RAPIER.init();
    this.world = new RAPIER.World({ x: 0, y: PHYSICS.gravity, z: 0 });
    this.eventQueue = new RAPIER.EventQueue(true);

    // Ground plane collider
    const groundDesc = RAPIER.RigidBodyDesc.fixed().setTranslation(280, -0.5, -60);
    const groundBody = this.world.createRigidBody(groundDesc);
    this.world.createCollider(
      RAPIER.ColliderDesc.cuboid(300, 0.5, 300).setFriction(0.86).setRestitution(0.12),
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
            .setRestitution(0.18),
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
        RAPIER.ColliderDesc.cuboid(4.5, (MURAL.stepH + MURAL.plinthH) / 2, 2.3).setFriction(0.8),
        plinthBody
      );
      this.proceduralMonumentBodies.push(plinthBody);
    }

    // Main Gate pier/pavilion fixed colliders so thrown rubble bounces off real arches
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
      this.world.createCollider(RAPIER.ColliderDesc.cuboid(p.hx, p.hy, p.hz).setFriction(0.75), b);
      this.proceduralGateBodies.push(b);
    }

    // Invisible walkable corridor boundary walls (walking limited, whole campus viewable)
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
        this.world.createCollider(RAPIER.ColliderDesc.cuboid(0.25, 2.5, len / 2), wallBody);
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
    restitution = 0.16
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
        .setRestitution(restitution),
      body
    );
  }

  private yawToQuat(yaw: number): { x: number; y: number; z: number; w: number } {
    return { x: 0, y: Math.sin(yaw / 2), z: 0, w: Math.cos(yaw / 2) };
  }

  private enforceActiveBudget(): void {
    while (this.activeQueue.length >= PHYSICS.maxActiveDynamicChunks) {
      const oldestIdx = this.activeQueue.shift();
      if (oldestIdx === undefined) break;
      if (oldestIdx === this.heldBlockIdx) {
        this.activeQueue.push(oldestIdx);
        continue;
      }
      const rec = this.dynamicChunks.get(oldestIdx);
      if (rec && rec.body.isDynamic()) {
        rec.body.setBodyType(RAPIER.RigidBodyType.Fixed, true);
      }
    }
  }

  spawnDynamicChunk(
    blockIdx: number,
    pos: { x: number; y: number; z: number },
    quat: { x: number; y: number; z: number; w: number },
    halfExtents: { x: number; y: number; z: number },
    impulse: { x: number; y: number; z: number },
    angVel: { x: number; y: number; z: number }
  ): void {
    if (!this.world || this.dynamicChunks.has(blockIdx)) return;

    this.enforceActiveBudget();

    const bodyDesc = RAPIER.RigidBodyDesc.dynamic()
      .setTranslation(pos.x, pos.y, pos.z)
      .setRotation({ x: quat.x, y: quat.y, z: quat.z, w: quat.w })
      .setLinearDamping(0.18)
      .setAngularDamping(0.42)
      .setCanSleep(true);
    const body = this.world.createRigidBody(bodyDesc);

    // Real concrete block mass (~18 kg) so impulses tumble naturally and rubble piles solidly at the base
    const colDesc = RAPIER.ColliderDesc.cuboid(halfExtents.x, halfExtents.y, halfExtents.z)
      .setRestitution(PHYSICS.chunkRestitution)
      .setFriction(PHYSICS.chunkFriction)
      .setMass(PHYSICS.chunkMass)
      .setActiveEvents(RAPIER.ActiveEvents.CONTACT_FORCE_EVENTS)
      .setContactForceEventThreshold(45.0);
    const collider = this.world.createCollider(colDesc, body);

    body.applyImpulse(impulse, true);
    body.setAngvel(angVel, true);

    this.dynamicChunks.set(blockIdx, {
      blockIdx,
      body,
      collider,
      thrown: false,
      thrownAge: 0,
      lastImpactAt: 0,
    });
    this.colliderToBlock.set(collider.handle, blockIdx);
    this.activeQueue.push(blockIdx);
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
      this.enforceActiveBudget();
      rec.body.setBodyType(RAPIER.RigidBodyType.Dynamic, true);
      this.activeQueue.push(blockIdx);
    }
    rec.thrown = false;
    rec.thrownAge = 0;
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
    this.heldBlockIdx = null;
  }

  step(dt: number): PhysicsImpactEvent[] {
    const impacts: PhysicsImpactEvent[] = [];
    if (!this.world || !this.eventQueue) return impacts;

    const now = performance.now();
    this.world.step(this.eventQueue);

    // Track active thrown projectiles timeout
    for (const rec of this.dynamicChunks.values()) {
      if (rec.thrown) {
        rec.thrownAge += dt;
        const lv = rec.body.linvel();
        if (rec.thrownAge > 3.2 || Math.hypot(lv.x, lv.y, lv.z) < 2.2) {
          rec.thrown = false;
          rec.body.enableCcd(false);
        }
      }
    }

    // Drain Rapier contact force events for impact-scaled audio & dust puffs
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
      impacts.push({
        blockIdx,
        magnitude: mag,
        pos: { x: t.x, y: t.y, z: t.z },
        thrown: rec.thrown,
      });
    });

    return impacts;
  }
}
