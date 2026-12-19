// @ts-nocheck -- ported from iu-mural-demolition starter JS; types TODO
import * as THREE from 'three';
import { MAIN_GATE, MURAL } from '../config';

export function buildCampusBackdrop(scene, mapData) {
  const group = new THREE.Group();

  // Campus ground
  const ground = new THREE.Mesh(
    new THREE.PlaneGeometry(700, 700),
    new THREE.MeshStandardMaterial({ color: 0x557442, roughness: 0.95 })
  );
  ground.rotation.x = -Math.PI / 2;
  ground.position.set(280, 0, -60);
  ground.receiveShadow = true;
  group.add(ground);

  // OSM greens (Diana Chattar, lawns)
  const greenMat = new THREE.MeshStandardMaterial({ color: 0x456b34, roughness: 0.92 });
  for (const g of mapData.backdrop.greens || []) {
    if (g.points.length < 3) continue;
    const shape = new THREE.Shape();
    g.points.forEach(([x, z], i) => (i === 0 ? shape.moveTo(x, -z) : shape.lineTo(x, -z)));
    const mesh = new THREE.Mesh(new THREE.ShapeGeometry(shape), greenMat);
    mesh.rotation.x = -Math.PI / 2;
    mesh.position.y = 0.03;
    mesh.receiveShadow = true;
    group.add(mesh);
  }

  // OSM roads (Highway N704, Main Gate entry road, Y-fork around mural)
  const roadMat = new THREE.MeshStandardMaterial({ color: 0x6b7280, roughness: 0.88 });
  for (const r of mapData.backdrop.roads || []) {
    const width = r.highway === 'trunk' ? 9.5 : 6.2;
    for (let i = 0; i < r.points.length - 1; i++) {
      const [x0, z0] = r.points[i];
      const [x1, z1] = r.points[i + 1];
      const len = Math.hypot(x1 - x0, z1 - z0);
      if (len < 0.2) continue;
      const seg = new THREE.Mesh(new THREE.BoxGeometry(width, 0.06, len + width * 0.45), roadMat);
      seg.position.set((x0 + x1) / 2, 0.02, (z0 + z1) / 2);
      seg.rotation.y = Math.atan2(x1 - x0, z1 - z0);
      seg.receiveShadow = true;
      group.add(seg);
    }
  }

  // Viewable distant IU campus buildings from OSM
  const bldgMat = new THREE.MeshStandardMaterial({ color: 0xd6d3d1, roughness: 0.8 });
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

  // Distant monument markers (replace with Shaheed Minar / Martyrs' Memorial modules from Days-in-Islamic-Uni)
  const monMat = new THREE.MeshStandardMaterial({ color: 0xe2e8f0, roughness: 0.65 });
  for (const m of mapData.distantMonuments || []) {
    const pillar = new THREE.Mesh(new THREE.CylinderGeometry(1.2, 2.0, m.height, 8), monMat);
    pillar.position.set(m.position[0], m.height / 2, m.position[2]);
    group.add(pillar);
  }

  // Mural Plinth & Terracotta Frame anchored to OSM way/1317423289
  const muralBase = new THREE.Group();
  muralBase.position.set(MURAL.centerX, 0, MURAL.centerZ);
  muralBase.rotation.y = MURAL.yaw;
  const plinth = new THREE.Mesh(
    new THREE.BoxGeometry(8.87, MURAL.stepH + MURAL.plinthH, 4.73),
    new THREE.MeshStandardMaterial({ color: 0x16191f, roughness: 0.3, metalness: 0.15 })
  );
  plinth.position.y = (MURAL.stepH + MURAL.plinthH) / 2;
  plinth.castShadow = true;
  plinth.receiveShadow = true;
  muralBase.add(plinth);
  group.add(muralBase);

  // Placeholder Gate Anchor (Antigravity: wire src/world/mainGate.reference.js directly here!)
  const gateMarker = new THREE.Group();
  gateMarker.position.set(MAIN_GATE.x, 0, MAIN_GATE.z);
  gateMarker.rotation.y = MAIN_GATE.yaw;
  const gateMat = new THREE.MeshStandardMaterial({ color: 0xf1f5f9, roughness: 0.65 });
  [-5.2, -1.6, 1.6, 5.2].forEach(lx => {
    const p = new THREE.Mesh(new THREE.BoxGeometry(0.9, 5.8, 1.4), gateMat);
    p.position.set(lx, 2.9, 0);
    p.castShadow = true;
    gateMarker.add(p);
  });
  const lintel = new THREE.Mesh(new THREE.BoxGeometry(12.2, 1.4, 1.5), gateMat);
  lintel.position.set(0, 6.2, 0);
  lintel.castShadow = true;
  gateMarker.add(lintel);
  group.add(gateMarker);

  scene.add(group);
  return group;
}
