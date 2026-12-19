# IU Mural — map data + Rage Room (Twitter/X) transfer data
Compiled 2026-12-19. Game build itself excluded per Boss instruction.

## Map / placement data
- Mural (Mrittunjoyee Mujib mural, Islamic University, Kushtia): 23.72275, 89.153417
- Main Gate to mural: ~42.6 m, mural west of gate, front faces east toward gate / N704 highway
- GTA-IU game coordinates (origin 23.72220495 N, 89.15084115 E, 1 unit = 1 m):
  mural x=262.5, z=-60.7; Main Gate x=304.91, z=-64.49
- Portrait 26 ft high x 17 ft wide, plinth 5 ft, whole structure ~50 x 38 ft
- Inaugurated 7 Jan 2018; demolished 5-6 Aug 2024 (hammering 5 Aug, bulldozer 6 Aug)
- No verified ground photo/video showing gate + mural together or the gate-to-mural path.
  Closest: drone aerial mural/04_wikimedia_drone_main_gate_and_all_2021.jpg;
  video frame screenshots_MBzz_0025_mural_best.jpg (partial gate arch at left edge).
- Street View at mural pin: Mar 2023 intact / Mar 2026 empty.
- extra_maps/: Google Maps/Street View mural-site photos (facing east/west,
  mural portrait, mural + Shaheed Minar wide).

## Current game state (data only, build excluded)
- Third-person, visible character + sledgehammer, over-shoulder camera
- Real mural photo texture-mapped across 1,536 breakable blocks (32x48 grid,
  cropped to mosaic frame), chunks carry their photo piece
- Chunk collapse / rubble / dust / debris / camera shake / hit sounds, Watch demo
- 7 hits -> 53% integrity in screenshot check; Boss verdict on readability/feel pending

## Rage Room — from Twitter/X link (Boss, 2026-12-19)
- X post: https://x.com/Linus_K_AI/status/2134047048433365369 (@Linus_K_AI)
- Playable: https://linuskon.github.io/rage-room/?v=0.5.1
- What it is: Blender+Unreal rage-room demo rebuilt as a Three.js browser game.
  First-person smash furniture + spray paint.
- Stack (per credits): Three.js + Rapier 3D physics + GLSL Studies
  https://github.com/gokayfem/glsl-studies
- No source repo linked in the post — only playable build + credits.
- Controls: WASD/mouse, click swing/throw, F pick up, 1/2/3 bat/spray/hands,
  R reset, M mute

## Transfer plan to IU Mural breaking game (Boss approved data transfer 2026-12-19)
- Rapier 3D physics: mural chunks/debris fall, bounce, stack for real
  (replaces current fake collapse physics)
- Hammer swing, F pick up / throw rubble, spray paint on mural, R reset
- Keep third-person + real photo blocks (Boss direction, not FPS)
- Build timing: Boss to decide now or later
