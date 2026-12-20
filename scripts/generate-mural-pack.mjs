#!/usr/bin/env node
/**
 * Deterministic generator for v2 Voronoi mural metadata & seam-crack map:
 *  - public/assets/models/mural-shards.json (936 shards: geometry stats, anchors, bonds, maxHp 59..143)
 *  - public/assets/models/mural-seam-cracks.png (1024x1536 RGBA transparent PNG from Mural_Front edges)
 *
 * Uses only Node built-ins (fs, path, zlib) — zero extra dependencies.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const GLB_PATH = 'public/assets/models/mural-fractured.glb';
const OUT_JSON = 'public/assets/models/mural-shards.json';
const OUT_PNG = 'public/assets/models/mural-seam-cracks.png';

const PORTRAIT_W = 5.18;
const PORTRAIT_H = 7.92;
const PORTRAIT_HALF_W = PORTRAIT_W * 0.5;
const CONCRETE_DENSITY_KG_M3 = 2400;

function readGlb(filePath) {
  const buf = fs.readFileSync(filePath);
  const magic = buf.readUInt32LE(0);
  if (magic !== 0x46546c67) throw new Error(`Invalid GLB magic in ${filePath}`);
  const jsonLen = buf.readUInt32LE(12);
  const json = JSON.parse(buf.subarray(20, 20 + jsonLen).toString('utf8'));
  const binLen = buf.readUInt32LE(20 + jsonLen);
  const bin = buf.subarray(20 + jsonLen + 8, 20 + jsonLen + 8 + binLen);
  return { json, bin };
}

function readAccessor(json, bin, idx) {
  const acc = json.accessors[idx];
  const bv = json.bufferViews[acc.bufferView];
  const off = (bv.byteOffset || 0) + (acc.byteOffset || 0);
  const nc = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 }[acc.type];
  const stride = bv.byteStride || 0;
  const out = new Float32Array(acc.count * nc);
  for (let i = 0; i < acc.count; i++) {
    const base = off + (stride ? i * stride : i * nc * 4);
    for (let k = 0; k < nc; k++) {
      if (acc.componentType === 5126) out[i * nc + k] = bin.readFloatLE(base + k * 4);
      else if (acc.componentType === 5123) out[i * nc + k] = bin.readUInt16LE(base + k * 2);
      else if (acc.componentType === 5125) out[i * nc + k] = bin.readUInt32LE(base + k * 4);
      else if (acc.componentType === 5121) out[i * nc + k] = bin.readUInt8(base + k);
      else throw new Error(`Unsupported componentType: ${acc.componentType}`);
    }
  }
  return out;
}

function readIndices(json, bin, idx, vertexCount) {
  if (idx === undefined) {
    const seq = new Uint32Array(vertexCount);
    for (let i = 0; i < vertexCount; i++) seq[i] = i;
    return seq;
  }
  const acc = json.accessors[idx];
  const bv = json.bufferViews[acc.bufferView];
  const off = (bv.byteOffset || 0) + (acc.byteOffset || 0);
  const out = new Uint32Array(acc.count);
  for (let i = 0; i < acc.count; i++) {
    if (acc.componentType === 5123) out[i] = bin.readUInt16LE(off + i * 2);
    else if (acc.componentType === 5125) out[i] = bin.readUInt32LE(off + i * 4);
    else if (acc.componentType === 5121) out[i] = bin.readUInt8(off + i);
    else throw new Error(`Unsupported index type: ${acc.componentType}`);
  }
  return out;
}

function isExteriorFace(mx, my, mz) {
  return (
    Math.abs(mz - 0.13) < 0.004 ||
    Math.abs(mz + 0.13) < 0.004 ||
    mx < -PORTRAIT_HALF_W + 0.004 ||
    mx > PORTRAIT_HALF_W - 0.004 ||
    my < 0.004 ||
    my > PORTRAIT_H - 0.004
  );
}

// Compute 2D overlap area proxy via point-in-triangle / coplanar triangle matching
function pointInTri3D(px, py, pz, t) {
  const v0x = t.cx - t.ax, v0y = t.cy - t.ay, v0z = t.cz - t.az;
  const v1x = t.bx - t.ax, v1y = t.by - t.ay, v1z = t.bz - t.az;
  const v2x = px - t.ax, v2y = py - t.ay, v2z = pz - t.az;
  const d00 = v0x * v0x + v0y * v0y + v0z * v0z;
  const d01 = v0x * v1x + v0y * v1y + v0z * v1z;
  const d02 = v0x * v2x + v0y * v2y + v0z * v2z;
  const d11 = v1x * v1x + v1y * v1y + v1z * v1z;
  const d12 = v1x * v2x + v1y * v2y + v1z * v2z;
  const denom = d00 * d11 - d01 * d01;
  if (Math.abs(denom) < 1e-12) return false;
  const inv = 1 / denom;
  const u = (d11 * d02 - d01 * d12) * inv;
  const v = (d00 * d12 - d01 * d02) * inv;
  return u >= -0.04 && v >= -0.04 && u + v <= 1.04;
}

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------- PNG writer (pure Node zlib) ----------
const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  crcTable[n] = c >>> 0;
}
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}
function writeRgbaPng(filePath, width, height, rgba) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0; // filter: None
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const idat = zlib.deflateSync(raw, { level: 9 });
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  fs.writeFileSync(
    filePath,
    Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))])
  );
}

function blendPixel(rgba, w, h, px, py, r, g, b, a) {
  const x = px | 0;
  const y = py | 0;
  if (x < 0 || x >= w || y < 0 || y >= h || a <= 0) return;
  const i = (y * w + x) * 4;
  const srcA = Math.min(1, a);
  const dstA = rgba[i + 3] / 255;
  const outA = srcA + dstA * (1 - srcA);
  if (outA < 1e-6) return;
  rgba[i] = Math.round((r * srcA + rgba[i] * dstA * (1 - srcA)) / outA);
  rgba[i + 1] = Math.round((g * srcA + rgba[i + 1] * dstA * (1 - srcA)) / outA);
  rgba[i + 2] = Math.round((b * srcA + rgba[i + 2] * dstA * (1 - srcA)) / outA);
  rgba[i + 3] = Math.round(Math.min(1, outA) * 255);
}

function drawThickLine(rgba, w, h, x0, y0, x1, y1, radius, r, g, b, alpha) {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const steps = Math.max(1, Math.ceil(Math.hypot(dx, dy) * 1.5));
  const radCeil = Math.ceil(radius + 0.5);
  for (let s = 0; s <= steps; s++) {
    const t = s / steps;
    const cx = x0 + dx * t;
    const cy = y0 + dy * t;
    const ix0 = Math.floor(cx - radCeil);
    const ix1 = Math.ceil(cx + radCeil);
    const iy0 = Math.floor(cy - radCeil);
    const iy1 = Math.ceil(cy + radCeil);
    for (let y = iy0; y <= iy1; y++) {
      for (let x = ix0; x <= ix1; x++) {
        const d = Math.hypot(x - cx, y - cy);
        if (d <= radius + 0.65) {
          const aa = Math.max(0, Math.min(1, (radius + 0.65 - d) / 1.1));
          blendPixel(rgba, w, h, x, y, r, g, b, alpha * aa);
        }
      }
    }
  }
}

// ---------- Main extraction ----------
const { json, bin } = readGlb(GLB_PATH);
const shardCount = json.nodes.length;
const shards = [];
const interiorTris = []; // per-shard array of interior triangle structs
const frontBoundaryEdges = new Map(); // canonical edge key -> { u0, v0, u1, v1 }

for (let i = 0; i < shardCount; i++) {
  const node = json.nodes[i];
  const t = node.translation || [0, 0, 0];
  const mesh = json.meshes[node.mesh];

  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  let signedVolSum = 0;
  let uvSumX = 0, uvSumY = 0, uvCount = 0;
  let hasFront = false;
  let hasRebar = false;
  const tris = [];
  const edgeCounts = new Map();
  const edgeUVs = new Map();

  for (const prim of mesh.primitives) {
    const matName = json.materials[prim.material]?.name || '';
    if (matName === 'Rebar_Steel') {
      hasRebar = true;
      continue;
    }
    const pos = readAccessor(json, bin, prim.attributes.POSITION);
    const idx = readIndices(json, bin, prim.indices, pos.length / 3);
    const uv = prim.attributes.TEXCOORD_0 !== undefined ? readAccessor(json, bin, prim.attributes.TEXCOORD_0) : null;

    for (let v = 0; v < pos.length; v += 3) {
      const wx = pos[v] + t[0];
      const wy = pos[v + 1] + t[1];
      const wz = pos[v + 2] + t[2];
      if (wx < minX) minX = wx; if (wx > maxX) maxX = wx;
      if (wy < minY) minY = wy; if (wy > maxY) maxY = wy;
      if (wz < minZ) minZ = wz; if (wz > maxZ) maxZ = wz;
    }

    if (matName === 'Mural_Front') {
      hasFront = true;
      if (uv) {
        for (let v = 0; v < uv.length; v += 2) {
          uvSumX += uv[v];
          uvSumY += uv[v + 1];
          uvCount++;
        }
      }
    }

    for (let k = 0; k < idx.length; k += 3) {
      const i0 = idx[k], i1 = idx[k + 1], i2 = idx[k + 2];
      const ax = pos[i0 * 3] + t[0], ay = pos[i0 * 3 + 1] + t[1], az = pos[i0 * 3 + 2] + t[2];
      const bx = pos[i1 * 3] + t[0], by = pos[i1 * 3 + 1] + t[1], bz = pos[i1 * 3 + 2] + t[2];
      const cx = pos[i2 * 3] + t[0], cy = pos[i2 * 3 + 1] + t[1], cz = pos[i2 * 3 + 2] + t[2];

      // Signed volume relative to shard origin t
      const lax = ax - t[0], lay = ay - t[1], laz = az - t[2];
      const lbx = bx - t[0], lby = by - t[1], lbz = bz - t[2];
      const lcx = cx - t[0], lcy = cy - t[1], lcz = cz - t[2];
      const crx = lby * lcz - lbz * lcy;
      const cry = lbz * lcx - lbx * lcz;
      const crz = lbx * lcy - lby * lcx;
      signedVolSum += (lax * crx + lay * cry + laz * crz) / 6;

      // Track Mural_Front boundary edges for crisp Voronoi seam-crack texture
      if (matName === 'Mural_Front' && uv) {
        const verts = [i0, i1, i2];
        for (let e = 0; e < 3; e++) {
          const a = verts[e], b = verts[(e + 1) % 3];
          const ka = `${Math.round(pos[a * 3] * 1000)},${Math.round(pos[a * 3 + 1] * 1000)}`;
          const kb = `${Math.round(pos[b * 3] * 1000)},${Math.round(pos[b * 3 + 1] * 1000)}`;
          const key = ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
          edgeCounts.set(key, (edgeCounts.get(key) || 0) + 1);
          if (!edgeUVs.has(key)) {
            edgeUVs.set(key, [uv[a * 2], uv[a * 2 + 1], uv[b * 2], uv[b * 2 + 1]]);
          }
        }
      }

      // Interior concrete triangles for bond contact-area estimation
      if (matName === 'Concrete_Interior') {
        const mx = (ax + bx + cx) / 3;
        const my = (ay + by + cy) / 3;
        const mz = (az + bz + cz) / 3;
        if (!isExteriorFace(mx, my, mz)) {
          const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
          const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
          const nx = e1y * e2z - e1z * e2y;
          const ny = e1z * e2x - e1x * e2z;
          const nz = e1x * e2y - e1y * e2x;
          const len = Math.hypot(nx, ny, nz);
          if (len > 1e-6) {
            tris.push({
              ax, ay, az, bx, by, bz, cx, cy, cz,
              mx, my, mz,
              nx: nx / len, ny: ny / len, nz: nz / len,
              area: len * 0.5,
            });
          }
        }
      }
    }
  }

  for (const [key, count] of edgeCounts.entries()) {
    if (count === 1) {
      const [u0, v0, u1, v1] = edgeUVs.get(key);
      // Canonical world-UV edge dedup so shared interior cracks aren't painted twice
      const p0 = `${Math.round(u0 * 2048)},${Math.round(v0 * 2048)}`;
      const p1 = `${Math.round(u1 * 2048)},${Math.round(v1 * 2048)}`;
      const gKey = p0 < p1 ? `${p0}|${p1}` : `${p1}|${p0}`;
      if (!frontBoundaryEdges.has(gKey)) {
        frontBoundaryEdges.set(gKey, { u0, v0, u1, v1 });
      }
    }
  }

  const center = [(minX + maxX) * 0.5, (minY + maxY) * 0.5, (minZ + maxZ) * 0.5];
  const halfExtents = [(maxX - minX) * 0.5, (maxY - minY) * 0.5, (maxZ - minZ) * 0.5];
  const bboxVol = Math.max(1e-5, (maxX - minX) * (maxY - minY) * (maxZ - minZ));
  const rawVol = Math.abs(signedVolSum);
  const volume = rawVol > bboxVol * 0.08 && rawVol <= bboxVol * 1.15 ? rawVol : bboxVol * 0.55;
  const massKg = Math.max(0.8, volume * CONCRETE_DENSITY_KG_M3);

  const anchors = [];
  if (minY <= 0.03) anchors.push('bottom');
  if (maxY >= PORTRAIT_H - 0.03) anchors.push('top');
  if (minX <= -PORTRAIT_HALF_W + 0.03) anchors.push('left');
  if (maxX >= PORTRAIT_HALF_W - 0.03) anchors.push('right');

  const uvCenter = uvCount > 0
    ? [uvSumX / uvCount, uvSumY / uvCount]
    : [Math.max(0, Math.min(1, (center[0] + PORTRAIT_HALF_W) / PORTRAIT_W)), Math.max(0, Math.min(1, 1 - center[1] / PORTRAIT_H))];

  interiorTris.push(tris);
  shards.push({
    id: i,
    name: node.name || `Shard_${String(i).padStart(3, '0')}`,
    nodeTranslation: t.map((v) => +v.toFixed(5)),
    center: center.map((v) => +v.toFixed(5)),
    halfExtents: halfExtents.map((v) => +v.toFixed(5)),
    bboxMin: [minX, minY, minZ],
    bboxMax: [maxX, maxY, maxZ],
    uvCenter: uvCenter.map((v) => +v.toFixed(5)),
    volume: +volume.toFixed(6),
    massKg: +massKg.toFixed(2),
    hasFront,
    hasRebar,
    anchors,
    bonds: [],
    maxHp: 100,
  });
}

// Compute symmetric inter-shard bonds from coplanar opposing interior concrete faces
const PAD = 0.018;
const PLANE_EPS = 0.014;
const bondTotals = new Float64Array(shardCount);
let totalEdges = 0;

for (let i = 0; i < shardCount; i++) {
  const si = shards[i];
  const trisI = interiorTris[i];
  if (trisI.length === 0) continue;

  for (let j = i + 1; j < shardCount; j++) {
    const sj = shards[j];
    if (
      si.bboxMax[0] + PAD < sj.bboxMin[0] || sj.bboxMax[0] + PAD < si.bboxMin[0] ||
      si.bboxMax[1] + PAD < sj.bboxMin[1] || sj.bboxMax[1] + PAD < si.bboxMin[1] ||
      si.bboxMax[2] + PAD < sj.bboxMin[2] || sj.bboxMax[2] + PAD < si.bboxMin[2]
    ) continue;

    const trisJ = interiorTris[j];
    if (trisJ.length === 0) continue;

    let areaI = 0;
    let areaJ = 0;
    const matchedJ = new Uint8Array(trisJ.length);

    for (let a = 0; a < trisI.length; a++) {
      const ti = trisI[a];
      let matchedThisI = false;
      for (let b = 0; b < trisJ.length; b++) {
        const tj = trisJ[b];
        const dotN = ti.nx * tj.nx + ti.ny * tj.ny + ti.nz * tj.nz;
        if (dotN > -0.88) continue;
        const dx = tj.mx - ti.mx;
        const dy = tj.my - ti.my;
        const dz = tj.mz - ti.mz;
        if (Math.abs(dx * ti.nx + dy * ti.ny + dz * ti.nz) > PLANE_EPS) continue;
        // Check overlap: either centroid lies inside the opposing triangle OR centroids are very close
        const dist = Math.hypot(dx, dy, dz);
        const inside =
          dist < 0.045 ||
          pointInTri3D(ti.mx, ti.my, ti.mz, tj) ||
          pointInTri3D(tj.mx, tj.my, tj.mz, ti);
        if (!inside) continue;

        if (!matchedThisI) {
          areaI += ti.area;
          matchedThisI = true;
        }
        if (!matchedJ[b]) {
          areaJ += tj.area;
          matchedJ[b] = 1;
        }
      }
    }

    const contactArea = Math.min(areaI, areaJ);
    if (contactArea >= 0.0015) {
      const rounded = +contactArea.toFixed(5);
      si.bonds.push([j, rounded]);
      sj.bonds.push([i, rounded]);
      bondTotals[i] += contactArea;
      bondTotals[j] += contactArea;
      totalEdges++;
    }
  }
}

// Compute maxHp scaled cleanly to [59, 143] from volume + bond area + frame anchors
let maxVol = 0, minVol = Infinity, maxBond = 0, minBond = Infinity;
for (let i = 0; i < shardCount; i++) {
  maxVol = Math.max(maxVol, shards[i].volume);
  minVol = Math.min(minVol, shards[i].volume);
  maxBond = Math.max(maxBond, bondTotals[i]);
  minBond = Math.min(minBond, bondTotals[i]);
}
const rawScores = shards.map((s, i) => {
  const nv = (s.volume - minVol) / Math.max(1e-6, maxVol - minVol);
  const nb = (bondTotals[i] - minBond) / Math.max(1e-6, maxBond - minBond);
  const na = s.anchors.length > 0 ? Math.min(1, 0.65 + 0.35 * s.anchors.length) : 0;
  return 0.45 * nv + 0.35 * nb + 0.20 * na;
});
const minScore = Math.min(...rawScores);
const maxScore = Math.max(...rawScores);

const outputShards = shards.map((s, i) => {
  const t = (rawScores[i] - minScore) / Math.max(1e-6, maxScore - minScore);
  const maxHp = Math.round(59 + t * (143 - 59));
  return {
    id: s.id,
    name: s.name,
    nodeTranslation: s.nodeTranslation,
    center: s.center,
    halfExtents: s.halfExtents,
    uvCenter: s.uvCenter,
    volume: s.volume,
    massKg: s.massKg,
    hasFront: s.hasFront,
    hasRebar: s.hasRebar,
    anchors: s.anchors,
    bonds: s.bonds,
    maxHp,
  };
});

fs.mkdirSync(path.dirname(OUT_JSON), { recursive: true });
fs.writeFileSync(
  OUT_JSON,
  JSON.stringify({
    version: 2,
    source: 'mural-fractured.glb',
    shardCount,
    portraitSize: [PORTRAIT_W, PORTRAIT_H, 0.26],
    densityKgM3: CONCRETE_DENSITY_KG_M3,
    shards: outputShards,
  })
);

// Generate 1024x1536 transparent RGBA mural-seam-cracks.png (top-down matching glTF v=0 top)
const W = 1024;
const H = 1536;
const rgba = Buffer.alloc(W * H * 4);
const rng = makeRng(19710326);

// First pass: soft dark concrete spall shadow halo along seams
for (const e of frontBoundaryEdges.values()) {
  const x0 = e.u0 * (W - 1), y0 = e.v0 * (H - 1);
  const x1 = e.u1 * (W - 1), y1 = e.v1 * (H - 1);
  const dx = x1 - x0, dy = y1 - y0;
  const len = Math.hypot(dx, dy);
  if (len < 0.5) continue;
  const nx = -dy / len, ny = dx / len;
  const segs = Math.max(2, Math.min(8, Math.round(len / 14)));
  let px = x0, py = y0;
  const pts = [[px, py]];
  for (let s = 1; s < segs; s++) {
    const f = s / segs;
    const jit = (rng() - 0.5) * 4.2;
    px = x0 + dx * f + nx * jit;
    py = y0 + dy * f + ny * jit;
    pts.push([px, py]);
  }
  pts.push([x1, y1]);
  for (let s = 0; s < pts.length - 1; s++) {
    drawThickLine(rgba, W, H, pts[s][0], pts[s][1], pts[s + 1][0], pts[s + 1][1], 2.2, 30, 24, 20, 0.42);
  }
}

// Second pass: crisp jagged dark fissure cores along every Voronoi front-face edge
const rng2 = makeRng(19710326);
for (const e of frontBoundaryEdges.values()) {
  const x0 = e.u0 * (W - 1), y0 = e.v0 * (H - 1);
  const x1 = e.u1 * (W - 1), y1 = e.v1 * (H - 1);
  const dx = x1 - x0, dy = y1 - y0;
  const len = Math.hypot(dx, dy);
  if (len < 0.5) continue;
  const nx = -dy / len, ny = dx / len;
  const segs = Math.max(2, Math.min(8, Math.round(len / 14)));
  let px = x0, py = y0;
  const pts = [[px, py]];
  for (let s = 1; s < segs; s++) {
    const f = s / segs;
    const jit = (rng2() - 0.5) * 4.2;
    px = x0 + dx * f + nx * jit;
    py = y0 + dy * f + ny * jit;
    pts.push([px, py]);
  }
  pts.push([x1, y1]);
  for (let s = 0; s < pts.length - 1; s++) {
    drawThickLine(rgba, W, H, pts[s][0], pts[s][1], pts[s + 1][0], pts[s + 1][1], 0.95, 14, 11, 9, 0.96);
  }
}

writeRgbaPng(OUT_PNG, W, H, rgba);

const masses = outputShards.map((s) => s.massKg);
const hps = outputShards.map((s) => s.maxHp);
const degs = outputShards.map((s) => s.bonds.length);
const isolated = outputShards.filter((s) => s.bonds.length === 0).length;
const anchorCounts = {
  bottom: outputShards.filter((s) => s.anchors.includes('bottom')).length,
  top: outputShards.filter((s) => s.anchors.includes('top')).length,
  left: outputShards.filter((s) => s.anchors.includes('left')).length,
  right: outputShards.filter((s) => s.anchors.includes('right')).length,
};
console.log('Generated v2 Voronoi mural pack:');
console.log(' ', OUT_JSON, `${(fs.statSync(OUT_JSON).size / 1024).toFixed(1)} KB`);
console.log(' ', OUT_PNG, `${(fs.statSync(OUT_PNG).size / 1024).toFixed(1)} KB`, `(${frontBoundaryEdges.size} unique front seam edges)`);
console.log('  massKg min/med/max:', Math.min(...masses), [...masses].sort((a,b)=>a-b)[468], Math.max(...masses), 'heavy>=28:', masses.filter(m=>m>=28).length);
console.log('  maxHp min/max:', Math.min(...hps), Math.max(...hps));
console.log('  bonds totalEdges:', totalEdges, 'avgDeg:', (degs.reduce((a,b)=>a+b,0)/shardCount).toFixed(2), 'isolated:', isolated);
console.log('  anchors:', anchorCounts);
