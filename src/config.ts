// Grounded IU Kushtia coordinates from saakiiiib/Days-in-Islamic-Uni (public/data/map.osm)
// Origin: 23.72220495 N, 89.15084115 E | 1 unit = 1 meter | +X = East, -Z = North
export const WORLD_ORIGIN = { lat: 23.72220495, lon: 89.15084115 };

export const MAIN_GATE = {
  x: 304.91,
  z: -64.49,
  yaw: 1.8850,
  spawnX: 317.75,
  spawnZ: -68.66
};

export const MURAL = {
  centerX: 259.70,
  centerZ: -59.81,
  frontX: 262.06,
  frontZ: -59.94,
  // Front faces east (-3.27 deg from +X). Local +Z rotated by +PI/2 + 0.057 rad points east-southeast.
  yaw: Math.PI / 2 + 0.057,
  portraitW: 5.18,   // 17 ft
  portraitH: 7.92,   // 26 ft
  plinthH: 1.52,     // 5 ft
  stepH: 0.60,       // 3 circular red-and-white steps
  cols: 32,
  rows: 48,          // 32 x 48 = 1,536 breakable blocks
  blockDepth: 0.26
};

export const PHYSICS = {
  gravity: -16.0,
  maxActiveDynamicChunks: 180,
  chunkMass: 18.0,
  chunkRestitution: 0.14,
  chunkFriction: 0.88
};

// Excavator aim pitch limits shared by camera, input clamps, and BecoPhysicsController.
// Upper limit 1.0 rad keeps forward reach >= 5.53 m (past the measured 5.505 m plinth stand-off)
// while raising Bucket_Tip_Socket to ~9.63 m from the Step 2/3 stop.
export const EXCAV_PITCH_MIN = -0.4;
export const EXCAV_PITCH_MAX = 1.0;

// Tool table positioned east of Diana Chattar along the gate -> mural walkway.
// Table-local +Z faces (faceX, faceZ) toward the approaching player.
export const TOOL_TABLE = {
  x: 271.5,
  z: -66.8,
  faceX: 284,
  faceZ: -62,
  w: 2.0,
  d: 0.9,
  h: 0.86,
  interactRadius: 2.4,
} as const;
