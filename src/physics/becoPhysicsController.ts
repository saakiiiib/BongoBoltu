/**
 * becoPhysicsController.ts — TypeScript port of docs/physics-controllers/becoPhysicsController.js (v2)
 * Real-Life 20-Ton Hydraulic Crawler Excavator ("Beco") Physics Controller:
 *  - Planted kinematic tracked undercarriage (NEVER tips/falls on mural impact; clamped +/-1.8 deg rock)
 *  - Full-range live hydraulic Turret 360°, Boom -22°..+76°, Stick -95°..+48°, Bucket -65°..+90°
 *  - Swept 5-tooth rock bucket demolition using `Bucket_Tip_Socket` against live mural hitTargets
 */
import * as THREE from 'three';
import type RAPIER_NS from '@dimforge/rapier3d-compat';
import type { DemolitionSystemLike } from './heroPhysicsController';
import { EXCAV_PITCH_MAX, EXCAV_PITCH_MIN } from '../config';
import { EXCAVATOR_GROUPS } from './rapierWorld';

export interface BecoInput {
  throttle?: number;
  steer?: number;
  turretInput?: number;
  boomInput?: number;
  stickInput?: number;
  bucketInput?: number;
  aimYaw?: number;
  aimPitch?: number;
}

export interface BecoBucketImpactEvent {
  point: THREE.Vector3;
  normal: THREE.Vector3;
  impulse: number;
  attackType: string;
}

const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _box = new THREE.Box3();
const _sphere = new THREE.Sphere();

export class BecoPhysicsController {
  public readonly root: THREE.Object3D;
  public readonly body: RAPIER_NS.RigidBody;
  public readonly collider: RAPIER_NS.Collider;
  public readonly crawler: RAPIER_NS.KinematicCharacterController;
  public readonly rig: THREE.Object3D;
  public readonly bucketTipSocket: THREE.Object3D | undefined;
  public readonly turretBone: THREE.Object3D | undefined;
  public readonly boomBone: THREE.Object3D | undefined;
  public readonly stickBone: THREE.Object3D | undefined;
  public readonly bucketBone: THREE.Object3D | undefined;
  public readonly cylinderPairs: {
    barrel: THREE.Object3D | undefined;
    rod: THREE.Object3D | undefined;
    barrelRest: THREE.Quaternion;
    rodRest: THREE.Quaternion;
  }[];

  public active = false;
  public yaw: number;
  public forwardSpeed = 0;
  public turnRate = 0;
  public readonly maxSpeedMps = 2.6;
  public readonly maxTurnRad = 0.72;
  public readonly trackHalfW: number;
  public readonly trackHalfL: number;
  public readonly trackHalfH = 0.47;
  public readonly clipNames: string[];

  public chassisPitchRock = 0;
  public chassisPitchVel = 0;
  public rampPitch = 0;
  public readonly maxChassisRockRad = THREE.MathUtils.degToRad(1.8);

  public readonly hydraulics = {
    turretYaw: 0,
    boomLift: 0.12,
    stickExt: 0.0,
    bucketCurl: 0.0,
    turretRate: 0,
    boomRate: 0,
    stickRate: 0,
    bucketRate: 0,
  };

  public readonly limits = {
    boomMin: THREE.MathUtils.degToRad(-22),
    boomMax: THREE.MathUtils.degToRad(76),
    stickMin: THREE.MathUtils.degToRad(-95),
    // Stick rests folded 113.4° against Boom; +90° extends it to a 23.4° bend without hyperextending
    stickMax: THREE.MathUtils.degToRad(90),
    bucketMin: THREE.MathUtils.degToRad(-65),
    bucketMax: THREE.MathUtils.degToRad(90),
  };

  public readonly mixer: THREE.AnimationMixer;
  public readonly actions: Record<string, THREE.AnimationAction> = {};
  public currentAnim: string | null = null;

  public readonly attack = {
    active: false,
    type: null as 'wall_smash' | 'high_rip' | 'scoop' | null,
    elapsed: 0,
    duration: 1.6,
    hitCooldown: 0,
    hitsThisAttack: 0,
    prevTipPos: new THREE.Vector3(),
    hasPrevTip: false,
    effectiveMassKg: 1850.0,
  };

  public hitStopTimer = 0;
  public shakeIntensity = 0;
  public shakeOffset = new THREE.Vector3();

  private readonly _restQuats: {
    turret: THREE.Quaternion;
    boom: THREE.Quaternion;
    stick: THREE.Quaternion;
    bucket: THREE.Quaternion;
  };
  private readonly rapier: typeof RAPIER_NS;
  private readonly world: RAPIER_NS.World;
  private readonly demolitionSystem: DemolitionSystemLike | null;
  private readonly onBucketImpact: ((ev: BecoBucketImpactEvent) => void) | null;
  private readonly _qTmp = new THREE.Quaternion();
  private readonly _qParent = new THREE.Quaternion();
  private readonly _qDelta = new THREE.Quaternion();
  private readonly _pBar = new THREE.Vector3();
  private readonly _pRod = new THREE.Vector3();
  private readonly _axisX = new THREE.Vector3(1, 0, 0);
  private readonly _axisY = new THREE.Vector3(0, 1, 0);

  constructor(opts: {
    becoRoot: THREE.Object3D;
    clips?: THREE.AnimationClip[];
    rapier: typeof RAPIER_NS;
    world: RAPIER_NS.World;
    startPos?: THREE.Vector3;
    startYaw?: number;
    demolitionSystem?: DemolitionSystemLike | null;
    onBucketImpact?: ((ev: BecoBucketImpactEvent) => void) | null;
  }) {
    const startPos = opts.startPos ?? new THREE.Vector3(0, 0, 0);
    const clips = opts.clips ?? [];
    this.root = opts.becoRoot;
    this.yaw = opts.startYaw ?? 0;
    this.rapier = opts.rapier;
    this.world = opts.world;
    this.demolitionSystem = opts.demolitionSystem ?? null;
    this.onBucketImpact = opts.onBucketImpact ?? null;
    this.clipNames = clips.map((c) => c.name);

    this.rig = opts.becoRoot.getObjectByName('BecoRig') ?? opts.becoRoot;
    const meta = (this.rig.userData ?? {}) as Record<string, unknown>;
    const num = (k: string, d: number) => (typeof meta[k] === 'number' ? (meta[k] as number) : d);

    this.bucketTipSocket = opts.becoRoot.getObjectByName('Bucket_Tip_Socket');
    this.turretBone = opts.becoRoot.getObjectByName('Turret_Swing');
    this.boomBone = opts.becoRoot.getObjectByName('Boom');
    this.stickBone = opts.becoRoot.getObjectByName('Stick');
    this.bucketBone = opts.becoRoot.getObjectByName('Bucket');

    const cylNames = ['BoomCyl', 'StickCyl', 'BucketCyl'] as const;
    this.cylinderPairs = cylNames.map((base) => {
      const barrel = opts.becoRoot.getObjectByName(`${base}_Barrel`);
      const rod = opts.becoRoot.getObjectByName(`${base}_Rod`);
      return {
        barrel,
        rod,
        barrelRest: barrel ? barrel.quaternion.clone() : new THREE.Quaternion(),
        rodRest: rod ? rod.quaternion.clone() : new THREE.Quaternion(),
      };
    });

    this._restQuats = {
      turret: this.turretBone ? this.turretBone.quaternion.clone() : new THREE.Quaternion(),
      boom: this.boomBone ? this.boomBone.quaternion.clone() : new THREE.Quaternion(),
      stick: this.stickBone ? this.stickBone.quaternion.clone() : new THREE.Quaternion(),
      bucket: this.bucketBone ? this.bucketBone.quaternion.clone() : new THREE.Quaternion(),
    };

    opts.becoRoot.traverse((obj) => {
      if (obj.name && obj.name.startsWith('COL_')) {
        obj.visible = false;
        return;
      }
      if (obj instanceof THREE.Mesh) {
        obj.castShadow = true;
        obj.receiveShadow = true;
        obj.frustumCulled = false;
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
        for (const m of mats) {
          if (m instanceof THREE.MeshStandardMaterial) {
            m.envMapIntensity = Math.min(0.55, m.envMapIntensity);
            if (m.emissiveIntensity > 1.0) m.emissiveIntensity = 0.8;
          }
        }
      }
    });

    // Heavy 20.5-ton Rapier kinematic track body — NEVER tips or falls on wall impact!
    // Uses EXCAVATOR -> WORLD collision group so packed/frozen debris never stalls the crawler.
    this.trackHalfW = num('track_width_m', 2.98) * 0.5;
    this.trackHalfL = num('track_length_m', 4.45) * 0.5;

    const bodyDesc = opts.rapier.RigidBodyDesc.kinematicPositionBased()
      .setTranslation(startPos.x, startPos.y + this.trackHalfH, startPos.z)
      .setRotation({ x: 0, y: Math.sin(this.yaw * 0.5), z: 0, w: Math.cos(this.yaw * 0.5) });
    this.body = opts.world.createRigidBody(bodyDesc);
    const colDesc = opts.rapier.ColliderDesc.cuboid(this.trackHalfW, this.trackHalfH, this.trackHalfL)
      .setFriction(1.6)
      .setRestitution(0.0)
      .setCollisionGroups(EXCAVATOR_GROUPS);
    this.collider = opts.world.createCollider(colDesc, this.body);

    this.crawler = opts.world.createCharacterController(0.04);
    this.crawler.enableAutostep(0.45, 0.35, true);
    this.crawler.enableSnapToGround(0.5);
    this.crawler.setMaxSlopeClimbAngle(Math.PI * 0.30);
    this.crawler.setApplyImpulsesToDynamicBodies(true);
    this.crawler.setCharacterMass(num('mass_kg', 20500.0));

    this.root.position.set(startPos.x, startPos.y, startPos.z);
    this.root.rotation.set(0, this.yaw, 0, 'YXZ');

    this.mixer = new THREE.AnimationMixer(this.root);
    for (const clip of clips) {
      this.actions[clip.name] = this.mixer.clipAction(clip);
    }
    this.playAnim('Beco_Idle', 0.0);
  }

  playAnim(name: string, fadeSec = 0.22): void {
    if (this.currentAnim === name || !this.actions[name]) return;
    const next = this.actions[name];
    const prev = this.currentAnim ? this.actions[this.currentAnim] : null;
    next.reset().setEffectiveTimeScale(1).setEffectiveWeight(1).play();
    if (prev) prev.crossFadeTo(next, fadeSec, false);
    this.currentAnim = name;
  }

  triggerAttack(type: 'wall_smash' | 'high_rip' | 'scoop' = 'wall_smash'): boolean {
    if (this.attack.active) return false;
    const map = {
      wall_smash: 'Beco_WallSmash',
      high_rip: 'Beco_HighReachRip',
      scoop: 'Beco_ScoopRubble',
    };
    const clipName = map[type] ?? 'Beco_WallSmash';
    const act = this.actions[clipName];
    if (!act) return false;

    this.attack.active = true;
    this.attack.type = type;
    this.attack.elapsed = 0;
    this.attack.duration = act.getClip().duration;
    this.attack.hitCooldown = 0;
    this.attack.hitsThisAttack = 0;
    this.attack.hasPrevTip = false;

    act.reset();
    act.setLoop(THREE.LoopOnce, 1);
    act.clampWhenFinished = true;
    this.playAnim(clipName, 0.14);
    return true;
  }

  getExitSpot(): { x: number; z: number } {
    return {
      x: this.root.position.x + Math.cos(this.yaw) * 3.1,
      z: this.root.position.z - Math.sin(this.yaw) * 3.1,
    };
  }

  getBucketTipWorldPos(out = new THREE.Vector3()): THREE.Vector3 {
    this.root.updateMatrixWorld(true);
    if (this.bucketTipSocket) {
      return this.bucketTipSocket.getWorldPosition(out);
    }
    return out.set(
      this.root.position.x + Math.sin(this.yaw + this.hydraulics.turretYaw) * 6.0,
      this.root.position.y + 4.0 + Math.sin(this.hydraulics.boomLift) * 6.5,
      this.root.position.z + Math.cos(this.yaw + this.hydraulics.turretYaw) * 6.0
    );
  }

  update(dt: number, input: BecoInput = {}, hitTargets: THREE.Object3D[] = []): void {
    const safeDt = Math.min(dt, 0.05);

    if (this.hitStopTimer > 0) {
      this.hitStopTimer = Math.max(0, this.hitStopTimer - safeDt);
      this._updateShake(safeDt);
      // Skip BOTH mixer.update and bone overrides during hit-stop so the pose holds exactly
      // without accumulating quaternion multiplies onto a stale frame.
      return;
    }

    // Skip crawler, mixer, and 6-cylinder IK every frame while parked and completely settled
    if (
      !this.active &&
      !this.attack.active &&
      Math.abs(this.forwardSpeed) < 0.01 &&
      Math.abs(this.turnRate) < 0.01 &&
      Math.abs(this.chassisPitchRock) < 1e-4 &&
      this.hitStopTimer <= 0
    ) {
      this._updateShake(safeDt);
      return;
    }

    // Keep 45% drive/steer authority during attacks instead of freezing tracks
    const atkScale = this.attack.active ? 0.45 : 1.0;
    const throttle = THREE.MathUtils.clamp(input.throttle ?? 0, -1, 1) * atkScale;
    const steer = THREE.MathUtils.clamp(input.steer ?? 0, -1, 1) * atkScale;

    this.forwardSpeed = THREE.MathUtils.lerp(this.forwardSpeed, throttle * this.maxSpeedMps, Math.min(1, 3.2 * safeDt));
    this.turnRate = THREE.MathUtils.lerp(this.turnRate, -steer * this.maxTurnRad, Math.min(1, 3.8 * safeDt));
    this.yaw += this.turnRate * safeDt;

    const dx = Math.sin(this.yaw) * this.forwardSpeed * safeDt;
    const dz = Math.cos(this.yaw) * this.forwardSpeed * safeDt;

    this.crawler.computeColliderMovement(
      this.collider,
      { x: dx, y: -0.6 * safeDt, z: dz },
      undefined,
      EXCAVATOR_GROUPS
    );
    const move = this.crawler.computedMovement();
    const cur = this.body.translation();
    this.body.setNextKinematicTranslation({ x: cur.x + move.x, y: cur.y + move.y, z: cur.z + move.z });
    this.body.setNextKinematicRotation({
      x: 0,
      y: Math.sin(this.yaw * 0.5),
      z: 0,
      w: Math.cos(this.yaw * 0.5),
    });

    // Critically damped, strictly clamped anti-tip chassis suspension rock (+/-1.8 deg max)
    const springK = 68.0;
    const dampC = 14.5;
    this.chassisPitchVel += (-springK * this.chassisPitchRock - dampC * this.chassisPitchVel) * safeDt;
    this.chassisPitchVel = THREE.MathUtils.clamp(this.chassisPitchVel, -0.24, 0.24);
    this.chassisPitchRock = THREE.MathUtils.clamp(
      this.chassisPitchRock + this.chassisPitchVel * safeDt,
      -this.maxChassisRockRad,
      this.maxChassisRockRad
    );

    const nx = cur.x + move.x;
    const ny = cur.y + move.y;
    const nz = cur.z + move.z;

    // Sample front/rear tread ground heights so chassis visually pitches along the stair ramp
    const probeDist = Math.min(1.65, this.trackHalfL * 0.72);
    const sinY = Math.sin(this.yaw);
    const cosY = Math.cos(this.yaw);
    const probeStartY = ny + 0.8;
    const yFront = this._sampleTreadHeight(nx + sinY * probeDist, probeStartY, nz + cosY * probeDist);
    const yRear = this._sampleTreadHeight(nx - sinY * probeDist, probeStartY, nz - cosY * probeDist);
    const targetRampPitch =
      yFront !== null && yRear !== null
        ? THREE.MathUtils.clamp(-Math.atan2(yFront - yRear, probeDist * 2), -0.55, 0.55)
        : 0;
    this.rampPitch = THREE.MathUtils.lerp(this.rampPitch, targetRampPitch, 1 - Math.exp(-10 * safeDt));

    this.root.position.set(nx, ny - this.trackHalfH, nz);
    this.root.rotation.set(this.rampPitch + this.chassisPitchRock, this.yaw, 0, 'YXZ');

    this.mixer.update(safeDt);
    this._updateLiveHydraulics(safeDt, input);
    this._updateBucketSweep(safeDt, hitTargets);
    this._updateShake(safeDt);
  }

  private _sampleTreadHeight(wx: number, startY: number, wz: number): number | null {
    const ray = new this.rapier.Ray({ x: wx, y: startY, z: wz }, { x: 0, y: -1, z: 0 });
    const hit = this.world.castRay(ray, 3.0, true, undefined, EXCAVATOR_GROUPS, this.collider);
    return hit ? startY - hit.timeOfImpact : null;
  }

  private _updateLiveHydraulics(dt: number, input: BecoInput): void {
    const h = this.hydraulics;
    const lim = this.limits;

    if (typeof input.aimYaw === 'number') {
      const relYaw = input.aimYaw - this.yaw;
      const diff = Math.atan2(Math.sin(relYaw - h.turretYaw), Math.cos(relYaw - h.turretYaw));
      h.turretYaw += diff * Math.min(1, 4.2 * dt);
    } else if (input.turretInput) {
      h.turretRate = THREE.MathUtils.lerp(h.turretRate, input.turretInput * 1.15, Math.min(1, 6.0 * dt));
      h.turretYaw += h.turretRate * dt;
    } else {
      h.turretRate = THREE.MathUtils.lerp(h.turretRate, 0, Math.min(1, 8.0 * dt));
      h.turretYaw += h.turretRate * dt;
    }

    if (typeof input.aimPitch === 'number' && !input.boomInput && !input.stickInput) {
      // Verified against beco-excavator.glb FK & Rapier Step 2/3 plinth stand-off (5.505 m, y=0.44 m):
      // Negative X rotation lifts Boom to +24°, opens Stick to +90°, and tilts Bucket to +55°,
      // keeping forward reach >= 5.53 m through EXCAV_PITCH_MAX (1.0) and reaching 9.63 m height.
      const elev = THREE.MathUtils.clamp(input.aimPitch, EXCAV_PITCH_MIN, EXCAV_PITCH_MAX);
      const u = (elev - EXCAV_PITCH_MIN) / (EXCAV_PITCH_MAX - EXCAV_PITCH_MIN);
      const targetBoom = THREE.MathUtils.clamp(THREE.MathUtils.degToRad(-20 + u * 44), lim.boomMin, lim.boomMax);
      const targetStick = THREE.MathUtils.clamp(THREE.MathUtils.degToRad(-28 + u * 118), lim.stickMin, lim.stickMax);
      const targetBucket = THREE.MathUtils.clamp(THREE.MathUtils.degToRad(-20 + u * 75), lim.bucketMin, lim.bucketMax);
      const rate = Math.min(1, 5.2 * dt);
      h.boomLift = THREE.MathUtils.lerp(h.boomLift, targetBoom, rate);
      h.stickExt = THREE.MathUtils.lerp(h.stickExt, targetStick, rate);
      h.bucketCurl = THREE.MathUtils.lerp(h.bucketCurl, targetBucket, rate);
    } else {
      h.boomRate = THREE.MathUtils.lerp(h.boomRate, (input.boomInput ?? 0) * 0.95, Math.min(1, 6.0 * dt));
      h.stickRate = THREE.MathUtils.lerp(h.stickRate, (input.stickInput ?? 0) * 1.15, Math.min(1, 6.0 * dt));
      h.bucketRate = THREE.MathUtils.lerp(h.bucketRate, (input.bucketInput ?? 0) * 1.55, Math.min(1, 7.0 * dt));

      h.boomLift = THREE.MathUtils.clamp(h.boomLift + h.boomRate * dt, lim.boomMin, lim.boomMax);
      h.stickExt = THREE.MathUtils.clamp(h.stickExt + h.stickRate * dt, lim.stickMin, lim.stickMax);
      h.bucketCurl = THREE.MathUtils.clamp(h.bucketCurl + h.bucketRate * dt, lim.bucketMin, lim.bucketMax);
    }

    if (this.turretBone) {
      // Always base Turret_Swing on rest quat so attack clips never roll/pitch the cab
      this._qTmp.setFromAxisAngle(this._axisY, h.turretYaw);
      this.turretBone.quaternion.copy(this._restQuats.turret).multiply(this._qTmp);
    }

    // During an attack, modulate boom/stick/bucket with a smooth retraction envelope so the
    // animated swing crosses z = 3.835..4.10 m cleanly instead of overshooting behind the mural.
    let effBoom = h.boomLift;
    let effStick = h.stickExt;
    let effBucket = h.bucketCurl;
    if (this.attack.active) {
      const nextT = Math.min(1, (this.attack.elapsed + dt) / Math.max(0.01, this.attack.duration));
      const bell = Math.sin(THREE.MathUtils.clamp((nextT - 0.08) / 0.86, 0, 1) * Math.PI);
      const env =
        this.attack.type === 'high_rip'
          ? { b: 48, s: 46, k: 20 }
          : this.attack.type === 'scoop'
            ? { b: 8, s: 20, k: 0 }
            : { b: 32, s: 62, k: 20 };
      effBoom = THREE.MathUtils.clamp(effBoom + bell * THREE.MathUtils.degToRad(env.b), lim.boomMin, lim.boomMax);
      effStick = THREE.MathUtils.clamp(effStick - bell * THREE.MathUtils.degToRad(env.s), lim.stickMin, lim.stickMax);
      effBucket = THREE.MathUtils.clamp(effBucket - bell * THREE.MathUtils.degToRad(env.k), lim.bucketMin, lim.bucketMax);
    }

    if (this.boomBone) {
      this._qTmp.setFromAxisAngle(this._axisX, -effBoom);
      if (this.attack.active) this.boomBone.quaternion.multiply(this._qTmp);
      else this.boomBone.quaternion.copy(this._restQuats.boom).multiply(this._qTmp);
    }
    if (this.stickBone) {
      this._qTmp.setFromAxisAngle(this._axisX, -effStick);
      if (this.attack.active) this.stickBone.quaternion.multiply(this._qTmp);
      else this.stickBone.quaternion.copy(this._restQuats.stick).multiply(this._qTmp);
    }
    if (this.bucketBone) {
      this._qTmp.setFromAxisAngle(this._axisX, -effBucket);
      if (this.attack.active) this.bucketBone.quaternion.multiply(this._qTmp);
      else this.bucketBone.quaternion.copy(this._restQuats.bucket).multiply(this._qTmp);
    }

    // Keep all 3 hydraulic cylinder barrel/rod pairs coaxially aligned across every pitch & clip
    this.root.updateMatrixWorld(true);
    for (const pair of this.cylinderPairs) {
      if (!pair.barrel || !pair.rod) continue;
      pair.barrel.getWorldPosition(this._pBar);
      pair.rod.getWorldPosition(this._pRod);
      this._aimBoneYAt(pair.barrel, pair.barrelRest, this._pBar, this._pRod);
      this._aimBoneYAt(pair.rod, pair.rodRest, this._pRod, this._pBar);
    }
  }

  private _aimBoneYAt(
    bone: THREE.Object3D,
    restQuat: THREE.Quaternion,
    originWorld: THREE.Vector3,
    targetWorld: THREE.Vector3
  ): void {
    if (!bone.parent) return;
    _v2.subVectors(targetWorld, originWorld);
    if (_v2.lengthSq() < 1e-6) return;
    _v2.normalize();
    bone.parent.getWorldQuaternion(this._qParent);
    _v2.applyQuaternion(this._qParent.invert());
    _v3.copy(this._axisY).applyQuaternion(restQuat);
    this._qDelta.setFromUnitVectors(_v3, _v2);
    bone.quaternion.copy(this._qDelta).multiply(restQuat);
    bone.updateMatrixWorld(true);
  }

  private _updateBucketSweep(dt: number, hitTargets: THREE.Object3D[]): void {
    this.attack.hitCooldown = Math.max(0, this.attack.hitCooldown - dt);

    if (this.attack.active) {
      this.attack.elapsed += dt;
    }
    const t = this.attack.active ? this.attack.elapsed / Math.max(0.01, this.attack.duration) : 0.5;
    const inCannedWindow = !this.attack.active || (t >= 0.15 && t <= 0.85);

    const maxHits = this.attack.type === 'high_rip' ? 2 : 1;
    const hitCapReached = this.attack.active && this.attack.hitsThisAttack >= maxHits;

    if (this.bucketTipSocket && inCannedWindow && !hitCapReached) {
      this.root.updateMatrixWorld(true);
      const tipPos = this.bucketTipSocket.getWorldPosition(_v1);

      if (this.attack.hasPrevTip && this.attack.hitCooldown <= 0 && hitTargets.length > 0) {
        const sweep = _v2.subVectors(tipPos, this.attack.prevTipPos);
        const dist = sweep.length();
        const speedMps = dist / Math.max(dt, 0.008);

        if (dist > 0.018 && (this.attack.active || speedMps > 1.4)) {
          const ray = new THREE.Raycaster(this.attack.prevTipPos, sweep.clone().normalize(), 0, dist + 0.75);
          const hits = ray.intersectObjects(hitTargets, true);
          if (hits.length > 0) {
            this._resolveBucketImpact(
              hits[0].point.clone(),
              hits[0].face ? hits[0].face.normal.clone() : null,
              hits[0].object,
              speedMps
            );
          } else {
            _sphere.set(tipPos, 0.6);
            for (const target of hitTargets) {
              _box.setFromObject(target);
              if (_box.intersectsSphere(_sphere)) {
                this._resolveBucketImpact(tipPos.clone(), null, target, speedMps);
                break;
              }
            }
          }
        }
      }
      this.attack.prevTipPos.copy(tipPos);
      this.attack.hasPrevTip = true;
    }

    if (this.attack.active && t >= 1.0) {
      this.attack.active = false;
      // Prevent Idle crossfade recoil right after a swing from triggering a phantom extra hit
      this.attack.hitCooldown = Math.max(this.attack.hitCooldown, 0.45);
      this.playAnim('Beco_Idle', 0.24);
    }
  }

  private _resolveBucketImpact(
    point: THREE.Vector3,
    faceNormal: THREE.Vector3 | null,
    mesh: THREE.Object3D,
    speedMps: number
  ): void {
    if (this.attack.active) this.attack.hitsThisAttack++;
    this.attack.hitCooldown = 0.28;
    const clampedSpeed = THREE.MathUtils.clamp(speedMps, 4.5, 16.0);
    const impulseNs = this.attack.effectiveMassKg * clampedSpeed;

    this.hitStopTimer = 0.065;
    this.shakeIntensity = Math.min(1.0, this.shakeIntensity + 0.65);

    // Subtle heavily damped 20-ton recoil thud (NEVER tips or flips the machine!)
    this.chassisPitchVel = THREE.MathUtils.clamp(this.chassisPitchVel - 0.14, -0.24, 0.24);

    const normal = faceNormal ?? _v3.set(-Math.sin(this.yaw), 0, -Math.cos(this.yaw)).clone();
    this.demolitionSystem?.applyImpact({
      tool: 'excavator',
      point,
      normal,
      force: impulseNs,
      radius: 0.95,
      mesh,
    });

    this.onBucketImpact?.({
      point: point.clone(),
      normal,
      impulse: impulseNs,
      attackType: this.attack.type ?? 'hydraulic_manual',
    });
  }

  private _updateShake(dt: number): void {
    if (this.shakeIntensity > 0.001) {
      const s = this.shakeIntensity * 0.12;
      this.shakeOffset.set(
        (Math.random() * 2 - 1) * s,
        (Math.random() * 2 - 1) * s,
        (Math.random() * 2 - 1) * s * 0.6
      );
      this.shakeIntensity *= Math.exp(-10.0 * dt);
    } else {
      this.shakeIntensity = 0;
      this.shakeOffset.set(0, 0, 0);
    }
  }
}
