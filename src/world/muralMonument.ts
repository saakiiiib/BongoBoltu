import * as THREE from 'three';
import { MURAL } from '../config';

/**
 * Exact local coordinates of the Mrittunjoyee Mujib mural portrait plane
 * relative to (MURAL.centerX, 0, MURAL.centerZ) rotated by MURAL.yaw.
 * Local +Z faces east-southeast toward the Main Gate / viewer.
 * Viewer's LEFT = local -X (south); Viewer's RIGHT = local +X (north).
 */
export const MURAL_LAYOUT = (() => {
  const dx = MURAL.frontX - MURAL.centerX;
  const dz = MURAL.frontZ - MURAL.centerZ;
  const c = Math.cos(MURAL.yaw);
  const s = Math.sin(MURAL.yaw);
  const frontLocalZ = dx * s + dz * c; // ~ +2.36 m

  const frameBorder = 0.30;
  const frameDepth = 0.56;
  const frameCenterZ = frontLocalZ - frameDepth * 0.5 + MURAL.blockDepth * 0.5 + 0.04;

  const lowerPlinthH = 0.94;
  const deckSlabH = 0.08;
  const upperPlinthH = MURAL.plinthH - lowerPlinthH - deckSlabH; // 0.50 m
  const lowerPlinthTopY = MURAL.stepH + lowerPlinthH + deckSlabH; // 1.62 m
  const upperPlinthTopY = MURAL.stepH + MURAL.plinthH; // 2.12 m

  const lowerPlinthW = 8.95;
  const lowerPlinthD = 4.90;
  const lowerPlinthCenterZ = 0.95; // extends local Z from -1.50 to +3.40 (~1.0 m in front of portrait)

  const upperPlinthW = 6.90;
  const upperPlinthD = 2.05;
  const upperPlinthCenterZ = frontLocalZ - 0.68; // front face near +2.71 m, supports portrait + flankers

  // Left inscription stele (viewer's left = local -X)
  const steleW = 1.24;
  const steleD = 0.42;
  const steleH = 6.28; // rises above upper plinth deck (~80% of portrait height, matches photo)
  const steleGap = 0.14;
  const steleX = -(MURAL.portraitW * 0.5 + frameBorder + steleGap + steleW * 0.5);
  const steleZ = frameCenterZ + 0.02;

  // Right dark granite pillar (viewer's right = local +X)
  const pillarW = 0.54;
  const pillarD = 0.62;
  const pillarH = 6.56; // sleek dark granite column flanking right edge
  const pillarGap = 0.18;
  const pillarX = MURAL.portraitW * 0.5 + frameBorder + pillarGap + pillarW * 0.5;
  const pillarZ = frameCenterZ + 0.04;

  return {
    frontLocalZ,
    frameBorder,
    frameDepth,
    frameCenterZ,
    lowerPlinthH,
    deckSlabH,
    upperPlinthH,
    lowerPlinthTopY,
    upperPlinthTopY,
    lowerPlinthW,
    lowerPlinthD,
    lowerPlinthCenterZ,
    upperPlinthW,
    upperPlinthD,
    upperPlinthCenterZ,
    steleW,
    steleD,
    steleH,
    steleX,
    steleZ,
    pillarW,
    pillarD,
    pillarH,
    pillarX,
    pillarZ,
    stepRadii: [6.45, 5.80, 5.15] as const,
    stepCenterZ: 0.90,
  };
})();

export interface MonumentBoxCollider {
  name: string;
  localCenter: [number, number, number];
  halfExtents: [number, number, number];
}

export interface MonumentObstacle {
  id: string;
  x: number;
  z: number;
  radius: number;
}

export interface MuralMonumentResult {
  group: THREE.Group;
  colliders: MonumentBoxCollider[];
  obstacles: MonumentObstacle[];
}

function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Procedural polished black granite/marble texture with subtle veining & slab seams */
function createBlackMarbleTextures(): { map: THREE.CanvasTexture; roughnessMap: THREE.CanvasTexture } {
  const w = 512;
  const h = 256;
  const cCan = document.createElement('canvas');
  cCan.width = w;
  cCan.height = h;
  const cCtx = cCan.getContext('2d')!;

  const rCan = document.createElement('canvas');
  rCan.width = w;
  rCan.height = h;
  const rCtx = rCan.getContext('2d')!;

  const rng = createRng(197103);

  cCtx.fillStyle = '#14171c';
  cCtx.fillRect(0, 0, w, h);
  rCtx.fillStyle = '#383838'; // glossy polished marble (~0.22 roughness)
  rCtx.fillRect(0, 0, w, h);

  // Subtle dark-slate cloudy granite variation
  for (let i = 0; i < 420; i++) {
    const x = rng() * w;
    const y = rng() * h;
    const r = 4 + rng() * 20;
    const v = Math.floor(14 + rng() * 22);
    cCtx.fillStyle = `rgba(${v}, ${v + 3}, ${v + 8}, 0.22)`;
    cCtx.beginPath();
    cCtx.arc(x, y, r, 0, Math.PI * 2);
    cCtx.fill();

    const rv = Math.floor(42 + rng() * 38);
    rCtx.fillStyle = `rgba(${rv}, ${rv}, ${rv}, 0.16)`;
    rCtx.beginPath();
    rCtx.arc(x, y, r * 0.9, 0, Math.PI * 2);
    rCtx.fill();
  }

  // Fine mineral flecks
  for (let i = 0; i < 2400; i++) {
    const x = rng() * w;
    const y = rng() * h;
    const bright = rng() > 0.72;
    cCtx.fillStyle = bright ? 'rgba(92, 102, 118, 0.26)' : 'rgba(8, 10, 12, 0.35)';
    cCtx.fillRect(x, y, 1.5, 1.5);
  }

  // Delicate diagonal mineral veins
  for (let v = 0; v < 12; v++) {
    cCtx.strokeStyle = `rgba(110, 118, 128, ${0.06 + rng() * 0.08})`;
    cCtx.lineWidth = 0.8 + rng() * 1.4;
    cCtx.beginPath();
    let vx = rng() * w;
    let vy = rng() * h;
    cCtx.moveTo(vx, vy);
    for (let s = 0; s < 6; s++) {
      vx += (rng() - 0.3) * 65;
      vy += (rng() - 0.35) * 45;
      cCtx.lineTo(vx, vy);
    }
    cCtx.stroke();
  }

  // Crisp vertical black granite cladding slab joints (visible in 01_wikimedia_2021.jpg)
  const slabCount = 6;
  const slabW = w / slabCount;
  for (let s = 0; s < slabCount; s++) {
    const jx = s * slabW;
    cCtx.fillStyle = 'rgba(130, 134, 140, 0.16)';
    cCtx.fillRect(jx, 0, 1.5, h);
    cCtx.fillStyle = 'rgba(4, 5, 7, 0.65)';
    cCtx.fillRect(jx + 1.5, 0, 1.5, h);
    rCtx.fillStyle = 'rgba(180, 180, 180, 0.55)';
    rCtx.fillRect(jx, 0, 3, h);
  }

  const map = new THREE.CanvasTexture(cCan);
  map.colorSpace = THREE.SRGBColorSpace;
  map.wrapS = map.wrapT = THREE.RepeatWrapping;
  map.repeat.set(2, 1);
  map.anisotropy = 4;

  const roughnessMap = new THREE.CanvasTexture(rCan);
  roughnessMap.colorSpace = THREE.NoColorSpace;
  roughnessMap.wrapS = roughnessMap.wrapT = THREE.RepeatWrapping;
  roughnessMap.repeat.set(2, 1);
  roughnessMap.anisotropy = 4;

  return { map, roughnessMap };
}

/** Procedural warm terracotta tile / plaster texture for the portrait outer frame & steps */
function createTerracottaTexture(baseHex: string, groutHex: string, rows: number, cols: number): THREE.CanvasTexture {
  const w = 512;
  const h = 512;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;
  const rng = createRng(80624);

  ctx.fillStyle = groutHex;
  ctx.fillRect(0, 0, w, h);

  const cellW = w / cols;
  const cellH = h / rows;
  const base = new THREE.Color(baseHex);
  for (let r = 0; r < rows; r++) {
    const off = (r % 2) * (cellW * 0.5);
    for (let c = -1; c <= cols; c++) {
      const shift = (rng() - 0.5) * 0.09;
      const col = base.clone().offsetHSL((rng() - 0.5) * 0.01, (rng() - 0.5) * 0.04, shift);
      ctx.fillStyle = `#${col.getHexString()}`;
      ctx.fillRect(c * cellW + off + 2, r * cellH + 2, cellW - 4, cellH - 4);
    }
  }

  for (let i = 0; i < 1400; i++) {
    ctx.fillStyle = rng() > 0.5 ? 'rgba(255,235,215,0.09)' : 'rgba(55,20,12,0.11)';
    ctx.fillRect(rng() * w, rng() * h, 2, 2);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.anisotropy = 4;
  return tex;
}

/** High-resolution CanvasTexture for the Left Inscription Stele (মৃত্যুঞ্জয়ী মুজিব) */
function createInscriptionSteleTexture(): THREE.CanvasTexture {
  const w = 512;
  const h = 2048;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;
  const rng = createRng(20180107);

  // Pale off-white marble frame slab backing
  const bg = ctx.createLinearGradient(0, 0, w, h);
  bg.addColorStop(0, '#e5e6e8');
  bg.addColorStop(0.5, '#d6d8db');
  bg.addColorStop(1, '#c8cacd');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);

  // Subtle Carrara marble veining across outer border
  ctx.strokeStyle = 'rgba(110, 114, 120, 0.14)';
  for (let i = 0; i < 28; i++) {
    ctx.lineWidth = 1 + rng() * 3;
    ctx.beginPath();
    let vx = rng() * w;
    let vy = rng() * h;
    ctx.moveTo(vx, vy);
    for (let s = 0; s < 5; s++) {
      vx += (rng() - 0.5) * 90;
      vy += (rng() - 0.2) * 110;
      ctx.lineTo(vx, vy);
    }
    ctx.stroke();
  }

  const bnFont = '"Hind Siliguri", "Noto Sans Bengali", "SolaimanLipi", "Kalpurush", "Nirmala UI", sans-serif';
  const drawDarkGranitePanel = (y: number, panelH: number) => {
    const px = 42;
    const pw = w - 84;
    const g = ctx.createLinearGradient(px, y, px + pw, y + panelH);
    g.addColorStop(0, '#5a6066');
    g.addColorStop(0.5, '#464b50');
    g.addColorStop(1, '#393d42');
    ctx.fillStyle = g;
    ctx.fillRect(px, y, pw, panelH);

    // Subtle stone speckle
    for (let i = 0; i < 550; i++) {
      ctx.fillStyle = rng() > 0.5 ? 'rgba(210,214,220,0.06)' : 'rgba(12,14,18,0.12)';
      ctx.fillRect(px + rng() * pw, y + rng() * panelH, 2, 2);
    }

    // Crisp recessed dark frame edge
    ctx.strokeStyle = '#1f2328';
    ctx.lineWidth = 5;
    ctx.strokeRect(px, y, pw, panelH);
  };

  // Top Header Relief Band: "মৃত্যুঞ্জয়ী মুজিব"
  ctx.fillStyle = '#c4c7cb';
  ctx.fillRect(32, 34, w - 64, 134);
  ctx.strokeStyle = '#7b7f85';
  ctx.lineWidth = 4;
  ctx.strokeRect(32, 34, w - 64, 134);

  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = 'rgba(255,255,255,0.48)';
  ctx.font = `bold 52px ${bnFont}`;
  ctx.fillText('মৃত্যুঞ্জয়ী মুজিব', w / 2 + 1, 102 + 2);
  ctx.fillStyle = '#2e3237';
  ctx.fillText('মৃত্যুঞ্জয়ী মুজিব', w / 2, 102);

  // Double black-and-white horizontal divider
  ctx.fillStyle = '#16191e';
  ctx.fillRect(0, 198, w, 24);
  ctx.fillStyle = '#ebedf0';
  ctx.fillRect(0, 226, w, 14);

  // Panel 1: English handwritten-style quote plaque
  drawDarkGranitePanel(260, 560);
  ctx.fillStyle = 'rgba(26, 28, 32, 0.85)';
  ctx.font = 'italic 30px Georgia, "Times New Roman", serif';
  const enLines = [
    '"As a man, what concerns',
    'mankind concerns me.',
    'As a Bangalee, I am deeply',
    'involved in all that concerns',
    'Bangalees. This abiding',
    'involvement is born of and',
    'nourished by love, enduring',
    'love, which gives meaning',
    'to my politics and to my',
    'very being."',
  ];
  enLines.forEach((line, idx) => {
    ctx.fillText(line, w / 2, 318 + idx * 42);
  });
  ctx.font = 'italic bold 30px Georgia, serif';
  ctx.fillStyle = '#1a1d21';
  ctx.fillText('— Sheikh Mujibur Rahman', w / 2, 748);
  ctx.font = '22px Georgia, serif';
  ctx.fillText('30.05.73', w / 2 + 86, 782);

  // Double black-and-white divider
  ctx.fillStyle = '#16191e';
  ctx.fillRect(0, 846, w, 28);
  ctx.fillStyle = '#ebedf0';
  ctx.fillRect(0, 878, w, 16);
  ctx.fillStyle = '#16191e';
  ctx.fillRect(0, 898, w, 12);

  // Panel 2: Bengali quote plaque
  drawDarkGranitePanel(930, 500);
  ctx.fillStyle = '#171a1e';
  ctx.font = `bold 29px ${bnFont}`;
  const bnLines = [
    '"একজন মানুষ হিসেবে সমগ্র',
    'মানবজাতি নিয়েই আমি ভাবি।',
    'একজন বাঙালি হিসেবে যা কিছু',
    'বাঙালিদের সাথে সম্পর্কিত তাই',
    'আমাকে গভীরভাবে ভাবায়। এই',
    'নিরন্তর সম্পৃক্তির উৎস ভালোবাসা,',
    'অক্ষয় ভালোবাসা, যে ভালোবাসা',
    'আমার রাজনীতি এবং অস্তিত্বকে',
    'অর্থবহ করে তোলে।"',
  ];
  bnLines.forEach((line, idx) => {
    ctx.fillText(line, w / 2, 990 + idx * 45);
  });

  // Double black-and-white divider
  ctx.fillStyle = '#16191e';
  ctx.fillRect(0, 1456, w, 28);
  ctx.fillStyle = '#ebedf0';
  ctx.fillRect(0, 1488, w, 18);
  ctx.fillStyle = '#16191e';
  ctx.fillRect(0, 1510, w, 12);

  // Panel 3: Inauguration plaque
  drawDarkGranitePanel(1544, 416);
  ctx.fillStyle = '#13161a';
  ctx.font = `bold 23px ${bnFont}`;
  ctx.fillText('জাতির পিতা বঙ্গবন্ধু শেখ মুজিবুর রহমান-এর', w / 2, 1600);
  ctx.fillText('মহান স্মৃতি স্মরণে নির্মিত ম্যুরাল', w / 2, 1634);
  ctx.font = `bold 21px ${bnFont}`;
  ctx.fillText('উদ্বোধন করেন', w / 2, 1682);
  ctx.font = `bold 34px ${bnFont}`;
  ctx.fillText('মৃত্যুঞ্জয়ী মুজিব প্রাঙ্গণ', w / 2, 1726);
  ctx.font = `bold 21px ${bnFont}`;
  ctx.fillText('ইসলামী বিশ্ববিদ্যালয়, কুষ্টিয়া', w / 2, 1774);
  ctx.font = `19px ${bnFont}`;
  ctx.fillText('২৩ পৌষ ১৪২৪ বঙ্গাব্দ · ০৭ জানুয়ারি ২০১৮ খ্রি.', w / 2, 1812);
  ctx.fillRect(110, 1852, w - 220, 3);
  ctx.fillText('শান্তিডাঙ্গা-দুলালপুর · কুষ্টিয়া-ঝিনাইদহ', w / 2, 1898);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

/** Add a simple organic shade tree well outside the walkable corridor behind the mural */
function addBackdropTree(
  parent: THREE.Group,
  x: number,
  z: number,
  height: number,
  crownRadius: number,
  seed: number,
  trunkMat: THREE.Material,
  leafMat: THREE.Material
): void {
  const rng = createRng(seed);
  const tree = new THREE.Group();
  tree.position.set(x, 0, z);

  const trunkH = height * 0.48;
  const trunk = new THREE.Mesh(
    new THREE.CylinderGeometry(0.28, 0.52, trunkH, 9),
    trunkMat
  );
  trunk.position.y = trunkH * 0.5;
  trunk.castShadow = true;
  trunk.receiveShadow = true;
  tree.add(trunk);

  // Branch clusters + wide rain-tree canopy puffs matching campus backdrop photo
  const puffs = 11;
  for (let i = 0; i < puffs; i++) {
    const a = (i / puffs) * Math.PI * 2 + rng() * 0.45;
    const dist = i === 0 ? 0 : crownRadius * (0.34 + rng() * 0.42);
    const pr = crownRadius * (i === 0 ? 0.58 : 0.34 + rng() * 0.22);
    const py = trunkH + crownRadius * (0.28 + rng() * 0.38);
    const puff = new THREE.Mesh(new THREE.IcosahedronGeometry(pr, 1), leafMat);
    puff.position.set(Math.cos(a) * dist, py, Math.sin(a) * dist);
    puff.scale.set(1.18, 0.72 + rng() * 0.22, 1.12);
    puff.rotation.set(rng() * Math.PI, rng() * Math.PI, rng() * Math.PI);
    puff.castShadow = true;
    puff.receiveShadow = true;
    tree.add(puff);
  }

  parent.add(tree);
}

/** Builds the complete Mrittunjoyee Mujib mural architectural dressing anchored to MURAL */
export function buildMuralMonument(): MuralMonumentResult {
  const L = MURAL_LAYOUT;
  const group = new THREE.Group();
  group.name = 'mrittunjoyee-mujib-monument';
  group.position.set(MURAL.centerX, 0, MURAL.centerZ);
  group.rotation.y = MURAL.yaw;

  const marbleTex = createBlackMarbleTextures();
  const blackMarbleMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    map: marbleTex.map,
    roughnessMap: marbleTex.roughnessMap,
    roughness: 0.32,
    metalness: 0.18,
    envMapIntensity: 1.25,
  });

  const darkGraniteMat = new THREE.MeshStandardMaterial({
    color: 0x161920,
    map: marbleTex.map,
    roughnessMap: marbleTex.roughnessMap,
    roughness: 0.22,
    metalness: 0.26,
    envMapIntensity: 1.45,
  });

  const whiteMarbleMat = new THREE.MeshStandardMaterial({
    color: 0xefeae0,
    roughness: 0.36,
    metalness: 0.05,
    envMapIntensity: 0.75,
  });

  const deckStoneMat = new THREE.MeshStandardMaterial({
    color: 0xe6e0d4,
    roughness: 0.58,
    metalness: 0.03,
    envMapIntensity: 0.5,
  });

  const stepRedTex = createTerracottaTexture('#b14d36', '#d8cec1', 6, 8);
  stepRedTex.repeat.set(6, 1);
  const stepRedMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    map: stepRedTex,
    roughness: 0.84,
    metalness: 0.02,
    envMapIntensity: 0.32,
  });

  const terracottaFrameTex = createTerracottaTexture('#b5774b', '#875432', 4, 2);
  const terracottaFrameMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    map: terracottaFrameTex,
    roughness: 0.78,
    metalness: 0.03,
    envMapIntensity: 0.35,
  });

  const innerTrimMat = new THREE.MeshStandardMaterial({
    color: 0x1b1e23,
    roughness: 0.52,
    metalness: 0.14,
  });

  const concreteApronMat = new THREE.MeshStandardMaterial({
    color: 0xcbc6bc,
    roughness: 0.90,
    metalness: 0.02,
    envMapIntensity: 0.25,
  });

  // 0. Pale concrete circular ground apron around the 3 steps (matches Maps wide shot)
  const apron = new THREE.Mesh(
    new THREE.CylinderGeometry(7.75, 7.90, 0.04, 48),
    concreteApronMat
  );
  apron.position.set(0, 0.02, L.stepCenterZ);
  apron.receiveShadow = true;
  group.add(apron);

  // 1. Three circular red-and-white steps (0 -> MURAL.stepH = 0.60 m)
  const stepCount = 3;
  const singleStepH = MURAL.stepH / stepCount; // 0.20 m
  for (let i = 0; i < stepCount; i++) {
    const r = L.stepRadii[i];
    const yBottom = i * singleStepH;

    // Terracotta red cylindrical riser/tread body
    const stepBody = new THREE.Mesh(
      new THREE.CylinderGeometry(r, r + 0.04, singleStepH, 48),
      stepRedMat
    );
    stepBody.position.set(0, yBottom + singleStepH * 0.5, L.stepCenterZ);
    stepBody.castShadow = true;
    stepBody.receiveShadow = true;
    group.add(stepBody);

    // Crisp off-white painted nosing ring around top outer edge of every step
    const trimRing = new THREE.Mesh(
      new THREE.CylinderGeometry(r + 0.025, r + 0.025, 0.048, 48),
      whiteMarbleMat
    );
    trimRing.position.set(0, yBottom + singleStepH - 0.022, L.stepCenterZ);
    trimRing.receiveShadow = true;
    group.add(trimRing);

    // Subtle red inner tread cap inset so top shows red-and-white banding from above
    const treadCap = new THREE.Mesh(
      new THREE.CylinderGeometry(r - 0.14, r - 0.14, 0.012, 48),
      stepRedMat
    );
    treadCap.position.set(0, yBottom + singleStepH + 0.002, L.stepCenterZ);
    treadCap.receiveShadow = true;
    group.add(treadCap);
  }

  // 2. Two-tier glossy black marble plinth (0.60 -> 2.12 m)
  // Lower wider black marble tier
  const lowerTier = new THREE.Mesh(
    new THREE.BoxGeometry(L.lowerPlinthW, L.lowerPlinthH, L.lowerPlinthD),
    blackMarbleMat
  );
  lowerTier.position.set(0, MURAL.stepH + L.lowerPlinthH * 0.5, L.lowerPlinthCenterZ);
  lowerTier.castShadow = true;
  lowerTier.receiveShadow = true;
  group.add(lowerTier);

  // Crisp horizontal white marble inlay stripe wrapping upper edge of lower tier (prominent in real photo)
  const stripeBand = new THREE.Mesh(
    new THREE.BoxGeometry(L.lowerPlinthW + 0.04, 0.085, L.lowerPlinthD + 0.04),
    whiteMarbleMat
  );
  stripeBand.position.set(0, MURAL.stepH + L.lowerPlinthH - 0.13, L.lowerPlinthCenterZ);
  stripeBand.receiveShadow = true;
  group.add(stripeBand);

  // Slightly overhanging pale cream marble deck slab capping the lower tier
  const deckSlab = new THREE.Mesh(
    new THREE.BoxGeometry(L.lowerPlinthW + 0.18, L.deckSlabH, L.lowerPlinthD + 0.18),
    deckStoneMat
  );
  deckSlab.position.set(0, MURAL.stepH + L.lowerPlinthH + L.deckSlabH * 0.5, L.lowerPlinthCenterZ);
  deckSlab.castShadow = true;
  deckSlab.receiveShadow = true;
  group.add(deckSlab);

  // Upper narrower black marble pedestal directly supporting the portrait, stele & pillar
  const upperTier = new THREE.Mesh(
    new THREE.BoxGeometry(L.upperPlinthW, L.upperPlinthH, L.upperPlinthD),
    blackMarbleMat
  );
  upperTier.position.set(0, L.lowerPlinthTopY + L.upperPlinthH * 0.5, L.upperPlinthCenterZ);
  upperTier.castShadow = true;
  upperTier.receiveShadow = true;
  group.add(upperTier);

  // Thin brushed dark trim lip atop upper plinth
  const upperCap = new THREE.Mesh(
    new THREE.BoxGeometry(L.upperPlinthW + 0.08, 0.036, L.upperPlinthD + 0.08),
    whiteMarbleMat
  );
  upperCap.position.set(0, L.upperPlinthTopY - 0.018, L.upperPlinthCenterZ);
  upperCap.receiveShadow = true;
  group.add(upperCap);

  // 3. Hollow terracotta portrait outer frame + dark recessed inner trim
  // Built from 4 separate beams so smashed mosaic blocks reveal sky & trees behind!
  const pW = MURAL.portraitW;
  const pH = MURAL.portraitH;
  const b = L.frameBorder;
  const d = L.frameDepth;
  const fz = L.frameCenterZ;
  const fyBase = L.upperPlinthTopY;

  const leftBeam = new THREE.Mesh(new THREE.BoxGeometry(b, pH + b * 2, d), terracottaFrameMat);
  leftBeam.position.set(-(pW * 0.5 + b * 0.5), fyBase + pH * 0.5, fz);
  leftBeam.castShadow = true;
  leftBeam.receiveShadow = true;
  group.add(leftBeam);

  const rightBeam = new THREE.Mesh(new THREE.BoxGeometry(b, pH + b * 2, d), terracottaFrameMat);
  rightBeam.position.set(pW * 0.5 + b * 0.5, fyBase + pH * 0.5, fz);
  rightBeam.castShadow = true;
  rightBeam.receiveShadow = true;
  group.add(rightBeam);

  const topBeam = new THREE.Mesh(new THREE.BoxGeometry(pW + b * 2, b, d), terracottaFrameMat);
  topBeam.position.set(0, fyBase + pH + b * 0.5, fz);
  topBeam.castShadow = true;
  topBeam.receiveShadow = true;
  group.add(topBeam);

  const botBeam = new THREE.Mesh(new THREE.BoxGeometry(pW + b * 2, b * 0.9, d), terracottaFrameMat);
  botBeam.position.set(0, fyBase + b * 0.05, fz);
  botBeam.castShadow = true;
  botBeam.receiveShadow = true;
  group.add(botBeam);

  // Thin dark recessed reveal bordering the 32x48 mosaic inside the terracotta frame
  const revealThick = 0.055;
  const revealDepth = d + 0.025;
  const leftReveal = new THREE.Mesh(new THREE.BoxGeometry(revealThick, pH + revealThick * 2, revealDepth), innerTrimMat);
  leftReveal.position.set(-(pW * 0.5 + revealThick * 0.5), fyBase + pH * 0.5, fz);
  const rightReveal = new THREE.Mesh(new THREE.BoxGeometry(revealThick, pH + revealThick * 2, revealDepth), innerTrimMat);
  rightReveal.position.set(pW * 0.5 + revealThick * 0.5, fyBase + pH * 0.5, fz);
  const topReveal = new THREE.Mesh(new THREE.BoxGeometry(pW + revealThick * 2, revealThick, revealDepth), innerTrimMat);
  topReveal.position.set(0, fyBase + pH + revealThick * 0.5, fz);
  group.add(leftReveal, rightReveal, topReveal);

  // Two slim top steel lighting arms on top of the portrait frame (visible in 01_wikimedia_2021.jpg)
  const fixtureMat = new THREE.MeshStandardMaterial({ color: 0x3f4752, roughness: 0.35, metalness: 0.8 });
  for (const fx of [-1.75, 1.75]) {
    const post = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.28, 0.06), fixtureMat);
    post.position.set(fx, fyBase + pH + b + 0.14, fz + 0.08);
    const arm = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.05, 0.52), fixtureMat);
    arm.position.set(fx, fyBase + pH + b + 0.26, fz + 0.30);
    const hood = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.08, 0.18), fixtureMat);
    hood.position.set(fx, fyBase + pH + b + 0.24, fz + 0.54);
    hood.rotation.x = 0.55;
    group.add(post, arm, hood);
  }

  // 4. Left Inscription Stele (মৃত্যুঞ্জয়ী মুজিব) — viewer's left = local -X
  const steleTex = createInscriptionSteleTexture();
  const steleFrontMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    map: steleTex,
    roughness: 0.44,
    metalness: 0.08,
    envMapIntensity: 0.55,
  });

  const steleSideMat = new THREE.MeshStandardMaterial({
    color: 0xd9dce0,
    roughness: 0.48,
    metalness: 0.05,
    envMapIntensity: 0.5,
  });

  // Base collar seated squarely on the lower plinth deck (rises right past the upper tier)
  const steleBase = new THREE.Mesh(
    new THREE.BoxGeometry(L.steleW + 0.12, L.upperPlinthH + 0.02, L.steleD + 0.14),
    steleSideMat
  );
  steleBase.position.set(L.steleX, L.lowerPlinthTopY + L.upperPlinthH * 0.5, L.steleZ);
  steleBase.castShadow = true;
  steleBase.receiveShadow = true;
  group.add(steleBase);

  const steleBody = new THREE.Mesh(
    new THREE.BoxGeometry(L.steleW, L.steleH, L.steleD),
    [steleSideMat, steleSideMat, steleSideMat, steleSideMat, steleFrontMat, steleSideMat]
  );
  steleBody.position.set(L.steleX, L.lowerPlinthTopY + L.upperPlinthH + L.steleH * 0.5, L.steleZ);
  steleBody.castShadow = true;
  steleBody.receiveShadow = true;
  group.add(steleBody);

  // Subtle chamfered marble crown cap on the stele
  const steleCap = new THREE.Mesh(
    new THREE.BoxGeometry(L.steleW + 0.08, 0.14, L.steleD + 0.08),
    whiteMarbleMat
  );
  steleCap.position.set(L.steleX, L.lowerPlinthTopY + L.upperPlinthH + L.steleH + 0.07, L.steleZ);
  steleCap.castShadow = true;
  group.add(steleCap);

  // 5. Right Dark Granite Pillar — viewer's right = local +X
  const pillarBody = new THREE.Mesh(
    new THREE.BoxGeometry(L.pillarW, L.pillarH + L.upperPlinthH, L.pillarD),
    darkGraniteMat
  );
  pillarBody.position.set(L.pillarX, L.lowerPlinthTopY + (L.pillarH + L.upperPlinthH) * 0.5, L.pillarZ);
  pillarBody.castShadow = true;
  pillarBody.receiveShadow = true;
  group.add(pillarBody);

  // Polished bevel crown trim atop the right dark granite pillar
  const pillarCap = new THREE.Mesh(
    new THREE.BoxGeometry(L.pillarW + 0.06, 0.10, L.pillarD + 0.06),
    darkGraniteMat
  );
  pillarCap.position.set(L.pillarX, L.lowerPlinthTopY + L.upperPlinthH + L.pillarH + 0.05, L.pillarZ);
  pillarCap.castShadow = true;
  group.add(pillarCap);

  // Small clipped dome shrubs flanking the circular apron (matching wide Maps photo)
  const bushMat = new THREE.MeshStandardMaterial({ color: 0x355c28, roughness: 0.92 });
  const trunkMat = new THREE.MeshStandardMaterial({ color: 0x4b3828, roughness: 0.94 });
  for (const bx of [-5.8, 5.8]) {
    const stem = new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.14, 0.45, 7), trunkMat);
    stem.position.set(bx, 0.22, 4.4);
    const bush = new THREE.Mesh(new THREE.IcosahedronGeometry(0.82, 1), bushMat);
    bush.position.set(bx, 0.72, 4.4);
    bush.scale.set(1.25, 0.65, 1.15);
    bush.castShadow = true;
    bush.receiveShadow = true;
    group.add(stem, bush);
  }

  // Framing backdrop rain-trees behind the mural (well outside walkable polygon!)
  const canopyMat = new THREE.MeshStandardMaterial({ color: 0x2c5625, roughness: 0.92 });
  addBackdropTree(group, -2.5, -5.8, 17.5, 6.2, 401, trunkMat, canopyMat);
  addBackdropTree(group, 6.8, -6.5, 14.5, 4.8, 402, trunkMat, canopyMat);
  addBackdropTree(group, -10.8, -3.5, 13.0, 4.2, 403, trunkMat, canopyMat);

  // Fixed collider descriptors in monument-local space for RapierPhysicsWorld
  const colliders: MonumentBoxCollider[] = [
    // Stepped circular terrace approximation (wide slabs so rubble lands on each step height)
    {
      name: 'mural-step-1',
      localCenter: [0, singleStepH * 0.5, L.stepCenterZ],
      halfExtents: [L.stepRadii[0] * 0.88, singleStepH * 0.5, L.stepRadii[0] * 0.88],
    },
    {
      name: 'mural-step-2',
      localCenter: [0, singleStepH * 1.5, L.stepCenterZ],
      halfExtents: [L.stepRadii[1] * 0.88, singleStepH * 0.5, L.stepRadii[1] * 0.88],
    },
    {
      name: 'mural-step-3',
      localCenter: [0, singleStepH * 2.5, L.stepCenterZ],
      halfExtents: [L.stepRadii[2] * 0.88, singleStepH * 0.5, L.stepRadii[2] * 0.88],
    },
    // Lower black marble tier + deck slab
    {
      name: 'mural-plinth-lower',
      localCenter: [0, MURAL.stepH + (L.lowerPlinthH + L.deckSlabH) * 0.5, L.lowerPlinthCenterZ],
      halfExtents: [L.lowerPlinthW * 0.5 + 0.08, (L.lowerPlinthH + L.deckSlabH) * 0.5, L.lowerPlinthD * 0.5 + 0.08],
    },
    // Upper black marble pedestal
    {
      name: 'mural-plinth-upper',
      localCenter: [0, L.lowerPlinthTopY + L.upperPlinthH * 0.5, L.upperPlinthCenterZ],
      halfExtents: [L.upperPlinthW * 0.5 + 0.04, L.upperPlinthH * 0.5, L.upperPlinthD * 0.5 + 0.04],
    },
    // Terracotta frame posts
    {
      name: 'mural-frame-left',
      localCenter: [-(pW * 0.5 + b * 0.5), fyBase + pH * 0.5, fz],
      halfExtents: [b * 0.5, pH * 0.5 + b, d * 0.5],
    },
    {
      name: 'mural-frame-right',
      localCenter: [pW * 0.5 + b * 0.5, fyBase + pH * 0.5, fz],
      halfExtents: [b * 0.5, pH * 0.5 + b, d * 0.5],
    },
    // Left inscription stele
    {
      name: 'mural-stele-left',
      localCenter: [L.steleX, L.lowerPlinthTopY + L.upperPlinthH + L.steleH * 0.5, L.steleZ],
      halfExtents: [L.steleW * 0.5, L.steleH * 0.5, L.steleD * 0.5],
    },
    // Right dark granite pillar
    {
      name: 'mural-pillar-right',
      localCenter: [L.pillarX, L.lowerPlinthTopY + (L.pillarH + L.upperPlinthH) * 0.5, L.pillarZ],
      halfExtents: [L.pillarW * 0.5, (L.pillarH + L.upperPlinthH) * 0.5, L.pillarD * 0.5],
    },
  ];

  // World-space simple obstacle circle to keep the player from clipping inside the marble plinth
  const obstacles: MonumentObstacle[] = [
    { id: 'mural-plinth-footprint', x: MURAL.centerX + 0.9, z: MURAL.centerZ - 0.05, radius: 4.1 },
  ];

  return { group, colliders, obstacles };
}
