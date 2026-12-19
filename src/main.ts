// @ts-nocheck -- ported from iu-mural-demolition starter JS; types TODO
import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { MAIN_GATE, MURAL } from './config';
import { RapierPhysicsWorld } from './physics/rapierWorld';
import { buildCampusBackdrop } from './world/campusBackdrop';
import { MuralDestructionGrid } from './mural/muralGrid';

// IU Mural Breaking: student enters IU Main Gate, walks the corridor to the
// Mrittunjoyee Mujib mural, hammers/sprays it. OSM-aligned campus backdrop,
// walkable corridor only. Data: public/data/corridor-map.json

function pointInPolygonXZ(x, z, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, zi] = poly[i], [xj, zj] = poly[j];
    if (((zi > z) !== (zj > z)) && (x < ((xj - xi) * (z - zi)) / (zj - zi + 1e-9) + xi)) {
      inside = !inside;
    }
  }
  return inside;
}

async function boot() {
  const mapData = await fetch('data/corridor-map.json').then(r => r.json());
  const walkablePoly = mapData.walkableBounds.polygonXZ;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0xc8dcf0);
  scene.fog = new THREE.FogExp2(0xc8dcf0, 0.0055);

  const camera = new THREE.PerspectiveCamera(60, window.innerWidth / window.innerHeight, 0.1, 450);
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.shadowMap.enabled = true;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  document.body.appendChild(renderer.domElement);

  const composer = new EffectComposer(renderer);
  composer.addPass(new RenderPass(scene, camera));
  composer.addPass(new OutputPass());
  window.addEventListener('resize', () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
    composer.setSize(window.innerWidth, window.innerHeight);
  });

  scene.add(new THREE.HemisphereLight(0xdbeafe, 0x4b5c3e, 0.75));
  const sun = new THREE.DirectionalLight(0xfff4e0, 1.35);
  sun.position.set(340, 48, -30);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.camera.left = -65; sun.shadow.camera.right = 65;
  sun.shadow.camera.top = 65; sun.shadow.camera.bottom = -65;
  sun.target.position.set(280, 0, -60);
  scene.add(sun, sun.target);

  const physics = new RapierPhysicsWorld();
  await physics.init(walkablePoly);

  buildCampusBackdrop(scene, mapData);
  const mural = new MuralDestructionGrid(scene, physics);

  // Third-person student placeholder (Antigravity: replace with Mixamo rigged .glb)
  const student = new THREE.Mesh(
    new THREE.CapsuleGeometry(0.28, 1.1, 6, 12),
    new THREE.MeshStandardMaterial({ color: 0x1d4ed8, roughness: 0.7 })
  );
  student.castShadow = true;
  scene.add(student);

  const hitAudio = new Audio('assets/audio/sledgehammer-hit.ogg');
  const rubbleAudio = new Audio('assets/audio/stone-rubble.ogg');
  let muted = false;
  const play = (a) => { if (!muted) { a.currentTime = 0; void a.play().catch(() => {}); } };

  const player = { x: MAIN_GATE.spawnX, z: MAIN_GATE.spawnZ, yaw: Math.PI / 2, pitch: 0.08 };
  const keys = {};
  let tool = 'hammer';
  let sprayColor = '#dc2626';
  const colors = ['#dc2626', '#111827', '#f8fafc', '#16a34a', '#facc15'];
  let colorIdx = 0;

  window.addEventListener('keydown', e => {
    keys[e.code] = true;
    if (e.code === 'Digit1') { tool = 'hammer'; document.getElementById('ui-tool').textContent = 'Sledgehammer (1)'; }
    if (e.code === 'Digit2') { tool = 'spray'; document.getElementById('ui-tool').textContent = 'Spray Paint (2)'; }
    if (e.code === 'Digit3') { tool = 'hands'; document.getElementById('ui-tool').textContent = 'Hands (3)'; }
    if (e.code === 'KeyE') { colorIdx = (colorIdx + 1) % colors.length; sprayColor = colors[colorIdx]; }
    if (e.code === 'KeyM') muted = !muted;
    if (e.code === 'KeyR') { mural.reset(); updateUI(); }
  });
  window.addEventListener('keyup', e => { keys[e.code] = false; });

  renderer.domElement.addEventListener('click', () => {
    if (document.pointerLockElement !== renderer.domElement) {
      renderer.domElement.requestPointerLock?.();
    }
    const ray = new THREE.Raycaster();
    ray.setFromCamera(new THREE.Vector2(0, 0), camera);
    const hits = ray.intersectObject(mural.hitPlane);
    if (hits.length > 0 && hits[0].distance < 9.0) {
      if (tool === 'hammer') {
        play(hitAudio);
        if (mural.shatterAt(hits[0].point, 0.58) > 0) play(rubbleAudio);
        updateUI();
      } else if (tool === 'spray' && hits[0].uv) {
        mural.sprayUV(hits[0].uv, sprayColor);
      }
    }
  });

  window.addEventListener('mousemove', e => {
    if (document.pointerLockElement === renderer.domElement) {
      player.yaw -= e.movementX * 0.0024;
      player.pitch = Math.max(-0.5, Math.min(0.85, player.pitch - e.movementY * 0.0022));
    }
  });

  function updateUI() {
    document.getElementById('ui-blocks').textContent = String(mural.intactCount);
    document.getElementById('ui-integrity').textContent = `${Math.round((mural.intactCount / mural.total) * 100)}%`;
  }

  let prev = performance.now();
  function loop(now) {
    requestAnimationFrame(loop);
    const dt = Math.min(0.05, (now - prev) / 1000);
    prev = now;

    let fwd = (keys['KeyW'] ? 1 : 0) - (keys['KeyS'] ? 1 : 0);
    let side = (keys['KeyD'] ? 1 : 0) - (keys['KeyA'] ? 1 : 0);
    if (fwd || side) {
      const spd = keys['ShiftLeft'] ? 8.0 : 4.8;
      const len = Math.hypot(fwd, side);
      fwd /= len; side /= len;
      const nx = player.x + (-Math.sin(player.yaw) * fwd + Math.cos(player.yaw) * side) * spd * dt;
      const nz = player.z + (-Math.cos(player.yaw) * fwd - Math.sin(player.yaw) * side) * spd * dt;
      if (pointInPolygonXZ(nx, nz, walkablePoly)) {
        player.x = nx;
        player.z = nz;
      }
    }

    student.position.set(player.x, 0.9, player.z);
    student.rotation.y = player.yaw;

    const camDist = 3.6;
    camera.position.set(
      player.x + Math.sin(player.yaw) * camDist + Math.cos(player.yaw) * 0.6,
      2.0 - Math.sin(player.pitch) * 1.4,
      player.z + Math.cos(player.yaw) * camDist - Math.sin(player.yaw) * 0.6
    );
    camera.lookAt(
      player.x - Math.sin(player.yaw) * 10,
      1.7 + Math.sin(player.pitch) * 9,
      player.z - Math.cos(player.yaw) * 10
    );

    const dist = Math.max(0, Math.hypot(player.x - MURAL.frontX, player.z - MURAL.frontZ) - 1.5);
    document.getElementById('ui-dist').textContent = `${dist.toFixed(1)} m`;

    physics.step();
    mural.syncFromPhysics();
    composer.render();
  }
  loop(prev);
}

boot();
