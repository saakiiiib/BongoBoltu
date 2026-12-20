// @ts-nocheck -- imports verbatim JS port ./mainGate.js without a separate .d.ts
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { buildMainGate } from './mainGate.js';
import { buildMuralMonument } from './muralMonument';

function normalizeForMerge(rawGeo) {
  const geo = rawGeo.index ? rawGeo.toNonIndexed() : rawGeo;
  if (geo !== rawGeo) rawGeo.dispose();
  if (!geo.getAttribute('normal')) geo.computeVertexNormals();
  if (!geo.getAttribute('uv')) {
    const count = geo.getAttribute('position').count;
    geo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(count * 2), 2));
  }
  for (const attr of Object.keys(geo.attributes)) {
    if (attr !== 'position' && attr !== 'normal' && attr !== 'uv') {
      geo.deleteAttribute(attr);
    }
  }
  return geo;
}

function addMergedStatic(parent, parts, material, opts = {}) {
  if (!parts.length) return null;
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  if (!merged) return null;
  const mesh = new THREE.Mesh(merged, material);
  mesh.castShadow = opts.castShadow ?? false;
  mesh.receiveShadow = opts.receiveShadow ?? true;
  mesh.matrixAutoUpdate = false;
  mesh.updateMatrix();
  parent.add(mesh);
  return mesh;
}

function addDistantMonument(group, m, mat) {
  const holder = new THREE.Group();
  holder.position.set(m.position[0], 0, m.position[2]);

  if (m.id === 'shaheed-minar') {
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
      new THREE.CircleGeometry(2.1, 20),
      new THREE.MeshStandardMaterial({ color: 0xaa1c1c, roughness: 0.72, side: THREE.DoubleSide })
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
    const basin = new THREE.Mesh(new THREE.CylinderGeometry(3.4, 3.8, 0.8, 16), mat);
    basin.position.y = 0.4;
    const core = new THREE.Mesh(new THREE.CylinderGeometry(0.55, 1.1, m.height, 10), mat);
    core.position.y = m.height * 0.5;
    holder.add(basin, core);
  }
  holder.matrixAutoUpdate = false;
  holder.updateMatrix();
  group.add(holder);
}

export function buildCampusBackdrop(scene, mapData) {
  const group = new THREE.Group();
  const sprayableMeshes = [];

  // Campus ground plane (natural sunlit green, lowered to -0.05 so GLB roads/plazas sit cleanly above)
  const ground = new THREE.Mesh(
    new THREE.PlaneGeometry(900, 900),
    new THREE.MeshStandardMaterial({ color: 0x466836, roughness: 0.95, envMapIntensity: 0.28 })
  );
  ground.rotation.x = -Math.PI / 2;
  ground.position.set(280, -0.05, -60);
  ground.receiveShadow = true;
  ground.matrixAutoUpdate = false;
  ground.updateMatrix();
  group.add(ground);
  sprayableMeshes.push(ground);

  // Merge all OSM greens into 1 draw call
  const greenMat = new THREE.MeshStandardMaterial({ color: 0x3b5d2c, roughness: 0.94, envMapIntensity: 0.26 });
  const greenParts = [];
  const rotFlat = new THREE.Matrix4().makeRotationX(-Math.PI / 2);
  for (const g of mapData.backdrop.greens || []) {
    if (g.points.length < 3) continue;
    const shape = new THREE.Shape();
    g.points.forEach(([x, z], i) => (i === 0 ? shape.moveTo(x, -z) : shape.lineTo(x, -z)));
    const geo = new THREE.ShapeGeometry(shape);
    geo.applyMatrix4(rotFlat);
    geo.translate(0, -0.03, 0);
    greenParts.push(normalizeForMerge(geo));
  }
  const mergedGreens = addMergedStatic(group, greenParts, greenMat, { castShadow: false, receiveShadow: true });
  if (mergedGreens) sprayableMeshes.push(mergedGreens);

  // Merge all OSM road segments into 1 draw call (readable medium asphalt, top = -0.01 m below GLB asphalt)
  const roadMat = new THREE.MeshStandardMaterial({ color: 0x525a64, roughness: 0.9, envMapIntensity: 0.25 });
  const roadParts = [];
  const tmpM = new THREE.Matrix4();
  const tmpQ = new THREE.Quaternion();
  const tmpY = new THREE.Vector3(0, 1, 0);
  const tmpPos = new THREE.Vector3();
  const tmpScale = new THREE.Vector3(1, 1, 1);
  for (const r of mapData.backdrop.roads || []) {
    const width = r.highway === 'trunk' ? 9.5 : 6.2;
    for (let i = 0; i < r.points.length - 1; i++) {
      const [x0, z0] = r.points[i];
      const [x1, z1] = r.points[i + 1];
      const len = Math.hypot(x1 - x0, z1 - z0);
      if (len < 0.2) continue;
      const geo = new THREE.BoxGeometry(width, 0.04, len + width * 0.45);
      tmpPos.set((x0 + x1) / 2, -0.03, (z0 + z1) / 2);
      tmpQ.setFromAxisAngle(tmpY, Math.atan2(x1 - x0, z1 - z0));
      tmpM.compose(tmpPos, tmpQ, tmpScale);
      geo.applyMatrix4(tmpM);
      roadParts.push(normalizeForMerge(geo));
    }
  }
  const mergedRoads = addMergedStatic(group, roadParts, roadMat, { castShadow: false, receiveShadow: true });
  if (mergedRoads) sprayableMeshes.push(mergedRoads);

  // Merge OSM buildings into near (castShadow) and far (>75 m, no shadow pass cost) batches — 2 draw calls total
  const bldgMat = new THREE.MeshStandardMaterial({ color: 0xc4bdb0, roughness: 0.85, envMapIntensity: 0.30 });
  const nearBldgs = [];
  const farBldgs = [];
  const corridorMidX = 284;
  const corridorMidZ = -60;
  for (const b of mapData.backdrop.buildings || []) {
    if (b.points.length < 3) continue;
    const shape = new THREE.Shape();
    b.points.forEach(([x, z], i) => (i === 0 ? shape.moveTo(x, -z) : shape.lineTo(x, -z)));
    const geo = new THREE.ExtrudeGeometry(shape, { depth: b.height || 9.5, bevelEnabled: false });
    geo.applyMatrix4(rotFlat);
    const p0 = b.points[0];
    const dist = Math.hypot(p0[0] - corridorMidX, p0[1] - corridorMidZ);
    const norm = normalizeForMerge(geo);
    if (dist < 75) nearBldgs.push(norm);
    else farBldgs.push(norm);
  }
  addMergedStatic(group, nearBldgs, bldgMat, { castShadow: true, receiveShadow: true });
  addMergedStatic(group, farBldgs, bldgMat, { castShadow: false, receiveShadow: true });

  // Distant campus monument landmarks
  const monMat = new THREE.MeshStandardMaterial({ color: 0xb8b4ac, roughness: 0.72, envMapIntensity: 0.15 });
  for (const m of mapData.distantMonuments || []) {
    addDistantMonument(group, m, monMat);
  }

  // Fallback Mural dressing (hidden cleanly once mural-structure.glb loads)
  const muralMonument = buildMuralMonument();
  group.add(muralMonument.group);

  // Fallback IU Main Gate starts HIDDEN so two gates never overlap/swap at launch;
  // only revealed if main-gate.glb fails to load.
  const mainGate = buildMainGate({ mapData });
  mainGate.group.visible = false;
  group.add(mainGate.group);

  scene.add(group);

  return {
    group,
    mainGate,
    muralMonument,
    sprayableMeshes,
    gateObstacles: mainGate.obstacles || [],
    monumentObstacles: muralMonument.obstacles || [],
  };
}
