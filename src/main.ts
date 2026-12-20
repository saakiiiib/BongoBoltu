import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { MAIN_GATE, MURAL } from './config';
import { RapierPhysicsWorld } from './physics/rapierWorld';
import { buildCampusBackdrop } from './world/campusBackdrop';
import { MuralDestructionGrid } from './mural/muralGrid';
import { DebrisAndDustPool } from './effects/debrisAndDust';
import { GroundSprayLayer } from './effects/groundSpray';
import { SoundEngine } from './audio/soundEngine';
import { StudentCharacter, type PlayerTool } from './player/studentCharacter';
import { ExcavatorController } from './world/excavatorController';
import {
  WORLD_PLACEMENTS,
  loadDianaChattarGlb,
  loadExcavatorGltf,
  loadMainGateGlb,
  loadMainGateSurroundingsGlb,
  loadMuralStructureGlb,
  type WorldGlbPlacement,
} from './world/glbModels';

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

/**
 * Exact step-up height query for the mural stairs (Step1=0.20, Step2=0.40, Step3=0.60)
 * and black marble plinth tiers (Tier1=1.52, Tier2=2.12) in `mural-structure.glb` local space.
 * Prevents hero legs from ever sinking/clipping into the mural stairs, and lets jumping land on plinth tops!
 */
const MS_POS = WORLD_PLACEMENTS.muralStructure;
const MS_COS = Math.cos(MS_POS.yaw);
const MS_SIN = Math.sin(MS_POS.yaw);

function getGroundHeightAt(wx: number, wz: number): number {
  const dx = wx - MS_POS.x;
  const dz = wz - MS_POS.z;
  // Transform world XZ -> mural-structure.glb local XZ
  const lx = dx * MS_COS - dz * MS_SIN;
  const lz = dx * MS_SIN + dz * MS_COS;
  const pad = 0.14; // small foot radius padding so toes don't sink at riser edges

  // Check highest tier first (exact bounds measured from mural-structure.glb)
  if (lx >= -3.15 - pad && lx <= 3.15 + pad && lz >= -0.83 - pad && lz <= 0.89 + pad) return 2.12;
  if (lx >= -4.46 - pad && lx <= 4.46 + pad && lz >= -1.56 - pad && lz <= 1.82 + pad) return 1.52;
  if (lx >= -5.532 - pad && lx <= 5.532 + pad && lz >= -2.282 - pad && lz <= 3.482 + pad) return 0.60;
  if (lx >= -5.982 - pad && lx <= 5.982 + pad && lz >= -2.632 - pad && lz <= 3.932 + pad) return 0.40;
  if (lx >= -6.432 - pad && lx <= 6.432 + pad && lz >= -2.982 - pad && lz <= 4.382 + pad) return 0.20;
  return 0.0;
}

const PLAYER_GRAVITY = 18.0;
const PLAYER_JUMP_VEL = 8.1; // ~1.82 m apex from ground, ~2.42 m from Step3 (reaches plinth top & lower mural!)
const STEP_UP_MAX = 0.36;    // smoothly walks up 0.20 m stair risers without jumping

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
  scene.fog = new THREE.FogExp2(0x9bc0e3, 0.0004); // crystal-clear air, no white fog wash

  const camera = new THREE.PerspectiveCamera(58, window.innerWidth / window.innerHeight, 0.15, 950);
  const renderer = new THREE.WebGLRenderer({ antialias: !isTouchLike, powerPreference: 'high-performance' });
  renderer.setPixelRatio(curDpr);
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05; // balanced sunlit Kushtia daylight
  document.body.appendChild(renderer.domElement);

  const sunDir = new THREE.Vector3(0.70, 0.62, 0.36).normalize();

  // Safe LDR gradient sky PMREM (strictly <= 0.96 linear, crisp reflections with ZERO blowout)
  const envScene = new THREE.Scene();
  envScene.add(createGradientSkyDome(sunDir, 60));
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envRT = pmrem.fromScene(envScene, 0.04);
  scene.environment = envRT.texture;
  scene.environmentIntensity = 0.38;
  pmrem.dispose();

  const skyDome = createGradientSkyDome(sunDir, 760);
  scene.add(skyDome);

  // EffectComposer: RenderPass -> OutputPass ONLY (Bloom & SSAO stay off)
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

  // Balanced outdoor daylight rig: bright readable shadows, natural contrast, no white wash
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

  // Subtle shadowless cool rear fill so hero back/backpack & shaded sides remain readable
  const fillLight = new THREE.DirectionalLight(0xc2dcff, 0.42);
  fillLight.position.set(284 - sunDir.x * 60, 42, -60 - sunDir.z * 60);
  scene.add(fillLight);

  // Build world first so monument colliders, gate obstacles & fallback spray targets wire cleanly
  const backdrop = buildCampusBackdrop(scene, mapData);
  const gateObstacles: GatePolygonObstacle[] = [...(backdrop.gateObstacles || [])];
  const monumentObstacles: SimpleCircleObstacle[] = [...(backdrop.monumentObstacles || [])];
  const glbWalkObstacles: GatePolygonObstacle[] = [];
  const sprayTargets: THREE.Object3D[] = [...(backdrop.sprayableMeshes || [])];

  const physics = new RapierPhysicsWorld();
  await physics.init(walkablePoly, backdrop.muralMonument?.colliders || []);

  const mural = new MuralDestructionGrid(scene, physics);
  const groundSpray = new GroundSprayLayer(scene, 480);
  const vfx = new DebrisAndDustPool(scene);
  const audio = new SoundEngine();

  const student = new StudentCharacter();
  scene.add(student.group);

  let excavator: ExcavatorController | null = null;
  let muralGlbLoaded = false;

  // Non-blocking background GLB streaming (all 9 models; game starts immediately with fallbacks)
  const uiModels = document.getElementById('ui-models')!;
  let loadedGlbCount = 0;
  const totalGlbs = 9;
  const markGlbLoaded = (name: string) => {
    loadedGlbCount++;
    uiModels.textContent = loadedGlbCount >= totalGlbs ? 'GLB: 9/9' : `GLB: ${loadedGlbCount}/${totalGlbs}`;
    if (loadedGlbCount >= totalGlbs) uiModels.style.color = '#86efac';
    void name;
  };
  const registerWorldGlb = (placement: WorldGlbPlacement) => {
    scene.add(placement.root);
    for (const c of placement.colliders) {
      physics.addFixedBoxCollider(c.center, c.halfExtents, c.yaw);
    }
    for (const w of placement.walkObstacles) glbWalkObstacles.push(w);
    for (const m of placement.sprayableMeshes) sprayTargets.push(m);
  };

  student.loadGlbAssets((assetName) => markGlbLoaded(assetName));

  void loadMainGateGlb().then((res) => {
    if (!res) return;
    physics.clearProceduralGateColliders();
    registerWorldGlb(res);
    if (backdrop.mainGate?.group) backdrop.mainGate.group.visible = false;
    gateObstacles.length = 0;
    markGlbLoaded('main-gate.glb');
  });
  void loadMainGateSurroundingsGlb().then((res) => {
    if (!res) return;
    registerWorldGlb(res);
    markGlbLoaded('main-gate-surroundings.glb');
  });
  void loadDianaChattarGlb().then((res) => {
    if (!res) return;
    registerWorldGlb(res);
    markGlbLoaded('diana-chattar.glb');
  });
  void loadMuralStructureGlb().then((res) => {
    if (!res) return;
    physics.clearProceduralMonumentColliders();
    registerWorldGlb(res);
    if (backdrop.muralMonument?.group) backdrop.muralMonument.group.visible = false;
    monumentObstacles.length = 0; // replaced by exact vertical step-up/jump heightmap
    muralGlbLoaded = true;
    mural.setPortraitBaseY(WORLD_PLACEMENTS.muralStructure.portraitBaseY);
    updateUI();
    markGlbLoaded('mural-structure.glb');
  });
  void loadExcavatorGltf().then((gltf) => {
    if (!gltf) return;
    const p = WORLD_PLACEMENTS.excavator;
    excavator = new ExcavatorController(gltf, p.x, p.y, p.z, p.yaw);
    scene.add(excavator.root);
    markGlbLoaded('beco-excavator.glb');
  });

  // Player state (now with vertical Y height, jump velocity, and grounded flag for stairs/plinth!)
  const player = {
    x: MAIN_GATE.spawnX,
    y: 0,
    z: MAIN_GATE.spawnZ,
    vy: 0,
    onGround: true,
    yaw: MAIN_GATE.yaw,
    pitch: 0.08,
  };
  const keys: Record<string, boolean> = {};
  let tool: PlayerTool = 'hammer';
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

  let isPointerDown = false;
  let isTouchActionDown = false;
  let isDragging = false;
  let lastMouseX = 0;
  let lastMouseY = 0;
  let pendingExcavAim = 0;
  let sprayCooldown = 0;
  let drillCooldown = 0;
  let cameraShake = 0;
  let hoverChunkIdx: number | null = null;
  let frameIdx = 0;
  const joyVec = { x: 0, y: 0, sprint: false };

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
  const btnAction = document.getElementById('btn-action') as HTMLButtonElement | null;
  const btnExcav = document.getElementById('btn-excav') as HTMLButtonElement | null;
  const btnColorDot = document.getElementById('btn-color-dot') as HTMLElement | null;
  const btnCap = document.getElementById('btn-cap') as HTMLButtonElement | null;
  const btnMute = document.getElementById('btn-mute') as HTMLButtonElement | null;
  const toolPills = Array.from(document.querySelectorAll<HTMLButtonElement>('.tool-pill[data-tool]'));

  const raycaster = new THREE.Raycaster();
  const centerNdc = new THREE.Vector2(0, 0);
  const tmpOrigin = new THREE.Vector3();
  const tmpDir = new THREE.Vector3();
  const tmpVec = new THREE.Vector3();
  const tmpHitNorm = new THREE.Vector3();
  const tmpNormalMatrix = new THREE.Matrix3();
  const worldUp = new THREE.Vector3(0, 1, 0);
  const muralOutNormal = mural.getOutNormal();
  const smoothedCamPos = new THREE.Vector3(player.x + 3.2, 2.2, player.z - 1.0);
  const smoothedLookAt = new THREE.Vector3(player.x - 8, 1.8, player.z);

  let dprSampleSum = 0;
  let dprSampleCount = 0;

  function isNearExcavator(): boolean {
    if (!excavator) return false;
    return Math.hypot(player.x - excavator.x, player.z - excavator.z) <= 7.5;
  }

  function syncActionLabel(): void {
    if (!btnAction) return;
    if (excavator?.active) {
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

  function updateUI(): void {
    const pct = Math.round((mural.intactCount / mural.total) * 100);
    uiBlocks.textContent = String(mural.intactCount);
    uiIntegrity.textContent = `${pct}%`;
    uiIntegrityFill.style.width = `${pct}%`;
  }

  function setTool(next: PlayerTool): void {
    tool = next;
    student.setTool(tool);
    if (!excavator?.active) {
      if (tool === 'hammer') uiTool.textContent = 'Hammer (1)';
      if (tool === 'spray') uiTool.textContent = 'Spray (2)';
      if (tool === 'hands') uiTool.textContent = 'Hands (3)';
      if (tool === 'breaker') uiTool.textContent = 'Breaker (4)';
    }
    for (const pill of toolPills) {
      pill.classList.toggle('active', pill.dataset.tool === tool);
    }
    syncActionLabel();
  }

  function cycleColor(): void {
    colorIdx = (colorIdx + 1) % palette.length;
    sprayColor = palette[colorIdx].hex;
    uiSprayDot.style.background = sprayColor;
    uiColor.textContent = palette[colorIdx].name;
    if (btnColorDot) btnColorDot.style.background = sprayColor;
    student.setSprayColor(sprayColor);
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
    mural.reset();
    groundSpray.clear();
    vfx.clear();
    updateUI();
    syncActionLabel();
  }

  function toggleExcavator(): void {
    if (!excavator) return;
    if (excavator.active) {
      excavator.active = false;
      const exit = excavator.getExitSpot();
      if (canWalkTo(exit.x, exit.z, 0)) {
        player.x = exit.x;
        player.z = exit.z;
      } else {
        player.x = excavator.x;
        player.z = excavator.z + 3.0;
      }
      player.y = muralGlbLoaded ? getGroundHeightAt(player.x, player.z) : 0;
      player.vy = 0;
      player.onGround = true;
      student.group.visible = true;
      setTool(tool);
    } else if (isNearExcavator()) {
      const held = physics.getHeldBlockIdx();
      if (held !== null) physics.releaseChunk(held);
      excavator.active = true;
      student.group.visible = false;
      uiTool.textContent = 'Excavator (E)';
    }
    syncActionLabel();
  }

  function handleJumpOrSmash(): void {
    void audio.unlockAndPreload();
    if (excavator?.active) {
      excavator.triggerDemolish();
      audio.playHammerHit(1.25);
      cameraShake = Math.min(0.24, cameraShake + 0.06);
      return;
    }
    if (player.onGround) {
      player.vy = PLAYER_JUMP_VEL;
      player.onGround = false;
    }
  }

  function canWalkTo(nx: number, nz: number, curY = player.y): boolean {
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
    // Keep player from clipping into mural plinth / stele / pillar walls unless jumping above ledge height
    if (muralGlbLoaded) {
      const targetH = getGroundHeightAt(nx, nz);
      if (targetH > curY + STEP_UP_MAX) return false;
    }
    // Dynamic parked excavator footprint
    if (excavator && !excavator.active) {
      if (Math.hypot(nx - excavator.x, nz - excavator.z) < 2.2 + playerRadius) return false;
    }
    return true;
  }

  function canDriveExcavatorTo(nx: number, nz: number): boolean {
    if (!pointInPolygonXZ(nx, nz, walkablePoly)) return false;
    // Keep heavy excavator tracks clear of the mural plinth & steps while boom easily reaches portrait!
    if (Math.hypot(nx - MURAL.centerX, nz - MURAL.centerZ) < 7.8) return false;
    for (const obs of gateObstacles) {
      if (obs.radius !== undefined && Math.hypot(nx - obs.x, nz - obs.z) < obs.radius + 1.8) return false;
    }
    return true;
  }

  function executeHammerImpact(power = 1.0, radiusScale = 1.0): void {
    raycaster.setFromCamera(centerNdc, camera);
    const hits = raycaster.intersectObject(mural.hitPlane);
    if (hits.length > 0 && hits[0].distance < 10.2) {
      const hitPt = hits[0].point;
      const res = mural.shatterAt(hitPt, 0.58 * radiusScale, 1.15 * power);
      const totalLost = res.broken + res.collapsed;
      if (totalLost > 0) {
        audio.playHammerHit(Math.min(1.35, 0.8 + totalLost * 0.04));
        audio.playRubbleImpact(220 + totalLost * 40);
        if (totalLost >= 4) audio.playConcreteBreak(totalLost);
        vfx.spawnShatterBurst(hitPt, muralOutNormal, Math.min(2.2, 0.85 + totalLost * 0.09));
        for (let i = 0; i < Math.min(2, res.impactPositions.length); i++) {
          vfx.spawnShatterBurst(res.impactPositions[i], muralOutNormal, 0.65);
        }
        cameraShake = Math.min(0.24, cameraShake + 0.08 + totalLost * 0.007);
        updateUI();
      } else {
        audio.playHammerHit(0.55);
        vfx.spawnShatterBurst(hitPt, muralOutNormal, 0.42);
        cameraShake = Math.min(0.16, cameraShake + 0.03);
      }
    } else {
      audio.playHammerHit(0.38);
    }
  }

  /** Hold-to-drill jackhammer pulse with continuous dust & vibration */
  function executeBreakerPulse(): void {
    raycaster.setFromCamera(centerNdc, camera);
    const hits = raycaster.intersectObject(mural.hitPlane);
    if (hits.length > 0 && hits[0].distance < 9.5) {
      const hitPt = hits[0].point;
      const res = mural.shatterAt(hitPt, 0.52, 1.25);
      const totalLost = res.broken + res.collapsed;
      vfx.spawnShatterBurst(hitPt, muralOutNormal, totalLost > 0 ? 1.15 : 0.55);
      cameraShake = Math.min(0.20, cameraShake + 0.045);
      if (totalLost > 0) {
        audio.playConcreteBreak(Math.max(4, totalLost));
        audio.playRubbleImpact(180 + totalLost * 35);
        updateUI();
      } else {
        audio.playHammerHit(0.45);
      }
    } else {
      // Drill dust/vibration feedback even when hitting steps/plinth
      const groundHits = raycaster.intersectObjects(sprayTargets, false);
      if (groundHits.length > 0 && groundHits[0].distance < 6.5) {
        vfx.spawnGroundPuff(groundHits[0].point, 0.65);
        cameraShake = Math.min(0.16, cameraShake + 0.03);
        audio.playHammerHit(0.36);
      }
    }
  }

  /** Spray BOTH the mural portrait (persistent UV + drips) AND ground/steps/plinth (pooled decals) */
  function trySprayAtCrosshair(): void {
    raycaster.setFromCamera(centerNdc, camera);
    const cap = caps[capIdx];

    const muralHit = raycaster.intersectObject(mural.hitPlane)[0];
    const muralDist = muralHit && muralHit.distance < 10.5 ? muralHit.distance : Infinity;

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
    student.triggerThrow();
    audio.playRubbleImpact(260);
    cameraShake = Math.min(0.16, cameraShake + 0.04);
    syncActionLabel();
    return true;
  }

  function triggerPrimaryAction(): void {
    void audio.unlockAndPreload();
    if (excavator?.active) {
      excavator.triggerDemolish();
      audio.playHammerHit(1.2);
      cameraShake = Math.min(0.24, cameraShake + 0.06);
      return;
    }
    if (throwHeldChunk()) return;
    if (tool === 'hammer') {
      student.triggerSwing(() => executeHammerImpact(1.0, 1.0));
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

  // Keyboard controls
  window.addEventListener('keydown', (e) => {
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
    if (e.code === 'KeyE') {
      if (excavator?.active || isNearExcavator()) toggleExcavator();
      else cycleColor();
    }
    if (e.code === 'KeyC') cycleColor();
    if (e.code === 'KeyQ') cycleCap();
    if (e.code === 'KeyF' && !excavator?.active) tryGrabOrDropChunk();
    if (e.code === 'KeyM') toggleMute();
    if (e.code === 'KeyR') resetAll();
  });
  window.addEventListener('keyup', (e) => {
    keys[e.code] = false;
  });

  // Mouse controls (pointer lock + drag fallback)
  renderer.domElement.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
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
  window.addEventListener('mousemove', (e) => {
    if (document.pointerLockElement === renderer.domElement) {
      if (excavator?.active) {
        pendingExcavAim -= e.movementX * 0.0022;
      } else {
        player.yaw -= e.movementX * 0.0024;
        player.pitch = Math.max(-0.62, Math.min(0.85, player.pitch - e.movementY * 0.0022));
      }
    } else if (isDragging && tool !== 'spray' && tool !== 'breaker') {
      const dx = e.clientX - lastMouseX;
      const dy = e.clientY - lastMouseY;
      lastMouseX = e.clientX;
      lastMouseY = e.clientY;
      if (excavator?.active) {
        pendingExcavAim -= dx * 0.004;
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
    void audio.unlockAndPreload();
    if (lookTouchId !== null || e.changedTouches.length === 0) return;
    const t = e.changedTouches[0];
    lookTouchId = t.identifier;
    lookLastX = t.clientX;
    lookLastY = t.clientY;
  }, { passive: true });
  renderer.domElement.addEventListener('touchmove', (e) => {
    if (lookTouchId === null) return;
    for (let i = 0; i < e.changedTouches.length; i++) {
      const t = e.changedTouches[i];
      if (t.identifier === lookTouchId) {
        const dx = t.clientX - lookLastX;
        const dy = t.clientY - lookLastY;
        lookLastX = t.clientX;
        lookLastY = t.clientY;
        if (excavator?.active) {
          pendingExcavAim -= dx * 0.0045;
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
      e.preventDefault();
      if (joyTouchId !== null || e.changedTouches.length === 0) return;
      const t = e.changedTouches[0];
      joyTouchId = t.identifier;
      updateJoystick(t.clientX, t.clientY);
    }, { passive: false });
    joyZone.addEventListener('touchmove', (e) => {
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

  // Touch / click buttons (double-fire guarded)
  const bindBtn = (el: HTMLElement | null, onDown: () => void, onUp?: () => void) => {
    if (!el) return;
    let touched = false;
    el.addEventListener('touchstart', (e) => {
      e.preventDefault();
      e.stopPropagation();
      touched = true;
      onDown();
    }, { passive: false });
    if (onUp) {
      el.addEventListener('touchend', () => onUp(), { passive: true });
      el.addEventListener('touchcancel', () => onUp(), { passive: true });
    }
    el.addEventListener('click', (e) => {
      e.stopPropagation();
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
  bindBtn(document.getElementById('btn-grab'), () => { void audio.unlockAndPreload(); tryGrabOrDropChunk(); });
  bindBtn(document.getElementById('btn-color'), cycleColor);
  bindBtn(btnCap, cycleCap);
  for (const pill of toolPills) {
    const t = pill.dataset.tool as PlayerTool;
    bindBtn(pill, () => setTool(t));
  }
  bindBtn(document.getElementById('btn-reset'), resetAll);
  bindBtn(btnMute, toggleMute);

  // Optional clean read-only/inspection hook enabled only with `?debug=1` (used for automated headless screenshot proof)
  if (new URLSearchParams(window.location.search).has('debug')) {
    (window as unknown as Record<string, unknown>).__bbDebug = {
      teleport: (x: number, z: number, yaw: number, pitch = 0.08, y?: number) => {
        player.x = x;
        player.z = z;
        player.yaw = yaw;
        player.pitch = pitch;
        player.y = y ?? (muralGlbLoaded ? getGroundHeightAt(x, z) : 0);
        player.vy = 0;
        player.onGround = true;
        const targetCamX = player.x + Math.sin(player.yaw) * 3.35 + Math.cos(player.yaw) * 0.62;
        const targetCamZ = player.z + Math.cos(player.yaw) * 3.35 - Math.sin(player.yaw) * 0.62;
        const targetCamY = player.y + Math.max(0.45, 2.05 - Math.sin(player.pitch) * 1.45);
        smoothedCamPos.set(targetCamX, targetCamY, targetCamZ);
      },
      setTool: (t: PlayerTool) => setTool(t),
      jump: () => handleJumpOrSmash(),
      spray: () => trySprayAtCrosshair(),
      smash: () => executeHammerImpact(1.0, 1.2),
      toggleExcavator: () => toggleExcavator(),
      excavSmash: () => excavator?.triggerDemolish(),
      renderOnce: () => composer.render(),
      getState: () => ({
        player: { ...player },
        tool,
        intact: mural.intactCount,
        loadedGlbCount,
        excavator: excavator ? { active: excavator.active, x: excavator.x, z: excavator.z, yaw: excavator.yaw } : null,
      }),
    };
  }

  let prev = performance.now();
  function loop(now: number): void {
    requestAnimationFrame(loop);
    frameIdx++;
    const rawDtMs = now - prev;
    const dt = Math.min(0.05, rawDtMs / 1000);
    prev = now;

    // Smooth adaptive pixel-ratio governor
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

    let fwd = (keys['KeyW'] ? 1 : 0) - (keys['KeyS'] ? 1 : 0) + joyVec.y;
    let side = (keys['KeyD'] ? 1 : 0) - (keys['KeyA'] ? 1 : 0) + joyVec.x;
    const sprinting = Boolean(keys['ShiftLeft'] || keys['ShiftRight'] || joyVec.sprint);
    const holdingPrimary = isPointerDown || isTouchActionDown;

    // ---- Excavator driving & demolition mode ----
    if (excavator && excavator.active) {
      const qTurn = (keys['KeyQ'] ? -1 : 0);
      const events = excavator.update(
        dt,
        { fwd: THREE.MathUtils.clamp(fwd, -1, 1), turn: THREE.MathUtils.clamp(side + qTurn, -1, 1), turretAim: pendingExcavAim },
        canDriveExcavatorTo
      );
      pendingExcavAim = 0;

      // Sync player position to excavator cab for distance/reset/exit
      player.x = excavator.x;
      player.z = excavator.z;
      player.y = 0;
      player.yaw = excavator.yaw;

      for (const ev of events) {
        const res = mural.shatterAt(ev.worldPoint, ev.radiusM, ev.forceScale);
        const totalLost = res.broken + res.collapsed;
        vfx.spawnShatterBurst(ev.worldPoint, muralOutNormal, 2.2);
        cameraShake = Math.min(0.32, cameraShake + 0.16);
        audio.playConcreteBreak(Math.max(8, totalLost));
        audio.playRubbleImpact(420 + totalLost * 25);
        if (totalLost > 0) updateUI();
      }

      // Dramatic wide demolition camera behind & above the excavator cab looking past the boom
      const backX = excavator.x - Math.sin(excavator.yaw) * 11.4;
      const backZ = excavator.z - Math.cos(excavator.yaw) * 11.4;
      const camAlpha = 1 - Math.exp(-9 * dt);
      smoothedCamPos.lerp(tmpVec.set(backX, 6.4, backZ), camAlpha);
      smoothedLookAt.lerp(
        tmpVec.set(
          excavator.x + Math.sin(excavator.yaw) * 9.5,
          4.2,
          excavator.z + Math.cos(excavator.yaw) * 9.5
        ),
        camAlpha
      );
      let sx = 0, sy = 0;
      if (cameraShake > 0.001) {
        sx = (Math.random() - 0.5) * cameraShake;
        sy = (Math.random() - 0.5) * cameraShake;
        cameraShake *= Math.exp(-10 * dt);
      } else {
        cameraShake = 0;
      }
      camera.position.set(smoothedCamPos.x + sx, smoothedCamPos.y + sy, smoothedCamPos.z);
      camera.lookAt(smoothedLookAt);

      if (btnExcav) {
        btnExcav.style.display = 'flex';
        btnExcav.textContent = 'EXIT';
      }
      uiPrompt.style.display = 'block';
      uiPrompt.textContent = 'WASD Drive · Click/Space SMASH · E Exit';
    } else {
      // Idle-animate parked excavator
      if (excavator) excavator.update(dt, { fwd: 0, turn: 0, turretAim: 0 }, canDriveExcavatorTo);

      // ---- On-foot movement + smooth stair step-up + jump physics ----
      let actualSpeed = 0;
      const inputLen = Math.hypot(fwd, side);
      if (inputLen > 0.08) {
        const spd = sprinting ? 8.2 : 4.9;
        if (inputLen > 1) {
          fwd /= inputLen;
          side /= inputLen;
        }
        const vx = (-Math.sin(player.yaw) * fwd + Math.cos(player.yaw) * side) * spd * dt;
        const vz = (-Math.cos(player.yaw) * fwd - Math.sin(player.yaw) * side) * spd * dt;
        const prevX = player.x;
        const prevZ = player.z;
        if (canWalkTo(player.x + vx, player.z + vz)) {
          player.x += vx;
          player.z += vz;
        } else if (canWalkTo(player.x + vx, player.z)) {
          player.x += vx;
        } else if (canWalkTo(player.x, player.z + vz)) {
          player.z += vz;
        }
        actualSpeed = Math.hypot(player.x - prevX, player.z - prevZ) / Math.max(dt, 1e-4);
      }

      // Vertical physics: follow exact mural stairs (0.20/0.40/0.60) & plinth tops (1.52/2.12)
      const supportY = muralGlbLoaded ? getGroundHeightAt(player.x, player.z) : 0;
      if (!player.onGround || player.y > supportY + 0.04) {
        player.vy -= PLAYER_GRAVITY * dt;
        player.y += player.vy * dt;
        if (player.y <= supportY) {
          player.y = supportY;
          player.vy = 0;
          player.onGround = true;
        } else {
          player.onGround = false;
        }
      } else {
        // Smooth grounded snap onto stair tread so hero legs NEVER sink!
        player.y = supportY;
        player.vy = 0;
        player.onGround = true;
      }

      // Continuous hold-to-spray (key 2)
      const isSpraying = holdingPrimary && tool === 'spray' && physics.getHeldBlockIdx() === null;
      if (isSpraying) {
        sprayCooldown -= dt;
        if (sprayCooldown <= 0) {
          trySprayAtCrosshair();
          sprayCooldown = 0.032;
        }
      }

      // Continuous hold-to-drill jackhammer (key 4) with vibration + dust + block shatter!
      const isDrilling = holdingPrimary && tool === 'breaker' && physics.getHeldBlockIdx() === null;
      if (isDrilling) {
        drillCooldown -= dt;
        if (drillCooldown <= 0) {
          executeBreakerPulse();
          drillCooldown = 0.16;
        }
      }
      student.setDrilling(isDrilling);

      student.group.position.set(player.x, player.y, player.z);
      student.group.rotation.y = player.yaw;
      student.update(dt, {
        speed: actualSpeed,
        sprinting,
        pitch: player.pitch,
        tool,
        isSpraying,
        isDrilling,
        isHoldingChunk: physics.getHeldBlockIdx() !== null,
        onGround: player.onGround,
      });

      // Third-person over-shoulder camera (follows player.y cleanly up stairs/jumps!)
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

      camera.position.set(smoothedCamPos.x + shakeX, smoothedCamPos.y + shakeY, smoothedCamPos.z);
      camera.lookAt(
        player.x - Math.sin(player.yaw) * 12,
        player.y + 1.78 + Math.sin(player.pitch) * 10.5,
        player.z - Math.cos(player.yaw) * 12
      );

      // Held chunk & contextual HUD prompts (grab / excavator enter)
      const nearExc = isNearExcavator();
      if (btnExcav) {
        btnExcav.style.display = nearExc ? 'flex' : 'none';
        btnExcav.textContent = 'EXC';
      }

      const heldIdx = physics.getHeldBlockIdx();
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

    // Keep tight shadow frustum centered near active viewpoint
    sun.target.position.set(player.x - 4, 0, player.z);
    sun.position.set(
      sun.target.position.x + sunDir.x * 95,
      sunDir.y * 95,
      sun.target.position.z + sunDir.z * 95
    );
    skyDome.position.set(player.x, 0, player.z);

    // Step Rapier physics & impact-scaled audio/dust
    const impacts = physics.step(dt);
    for (const ev of impacts) {
      if (ev.magnitude > 85) {
        audio.playRubbleImpact(ev.magnitude);
        tmpVec.set(ev.pos.x, ev.pos.y, ev.pos.z);
        vfx.spawnGroundPuff(tmpVec, Math.min(1.0, ev.magnitude / 620));
      }
    }

    // Thrown rubble chunks slam & shatter intact mural blocks (high overhangs included)
    for (const rec of physics.dynamicChunks.values()) {
      if (!rec.thrown) continue;
      const lv = rec.body.linvel();
      const spd = Math.hypot(lv.x, lv.y, lv.z);
      if (spd < 4.5) continue;
      const pos = rec.body.translation();
      tmpVec.set(pos.x, pos.y, pos.z);
      const hit = mural.shatterFromProjectile(tmpVec, spd);
      if (hit && hit.broken + hit.collapsed > 0) {
        const totalLost = hit.broken + hit.collapsed;
        rec.thrown = false;
        audio.playHammerHit(1.1);
        audio.playConcreteBreak(totalLost + 4);
        vfx.spawnShatterBurst(tmpVec, muralOutNormal, Math.min(2.2, 1.0 + totalLost * 0.1));
        cameraShake = Math.min(0.22, cameraShake + 0.08 + totalLost * 0.008);
        updateUI();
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
  loop(prev);
}

boot();
