/**
 * heroPhysicsController.js — Heavy Grounded Locomotion & Pro 2-Bone IK Hammer Impact Engine
 * Standalone JS mirror of `src/physics/heroPhysicsController.ts`.
 * Pairs directly with `public/assets/models/student-hero.glb` (26 bones + Weapon_Socket).
 * Retuned gait clips use MIT-licensed motion concepts/reference from na-bey/gait-motion (see docs/THIRD_PARTY.md).
 */

import * as THREE from 'three';

const COLLISION_GROUP_WORLD = 0x1;
const COLLISION_GROUP_DEBRIS = 0x2;
const COLLISION_GROUP_EXCAVATOR = 0x4;
const COLLISION_GROUP_LOW_STEPS = 0x8;
const COLLISION_GROUP_HERO = 0x20;
const HERO_GROUPS =
  ((COLLISION_GROUP_HERO & 0xffff) << 16) |
  ((COLLISION_GROUP_WORLD |
    COLLISION_GROUP_DEBRIS |
    COLLISION_GROUP_LOW_STEPS |
    COLLISION_GROUP_EXCAVATOR |
    COLLISION_GROUP_HERO) &
    0xffff);

const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _q1 = new THREE.Quaternion();
const _tmpBox = new THREE.Box3();
const _tmpSphere = new THREE.Sphere();

export class HeroPhysicsController {
  /**
   * @param {Object} opts
   * @param {THREE.Object3D} opts.heroRoot        GLTF scene root from student-hero.glb
   * @param {THREE.AnimationClip[]} opts.clips    GLTF animations array
   * @param {Object} opts.rapier                  Initialized @dimforge/rapier3d-compat module
   * @param {Object} opts.world                   Active RAPIER.World instance
   * @param {THREE.Vector3} [opts.startPos]       Spawn position (default: 0, 0, 0)
   * @param {number} [opts.startYaw]              Initial heading in radians
   * @param {Object} [opts.demolitionSystem]      Optional MuralDemolitionSystem / MuralDestructionGrid instance
   * @param {Function} [opts.onFootstep]          Callback ({ position, speed, isRunning })
   * @param {Function} [opts.onHammerImpact]      Callback ({ point, normal, impulse, speedMps, heavy })
   */
  constructor({
    heroRoot,
    clips,
    rapier,
    world,
    startPos = new THREE.Vector3(0, 0, 0),
    startYaw = 0,
    demolitionSystem = null,
    onFootstep = null,
    onHammerImpact = null,
  }) {
    this.RAPIER = rapier;
    this.world = world;
    this.root = heroRoot;
    this.demolitionSystem = demolitionSystem;
    this.onFootstep = onFootstep;
    this.onHammerImpact = onHammerImpact;

    this.rig = heroRoot.getObjectByName('StudentRig') || heroRoot;
    this.meta = this.rig.userData || {};

    this.sockets = {
      weapon: heroRoot.getObjectByName('Weapon_Socket'),
      handR: heroRoot.getObjectByName('Hand_R_Socket'),
      handL: heroRoot.getObjectByName('Hand_L_Socket'),
      back: heroRoot.getObjectByName('Back_Socket'),
    };
    this.bones = {
      spine: heroRoot.getObjectByName('Spine'),
      chest: heroRoot.getObjectByName('Chest'),
      head: heroRoot.getObjectByName('Head'),
    };

    const num = (k, d) => (typeof this.meta[k] === 'number' ? this.meta[k] : d);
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
    this.facingYaw = startYaw;

    // Build Rapier Kinematic Position-Based Body + KinematicCharacterController
    const bodyDesc = rapier.RigidBodyDesc.kinematicPositionBased().setTranslation(
      startPos.x,
      startPos.y + this.capsuleHeight * 0.5,
      startPos.z
    );
    this.body = world.createRigidBody(bodyDesc);
    const colDesc = rapier.ColliderDesc.capsule(this.capsuleHalfHeight, this.capsuleRadius)
      .setFriction(0.9)
      .setRestitution(0.0)
      .setCollisionGroups(HERO_GROUPS);
    this.collider = world.createCollider(colDesc, this.body);

    this.charController = world.createCharacterController(0.02);
    this.charController.enableAutostep(0.38, 0.22, true);
    this.charController.enableSnapToGround(0.35);
    this.charController.setMaxSlopeClimbAngle(Math.PI * 0.28);
    this.charController.setMinSlopeSlideAngle(Math.PI * 0.32);
    this.charController.setApplyImpulsesToDynamicBodies(true);
    this.charController.setCharacterMass(num('mass_kg', 72.0));

    this.velocity = new THREE.Vector3();
    this.verticalVel = 0;
    this.grounded = true;
    this.leanPitch = 0;
    this.leanRoll = 0;
    this.recoilVel = new THREE.Vector3();
    this.equippedTool = 'hammer';

    this.hitStopTimer = 0;
    this.shakeIntensity = 0;
    this.shakeOffset = new THREE.Vector3();

    this.root.position.set(startPos.x, startPos.y, startPos.z);
    this.root.rotation.set(0, this.facingYaw, 0, 'YXZ');

    this.mixer = new THREE.AnimationMixer(this.root);
    this.actions = {};
    for (const clip of clips) {
      this.actions[clip.name] = this.mixer.clipAction(clip);
    }
    this.hasHammerWalk = Boolean(this.actions.HammerWalk);
    this.hasHammerRun = Boolean(this.actions.HammerRun);
    this.currentAnim = null;
    this.playAnim('HammerIdle', 0.0);

    this.swing = {
      active: false,
      heavy: false,
      hitConsumed: false,
      elapsed: 0,
      duration: 1.2,
      prevHeadPos: new THREE.Vector3(),
      hasPrevHead: false,
      aimPitch: 0,
      headOffsetM: num('hammer_head_offset_m', 0.78),
      hammerHeadMassKg: 4.8,
    };

    this._prevStepPhase = 0;
    this._prevStepClip = null;
    this._isDrilling = false;

    this.weaponHolders = { hammer: null, breaker: null };
    this.toolCarryState = {
      hammer: { inHand: false, easeT: 1, startPos: new THREE.Vector3(), startQuat: new THREE.Quaternion() },
      breaker: { inHand: false, easeT: 1, startPos: new THREE.Vector3(), startQuat: new THREE.Quaternion() },
    };
    // Hand_R_Socket has a flipped local frame (~178.6°); use spray-can reference transform
    // (rot x = π/2, pos = (0, 0.04, 0.01)) for hammer; breaker child already has rot x = 0.52π.
    this._carryTargets = {
      hammer: {
        pos: new THREE.Vector3(0, 0.04, 0.01),
        quat: new THREE.Quaternion().setFromEuler(new THREE.Euler(Math.PI * 0.5, 0, 0)),
      },
      breaker: {
        pos: new THREE.Vector3(0, 0.04, 0.01),
        quat: new THREE.Quaternion(),
      },
    };
    this._zeroPos = new THREE.Vector3(0, 0, 0);
    this._identQuat = new THREE.Quaternion();
    this._carryEaseSec = 0.15;
  }

  /**
   * Attach a 3D weapon mesh to the appropriate socket.
   * Two-handed tools ('hammer', 'breaker') attach to `Weapon_Socket` (transferring to Hand_R_Socket while moving).
   * One-handed tools ('spray') attach to `Hand_R_Socket`.
   */
  attachWeaponMesh(mesh, toolType = 'hammer') {
    const socket = (toolType === 'hammer' || toolType === 'breaker')
      ? (this.sockets.weapon || this.sockets.handR)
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

  _setToolCarrySocket(toolType, toHand) {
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

  _updateToolCarry(dt, horizSpeed) {
    if (!this.sockets.handR || !this.sockets.weapon) return;
    for (const key of ['hammer', 'breaker']) {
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

  setTool(toolName) {
    this.equippedTool = toolName;
    this._isDrilling = false;
    if (!this.swing.active) {
      this._updateLocomotionAnim(0, false, false);
    }
  }

  setCollisionEnabled(enabled) {
    this.collider.setEnabled(enabled);
  }

  teleport(x, y, z, facingYaw) {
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

  triggerHammerSwing(heavy = false, aimPitch = 0, facingYawOverride) {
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

  playAnim(name, fadeSec = 0.16) {
    if (this.currentAnim === name || !this.actions[name]) return;
    const next = this.actions[name];
    const prev = this.currentAnim ? this.actions[this.currentAnim] : null;
    next.paused = false;
    next.reset().setEffectiveTimeScale(1).setEffectiveWeight(1).play();
    if (prev) prev.crossFadeTo(next, fadeSec, false);
    this.currentAnim = name;
  }

  update(dt, input, hitTargets = []) {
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

  _getFootstepPhases(key, fallback) {
    const raw = this.meta[key];
    if (Array.isArray(raw) && raw.length > 0 && raw.every((v) => typeof v === 'number' && Number.isFinite(v))) {
      return raw;
    }
    return fallback;
  }

  _updateLocomotionAnim(horizSpeed, isSprinting, isDrilling = false) {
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

  _checkFootsteps(action, clipName, stepPhases, speed, isRunning) {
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

  _updateHammerSwing(dt, hitTargets) {
    this.swing.elapsed += dt;
    const t = this.swing.elapsed / Math.max(0.01, this.swing.duration);
    const num = (k, d) => (typeof this.meta[k] === 'number' ? this.meta[k] : d);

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

  _resolveConcreteImpact(point, faceNormal, mesh, headSpeedMps) {
    this.swing.hitConsumed = true;
    const clampedSpeed = THREE.MathUtils.clamp(headSpeedMps, 6.0, 30.0);
    const impulseNs = this.swing.hammerHeadMassKg * clampedSpeed * (this.swing.heavy ? 1.45 : 1.0);

    const num = (k, d) => (typeof this.meta[k] === 'number' ? this.meta[k] : d);
    const hitStopMs = this.swing.heavy
      ? num('hammer_heavy_hitstop_ms', 120)
      : num('hammer_swing_hitstop_ms', 85);
    this.hitStopTimer = hitStopMs / 1000.0;

    this.shakeIntensity = Math.min(1.0, this.shakeIntensity + (this.swing.heavy ? 0.6 : 0.38));

    const backDir = _v1.set(-Math.sin(this.facingYaw), 0, -Math.cos(this.facingYaw)).clone();
    this.recoilVel.addScaledVector(backDir, this.swing.heavy ? 1.45 : 0.9);

    const normal = faceNormal ?? backDir.clone();
    if (this.demolitionSystem && typeof this.demolitionSystem.applyImpact === 'function') {
      this.demolitionSystem.applyImpact({
        tool: 'hammer',
        point,
        normal,
        force: impulseNs,
        heavy: this.swing.heavy,
        radius: this.swing.heavy ? 0.50 : 0.36,
        mesh,
      });
    }

    if (this.onHammerImpact) {
      this.onHammerImpact({
        point: point.clone(),
        normal,
        impulse: impulseNs,
        speedMps: clampedSpeed,
        heavy: this.swing.heavy,
      });
    }
  }

  _updateCameraShake(dt) {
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

  getCameraAnchor(out = new THREE.Vector3()) {
    return out
      .set(this.root.position.x, this.root.position.y + this.eyeHeight, this.root.position.z)
      .add(this.shakeOffset);
  }
}
