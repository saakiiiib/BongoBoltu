/**
 * becoPhysicsController.js (v2) — Real-Life 20-Ton Hydraulic Crawler Excavator ("Beco") Physics Controller
 * Pairs directly with `public/assets/models/beco-excavator.glb` (12 bones + telescoping hydraulics)
 * and `muralDemolitionSystem.js` (v4).
 *
 * v2 Real-Life Physics Upgrades:
 *  1. Anti-Tip Planted 20.5-Ton Crawler Chassis:
 *     - Kinematic tracked undercarriage with critically damped suspension rock strictly clamped
 *       to +/-1.8 deg (+/-0.032 rad) so repeated concrete impacts NEVER tip, bounce, or fall over.
 *  2. Full-Range Live Interactive Hydraulics (reaches from ground plinth to 11.1m mural top!):
 *     - Turret (`Turret_Swing`): smooth 360-deg continuous hydraulic slew (yaw).
 *     - Boom (`Boom`): lifts smoothly from -22 deg (low dig) all the way up to +76 deg (high reach).
 *     - Dipper Stick (`Stick`): articulates from -95 deg (tucked) to +48 deg (high extension).
 *     - Rock Bucket (`Bucket`): full 155-deg curl/dump (-65 deg curled to +90 deg tilted up/forward).
 *     - Supports BOTH live mouse/key hydraulic aiming (`aimYaw` / `aimPitch` or direct `boomInput` /
 *       `stickInput` / `bucketInput`) AND canned demolition attacks (`wall_smash`, `high_rip`, `scoop`).
 *  3. Continuous Swept 5-Tooth Rock Bucket Impact Engine:
 *     - Tracks `Bucket_Tip_Socket` world velocity in BOTH manual hydraulic swings and canned attacks,
 *       with swept raycast + 0.55m sphere fallback so teeth always shear mural concrete reliably.
 */

import * as THREE from 'three';

const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _box = new THREE.Box3();
const _sphere = new THREE.Sphere();

export class BecoPhysicsController {
  /**
   * @param {Object} opts
   * @param {THREE.Object3D} opts.becoRoot        GLTF scene root from beco-excavator.glb
   * @param {THREE.AnimationClip[]} opts.clips    GLTF animations array
   * @param {Object} opts.rapier                  Initialized @dimforge/rapier3d-compat module
   * @param {Object} opts.world                   Active RAPIER.World instance
   * @param {THREE.Vector3} [opts.startPos]       Spawn world position
   * @param {number} [opts.startYaw]              Initial heading in radians
   * @param {Object} [opts.demolitionSystem]      Optional MuralDemolitionSystem (v4) instance
   * @param {Function} [opts.onBucketImpact]      Callback ({ point, normal, impulse, attackType })
   */
  constructor({
    becoRoot,
    clips = [],
    rapier,
    world,
    startPos = new THREE.Vector3(0, 0, 0),
    startYaw = 0,
    demolitionSystem = null,
    onBucketImpact = null,
  }) {
    this.RAPIER = rapier;
    this.world = world;
    this.root = becoRoot;
    this.demolitionSystem = demolitionSystem;
    this.onBucketImpact = onBucketImpact;

    this.rig = becoRoot.getObjectByName('BecoRig') || becoRoot;
    this.meta = this.rig.userData || {};

    // Resolve all hydraulic arm bones & tip socket
    this.bucketTipSocket = becoRoot.getObjectByName('Bucket_Tip_Socket');
    this.turretBone = becoRoot.getObjectByName('Turret_Swing');
    this.boomBone = becoRoot.getObjectByName('Boom');
    this.stickBone = becoRoot.getObjectByName('Stick');
    this.bucketBone = becoRoot.getObjectByName('Bucket');

    // Capture rest quaternions so live hydraulic offsets compose cleanly with bind pose
    this._restQuats = {
      turret: this.turretBone ? this.turretBone.quaternion.clone() : new THREE.Quaternion(),
      boom: this.boomBone ? this.boomBone.quaternion.clone() : new THREE.Quaternion(),
      stick: this.stickBone ? this.stickBone.quaternion.clone() : new THREE.Quaternion(),
      bucket: this.bucketBone ? this.bucketBone.quaternion.clone() : new THREE.Quaternion(),
    };

    // Hide any COL_* proxy meshes inside the visual scene
    becoRoot.traverse((obj) => {
      if (obj.name && obj.name.startsWith('COL_')) {
        obj.visible = false;
      }
    });

    // Heavy 20.5-ton Rapier kinematic track body (NEVER tips or falls on wall impact!)
    this.trackHalfW = (this.meta.track_width_m ?? 2.98) * 0.5;
    this.trackHalfL = (this.meta.track_length_m ?? 4.45) * 0.5;
    this.trackHalfH = 0.47;

    const bodyDesc = rapier.RigidBodyDesc.kinematicPositionBased().setTranslation(
      startPos.x,
      startPos.y + this.trackHalfH,
      startPos.z
    );
    this.body = world.createRigidBody(bodyDesc);
    const colDesc = rapier.ColliderDesc.cuboid(this.trackHalfW, this.trackHalfH, this.trackHalfL)
      .setFriction(1.6)
      .setRestitution(0.0);
    this.collider = world.createCollider(colDesc, this.body);

    this.crawler = world.createCharacterController(0.04);
    this.crawler.enableAutostep(0.45, 0.35, true);
    this.crawler.enableSnapToGround(0.5);
    this.crawler.setApplyImpulsesToDynamicBodies(true);
    this.crawler.setCharacterMass(this.meta.mass_kg ?? 20500.0);

    // Heavy tank-track drive state
    this.yaw = startYaw;
    this.forwardSpeed = 0;
    this.turnRate = 0;
    this.maxSpeedMps = 2.6;
    this.maxTurnRad = 0.72;

    // Critically-damped, strictly clamped anti-tip chassis suspension rock (+/-1.8 deg max)
    this.chassisPitchRock = 0;
    this.chassisPitchVel = 0;
    this.maxChassisRockRad = THREE.MathUtils.degToRad(1.8);

    // Real-life live hydraulic joint state (radians, additive to bind pose)
    this.hydraulics = {
      turretYaw: 0,      // Continuous 360-deg slew
      boomLift: 0.12,    // Range: -0.38 rad (-22 deg) to +1.33 rad (+76 deg high reach!)
      stickExt: 0.0,     // Range: -1.65 rad (-95 deg) to +0.84 rad (+48 deg full reach)
      bucketCurl: 0.0,   // Range: -1.13 rad (-65 deg) to +1.57 rad (+90 deg overhead pry)
      turretRate: 0,
      boomRate: 0,
      stickRate: 0,
      bucketRate: 0,
    };

    this.limits = {
      boomMin: THREE.MathUtils.degToRad(-22),
      boomMax: THREE.MathUtils.degToRad(76),
      stickMin: THREE.MathUtils.degToRad(-95),
      stickMax: THREE.MathUtils.degToRad(48),
      bucketMin: THREE.MathUtils.degToRad(-65),
      bucketMax: THREE.MathUtils.degToRad(90),
    };

    // Animation Mixer (used for Idle + optional canned demolition sequences)
    this.mixer = new THREE.AnimationMixer(this.root);
    this.actions = {};
    for (const clip of clips) {
      this.actions[clip.name] = this.mixer.clipAction(clip);
    }
    this.currentAnim = null;
    this.playAnim('Beco_Idle', 0.0);

    // Swept 5-tooth rock bucket demolition state (active in BOTH manual & canned modes)
    this.attack = {
      active: false,
      type: null,
      elapsed: 0,
      duration: 1.6,
      hitCooldown: 0,
      prevTipPos: new THREE.Vector3(),
      hasPrevTip: false,
      effectiveMassKg: 1850.0,
    };

    this.hitStopTimer = 0;
    this.shakeIntensity = 0;
    this.shakeOffset = new THREE.Vector3();
    this._qTmp = new THREE.Quaternion();
    this._axisX = new THREE.Vector3(1, 0, 0);
    this._axisY = new THREE.Vector3(0, 1, 0);
  }

  playAnim(name, fadeSec = 0.22) {
    if (this.currentAnim === name || !this.actions[name]) return;
    const next = this.actions[name];
    const prev = this.currentAnim ? this.actions[this.currentAnim] : null;
    next.reset().setEffectiveTimeScale(1).setEffectiveWeight(1).play();
    if (prev) prev.crossFadeTo(next, fadeSec, false);
    this.currentAnim = name;
  }

  /**
   * Trigger a heavy hydraulic excavator demolition attack.
   * @param {'wall_smash'|'high_rip'|'scoop'} type
   */
  triggerAttack(type = 'wall_smash') {
    if (this.attack.active) return false;
    const map = {
      wall_smash: 'Beco_WallSmash',
      high_rip: 'Beco_HighReachRip',
      scoop: 'Beco_ScoopRubble',
    };
    const clipName = map[type] || 'Beco_WallSmash';
    const act = this.actions[clipName];
    if (!act) return false;

    this.attack.active = true;
    this.attack.type = type;
    this.attack.elapsed = 0;
    this.attack.duration = act.getClip().duration;
    this.attack.hitCooldown = 0;
    this.attack.hasPrevTip = false;

    act.reset();
    act.setLoop(THREE.LoopOnce, 1);
    act.clampWhenFinished = true;
    this.playAnim(clipName, 0.14);
    return true;
  }

  /**
   * Per-frame heavy machinery update.
   * @param {number} dt Delta time in seconds
   * @param {Object} input
   *   - throttle: -1..1 (W/S track forward/reverse)
   *   - steer: -1..1 (A/D track pivot)
   *   - turretInput: -1..1 (manual turret slew left/right)
   *   - boomInput: -1..1 (manual boom down/up all the way to +76 deg)
   *   - stickInput: -1..1 (manual stick tuck/extend)
   *   - bucketInput: -1..1 (manual bucket curl/dump)
   *   - aimYaw: optional target world yaw for turret mouse-look tracking
   *   - aimPitch: optional target elevation (-0.3..+1.3 rad) to auto-coordinate boom + stick + bucket up to 11m!
   * @param {THREE.Object3D[]} [hitTargets] Mural chunk meshes for bucket-teeth demolition sweep
   */
  update(dt, input = {}, hitTargets = []) {
    const safeDt = Math.min(dt, 0.05);

    // 1. Heavy concrete crunch hit-stop (65ms micro-crawl)
    if (this.hitStopTimer > 0) {
      this.hitStopTimer = Math.max(0, this.hitStopTimer - safeDt);
      this._updateShake(safeDt);
      this.mixer.update(safeDt * 0.08);
      return;
    }

    // 2. Heavy Inertia Tank-Track Drive (planted on ground, zero tipping)
    const throttle = this.attack.active ? 0 : THREE.MathUtils.clamp(input.throttle || 0, -1, 1);
    const steer = this.attack.active ? 0 : THREE.MathUtils.clamp(input.steer || 0, -1, 1);

    this.forwardSpeed = THREE.MathUtils.lerp(this.forwardSpeed, throttle * this.maxSpeedMps, Math.min(1, 3.2 * safeDt));
    this.turnRate = THREE.MathUtils.lerp(this.turnRate, -steer * this.maxTurnRad, Math.min(1, 3.8 * safeDt));
    this.yaw += this.turnRate * safeDt;

    const dx = Math.sin(this.yaw) * this.forwardSpeed * safeDt;
    const dz = Math.cos(this.yaw) * this.forwardSpeed * safeDt;

    this.crawler.computeColliderMovement(this.collider, { x: dx, y: -0.6 * safeDt, z: dz });
    const move = this.crawler.computedMovement();
    const cur = this.body.translation();
    this.body.setNextKinematicTranslation({ x: cur.x + move.x, y: cur.y + move.y, z: cur.z + move.z });

    // Stiff, critically-damped 20.5-ton track suspension rock (strictly clamped to +/-1.8 deg!)
    const springK = 68.0;
    const dampC = 14.5;
    this.chassisPitchVel += (-springK * this.chassisPitchRock - dampC * this.chassisPitchVel) * safeDt;
    this.chassisPitchVel = THREE.MathUtils.clamp(this.chassisPitchVel, -0.24, 0.24);
    this.chassisPitchRock = THREE.MathUtils.clamp(
      this.chassisPitchRock + this.chassisPitchVel * safeDt,
      -this.maxChassisRockRad,
      this.maxChassisRockRad
    );

    this.root.position.set(cur.x + move.x, cur.y + move.y - this.trackHalfH, cur.z + move.z);
    this.root.rotation.set(this.chassisPitchRock, this.yaw, 0, 'YXZ');

    // 3. Advance mixer first, then layer live full-range hydraulic controls on top
    this.mixer.update(safeDt);
    this._updateLiveHydraulics(safeDt, input);

    // 4. Swept 5-tooth rock bucket demolition detection (works in BOTH canned attacks AND live hydraulic swings!)
    this._updateBucketSweep(safeDt, hitTargets);
    this._updateShake(safeDt);
  }

  _updateLiveHydraulics(dt, input) {
    const h = this.hydraulics;
    const lim = this.limits;

    // A) Mouse-look / aim-coordinated high-reach mode (when aimYaw / aimPitch provided)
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
      // Smoothly coordinate Boom (+76 deg), Stick (+48 deg), and Bucket (+90 deg) so looking UP lifts all the way to 11.1m!
      const elev = THREE.MathUtils.clamp(input.aimPitch, -0.4, 1.35);
      const targetBoom = THREE.MathUtils.clamp(elev * 1.05, lim.boomMin, lim.boomMax);
      const targetStick = THREE.MathUtils.clamp(elev * 0.62 - 0.15, lim.stickMin, lim.stickMax);
      const targetBucket = THREE.MathUtils.clamp(elev * 0.85, lim.bucketMin, lim.bucketMax);
      const rate = Math.min(1, 4.5 * dt);
      h.boomLift = THREE.MathUtils.lerp(h.boomLift, targetBoom, rate);
      h.stickExt = THREE.MathUtils.lerp(h.stickExt, targetStick, rate);
      h.bucketCurl = THREE.MathUtils.lerp(h.bucketCurl, targetBucket, rate);
    } else {
      // Direct ISO joystick / keyboard hydraulic control
      h.boomRate = THREE.MathUtils.lerp(h.boomRate, (input.boomInput || 0) * 0.95, Math.min(1, 6.0 * dt));
      h.stickRate = THREE.MathUtils.lerp(h.stickRate, (input.stickInput || 0) * 1.15, Math.min(1, 6.0 * dt));
      h.bucketRate = THREE.MathUtils.lerp(h.bucketRate, (input.bucketInput || 0) * 1.55, Math.min(1, 7.0 * dt));

      h.boomLift = THREE.MathUtils.clamp(h.boomLift + h.boomRate * dt, lim.boomMin, lim.boomMax);
      h.stickExt = THREE.MathUtils.clamp(h.stickExt + h.stickRate * dt, lim.stickMin, lim.stickMax);
      h.bucketCurl = THREE.MathUtils.clamp(h.bucketCurl + h.bucketRate * dt, lim.bucketMin, lim.bucketMax);
    }

    // Apply live hydraulic offsets onto rig bones (additive during canned attacks, direct during manual control)
    if (this.turretBone) {
      this._qTmp.setFromAxisAngle(this._axisY, h.turretYaw);
      if (this.attack.active) {
        this.turretBone.quaternion.multiply(this._qTmp);
      } else {
        this.turretBone.quaternion.copy(this._restQuats.turret).multiply(this._qTmp);
      }
    }
    if (this.boomBone) {
      this._qTmp.setFromAxisAngle(this._axisX, h.boomLift);
      if (this.attack.active) {
        this.boomBone.quaternion.multiply(this._qTmp);
      } else {
        this.boomBone.quaternion.copy(this._restQuats.boom).multiply(this._qTmp);
      }
    }
    if (this.stickBone) {
      this._qTmp.setFromAxisAngle(this._axisX, h.stickExt);
      if (this.attack.active) {
        this.stickBone.quaternion.multiply(this._qTmp);
      } else {
        this.stickBone.quaternion.copy(this._restQuats.stick).multiply(this._qTmp);
      }
    }
    if (this.bucketBone) {
      this._qTmp.setFromAxisAngle(this._axisX, h.bucketCurl);
      if (this.attack.active) {
        this.bucketBone.quaternion.multiply(this._qTmp);
      } else {
        this.bucketBone.quaternion.copy(this._restQuats.bucket).multiply(this._qTmp);
      }
    }
  }

  _updateBucketSweep(dt, hitTargets) {
    this.attack.hitCooldown = Math.max(0, this.attack.hitCooldown - dt);

    if (this.attack.active) {
      this.attack.elapsed += dt;
    }
    const t = this.attack.active ? this.attack.elapsed / Math.max(0.01, this.attack.duration) : 0.5;
    const inCannedWindow = !this.attack.active || (t >= 0.30 && t <= 0.76);

    if (this.bucketTipSocket && inCannedWindow) {
      this.root.updateMatrixWorld(true);
      const tipPos = this.bucketTipSocket.getWorldPosition(_v1);

      if (this.attack.hasPrevTip && this.attack.hitCooldown <= 0 && hitTargets.length > 0) {
        const sweep = _v2.subVectors(tipPos, this.attack.prevTipPos);
        const dist = sweep.length();
        const speedMps = dist / Math.max(dt, 0.008);

        // Trigger impact on any brisk bucket motion (>1.4 m/s manual or any canned sweep)
        if (dist > 0.018 && (this.attack.active || speedMps > 1.4)) {
          const ray = new THREE.Raycaster(this.attack.prevTipPos, sweep.clone().normalize(), 0, dist + 0.75);
          const hits = ray.intersectObjects(hitTargets, true);
          if (hits.length > 0) {
            this._resolveBucketImpact(hits[0], speedMps);
          } else {
            // Sphere proximity fallback (0.55m bucket teeth radius) so glancing blows never whiff
            _sphere.set(tipPos, 0.55);
            for (const target of hitTargets) {
              _box.setFromObject(target);
              if (_box.intersectsSphere(_sphere)) {
                this._resolveBucketImpact({ point: tipPos.clone(), object: target, face: null }, speedMps);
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
      this.playAnim('Beco_Idle', 0.24);
    }
  }

  _resolveBucketImpact(hit, speedMps) {
    this.attack.hitCooldown = 0.12;
    const clampedSpeed = THREE.MathUtils.clamp(speedMps, 4.5, 16.0);
    const impulseNs = this.attack.effectiveMassKg * clampedSpeed;

    this.hitStopTimer = 0.065;
    this.shakeIntensity = Math.min(1.0, this.shakeIntensity + 0.65);

    // Subtle, heavily damped 20-ton recoil thud (NEVER tips or flips the machine!)
    this.chassisPitchVel = THREE.MathUtils.clamp(this.chassisPitchVel - 0.14, -0.24, 0.24);

    const normal = hit.face ? hit.face.normal.clone() : _v3.set(-Math.sin(this.yaw), 0, -Math.cos(this.yaw));
    if (this.demolitionSystem && typeof this.demolitionSystem.applyImpact === 'function') {
      this.demolitionSystem.applyImpact({
        tool: 'excavator',
        point: hit.point,
        normal,
        force: impulseNs,
        radius: 1.4,
        mesh: hit.object,
      });
    }

    if (this.onBucketImpact) {
      this.onBucketImpact({
        point: hit.point.clone(),
        normal,
        impulse: impulseNs,
        attackType: this.attack.type || 'hydraulic_manual',
      });
    }
  }

  _updateShake(dt) {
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