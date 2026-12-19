import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';

// IU Mural Breaking — scaffold.
// Story: student enters IU Main Gate, walks ~43 m west to the Mrittunjoyee
// Mujib mural (demolished 5-6 Aug 2024), hammers it until it collapses.
// Stack follows the Rage Room reference: Three.js + Rapier 3D physics.
// Full data: docs/MAP_AND_RAGE_ROOM_DATA.md, reference photos: docs/refs/

const COLS = 32;
const ROWS = 48;
const MURAL_W = 5.2; // metres, portrait 17 ft wide
const MURAL_H = 7.9; // metres, portrait 26 ft high

await RAPIER.init();
const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setSize(innerWidth, innerHeight);
renderer.shadowMap.enabled = true;
document.body.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x87b5d6);
scene.fog = new THREE.Fog(0x87b5d6, 60, 160);

const camera = new THREE.PerspectiveCamera(55, innerWidth / innerHeight, 0.1, 300);
camera.position.set(10, 5, 16);
camera.lookAt(0, 3.5, 0);

scene.add(new THREE.HemisphereLight(0xcfe8ff, 0x8a7a5a, 1.1));
const sun = new THREE.DirectionalLight(0xffffff, 2.2);
sun.position.set(18, 26, 14);
sun.castShadow = true;
scene.add(sun);

// Ground + fixed physics floor
const ground = new THREE.Mesh(
  new THREE.PlaneGeometry(120, 120),
  new THREE.MeshStandardMaterial({ color: 0x9aa08e }),
);
ground.rotation.x = -Math.PI / 2;
ground.receiveShadow = true;
scene.add(ground);
world.createCollider(
  RAPIER.ColliderDesc.cuboid(60, 0.1, 60).setTranslation(0, -0.1, 0),
);

// Mural: real mosaic photo sliced across COLS x ROWS breakable blocks.
// Blocks start fixed; a click "hammer swing" frees the blocks near the
// mural centre so Rapier drops/bounces/stacks them as rubble.
const texture = new THREE.TextureLoader().load('assets/textures/mural-mosaic.jpg');
texture.colorSpace = THREE.SRGBColorSpace;

interface Block { mesh: THREE.Mesh; body: RAPIER.RigidBody; freed: boolean }
const blocks: Block[] = [];
const bw = MURAL_W / COLS;
const bh = MURAL_H / ROWS;

for (let r = 0; r < ROWS; r++) {
  for (let c = 0; c < COLS; c++) {
    const tex = texture.clone();
    tex.repeat.set(1 / COLS, 1 / ROWS);
    tex.offset.set(c / COLS, 1 - (r + 1) / ROWS);
    tex.needsUpdate = true;
    const mesh = new THREE.Mesh(
      new THREE.BoxGeometry(bw * 0.98, bh * 0.98, 0.18),
      new THREE.MeshStandardMaterial({ map: tex, roughness: 0.9 }),
    );
    const x = -MURAL_W / 2 + bw * (c + 0.5);
    const y = 1.5 + bh * (r + 0.5); // 1.5 m plinth
    mesh.position.set(x, y, 0);
    mesh.castShadow = true;
    scene.add(mesh);
    const body = world.createRigidBody(
      RAPIER.RigidBodyDesc.fixed().setTranslation(x, y, 0),
    );
    world.createCollider(
      RAPIER.ColliderDesc.cuboid(bw / 2, bh / 2, 0.09).setRestitution(0.15),
      body,
    );
    blocks.push({ mesh, body, freed: false });
  }
}

// Plinth
const plinth = new THREE.Mesh(
  new THREE.BoxGeometry(MURAL_W + 1.2, 1.5, 1.4),
  new THREE.MeshStandardMaterial({ color: 0xb8b2a4 }),
);
plinth.position.set(0, 0.75, 0);
plinth.receiveShadow = true;
scene.add(plinth);
world.createCollider(
  RAPIER.ColliderDesc.cuboid((MURAL_W + 1.2) / 2, 0.75, 0.7).setTranslation(0, 0.75, 0),
);

const hitAudio = new Audio('assets/audio/sledgehammer-hit.ogg');
const rubbleAudio = new Audio('assets/audio/stone-rubble.ogg');

let hits = 0;
addEventListener('pointerdown', () => {
  hits++;
  hitAudio.currentTime = 0;
  void hitAudio.play().catch(() => {});
  // Free a growing disc of blocks around a wandering hit point.
  const hx = Math.sin(hits * 2.4) * MURAL_W * 0.3;
  const hy = 1.5 + MURAL_H * (0.35 + 0.3 * Math.abs(Math.sin(hits * 1.7)));
  const radius = 0.7 + hits * 0.12;
  let freedAny = false;
  for (const b of blocks) {
    if (b.freed) continue;
    const p = b.mesh.position;
    if (Math.hypot(p.x - hx, p.y - hy) < radius) {
      b.freed = true;
      freedAny = true;
      b.body.setBodyType(RAPIER.RigidBodyType.Dynamic, true);
      b.body.applyImpulse({ x: (Math.random() - 0.5) * 0.02, y: 0.01, z: 0.05 }, true);
    }
  }
  if (freedAny) {
    rubbleAudio.currentTime = 0;
    void rubbleAudio.play().catch(() => {});
  }
});

addEventListener('keydown', (e) => {
  if (e.key.toLowerCase() === 'r') location.reload();
});
addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
  composer.setSize(innerWidth, innerHeight);
});

const composer = new EffectComposer(renderer);
composer.addPass(new RenderPass(scene, camera));
composer.addPass(new OutputPass());

const tmpPos = new THREE.Vector3();
const tmpQuat = new THREE.Quaternion();
renderer.setAnimationLoop(() => {
  world.step();
  for (const b of blocks) {
    if (!b.freed) continue;
    const t = b.body.translation();
    const q = b.body.rotation();
    b.mesh.position.copy(tmpPos.set(t.x, t.y, t.z));
    b.mesh.quaternion.copy(tmpQuat.set(q.x, q.y, q.z, q.w));
  }
  composer.render();
});
