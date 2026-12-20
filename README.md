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

## Controls & Spawn Flow
- Player spawns **empty-handed (`Hands`)** at IU Main Gate with keys `1/2/4` locked until collected from the **tool table** near the mural (marked by a pulsing vertical beacon until first pickup).
- `WASD` Move · `Shift` Sprint · `Space` Jump · Mouse Look (or touch drag)
- `E` Take focused tool at table / Enter or exit excavator / Cycle spray color
- `1` Sledgehammer (two-handed `HammerIdle`/`HammerWalk`/`HammerRun` on `Weapon_Socket`) · `2` Spray Can · `3` Hands · `4` Concrete Breaker
- `Click` Action (hold for spray/drill) · `F` Grab/drop rubble · `C` Spray color · `Q` Spray cap · `R` Reset mural · `M` Mute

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

## Merged starter (2026-12-20)
`iu-mural-demolition-starter.zip` merged in: OSM corridor map
(`public/data/corridor-map.json`, walkable polygon, 40 buildings/19 roads),
exact config (`src/config.ts`), mural grid + structural collapse + spray
canvas (`src/mural/`), Rapier world with corridor walls (`src/physics/`),
campus backdrop (`src/world/`), `mural_cropped.jpg` 512x768,
`docs/ANTIGRAVITY_PROMPT.md` phased plan, gate reference code in
`docs/refs/mainGate.reference.js`. Controls: WASD, Shift sprint, mouse look,
click hammer/spray, 1/2/3 tools, E color, R reset, M mute.
