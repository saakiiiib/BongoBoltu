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
  // Simple distance-to-edge padding check so player shoulder doesn't clip gate piers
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

function configureSky(sky: Sky, sunDir: THREE.Vector3): void {
  const uniforms = sky.material.uniforms as Record<string, { value: unknown }>;
  uniforms['turbidity'].value = 6.2;
  uniforms['rayleigh'].value = 1.65;
  uniforms['mieCoefficient'].value = 0.0045;
  uniforms['mieDirectionalG'].value = 0.82;
  uniforms['sunPosition'].value = sunDir.clone().multiplyScalar(1000);
  if ('cloudCoverage' in uniforms) uniforms['cloudCoverage'].value = 0.34;
  if ('cloudDensity' in uniforms) uniforms['cloudDensity'].value = 0.36;
  if ('showSunDisc' in uniforms) uniforms['showSunDisc'].value = 1;
}

async function boot(): Promise<void> {
  const mapData = await fetch('data/corridor-map.json').then((r) => r.json());
  const walkablePoly: [number, number][] = mapData.walkableBounds.polygonXZ;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0xcadcf0);
  scene.fog = new THREE.FogExp2(0xd4e2ef, 0.0036);

  const camera = new THREE.PerspectiveCamera(58, window.innerWidth / window.innerHeight, 0.1, 1200);
  const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.02;
  document.body.appendChild(renderer.domElement);

  // Warm Kushtia afternoon sun illuminating both Main Gate front & mural portrait front (East-Southeast)
  const sunDir = new THREE.Vector3(0.72, 0.56, 0.40).normalize();

  // PMREM procedural sky environment so black marble plinth, granite pillar, brass/gold Kalima & hammer reflect sky
  const envScene = new THREE.Scene();
  const envSky = new Sky();
  envSky.scale.setScalar(120);
  configureSky(envSky, sunDir);
  envScene.add(envSky);

  const envGround = new THREE.Mesh(
    new THREE.PlaneGeometry(240, 240),
    new THREE.MeshBasicMaterial({ color: 0x5c6850 })
  );
  envGround.rotation.x = -Math.PI / 2;
  envGround.position.y = -2;
  envScene.add(envGround);

  const pmrem = new THREE.PMREMGenerator(renderer);
  const envRT = pmrem.fromScene(envScene, 0.04);
  scene.environment = envRT.texture;
  pmrem.dispose();

  // Live visible Sky dome inside camera frustum
  const sky = new Sky();
  sky.scale.setScalar(860);
  configureSky(sky, sunDir);
  scene.add(sky);

  // EffectComposer: Render -> SSAO -> subtle Bloom -> Output (ACESFilmic + sRGB)
  const composer = new EffectComposer(renderer);
  composer.addPass(new RenderPass(scene, camera));

  const ssaoPass = new SSAOPass(scene, camera, window.innerWidth, window.innerHeight, 24);
  ssaoPass.kernelRadius = 0.65;
  ssaoPass.minDistance = 0.0008;
  ssaoPass.maxDistance = 0.025;
  composer.addPass(ssaoPass);

  const bloomPass = new UnrealBloomPass(
    new THREE.Vector2(window.innerWidth, window.innerHeight),
    0.14,
    0.36,
    0.94
  );
  composer.addPass(bloomPass);
  composer.addPass(new OutputPass());

  window.addEventListener('resize', () => {
    const w = window.innerWidth;
    const h = window.innerHeight;
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h);
    composer.setSize(w, h);
    ssaoPass.setSize(w, h);
    bloomPass.resolution.set(w, h);
  });

  // Balanced daylight rig aligned to sunDir
  scene.add(new THREE.HemisphereLight(0xcfe4ff, 0x4f5b3f, 0.82));
  const sun = new THREE.DirectionalLight(0xfff1d6, 2.05);
  sun.position.set(282 + sunDir.x * 115, sunDir.y * 115, -61 + sunDir.z * 115);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.camera.left = -68;
  sun.shadow.camera.right = 68;
  sun.shadow.camera.top = 68;
  sun.shadow.camera.bottom = -68;
  sun.shadow.camera.near = 15;
  sun.shadow.camera.far = 230;
  sun.shadow.bias = -0.0005;
  sun.target.position.set(282, 0, -61);
  scene.add(sun, sun.target);

  // Build world first so monument colliders & gate obstacles feed cleanly into physics & player movement
  const backdrop = buildCampusBackdrop(scene, mapData);
  const gateObstacles: GatePolygonObstacle[] = [...(backdrop.gateObstacles || [])];
  const monumentObstacles: SimpleCircleObstacle[] = [...(backdrop.monumentObstacles || [])];
  const glbWalkObstacles: GatePolygonObstacle[] = [];

  const physics = new RapierPhysicsWorld();
  await physics.init(walkablePoly, backdrop.muralMonument?.colliders || []);

  const mural = new MuralDestructionGrid(scene, physics);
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
    for (const w of placement.walkObstacles) {
      glbWalkObstacles.push(w);
    }
    if (placement.mixer) worldMixers.push(placement.mixer);
  };

  // Load hero + tool GLBs asynchronously (never blocks start)
  student.loadGlbAssets((assetName) => {
    markGlbLoaded(assetName);
  });

  // Load world GLBs in parallel, swapping out procedural fallbacks only after successful load
  void loadMainGateGlb().then((res) => {
    if (!res) return;
    physics.clearProceduralGateColliders();
    registerWorldGlb(res);
    if (backdrop.mainGate?.group) backdrop.mainGate.group.visible = false;
    // Clear old procedural gate polygon obstacles so GLB COL_* obstacles take over cleanly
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
  const colors = ['#dc2626', '#111827', '#f8fafc', '#16a34a', '#facc15', '#2563eb'];
  let colorIdx = 0;
  let sprayColor = colors[colorIdx];
  const caps: { name: string; radius: number }[] = [
    { name: 'Fine', radius: 9 },
    { name: 'Std', radius: 18 },
    { name: 'Fat', radius: 30 },
  ];
  let capIdx = 1;

  let isPointerDown = false;
  let isDragging = false;
  let lastMouseX = 0;
  let lastMouseY = 0;
  let sprayCooldown = 0;
  let cameraShake = 0;
  let hoverChunkIdx: number | null = null;

  const uiIntegrity = document.getElementById('ui-integrity')!;
  const uiIntegrityFill = document.getElementById('integrity-fill')!;
  const uiBlocks = document.getElementById('ui-blocks')!;
  const uiTool = document.getElementById('ui-tool')!;
  const uiDist = document.getElementById('ui-dist')!;
  const uiSprayDot = document.getElementById('spray-dot')!;
  const uiCap = document.getElementById('ui-cap')!;
  const uiAudio = document.getElementById('ui-audio')!;
  const uiPrompt = document.getElementById('ui-prompt')!;

  const raycaster = new THREE.Raycaster();
  const centerNdc = new THREE.Vector2(0, 0);
  const tmpOrigin = new THREE.Vector3();
  const tmpDir = new THREE.Vector3();
  const tmpVec = new THREE.Vector3();
  const tmpNormal = mural.getOutNormal();
  const smoothedCamPos = new THREE.Vector3(player.x + 3.2, 2.2, player.z - 1.0);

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
    if (hits.length > 0 && hits[0].distance < 9.5) {
      const hitPt = hits[0].point;
      const res = mural.shatterAt(hitPt, 0.58 * power, 2.25 * power);
      const totalLost = res.broken + res.collapsed;
      if (totalLost > 0) {
        audio.playHammerHit(Math.min(1.35, 0.8 + totalLost * 0.04));
        audio.playRubbleImpact(220 + totalLost * 40);
        if (totalLost >= 5) audio.playConcreteBreak(totalLost);

        vfx.spawnShatterBurst(hitPt, tmpNormal, Math.min(2.4, 0.9 + totalLost * 0.1));
        for (let i = 0; i < Math.min(3, res.impactPositions.length); i++) {
          vfx.spawnShatterBurst(res.impactPositions[i], tmpNormal, 0.75);
        }
        cameraShake = Math.min(0.28, cameraShake + 0.09 + totalLost * 0.008);
        updateUI();
      } else {
        audio.playHammerHit(0.55);
        vfx.spawnShatterBurst(hitPt, tmpNormal, 0.45);
        cameraShake = Math.min(0.18, cameraShake + 0.035);
      }
    } else {
      audio.playHammerHit(0.38);
    }
  }

  function trySprayAtCrosshair(): void {
    raycaster.setFromCamera(centerNdc, camera);
    const hits = raycaster.intersectObject(mural.hitPlane);
    if (hits.length > 0 && hits[0].distance < 9.0 && hits[0].uv) {
      const cap = caps[capIdx];
      mural.sprayUV(hits[0].uv, sprayColor, cap.radius);
      vfx.spawnSprayMist(hits[0].point, tmpNormal, sprayColor);
    }
  }

  function tryGrabOrDropChunk(): void {
    const held = physics.getHeldBlockIdx();
    if (held !== null) {
      physics.releaseChunk(held);
      return;
    }
    raycaster.setFromCamera(centerNdc, camera);
    tmpOrigin.copy(raycaster.ray.origin);
    tmpDir.copy(raycaster.ray.direction);
    const picked = physics.pickChunk(tmpOrigin, tmpDir, 7.2);
    if (picked !== null) {
      physics.grabChunk(picked);
      audio.playRubbleImpact(140);
    }
  }

  function throwHeldChunk(): boolean {
    const held = physics.getHeldBlockIdx();
    if (held === null) return false;
    raycaster.setFromCamera(centerNdc, camera);
    const dir = raycaster.ray.direction;
    const speed = 23.0;
    physics.releaseChunk(held, {
      x: dir.x * speed,
      y: dir.y * speed + 2.6,
      z: dir.z * speed,
    });
    student.triggerThrow();
    audio.playRubbleImpact(260);
    cameraShake = Math.min(0.16, cameraShake + 0.04);
    return true;
  }

  window.addEventListener('keydown', (e) => {
    keys[e.code] = true;
    void audio.unlockAndPreload();
    if (e.code === 'Digit1') setTool('hammer');
    if (e.code === 'Digit2') setTool('spray');
    if (e.code === 'Digit3') setTool('hands');
    if (e.code === 'Digit4') setTool('breaker');
    if (e.code === 'KeyE') {
      colorIdx = (colorIdx + 1) % colors.length;
      sprayColor = colors[colorIdx];
      uiSprayDot.style.background = sprayColor;
      student.setSprayColor(sprayColor);
    }
    if (e.code === 'KeyQ') {
      capIdx = (capIdx + 1) % caps.length;
      uiCap.textContent = caps[capIdx].name;
    }
    if (e.code === 'KeyF') tryGrabOrDropChunk();
    if (e.code === 'KeyM') {
      const m = audio.toggleMute();
      uiAudio.textContent = m ? 'Muted' : 'SFX On';
      uiAudio.style.color = m ? '#fca5a5' : '#86efac';
    }
    if (e.code === 'KeyR') {
      mural.reset();
      vfx.clear();
      updateUI();
    }
  });
  window.addEventListener('keyup', (e) => {
    keys[e.code] = false;
  });

  renderer.domElement.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    void audio.unlockAndPreload();
    isPointerDown = true;
    lastMouseX = e.clientX;
    lastMouseY = e.clientY;
    isDragging = true;

    if (document.pointerLockElement !== renderer.domElement) {
      renderer.domElement.requestPointerLock?.();
    }

    // Left-click always throws held rubble chunk first (in any tool mode)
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
  });

  window.addEventListener('mouseup', () => {
    isPointerDown = false;
    isDragging = false;
  });
  window.addEventListener('blur', () => {
    isPointerDown = false;
    isDragging = false;
  });

  window.addEventListener('mousemove', (e) => {
    if (document.pointerLockElement === renderer.domElement) {
      player.yaw -= e.movementX * 0.0024;
      player.pitch = Math.max(-0.52, Math.min(0.85, player.pitch - e.movementY * 0.0022));
    } else if (isDragging && tool !== 'spray') {
      const dx = e.clientX - lastMouseX;
      const dy = e.clientY - lastMouseY;
      lastMouseX = e.clientX;
      lastMouseY = e.clientY;
      player.yaw -= dx * 0.004;
      player.pitch = Math.max(-0.52, Math.min(0.85, player.pitch - dy * 0.0035));
    }
  });

  let prev = performance.now();
  function loop(now: number): void {
    requestAnimationFrame(loop);
    const dt = Math.min(0.05, (now - prev) / 1000);
    prev = now;

    // Movement
    let fwd = (keys['KeyW'] ? 1 : 0) - (keys['KeyS'] ? 1 : 0);
    let side = (keys['KeyD'] ? 1 : 0) - (keys['KeyA'] ? 1 : 0);
    const sprinting = Boolean(keys['ShiftLeft'] || keys['ShiftRight']);
    let actualSpeed = 0;

    if (fwd || side) {
      const spd = sprinting ? 8.2 : 4.9;
      const len = Math.hypot(fwd, side);
      fwd /= len;
      side /= len;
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

    // Continuous hold-to-spray paint
    const isSpraying = isPointerDown && tool === 'spray' && physics.getHeldBlockIdx() === null;
    if (isSpraying) {
      sprayCooldown -= dt;
      if (sprayCooldown <= 0) {
        trySprayAtCrosshair();
        sprayCooldown = 0.03;
      }
    }

    // Update student mesh & procedural animations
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

    // Third-person over-shoulder camera (never FPS) with damped follow & gentle wall clamp
    const camDist = 3.35;
    const camRight = 0.62;
    const targetCamX = player.x + Math.sin(player.yaw) * camDist + Math.cos(player.yaw) * camRight;
    const targetCamZ = player.z + Math.cos(player.yaw) * camDist - Math.sin(player.yaw) * camRight;
    const targetCamY = Math.max(0.45, 2.05 - Math.sin(player.pitch) * 1.45);
    const camAlpha = 1 - Math.exp(-14 * dt);
    smoothedCamPos.lerp(tmpVec.set(targetCamX, targetCamY, targetCamZ), camAlpha);

    // Subtle damped camera shake on heavy strikes & collapses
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

    // Update held rubble chunk position (smoothly floating ahead of student shoulder)
    const heldIdx = physics.getHeldBlockIdx();
    if (heldIdx !== null) {
      raycaster.setFromCamera(centerNdc, camera);
      const holdPt = tmpVec.copy(raycaster.ray.origin).addScaledVector(raycaster.ray.direction, 4.4);
      holdPt.y = Math.max(0.6, holdPt.y);
      physics.holdChunk(heldIdx, holdPt);
      uiPrompt.style.display = 'block';
      uiPrompt.textContent = '[Click] Throw · [F] Drop';
    } else {
      // Hover raycast hint for grabbable rubble chunks
      raycaster.setFromCamera(centerNdc, camera);
      hoverChunkIdx = physics.pickChunk(raycaster.ray.origin, raycaster.ray.direction, 7.0);
      if (hoverChunkIdx !== null) {
        uiPrompt.style.display = 'block';
        uiPrompt.textContent = '[F] Grab rubble chunk';
      } else {
        uiPrompt.style.display = 'none';
      }
    }

    // Step Rapier physics & react to impact force events (audio + dust + thrown overhangs!)
    const impacts = physics.step(dt);
    for (const ev of impacts) {
      if (ev.magnitude > 75) {
        audio.playRubbleImpact(ev.magnitude);
        tmpVec.set(ev.pos.x, ev.pos.y, ev.pos.z);
        vfx.spawnGroundPuff(tmpVec, Math.min(1.0, ev.magnitude / 520));
      }
    }

    // Check high-speed thrown rubble chunks slamming into the intact mural wall
    for (const rec of physics.dynamicChunks.values()) {
      if (!rec.thrown) continue;
      const lv = rec.body.linvel();
      const spd = Math.hypot(lv.x, lv.y, lv.z);
      if (spd < 5.0) continue;
      const pos = rec.body.translation();
      tmpVec.set(pos.x, pos.y, pos.z);
      const hit = mural.shatterFromProjectile(tmpVec, spd);
      if (hit && hit.broken + hit.collapsed > 0) {
        const totalLost = hit.broken + hit.collapsed;
        rec.thrown = false;
        audio.playHammerHit(1.1);
        audio.playConcreteBreak(totalLost + 4);
        vfx.spawnShatterBurst(tmpVec, tmpNormal, Math.min(2.2, 1.0 + totalLost * 0.1));
        cameraShake = Math.min(0.24, cameraShake + 0.08 + totalLost * 0.008);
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
  loop(prev);
}

boot();
