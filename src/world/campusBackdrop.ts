// @ts-nocheck -- imports verbatim JS port ./mainGate.js without a separate .d.ts
import * as THREE from 'three';
import { buildMainGate } from './mainGate.js';
import { buildMuralMonument } from './muralMonument';

function addDistantMonument(group, m, mat) {
  const holder = new THREE.Group();
  holder.position.set(m.position[0], 0, m.position[2]);

  if (m.id === 'shaheed-minar') {
    // Classic stepped pedestal + central tall arch + 2 flanking pairs
    const base = new THREE.Mesh(new THREE.BoxGeometry(10, 1.0, 4.5), mat);
    base.position.y = 0.5;
    holder.add(base);
    const offsets = [-3.4, -1.9, 0, 1.9, 3.4];
    const heights = [6.4, 8.6, m.height, 8.6, 6.4];
    offsets.forEach((ox, i) => {
      const col = new THREE.Mesh(new THREE.BoxGeometry(0.45, heights[i], 0.45), mat);
      col.position.set(ox, 1.0 + heights[i] * 0.5, 0);
      holder.add(col);
    });
    const redSun = new THREE.Mesh(
      new THREE.CircleGeometry(2.1, 24),
      new THREE.MeshStandardMaterial({ color: 0xb91c1c, roughness: 0.7, side: THREE.DoubleSide })
    );
    redSun.position.set(0, 6.2, -1.1);
    holder.add(redSun);
  } else if (m.id === 'mukta-bangla') {
    const base = new THREE.Mesh(new THREE.CylinderGeometry(3.8, 4.4, 1.6, 12), mat);
    base.position.y = 0.8;
    const fist = new THREE.Mesh(new THREE.BoxGeometry(1.8, m.height - 1.6, 1.5), mat);
    fist.position.y = 1.6 + (m.height - 1.6) * 0.5;
    holder.add(base, fist);
  } else if (m.id === 'martyrs-memorial') {
    const base = new THREE.Mesh(new THREE.BoxGeometry(9.0, 0.9, 6.0), mat);
    base.position.y = 0.45;
    const slab = new THREE.Mesh(new THREE.ConeGeometry(3.6, m.height, 3), mat);
    slab.position.y = 0.9 + m.height * 0.5;
    holder.add(base, slab);
  } else {
    const basin = new THREE.Mesh(new THREE.CylinderGeometry(3.4, 3.8, 0.8, 20), mat);
    basin.position.y = 0.4;
    const core = new THREE.Mesh(new THREE.CylinderGeometry(0.55, 1.1, m.height, 10), mat);
    core.position.y = m.height * 0.5;
    holder.add(basin, core);
  }
  group.add(holder);
}

export function buildCampusBackdrop(scene, mapData) {
  const group = new THREE.Group();

  // Campus ground plane (lowered to -0.05 so main-gate-surroundings.glb & diana-chattar.glb roads sit cleanly above)
  const ground = new THREE.Mesh(
    new THREE.PlaneGeometry(900, 900),
    new THREE.MeshStandardMaterial({ color: 0x4b6939, roughness: 0.95, envMapIntensity: 0.25 })
  );
  ground.rotation.x = -Math.PI / 2;
  ground.position.set(280, -0.05, -60);
  ground.receiveShadow = true;
  group.add(ground);

  // OSM greens (Diana Chattar, lawns) — kept low below GLB roads/lawns to prevent Z-fighting
  const greenMat = new THREE.MeshStandardMaterial({ color: 0x3e6230, roughness: 0.92, envMapIntensity: 0.22 });
  for (const g of mapData.backdrop.greens || []) {
    if (g.points.length < 3) continue;
    const shape = new THREE.Shape();
    g.points.forEach(([x, z], i) => (i === 0 ? shape.moveTo(x, -z) : shape.lineTo(x, -z)));
    const mesh = new THREE.Mesh(new THREE.ShapeGeometry(shape), greenMat);
    mesh.rotation.x = -Math.PI / 2;
    mesh.position.y = -0.03;
    mesh.receiveShadow = true;
    group.add(mesh);
  }

  // OSM roads (top surface = -0.01 m so Diana Chattar (0.004) & Main Gate Surroundings (0.008..0.012) sit cleanly above!)
  const roadMat = new THREE.MeshStandardMaterial({ color: 0x5c626b, roughness: 0.88, envMapIntensity: 0.25 });
  for (const r of mapData.backdrop.roads || []) {
    const width = r.highway === 'trunk' ? 9.5 : 6.2;
    for (let i = 0; i < r.points.length - 1; i++) {
      const [x0, z0] = r.points[i];
      const [x1, z1] = r.points[i + 1];
      const len = Math.hypot(x1 - x0, z1 - z0);
      if (len < 0.2) continue;
      const seg = new THREE.Mesh(new THREE.BoxGeometry(width, 0.04, len + width * 0.45), roadMat);
      seg.position.set((x0 + x1) / 2, -0.03, (z0 + z1) / 2);
      seg.rotation.y = Math.atan2(x1 - x0, z1 - z0);
      seg.receiveShadow = true;
      group.add(seg);
    }
  }

  // Viewable distant IU campus buildings from OSM
  const bldgMat = new THREE.MeshStandardMaterial({ color: 0xd6d1c8, roughness: 0.82, envMapIntensity: 0.35 });
  for (const b of mapData.backdrop.buildings || []) {
    if (b.points.length < 3) continue;
    const shape = new THREE.Shape();
    b.points.forEach(([x, z], i) => (i === 0 ? shape.moveTo(x, -z) : shape.lineTo(x, -z)));
    const geo = new THREE.ExtrudeGeometry(shape, { depth: b.height || 9.5, bevelEnabled: false });
    const mesh = new THREE.Mesh(geo, bldgMat);
    mesh.rotation.x = -Math.PI / 2;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    group.add(mesh);
  }

  // Distant campus monument landmarks
  const monMat = new THREE.MeshStandardMaterial({ color: 0xe6e4de, roughness: 0.62, envMapIntensity: 0.45 });
  for (const m of mapData.distantMonuments || []) {
    addDistantMonument(group, m, monMat);
  }

  // Real Mrittunjoyee Mujib Mural dressing (3 circular red-white steps, 2-tier black marble plinth,
  // left inscription stele, right dark granite pillar, hollow terracotta frame, backdrop rain trees)
  const muralMonument = buildMuralMonument();
  group.add(muralMonument.group);

  // Real IU Main Gate adapted from docs/refs/mainGate.reference.js anchored to MAIN_GATE (304.91, -64.49, yaw 1.885)
  const mainGate = buildMainGate({ mapData });
  group.add(mainGate.group);

  scene.add(group);

  return {
    group,
    mainGate,
    muralMonument,
    gateObstacles: mainGate.obstacles || [],
    monumentObstacles: muralMonument.obstacles || [],
  };
}
