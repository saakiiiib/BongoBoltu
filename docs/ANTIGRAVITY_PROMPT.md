# Antigravity Build Guide — IU Main Gate → Mrittunjoyee Mujib Mural

## Core Design Contract
- **Viewable World:** Entire surrounding IU Kushtia campus (40 OSM buildings, 19 roads, Diana Chattar, distant Shaheed Minar, Martyrs' Memorial, Sotota Fountain, Mukta Bangla) from `public/data/corridor-map.json`.
- **Walkable Corridor:** Strictly bounded by `walkableBounds.polygonXZ` (Main Gate exterior spawn `(317.75, -68.66)` → Main Gate `(304.91, -64.49)` → Y-fork `(283.64, -61.44)` → Diana Chattar nose → Mural plinth `(259.70, -59.81)`).
- **Camera & Feel:** Third-person over-shoulder student + sledgehammer (NOT FPS), with **Rage Room** (`Three.js` + `@dimforge/rapier3d-compat` + `gokayfem/glsl-studies`) quality physics, materials, and tactile feedback.

## Phased Upgrades for Antigravity
1. **Wire the Museum-Grade IU Main Gate:** Replace the placeholder gate in `src/world/campusBackdrop.js` by adapting `src/world/mainGate.reference.js` (ported verbatim from `saakiiiib/Days-in-Islamic-Uni`), removing its external map helpers and anchoring directly to `MAIN_GATE` (`304.91, -64.49`, `yaw = 1.8850`).
2. **Real Rigged Student & Sledgehammer:** Load a Mixamo rigged `.glb` student (`idle`, `walk`, `run`, `two-handed hammer swing`, `throw`) and attach a PBR sledgehammer / spray can to the right-hand bone.
3. **Rage Room Visual & Shader Upgrade:**
   - Add `PMREMGenerator` sky HDRI + `EffectComposer` (SSAO + subtle Bloom).
   - Port fractured concrete/plaster/granite GLSL studies from `https://github.com/gokayfem/glsl-studies` into `src/mural/muralGrid.js` for broken block sides and the 2-tier black marble plinth.
   - Add left inscription stele (`মৃত্যুঞ্জয়ী মুজিব`) and right dark granite pillar flanking the 32×48 portrait frame, plus 3 circular red-and-white steps.
4. **Full Rage Room Mechanics:**
   - Complete `F` pick up / throw Rapier rigid-body rubble chunks to knock down high portrait overhangs.
   - Add continuous hold-to-spray paint with gravity drips + radial color/cap selector.
   - Add dust billboard particle pool + micro-debris chips + CC0 Freesound concrete/sledgehammer `.ogg` audio scaled by Rapier collision impulse.
