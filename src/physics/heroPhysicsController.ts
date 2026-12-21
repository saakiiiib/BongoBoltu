/**
 * heroPhysicsController.ts — TypeScript port of docs/physics-controllers/heroPhysicsController.js
 * Heavy Grounded Locomotion & Pro 2-Bone IK Hammer Impact Engine.
 * Pairs with `public/assets/models/student-hero.glb` (26 bones + Weapon_Socket) and MuralDestructionGrid.
 * Retuned gait clips use MIT-licensed motion concepts/reference from na-bey/gait-motion (see docs/THIRD_PARTY.md).
 */
import * as THREE from 'three';
import type RAPIER_NS from '@dimforge/rapier3d-compat';

import { HERO_GROUPS } from './rapierWorld';

export interface DemolitionImpact {
  tool: 'hammer' | 'breaker' | 'excavator';
  point: THREE.Vector3;
  normal: THREE.Vector3;
  force: number;
  heavy?: boolean;
  radius?: number;
  mesh?: THREE.Object3D;
}

export interface DemolitionSystemLike {
  applyImpact(impact: DemolitionImpact): void;
}

export interface HeroInput {
  moveX?: number;
  moveZ?: number;
  sprint?: boolean;
  jump?: boolean;
  cameraYaw?: number;
  aimPitch?: number;
  isDrilling?: boolean;
}

export interface HeroImpactEvent {
  point: THREE.Vector3;
  normal: THREE.Vector3;
  impulse: number;
  speedMps: number;
  heavy: boolean;
}

export interface HeroFootstepEvent {
  position: THREE.Vector3;
  speed: number;
  isRunning: boolean;
}

const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _q1 = new THREE.Quaternion();
const _tmpBox = new THREE.Box3();
const _tmpSphere = new THREE.Sphere();

export class HeroPhysicsController {
  public readonly root: THREE.Object3D;
  public readonly body: RAPIER_NS.RigidBody;
  public readonly collider: RAPIER_NS.Collider;
  public readonly charController: RAPIER_NS.KinematicCharacterController;
  public readonly rig: THREE.Object3D;
  public readonly sockets: {
    weapon: THREE.Object3D | undefined;
    handR: THREE.Object3D | undefined;
    handL: THREE.Object3D | undefined;
    back: THREE.Object3D | undefined;
  };
  public readonly bones: {
    spine: THREE.Object3D | undefined;
    chest: THREE.Object3D | undefined;
    head: THREE.Object3D | undefined;
  };
  public readonly capsuleRadius: number;
  public readonly capsuleHeight: number;
  public readonly capsuleHalfHeight: number;
  public readonly eyeHeight: number;
  public readonly walkSpeed: number;
  public readonly runSpeed: number;
  public readonly walkAnimRefSpeed: number;
  public readonly runAnimRefSpeed: number;

  public velocity = new THREE.Vector3();
  public verticalVel = 0;
  public grounded = true;
  public facingYaw = 0;
  public leanPitch = 0;
  public leanRoll = 0;
  public recoilVel = new THREE.Vector3();
  public equippedTool: 'none' | 'hammer' | 'breaker' | 'spray' = 'hammer';

  public hitStopTimer = 0;
  public shakeIntensity = 0;
  public shakeOffset = new THREE.Vector3();

  public readonly mixer: THREE.AnimationMixer;
  public readonly actions: Record<string, THREE.AnimationAction> = {};
  public readonly hasHammerWalk: boolean;
  public readonly hasHammerRun: boolean;
  public currentAnim: string | null = null;

  public readonly swing = {
    active: false,
    heavy: false,
    hitConsumed: false,
    elapsed: 0,
    duration: 1.2,
    prevHeadPos: new THREE.Vector3(),
    hasPrevHead: false,
    aimPitch: 0,
    headOffsetM: 0.78,
    hammerHeadMassKg: 4.8,
  };

  private readonly meta: Record<string, unknown>;
  private readonly demolitionSystem: DemolitionSystemLike | null;
  private readonly onFootstep: ((ev: HeroFootstepEvent) => void) | null;
  private readonly onHammerImpact: ((ev: HeroImpactEvent) => void) | null;
  private _prevStepPhase = 0;
  private _prevStepClip: string | null = null;
  private _isDrilling = false;

  private readonly weaponHolders: { hammer: THREE.Object3D | null; breaker: THREE.Object3D | null } = {
    hammer: null,
    breaker: null,
  };
  private readonly toolCarryState = {
    hammer: { inHand: false, easeT: 1, startPos: new THREE.Vector3(), startQuat: new THREE.Quaternion() },
    breaker: { inHand: false, easeT: 1, startPos: new THREE.Vector3(), startQuat: new THREE.Quaternion() },
  };
  // Hand_R_Socket has a flipped local frame (~178.6°); use spray-can reference transform
  // (rot x = π/2, pos = (0, 0.04, 0.01)) for hammer; breaker child already has rot x = 0.52π.
  private readonly _carryTargets = {
    hammer: {
      pos: new THREE.Vector3(0, 0.04, 0.01),
      quat: new THREE.Quaternion().setFromEuler(new THREE.Euler(Math.PI * 0.5, 0, 0)),
    },
    breaker: {
      pos: new THREE.Vector3(0, 0.04, 0.01),
      quat: new THREE.Quaternion(),
    },
  };
  private readonly _zeroPos = new THREE.Vector3(0, 0, 0);
  private readonly _identQuat = new THREE.Quaternion();
  private readonly _carryEaseSec = 0.15;

  constructor(opts: {
    heroRoot: THREE.Object3D;
    clips: THREE.AnimationClip[];
    rapier: typeof RAPIER_NS;
    world: RAPIER_NS.World;
    startPos?: THREE.Vector3;
    startYaw?: number;
    demolitionSystem?: DemolitionSystemLike | null;
    onFootstep?: ((ev: HeroFootstepEvent) => void) | null;
    onHammerImpact?: ((ev: HeroImpactEvent) => void) | null;
  }) {
    const startPos = opts.startPos ?? new THREE.Vector3(0, 0, 0);
    this.root = opts.heroRoot;
    this.demolitionSystem = opts.demolitionSystem ?? null;
    this.onFootstep = opts.onFootstep ?? null;
    this.onHammerImpact = opts.onHammerImpact ?? null;

    this.rig = opts.heroRoot.getObjectByName('StudentRig') ?? opts.heroRoot;
    this.meta = (this.rig.userData ?? {}) as Record<string, unknown>;

    this.sockets = {
      weapon: opts.heroRoot.getObjectByName('Weapon_Socket'),
      handR: opts.heroRoot.getObjectByName('Hand_R_Socket'),
      handL: opts.heroRoot.getObjectByName('Hand_L_Socket'),
      back: opts.heroRoot.getObjectByName('Back_Socket'),
    };
    this.bones = {
      spine: opts.heroRoot.getObjectByName('Spine'),
      chest: opts.heroRoot.getObjectByName('Chest'),
      head: opts.heroRoot.getObjectByName('Head'),
    };

    const num = (k: string, d: number) => (typeof this.meta[k] === 'number' ? (this.meta[k] as number) : d);
    this.capsuleRadius = num('capsule_radius_m', 0.28);
    this.capsuleHeight = num('capsule_height_m', 1.74);
    this.capsuleHalfHeight = (this.capsuleHeight - 2 * this.capsuleRadius) * 0.5;
    this.eyeHeight = num('eye_height_m', 1.62);
    // Keep softened locomotion speeds (~0.85x of new GLB ref speeds 1.7644 / 4.4972 m/s)
    // for natural cadence; overrides GLB extras (2.15 / 5.4 m/s).
    this.walkSpeed = 1.5;
    this.runSpeed = 3.8;
    this.walkAnimRefSpeed = Math.max(0.05, num('walk_anim_ref_speed_mps', 1.7644));
    this.runAnimRefSpeed = Math.max(0.05, num('run_anim_ref_speed_mps', 4.4972));
    this.swing.headOffsetM = num('hammer_head_offset_m', 0.78);
    this.facingYaw = opts.startYaw ?? 0;

    // Build Rapier Kinematic Position-Based Body + KinematicCharacterController
    const bodyDesc = opts.rapier.RigidBodyDesc.kinematicPositionBased().setTranslation(
      startPos.x,
      startPos.y + this.capsuleHeight * 0.5,
      startPos.z
    );
    this.body = opts.world.createRigidBody(bodyDesc);
    const colDesc = opts.rapier.ColliderDesc.capsule(this.capsuleHalfHeight, this.capsuleRadius)
      .setFriction(0.9)
      .setRestitution(0.0)
      .setCollisionGroups(HERO_GROUPS);
    this.collider = opts.world.createCollider(colDesc, this.body);

    this.charController = opts.world.createCharacterController(0.02);
    this.charController.enableAutostep(0.38, 0.22, true);
    this.charController.enableSnapToGround(0.35);
    this.charController.setMaxSlopeClimbAngle(Math.PI * 0.28);
    this.charController.setMinSlopeSlideAngle(Math.PI * 0.32);
    this.charController.setApplyImpulsesToDynamicBodies(true);
    this.charController.setCharacterMass(num('mass_kg', 72.0));

    this.root.position.set(startPos.x, startPos.y, startPos.z);
    this.root.rotation.set(0, this.facingYaw, 0, 'YXZ');

    this.mixer = new THREE.AnimationMixer(this.root);
    for (const clip of opts.clips) {
      this.actions[clip.name] = this.mixer.clipAction(clip);
    }
    this.hasHammerWalk = Boolean(this.actions.HammerWalk);
    this.hasHammerRun = Boolean(this.actions.HammerRun);
    this.playAnim('HammerIdle', 0.0);
  }

  /**
   * Attach a 3D weapon mesh to the appropriate socket.
   * Two-handed tools ('hammer', 'breaker') attach directly to `Weapon_Socket`.
   * One-handed tools ('spray') attach to `Hand_R_Socket`.
   */
  attachWeaponMesh(mesh: THREE.Object3D, toolType: 'hammer' | 'breaker' | 'spray' = 'hammer'): void {
    const socket =
      toolType === 'hammer' || toolType === 'breaker'
        ? (this.sockets.weapon ?? this.sockets.handR)
        : this.sockets.handR;
    if (!socket || !mesh) return;
    socket.add(mesh);
    mesh.position.set(0, 0, 0);
    mesh.rotation.set(0, 0, 0);
    if (toolType === 'hammer' || toolType === 'breaker') {
      this.weaponHolders[toolType] = mesh;
      this.toolCarryState[toolType].inHand = false;
      this.toolCarryState[toolType].easeT = 1;
      this.toolCarryState[toolType].startPos.set(0, 0, 0);
      this.toolCarryState[toolType].startQuat.identity();
    }
  }

  /** Transfer a carried two-handed tool holder between Weapon_Socket and Hand_R_Socket preserving world pose. */
  private _setToolCarrySocket(toolType: 'hammer' | 'breaker', toHand: boolean): void {
    const holder = this.weaponHolders[toolType];
    const targetSocket = toHand ? this.sockets.handR : this.sockets.weapon;
    if (!holder || !targetSocket) return;
    const st = this.toolCarryState[toolType];
    if (st.inHand === toHand && holder.parent === targetSocket) return;
    this.root.updateMatrixWorld(true);
    targetSocket.attach(holder);
    st.inHand = toHand;
    st.easeT = 0;
    st.startPos.copy(holder.position);
    st.startQuat.copy(holder.quaternion);
  }

  private _updateToolCarry(dt: number, horizSpeed: number): void {
    if (!this.sockets.handR || !this.sockets.weapon) return;
    for (const key of ['hammer', 'breaker'] as const) {
      const holder = this.weaponHolders[key];
      if (!holder) continue;
      const st = this.toolCarryState[key];
      const keepHammerTwoHanded =
        key === 'hammer' && this.hasHammerWalk && this.hasHammerRun;

      if (this.swing.active || keepHammerTwoHanded) {
        if (st.inHand || holder.parent !== this.sockets.weapon) {
          this._setToolCarrySocket(key, false);
        }
      } else if (horizSpeed > 0.35 && !st.inHand) {
        this._setToolCarrySocket(key, true);
      } else if (horizSpeed < 0.15 && st.inHand) {
        this._setToolCarrySocket(key, false);
      }

      if (st.easeT < 1) {
        st.easeT = Math.min(1, st.easeT + dt / this._carryEaseSec);
        const k = st.easeT * st.easeT * (3 - 2 * st.easeT);
        const targetPos = st.inHand ? this._carryTargets[key].pos : this._zeroPos;
        const targetQuat = st.inHand ? this._carryTargets[key].quat : this._identQuat;
        holder.position.lerpVectors(st.startPos, targetPos, k);
        holder.quaternion.slerpQuaternions(st.startQuat, targetQuat, k);
      }
    }
  }

  setTool(toolName: 'none' | 'hammer' | 'breaker' | 'spray'): void {
    this.equippedTool = toolName;
    this._isDrilling = false;
    if (!this.swing.active) {
      this._updateLocomotionAnim(0, false, false);
    }
  }

  setCollisionEnabled(enabled: boolean): void {
    this.collider.setEnabled(enabled);
  }

  teleport(x: number, y: number, z: number, facingYaw?: number): void {
    this.collider.setEnabled(true);
    this.body.setTranslation({ x, y: y + this.capsuleHeight * 0.5, z }, true);
    this.body.setNextKinematicTranslation({ x, y: y + this.capsuleHeight * 0.5, z });
    this.velocity.set(0, 0, 0);
    this.recoilVel.set(0, 0, 0);
    this.verticalVel = 0;
    this.grounded = true;
    if (facingYaw !== undefined) this.facingYaw = facingYaw;
    this.root.position.set(x, y, z);
    this.root.rotation.set(0, this.facingYaw, 0, 'YXZ');
  }

  triggerHammerSwing(heavy = false, aimPitch = 0, facingYawOverride?: number): boolean {
    if (this.swing.active) return false;
    const clipName = heavy ? 'HammerHeavySmash' : 'HammerSwing';
    const act = this.actions[clipName];
    if (!act) return false;

    if (facingYawOverride !== undefined) {
      this.facingYaw = facingYawOverride;
    }

    this.swing.active = true;
    this.swing.heavy = heavy;
    this.swing.hitConsumed = false;
    this.swing.elapsed = 0;
    this.swing.duration = act.getClip().duration || (heavy ? 1.5 : 1.2);
    this.swing.hasPrevHead = false;
    this.swing.aimPitch = THREE.MathUtils.clamp(aimPitch, -0.45, 0.45);

    // Return carried tools to Weapon_Socket immediately on swing, preserving world transform
    this._setToolCarrySocket('hammer', false);
    this._setToolCarrySocket('breaker', false);

    act.reset();
    act.setLoop(THREE.LoopOnce, 1);
    act.clampWhenFinished = true;
    this.playAnim(clipName, 0.07);

    const fwd = _v1.set(Math.sin(this.facingYaw), 0, Math.cos(this.facingYaw));
    this.velocity.addScaledVector(fwd, heavy ? 1.9 : 1.5);
    return true;
  }

  playAnim(name: string, fadeSec = 0.16): void {
    if (this.currentAnim === name || !this.actions[name]) return;
    const next = this.actions[name];
    const prev = this.currentAnim ? this.actions[this.currentAnim] : null;
    next.paused = false;
    next.reset().setEffectiveTimeScale(1).setEffectiveWeight(1).play();
    if (prev) prev.crossFadeTo(next, fadeSec, false);
    this.currentAnim = name;
  }

  update(dt: number, input: HeroInput, hitTargets: THREE.Object3D[] = []): void {
    const safeDt = Math.min(dt, 0.05);

    if (this.hitStopTimer > 0) {
      this.hitStopTimer = Math.max(0, this.hitStopTimer - safeDt);
      this._updateCameraShake(safeDt);
      this.mixer.update(safeDt * 0.05);
      return;
    }

    const moveX = input.moveX ?? 0;
    const moveZ = input.moveZ ?? 0;
    const moveLen = Math.hypot(moveX, moveZ);
    const isMoving = moveLen > 0.08;
    const isSprinting = Boolean(input.sprint) && isMoving && !this.swing.active;
    const speedLimit = this.swing.active
      ? this.walkSpeed * 0.3
      : isSprinting
        ? this.runSpeed
        : this.walkSpeed;

    const desiredDir = _v1.set(0, 0, 0);
    if (isMoving) {
      const camYaw = input.cameraYaw ?? 0;
      const forward = _v2.set(-Math.sin(camYaw), 0, -Math.cos(camYaw));
      const right = _v3.set(Math.cos(camYaw), 0, -Math.sin(camYaw));
      desiredDir
        .addScaledVector(forward, -moveZ)
        .addScaledVector(right, moveX)
        .normalize();

      const targetYaw = Math.atan2(desiredDir.x, desiredDir.z);
      const turnRate = this.swing.active ? 3.5 : isSprinting ? 10.5 : 13.0;
      const deltaYaw = Math.atan2(Math.sin(targetYaw - this.facingYaw), Math.cos(targetYaw - this.facingYaw));
      this.facingYaw += deltaYaw * Math.min(1, turnRate * safeDt);

      this.leanRoll = THREE.MathUtils.lerp(
        this.leanRoll,
        THREE.MathUtils.clamp(-deltaYaw * 0.35, -0.18, 0.18),
        8 * safeDt
      );
    } else {
      this.leanRoll = THREE.MathUtils.lerp(this.leanRoll, 0, 10 * safeDt);
    }

    const accel = isMoving ? (isSprinting ? 14.0 : 18.0) : 22.0;
    this.velocity.x = THREE.MathUtils.lerp(this.velocity.x, desiredDir.x * speedLimit, Math.min(1, accel * safeDt));
    this.velocity.z = THREE.MathUtils.lerp(this.velocity.z, desiredDir.z * speedLimit, Math.min(1, accel * safeDt));

    this.velocity.addScaledVector(this.recoilVel, safeDt * 8.0);
    this.recoilVel.multiplyScalar(Math.exp(-12.0 * safeDt));

    if (this.grounded) {
      // 7.6 m/s jump clears the 1.52 m black marble plinth cleanly from ground or steps
      this.verticalVel = input.jump && !this.swing.active ? 7.6 : -0.5;
    } else {
      this.verticalVel = Math.max(-22.0, this.verticalVel - 18.5 * safeDt);
    }

    this.charController.computeColliderMovement(
      this.collider,
      {
        x: this.velocity.x * safeDt,
        y: this.verticalVel * safeDt,
        z: this.velocity.z * safeDt,
      },
      undefined,
      HERO_GROUPS
    );
    const corrected = this.charController.computedMovement();
    this.grounded = this.charController.computedGrounded();

    const cur = this.body.translation();
    const nextX = cur.x + corrected.x;
    const nextY = cur.y + corrected.y;
    const nextZ = cur.z + corrected.z;
    this.body.setNextKinematicTranslation({ x: nextX, y: nextY, z: nextZ });

    const horizSpeed = Math.hypot(this.velocity.x, this.velocity.z);
    this.root.position.set(nextX, nextY - this.capsuleHeight * 0.5, nextZ);

    // Forward lean is baked into Walk/Run/HammerWalk/HammerRun clips in student-hero.glb;
    // keep root pitch at 0 to prevent double-lean / sneaker-toe ground clipping.
    const targetLeanPitch = 0.0;
    this.leanPitch = THREE.MathUtils.lerp(this.leanPitch, targetLeanPitch, 8 * safeDt);
    this.root.rotation.set(this.leanPitch, this.facingYaw, this.leanRoll, 'YXZ');

    this._isDrilling = Boolean(input.isDrilling) && this.equippedTool === 'breaker';
    if (this.swing.active) {
      this._updateHammerSwing(safeDt, hitTargets);
    } else {
      this._updateLocomotionAnim(horizSpeed, isSprinting, this._isDrilling);
    }

    this.mixer.update(safeDt);
    this._updateToolCarry(safeDt, horizSpeed);

    // Do NOT apply procedural spine/chest aimPitch during HammerSwing/HammerHeavySmash:
    // Weapon_Socket is parented to Root, so twisting spine/chest detaches hands from the shaft.

    this._updateCameraShake(safeDt);
  }

  private _getFootstepPhases(key: 'walk_footstep_t' | 'run_footstep_t', fallback: number[]): number[] {
    const raw = this.meta[key];
    if (Array.isArray(raw) && raw.length > 0 && raw.every((v) => typeof v === 'number' && Number.isFinite(v))) {
      return raw as number[];
    }
    return fallback;
  }

  private _updateLocomotionAnim(horizSpeed: number, isSprinting: boolean, isDrilling = false): void {
    if (horizSpeed > 3.0 || (isSprinting && horizSpeed > 1.8)) {
      const runAnim = this.equippedTool === 'hammer' && this.hasHammerRun ? 'HammerRun' : 'Run';
      this.playAnim(runAnim, 0.18);
      const act = this.actions[runAnim];
      if (act) {
        act.setEffectiveTimeScale(THREE.MathUtils.clamp(horizSpeed / this.runAnimRefSpeed, 0.75, 1.35));
        const phases = this._getFootstepPhases('run_footstep_t', [0.08, 0.58]);
        this._checkFootsteps(act, runAnim, phases, horizSpeed, true);
      }
    } else if (horizSpeed > 0.25) {
      const walkAnim = this.equippedTool === 'hammer' && this.hasHammerWalk ? 'HammerWalk' : 'Walk';
      this.playAnim(walkAnim, 0.18);
      const act = this.actions[walkAnim];
      if (act) {
        act.setEffectiveTimeScale(THREE.MathUtils.clamp(horizSpeed / this.walkAnimRefSpeed, 0.70, 1.35));
        const phases = this._getFootstepPhases('walk_footstep_t', [0.08, 0.58]);
        this._checkFootsteps(act, walkAnim, phases, horizSpeed, false);
      }
    } else if (this.equippedTool === 'spray' && this.actions.SprayPaint) {
      this.playAnim('SprayPaint', 0.18);
    } else if (this.equippedTool === 'breaker' && this.actions.BreakerHold) {
      this.playAnim('BreakerHold', 0.14);
      const act = this.actions.BreakerHold;
      if (isDrilling) {
        act.paused = false;
        act.setEffectiveTimeScale(1.0);
      } else {
        // Hold breaker completely still when idle (zero running animation / vibration)
        act.setEffectiveTimeScale(0.0);
        act.time = 0.0;
        act.paused = true;
      }
    } else {
      this.playAnim(this.equippedTool === 'hammer' ? 'HammerIdle' : 'Idle', 0.22);
    }
  }

  private _checkFootsteps(
    action: THREE.AnimationAction,
    clipName: string,
    stepPhases: number[],
    speed: number,
    isRunning: boolean
  ): void {
    if (!this.onFootstep) return;
    const dur = action.getClip().duration || 1;
    const phase = (((action.time % dur) + dur) % dur) / dur;
    if (this._prevStepClip !== clipName) {
      this._prevStepClip = clipName;
      this._prevStepPhase = phase;
      return;
    }
    if (phase === this._prevStepPhase) return;
    const wrapped = phase < this._prevStepPhase;
    for (const sp of stepPhases) {
      const crossed = wrapped
        ? phase >= sp || this._prevStepPhase < sp
        : this._prevStepPhase < sp && phase >= sp;
      if (crossed) {
        this.onFootstep({ position: this.root.position.clone(), speed, isRunning });
        break;
      }
    }
    this._prevStepPhase = phase;
  }

  private _updateHammerSwing(dt: number, hitTargets: THREE.Object3D[]): void {
    this.swing.elapsed += dt;
    const t = this.swing.elapsed / Math.max(0.01, this.swing.duration);
    const num = (k: string, d: number) => (typeof this.meta[k] === 'number' ? (this.meta[k] as number) : d);

    const activeStart = this.swing.heavy
      ? num('hammer_heavy_active_start_t', 0.47)
      : num('hammer_swing_active_start_t', 0.47);
    const activeEnd = this.swing.heavy
      ? num('hammer_heavy_active_end_t', 0.62)
      : num('hammer_swing_active_end_t', 0.64);

    const ws = this.sockets.weapon ?? this.sockets.handR;
    if (ws && t >= activeStart && t <= activeEnd && !this.swing.hitConsumed) {
      this.root.updateMatrixWorld(true);
      const pommelPos = ws.getWorldPosition(_v1);
      const wsQuat = ws.getWorldQuaternion(_q1);
      const headPos = _v2.set(0, this.swing.headOffsetM, 0).applyQuaternion(wsQuat).add(pommelPos);

      if (this.swing.hasPrevHead && hitTargets.length > 0) {
        const sweepVec = _v3.subVectors(headPos, this.swing.prevHeadPos);
        const sweepDist = sweepVec.length();
        const headSpeedMps = Math.max(6.0, sweepDist / Math.max(dt, 0.004));

        if (sweepDist > 0.008) {
          const ray = new THREE.Raycaster(
            this.swing.prevHeadPos,
            sweepVec.clone().normalize(),
            0,
            sweepDist + 0.36
          );
          const hits = ray.intersectObjects(hitTargets, true);
          if (hits.length > 0) {
            this._resolveConcreteImpact(
              hits[0].point.clone(),
              hits[0].face ? hits[0].face.normal.clone() : null,
              hits[0].object,
              headSpeedMps
            );
          } else {
            _tmpSphere.set(headPos, 0.36);
            for (const target of hitTargets) {
              _tmpBox.setFromObject(target);
              if (_tmpBox.intersectsSphere(_tmpSphere)) {
                this._resolveConcreteImpact(headPos.clone(), null, target, headSpeedMps);
                break;
              }
            }
          }
        }
      }
      this.swing.prevHeadPos.copy(headPos);
      this.swing.hasPrevHead = true;
    }

    if (t >= 1.0) {
      this.swing.active = false;
      this.playAnim(this.equippedTool === 'hammer' ? 'HammerIdle' : 'Idle', 0.14);
    }
  }

  private _resolveConcreteImpact(
    point: THREE.Vector3,
    faceNormal: THREE.Vector3 | null,
    mesh: THREE.Object3D,
    headSpeedMps: number
  ): void {
    this.swing.hitConsumed = true;
    const clampedSpeed = THREE.MathUtils.clamp(headSpeedMps, 6.0, 30.0);
    const impulseNs = this.swing.hammerHeadMassKg * clampedSpeed * (this.swing.heavy ? 1.45 : 1.0);

    const num = (k: string, d: number) => (typeof this.meta[k] === 'number' ? (this.meta[k] as number) : d);
    const hitStopMs = this.swing.heavy
      ? num('hammer_heavy_hitstop_ms', 120)
      : num('hammer_swing_hitstop_ms', 85);
    this.hitStopTimer = hitStopMs / 1000.0;

    this.shakeIntensity = Math.min(1.0, this.shakeIntensity + (this.swing.heavy ? 0.6 : 0.38));

    const backDir = _v1.set(-Math.sin(this.facingYaw), 0, -Math.cos(this.facingYaw)).clone();
    this.recoilVel.addScaledVector(backDir, this.swing.heavy ? 1.45 : 0.9);

    const normal = faceNormal ?? backDir.clone();
    this.demolitionSystem?.applyImpact({
      tool: 'hammer',
      point,
      normal,
      force: impulseNs,
      heavy: this.swing.heavy,
      radius: this.swing.heavy ? 0.50 : 0.36,
      mesh,
    });

    this.onHammerImpact?.({
      point: point.clone(),
      normal,
      impulse: impulseNs,
      speedMps: clampedSpeed,
      heavy: this.swing.heavy,
    });
  }

  private _updateCameraShake(dt: number): void {
    if (this.shakeIntensity > 0.001) {
      const s = this.shakeIntensity * 0.095;
      this.shakeOffset.set(
        (Math.random() * 2 - 1) * s,
        (Math.random() * 2 - 1) * s,
        (Math.random() * 2 - 1) * s * 0.5
      );
      this.shakeIntensity *= Math.exp(-14.0 * dt);
    } else {
      this.shakeIntensity = 0;
      this.shakeOffset.set(0, 0, 0);
    }
  }

  getCameraAnchor(out = new THREE.Vector3()): THREE.Vector3 {
    return out
      .set(this.root.position.x, this.root.position.y + this.eyeHeight, this.root.position.z)
      .add(this.shakeOffset);
  }
}
