// @ts-nocheck -- ported from iu-mural-demolition starter JS; types TODO
import RAPIER from '@dimforge/rapier3d-compat';
import { MURAL, PHYSICS } from '../config';

export class RapierPhysicsWorld {
  constructor() {
    this.world = null;
    this.dynamicChunks = new Map(); // blockIdx -> { body, collider, age }
    this.activeQueue = [];
  }

  async init(walkablePolygonXZ) {
    await RAPIER.init();
    this.world = new RAPIER.World({ x: 0, y: PHYSICS.gravity, z: 0 });

    // Ground plane collider
    const groundDesc = RAPIER.RigidBodyDesc.fixed().setTranslation(280, -0.5, -60);
    const groundBody = this.world.createRigidBody(groundDesc);
    this.world.createCollider(RAPIER.ColliderDesc.cuboid(250, 0.5, 250).setFriction(0.85), groundBody);

    // Mural stepped plinth colliders (anchored to OSM way/1317423289)
    const plinthBody = this.world.createRigidBody(
      RAPIER.RigidBodyDesc.fixed()
        .setTranslation(MURAL.centerX, (MURAL.stepH + MURAL.plinthH) / 2, MURAL.centerZ)
        .setRotation(this.yawToQuat(MURAL.yaw))
    );
    this.world.createCollider(
      RAPIER.ColliderDesc.cuboid(4.5, (MURAL.stepH + MURAL.plinthH) / 2, 2.3).setFriction(0.8),
      plinthBody
    );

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

  yawToQuat(yaw) {
    return { x: 0, y: Math.sin(yaw / 2), z: 0, w: Math.cos(yaw / 2) };
  }

  spawnDynamicChunk(blockIdx, pos, quat, halfExtents, impulse, angVel) {
    if (this.dynamicChunks.has(blockIdx)) return;

    // Enforce 60 FPS active body budget by freezing oldest settled chunks
    while (this.activeQueue.length >= PHYSICS.maxActiveDynamicChunks) {
      const oldestIdx = this.activeQueue.shift();
      const rec = this.dynamicChunks.get(oldestIdx);
      if (rec && rec.body.isDynamic()) {
        rec.body.setBodyType(RAPIER.RigidBodyType.Fixed, true);
      }
    }

    const bodyDesc = RAPIER.RigidBodyDesc.dynamic()
      .setTranslation(pos.x, pos.y, pos.z)
      .setRotation({ x: quat.x, y: quat.y, z: quat.z, w: quat.w })
      .setLinearDamping(0.22)
      .setAngularDamping(0.35)
      .setCanSleep(true);
    const body = this.world.createRigidBody(bodyDesc);

    const colDesc = RAPIER.ColliderDesc.cuboid(halfExtents.x, halfExtents.y, halfExtents.z)
      .setRestitution(PHYSICS.chunkRestitution)
      .setFriction(PHYSICS.chunkFriction)
      .setDensity(2.2);
    const collider = this.world.createCollider(colDesc, body);

    body.applyImpulse(impulse, true);
    body.setAngvel(angVel, true);

    this.dynamicChunks.set(blockIdx, { body, collider });
    this.activeQueue.push(blockIdx);
  }

  clearAllChunks() {
    for (const { body } of this.dynamicChunks.values()) {
      this.world.removeRigidBody(body);
    }
    this.dynamicChunks.clear();
    this.activeQueue.length = 0;
  }

  step() {
    if (this.world) this.world.step();
  }
}
