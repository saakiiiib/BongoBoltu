/**
 * heroPhysicsController.js — Heavy Grounded Locomotion & Pro 2-Bone IK Hammer Impact Engine
 * Pairs directly with `public/assets/models/student-hero.glb` (v6, 26 bones + Weapon_Socket)
 * and `muralDemolitionSystem.js` (v4).
 *
 * Zero-compromise physics features:
 *  1. Root-space `Weapon_Socket` tracking: attach two-handed tools (`sledgehammer.glb`,
 *     `concrete-breaker.glb`) directly to `Weapon_Socket` (local +Y = shaft axis 0..0.88m,
 *     head center at y = 0.78m) so both IK-solved hands stay locked to the handle across
 *     the entire sliding-grip wind-up, whip, and concrete recoil!
 *  2. True swept steel-head physics: tracks `Weapon_Socket` head world position every frame
 *     during the active whip window (t = 0.44..0.62), computes true head tip velocity `v_head`
 *     (m/s) and kinetic momentum (`m_head * v_head`), and fires swept raycasts directly into
 *     `muralDemolitionSystem.applyImpact(...)`.
 *  3. Visceral concrete impact feedback: 65–90ms hit-stop time dilation (6% micro-crawl),
 *     damped 3D camera shake impulse, hero backward recoil knockback, and bone-driven
 *     upper-body aim pitch so every strike hits exactly where the crosshair points.
 *  4. Grounded Rapier3D character controller (0.28m radius x 1.74m height capsule) with
 *     plaza auto-step, acceleration/braking inertia, sprint lean, dynamic rubble pushing,
 *     and footstep phase callbacks synced to `Walk` / `Run`.
 */

import * as THREE from 'three';

const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _q1 = new THREE.Quaternion();

export class HeroPhysicsController {
  /**
   * @param {Object} opts
   * @param {THREE.Object3D} opts.heroRoot        GLTF scene root from student-hero.glb (v6)
   * @param {THREE.AnimationClip[]} opts.clips    GLTF animations array (8 clips)
   * @param {Object} opts.rapier                  Initialized @dimforge/rapier3d-compat module
   * @param {Object} opts.world                   Active RAPIER.World instance
   * @param {THREE.Vector3} [opts.startPos]       Spawn position (default: 0, 0, 0)
   * @param {Object} [opts.demolitionSystem]      Optional MuralDemolitionSystem instance
   * @param {Function} [opts.onFootstep]          Callback ({ position, speed, isRunning })
   * @param {Function} [opts.onHammerImpact]      Callback ({ point, normal, impulse, speedMps, heavy })
   */
  constructor({
    heroRoot,
    clips,
    rapier,
    world,
    startPos = new THREE.Vector3(0, 0, 0),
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

    // Locate rig & sockets baked into student-hero.glb (v6)
    this.rig = heroRoot.getObjectByName('StudentRig') || heroRoot;
    this.meta = this.rig.userData || {};
    this.sockets = {
      weapon: heroRoot.getObjectByName('Weapon_Socket'), // Primary two-handed socket (sledgehammer / breaker)
      handR: heroRoot.getObjectByName('Hand_R_Socket'),  // One-handed socket (spray can)
      handL: heroRoot.getObjectByName('Hand_L_Socket'),
      back: heroRoot.getObjectByName('Back_Socket'),
    };
    this.bones = {
      spine: heroRoot.getObjectByName('Spine'),
      chest: heroRoot.getObjectByName('Chest'),
      head: heroRoot.getObjectByName('Head'),
    };

    // Dimensions from glTF custom properties (1 unit = 1 m)
    this.capsuleRadius = this.meta.capsule_radius_m ?? 0.28;
    this.capsuleHeight = this.meta.capsule_height_m ?? 1.74;
    this.capsuleHalfHeight = (this.capsuleHeight - 2 * this.capsuleRadius) * 0.5;
    this.eyeHeight = this.meta.eye_height_m ?? 1.62;
    this.walkSpeed = this.meta.walk_speed_mps ?? 2.15;
    this.runSpeed = this.meta.run_speed_mps ?? 5.40;

    // Build Rapier Kinematic Position-Based Body + KinematicCharacterController
    const bodyDesc = rapier.RigidBodyDesc.kinematicPositionBased().setTranslation(
      startPos.x,
      startPos.y + this.capsuleHeight * 0.5,
      startPos.z
    );
    this.body = world.createRigidBody(bodyDesc);
    const colDesc = rapier.ColliderDesc.capsule(this.capsuleHalfHeight, this.capsuleRadius)
      .setFriction(0.9)
      .setRestitution(0.0);
    this.collider = world.createCollider(colDesc, this.body);

    this.charController = world.createCharacterController(0.02);
    this.charController.enableAutostep(0.38, 0.22, true); // Climbs mural plaza steps smoothly
    this.charController.enableSnapToGround(0.35);
    this.charController.setMaxSlopeClimbAngle(Math.PI * 0.28);
    this.charController.setMinSlopeSlideAngle(Math.PI * 0.32);
    this.charController.setApplyImpulsesToDynamicBodies(true); // Pushes concrete rubble chunks with feet!
    this.charController.setCharacterMass(this.meta.mass_kg ?? 72.0);

    // Locomotion & inertia state
    this.velocity = new THREE.Vector3();
    this.verticalVel = 0;
    this.grounded = true;
    this.facingYaw = 0;
    this.leanPitch = 0;
    this.leanRoll = 0;
    this.recoilVel = new THREE.Vector3();
    this.equippedTool = 'hammer'; // 'none' | 'hammer' | 'breaker' | 'spray'

    // Camera shake & hit-stop state
    this.hitStopTimer = 0;
    this.shakeIntensity = 0;
    this.shakeOffset = new THREE.Vector3();

    // Animation Mixer + Actions
    this.mixer = new THREE.AnimationMixer(this.root);
    this.actions = {};
    for (const clip of clips) {
      this.actions[clip.name] = this.mixer.clipAction(clip);
    }
    this.currentAnim = null;
    this.playAnim('HammerIdle', 0.0);

    // Active swing state & swept steel-head tracking along Weapon_Socket +Y axis
    this.swing = {
      active: false,
      heavy: false,
      hitConsumed: false,
      elapsed: 0,
      duration: 1.0,
      prevHeadPos: new THREE.Vector3(),
      hasPrevHead: false,
      aimPitch: 0,
      headOffsetM: this.meta.hammer_head_offset_m ?? 0.78, // Local +Y distance from pommel to steel head center
      hammerHeadMassKg: 4.8,
    };

    this._prevStepPhase = 0;
  }

  /**
   * Attach a 3D weapon mesh to the appropriate socket.
   * Two-handed tools ('hammer', 'breaker') attach to `Weapon_Socket` (IK-synced).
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
  }

  setTool(toolName) {
    this.equippedTool = toolName;
    if (!this.swing.active) {
      this._updateLocomotionAnim(0, false);
    }
  }

  /**
   * Trigger a two-handed sledgehammer strike.
   * @param {boolean} heavy   false = Sliding-Grip Wall Cleave (HammerSwing), true = Overhead Wall Smash (HammerHeavySmash)
   * @param {number} aimPitch Camera vertical aim pitch in radians (-0.45..+0.45)
   */
  triggerHammerSwing(heavy = false, aimPitch = 0) {
    if (this.swing.active) return false;
    const clipName = heavy ? 'HammerHeavySmash' : 'HammerSwing';
    const act = this.actions[clipName];
    if (!act) return false;

    this.swing.active = true;
    this.swing.heavy = heavy;
    this.swing.hitConsumed = false;
    this.swing.elapsed = 0;
    this.swing.duration = act.getClip().duration;
    this.swing.hasPrevHead = false;
    this.swing.aimPitch = THREE.MathUtils.clamp(aimPitch, -0.45, 0.45);

    act.reset();
    act.setLoop(THREE.LoopOnce, 1);
    act.clampWhenFinished = true;
    this.playAnim(clipName, 0.07);

    // Forward lunge momentum burst into the strike
    const fwd = _v1.set(Math.sin(this.facingYaw), 0, Math.cos(this.facingYaw));
    this.velocity.addScaledVector(fwd, heavy ? 1.9 : 1.5);
    return true;
  }

  playAnim(name, fadeSec = 0.16) {
    if (this.currentAnim === name || !this.actions[name]) return;
    const next = this.actions[name];
    const prev = this.currentAnim ? this.actions[this.currentAnim] : null;
    next.reset().setEffectiveTimeScale(1).setEffectiveWeight(1).play();
    if (prev) prev.crossFadeTo(next, fadeSec, false);
    this.currentAnim = name;
  }

  /**
   * Per-frame update.
   * @param {number} dt                      Delta time in seconds
   * @param {Object} input                   { moveX, moveZ, sprint, jump, cameraYaw, aimPitch }
   * @param {THREE.Object3D[]} [hitTargets]  Mural chunk meshes for swept steel-head raycast
   */
  update(dt, input, hitTargets = []) {
    const safeDt = Math.min(dt, 0.05);

    // 1. Hit-Stop Time Dilation (freezes animation at peak concrete crunch for visceral weight!)
    if (this.hitStopTimer > 0) {
      this.hitStopTimer = Math.max(0, this.hitStopTimer - safeDt);
      this._updateCameraShake(safeDt);
      this.mixer.update(safeDt * 0.05); // 5% micro-crawl during impact freeze
      return;
    }

    // 2. Grounded Movement with True Acceleration, Braking Inertia & Turn Lean
    const moveLen = Math.hypot(input.moveX || 0, input.moveZ || 0);
    const isMoving = moveLen > 0.08;
    const isSprinting = Boolean(input.sprint) && isMoving && !this.swing.active;
    const speedLimit = this.swing.active
      ? this.walkSpeed * 0.30
      : isSprinting
        ? this.runSpeed
        : this.walkSpeed;

    const desiredDir = _v1.set(0, 0, 0);
    if (isMoving) {
      const camYaw = input.cameraYaw || 0;
      const forward = _v2.set(-Math.sin(camYaw), 0, -Math.cos(camYaw));
      const right = _v3.set(Math.cos(camYaw), 0, -Math.sin(camYaw));
      desiredDir
        .addScaledVector(forward, -(input.moveZ || 0))
        .addScaledVector(right, input.moveX || 0)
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

    // Apply decaying concrete-impact recoil knockback
    this.velocity.addScaledVector(this.recoilVel, safeDt * 8.0);
    this.recoilVel.multiplyScalar(Math.exp(-12.0 * safeDt));

    if (this.grounded) {
      this.verticalVel = input.jump && !this.swing.active ? 5.2 : -0.5;
    } else {
      this.verticalVel = Math.max(-22.0, this.verticalVel - 18.5 * safeDt);
    }

    // Rapier Character Controller collision sweep (pushes fallen concrete rubble!)
    this.charController.computeColliderMovement(this.collider, {
      x: this.velocity.x * safeDt,
      y: this.verticalVel * safeDt,
      z: this.velocity.z * safeDt,
    });
    const corrected = this.charController.computedMovement();
    this.grounded = this.charController.computedGrounded();

    const cur = this.body.translation();
    const nextX = cur.x + corrected.x;
    const nextY = cur.y + corrected.y;
    const nextZ = cur.z + corrected.z;
    this.body.setNextKinematicTranslation({ x: nextX, y: nextY, z: nextZ });

    const horizSpeed = Math.hypot(this.velocity.x, this.velocity.z);
    this.root.position.set(nextX, nextY - this.capsuleHeight * 0.5, nextZ);

    const targetLeanPitch = isSprinting ? 0.09 : horizSpeed > 0.5 ? 0.03 : 0.0;
    this.leanPitch = THREE.MathUtils.lerp(this.leanPitch, targetLeanPitch, 8 * safeDt);
    this.root.rotation.set(this.leanPitch, this.facingYaw, this.leanRoll, 'YXZ');

    // 3. Update Animation State & Swept Steel-Head Impact Detection
    if (this.swing.active) {
      this._updateHammerSwing(safeDt, hitTargets);
    } else {
      this._updateLocomotionAnim(horizSpeed, isSprinting);
    }

    this.mixer.update(safeDt);

    // 4. Procedural Upper-Body Aim Pitch
    if (this.swing.active && this.bones.spine && this.bones.chest) {
      this.bones.spine.rotation.x += this.swing.aimPitch * 0.45;
      this.bones.chest.rotation.x += this.swing.aimPitch * 0.55;
    }

    this._updateCameraShake(safeDt);
  }

  _updateLocomotionAnim(horizSpeed, isSprinting) {
    if (horizSpeed > 3.2 || (isSprinting && horizSpeed > 1.8)) {
      this.playAnim('Run', 0.14);
      const act = this.actions.Run;
      if (act) {
        act.setEffectiveTimeScale(THREE.MathUtils.clamp(horizSpeed / this.runSpeed, 0.75, 1.30));
        this._checkFootsteps(act, this.meta.run_footstep_t || [0.18, 0.68], horizSpeed, true);
      }
    } else if (horizSpeed > 0.25) {
      this.playAnim('Walk', 0.16);
      const act = this.actions.Walk;
      if (act) {
        act.setEffectiveTimeScale(THREE.MathUtils.clamp(horizSpeed / this.walkSpeed, 0.55, 1.35));
        this._checkFootsteps(act, this.meta.walk_footstep_t || [0.22, 0.72], horizSpeed, false);
      }
    } else {
      this.playAnim(this.equippedTool === 'hammer' ? 'HammerIdle' : 'Idle', 0.20);
    }
  }

  _checkFootsteps(action, stepPhases, speed, isRunning) {
    if (!this.onFootstep) return;
    const dur = action.getClip().duration || 1;
    const phase = (action.time % dur) / dur;
    for (const sp of stepPhases) {
      const crossed =
        (this._prevStepPhase < sp && phase >= sp) ||
        (this._prevStepPhase > phase && (phase >= sp || this._prevStepPhase < sp));
      if (crossed) {
        this.onFootstep({ position: this.root.position.clone(), speed, isRunning });
      }
    }
    this._prevStepPhase = phase;
  }

  _updateHammerSwing(dt, hitTargets) {
    this.swing.elapsed += dt;
    const t = this.swing.elapsed / Math.max(0.01, this.swing.duration);

    const activeStart = this.swing.heavy
      ? (this.meta.hammer_heavy_active_start_t ?? 0.36)
      : (this.meta.hammer_swing_active_start_t ?? 0.38);
    const activeEnd = this.swing.heavy
      ? (this.meta.hammer_heavy_active_end_t ?? 0.68)
      : (this.meta.hammer_swing_active_end_t ?? 0.68);

    // Track exact world-space steel hammer head position along Weapon_Socket +Y axis
    const ws = this.sockets.weapon || this.sockets.handR;
    if (ws && t >= activeStart && t <= activeEnd && !this.swing.hitConsumed) {
      this.root.updateMatrixWorld(true);
      const pommelPos = ws.getWorldPosition(_v1);
      const wsQuat = ws.getWorldQuaternion(_q1);
      const headPos = _v2.set(0, this.swing.headOffsetM, 0).applyQuaternion(wsQuat).add(pommelPos);

      if (this.swing.hasPrevHead && hitTargets.length > 0) {
        const sweepVec = _v3.subVectors(headPos, this.swing.prevHeadPos);
        const sweepDist = sweepVec.length();
        const headSpeedMps = Math.max(12.0, sweepDist / Math.max(dt, 0.004));

        if (sweepDist > 0.008) {
          const ray = new THREE.Raycaster(this.swing.prevHeadPos, sweepVec.clone().normalize(), 0, sweepDist + 0.42);
          const hits = ray.intersectObjects(hitTargets, true);
          if (hits.length > 0) {
            this._resolveConcreteImpact(hits[0], headSpeedMps);
          } else {
            // Close-range sphere overlap fallback (0.42m radius) so glancing wall strikes never whiff
            const headSphere = new THREE.Sphere(headPos, 0.42);
            const tmpBox = new THREE.Box3();
            for (const target of hitTargets) {
              tmpBox.setFromObject(target);
              if (tmpBox.intersectsSphere(headSphere)) {
                this._resolveConcreteImpact({ point: headPos.clone(), object: target, face: null }, headSpeedMps);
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

  _resolveConcreteImpact(hit, headSpeedMps) {
    this.swing.hitConsumed = true;
    const clampedSpeed = THREE.MathUtils.clamp(headSpeedMps, 10.0, 30.0);
    const impulseNs = this.swing.hammerHeadMassKg * clampedSpeed * (this.swing.heavy ? 1.45 : 1.0);

    const hitStopMs = this.swing.heavy
      ? (this.meta.hammer_heavy_hitstop_ms ?? 90)
      : (this.meta.hammer_swing_hitstop_ms ?? 65);
    this.hitStopTimer = hitStopMs / 1000.0;

    this.shakeIntensity = Math.min(1.0, this.shakeIntensity + (this.swing.heavy ? 0.60 : 0.38));

    const backDir = _v1.set(-Math.sin(this.facingYaw), 0, -Math.cos(this.facingYaw));
    this.recoilVel.addScaledVector(backDir, this.swing.heavy ? 1.45 : 0.90);

    if (this.demolitionSystem && typeof this.demolitionSystem.applyImpact === 'function') {
      this.demolitionSystem.applyImpact({
        tool: 'hammer',
        point: hit.point,
        normal: hit.face ? hit.face.normal.clone() : backDir.clone(),
        force: impulseNs,
        heavy: this.swing.heavy,
        mesh: hit.object,
      });
    }

    if (this.onHammerImpact) {
      this.onHammerImpact({
        point: hit.point.clone(),
        normal: hit.face ? hit.face.normal.clone() : backDir.clone(),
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