import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { SSAOPass } from 'three/examples/jsm/postprocessing/SSAOPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { Sky } from 'three/examples/jsm/objects/Sky.js';
import { MAIN_GATE, MURAL } from './config';
import { RapierPhysicsWorld } from './physics/rapierWorld';
import { buildCampusBackdrop } from './world/campusBackdrop';
import { MuralDestructionGrid } from './mural/muralGrid';
import { DebrisAndDustPool } from './effects/debrisAndDust';
import { GroundSprayLayer } from './effects/groundSpray';
import { SoundEngine } from './audio/soundEngine';
import { StudentCharacter, type PlayerTool } from './player/studentCharacter';
import {
  WORLD_PLACEMENTS,
  loadDianaChattarGlb,
  loadExcavatorGlb,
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

/** Crisp clear Kushtia sky — deeper blue, controlled horizon brightness (no white blowout) */
function configureSky(sky: Sky, sunDir: THREE.Vector3): void {
  const uniforms = sky.material.uniforms as Record<string, { value: unknown }>;
  uniforms['turbidity'].value = 2.8;
  uniforms['rayleigh'].value = 1.05;
  uniforms['mieCoefficient'].value = 0.0025;
  uniforms['mieDirectionalG'].value = 0.78;
  uniforms['sunPosition'].value = sunDir.clone().multiplyScalar(1000);
  if ('cloudCoverage' in uniforms) uniforms['cloudCoverage'].value = 0.28;
  if ('cloudDensity' in uniforms) uniforms['cloudDensity'].value = 0.32;
  if ('showSunDisc' in uniforms) uniforms['showSunDisc'].value = 1;
}

async function boot(): Promise<void> {
  const mapData = await fetch('data/corridor-map.json').then((r) => r.json());
  const walkablePoly: [number, number][] = mapData.walkableBounds.polygonXZ;

  const isTouchLike = window.matchMedia('(hover: none), (pointer: coarse)').matches || window.innerWidth <= 900;
  const maxDpr = Math.min(window.devicePixelRatio || 1, isTouchLike ? 1.25 : 1.5);
  let curDpr = maxDpr;
  const minDpr = isTouchLike ? 0.75 : 0.9;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x8db6de);
  // Subtle atmospheric haze (halved density so colors stay crisp and never washed white)
  scene.fog = new THREE.FogExp2(0xc4d8ec, 0.0018);

  const camera = new THREE.PerspectiveCamera(58, window.innerWidth / window.innerHeight, 0.15, 950);
  const renderer = new THREE.WebGLRenderer({ antialias: !isTouchLike, powerPreference: 'high-performance' });
  renderer.setPixelRatio(curDpr);
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 0.78; // rich natural contrast, zero overexposure wash
  document.body.appendChild(renderer.domElement);

  // Warm afternoon sun illuminating both East-facing Main Gate and mural portrait front
  const sunDir = new THREE.Vector3(0.70, 0.62, 0.36).normalize();

  // PMREM sky environment with controlled intensity so PBR marble/steel reflect sky without blasting white
  const envScene = new THREE.Scene();
  const envSky = new Sky();
  envSky.scale.setScalar(120);
  configureSky(envSky, sunDir);
  envScene.add(envSky);

  const envGround = new THREE.Mesh(
    new THREE.PlaneGeometry(240, 240),
    new THREE.MeshBasicMaterial({ color: 0x3f4e34 })
  );
  envGround.rotation.x = -Math.PI / 2;
  envGround.position.y = -2;
  envScene.add(envGround);

  const pmrem = new THREE.PMREMGenerator(renderer);
  const envRT = pmrem.fromScene(envScene, 0.04);
  scene.environment = envRT.texture;
  scene.environmentIntensity = 0.28;
  pmrem.dispose();

  // Live visible Sky dome inside camera frustum
  const sky = new Sky();
  sky.scale.setScalar(820);
  configureSky(sky, sunDir);
  scene.add(sky);

  // EffectComposer: Render -> Half-Res SSAO (12 taps) -> Half-Res Subtle Bloom -> Output (ACESFilmic + sRGB)
  const w0 = window.innerWidth;
  const h0 = window.innerHeight;
  const composer = new EffectComposer(renderer);
  composer.setPixelRatio(curDpr);
  composer.setSize(w0, h0);
  composer.addPass(new RenderPass(scene, camera));

  const ssaoPass = new SSAOPass(scene, camera, Math.max(1, Math.round(w0 * 0.5)), Math.max(1, Math.round(h0 * 0.5)), 12);
  ssaoPass.kernelRadius = 0.55;
  ssaoPass.minDistance = 0.0012;
  ssaoPass.maxDistance = 0.022;
  composer.addPass(ssaoPass);

  // High threshold (1.65) + tiny strength (0.055) keeps white marble, stone, sky & portrait crisp with zero milky bloom
  const bloomPass = new UnrealBloomPass(
    new THREE.Vector2(Math.max(1, Math.round(w0 * 0.5)), Math.max(1, Math.round(h0 * 0.5))),
    0.055,
    0.25,
    1.65
  );
  composer.addPass(bloomPass);
  composer.addPass(new OutputPass());

  function resizeAll(): void {
    const w = window.innerWidth;
    const h = window.innerHeight;
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setPixelRatio(curDpr);
    renderer.setSize(w, h);
    composer.setPixelRatio(curDpr);
    composer.setSize(w, h);
    const hw = Math.max(1, Math.round(w * 0.5));
    const hh = Math.max(1, Math.round(h * 0.5));
    ssaoPass.setSize(hw, hh);
    bloomPass.resolution.set(hw, hh);
  }
  window.addEventListener('resize', resizeAll);

  // Balanced daylight rig aligned to sunDir (no double-exposure)
  scene.add(new THREE.HemisphereLight(0x9ec5f8, 0x3b482e, 0.42));
  const sun = new THREE.DirectionalLight(0xffe9c4, 1.35);
  sun.position.set(284 + sunDir.x * 95, sunDir.y * 95, -60 + sunDir.z * 95);
  sun.castShadow = true;
  sun.shadow.mapSize.set(isTouchLike ? 1024 : 2048, isTouchLike ? 1024 : 2048);
  // Tight frustum around active corridor for sharper shadows & faster shadow pass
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

  // Articulated third-person student (renders procedural fallback instantly, swaps in student-hero.glb + tools)
  const student = new StudentCharacter();
  scene.add(student.group);

  // Non-blocking background GLB streaming (all 9 models; game starts immediately with fallbacks)
  const uiModels = document.getElementById('ui-models')!;
  const worldMixers: THREE.AnimationMixer[] = [];
  let loadedGlbCount = 0;
  const totalGlbs = 9;
  const markGlbLoaded = (name: string) => {
    loadedGlbCount++;
    uiModels.textContent = loadedGlbCount >= totalGlbs ? 'GLB: 9/9 ✓' : `GLB: ${loadedGlbCount}/${totalGlbs}`;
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
    if (placement.mixer) worldMixers.push(placement.mixer);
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
    monumentObstacles.length = 0;
    mural.setPortraitBaseY(WORLD_PLACEMENTS.muralStructure.portraitBaseY);
    updateUI();
    markGlbLoaded('mural-structure.glb');
  });
  void loadExcavatorGlb().then((res) => {
    if (!res) return;
    registerWorldGlb(res);
    markGlbLoaded('beco-excavator.glb');
  });

  // Spawn outside Main Gate facing dead-center through the open arches toward the mural
  const player = {
    x: MAIN_GATE.spawnX,
    z: MAIN_GATE.spawnZ,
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
  let isTouchSpraying = false;
  let isDragging = false;
  let lastMouseX = 0;
  let lastMouseY = 0;
  let sprayCooldown = 0;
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

  // Adaptive DPR governor state
  let dprSampleSum = 0;
  let dprSampleCount = 0;

  function syncActionLabel(): void {
    if (!btnAction) return;
    if (physics.getHeldBlockIdx() !== null) {
      btnAction.textContent = 'THROW';
      btnAction.style.background = 'rgba(220,38,38,0.88)';
    } else if (tool === 'spray') {
      btnAction.textContent = 'SPRAY';
      btnAction.style.background = 'rgba(37,99,235,0.85)';
    } else if (tool === 'hands') {
      btnAction.textContent = 'GRAB';
      btnAction.style.background = 'rgba(51,65,85,0.85)';
    } else {
      btnAction.textContent = tool === 'breaker' ? 'BREAK' : 'SWING';
      btnAction.style.background = 'rgba(217,119,6,0.84)';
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
    if (tool === 'hammer') uiTool.textContent = 'Hammer (1)';
    if (tool === 'spray') uiTool.textContent = 'Spray (2)';
    if (tool === 'hands') uiTool.textContent = 'Hands (3)';
    if (tool === 'breaker') uiTool.textContent = 'Breaker (4)';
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
    uiAudio.textContent = m ? 'Muted' : 'SFX On';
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

  function canWalkTo(nx: number, nz: number): boolean {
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
    return true;
  }

  function executeHammerImpact(power = 1.0): void {
    raycaster.setFromCamera(centerNdc, camera);
    const hits = raycaster.intersectObject(mural.hitPlane);
    if (hits.length > 0 && hits[0].distance < 10.0) {
      const hitPt = hits[0].point;
      const res = mural.shatterAt(hitPt, 0.58 * power, 1.15 * power);
      const totalLost = res.broken + res.collapsed;
      if (totalLost > 0) {
        audio.playHammerHit(Math.min(1.35, 0.8 + totalLost * 0.04));
        audio.playRubbleImpact(220 + totalLost * 40);
        if (totalLost >= 5) audio.playConcreteBreak(totalLost);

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
      // Analytical fallback onto y = 0.015 plane if aiming at empty floor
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
    if (throwHeldChunk()) return;
    if (tool === 'hammer') {
      student.triggerSwing(() => executeHammerImpact(1.0));
    } else if (tool === 'breaker') {
      student.triggerSwing(() => executeHammerImpact(1.38));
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
    if (e.code === 'Digit1') setTool('hammer');
    if (e.code === 'Digit2') setTool('spray');
    if (e.code === 'Digit3') setTool('hands');
    if (e.code === 'Digit4') setTool('breaker');
    if (e.code === 'KeyE') cycleColor();
    if (e.code === 'KeyQ') cycleCap();
    if (e.code === 'KeyF') tryGrabOrDropChunk();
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
    if (!isTouchLike && document.pointerLockElement !== renderer.domElement) {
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
    isTouchSpraying = false;
    isDragging = false;
  });
  window.addEventListener('mousemove', (e) => {
    if (document.pointerLockElement === renderer.domElement) {
      player.yaw -= e.movementX * 0.0024;
      player.pitch = Math.max(-0.62, Math.min(0.85, player.pitch - e.movementY * 0.0022));
    } else if (isDragging && tool !== 'spray') {
      const dx = e.clientX - lastMouseX;
      const dy = e.clientY - lastMouseY;
      lastMouseX = e.clientX;
      lastMouseY = e.clientY;
      player.yaw -= dx * 0.004;
      player.pitch = Math.max(-0.62, Math.min(0.85, player.pitch - dy * 0.0035));
    }
  });

  // Touch drag-look directly on canvas (multi-touch safe: ignores joystick & buttons)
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
        player.yaw -= dx * 0.0048;
        player.pitch = Math.max(-0.62, Math.min(0.85, player.pitch - dy * 0.0042));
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
    joyVec.y = -dy / maxR; // up = forward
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

  // Touch action/tool buttons
  if (btnAction) {
    btnAction.addEventListener('touchstart', (e) => {
      e.preventDefault();
      isTouchSpraying = true;
      triggerPrimaryAction();
    }, { passive: false });
    btnAction.addEventListener('touchend', () => { isTouchSpraying = false; }, { passive: true });
    btnAction.addEventListener('touchcancel', () => { isTouchSpraying = false; }, { passive: true });
    btnAction.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!isTouchLike) triggerPrimaryAction();
    });
  }
  const btnGrab = document.getElementById('btn-grab');
  if (btnGrab) {
    btnGrab.addEventListener('touchstart', (e) => { e.preventDefault(); void audio.unlockAndPreload(); tryGrabOrDropChunk(); }, { passive: false });
    btnGrab.addEventListener('click', (e) => { e.stopPropagation(); if (!isTouchLike) tryGrabOrDropChunk(); });
  }
  const btnColor = document.getElementById('btn-color');
  if (btnColor) {
    btnColor.addEventListener('touchstart', (e) => { e.preventDefault(); cycleColor(); }, { passive: false });
    btnColor.addEventListener('click', (e) => { e.stopPropagation(); if (!isTouchLike) cycleColor(); });
  }
  if (btnCap) {
    btnCap.addEventListener('touchstart', (e) => { e.preventDefault(); cycleCap(); }, { passive: false });
    btnCap.addEventListener('click', (e) => { e.stopPropagation(); if (!isTouchLike) cycleCap(); });
  }
  for (const pill of toolPills) {
    const t = pill.dataset.tool as PlayerTool;
    pill.addEventListener('touchstart', (e) => { e.preventDefault(); setTool(t); }, { passive: false });
    pill.addEventListener('click', (e) => { e.stopPropagation(); if (!isTouchLike) setTool(t); });
  }
  const btnReset = document.getElementById('btn-reset');
  if (btnReset) {
    btnReset.addEventListener('touchstart', (e) => { e.preventDefault(); resetAll(); }, { passive: false });
    btnReset.addEventListener('click', (e) => { e.stopPropagation(); if (!isTouchLike) resetAll(); });
  }
  if (btnMute) {
    btnMute.addEventListener('touchstart', (e) => { e.preventDefault(); toggleMute(); }, { passive: false });
    btnMute.addEventListener('click', (e) => { e.stopPropagation(); if (!isTouchLike) toggleMute(); });
  }

  let prev = performance.now();
  function loop(now: number): void {
    requestAnimationFrame(loop);
    frameIdx++;
    const rawDtMs = now - prev;
    const dt = Math.min(0.05, rawDtMs / 1000);
    prev = now;

    // Smooth adaptive pixel-ratio governor (no quality drop when frame budget is healthy)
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

    // Combined keyboard + virtual joystick movement
    let fwd = (keys['KeyW'] ? 1 : 0) - (keys['KeyS'] ? 1 : 0) + joyVec.y;
    let side = (keys['KeyD'] ? 1 : 0) - (keys['KeyA'] ? 1 : 0) + joyVec.x;
    const sprinting = Boolean(keys['ShiftLeft'] || keys['ShiftRight'] || joyVec.sprint);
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

    // Continuous hold-to-spray paint (both mouse hold and touch SPRAY button hold)
    const isSpraying = (isPointerDown || isTouchSpraying) && tool === 'spray' && physics.getHeldBlockIdx() === null;
    if (isSpraying) {
      sprayCooldown -= dt;
      if (sprayCooldown <= 0) {
        trySprayAtCrosshair();
        sprayCooldown = 0.032;
      }
    }

    // Update student mesh & animations
    student.group.position.set(player.x, 0, player.z);
    student.group.rotation.y = player.yaw;
    student.update(dt, {
      speed: actualSpeed,
      sprinting,
      pitch: player.pitch,
      tool,
      isSpraying,
      isHoldingChunk: physics.getHeldBlockIdx() !== null,
    });

    // Follow shadow camera loosely with player so corridor keeps tight high-resolution shadows
    sun.target.position.set(player.x - 4, 0, player.z);
    sun.position.set(
      sun.target.position.x + sunDir.x * 95,
      sunDir.y * 95,
      sun.target.position.z + sunDir.z * 95
    );

    // Third-person over-shoulder camera (never FPS) with damped follow
    const camDist = 3.35;
    const camRight = 0.62;
    const targetCamX = player.x + Math.sin(player.yaw) * camDist + Math.cos(player.yaw) * camRight;
    const targetCamZ = player.z + Math.cos(player.yaw) * camDist - Math.sin(player.yaw) * camRight;
    const targetCamY = Math.max(0.45, 2.05 - Math.sin(player.pitch) * 1.45);
    const camAlpha = 1 - Math.exp(-14 * dt);
    smoothedCamPos.lerp(tmpVec.set(targetCamX, targetCamY, targetCamZ), camAlpha);

    let shakeX = 0;
    let shakeY = 0;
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
      1.78 + Math.sin(player.pitch) * 10.5,
      player.z - Math.cos(player.yaw) * 12
    );

    // Held chunk tracking & throttled hover raycast (15 Hz)
    const heldIdx = physics.getHeldBlockIdx();
    if (heldIdx !== null) {
      raycaster.setFromCamera(centerNdc, camera);
      const holdPt = tmpVec.copy(raycaster.ray.origin).addScaledVector(raycaster.ray.direction, 4.4);
      holdPt.y = Math.max(0.6, holdPt.y);
      physics.holdChunk(heldIdx, holdPt);
      uiPrompt.style.display = 'block';
      uiPrompt.textContent = '[Click / THROW] Throw · [F] Drop';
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
    for (const wm of worldMixers) wm.update(dt);

    const dist = Math.max(0, Math.hypot(player.x - MURAL.frontX, player.z - MURAL.frontZ) - 1.5);
    uiDist.textContent = `${dist.toFixed(1)} m`;

    composer.render();
  }

  updateUI();
  syncActionLabel();
  loop(prev);
}

boot();
