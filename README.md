# IU Mural Breaking

Student enters IU Main Gate, walks ~43 m west to the Mrittunjoyee Mujib mural
(demolished 5–6 Aug 2024, recreated from its real photo across 1,536 breakable
blocks), hammers it chunk by chunk until full collapse. Nothing beyond the mural.

## Stack
Vite + TypeScript + Three.js (`three`, `three/examples/jsm/postprocessing`)
+ Rapier 3D physics (`@dimforge/rapier3d-compat`), following the Rage Room
reference (see `docs/MAP_AND_RAGE_ROOM_DATA.md`).

## Run
```sh
npm install
npm run dev     # local dev
npm run build   # typecheck + production build to dist/
```
Click = hammer swing, R = reset.

## Assets
- `docs/refs/` — Drive reference photos (11 mural, 21 gate, Maps/Street View
  extras), resized to max 1600 px for git. Full-resolution pack (159 MB zip,
  anyone with link):
  https://drive.google.com/file/d/12qXkrpolzHoKElPgB6hE2eeYlKHo-QFc/view?usp=drivesdk
- `public/assets/textures/mural-mosaic.jpg` — cropped mural mosaic texture
  sliced across the 32×48 blocks; `mural-full.jpg`, `gate-full.jpg` alongside.
- `public/assets/audio/*.ogg` — CC0 Freesound clips, converted to Ogg Vorbis:
  - `concrete-breaking.ogg`, `sledgehammer-hit.ogg` (trim) — "breaking_concrete"
    by zatar, CC0 — https://freesound.org/people/zatar/sounds/755522/
  - `stone-rubble.ogg` — "Stone Impact Rubble Debris 5" by Sheyvan, CC0 —
    https://freesound.org/people/Sheyvan/sounds/569501/

## Map data
Mural 23.72275, 89.153417; gate 42.6 m east; portrait 26×17 ft, plinth 5 ft.
Full data in `docs/MAP_AND_RAGE_ROOM_DATA.md`.
