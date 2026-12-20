import * as THREE from 'three';
import type { GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MURAL } from '../config';

export interface ExcavatorAttackEvent {
  worldPoint: THREE.Vector3;
  radiusM: number;
  forceScale: number;
  label: string;
}

/**
 * Playable excavator controller for `beco-excavator.glb`.
 * Supports E-to-enter/exit, WASD drive/steer, Q/mouse aim, Click/Space/Touch smash
 * using the GLB's real rigged animations (`Beco_Idle`, `Beco_WallSmash`,
 * `Beco_HighReachRip`, `Beco_ScoopRubble`) and `Bucket_Tip_Socket`.
 */
export class ExcavatorController {
  public readonly root = new THREE.Group();
  public active = false;
  public x: number;
  public z: number;
  public readonly baseY: number;
  public yaw: number;
  public readonly clipNames: string[];

  private readonly mixer: THREE.AnimationMixer | null = null;
  private readonly actions = new Map<string, THREE.AnimationAction>();
  private activeAction: THREE.AnimationAction | null = null;
  private activeClipName = '';
  private readonly bucketSocket: THREE.Object3D | null = null;

  private attackTimer = -1;
  private attackDuration = 1.6;
  private attackHitsFired = 0;
  private attackIndex = 0;
  private readonly attackOrder = ['Beco_WallSmash', 'Beco_HighReachRip', 'Beco_ScoopRubble'];
  private readonly tmpVec = new THREE.Vector3();

  constructor(gltf: GLTF, startX: number, startY: number, startZ: number, startYaw: number) {
    this.x = startX;
    this.z = startZ;
    this.baseY = startY;
    this.yaw = startYaw;
    this.clipNames = gltf.animations.map((a) => a.name);

    this.root.name = 'beco-excavator-glb';
    this.root.position.set(startX, startY, startZ);
    this.root.rotation.y = startYaw;
    this.root.add(gltf.scene);

    gltf.scene.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      if (/^COL_/i.test(obj.name)) {
        obj.visible = false;
        return;
      }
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
    });

    this.bucketSocket = gltf.scene.getObjectByName('Bucket_Tip_Socket') ?? null;

    if (gltf.animations.length > 0) {
      this.mixer = new THREE.AnimationMixer(gltf.scene);
      for (const clip of gltf.animations) {
        const action = this.mixer.clipAction(clip);
        if (/idle/i.test(clip.name)) {
          action.setLoop(THREE.LoopRepeat, Infinity);
        } else {
          action.setLoop(THREE.LoopOnce, 1);
          action.clampWhenFinished = true;
        }
        this.actions.set(clip.name, action);
      }
      this.playClip(this.actions.has('Beco_Idle') ? 'Beco_Idle' : this.clipNames[0], 0.05);
    }
  }

  private playClip(name: string, fadeSec = 0.16, forceRestart = false): void {
    if (!this.mixer || !name) return;
    if (this.activeClipName === name && !forceRestart) return;
    const next = this.actions.get(name);
    if (!next) return;
    if (this.activeAction && this.activeAction !== next) {
      this.activeAction.fadeOut(fadeSec);
    }
    next.reset().fadeIn(fadeSec).play();
    this.activeAction = next;
    this.activeClipName = name;
  }

  triggerDemolish(): boolean {
    if (this.attackTimer >= 0) return false;
    const available = this.attackOrder.filter((n) => this.actions.has(n));
    const clipName = available.length > 0
      ? available[this.attackIndex % available.length]
      : this.clipNames[0] ?? '';
    this.attackIndex++;
    const act = this.actions.get(clipName);
    this.attackDuration = act ? Math.max(1.0, Math.min(2.0, act.getClip().duration)) : 1.3;
    this.attackTimer = 0;
    this.attackHitsFired = 0;
    this.playClip(clipName, 0.12, true);
    return true;
  }

  getBucketWorldPos(out: THREE.Vector3): THREE.Vector3 {
    if (this.bucketSocket) {
      this.root.updateMatrixWorld(true);
      this.bucketSocket.getWorldPosition(out);
      return out;
    }
    // Fallback boom reach estimate along local +Z
    out.set(
      this.x + Math.sin(this.yaw) * 5.6,
      this.baseY + 4.2,
      this.z + Math.cos(this.yaw) * 5.6
    );
    return out;
  }

  getExitSpot(): { x: number; z: number } {
    // Place student cleanly outside the left side of the cab (local +X = left side facing +Z)
    return {
      x: this.x + Math.cos(this.yaw) * 2.9,
      z: this.z - Math.sin(this.yaw) * 2.9,
    };
  }

  /** Step drive controls, boom animation, and return demolish impact events during smash window */
  update(
    dt: number,
    input: { fwd: number; turn: number; turretAim: number },
    canDriveTo: (nx: number, nz: number) => boolean
  ): ExcavatorAttackEvent[] {
    const events: ExcavatorAttackEvent[] = [];

    if (this.active) {
      if (Math.abs(input.turn) > 0.05 || Math.abs(input.turretAim) > 0.001) {
        this.yaw -= input.turn * 1.35 * dt;
        this.yaw += input.turretAim;
      }
      if (Math.abs(input.fwd) > 0.05) {
        const spd = input.fwd * 4.8 * dt;
        const nx = this.x + Math.sin(this.yaw) * spd;
        const nz = this.z + Math.cos(this.yaw) * spd;
        if (canDriveTo(nx, nz)) {
          this.x = nx;
          this.z = nz;
        } else if (canDriveTo(nx, this.z)) {
          this.x = nx;
        } else if (canDriveTo(this.x, nz)) {
          this.z = nz;
        }
      }
    }

    this.root.position.set(this.x, this.baseY, this.z);
    this.root.rotation.y = this.yaw;

    if (this.attackTimer >= 0) {
      this.attackTimer += dt;
      const u = this.attackTimer / this.attackDuration;

      // Fire two heavy demolition pulses during the boom strike arc for unmistakable impact
      const triggerA = this.attackHitsFired === 0 && u >= 0.42;
      const triggerB = this.attackHitsFired === 1 && u >= 0.62;
      if (triggerA || triggerB) {
        this.attackHitsFired++;
        const tip = this.getBucketWorldPos(this.tmpVec).clone();

        // Check distance from boom reach tip to mural face so demolition works smoothly anywhere in reach
        const distTipToMural = Math.hypot(tip.x - MURAL.frontX, tip.z - MURAL.frontZ);
        const distBodyToMural = Math.hypot(this.x - MURAL.frontX, this.z - MURAL.frontZ);
        if (distTipToMural < 6.5 || distBodyToMural < 15.5) {
          // Aim smash spot onto the mural front plane at the bucket's height (or upper portrait on HighReachRip!)
          const isHigh = /HighReach/i.test(this.activeClipName);
          const targetY = isHigh
            ? 6.6 + (triggerB ? 1.8 : 0.0)
            : THREE.MathUtils.clamp(tip.y + (triggerB ? 0.8 : 0.0), 2.8, 9.2);

          // Project bucket lateral position across mural width so steering aims left/right!
          const mRightX = Math.cos(MURAL.yaw);
          const mRightZ = -Math.sin(MURAL.yaw);
          const rawSide = (tip.x - MURAL.frontX) * mRightX + (tip.z - MURAL.frontZ) * mRightZ;
          const clampedSide = THREE.MathUtils.clamp(rawSide, -MURAL.portraitW * 0.42, MURAL.portraitW * 0.42);
          const impactPt = new THREE.Vector3(
            MURAL.frontX + mRightX * clampedSide,
            targetY,
            MURAL.frontZ + mRightZ * clampedSide
          );

          events.push({
            worldPoint: impactPt,
            radiusM: isHigh ? 1.35 : 1.15,
            forceScale: 1.55,
            label: this.activeClipName || 'Beco_WallSmash',
          });
        }
      }

      if (u >= 1.0) {
        this.attackTimer = -1;
        this.playClip(this.actions.has('Beco_Idle') ? 'Beco_Idle' : this.clipNames[0], 0.25);
      }
    }

    this.mixer?.update(dt);
    return events;
  }
}
