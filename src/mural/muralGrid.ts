// @ts-nocheck -- ported from iu-mural-demolition starter JS; types TODO
import * as THREE from 'three';
import { MURAL } from '../config';

export class MuralDestructionGrid {
  constructor(scene, physicsWorld) {
    this.scene = scene;
    this.physics = physicsWorld;
    this.cols = MURAL.cols;
    this.rows = MURAL.rows;
    this.total = this.cols * this.rows;
    this.blkW = MURAL.portraitW / this.cols;
    this.blkH = MURAL.portraitH / this.rows;
    this.blkD = MURAL.blockDepth;
    this.intact = new Uint8Array(this.total);
    this.intactCount = this.total;
    this.restTransforms = [];
    this.dummy = new THREE.Object3D();

    // Dynamic 2D spray canvas (paint persists on individual broken chunks!)
    this.sprayCanvas = document.createElement('canvas');
    this.sprayCanvas.width = 512;
    this.sprayCanvas.height = 768;
    this.sprayCtx = this.sprayCanvas.getContext('2d');
    this.sprayTex = new THREE.CanvasTexture(this.sprayCanvas);
    this.sprayTex.colorSpace = THREE.SRGBColorSpace;

    const photoTex = new THREE.TextureLoader().load('assets/mural_cropped.jpg');
    photoTex.colorSpace = THREE.SRGBColorSpace;

    const geo = new THREE.BoxGeometry(this.blkW * 0.985, this.blkH * 0.985, this.blkD);
    const gridAttr = new Float32Array(this.total * 2);
    for (let r = 0; r < this.rows; r++) {
      for (let c = 0; c < this.cols; c++) {
        const idx = r * this.cols + c;
        gridAttr[idx * 2] = c;
        gridAttr[idx * 2 + 1] = r;
      }
    }
    geo.setAttribute('aGrid', new THREE.InstancedBufferAttribute(gridAttr, 2));

    const mat = new THREE.ShaderMaterial({
      uniforms: {
        uPhoto: { value: photoTex },
        uSpray: { value: this.sprayTex },
        uCols: { value: this.cols },
        uRows: { value: this.rows },
        uSunDir: { value: new THREE.Vector3(0.55, 0.72, 0.42).normalize() }
      },
      vertexShader: `
        attribute vec2 aGrid;
        varying vec2 vUv;
        varying vec3 vLocalNorm;
        varying vec3 vWorldNorm;
        varying vec2 vGrid;
        void main() {
          vUv = uv;
          vLocalNorm = normal;
          vGrid = aGrid;
          vec4 worldPos = modelMatrix * instanceMatrix * vec4(position, 1.0);
          vWorldNorm = normalize(mat3(modelMatrix) * mat3(instanceMatrix) * normal);
          gl_Position = projectionMatrix * viewMatrix * worldPos;
        }
      `,
      fragmentShader: `
        uniform sampler2D uPhoto;
        uniform sampler2D uSpray;
        uniform float uCols;
        uniform float uRows;
        uniform vec3 uSunDir;
        varying vec2 vUv;
        varying vec3 vLocalNorm;
        varying vec3 vWorldNorm;
        varying vec2 vGrid;
        float hash21(vec2 p) {
          p = fract(p * vec2(234.34, 435.345));
          p += dot(p, p + 34.23);
          return fract(p.x * p.y);
        }
        void main() {
          vec3 col;
          if (vLocalNorm.z > 0.5) {
            vec2 suv = vec2((vGrid.x + vUv.x) / uCols, (vGrid.y + vUv.y) / uRows);
            vec4 photo = texture2D(uPhoto, suv);
            vec4 spray = texture2D(uSpray, suv);
            col = mix(photo.rgb, spray.rgb, spray.a);
          } else {
            float g = hash21(floor(vUv * 12.0 + vGrid * 3.1));
            col = mix(vec3(0.42, 0.39, 0.36), vec3(0.62, 0.58, 0.54), g);
          }
          float ndl = max(dot(normalize(vWorldNorm), uSunDir), 0.0);
          gl_FragColor = vec4(col * (0.45 + 0.65 * ndl), 1.0);
        }
      `
    });

    this.mesh = new THREE.InstancedMesh(geo, mat, this.total);
    this.mesh.castShadow = true;
    this.mesh.receiveShadow = true;
    this.mesh.frustumCulled = false;
    scene.add(this.mesh);

    // Hit plane for raycasting
    this.hitPlane = new THREE.Mesh(
      new THREE.PlaneGeometry(MURAL.portraitW, MURAL.portraitH),
      new THREE.MeshBasicMaterial({ visible: false })
    );
    this.hitPlane.position.set(MURAL.frontX, MURAL.stepH + MURAL.plinthH + MURAL.portraitH / 2, MURAL.frontZ);
    this.hitPlane.rotation.y = MURAL.yaw;
    scene.add(this.hitPlane);

    this.reset();
  }

  reset() {
    this.physics.clearAllChunks();
    this.sprayCtx.clearRect(0, 0, this.sprayCanvas.width, this.sprayCanvas.height);
    this.sprayTex.needsUpdate = true;
    this.intact.fill(1);
    this.intactCount = this.total;
    this.restTransforms = [];

    const baseQ = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), MURAL.yaw);
    const right = new THREE.Vector3(1, 0, 0).applyQuaternion(baseQ);
    const baseY = MURAL.stepH + MURAL.plinthH;

    for (let r = 0; r < this.rows; r++) {
      for (let c = 0; c < this.cols; c++) {
        const idx = r * this.cols + c;
        const localX = -MURAL.portraitW / 2 + (c + 0.5) * this.blkW;
        const pos = new THREE.Vector3(MURAL.frontX, baseY + (r + 0.5) * this.blkH, MURAL.frontZ)
          .addScaledVector(right, localX);
        this.restTransforms.push({ pos, quat: baseQ.clone() });
        this.dummy.position.copy(pos);
        this.dummy.quaternion.copy(baseQ);
        this.dummy.updateMatrix();
        this.mesh.setMatrixAt(idx, this.dummy.matrix);
      }
    }
    this.mesh.instanceMatrix.needsUpdate = true;
  }

  shatterAt(worldPoint, radiusM = 0.55) {
    let broken = 0;
    const outNormal = new THREE.Vector3(0, 0, 1).applyAxisAngle(new THREE.Vector3(0, 1, 0), MURAL.yaw);
    for (let i = 0; i < this.total; i++) {
      if (!this.intact[i]) continue;
      const t = this.restTransforms[i];
      if (t.pos.distanceTo(worldPoint) <= radiusM) {
        this.detachBlock(i, outNormal, 2.2);
        broken++;
      }
    }
    if (broken > 0) this.runStructuralCollapse(outNormal);
    return broken;
  }

  detachBlock(idx, outNormal, forceScale = 1.0) {
    if (!this.intact[idx]) return;
    this.intact[idx] = 0;
    this.intactCount--;
    const t = this.restTransforms[idx];
    const imp = {
      x: outNormal.x * (1.8 + Math.random() * 2.2) * forceScale + (Math.random() - 0.5) * 1.4,
      y: (0.4 + Math.random() * 1.4) * forceScale,
      z: outNormal.z * (1.8 + Math.random() * 2.2) * forceScale + (Math.random() - 0.5) * 1.4
    };
    const ang = { x: (Math.random() - 0.5) * 8, y: (Math.random() - 0.5) * 8, z: (Math.random() - 0.5) * 8 };
    this.physics.spawnDynamicChunk(
      idx, t.pos, t.quat,
      { x: this.blkW * 0.49, y: this.blkH * 0.49, z: this.blkD * 0.49 },
      imp, ang
    );
  }

  runStructuralCollapse(outNormal) {
    const visited = new Uint8Array(this.total);
    const q = new Int32Array(this.total);
    let head = 0, tail = 0;
    for (let c = 0; c < this.cols; c++) {
      if (this.intact[c]) { visited[c] = 1; q[tail++] = c; }
    }
    while (head < tail) {
      const cur = q[head++];
      const r = Math.floor(cur / this.cols);
      const c = cur % this.cols;
      if (r + 1 < this.rows) { const n = (r + 1) * this.cols + c; if (this.intact[n] && !visited[n]) { visited[n] = 1; q[tail++] = n; } }
      if (r - 1 >= 0) { const n = (r - 1) * this.cols + c; if (this.intact[n] && !visited[n]) { visited[n] = 1; q[tail++] = n; } }
      if (c + 1 < this.cols) { const n = r * this.cols + (c + 1); if (this.intact[n] && !visited[n]) { visited[n] = 1; q[tail++] = n; } }
      if (c - 1 >= 0) { const n = r * this.cols + (c - 1); if (this.intact[n] && !visited[n]) { visited[n] = 1; q[tail++] = n; } }
    }
    for (let i = 0; i < this.total; i++) {
      if (this.intact[i] && !visited[i]) this.detachBlock(i, outNormal, 0.55);
    }
  }

  sprayUV(uv, color) {
    const px = uv.x * this.sprayCanvas.width;
    const py = (1 - uv.y) * this.sprayCanvas.height;
    const g = this.sprayCtx.createRadialGradient(px, py, 2, px, py, 16);
    g.addColorStop(0, color);
    g.addColorStop(1, color + '00');
    this.sprayCtx.fillStyle = g;
    this.sprayCtx.beginPath();
    this.sprayCtx.arc(px, py, 16, 0, Math.PI * 2);
    this.sprayCtx.fill();
    this.sprayTex.needsUpdate = true;
  }

  syncFromPhysics() {
    let dirty = false;
    for (const [idx, { body }] of this.physics.dynamicChunks.entries()) {
      if (body.isSleeping()) continue;
      const t = body.translation();
      const r = body.rotation();
      this.dummy.position.set(t.x, t.y, t.z);
      this.dummy.quaternion.set(r.x, r.y, r.z, r.w);
      this.dummy.updateMatrix();
      this.mesh.setMatrixAt(idx, this.dummy.matrix);
      dirty = true;
    }
    if (dirty) this.mesh.instanceMatrix.needsUpdate = true;
  }
}
