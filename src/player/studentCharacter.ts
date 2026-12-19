import * as THREE from 'three';

export type PlayerTool = 'hammer' | 'spray' | 'hands';

/**
 * Articulated procedural university student character (grounded at y = 0, ~1.72 m tall)
 * with backpack, right-hand PBR sledgehammer, swappable spray can prop, and smooth
 * walk / sprint / idle / two-handed hammer swing / spray / carry / throw animations.
 */
export class StudentCharacter {
  public readonly group = new THREE.Group();

  private readonly torsoPivot = new THREE.Group();
  private readonly headPivot = new THREE.Group();
  private readonly leftShoulder = new THREE.Group();
  private readonly leftElbow = new THREE.Group();
  private readonly rightShoulder = new THREE.Group();
  private readonly rightElbow = new THREE.Group();
  private readonly leftHip = new THREE.Group();
  private readonly leftKnee = new THREE.Group();
  private readonly rightHip = new THREE.Group();
  private readonly rightKnee = new THREE.Group();

  private readonly hammerGroup = new THREE.Group();
  private readonly sprayCanGroup = new THREE.Group();
  private readonly sprayCapMat: THREE.MeshStandardMaterial;

  private walkPhase = 0;
  private idleTime = 0;
  private swingTimer = -1;
  private readonly swingDuration = 0.42;
  private swingHitFired = false;
  private onSwingHit: (() => void) | null = null;
  private throwTimer = -1;
  private readonly throwDuration = 0.30;

  constructor() {
    this.group.name = 'student-character';

    const skinMat = new THREE.MeshStandardMaterial({ color: 0xb9805b, roughness: 0.72, metalness: 0.0 });
    const hairMat = new THREE.MeshStandardMaterial({ color: 0x161412, roughness: 0.85, metalness: 0.04 });
    const hoodieMat = new THREE.MeshStandardMaterial({ color: 0x1e3a5f, roughness: 0.82, metalness: 0.02 });
    const hoodieAccentMat = new THREE.MeshStandardMaterial({ color: 0xd9a441, roughness: 0.65, metalness: 0.1 });
    const jeansMat = new THREE.MeshStandardMaterial({ color: 0x262f3d, roughness: 0.88, metalness: 0.02 });
    const shoeMat = new THREE.MeshStandardMaterial({ color: 0xe5e7eb, roughness: 0.62, metalness: 0.04 });
    const soleMat = new THREE.MeshStandardMaterial({ color: 0x22262b, roughness: 0.85, metalness: 0.02 });
    const packMat = new THREE.MeshStandardMaterial({ color: 0x3b332c, roughness: 0.86, metalness: 0.04 });
    const packStrapMat = new THREE.MeshStandardMaterial({ color: 0x201d1a, roughness: 0.8 });

    // Torso pivot at hip height (y = 0.88)
    this.torsoPivot.position.set(0, 0.88, 0);
    this.group.add(this.torsoPivot);

    // Torso / university hoodie
    const chest = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.48, 0.25), hoodieMat);
    chest.position.y = 0.28;
    chest.castShadow = true;
    chest.receiveShadow = true;
    this.torsoPivot.add(chest);

    const waist = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.18, 0.22), hoodieMat);
    waist.position.y = 0.06;
    waist.castShadow = true;
    this.torsoPivot.add(waist);

    // Gold/amber accent stripe along collar & hoodie drawstrings visible from front/side
    const collar = new THREE.Mesh(new THREE.CylinderGeometry(0.10, 0.125, 0.07, 12), hoodieAccentMat);
    collar.position.set(0, 0.525, 0.01);
    this.torsoPivot.add(collar);

    // Backpack (prominent silhouette from third-person over-shoulder view!)
    const packBody = new THREE.Mesh(new THREE.BoxGeometry(0.30, 0.39, 0.15), packMat);
    packBody.position.set(0, 0.29, 0.19);
    packBody.castShadow = true;
    packBody.receiveShadow = true;
    this.torsoPivot.add(packBody);

    const packPocket = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.18, 0.05), packStrapMat);
    packPocket.position.set(0, 0.19, 0.275);
    this.torsoPivot.add(packPocket);

    for (const sx of [-0.145, 0.145]) {
      const strap = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.42, 0.27), packStrapMat);
      strap.position.set(sx, 0.31, 0.015);
      this.torsoPivot.add(strap);
    }

    // Neck & Head
    this.headPivot.position.set(0, 0.56, 0);
    this.torsoPivot.add(this.headPivot);

    const neck = new THREE.Mesh(new THREE.CylinderGeometry(0.062, 0.07, 0.10, 10), skinMat);
    neck.position.y = 0.03;
    this.headPivot.add(neck);

    const head = new THREE.Mesh(new THREE.SphereGeometry(0.135, 16, 14), skinMat);
    head.position.set(0, 0.18, 0);
    head.scale.set(0.92, 1.06, 0.98);
    head.castShadow = true;
    this.headPivot.add(head);

    // Hair cap + swept front volume (local -Z is forward!)
    const hairBack = new THREE.Mesh(new THREE.SphereGeometry(0.142, 14, 12, 0, Math.PI * 2, 0, Math.PI * 0.62), hairMat);
    hairBack.position.set(0, 0.20, 0.015);
    hairBack.rotation.x = 0.28;
    hairBack.scale.set(0.95, 1.02, 1.02);
    hairBack.castShadow = true;
    this.headPivot.add(hairBack);

    const glassesMat = new THREE.MeshStandardMaterial({ color: 0x15181c, roughness: 0.3, metalness: 0.5 });
    const glasses = new THREE.Mesh(new THREE.BoxGeometry(0.19, 0.032, 0.025), glassesMat);
    glasses.position.set(0, 0.185, -0.125);
    this.headPivot.add(glasses);

    // Left Arm rig (shoulder -> upper arm -> elbow -> forearm -> hand)
    this.leftShoulder.position.set(-0.26, 0.45, 0);
    this.torsoPivot.add(this.leftShoulder);
    const lUpper = new THREE.Mesh(new THREE.CapsuleGeometry(0.058, 0.22, 5, 8), hoodieMat);
    lUpper.position.y = -0.15;
    lUpper.castShadow = true;
    this.leftShoulder.add(lUpper);

    this.leftElbow.position.set(0, -0.29, 0);
    this.leftShoulder.add(this.leftElbow);
    const lFore = new THREE.Mesh(new THREE.CapsuleGeometry(0.05, 0.20, 5, 8), hoodieMat);
    lFore.position.y = -0.13;
    lFore.castShadow = true;
    this.leftElbow.add(lFore);
    const lHand = new THREE.Mesh(new THREE.SphereGeometry(0.05, 10, 8), skinMat);
    lHand.position.y = -0.26;
    this.leftElbow.add(lHand);

    // Right Arm rig
    this.rightShoulder.position.set(0.26, 0.45, 0);
    this.torsoPivot.add(this.rightShoulder);
    const rUpper = new THREE.Mesh(new THREE.CapsuleGeometry(0.058, 0.22, 5, 8), hoodieMat);
    rUpper.position.y = -0.15;
    rUpper.castShadow = true;
    this.rightShoulder.add(rUpper);

    this.rightElbow.position.set(0, -0.29, 0);
    this.rightShoulder.add(this.rightElbow);
    const rFore = new THREE.Mesh(new THREE.CapsuleGeometry(0.05, 0.20, 5, 8), hoodieMat);
    rFore.position.y = -0.13;
    rFore.castShadow = true;
    this.rightElbow.add(rFore);
    const rHand = new THREE.Mesh(new THREE.SphereGeometry(0.05, 10, 8), skinMat);
    rHand.position.y = -0.26;
    this.rightElbow.add(rHand);

    // PBR Sledgehammer mounted inside right hand
    this.buildSledgehammer();
    this.hammerGroup.position.set(0, -0.26, -0.02);
    this.rightElbow.add(this.hammerGroup);

    // Spray can prop mounted inside right hand (toggled by active tool)
    this.sprayCapMat = new THREE.MeshStandardMaterial({ color: 0xdc2626, roughness: 0.35, metalness: 0.08 });
    this.buildSprayCan();
    this.sprayCanGroup.position.set(0, -0.26, -0.04);
    this.sprayCanGroup.visible = false;
    this.rightElbow.add(this.sprayCanGroup);

    // Left Leg rig (hip -> thigh -> knee -> calf -> sneaker)
    this.leftHip.position.set(-0.11, 0.88, 0);
    this.group.add(this.leftHip);
    const lThigh = new THREE.Mesh(new THREE.CapsuleGeometry(0.075, 0.30, 5, 8), jeansMat);
    lThigh.position.y = -0.22;
    lThigh.castShadow = true;
    this.leftHip.add(lThigh);

    this.leftKnee.position.set(0, -0.44, 0);
    this.leftHip.add(this.leftKnee);
    const lCalf = new THREE.Mesh(new THREE.CapsuleGeometry(0.064, 0.28, 5, 8), jeansMat);
    lCalf.position.y = -0.20;
    lCalf.castShadow = true;
    this.leftKnee.add(lCalf);
    this.addShoe(this.leftKnee, shoeMat, soleMat);

    // Right Leg rig
    this.rightHip.position.set(0.11, 0.88, 0);
    this.group.add(this.rightHip);
    const rThigh = new THREE.Mesh(new THREE.CapsuleGeometry(0.075, 0.30, 5, 8), jeansMat);
    rThigh.position.y = -0.22;
    rThigh.castShadow = true;
    this.rightHip.add(rThigh);

    this.rightKnee.position.set(0, -0.44, 0);
    this.rightHip.add(this.rightKnee);
    const rCalf = new THREE.Mesh(new THREE.CapsuleGeometry(0.064, 0.28, 5, 8), jeansMat);
    rCalf.position.y = -0.20;
    rCalf.castShadow = true;
    this.rightKnee.add(rCalf);
    this.addShoe(this.rightKnee, shoeMat, soleMat);
  }

  private addShoe(knee: THREE.Group, upperMat: THREE.Material, soleMat: THREE.Material): void {
    const upper = new THREE.Mesh(new THREE.BoxGeometry(0.115, 0.085, 0.22), upperMat);
    upper.position.set(0, -0.39, -0.045);
    upper.castShadow = true;
    const sole = new THREE.Mesh(new THREE.BoxGeometry(0.122, 0.032, 0.235), soleMat);
    sole.position.set(0, -0.426, -0.045);
    knee.add(upper, sole);
  }

  private buildSledgehammer(): void {
    const woodMat = new THREE.MeshStandardMaterial({
      color: 0xa47449,
      roughness: 0.72,
      metalness: 0.02,
      envMapIntensity: 0.35,
    });
    const gripMat = new THREE.MeshStandardMaterial({
      color: 0x1e2124,
      roughness: 0.9,
      metalness: 0.02,
    });
    const steelMat = new THREE.MeshStandardMaterial({
      color: 0x6b7280,
      roughness: 0.32,
      metalness: 0.88,
      envMapIntensity: 1.35,
    });

    // Turned hickory handle extending forward (-Z) from grip
    const handleLen = 0.86;
    const handle = new THREE.Mesh(new THREE.CylinderGeometry(0.019, 0.022, handleLen, 10), woodMat);
    handle.rotation.x = Math.PI / 2;
    handle.position.set(0, 0, -0.28);
    handle.castShadow = true;
    this.hammerGroup.add(handle);

    // Rubber grip wrap near hand
    const grip = new THREE.Mesh(new THREE.CylinderGeometry(0.024, 0.024, 0.20, 10), gripMat);
    grip.rotation.x = Math.PI / 2;
    grip.position.set(0, 0, 0.03);
    this.hammerGroup.add(grip);

    // Forged steel neck collar/ferrule
    const collar = new THREE.Mesh(new THREE.CylinderGeometry(0.027, 0.024, 0.06, 10), steelMat);
    collar.rotation.x = Math.PI / 2;
    collar.position.set(0, 0, -0.66);
    this.hammerGroup.add(collar);

    // Heavy forged double-faced sledgehammer head
    const headCore = new THREE.Mesh(new THREE.BoxGeometry(0.11, 0.22, 0.11), steelMat);
    headCore.position.set(0, 0, -0.71);
    headCore.castShadow = true;
    this.hammerGroup.add(headCore);

    const topCap = new THREE.Mesh(new THREE.CylinderGeometry(0.048, 0.058, 0.032, 8), steelMat);
    topCap.position.set(0, 0.125, -0.71);
    const botCap = new THREE.Mesh(new THREE.CylinderGeometry(0.058, 0.048, 0.032, 8), steelMat);
    botCap.position.set(0, -0.125, -0.71);
    this.hammerGroup.add(topCap, botCap);

    // Slight natural forward carry pitch
    this.hammerGroup.rotation.set(0.32, 0.08, -0.12);
  }

  private buildSprayCan(): void {
    const bodyMat = new THREE.MeshStandardMaterial({
      color: 0xd1d5db,
      roughness: 0.26,
      metalness: 0.72,
      envMapIntensity: 1.15,
    });
    const can = new THREE.Mesh(new THREE.CylinderGeometry(0.042, 0.042, 0.21, 14), bodyMat);
    can.position.set(0, 0.04, 0);
    can.rotation.x = Math.PI / 2;
    const cap = new THREE.Mesh(new THREE.CylinderGeometry(0.043, 0.043, 0.055, 14), this.sprayCapMat);
    cap.position.set(0, 0.04, -0.12);
    cap.rotation.x = Math.PI / 2;
    const nozzle = new THREE.Mesh(
      new THREE.CylinderGeometry(0.012, 0.014, 0.028, 10),
      new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.4 })
    );
    nozzle.position.set(0, 0.04, -0.155);
    nozzle.rotation.x = Math.PI / 2;
    this.sprayCanGroup.add(can, cap, nozzle);
  }

  setTool(tool: PlayerTool): void {
    this.hammerGroup.visible = tool === 'hammer';
    this.sprayCanGroup.visible = tool === 'spray';
  }

  setSprayColor(hex: string): void {
    this.sprayCapMat.color.set(hex);
  }

  /** Trigger a two-handed hammer swing; callback fires right at the impact frame */
  triggerSwing(onHit?: () => void): boolean {
    if (this.swingTimer >= 0) return false;
    this.swingTimer = 0;
    this.swingHitFired = false;
    this.onSwingHit = onHit ?? null;
    return true;
  }

  triggerThrow(): void {
    this.throwTimer = 0;
  }

  update(
    dt: number,
    opts: {
      speed: number;
      sprinting: boolean;
      pitch: number;
      tool: PlayerTool;
      isSpraying: boolean;
      isHoldingChunk: boolean;
    }
  ): void {
    this.idleTime += dt;
    const moveFactor = Math.min(1, opts.speed / 4.8);
    const freq = opts.sprinting ? 11.5 : 8.2;
    if (moveFactor > 0.04) {
      this.walkPhase += dt * freq * Math.max(0.6, moveFactor);
    }

    const stride = Math.sin(this.walkPhase) * moveFactor;
    const liftL = Math.max(0, Math.cos(this.walkPhase)) * moveFactor;
    const liftR = Math.max(0, -Math.cos(this.walkPhase)) * moveFactor;

    // Legs walk/sprint cycle
    const hipAmp = opts.sprinting ? 0.72 : 0.48;
    this.leftHip.rotation.x = stride * hipAmp;
    this.rightHip.rotation.x = -stride * hipAmp;
    this.leftKnee.rotation.x = -liftL * (opts.sprinting ? 0.78 : 0.42);
    this.rightKnee.rotation.x = -liftR * (opts.sprinting ? 0.78 : 0.42);

    // Subtle body bounce & forward lean
    const bounce = Math.abs(Math.sin(this.walkPhase)) * 0.055 * moveFactor;
    const breath = Math.sin(this.idleTime * 2.1) * 0.008;
    this.torsoPivot.position.y = 0.88 + bounce + breath;
    this.torsoPivot.rotation.x = -(opts.sprinting ? 0.16 : 0.06) * moveFactor;
    this.torsoPivot.rotation.y = -stride * 0.08;
    this.torsoPivot.rotation.z = 0;

    // Head tracks camera vertical pitch gently
    this.headPivot.rotation.x = THREE.MathUtils.clamp(opts.pitch * 0.55, -0.35, 0.45);
    this.headPivot.rotation.y = stride * 0.04;

    // Default arm poses per tool
    if (opts.tool === 'hammer') {
      this.rightShoulder.rotation.set(0.62 - stride * 0.08, -0.22, -0.18);
      this.rightElbow.rotation.set(0.72, 0, 0);
      this.leftShoulder.rotation.set(0.55 + stride * 0.08, 0.36, 0.22);
      this.leftElbow.rotation.set(0.85, 0, 0);
    } else if (opts.tool === 'spray') {
      const aimRaise = opts.isSpraying ? 1.48 + opts.pitch * 0.65 : 1.05 + opts.pitch * 0.45;
      this.rightShoulder.rotation.set(aimRaise, -0.08, -0.08);
      this.rightElbow.rotation.set(opts.isSpraying ? 0.18 : 0.48, 0, 0);
      this.leftShoulder.rotation.set(-stride * 0.35, 0.05, 0.10);
      this.leftElbow.rotation.set(0.28 + Math.abs(stride) * 0.2, 0, 0);
    } else {
      if (opts.isHoldingChunk) {
        this.rightShoulder.rotation.set(1.18 + opts.pitch * 0.4, -0.18, -0.12);
        this.rightElbow.rotation.set(0.32, 0, 0);
        this.leftShoulder.rotation.set(1.18 + opts.pitch * 0.4, 0.18, 0.12);
        this.leftElbow.rotation.set(0.32, 0, 0);
      } else {
        this.rightShoulder.rotation.set(-stride * 0.42, -0.04, -0.08);
        this.rightElbow.rotation.set(0.25 + liftL * 0.25, 0, 0);
        this.leftShoulder.rotation.set(stride * 0.42, 0.04, 0.08);
        this.leftElbow.rotation.set(0.25 + liftR * 0.25, 0, 0);
      }
    }

    // Two-handed overhead sledgehammer swing animation overlay
    if (this.swingTimer >= 0) {
      this.swingTimer += dt;
      const u = this.swingTimer / this.swingDuration;
      if (u >= 0.50 && !this.swingHitFired) {
        this.swingHitFired = true;
        this.onSwingHit?.();
      }
      if (u >= 1.0) {
        this.swingTimer = -1;
        this.onSwingHit = null;
      } else {
        // Phase 0..0.38: wind-up high overhead; 0.38..0.55: explosive strike; 0.55..1.0: recovery
        let swingPitch = 0;
        let torsoTwist = 0;
        let torsoLean = 0;
        if (u < 0.38) {
          const w = u / 0.38;
          const ease = w * w * (3 - 2 * w);
          swingPitch = ease * 1.95;
          torsoTwist = -ease * 0.38;
          torsoLean = ease * 0.16;
        } else if (u < 0.56) {
          const s = (u - 0.38) / 0.18;
          const ease = s * s;
          swingPitch = 1.95 - ease * 2.15;
          torsoTwist = -0.38 + ease * 0.72;
          torsoLean = 0.16 - ease * 0.40;
        } else {
          const r = (u - 0.56) / 0.44;
          const ease = 1 - Math.pow(1 - r, 2);
          swingPitch = -0.20 * (1 - ease);
          torsoTwist = 0.34 * (1 - ease);
          torsoLean = -0.24 * (1 - ease);
        }
        this.rightShoulder.rotation.set(0.62 + swingPitch, -0.24, -0.14);
        this.rightElbow.rotation.set(u < 0.45 ? 0.58 : 0.22, 0, 0);
        this.leftShoulder.rotation.set(0.58 + swingPitch * 0.92, 0.36, 0.24);
        this.leftElbow.rotation.set(u < 0.45 ? 0.65 : 0.28, 0, 0);
        this.torsoPivot.rotation.y += torsoTwist;
        this.torsoPivot.rotation.x += torsoLean;
      }
    }

    // Crisp throw snap animation overlay
    if (this.throwTimer >= 0) {
      this.throwTimer += dt;
      const u = this.throwTimer / this.throwDuration;
      if (u >= 1.0) {
        this.throwTimer = -1;
      } else {
        const snap = Math.sin(u * Math.PI);
        this.rightShoulder.rotation.x += snap * 0.85;
        this.leftShoulder.rotation.x += snap * 0.45;
        this.torsoPivot.rotation.x -= snap * 0.18;
      }
    }
  }
}
