import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { EXCAV_PITCH_MAX, EXCAV_PITCH_MIN, MAIN_GATE, MURAL, TOOL_TABLE } from './config';
import { LOW_STEPS_GROUPS, RapierPhysicsWorld, WORLD_GROUPS } from './physics/rapierWorld';
import { HeroPhysicsController } from './physics/heroPhysicsController';
import { BecoPhysicsController } from './physics/becoPhysicsController';
import { buildCampusBackdrop } from './world/campusBackdrop';
import { MuralDestructionGrid, type ShatterResult } from './mural/muralGrid';
import {
  VoronoiMuralSystem,
  type MuralShardsManifest,
  type MuralSystem,
} from './mural/voronoiMural';
import { DebrisAndDustPool } from './effects/debrisAndDust';
import { GroundSprayLayer } from './effects/groundSpray';
import { SoundEngine } from './audio/soundEngine';
import { StudentCharacter, type PlayerTool } from './player/studentCharacter';
import {
  WORLD_PLACEMENTS,
  loadDianaChattarGlb,
  loadExcavatorGltf,
  loadJsonSafe,
  loadMainGateGlb,
  loadMainGateSurroundingsGlb,
  loadMuralFracturedGltf,
  loadMuralStructureGlb,
  loadRubbleSubChunksGltf,
  loadStudentHeroGltf,
  loadTextureSafe,
  loadToolGltf,
  type WorldGlbPlacement,
} from './world/glbModels';
import { createToolTable, type ToolKind, type ToolTable } from './world/toolTable';

interface SimpleCircleObstacle {
  x: number;
  z: number;
  radius: number;
}

interface GatePolygonObstacle {
  id: string;
  x: number;
  z: number;
  radius?: number;
  polygon?: [number, number][];
}

function pointInPolygonXZ(x: number, z: number, poly: [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, zi] = poly[i];
    const [xj, zj] = poly[j];
    if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi + 1e-9) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function pointInExpandedPolygon(x: number, z: number, poly: [number, number][], pad: number): boolean {
  if (pointInPolygonXZ(x, z, poly)) return true;
  for (let i = 0; i < poly.length - 1; i++) {
    const [ax, az] = poly[i];
    const [bx, bz] = poly[i + 1];
    const dx = bx - ax;
    const dz = bz - az;
    const lenSq = dx * dx + dz * dz;
    const t = lenSq > 1e-9 ? Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / lenSq)) : 0;
    if (Math.hypot(x - (ax + t * dx), z - (az + t * dz)) < pad) return true;
  }
  return false;
}

/** Controlled LDR gradient sky dome (strictly clamped <= 0.96 linear radiance — zero solar blowout). */
function createGradientSkyDome(sunDir: THREE.Vector3, radius: number): THREE.Mesh {
  const geo = new THREE.SphereGeometry(radius, 32, 20);
  const mat = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
    uniforms: {
      uZenith: { value: new THREE.Color(0x2864ad) },
      uMid: { value: new THREE.Color(0x5290d0) },
      uHorizon: { value: new THREE.Color(0xa6caea) },
      uGround: { value: new THREE.Color(0x36492a) },
      uSunDir: { value: sunDir.clone().normalize() },
      uSunTint: { value: new THREE.Color(0xffe7bd) },
    },
    vertexShader: /* glsl */ `
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uZenith;
      uniform vec3 uMid;
      uniform vec3 uHorizon;
      uniform vec3 uGround;
      uniform vec3 uSunDir;
      uniform vec3 uSunTint;
      varying vec3 vDir;
      void main() {
        vec3 d = normalize(vDir);
        float h = d.y;
        vec3 col;
        if (h >= 0.0) {
          vec3 lowMix = mix(uHorizon, uMid, smoothstep(0.0, 0.28, h));
          col = mix(lowMix, uZenith, smoothstep(0.22, 0.85, h));
          float sunDot = max(dot(d, normalize(uSunDir)), 0.0);
          col += uSunTint * pow(sunDot, 48.0) * 0.26;
          col += uSunTint * smoothstep(0.997, 0.9994, sunDot) * 0.34;
        } else {
          col = mix(uHorizon * 0.78, uGround, smoothstep(0.0, -0.22, h));
        }
        gl_FragColor = vec4(clamp(col, vec3(0.0), vec3(0.96)), 1.0);
      }
    `,
  });
  return new THREE.Mesh(geo, mat);
}

const MS_POS = WORLD_PLACEMENTS.muralStructure;
const MS_COS = Math.cos(MS_POS.yaw);
const MS_SIN = Math.sin(MS_POS.yaw);

function getGroundHeightAt(wx: number, wz: number): number {
  const dx = wx - MS_POS.x;
  const dz = wz - MS_POS.z;
  const lx = dx * MS_COS - dz * MS_SIN;
  const lz = dx * MS_SIN + dz * MS_COS;
  const pad = 0.14;
  if (lx >= -3.15 - pad && lx <= 3.15 + pad && lz >= -0.83 - pad && lz <= 0.89 + pad) return 2.12;
  if (lx >= -4.46 - pad && lx <= 4.46 + pad && lz >= -1.56 - pad && lz <= 1.82 + pad) return 1.52;
  if (lx >= -5.532 - pad && lx <= 5.532 + pad && lz >= -2.282 - pad && lz <= 3.482 + pad) return 0.60;
  if (lx >= -5.982 - pad && lx <= 5.982 + pad && lz >= -2.632 - pad && lz <= 3.932 + pad) return 0.40;
  if (lx >= -6.432 - pad && lx <= 6.432 + pad && lz >= -2.982 - pad && lz <= 4.382 + pad) return 0.20;
  return 0.0;
}

const PLAYER_GRAVITY = 18.0;
const PLAYER_JUMP_VEL = 8.1;
const STEP_UP_MAX = 0.36;

function enableToolShadows(obj: THREE.Object3D): void {
  obj.traverse((c) => {
    if (c instanceof THREE.Mesh) {
      c.castShadow = true;
      c.receiveShadow = true;
      c.frustumCulled = false;
      const mats = Array.isArray(c.material) ? c.material : [c.material];
      for (const m of mats) {
        if (m instanceof THREE.MeshStandardMaterial && m.metalness > 0.4) {
          m.envMapIntensity = Math.min(0.85, Math.max(m.envMapIntensity, 0.55));
        }
      }
    }
  });
}

async function boot(): Promise<void> {
  const mapData = await fetch('data/corridor-map.json').then((r) => r.json());
  const walkablePoly: [number, number][] = mapData.walkableBounds.polygonXZ;

  const isNarrowOrTouch = () =>
    window.innerWidth <= 900 ||
    window.innerHeight > window.innerWidth ||
    window.matchMedia('(hover: none), (pointer: coarse)').matches ||
    'ontouchstart' in window ||
    navigator.maxTouchPoints > 0;

  const syncTouchClass = () => {
    document.body.classList.toggle('touch-mode', isNarrowOrTouch());
  };
  syncTouchClass();

  const isTouchLike = isNarrowOrTouch();
  const maxDpr = Math.min(window.devicePixelRatio || 1, isTouchLike ? 1.25 : 1.5);
  let curDpr = maxDpr;
  const minDpr = isTouchLike ? 0.75 : 0.9;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x5b94cf);
  scene.fog = new THREE.FogExp2(0x9bc0e3, 0.0004);

  const camera = new THREE.PerspectiveCamera(58, window.innerWidth / window.innerHeight, 0.15, 950);
  const renderer = new THREE.WebGLRenderer({ antialias: !isTouchLike, powerPreference: 'high-performance' });
  renderer.setPixelRatio(curDpr);
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  document.body.appendChild(renderer.domElement);

  const sunDir = new THREE.Vector3(0.70, 0.62, 0.36).normalize();

  const envScene = new THREE.Scene();
  envScene.add(createGradientSkyDome(sunDir, 60));
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envRT = pmrem.fromScene(envScene, 0.04);
  scene.environment = envRT.texture;
  scene.environmentIntensity = 0.38;
  pmrem.dispose();

  const skyDome = createGradientSkyDome(sunDir, 760);
  scene.add(skyDome);

  const w0 = window.innerWidth;
  const h0 = window.innerHeight;
  const composer = new EffectComposer(renderer);
  composer.setPixelRatio(curDpr);
  composer.setSize(w0, h0);
  composer.addPass(new RenderPass(scene, camera));
  composer.addPass(new OutputPass());

  function resizeAll(): void {
    syncTouchClass();
    const w = window.innerWidth;
    const h = window.innerHeight;
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setPixelRatio(curDpr);
    renderer.setSize(w, h);
    composer.setPixelRatio(curDpr);
    composer.setSize(w, h);
  }
  window.addEventListener('resize', resizeAll);

  scene.add(new THREE.HemisphereLight(0xb8d9f8, 0x6b7c54, 0.92));
  const sun = new THREE.DirectionalLight(0xfff1d6, 1.85);
  sun.position.set(284 + sunDir.x * 95, sunDir.y * 95, -60 + sunDir.z * 95);
  sun.castShadow = true;
  sun.shadow.mapSize.set(isTouchLike ? 1024 : 2048, isTouchLike ? 1024 : 2048);
  sun.shadow.camera.left = -38;
  sun.shadow.camera.right = 38;
  sun.shadow.camera.top = 28;
  sun.shadow.camera.bottom = -28;
  sun.shadow.camera.near = 25;
  sun.shadow.camera.far = 185;
  sun.shadow.bias = -0.0005;
  sun.shadow.normalBias = 0.02;
  sun.target.position.set(284, 0, -60);
  scene.add(sun, sun.target);

  const fillLight = new THREE.DirectionalLight(0xc2dcff, 0.42);
  fillLight.position.set(284 - sunDir.x * 60, 42, -60 - sunDir.z * 60);
  scene.add(fillLight);

  // Build world first; NOTE: procedural mainGate starts visible=false in campusBackdrop.ts
  // so two Main Gates NEVER overlap or flash/swap at launch!
  const backdrop = buildCampusBackdrop(scene, mapData);
  const gateObstacles: GatePolygonObstacle[] = [...(backdrop.gateObstacles || [])];
  const monumentObstacles: SimpleCircleObstacle[] = [...(backdrop.monumentObstacles || [])];
  const glbWalkObstacles: GatePolygonObstacle[] = [];
  const sprayTargets: THREE.Object3D[] = [...(backdrop.sprayableMeshes || [])];

  const physics = new RapierPhysicsWorld();
  await physics.init(walkablePoly, backdrop.muralMonument?.colliders || []);

  const fallbackMural = new MuralDestructionGrid(scene, physics);
  // Pre-anchor portrait base while grid is empty so late mural-structure.glb never calls reset()
  fallbackMural.setPortraitBaseY(WORLD_PLACEMENTS.muralStructure.portraitBaseY);
  let mural: MuralSystem = fallbackMural;
  let voronoiMural: VoronoiMuralSystem | null = null;
  let pendingSubChunksGltf: Awaited<ReturnType<typeof loadRubbleSubChunksGltf>> = null;
  const demolitionProxy = {
    applyImpact: (impact: Parameters<MuralSystem['applyImpact']>[0]) => mural.applyImpact(impact),
  };
  const groundSpray = new GroundSprayLayer(scene, 480);
  const vfx = new DebrisAndDustPool(scene, 110, 180, (wx, wz) =>
    muralGlbLoaded || backdrop.muralMonument?.group?.visible ? getGroundHeightAt(wx, wz) : 0
  );
  const audio = new SoundEngine();

  // Keep procedural fallbacks hidden at boot; reveal only if GLB resolves null or gate times out
  if (backdrop.muralMonument?.group) backdrop.muralMonument.group.visible = false;
  const fallbackStudent = new StudentCharacter();
  fallbackStudent.group.visible = false;
  scene.add(fallbackStudent.group);

  // Physics-driven Hero & Beco v2 controllers (activated as their GLBs finish loading)
  let heroController: HeroPhysicsController | null = null;
  let becoController: BecoPhysicsController | null = null;
  let mainGateGlbRoot: THREE.Object3D | null = null;
  let muralGlbLoaded = false;

  // Attached weapon holders owned by HeroPhysicsController sockets
  let weaponHammer: THREE.Object3D | null = null;
  let weaponBreaker: THREE.Object3D | null = null;
  let weaponBreakerInner: THREE.Object3D | null = null;
  let weaponSpray: THREE.Object3D | null = null;
  const sprayTintMats: THREE.MeshStandardMaterial[] = [];

  const muralOutNormal = mural.getOutNormal();
  let cameraShake = 0;

  // Shared player state
  const player = {
    x: MAIN_GATE.spawnX,
    y: 0,
    z: MAIN_GATE.spawnZ,
    vy: 0,
    onGround: true,
    yaw: MAIN_GATE.yaw,
    pitch: 0.08,
  };
  let swingCount = 0;
  let jumpQueued = false;

  // Excavator interactive aim state (mouse look rotates Turret 360°, clamps pitch via config)
  let excavAimYaw = WORLD_PLACEMENTS.excavator.yaw;
  let excavAimPitch = 0.25;
  let excavAttackIdx = 0;

  const uiIntegrity = document.getElementById('ui-integrity')!;
  const uiIntegrityFill = document.getElementById('integrity-fill')!;
  const uiBlocks = document.getElementById('ui-blocks')!;
  const uiTool = document.getElementById('ui-tool')!;
  const uiDist = document.getElementById('ui-dist')!;
  const uiSprayDot = document.getElementById('spray-dot')!;
  const uiColor = document.getElementById('ui-color')!;
  const uiCap = document.getElementById('ui-cap')!;
  const uiAudio = document.getElementById('ui-audio')!;
  const uiPrompt = document.getElementById('ui-prompt')!;
  const uiToast = document.getElementById('ui-toast');
  const uiObjective = document.getElementById('ui-objective');
  const uiModels = document.getElementById('ui-models')!;
  const loadingOverlay = document.getElementById('loading-overlay');
  const loadingStatus = document.getElementById('loading-status');
  const loadingBarFill = document.getElementById('loading-bar-fill') as HTMLElement | null;
  const btnAction = document.getElementById('btn-action') as HTMLButtonElement | null;
  const btnExcav = document.getElementById('btn-excav') as HTMLButtonElement | null;
  const btnTake = document.getElementById('btn-take') as HTMLButtonElement | null;
  const btnColorDot = document.getElementById('btn-color-dot') as HTMLElement | null;
  const btnCap = document.getElementById('btn-cap') as HTMLButtonElement | null;
  const btnMute = document.getElementById('btn-mute') as HTMLButtonElement | null;
  const toolPills = Array.from(document.querySelectorAll<HTMLButtonElement>('.tool-pill[data-tool]'));

  function updateUI(): void {
    const pct = Math.round((mural.intactCount / mural.total) * 100);
    uiBlocks.textContent = String(mural.intactCount);
    uiIntegrity.textContent = `${pct}%`;
    uiIntegrityFill.style.width = `${pct}%`;
  }

  // Unified impact FX hook driven natively by HeroPhysicsController & BecoPhysicsController!
  const handleMuralImpact = (
    res: ShatterResult,
    impact: Parameters<MuralSystem['applyImpact']>[0]
  ) => {
    const totalLost = res.broken + res.collapsed;
    if (impact.tool === 'excavator') {
      vfx.spawnShatterBurst(impact.point, muralOutNormal, totalLost > 0 ? 2.4 : 1.1);
      audio.playConcreteBreak(Math.max(8, totalLost));
      audio.playRubbleImpact(460 + totalLost * 25);
      cameraShake = Math.min(0.32, cameraShake + 0.16);
    } else if (impact.tool === 'hammer') {
      if (totalLost > 0) {
        audio.playHammerHit(impact.heavy ? 1.35 : Math.min(1.3, 0.85 + totalLost * 0.04));
        audio.playRubbleImpact(240 + totalLost * 40);
        if (totalLost >= 4) audio.playConcreteBreak(totalLost);
        vfx.spawnShatterBurst(impact.point, muralOutNormal, Math.min(2.2, 0.9 + totalLost * 0.09));
        for (let i = 0; i < Math.min(2, res.impactPositions.length); i++) {
          vfx.spawnShatterBurst(res.impactPositions[i], muralOutNormal, 0.65);
        }
        cameraShake = Math.min(0.24, cameraShake + (impact.heavy ? 0.14 : 0.09));
      } else if (res.cracked > 0) {
        // Non-breaking concrete hit: dust/spall puff + clink so cracking feels tactile
        audio.playHammerHit(0.52);
        vfx.spawnShatterBurst(impact.point, muralOutNormal, 0.32);
        cameraShake = Math.min(0.12, cameraShake + 0.025);
      } else {
        audio.playHammerHit(0.45);
      }
    }
    if (totalLost > 0) updateUI();
  };
  mural.setImpactListener(handleMuralImpact);

  // Spawn empty-handed; tools unlock when taken from the tool table near the mural
  let tool: PlayerTool = 'hands';
  const unlocked = new Set<PlayerTool>(['hands']);
  let toolTable: ToolTable | null = null;
  let tableFocus: ToolKind | null = null;
  let playerNearTable = false;
  let hasPickedUpTool = false;
  let toastTimer: ReturnType<typeof setTimeout> | null = null;

  function showToast(msg: string, ms = 2200): void {
    if (!uiToast) return;
    uiToast.textContent = msg;
    uiToast.classList.add('visible');
    if (toastTimer !== null) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      uiToast.classList.remove('visible');
      toastTimer = null;
    }, ms);
  }

  function syncToolPillLocks(): void {
    for (const pill of toolPills) {
      const t = pill.dataset.tool as PlayerTool;
      pill.classList.toggle('locked', !unlocked.has(t));
      pill.classList.toggle('active', t === tool);
    }
  }

  function unlockAll(): void {
    unlocked.add('hammer');
    unlocked.add('spray');
    unlocked.add('breaker');
    hasPickedUpTool = true;
    if (uiObjective) uiObjective.style.display = 'none';
    syncToolPillLocks();
  }

  fallbackStudent.setTool(tool);
  syncToolPillLocks();
  const palette = [
    { hex: '#dc2626', name: 'Red' },
    { hex: '#111827', name: 'Black' },
    { hex: '#f8fafc', name: 'White' },
    { hex: '#16a34a', name: 'Green' },
    { hex: '#facc15', name: 'Yellow' },
    { hex: '#2563eb', name: 'Blue' },
  ];
  let colorIdx = 0;
  let sprayColor = palette[colorIdx].hex;
  const caps: { name: string; radius: number; groundM: number }[] = [
    { name: 'Fine', radius: 11, groundM: 0.24 },
    { name: 'Std', radius: 20, groundM: 0.42 },
    { name: 'Fat', radius: 34, groundM: 0.68 },
  ];
  let capIdx = 1;

  function syncHeroToolMeshes(): void {
    if (weaponHammer) weaponHammer.visible = tool === 'hammer';
    if (weaponBreaker) weaponBreaker.visible = tool === 'breaker';
    if (weaponSpray) weaponSpray.visible = tool === 'spray';
    heroController?.setTool(tool === 'hands' ? 'none' : tool);
  }

  // Loading gate tracking (10 critical assets; spray, breaker & rubble-subchunks stream in background)
  const GATE_ASSETS = [
    'student-hero',
    'sledgehammer',
    'mural-structure',
    'mural-fractured',
    'mural-shards',
    'mural-seam-cracks',
    'beco-excavator',
    'main-gate',
    'main-gate-surroundings',
    'diana-chattar',
  ] as const;
  type GateAsset = (typeof GATE_ASSETS)[number];
  const settledGate = new Set<GateAsset>();
  let mainGateSettledOk = false;
  let muralSettledOk = false;
  let heroSettledOk = false;
  let gateDismissed = false;
  let gateTimedOut = false;

  let loadedGlbCount = 0;
  const totalGlbs = 9;
  const markGlbLoaded = (name: string) => {
    loadedGlbCount++;
    uiModels.textContent = loadedGlbCount >= totalGlbs ? 'GLB: 9/9' : `GLB: ${loadedGlbCount}/${totalGlbs}`;
    if (loadedGlbCount >= totalGlbs) uiModels.style.color = '#86efac';
    void name;
  };
  const updateLoadingUi = () => {
    const n = settledGate.size;
    const total = GATE_ASSETS.length;
    if (loadingStatus) loadingStatus.textContent = `Loading IU Campus… ${n}/${total}`;
    if (loadingBarFill) loadingBarFill.style.width = `${Math.round((n / total) * 100)}%`;
  };

  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let totalTimer: ReturnType<typeof setTimeout> | null = null;
  let resolveGate!: (timedOut: boolean) => void;
  let gateFinished = false;
  const finishGate = (timedOut: boolean) => {
    if (gateFinished) return;
    gateFinished = true;
    gateTimedOut = timedOut;
    if (idleTimer !== null) clearTimeout(idleTimer);
    if (totalTimer !== null) clearTimeout(totalTimer);
    if (timedOut) {
      // Show procedural fallbacks for any unsettled critical models; late GLBs swap in cleanly
      if (!mainGateSettledOk && backdrop.mainGate?.group) backdrop.mainGate.group.visible = true;
      if (!muralSettledOk && backdrop.muralMonument?.group) backdrop.muralMonument.group.visible = true;
      if (!heroSettledOk) fallbackStudent.group.visible = true;
    }
    resolveGate(timedOut);
  };
  const resetIdleTimer = () => {
    if (gateFinished) return;
    if (idleTimer !== null) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => finishGate(true), 15000);
  };
  const gatePromise = new Promise<boolean>((resolve) => {
    resolveGate = resolve;
    resetIdleTimer();
    totalTimer = setTimeout(() => finishGate(true), 45000);
  });
  const settleGate = (asset: GateAsset) => {
    if (settledGate.has(asset)) return;
    settledGate.add(asset);
    updateLoadingUi();
    if (settledGate.size >= GATE_ASSETS.length) {
      finishGate(false);
    } else {
      resetIdleTimer();
    }
  };
  updateLoadingUi();

  const registerWorldGlb = (placement: WorldGlbPlacement) => {
    scene.add(placement.root);
    for (const c of placement.colliders) {
      physics.addFixedBoxCollider(
        c.center,
        c.halfExtents,
        c.yaw,
        0.78,
        0.16,
        c.isLowStep ? LOW_STEPS_GROUPS : WORLD_GROUPS
      );
    }
    for (const w of placement.walkObstacles) glbWalkObstacles.push(w);
    for (const m of placement.sprayableMeshes) sprayTargets.push(m);
  };

  // 1) Main Gate GLB — fallback stays hidden unless GLB resolves null or gate times out
  const mainGatePromise = loadMainGateGlb()
    .catch(() => null)
    .then((res) => {
      if (!res) {
        if (backdrop.mainGate?.group) backdrop.mainGate.group.visible = true;
        return null;
      }
      mainGateSettledOk = true;
      physics.clearProceduralGateColliders();
      registerWorldGlb(res);
      mainGateGlbRoot = res.root;
      if (backdrop.mainGate?.group) backdrop.mainGate.group.visible = false;
      gateObstacles.length = 0;
      markGlbLoaded('main-gate.glb');
      return res;
    })
    .finally(() => settleGate('main-gate'));

  const surroundingsPromise = loadMainGateSurroundingsGlb()
    .catch(() => null)
    .then((res) => {
      if (!res) return null;
      registerWorldGlb(res);
      markGlbLoaded('main-gate-surroundings.glb');
      return res;
    })
    .finally(() => settleGate('main-gate-surroundings'));

  const dianaPromise = loadDianaChattarGlb()
    .catch(() => null)
    .then((res) => {
      if (!res) return null;
      registerWorldGlb(res);
      markGlbLoaded('diana-chattar.glb');
      return res;
    })
    .finally(() => settleGate('diana-chattar'));

  const muralStructPromise = loadMuralStructureGlb()
    .catch(() => null)
    .then((res) => {
      if (!res) {
        if (backdrop.muralMonument?.group) backdrop.muralMonument.group.visible = true;
        // Do not wipe existing broken blocks/rubble if a late 404 arrives after gate timeout
        if (mural.intactCount === mural.total && physics.dynamicChunks.size === 0) {
          mural.setPortraitBaseY(2.12);
          updateUI();
        }
        return null;
      }
      muralSettledOk = true;
      physics.clearProceduralMonumentColliders();
      registerWorldGlb(res);
      physics.addExcavatorStairRamp(WORLD_PLACEMENTS.muralStructure, WORLD_PLACEMENTS.muralStructure.yaw);
      if (backdrop.muralMonument?.group) backdrop.muralMonument.group.visible = false;
      monumentObstacles.length = 0;
      muralGlbLoaded = true;
      // No-op when portraitBaseY is already 2.50 — preserves intact/rubble progress on late arrival
      mural.setPortraitBaseY(WORLD_PLACEMENTS.muralStructure.portraitBaseY);
      updateUI();
      markGlbLoaded('mural-structure.glb');
      return res;
    })
    .finally(() => settleGate('mural-structure'));

  // 1b) v2 Voronoi mural asset pack (falls back automatically to 32x48 grid if any fails)
  const muralFracturedPromise = loadMuralFracturedGltf()
    .catch(() => null)
    .finally(() => settleGate('mural-fractured'));
  const muralShardsPromise = loadJsonSafe<MuralShardsManifest>('assets/models/mural-shards.json')
    .catch(() => null)
    .finally(() => settleGate('mural-shards'));
  const muralSeamPromise = loadTextureSafe('assets/models/mural-seam-cracks.png')
    .catch(() => null)
    .finally(() => settleGate('mural-seam-cracks'));
  // Load rubble-subchunks.glb alongside in background (non-blocking)
  void loadRubbleSubChunksGltf()
    .catch(() => null)
    .then((subGltf) => {
      if (!subGltf) return;
      pendingSubChunksGltf = subGltf;
      if (voronoiMural) voronoiMural.loadSubChunkProtos(subGltf);
    });

  void Promise.all([muralFracturedPromise, muralShardsPromise, muralSeamPromise]).then(
    ([muralGltf, shardsManifest, seamTex]) => {
      if (!muralGltf || !shardsManifest || !seamTex) {
        console.warn('[VoronoiMural] Pack incomplete; staying on 32x48 fallback grid.');
        return;
      }
      // Do not wipe in-progress fallback destruction if assets arrived long after gate timeout
      if (fallbackMural.intactCount < fallbackMural.total || physics.dynamicChunks.size > 0) {
        console.warn('[VoronoiMural] Arrived after destruction began; keeping active 32x48 grid.');
        return;
      }
      const targetBaseY = muralGlbLoaded
        ? WORLD_PLACEMENTS.muralStructure.portraitBaseY
        : fallbackMural.hitPlane.position.y - MURAL.portraitH * 0.5;
      voronoiMural = new VoronoiMuralSystem(
        scene,
        physics,
        muralGltf,
        shardsManifest,
        seamTex,
        pendingSubChunksGltf,
        targetBaseY
      );
      voronoiMural.setImpactListener(handleMuralImpact);
      fallbackMural.mesh.visible = false;
      fallbackMural.hitPlane.visible = false;
      mural = voronoiMural;
      updateUI();
    }
  );

  // 2) Playable Excavator with BecoPhysicsController v2 (high-reach + anti-tip kinematic chassis)
  const excavatorPromise = loadExcavatorGltf()
    .catch(() => null)
    .then((gltf) => {
      if (!gltf || !physics.world) return null;
      const p = WORLD_PLACEMENTS.excavator;
      becoController = new BecoPhysicsController({
        becoRoot: gltf.scene,
        clips: gltf.animations,
        rapier: physics.rapier,
        world: physics.world,
        startPos: new THREE.Vector3(p.x, p.y, p.z),
        startYaw: p.yaw,
        demolitionSystem: demolitionProxy,
        onBucketImpact: () => {
          cameraShake = Math.min(0.32, cameraShake + 0.14);
        },
      });
      scene.add(becoController.root);
      markGlbLoaded('beco-excavator.glb');
      return gltf;
    })
    .finally(() => settleGate('beco-excavator'));

  // 3) Tool Table (non-gated) + Student Hero GLB + top-level Tool GLB loading
  const toolTablePromise = createToolTable()
    .catch(() => null)
    .then((table) => {
      if (!table) {
        console.warn('[ToolTable] Unavailable; unlocking all tools to prevent soft-lock.');
        unlockAll();
        return null;
      }
      toolTable = table;
      registerWorldGlb(table.placement);
      return table;
    });

  let resolveHeroReady!: (ctrl: HeroPhysicsController | null) => void;
  const heroReadyPromise = new Promise<HeroPhysicsController | null>((resolve) => {
    resolveHeroReady = resolve;
  });

  const heroPromise = loadStudentHeroGltf()
    .catch(() => null)
    .then((heroGltf) => {
      if (!heroGltf || !physics.world) {
        fallbackStudent.group.visible = true;
        resolveHeroReady(null);
        settleGate('student-hero');
        return null;
      }
      heroSettledOk = true;
      enableToolShadows(heroGltf.scene);
      scene.add(heroGltf.scene);
      fallbackStudent.group.visible = false;

      heroController = new HeroPhysicsController({
        heroRoot: heroGltf.scene,
        clips: heroGltf.animations,
        rapier: physics.rapier,
        world: physics.world,
        startPos: new THREE.Vector3(player.x, player.y, player.z),
        startYaw: player.yaw + Math.PI, // GLB faces +Z; camera forward is yaw+PI
        demolitionSystem: demolitionProxy,
        onHammerImpact: () => {
          cameraShake = Math.min(0.26, cameraShake + 0.10);
        },
      });
      markGlbLoaded('student-hero.glb');
      syncHeroToolMeshes();
      resolveHeroReady(heroController);
      settleGate('student-hero');
      return heroGltf;
    });

  // Top-level tool GLB loads: clone unmutated scene onto the tool table, then attach to hero when ready
  const hammerPromise = loadToolGltf('hammer')
    .catch(() => null)
    .then(async (h) => {
      if (!h) return null;
      const display = h.scene.clone(true);
      void toolTablePromise.then((t) => t?.mountTool('hammer', display, 1.0));
      markGlbLoaded('sledgehammer.glb');

      const ctrl = await heroReadyPromise;
      if (!ctrl) return h;
      enableToolShadows(h.scene);
      const holder = new THREE.Group();
      holder.name = 'tool-hammer-weapon-socket';
      holder.add(h.scene);
      weaponHammer = holder;
      ctrl.attachWeaponMesh(holder, 'hammer');
      syncHeroToolMeshes();
      return h;
    })
    .finally(() => settleGate('sledgehammer'));

  // Background streaming: spray-can.glb (NOT part of boot gate)
  void loadToolGltf('spray')
    .catch(() => null)
    .then(async (s) => {
      if (!s) return;
      const display = s.scene.clone(true);
      void toolTablePromise.then((t) => t?.mountTool('spray', display, 1.65));
      markGlbLoaded('spray-can.glb');

      const ctrl = await heroReadyPromise;
      if (!ctrl) return;
      enableToolShadows(s.scene);
      const holder = new THREE.Group();
      holder.name = 'tool-spray-hand-socket';
      s.scene.scale.setScalar(1.65);
      s.scene.position.set(0, 0.04, 0.01);
      s.scene.rotation.set(Math.PI * 0.5, 0, 0);
      s.scene.traverse((c) => {
        if (c instanceof THREE.Mesh && c.material instanceof THREE.MeshStandardMaterial) {
          if (/FatCap|Orifice|Nozzle/i.test(c.name)) {
            c.material.color.set(sprayColor);
            sprayTintMats.push(c.material);
          }
        }
      });
      holder.add(s.scene);
      weaponSpray = holder;
      ctrl.attachWeaponMesh(holder, 'spray');
      syncHeroToolMeshes();
    });

  // Background streaming: concrete-breaker.glb (NOT part of boot gate)
  void loadToolGltf('breaker')
    .catch(() => null)
    .then(async (b) => {
      if (!b) return;
      const display = b.scene.clone(true);
      void toolTablePromise.then((t) => t?.mountTool('breaker', display, 1.1));
      markGlbLoaded('concrete-breaker.glb');

      const ctrl = await heroReadyPromise;
      if (!ctrl) return;
      enableToolShadows(b.scene);
      const holder = new THREE.Group();
      holder.name = 'tool-breaker-weapon-socket';
      b.scene.scale.setScalar(1.1);
      b.scene.rotation.set(Math.PI * 0.52, 0, 0);
      weaponBreakerInner = b.scene;
      holder.add(b.scene);
      weaponBreaker = holder;
      ctrl.attachWeaponMesh(holder, 'breaker');
      syncHeroToolMeshes();
    });

  void Promise.all([
    mainGatePromise,
    surroundingsPromise,
    dianaPromise,
    muralStructPromise,
    excavatorPromise,
    heroPromise,
    hammerPromise,
  ]);

  const keys: Record<string, boolean> = {};
  let isPointerDown = false;
  let isTouchActionDown = false;
  let isDragging = false;
  let lastMouseX = 0;
  let lastMouseY = 0;
  let sprayCooldown = 0;
  let drillCooldown = 0;
  let drillVibTime = 0;
  let hoverChunkIdx: number | null = null;
  let frameIdx = 0;
  const joyVec = { x: 0, y: 0, sprint: false };

  const raycaster = new THREE.Raycaster();
  const centerNdc = new THREE.Vector2(0, 0);
  const tmpOrigin = new THREE.Vector3();
  const tmpDir = new THREE.Vector3();
  const tmpVec = new THREE.Vector3();
  const tmpHitNorm = new THREE.Vector3();
  const tmpNormalMatrix = new THREE.Matrix3();
  const worldUp = new THREE.Vector3(0, 1, 0);
  const smoothedCamPos = new THREE.Vector3(player.x + 3.2, 2.2, player.z - 1.0);
  const smoothedLookAt = new THREE.Vector3(player.x - 8, 1.8, player.z);

  let dprSampleSum = 0;
  let dprSampleCount = 0;

  function isNearExcavator(): boolean {
    if (!becoController) return false;
    return Math.hypot(player.x - becoController.root.position.x, player.z - becoController.root.position.z) <= 7.8;
  }

  function syncActionLabel(): void {
    if (!btnAction) return;
    if (becoController?.active) {
      btnAction.textContent = 'SMASH';
      btnAction.style.background = 'rgba(185,28,28,0.92)';
    } else if (physics.getHeldBlockIdx() !== null) {
      btnAction.textContent = 'THROW';
      btnAction.style.background = 'rgba(220,38,38,0.9)';
    } else if (tool === 'spray') {
      btnAction.textContent = 'SPRAY';
      btnAction.style.background = 'rgba(37,99,235,0.88)';
    } else if (tool === 'hands') {
      btnAction.textContent = 'GRAB';
      btnAction.style.background = 'rgba(51,65,85,0.88)';
    } else if (tool === 'breaker') {
      btnAction.textContent = 'DRILL';
      btnAction.style.background = 'rgba(202,138,4,0.92)';
    } else {
      btnAction.textContent = 'SWING';
      btnAction.style.background = 'rgba(217,119,6,0.88)';
    }
  }

  const TOOL_LABEL: Record<ToolKind, string> = {
    hammer: 'Sledgehammer',
    spray: 'Spray Can',
    breaker: 'Concrete Breaker',
  };

  function computeTableFocus(): { near: boolean; focus: ToolKind | null } {
    if (!toolTable || becoController?.active) return { near: false, focus: null };
    const dx = player.x - toolTable.x;
    const dz = player.z - toolTable.z;
    const c = Math.cos(toolTable.yaw);
    const s = Math.sin(toolTable.yaw);
    const lx = dx * c - dz * s;
    const lz = dx * s + dz * c;
    const hw = TOOL_TABLE.w * 0.5;
    const hd = TOOL_TABLE.d * 0.5;
    const clx = Math.max(-hw, Math.min(hw, lx));
    const clz = Math.max(-hd, Math.min(hd, lz));
    const dist = Math.hypot(lx - clx, lz - clz);
    if (dist > TOOL_TABLE.interactRadius) return { near: false, focus: null };

    raycaster.setFromCamera(centerNdc, camera);
    let bestKind: ToolKind | null = null;
    let bestDistSq = Infinity;
    for (const kind of ['hammer', 'breaker', 'spray'] as const) {
      if (toolTable.isTaken(kind) || !toolTable.hasProp(kind)) continue;
      toolTable.slotWorldPos(kind, tmpVec);
      const dSq = raycaster.ray.distanceSqToPoint(tmpVec);
      if (dSq < bestDistSq) {
        bestDistSq = dSq;
        bestKind = kind;
      }
    }
    return { near: true, focus: bestKind };
  }

  function takeTool(kind: ToolKind): boolean {
    if (unlocked.has(kind)) return false;
    unlocked.add(kind);
    toolTable?.setTaken(kind, true);
    hasPickedUpTool = true;
    if (uiObjective) uiObjective.style.display = 'none';
    syncToolPillLocks();
    setTool(kind);
    cameraShake = Math.max(cameraShake, 0.02);
    audio.playRubbleImpact(120);
    tableFocus = null;
    return true;
  }

  function interact(): void {
    void audio.unlockAndPreload();
    if (becoController?.active || isNearExcavator()) {
      toggleExcavator();
    } else if (tableFocus !== null) {
      takeTool(tableFocus);
    } else {
      cycleColor();
    }
  }

  function setTool(next: PlayerTool): void {
    if (!unlocked.has(next)) {
      showToast('Take it from the tool table first');
      return;
    }
    // Always release held primary action/drag when switching tools so breaker/spray cannot stick on
    isPointerDown = false;
    isTouchActionDown = false;
    isDragging = false;
    drillCooldown = 0;
    if (weaponBreakerInner) weaponBreakerInner.position.set(0, 0, 0);
    fallbackStudent.setDrilling(false);
    tool = next;
    fallbackStudent.setTool(tool);
    syncHeroToolMeshes();
    if (!becoController?.active) {
      if (tool === 'hammer') uiTool.textContent = 'Hammer (1)';
      if (tool === 'spray') uiTool.textContent = 'Spray (2)';
      if (tool === 'hands') uiTool.textContent = 'Hands (3)';
      if (tool === 'breaker') uiTool.textContent = 'Breaker (4)';
    }
    syncToolPillLocks();
    syncActionLabel();
  }

  function cycleColor(): void {
    colorIdx = (colorIdx + 1) % palette.length;
    sprayColor = palette[colorIdx].hex;
    uiSprayDot.style.background = sprayColor;
    uiColor.textContent = palette[colorIdx].name;
    if (btnColorDot) btnColorDot.style.background = sprayColor;
    fallbackStudent.setSprayColor(sprayColor);
    for (const m of sprayTintMats) m.color.set(sprayColor);
  }

  function cycleCap(): void {
    capIdx = (capIdx + 1) % caps.length;
    uiCap.textContent = caps[capIdx].name;
    if (btnCap) btnCap.textContent = caps[capIdx].name;
  }

  function toggleMute(): void {
    const m = audio.toggleMute();
    uiAudio.textContent = m ? 'Muted' : 'SFX';
    uiAudio.style.color = m ? '#fca5a5' : '#86efac';
    if (btnMute) btnMute.textContent = m ? 'M*' : 'M';
  }

  function resetAll(): void {
    hoverChunkIdx = null;
    mural.reset();
    groundSpray.clear();
    vfx.clear();
    updateUI();
    syncActionLabel();
  }

  function toggleExcavator(): void {
    if (!becoController) return;
    isPointerDown = false;
    isTouchActionDown = false;
    isDragging = false;
    drillCooldown = 0;
    fallbackStudent.setDrilling(false);
    if (weaponBreakerInner) weaponBreakerInner.position.set(0, 0, 0);

    if (becoController.active) {
      becoController.active = false;
      const exit = becoController.getExitSpot();
      player.x = exit.x;
      player.z = exit.z;
      player.y = muralGlbLoaded ? getGroundHeightAt(player.x, player.z) : 0;
      player.vy = 0;
      player.onGround = true;
      if (heroController) {
        heroController.root.visible = true;
        heroController.teleport(player.x, player.y, player.z, player.yaw + Math.PI);
      } else {
        fallbackStudent.group.visible = true;
      }
      setTool(tool);
    } else if (isNearExcavator()) {
      const held = physics.getHeldBlockIdx();
      if (held !== null) physics.releaseChunk(held);
      becoController.active = true;
      excavAimYaw = becoController.yaw + becoController.hydraulics.turretYaw;
      excavAimPitch = THREE.MathUtils.clamp(excavAimPitch, EXCAV_PITCH_MIN, EXCAV_PITCH_MAX);
      if (heroController) {
        heroController.root.visible = false;
        heroController.setCollisionEnabled(false);
      }
      fallbackStudent.group.visible = false;
      uiTool.textContent = 'Excavator (E)';
    }
    syncActionLabel();
  }

  function triggerExcavatorSmash(): void {
    if (!becoController?.active) return;
    const order: ('wall_smash' | 'high_rip' | 'scoop')[] = ['wall_smash', 'high_rip', 'scoop'];
    const kind = excavAimPitch > 0.55 ? 'high_rip' : order[excavAttackIdx++ % order.length];
    if (!becoController.triggerAttack(kind)) return;
    audio.playHammerHit(1.2);
    cameraShake = Math.min(0.24, cameraShake + 0.06);
  }

  function handleJumpOrSmash(): void {
    void audio.unlockAndPreload();
    if (becoController?.active) {
      triggerExcavatorSmash();
      return;
    }
    if (heroController) {
      jumpQueued = true;
    } else if (player.onGround) {
      player.vy = PLAYER_JUMP_VEL;
      player.onGround = false;
    }
  }

  function canWalkFallback(nx: number, nz: number, curY = player.y): boolean {
    if (!pointInPolygonXZ(nx, nz, walkablePoly)) return false;
    const playerRadius = 0.34;
    for (const obs of gateObstacles) {
      if (obs.radius !== undefined) {
        if (Math.hypot(nx - obs.x, nz - obs.z) < obs.radius + playerRadius) return false;
      } else if (obs.polygon && obs.polygon.length >= 4) {
        if (pointInExpandedPolygon(nx, nz, obs.polygon, playerRadius)) return false;
      }
    }
    for (const obs of glbWalkObstacles) {
      if (obs.radius !== undefined) {
        if (Math.hypot(nx - obs.x, nz - obs.z) < obs.radius + playerRadius) return false;
      } else if (obs.polygon && obs.polygon.length >= 4) {
        if (pointInExpandedPolygon(nx, nz, obs.polygon, playerRadius)) return false;
      }
    }
    for (const mo of monumentObstacles) {
      if (Math.hypot(nx - mo.x, nz - mo.z) < mo.radius + playerRadius) return false;
    }
    if (muralGlbLoaded && getGroundHeightAt(nx, nz) > curY + STEP_UP_MAX) return false;
    return true;
  }

  function executeBreakerPulse(): void {
    raycaster.setFromCamera(centerNdc, camera);
    const hit = mural.raycastIntactBlock(raycaster, 9.5);
    if (hit) {
      const hitPt = hit.point;
      const res = mural.applyImpact({
        tool: 'breaker',
        point: hitPt,
        normal: muralOutNormal.clone(),
        force: 120,
        radius: 0.28,
      });
      const totalLost = res.broken + res.collapsed;
      vfx.spawnShatterBurst(hitPt, muralOutNormal, totalLost > 0 ? 0.95 : res.cracked > 0 ? 0.36 : 0.22);
      cameraShake = Math.min(0.18, cameraShake + (totalLost > 0 ? 0.045 : 0.02));
      if (totalLost > 0) {
        audio.playConcreteBreak(Math.max(4, totalLost));
        audio.playRubbleImpact(180 + totalLost * 35);
      } else {
        audio.playHammerHit(0.42);
      }
    } else {
      const groundHits = raycaster.intersectObjects(sprayTargets, false);
      if (groundHits.length > 0 && groundHits[0].distance < 6.5) {
        vfx.spawnGroundPuff(groundHits[0].point, 0.65);
        cameraShake = Math.min(0.16, cameraShake + 0.03);
        audio.playHammerHit(0.36);
      }
    }
  }

  function trySprayAtCrosshair(): void {
    raycaster.setFromCamera(centerNdc, camera);
    const cap = caps[capIdx];

    const muralHit = mural.raycastIntactBlock(raycaster, 10.5);
    const muralDist = muralHit ? muralHit.distance : Infinity;

    let groundDist = Infinity;
    let groundPoint: THREE.Vector3 | null = null;
    let groundNormal: THREE.Vector3 | null = null;

    const surfaceHits = raycaster.intersectObjects(sprayTargets, false);
    if (surfaceHits.length > 0 && surfaceHits[0].distance < 10.5) {
      const h = surfaceHits[0];
      groundDist = h.distance;
      groundPoint = h.point;
      if (h.face) {
        tmpNormalMatrix.getNormalMatrix(h.object.matrixWorld);
        groundNormal = tmpHitNorm.copy(h.face.normal).applyMatrix3(tmpNormalMatrix).normalize();
      } else {
        groundNormal = tmpHitNorm.copy(worldUp);
      }
    } else if (raycaster.ray.direction.y < -0.05) {
      const t = (0.015 - raycaster.ray.origin.y) / raycaster.ray.direction.y;
      if (t > 0.3 && t < 10.5) {
        groundDist = t;
        groundPoint = tmpVec.copy(raycaster.ray.origin).addScaledVector(raycaster.ray.direction, t);
        groundNormal = tmpHitNorm.copy(worldUp);
      }
    }

    if (muralDist <= groundDist && muralHit && muralHit.uv) {
      mural.sprayUV(muralHit.uv, sprayColor, cap.radius);
      vfx.spawnSprayMist(muralHit.point, muralOutNormal, sprayColor);
    } else if (groundPoint && groundNormal) {
      groundSpray.stamp(groundPoint, groundNormal, sprayColor, cap.groundM);
      vfx.spawnSprayMist(groundPoint, groundNormal, sprayColor);
    }
  }

  function tryGrabOrDropChunk(): void {
    const held = physics.getHeldBlockIdx();
    if (held !== null) {
      physics.releaseChunk(held);
      syncActionLabel();
      return;
    }
    raycaster.setFromCamera(centerNdc, camera);
    tmpOrigin.copy(raycaster.ray.origin);
    tmpDir.copy(raycaster.ray.direction);
    const picked = physics.pickChunk(tmpOrigin, tmpDir, 8.5);
    if (picked !== null) {
      physics.grabChunk(picked);
      audio.playRubbleImpact(140);
      syncActionLabel();
    }
  }

  function throwHeldChunk(): boolean {
    const held = physics.getHeldBlockIdx();
    if (held === null) return false;
    raycaster.setFromCamera(centerNdc, camera);
    const dir = raycaster.ray.direction;
    const speed = 22.0;
    physics.releaseChunk(held, {
      x: dir.x * speed,
      y: dir.y * speed + 2.8,
      z: dir.z * speed,
    });
    fallbackStudent.triggerThrow();
    audio.playRubbleImpact(260);
    cameraShake = Math.min(0.16, cameraShake + 0.04);
    syncActionLabel();
    return true;
  }

  function triggerPrimaryAction(): void {
    void audio.unlockAndPreload();
    if (becoController?.active) {
      triggerExcavatorSmash();
      return;
    }
    if (throwHeldChunk()) return;

    if (tool === 'hammer') {
      swingCount++;
      const heavy = swingCount % 3 === 0;
      if (heroController) {
        // Use exact HeroPhysicsController swept Weapon_Socket steel-head swing!
        heroController.triggerHammerSwing(heavy, player.pitch, player.yaw + Math.PI);
      } else {
        fallbackStudent.triggerSwing(() => {
          raycaster.setFromCamera(centerNdc, camera);
          const hit = mural.raycastIntactBlock(raycaster, 10.2);
          if (hit) {
            mural.applyImpact({
              tool: 'hammer',
              point: hit.point,
              normal: muralOutNormal.clone(),
              force: heavy ? 140 : 95,
              heavy,
            });
          } else {
            audio.playHammerHit(0.38);
          }
        });
      }
    } else if (tool === 'breaker') {
      executeBreakerPulse();
      drillCooldown = 0.16;
    } else if (tool === 'spray') {
      trySprayAtCrosshair();
      sprayCooldown = 0.032;
    } else if (tool === 'hands') {
      tryGrabOrDropChunk();
    }
  }

  window.addEventListener('keydown', (e) => {
    if (!gateDismissed) return;
    keys[e.code] = true;
    void audio.unlockAndPreload();
    if (e.code === 'Space') {
      e.preventDefault();
      if (!e.repeat) handleJumpOrSmash();
    }
    if (e.code === 'Digit1') setTool('hammer');
    if (e.code === 'Digit2') setTool('spray');
    if (e.code === 'Digit3') setTool('hands');
    if (e.code === 'Digit4') setTool('breaker');
    if (e.code === 'KeyE') interact();
    if (e.code === 'KeyC') cycleColor();
    if (e.code === 'KeyQ' && !becoController?.active) cycleCap();
    if (e.code === 'KeyF' && !becoController?.active) tryGrabOrDropChunk();
    if (e.code === 'KeyM') toggleMute();
    if (e.code === 'KeyR') resetAll();
  });
  window.addEventListener('keyup', (e) => {
    keys[e.code] = false;
  });

  renderer.domElement.addEventListener('mousedown', (e) => {
    if (!gateDismissed || e.button !== 0) return;
    isPointerDown = true;
    lastMouseX = e.clientX;
    lastMouseY = e.clientY;
    isDragging = true;
    if (!isNarrowOrTouch() && document.pointerLockElement !== renderer.domElement) {
      renderer.domElement.requestPointerLock?.();
    }
    triggerPrimaryAction();
  });
  window.addEventListener('mouseup', () => {
    isPointerDown = false;
    isDragging = false;
  });
  window.addEventListener('blur', () => {
    isPointerDown = false;
    isTouchActionDown = false;
    isDragging = false;
  });
  document.addEventListener('pointerlockchange', () => {
    if (document.pointerLockElement !== renderer.domElement) {
      isPointerDown = false;
      isTouchActionDown = false;
      isDragging = false;
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      isPointerDown = false;
      isTouchActionDown = false;
      isDragging = false;
    }
  });
  window.addEventListener('mousemove', (e) => {
    if (!gateDismissed) return;
    if (document.pointerLockElement === renderer.domElement) {
      if (becoController?.active) {
        excavAimYaw -= e.movementX * 0.0032;
        excavAimPitch = THREE.MathUtils.clamp(excavAimPitch - e.movementY * 0.003, EXCAV_PITCH_MIN, EXCAV_PITCH_MAX);
      } else {
        player.yaw -= e.movementX * 0.0024;
        player.pitch = Math.max(-0.62, Math.min(0.85, player.pitch - e.movementY * 0.0022));
      }
    } else if (isDragging && tool !== 'spray' && tool !== 'breaker') {
      const dx = e.clientX - lastMouseX;
      const dy = e.clientY - lastMouseY;
      lastMouseX = e.clientX;
      lastMouseY = e.clientY;
      if (becoController?.active) {
        excavAimYaw -= dx * 0.0055;
        excavAimPitch = THREE.MathUtils.clamp(excavAimPitch - dy * 0.005, EXCAV_PITCH_MIN, EXCAV_PITCH_MAX);
      } else {
        player.yaw -= dx * 0.004;
        player.pitch = Math.max(-0.62, Math.min(0.85, player.pitch - dy * 0.0035));
      }
    }
  });

  // Touch drag-look directly on canvas
  let lookTouchId: number | null = null;
  let lookLastX = 0;
  let lookLastY = 0;
  renderer.domElement.addEventListener('touchstart', (e) => {
    if (!gateDismissed) return;
    void audio.unlockAndPreload();
    if (lookTouchId !== null || e.changedTouches.length === 0) return;
    const t = e.changedTouches[0];
    lookTouchId = t.identifier;
    lookLastX = t.clientX;
    lookLastY = t.clientY;
  }, { passive: true });
  renderer.domElement.addEventListener('touchmove', (e) => {
    if (!gateDismissed || lookTouchId === null) return;
    for (let i = 0; i < e.changedTouches.length; i++) {
      const t = e.changedTouches[i];
      if (t.identifier === lookTouchId) {
        const dx = t.clientX - lookLastX;
        const dy = t.clientY - lookLastY;
        lookLastX = t.clientX;
        lookLastY = t.clientY;
        if (becoController?.active) {
          excavAimYaw -= dx * 0.006;
          excavAimPitch = THREE.MathUtils.clamp(excavAimPitch - dy * 0.0055, EXCAV_PITCH_MIN, EXCAV_PITCH_MAX);
        } else {
          player.yaw -= dx * 0.0048;
          player.pitch = Math.max(-0.62, Math.min(0.85, player.pitch - dy * 0.0042));
        }
        break;
      }
    }
  }, { passive: true });
  const endLookTouch = (e: TouchEvent) => {
    if (lookTouchId === null) return;
    for (let i = 0; i < e.changedTouches.length; i++) {
      if (e.changedTouches[i].identifier === lookTouchId) {
        lookTouchId = null;
        break;
      }
    }
  };
  renderer.domElement.addEventListener('touchend', endLookTouch, { passive: true });
  renderer.domElement.addEventListener('touchcancel', endLookTouch, { passive: true });

  // Left virtual joystick
  const joyZone = document.getElementById('joy-zone');
  const joyKnob = document.getElementById('joy-knob');
  let joyTouchId: number | null = null;
  const updateJoystick = (clientX: number, clientY: number) => {
    if (!joyZone || !joyKnob) return;
    const rect = joyZone.getBoundingClientRect();
    const cx = rect.left + rect.width * 0.5;
    const cy = rect.top + rect.height * 0.5;
    const maxR = rect.width * 0.36;
    let dx = clientX - cx;
    let dy = clientY - cy;
    const dist = Math.hypot(dx, dy);
    if (dist > maxR) {
      dx = (dx / dist) * maxR;
      dy = (dy / dist) * maxR;
    }
    joyKnob.style.transform = `translate(${dx}px, ${dy}px)`;
    joyVec.x = dx / maxR;
    joyVec.y = -dy / maxR;
    joyVec.sprint = dist / maxR > 0.85;
  };
  const resetJoystick = () => {
    joyTouchId = null;
    joyVec.x = 0;
    joyVec.y = 0;
    joyVec.sprint = false;
    if (joyKnob) joyKnob.style.transform = 'translate(0px, 0px)';
  };
  if (joyZone) {
    joyZone.addEventListener('touchstart', (e) => {
      if (!gateDismissed) return;
      e.preventDefault();
      if (joyTouchId !== null || e.changedTouches.length === 0) return;
      const t = e.changedTouches[0];
      joyTouchId = t.identifier;
      updateJoystick(t.clientX, t.clientY);
    }, { passive: false });
    joyZone.addEventListener('touchmove', (e) => {
      if (!gateDismissed) return;
      e.preventDefault();
      if (joyTouchId === null) return;
      for (let i = 0; i < e.changedTouches.length; i++) {
        const t = e.changedTouches[i];
        if (t.identifier === joyTouchId) {
          updateJoystick(t.clientX, t.clientY);
          break;
        }
      }
    }, { passive: false });
    joyZone.addEventListener('touchend', (e) => {
      for (let i = 0; i < e.changedTouches.length; i++) {
        if (e.changedTouches[i].identifier === joyTouchId) resetJoystick();
      }
    }, { passive: true });
    joyZone.addEventListener('touchcancel', resetJoystick, { passive: true });
  }

  const bindBtn = (el: HTMLElement | null, onDown: () => void, onUp?: () => void) => {
    if (!el) return;
    let touched = false;
    el.addEventListener('touchstart', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!gateDismissed) return;
      touched = true;
      onDown();
    }, { passive: false });
    if (onUp) {
      el.addEventListener('touchend', () => { if (gateDismissed) onUp(); }, { passive: true });
      el.addEventListener('touchcancel', () => onUp(), { passive: true });
    }
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!gateDismissed) return;
      if (touched) {
        touched = false;
        return;
      }
      onDown();
      if (onUp) onUp();
    });
  };
  bindBtn(btnAction, () => { isTouchActionDown = true; triggerPrimaryAction(); }, () => { isTouchActionDown = false; });
  bindBtn(document.getElementById('btn-jump'), handleJumpOrSmash);
  bindBtn(btnExcav, toggleExcavator);
  bindBtn(btnTake, interact);
  bindBtn(document.getElementById('btn-grab'), () => { void audio.unlockAndPreload(); tryGrabOrDropChunk(); });
  bindBtn(document.getElementById('btn-color'), cycleColor);
  bindBtn(btnCap, cycleCap);
  for (const pill of toolPills) {
    const t = pill.dataset.tool as PlayerTool;
    bindBtn(pill, () => setTool(t));
  }
  bindBtn(document.getElementById('btn-reset'), resetAll);
  bindBtn(btnMute, toggleMute);

  let debugDrive: { throttle: number; steer: number; remaining: number } | null = null;

  // Inspection hook enabled only with `?debug=1`
  if (new URLSearchParams(window.location.search).has('debug')) {
    const quatArr = (o: THREE.Object3D | undefined): [number, number, number, number] | null =>
      o ? [+o.quaternion.x.toFixed(5), +o.quaternion.y.toFixed(5), +o.quaternion.z.toFixed(5), +o.quaternion.w.toFixed(5)] : null;
    (window as unknown as Record<string, unknown>).__bbDebug = {
      teleport: (x: number, z: number, yaw: number, pitch = 0.08, y?: number) => {
        const ty = y ?? (muralGlbLoaded ? getGroundHeightAt(x, z) : 0);
        player.x = x;
        player.z = z;
        player.y = ty;
        player.yaw = yaw;
        player.pitch = pitch;
        player.vy = 0;
        player.onGround = true;
        heroController?.teleport(x, ty, z, yaw + Math.PI);
        const targetCamX = x + Math.sin(yaw) * 3.35 + Math.cos(yaw) * 0.62;
        const targetCamZ = z + Math.cos(yaw) * 3.35 - Math.sin(yaw) * 0.62;
        const targetCamY = ty + Math.max(0.45, 2.05 - Math.sin(pitch) * 1.45);
        smoothedCamPos.set(targetCamX, targetCamY, targetCamZ);
      },
      setTool: (t: PlayerTool) => setTool(t),
      takeTool: (kind: ToolKind) => takeTool(kind),
      interact: () => interact(),
      getToolTableState: () => ({
        loaded: Boolean(toolTable),
        isFallback: toolTable?.isFallback ?? null,
        hasPickedUpTool,
        playerNearTable,
        tableFocus,
        unlocked: [...unlocked],
        toastText: uiToast?.classList.contains('visible') ? uiToast.textContent : null,
        objectiveVisible: uiObjective ? uiObjective.style.display !== 'none' : false,
        props: toolTable
          ? {
              hammer: { has: toolTable.hasProp('hammer'), taken: toolTable.isTaken('hammer') },
              breaker: { has: toolTable.hasProp('breaker'), taken: toolTable.isTaken('breaker') },
              spray: { has: toolTable.hasProp('spray'), taken: toolTable.isTaken('spray') },
            }
          : null,
        boundsLocal: toolTable ? toolTable.getPropBoundsLocal() : null,
      }),
      heroSwing: (heavy = false, pitch = 0.05) =>
        heroController?.triggerHammerSwing(heavy, pitch, player.yaw + Math.PI) ?? false,
      toggleExcavator: () => toggleExcavator(),
      setExcavAim: (yaw: number, pitch: number) => {
        excavAimYaw = yaw;
        excavAimPitch = THREE.MathUtils.clamp(pitch, EXCAV_PITCH_MIN, EXCAV_PITCH_MAX);
      },
      excavSmash: () => triggerExcavatorSmash(),
      drive: (throttle: number, steer: number, seconds: number) => {
        debugDrive = {
          throttle: THREE.MathUtils.clamp(throttle, -1, 1),
          steer: THREE.MathUtils.clamp(steer, -1, 1),
          remaining: Math.max(0, seconds),
        };
        return true;
      },
      collapse: (targetCount: number) => {
        const startIntact = mural.intactCount;
        const right = new THREE.Vector3(1, 0, 0).applyAxisAngle(worldUp, MURAL.yaw);
        const baseY = mural.hitPlane.position.y - MURAL.portraitH * 0.5;
        let broken = 0;
        let collapsed = 0;
        const pt = new THREE.Vector3();
        for (let r = 0; r < MURAL.rows && startIntact - mural.intactCount < targetCount; r += 2) {
          for (let c = 0; c < MURAL.cols && startIntact - mural.intactCount < targetCount; c += 2) {
            const lx = -MURAL.portraitW * 0.5 + (c + 0.5) * (MURAL.portraitW / MURAL.cols);
            const py = baseY + (r + 0.5) * (MURAL.portraitH / MURAL.rows);
            pt.set(MURAL.frontX, py, MURAL.frontZ).addScaledVector(right, lx);
            const res = mural.shatterAt(pt, 0.72, 1.45, 260);
            broken += res.broken;
            collapsed += res.collapsed;
          }
        }
        updateUI();
        return { broken, collapsed, intact: mural.intactCount, chunks: physics.getChunkStats() };
      },
      impactAt: (
        x: number,
        y: number,
        z: number,
        toolKind: 'hammer' | 'breaker' | 'excavator' = 'excavator',
        radius?: number,
        heavy = false
      ) => {
        const res = mural.applyImpact({
          tool: toolKind,
          point: new THREE.Vector3(x, y, z),
          normal: muralOutNormal.clone(),
          force: toolKind === 'excavator' ? 400 : heavy ? 140 : 95,
          heavy,
          radius,
        });
        updateUI();
        return { ...res, intact: mural.intactCount, bodies: physics.getBodyStats() };
      },
      pickAndThrowFrozen: () => {
        let frozenId: number | null = null;
        for (const [id, rec] of physics.dynamicChunks.entries()) {
          if (!rec.body.isDynamic()) {
            frozenId = id;
            break;
          }
        }
        if (frozenId === null) return { ok: false, reason: 'no_frozen_body' };
        const grabbed = physics.grabChunk(frozenId);
        if (!grabbed) return { ok: false, reason: 'grab_failed' };
        physics.releaseChunk(frozenId, { x: 10, y: 6, z: 0 });
        return { ok: true, id: frozenId, bodies: physics.getBodyStats() };
      },
      getFreezeLog: () => physics.freezeLog.map((e) => ({ ...e })),
      spray: () => trySprayAtCrosshair(),
      getState: () => {
        const tip = becoController ? becoController.getBucketTipWorldPos(new THREE.Vector3()) : null;
        let turretWorldPitchDeg: number | null = null;
        let turretWorldRollDeg: number | null = null;
        if (becoController?.turretBone) {
          becoController.root.updateMatrixWorld(true);
          const tq = new THREE.Quaternion();
          becoController.turretBone.getWorldQuaternion(tq);
          const te = new THREE.Euler().setFromQuaternion(tq, 'YXZ');
          turretWorldPitchDeg = +THREE.MathUtils.radToDeg(te.x).toFixed(3);
          turretWorldRollDeg = +THREE.MathUtils.radToDeg(te.z).toFixed(3);
        }
        return {
          loadedGlbCount,
          gateDismissed,
          gateTimedOut,
          settledGateCount: settledGate.size,
          muralGlbLoaded,
          mainGateGlbVisible: Boolean(mainGateGlbRoot?.visible),
          fallbackGateVisible: Boolean(backdrop.mainGate?.group?.visible),
          fallbackMuralVisible: Boolean(backdrop.muralMonument?.group?.visible),
          fallbackStudentVisible: fallbackStudent.group.visible,
          heroActive: Boolean(heroController),
          heroVisible: Boolean(heroController?.root.visible),
          heroAnim: heroController?.currentAnim ?? null,
          breakerState: {
            active: tool === 'breaker' && (isPointerDown || isTouchActionDown) && physics.getHeldBlockIdx() === null,
            paused: heroController?.actions.BreakerHold?.paused ?? null,
            time: heroController?.actions.BreakerHold ? +heroController.actions.BreakerHold.time.toFixed(4) : null,
            timeScale: heroController?.actions.BreakerHold ? +heroController.actions.BreakerHold.getEffectiveTimeScale().toFixed(2) : null,
            innerPos: weaponBreakerInner
              ? [
                  +weaponBreakerInner.position.x.toFixed(4),
                  +weaponBreakerInner.position.y.toFixed(4),
                  +weaponBreakerInner.position.z.toFixed(4),
                ]
              : null,
          },
          weaponHammerAttached: Boolean(weaponHammer),
          weaponBreakerAttached: Boolean(weaponBreaker),
          weaponSprayAttached: Boolean(weaponSpray),
          heroToolParents: {
            hammer: weaponHammer?.parent?.name ?? null,
            breaker: weaponBreaker?.parent?.name ?? null,
            spray: weaponSpray?.parent?.name ?? null,
          },
          intact: mural.intactCount,
          muralTotal: mural.total,
          muralMode: mural.mode,
          drawCalls: renderer.info.render.calls,
          liveHitTargets: mural.getHitTargets().length,
          chunks: physics.getChunkStats(),
          bodies: physics.getBodyStats(),
          voronoi: voronoiMural?.getDebugInfo() ?? null,
          freezeLog: physics.freezeLog.slice(-64),
          player: { ...player },
          heroRotDeg: heroController ? +THREE.MathUtils.radToDeg(heroController.root.rotation.x).toFixed(2) : 0,
          beco: becoController
            ? {
                active: becoController.active,
                pos: [
                  +becoController.root.position.x.toFixed(2),
                  +becoController.root.position.y.toFixed(2),
                  +becoController.root.position.z.toFixed(2),
                ],
                chassisPitchDeg: +THREE.MathUtils.radToDeg(becoController.chassisPitchRock).toFixed(2),
                turretWorldPitchDeg,
                turretWorldRollDeg,
                boomLiftDeg: +THREE.MathUtils.radToDeg(becoController.hydraulics.boomLift).toFixed(1),
                stickExtDeg: +THREE.MathUtils.radToDeg(becoController.hydraulics.stickExt).toFixed(1),
                bucketCurlDeg: +THREE.MathUtils.radToDeg(becoController.hydraulics.bucketCurl).toFixed(1),
                bucketTip: tip ? [+tip.x.toFixed(2), +tip.y.toFixed(2), +tip.z.toFixed(2)] : null,
                boneQuats: {
                  turret: quatArr(becoController.turretBone),
                  boom: quatArr(becoController.boomBone),
                  stick: quatArr(becoController.stickBone),
                  bucket: quatArr(becoController.bucketBone),
                  boomCylBarrel: quatArr(becoController.cylinderPairs[0]?.barrel),
                  boomCylRod: quatArr(becoController.cylinderPairs[0]?.rod),
                  stickCylBarrel: quatArr(becoController.cylinderPairs[1]?.barrel),
                  stickCylRod: quatArr(becoController.cylinderPairs[1]?.rod),
                  bucketCylBarrel: quatArr(becoController.cylinderPairs[2]?.barrel),
                  bucketCylRod: quatArr(becoController.cylinderPairs[2]?.rod),
                },
              }
            : null,
        };
      },
    };
  }

  let prev = performance.now();
  function loop(now: number): void {
    requestAnimationFrame(loop);
    frameIdx++;
    const rawDtMs = now - prev;
    const dt = Math.min(0.05, rawDtMs / 1000);
    prev = now;

    if (rawDtMs > 1 && rawDtMs < 100) {
      dprSampleSum += rawDtMs;
      dprSampleCount++;
      if (dprSampleCount >= 75) {
        const avgMs = dprSampleSum / dprSampleCount;
        dprSampleSum = 0;
        dprSampleCount = 0;
        let nextDpr = curDpr;
        if (avgMs > 25 && curDpr > minDpr) nextDpr = Math.max(minDpr, +(curDpr - 0.15).toFixed(2));
        else if (avgMs < 15.5 && curDpr < maxDpr) nextDpr = Math.min(maxDpr, +(curDpr + 0.1).toFixed(2));
        if (Math.abs(nextDpr - curDpr) >= 0.05) {
          curDpr = nextDpr;
          resizeAll();
        }
      }
    }

    let fwd = THREE.MathUtils.clamp((keys['KeyW'] ? 1 : 0) - (keys['KeyS'] ? 1 : 0) + joyVec.y, -1, 1);
    let side = THREE.MathUtils.clamp((keys['KeyD'] ? 1 : 0) - (keys['KeyA'] ? 1 : 0) + joyVec.x, -1, 1);
    if (debugDrive) {
      fwd = debugDrive.throttle;
      side = debugDrive.steer;
      debugDrive.remaining -= dt;
      if (debugDrive.remaining <= 0) debugDrive = null;
    }
    const sprinting = Boolean(keys['ShiftLeft'] || keys['ShiftRight'] || joyVec.sprint);
    const holdingPrimary = isPointerDown || isTouchActionDown;
    const muralHitTargets = mural.getHitTargets();

    // ---- Excavator driving + full-range high-reach hydraulic demolition ----
    if (becoController && becoController.active) {
      if (keys['ArrowUp']) excavAimPitch = THREE.MathUtils.clamp(excavAimPitch + 1.15 * dt, EXCAV_PITCH_MIN, EXCAV_PITCH_MAX);
      if (keys['ArrowDown']) excavAimPitch = THREE.MathUtils.clamp(excavAimPitch - 1.15 * dt, EXCAV_PITCH_MIN, EXCAV_PITCH_MAX);
      const turretKey = (keys['KeyQ'] ? 1 : 0) - (keys['KeyZ'] ? 1 : 0);
      if (turretKey !== 0) excavAimYaw += turretKey * 1.1 * dt;

      becoController.update(
        dt,
        {
          throttle: fwd,
          steer: side,
          aimYaw: excavAimYaw,
          aimPitch: excavAimPitch,
        },
        muralHitTargets
      );

      // Push loose dynamic rubble chunks outward/forward under the moving or pivoting excavator tracks
      if (Math.abs(becoController.forwardSpeed) > 0.08 || Math.abs(becoController.turnRate) > 0.05) {
        physics.pushChunksInFootprint(
          {
            x: becoController.root.position.x,
            y: becoController.root.position.y,
            z: becoController.root.position.z,
          },
          becoController.yaw,
          1.7,
          2.4,
          {
            x: Math.sin(becoController.yaw) * becoController.forwardSpeed,
            z: Math.cos(becoController.yaw) * becoController.forwardSpeed,
          },
          becoController.turnRate
        );
      }

      player.x = becoController.root.position.x;
      player.z = becoController.root.position.z;
      player.y = becoController.root.position.y;

      // Camera orbits cleanly behind the turret aim direction so aiming UP shows the full 11.1 m mural top!
      const bp = becoController.root.position;
      const backDist = 12.2;
      const backX = bp.x - Math.sin(excavAimYaw) * backDist;
      const backZ = bp.z - Math.cos(excavAimYaw) * backDist;
      const camY = Math.max(3.2, 6.2 - Math.sin(Math.min(EXCAV_PITCH_MAX, excavAimPitch)) * 2.2);
      const lookY = Math.max(2.5, 4.4 + excavAimPitch * 5.2);
      const camAlpha = 1 - Math.exp(-9 * dt);
      smoothedCamPos.lerp(tmpVec.set(backX, camY, backZ), camAlpha);
      smoothedLookAt.lerp(
        tmpVec.set(bp.x + Math.sin(excavAimYaw) * 9.5, lookY, bp.z + Math.cos(excavAimYaw) * 9.5),
        camAlpha
      );

      camera.position.copy(smoothedCamPos).add(becoController.shakeOffset);
      camera.lookAt(smoothedLookAt);

      if (btnExcav) {
        btnExcav.style.display = 'flex';
        btnExcav.textContent = 'EXIT';
      }
      if (btnTake) btnTake.style.display = 'none';
      playerNearTable = false;
      tableFocus = null;
      uiPrompt.style.display = 'block';
      uiPrompt.textContent = `WASD Drive · Mouse Aim (${Math.round(THREE.MathUtils.radToDeg(becoController.hydraulics.boomLift))}°) · Click SMASH · E Exit`;
    } else {
      // Keep parked excavator physics settled & idle-animated (passes live hitTargets every frame!)
      becoController?.update(dt, { throttle: 0, steer: 0 }, muralHitTargets);

      // ---- On-foot hero ----
      const isSpraying = holdingPrimary && tool === 'spray' && physics.getHeldBlockIdx() === null;
      if (isSpraying) {
        sprayCooldown -= dt;
        if (sprayCooldown <= 0) {
          trySprayAtCrosshair();
          sprayCooldown = 0.032;
        }
      }

      const isDrilling = holdingPrimary && tool === 'breaker' && physics.getHeldBlockIdx() === null;
      if (isDrilling) {
        drillCooldown -= dt;
        if (drillCooldown <= 0) {
          executeBreakerPulse();
          drillCooldown = 0.16;
        }
      }
      if (weaponBreakerInner) {
        if (isDrilling) {
          drillVibTime += dt * 78;
          weaponBreakerInner.position.set(
            (Math.random() - 0.5) * 0.015,
            Math.sin(drillVibTime) * 0.025,
            Math.cos(drillVibTime * 1.3) * 0.018
          );
        } else {
          weaponBreakerInner.position.set(0, 0, 0);
        }
      }

      if (heroController) {
        // Physics-driven HeroPhysicsController with live mural hitTargets every frame!
        heroController.update(
          dt,
          {
            moveX: side,
            moveZ: -fwd,
            sprint: sprinting,
            jump: jumpQueued,
            cameraYaw: player.yaw,
            aimPitch: player.pitch,
            isDrilling,
          },
          muralHitTargets
        );
        jumpQueued = false;
        player.x = heroController.root.position.x;
        player.y = heroController.root.position.y;
        player.z = heroController.root.position.z;
        player.onGround = heroController.grounded;
      } else {
        // Fallback procedural character while student-hero.glb loads
        let actualSpeed = 0;
        const inputLen = Math.hypot(fwd, side);
        if (inputLen > 0.08) {
          let fn = fwd;
          let sn = side;
          if (inputLen > 1) {
            fn /= inputLen;
            sn /= inputLen;
          }
          const spd = sprinting ? 8.2 : 4.9;
          const vx = (-Math.sin(player.yaw) * fn + Math.cos(player.yaw) * sn) * spd * dt;
          const vz = (-Math.cos(player.yaw) * fn - Math.sin(player.yaw) * sn) * spd * dt;
          const px0 = player.x;
          const pz0 = player.z;
          if (canWalkFallback(player.x + vx, player.z + vz)) {
            player.x += vx;
            player.z += vz;
          } else if (canWalkFallback(player.x + vx, player.z)) {
            player.x += vx;
          } else if (canWalkFallback(player.x, player.z + vz)) {
            player.z += vz;
          }
          actualSpeed = Math.hypot(player.x - px0, player.z - pz0) / Math.max(dt, 1e-4);
        }
        const supportY = muralGlbLoaded ? getGroundHeightAt(player.x, player.z) : 0;
        if (!player.onGround || player.y > supportY + 0.04) {
          player.vy -= PLAYER_GRAVITY * dt;
          player.y += player.vy * dt;
          if (player.y <= supportY) {
            player.y = supportY;
            player.vy = 0;
            player.onGround = true;
          }
        } else {
          player.y = supportY;
          player.vy = 0;
          player.onGround = true;
        }
        fallbackStudent.group.position.set(player.x, player.y, player.z);
        fallbackStudent.group.rotation.y = player.yaw;
        fallbackStudent.setDrilling(isDrilling);
        fallbackStudent.update(dt, {
          speed: actualSpeed,
          sprinting,
          pitch: player.pitch,
          tool,
          isSpraying,
          isDrilling,
          isHoldingChunk: physics.getHeldBlockIdx() !== null,
          onGround: player.onGround,
        });
      }

      // Third-person over-shoulder camera
      const camDist = 3.35;
      const camRight = 0.62;
      const targetCamX = player.x + Math.sin(player.yaw) * camDist + Math.cos(player.yaw) * camRight;
      const targetCamZ = player.z + Math.cos(player.yaw) * camDist - Math.sin(player.yaw) * camRight;
      const targetCamY = player.y + Math.max(0.45, 2.05 - Math.sin(player.pitch) * 1.45);
      const camAlpha = 1 - Math.exp(-14 * dt);
      smoothedCamPos.lerp(tmpVec.set(targetCamX, targetCamY, targetCamZ), camAlpha);

      let shakeX = 0, shakeY = 0;
      if (cameraShake > 0.001) {
        shakeX = (Math.random() - 0.5) * cameraShake;
        shakeY = (Math.random() - 0.5) * cameraShake;
        cameraShake *= Math.exp(-11 * dt);
      } else {
        cameraShake = 0;
      }

      const heroShake = heroController ? heroController.shakeOffset : tmpVec.set(0, 0, 0);
      camera.position.set(
        smoothedCamPos.x + shakeX + (heroController ? heroShake.x : 0),
        smoothedCamPos.y + shakeY + (heroController ? heroShake.y : 0),
        smoothedCamPos.z + (heroController ? heroShake.z : 0)
      );
      camera.lookAt(
        player.x - Math.sin(player.yaw) * 12,
        player.y + 1.78 + Math.sin(player.pitch) * 10.5,
        player.z - Math.cos(player.yaw) * 12
      );

      const nearExc = isNearExcavator();
      if (btnExcav) {
        btnExcav.style.display = nearExc ? 'flex' : 'none';
        btnExcav.textContent = 'EXC';
      }

      const tf = computeTableFocus();
      playerNearTable = tf.near;
      tableFocus = tf.focus;

      const heldIdx = physics.getHeldBlockIdx();
      if (btnTake) {
        btnTake.style.display = !nearExc && heldIdx === null && tableFocus !== null ? 'flex' : 'none';
      }
      if (heldIdx !== null) {
        raycaster.setFromCamera(centerNdc, camera);
        const holdPt = tmpVec.copy(raycaster.ray.origin).addScaledVector(raycaster.ray.direction, 4.4);
        holdPt.y = Math.max(0.6, holdPt.y);
        physics.holdChunk(heldIdx, holdPt);
        uiPrompt.style.display = 'block';
        uiPrompt.textContent = '[Click / THROW] Throw · [F] Drop';
      } else if (nearExc) {
        uiPrompt.style.display = 'block';
        uiPrompt.textContent = '[E] Drive Excavator (Demolish)';
      } else if (tableFocus !== null) {
        uiPrompt.style.display = 'block';
        uiPrompt.textContent = `Press E to take ${TOOL_LABEL[tableFocus]}`;
      } else {
        if (frameIdx % 4 === 0) {
          raycaster.setFromCamera(centerNdc, camera);
          hoverChunkIdx = physics.pickChunk(raycaster.ray.origin, raycaster.ray.direction, 8.2);
        }
        if (hoverChunkIdx !== null) {
          uiPrompt.style.display = 'block';
          uiPrompt.textContent = '[F] Grab rubble chunk';
        } else {
          uiPrompt.style.display = 'none';
        }
      }
    }

    toolTable?.update(now * 0.001, playerNearTable, tableFocus, !hasPickedUpTool);

    // Keep tight shadow frustum centered near active viewpoint
    sun.target.position.set(player.x - 4, 0, player.z);
    sun.position.set(
      sun.target.position.x + sunDir.x * 95,
      sunDir.y * 95,
      sun.target.position.z + sunDir.z * 95
    );
    skyDome.position.set(player.x, 0, player.z);

    // Step Rapier physics, compound splits, secondary fractures & mass*speed-scaled audio/dust
    const impacts = physics.step(dt);
    for (const ev of impacts) {
      const reaction = voronoiMural?.handlePhysicsImpact(ev) ?? null;
      const energy = Math.max(ev.magnitude, ev.massKg * ev.speed * 1.8);
      if (reaction?.action === 'split') {
        audio.playConcreteBreak(reaction.count + 2);
        audio.playRubbleImpact(Math.max(420, ev.massKg * ev.speed * 1.4));
        vfx.spawnShatterBurst(reaction.pos, worldUp, Math.min(2.0, 0.85 + reaction.count * 0.14));
        cameraShake = Math.min(0.22, cameraShake + 0.06);
      } else if (reaction?.action === 'fracture') {
        audio.playConcreteBreak(reaction.count + 1);
        audio.playRubbleImpact(Math.max(360, ev.massKg * ev.speed * 1.6));
        vfx.spawnShatterBurst(reaction.pos, worldUp, Math.min(1.5, 0.6 + reaction.count * 0.18));
        vfx.spawnGroundPuff(reaction.pos, Math.min(1.15, energy / 420));
      } else if (energy > 85) {
        audio.playRubbleImpact(energy);
        tmpVec.set(ev.pos.x, ev.pos.y, ev.pos.z);
        vfx.spawnGroundPuff(tmpVec, Math.min(1.15, energy / 560));
      }
    }

    // Thrown rubble chunks shatter intact mural blocks
    for (const rec of physics.dynamicChunks.values()) {
      if (!rec.thrown) continue;
      const lv = rec.body.linvel();
      const spd = Math.hypot(lv.x, lv.y, lv.z);
      if (spd < 4.5) continue;
      const pos = rec.body.translation();
      tmpVec.set(pos.x, pos.y, pos.z);
      const hit = mural.shatterFromProjectile(tmpVec, spd);
      if (hit && hit.broken + hit.collapsed + hit.cracked > 0) {
        const totalLost = hit.broken + hit.collapsed;
        rec.thrown = false;
        audio.playHammerHit(totalLost > 0 ? 1.0 : 0.6);
        if (totalLost > 0) audio.playConcreteBreak(totalLost + 2);
        vfx.spawnShatterBurst(
          tmpVec,
          muralOutNormal,
          totalLost > 0 ? Math.min(1.8, 0.75 + totalLost * 0.08) : 0.42
        );
        cameraShake = Math.min(0.20, cameraShake + (totalLost > 0 ? 0.06 + totalLost * 0.008 : 0.025));
        if (totalLost > 0) updateUI();
      }
    }

    mural.update(dt);
    mural.syncFromPhysics();
    vfx.update(dt);

    const dist = Math.max(0, Math.hypot(player.x - MURAL.frontX, player.z - MURAL.frontZ) - 1.5);
    uiDist.textContent = `${dist.toFixed(1)} m`;

    composer.render();
  }

  updateUI();
  syncActionLabel();

  // Wait for 7-asset boot gate (or 15s idle / 45s total timeout) before shader warm-up & start
  await gatePromise;

  // Position spawn camera before shader warm-up & first rendered frame
  const startCamX = player.x + Math.sin(player.yaw) * 3.35 + Math.cos(player.yaw) * 0.62;
  const startCamZ = player.z + Math.cos(player.yaw) * 3.35 - Math.sin(player.yaw) * 0.62;
  const startCamY = player.y + Math.max(0.45, 2.05 - Math.sin(player.pitch) * 1.45);
  smoothedCamPos.set(startCamX, startCamY, startCamZ);
  camera.position.copy(smoothedCamPos);
  camera.lookAt(
    player.x - Math.sin(player.yaw) * 12,
    player.y + 1.78 + Math.sin(player.pitch) * 10.5,
    player.z - Math.cos(player.yaw) * 12
  );

  // Warm up shaders & first texture uploads behind the overlay (temporarily reveal hidden tools)
  const warmupTools = [weaponHammer, weaponBreaker, weaponSpray] as (THREE.Object3D | null)[];
  const prevVis = warmupTools.map((t) => (t ? t.visible : false));
  for (const t of warmupTools) {
    if (t) t.visible = true;
  }
  try {
    if (typeof renderer.compileAsync === 'function') {
      await renderer.compileAsync(scene, camera);
    } else {
      renderer.compile(scene, camera);
    }
  } catch {
    renderer.compile(scene, camera);
  }
  composer.render();
  composer.render();
  warmupTools.forEach((t, i) => {
    if (t) t.visible = prevVis[i];
  });
  syncHeroToolMeshes();

  // Dismiss overlay & enable gameplay
  gateDismissed = true;
  if (loadingOverlay) loadingOverlay.classList.add('hidden');
  prev = performance.now();
  loop(prev);
}

boot();
