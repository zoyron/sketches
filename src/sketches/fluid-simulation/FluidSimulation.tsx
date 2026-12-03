import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import * as THREE from 'three';

/** Fixed simulation tick, so the fluid moves the same at 60, 120 or 144 Hz */
const TICK = 1 / 60;
/** Ticks one frame may catch up; a longer stall is dropped instead of replayed */
const MAX_TICKS_PER_FRAME = 3;
/**
 * Pressure passes per tick, two Jacobi iterations each, after the one the divergence pass does. Each
 * tick starts from the last tick's pressure (scaled by the retention), which is already close, so a
 * few iterations keep the flow incompressible. Every pass costs about the same whatever the grid
 * size (render pass overhead dominates), so passes, not cells, are what to save
 */
const PRESSURE_PASSES = 2;
const PRESSURE_RETENTION = 0.9;

/**
 * Grid long sides in cells; the short side follows the screen's aspect so cells stay square. The
 * flow is smooth, so velocity and pressure run on a coarse grid, where the solver's many passes
 * are cheap; dye only rides on it, one pass a tick, so it gets a fine grid and crisp edges
 */
const VELOCITY_LONG = 224;
const VELOCITY_LONG_COMPACT = 176;
const DYE_LONG = 1024;
const DYE_LONG_COMPACT = 640;
const GRID_MIN = 32;
/** Screens narrower than this use the compact grids */
const COMPACT_WIDTH = 768;
/** The dye grid is coarser than the screen, so extra device pixels would only upsample it further */
const PIXEL_RATIO = 1;

/** A pointer that pauses longer than this, or jumps further (share of the long side), starts a fresh stroke */
const STROKE_GAP_MS = 100;
const STROKE_MAX_JUMP = 0.25;
/** Fastest stroke the flow follows, in long sides per second */
const STROKE_MAX_SPEED = 3;
/** An unattended window keeps flowing this long before holding still, so focus that bounces straight back never stutters */
const IDLE_GRACE_MS = 1000;
/** Seconds for the colours at a fixed spot to drift once around the hue wheel */
const HUE_DRIFT_SECONDS = 45;
/** Hue wheel turns per long side of the screen, measured along the diagonal */
const HUE_FREQUENCY = 0.75;
/** OkLab lightness the hue wheel is taken at: low enough for saturated reds and violets, high enough that blue is not dim */
const HUE_LIGHTNESS = 0.6;
/** Velocity cells along each edge where flow into the wall eases to a stop */
const EDGE_CELLS = 2;

const QUAD_VERT = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

// Velocity texels: xy velocity in cells (of the velocity grid) per second.
// Pressure texels: x pressure, y divergence, z curl.

// Velocity next to a cell, with the walls as the solver sees them: past an edge the flow mirrors
// the cell's own, its component into the wall flipped, so nothing crosses the wall and flow along
// it slides freely. Scalars (pressure, curl) past an edge repeat the edge cell, which clamped
// sampling does on its own
const WALL_GLSL = /* glsl */ `
  vec2 neighbourVelocity(sampler2D field, vec2 uv, vec2 offset, vec2 here) {
    vec2 at = uv + offset;
    vec2 v = texture2D(field, at).xy;
    if (at.x < 0.0 || at.x > 1.0) v = vec2(-here.x, here.y);
    if (at.y < 0.0 || at.y > 1.0) v = vec2(here.x, -here.y);
    return v;
  }
`;

// Starts the projection: the flow's divergence and curl, and a first Jacobi iteration from the last
// tick's pressure, eased by the retention
const DIVERGENCE_FRAG = /* glsl */ `
  uniform sampler2D velocityField;
  uniform sampler2D pressureField;
  uniform vec2 resolution;
  varying vec2 vUv;
  ${WALL_GLSL}

  #define RETENTION ${PRESSURE_RETENTION.toFixed(4)}

  void main() {
    vec2 texel = 1.0 / resolution;
    vec2 here = texture2D(velocityField, vUv).xy;
    vec2 l = neighbourVelocity(velocityField, vUv, vec2(-texel.x, 0.0), here);
    vec2 r = neighbourVelocity(velocityField, vUv, vec2(texel.x, 0.0), here);
    vec2 b = neighbourVelocity(velocityField, vUv, vec2(0.0, -texel.y), here);
    vec2 t = neighbourVelocity(velocityField, vUv, vec2(0.0, texel.y), here);
    float divergence = 0.5 * (r.x - l.x + t.y - b.y);
    float curl = 0.5 * ((r.y - l.y) - (t.x - b.x));

    float pressure = texture2D(pressureField, vUv - vec2(texel.x, 0.0)).x
                   + texture2D(pressureField, vUv + vec2(texel.x, 0.0)).x
                   + texture2D(pressureField, vUv - vec2(0.0, texel.y)).x
                   + texture2D(pressureField, vUv + vec2(0.0, texel.y)).x;
    gl_FragColor = vec4(0.25 * (RETENTION * pressure - divergence), divergence, curl, 0.0);
  }
`;

// Two Jacobi iterations toward the pressure that cancels the divergence, in one pass: the second
// iteration's neighbours are worked out from the first's on the spot (exactly as two passes would,
// walls included), since a pass costs far more than the extra reads
const PRESSURE_FRAG = /* glsl */ `
  uniform sampler2D pressureField;
  uniform vec2 resolution;
  varying vec2 vUv;

  vec2 texel;

  float jacobi(vec2 at) {
    // A neighbour past the wall is the edge cell itself
    at = clamp(at, 0.5 * texel, 1.0 - 0.5 * texel);
    return 0.25 * (texture2D(pressureField, at - vec2(texel.x, 0.0)).x
                 + texture2D(pressureField, at + vec2(texel.x, 0.0)).x
                 + texture2D(pressureField, at - vec2(0.0, texel.y)).x
                 + texture2D(pressureField, at + vec2(0.0, texel.y)).x
                 - texture2D(pressureField, at).y);
  }

  void main() {
    texel = 1.0 / resolution;
    vec4 here = texture2D(pressureField, vUv);
    float pressure = jacobi(vUv - vec2(texel.x, 0.0)) + jacobi(vUv + vec2(texel.x, 0.0))
                   + jacobi(vUv - vec2(0.0, texel.y)) + jacobi(vUv + vec2(0.0, texel.y));
    gl_FragColor = vec4(0.25 * (pressure - here.y), here.yzw);
  }
`;

// Ends the projection and moves the flow on in one pass: the pressure gradient comes off wherever
// the flow is read, leaving it incompressible, so it rolls into curls instead of squashing; then it
// carries itself along, fades a little, vorticity confinement pushes around each swirl (keeping
// curls the coarse grid would blur), and the pointer drags it toward the stroke's velocity
const VELOCITY_FRAG = /* glsl */ `
  uniform sampler2D velocityField;
  uniform sampler2D pressureField;
  uniform vec2 resolution;
  uniform vec2 pointer;
  uniform vec2 drag;
  uniform float dragActive;
  varying vec2 vUv;

  #define DT ${TICK.toFixed(8)}
  // Share of the flow kept per tick (about a quarter left after two seconds)
  #define DISSIPATION 0.988
  #define CURL_STRENGTH 5.0
  // The push's size and its finite reach, in long sides, and how strongly the flow takes on the
  // stroke's velocity at its centre per tick
  #define FORCE_SIZE 0.035
  #define FORCE_REACH 0.12
  #define FORCE_GRIP 0.6
  // A cap on any velocity, in cells per second, so no stroke can blow the flow up
  #define MAX_SPEED 1500.0
  #define EDGE_CELLS ${EDGE_CELLS.toFixed(1)}

  vec2 texel;

  vec2 gradient(vec2 at) {
    return 0.5 * vec2(texture2D(pressureField, at + vec2(texel.x, 0.0)).x - texture2D(pressureField, at - vec2(texel.x, 0.0)).x,
                      texture2D(pressureField, at + vec2(0.0, texel.y)).x - texture2D(pressureField, at - vec2(0.0, texel.y)).x);
  }

  vec2 projected(vec2 at) {
    return texture2D(velocityField, at).xy - gradient(at);
  }

  void main() {
    texel = 1.0 / resolution;
    vec2 from = clamp(vUv - DT * projected(vUv) * texel, 0.5 * texel, 1.0 - 0.5 * texel);
    vec2 v = projected(from) * DISSIPATION;

    // Curl is the same before and after the gradient comes off, so the divergence pass's serves
    float curl = texture2D(pressureField, from).z;
    vec2 toward = 0.5 * vec2(abs(texture2D(pressureField, from + vec2(texel.x, 0.0)).z) - abs(texture2D(pressureField, from - vec2(texel.x, 0.0)).z),
                             abs(texture2D(pressureField, from + vec2(0.0, texel.y)).z) - abs(texture2D(pressureField, from - vec2(0.0, texel.y)).z));
    toward /= max(length(toward), 1e-4);
    v += DT * CURL_STRENGTH * curl * vec2(toward.y, -toward.x);

    // Measured in long sides, so the push is round on any screen
    vec2 p = (vUv - pointer) * resolution / max(resolution.x, resolution.y);
    float d2 = dot(p, p);
    float reach = 1.0 - smoothstep(0.5 * FORCE_REACH, FORCE_REACH, sqrt(d2));
    v = mix(v, drag, dragActive * FORCE_GRIP * exp(-d2 / (FORCE_SIZE * FORCE_SIZE)) * reach);
    v *= min(1.0, MAX_SPEED / max(length(v), 1e-6));

    // Flow into a wall eases to a stop over the last few cells, the same on every side whatever
    // the aspect or grid; flow along a wall, or away from it, keeps going
    vec2 cells = vUv * resolution;
    vec2 wall = min(cells, resolution - cells) - 0.5;
    vec2 into = step(0.0, v * sign(vUv - 0.5));
    v *= mix(vec2(1.0), smoothstep(0.0, EDGE_CELLS, wall), into);

    gl_FragColor = vec4(v, 0.0, 0.0);
  }
`;

// How far dye moves in one tick, in uv. The walls slow flow into them to a stop, which would stall
// dye just short of the edge and leave a dark frame, so flow toward a wall is taken from just
// inside the slowed band instead, and dye runs on out past the edge; flow away from a wall stays
const DYE_STEP_GLSL = /* glsl */ `
  uniform sampler2D velocityField;
  uniform vec2 velocityResolution;

  vec2 dyeStep(vec2 uv) {
    vec2 texel = 1.0 / velocityResolution;
    vec2 inner = clamp(uv, (${EDGE_CELLS.toFixed(1)} + 0.5) * texel, 1.0 - (${EDGE_CELLS.toFixed(1)} + 0.5) * texel);
    vec2 velHere = texture2D(velocityField, uv).xy;
    vec2 velInner = texture2D(velocityField, inner).xy;
    vec2 vel = mix(velHere, velInner, step(0.0, velInner * sign(uv - 0.5)));
    return ${TICK.toFixed(8)} * vel * texel;
  }
`;

// Dye: carried by the flow, fed by the pointer in a colour picked from where it is, fading 1 % per tick
const DYE_FRAG = /* glsl */ `
  uniform sampler2D dyeField;
  uniform vec2 resolution;
  uniform vec2 pointer;
  uniform float ink;
  uniform float seed;
  uniform vec3 inkColor;
  varying vec2 vUv;
  ${DYE_STEP_GLSL}

  // Peak channel of the injected colour (as the old default red's), the splat's reach in long
  // sides, and the linear part of the fade, which takes faded dye to true black
  #define INK_PEAK 0.6
  #define SPLAT_RADIUS 0.25
  #define FADE_FLOOR 0.0001

  float hash(float n) { return fract(sin(n) * 43758.5453123); }

  void main() {
    vec2 uv = vUv;
    vec4 col = texture2D(dyeField, uv - dyeStep(uv));

    // 1 / distance^1.6, written on the squared distance, in long sides so the splat is round,
    // and windowed to a finite reach so a stroke never tints the whole screen
    vec2 p = (uv - pointer) * resolution / max(resolution.x, resolution.y);
    float reach = 1.0 - smoothstep(0.3 * SPLAT_RADIUS, SPLAT_RADIUS, length(p));
    vec3 rgb = INK_PEAK * inkColor * (0.8 + hash(seed) * 0.2);
    col.rgb += ink * reach / pow(dot(p, p) + 1e-7, 0.8) * rgb;

    // Capped by its strongest channel, so dense dye keeps its hue instead of clipping toward white
    col.rgb *= min(1.0, 5.0 / max(max(max(col.r, col.g), col.b), 1e-6));
    col = max(col * 0.99 - FADE_FLOOR, 0.0);

    gl_FragColor = col;
  }
`;

// Draws the dye between its last two ticks, so motion advances evenly on every frame whatever the
// display's rate: the older state carried forward by the frame's share of the tick, blended into
// the newer one carried back by the rest
const DISPLAY_FRAG = /* glsl */ `
  uniform sampler2D dyeField;
  uniform sampler2D previousDye;
  uniform float blend;
  varying vec2 vUv;
  ${DYE_STEP_GLSL}

  // Below this brightness (after the square root) dye falls to black faster than the plain curve,
  // so faded strokes leave instead of lingering as large dull fields; brighter dye is untouched
  #define TOE 0.5
  // Mixed dye (opposite hues added together) comes out greyish. Saturation under RECOVER_BELOW
  // (raised for dimmer dye, where grey reads dullest) is pushed back up, keeping the hue: a quarter
  // grey mix comes out about half saturated, while near-white pastel cores barely change. The
  // wheel's own colours sit above it and stay exactly as they are
  #define RECOVER_BELOW 0.6
  #define RECOVERY 2.5
  // Dim orange and yellow read as brown, dim lime as olive. As they dim, yellow and everything
  // warmer squeeze toward red by up to WARM_SHIFT (yellow to orange, orange to red-orange, red
  // stays red), and lime and greener lean toward green by up to LIME_SHIFT. Hue positions run red
  // (0), yellow (1), green (2), with blue the lowest channel; the turn from one to the other sits
  // in the gap between the wheel's yellow (0.94) and its lime (1.15)
  #define WARM_SHIFT 0.43
  #define LIME_SHIFT 0.3

  vec3 settle(vec3 c, float dim) {
    float hi = max(max(c.r, c.g), c.b);
    if (c.b > min(c.r, c.g) || hi <= c.b) return c;
    float span = hi - c.b;
    float x = c.r >= c.g ? (c.g - c.b) / span : 2.0 - (c.r - c.b) / span;
    float shift = x < 0.94 ? -WARM_SHIFT * x / 0.94
                : x < 1.15 ? mix(-WARM_SHIFT, LIME_SHIFT, smoothstep(0.94, 1.15, x))
                : LIME_SHIFT * (2.0 - x) / 0.85;
    x = clamp(x + dim * shift, 0.0, 2.0);
    return x <= 1.0 ? vec3(hi, c.b + span * x, c.b) : vec3(c.b + span * (2.0 - x), hi, c.b);
  }

  void main() {
    vec2 shift = dyeStep(vUv);
    vec3 col = max(mix(texture2D(previousDye, vUv - blend * shift).rgb,
                       texture2D(dyeField, vUv + (1.0 - blend) * shift).rgb, blend), 0.0);
    // Brightness from the strongest channel: its square root, with the toe below and a shoulder past
    // the knee that eases it toward 1; every channel scales by the same factor, so the hue holds and
    // dense overlaps stay coloured instead of clipping toward white
    float m = max(max(col.r, col.g), col.b);
    float v = sqrt(m);
    v *= smoothstep(0.0, TOE, v);
    float knee = 0.75;
    float mapped = v < knee ? v : knee + (1.0 - knee) * (1.0 - exp((knee - v) / (1.0 - knee)));
    float dim = 1.0 - smoothstep(0.3, 0.9, mapped);

    float saturation = (m - min(min(col.r, col.g), col.b)) / max(m, 1e-6);
    float under = max(1.0 - saturation / (RECOVER_BELOW + 0.3 * dim), 0.0);
    float lifted = saturation + RECOVERY * saturation * under * under;
    col = m - (m - col) * (lifted / max(saturation, 1e-6));

    col = settle(col * (mapped / max(m, 1e-6)), dim);
    // Half a step of dither hides the 8-bit banding of slow dark gradients; it fades out toward
    // black, so the background stays pure black
    float noise = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))) - 0.5;
    col += noise / 255.0 * smoothstep(0.0, 3.0 / 255.0, max(max(col.r, col.g), col.b));
    gl_FragColor = vec4(col, 1.0);
  }
`;

// Carries a field onto a resized grid, rescaling velocities to the new cells
const RESAMPLE_FRAG = /* glsl */ `
  uniform sampler2D source;
  uniform vec4 scale;
  varying vec2 vUv;

  void main() {
    gl_FragColor = texture2D(source, vUv) * scale;
  }
`;

type Pair = [THREE.WebGLRenderTarget, THREE.WebGLRenderTarget];

const makeTarget = (width: number, height: number) =>
  new THREE.WebGLRenderTarget(width, height, {
    type: THREE.HalfFloatType,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    wrapS: THREE.ClampToEdgeWrapping,
    wrapT: THREE.ClampToEdgeWrapping,
    depthBuffer: false,
    stencilBuffer: false,
    generateMipmaps: false,
  });

const makePair = (width: number, height: number): Pair => [makeTarget(width, height), makeTarget(width, height)];

const makePass = (fragmentShader: string, uniforms: Record<string, THREE.IUniform>) =>
  new THREE.ShaderMaterial({
    vertexShader: QUAD_VERT,
    fragmentShader,
    uniforms,
    depthTest: false,
    depthWrite: false,
    blending: THREE.NoBlending,
  });

/** Grid cells for a screen size: long side given, short side following the aspect */
const gridFor = (width: number, height: number, long: number): [number, number] => {
  const aspect = Math.max(width, 1) / Math.max(height, 1);
  return aspect >= 1
    ? [long, Math.max(GRID_MIN, Math.round(long / aspect))]
    : [Math.max(GRID_MIN, Math.round(long * aspect)), long];
};

/** The time of the frame being drawn, in ms: the display's frame time where the browser gives it, so frame steps are even */
const frameTime = () => {
  const time = document.timeline?.currentTime;
  return typeof time === 'number' ? time : performance.now();
};

const smoothstep = (edge0: number, edge1: number, x: number) => {
  const t = Math.min(Math.max((x - edge0) / (edge1 - edge0), 0), 1);
  return t * t * (3 - 2 * t);
};

/** OkLab to linear sRGB */
const oklabToLinear = (l: number, a: number, b: number): [number, number, number] => {
  const l3 = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m3 = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s3 = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3,
    -1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3,
    -0.0041960863 * l3 - 0.7034186147 * m3 + 1.707614701 * s3,
  ];
};

const encodeSrgb = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);

/**
 * The ink colour for a turn around the hue wheel, as display values with the brightest channel
 * at 1. Hues are spaced evenly by eye (OkLCh), each at the most chroma sRGB holds at one
 * lightness, so no hue band dominates and blue comes out a bright azure rather than a dim navy
 */
const hueColor = (turn: number, out: THREE.Vector3) => {
  const angle = turn * Math.PI * 2;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  let low = 0;
  let high = 0.4;
  for (let i = 0; i < 16; i++) {
    const chroma = (low + high) / 2;
    const rgb = oklabToLinear(HUE_LIGHTNESS, chroma * cos, chroma * sin);
    if (rgb.every((c) => c >= 0 && c <= 1)) low = chroma;
    else high = chroma;
  }
  const [r, g, b] = oklabToLinear(HUE_LIGHTNESS, low * cos, low * sin).map((c) => encodeSrgb(Math.min(Math.max(c, 0), 1)));
  out.set(r, g, b).divideScalar(Math.max(r, g, b));
};

interface SceneProps {
  /** Whether the simulation advances; when false the last frame holds */
  running: boolean;
  /** Whether the pointer stirs the fluid */
  interactive: boolean;
}

const FluidSimulationScene = ({ running, interactive }: SceneProps) => {
  const gl = useThree((state) => state.gl);
  const size = useThree((state) => state.size);
  const compact = size.width < COMPACT_WIDTH;
  const wantedGrid = gridFor(size.width, size.height, compact ? VELOCITY_LONG_COMPACT : VELOCITY_LONG);
  const wantedDyeGrid = gridFor(size.width, size.height, compact ? DYE_LONG_COMPACT : DYE_LONG);

  const sim = useMemo(() => {
    const grid = new THREE.Vector2();
    const dyeGrid = new THREE.Vector2();
    const pointer = new THREE.Vector2();
    const drag = new THREE.Vector2();
    const velocityField = { value: null as THREE.Texture | null };
    const pressureField = { value: null as THREE.Texture | null };
    const onGrid = { resolution: { value: grid } };
    const dyeStep = { velocityField, velocityResolution: { value: grid } };

    const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2));
    quad.frustumCulled = false;

    return {
      grid,
      dyeGrid,
      pointer,
      drag,
      velocityField,
      pressureField,
      quad,
      camera: new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1),
      divergencePass: makePass(DIVERGENCE_FRAG, { ...onGrid, velocityField, pressureField }),
      pressurePass: makePass(PRESSURE_FRAG, { ...onGrid, pressureField }),
      velocityPass: makePass(VELOCITY_FRAG, {
        ...onGrid,
        velocityField,
        pressureField,
        pointer: { value: pointer },
        drag: { value: drag },
        dragActive: { value: 0 },
      }),
      dyePass: makePass(DYE_FRAG, {
        ...dyeStep,
        resolution: { value: dyeGrid },
        pointer: { value: pointer },
        dyeField: { value: null },
        ink: { value: 0 },
        seed: { value: 0 },
        inkColor: { value: new THREE.Vector3(1, 0, 0) },
      }),
      displayPass: makePass(DISPLAY_FRAG, {
        ...dyeStep,
        dyeField: { value: null },
        previousDye: { value: null },
        blend: { value: 1 },
      }),
      resamplePass: makePass(RESAMPLE_FRAG, { source: { value: null }, scale: { value: new THREE.Vector4(1, 1, 1, 1) } }),
      velocity: null as Pair | null,
      pressure: null as Pair | null,
      /** The latest dye state is [0], the one a tick before it [1] */
      dye: null as Pair | null,
      /** Time not yet simulated, under one tick once a frame's ticks have run */
      accumulator: 0,
      /** The last running frame's time, or null when the next frame starts a fresh run */
      lastTime: null as number | null,
      ticks: 0,
      /** Pointer travel gathered since the last tick, in uv */
      pending: { active: false, ax: 0, ay: 0, bx: 0, by: 0 },
    };
  }, []);

  useEffect(
    () => () => {
      for (const target of [...(sim.velocity ?? []), ...(sim.pressure ?? []), ...(sim.dye ?? [])]) target.dispose();
      for (const pass of [
        sim.divergencePass,
        sim.pressurePass,
        sim.velocityPass,
        sim.dyePass,
        sim.displayPass,
        sim.resamplePass,
      ])
        pass.dispose();
      sim.quad.geometry.dispose();
    },
    [sim],
  );

  // Pointer: moves gather into one stroke per tick, so every tick the pointer moved in stirs,
  // however input events and frames line up, and its strength follows the distance per tick
  useEffect(() => {
    if (!interactive) return;
    const pending = sim.pending;
    const last = { valid: false, u: 0, v: 0, t: 0 };

    const onMove = (e: PointerEvent) => {
      const rect = gl.domElement.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return;
      const u = (e.clientX - rect.left) / rect.width;
      const v = 1 - (e.clientY - rect.top) / rect.height;
      if (last.valid && e.timeStamp - last.t <= STROKE_GAP_MS) {
        const jump = Math.hypot((u - last.u) * rect.width, (v - last.v) * rect.height);
        if (jump <= STROKE_MAX_JUMP * Math.max(rect.width, rect.height)) {
          if (!pending.active) {
            pending.active = true;
            pending.ax = last.u;
            pending.ay = last.v;
          }
          pending.bx = u;
          pending.by = v;
        }
      }
      last.valid = true;
      last.u = u;
      last.v = v;
      last.t = e.timeStamp;
    };
    // A lifted finger, a cancelled touch or a pointer leaving the window ends the stroke
    const onEnd = (e: PointerEvent) => {
      if (e.type === 'pointerout' ? !e.relatedTarget : e.pointerType !== 'mouse') last.valid = false;
    };

    window.addEventListener('pointermove', onMove, { passive: true });
    window.addEventListener('pointerup', onEnd, { passive: true });
    window.addEventListener('pointercancel', onEnd, { passive: true });
    window.addEventListener('pointerout', onEnd, { passive: true });
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);
      window.removeEventListener('pointerout', onEnd);
      pending.active = false;
    };
  }, [gl, sim, interactive]);

  // Pausing holds the frame as drawn, partway between ticks; resuming carries on from it, with no
  // replayed backlog and no stroke gathered while paused
  useEffect(() => {
    sim.lastTime = null;
    if (running) sim.pending.active = false;
  }, [running, sim]);

  const draw = (material: THREE.ShaderMaterial, target: THREE.WebGLRenderTarget | null) => {
    sim.quad.material = material;
    gl.setRenderTarget(target);
    gl.render(sim.quad, sim.camera);
  };

  const resample = (source: THREE.WebGLRenderTarget, target: THREE.WebGLRenderTarget, sx = 1, sy = 1) => {
    const { uniforms } = sim.resamplePass;
    uniforms.scale.value.set(sx, sy, 1, 1);
    uniforms.source.value = source.texture;
    draw(sim.resamplePass, target);
  };

  /**
   * New targets for new grid sizes, carrying the fluid over so a resize never wipes it: velocity
   * rescaled to the new cells, both dye states. Pressure starts over; the next ticks rebuild it
   */
  const rebuild = (gx: number, gy: number, dx: number, dy: number) => {
    const velocity = makePair(gx, gy);
    const pressure = makePair(gx, gy);
    const dye = makePair(dx, dy);
    if (sim.velocity && sim.pressure && sim.dye) {
      resample(sim.velocity[0], velocity[0], gx / sim.grid.x, gy / sim.grid.y);
      resample(sim.dye[0], dye[0]);
      resample(sim.dye[1], dye[1]);
      for (const target of [...sim.velocity, ...sim.pressure, ...sim.dye]) target.dispose();
    }
    sim.velocity = velocity;
    sim.pressure = pressure;
    sim.dye = dye;
    sim.grid.set(gx, gy);
    sim.dyeGrid.set(dx, dy);
  };

  /**
   * Takes the pointer travel gathered since the last tick: a splat at the latest position, as the
   * original did once per frame, and a push toward the stroke's velocity over the tick
   */
  const updateStroke = () => {
    const p = sim.pending;
    const { uniforms } = sim.velocityPass;
    if (!p.active) {
      uniforms.dragActive.value = 0;
      sim.dyePass.uniforms.ink.value = 0;
      return;
    }
    p.active = false;
    const dx = p.bx - p.ax;
    const dy = p.by - p.ay;
    sim.pointer.set(p.bx, p.by);
    // In cells per second, capped in screen distance so the push stays round
    const long = Math.max(sim.grid.x, sim.grid.y);
    sim.drag.set((dx * sim.grid.x) / TICK, (dy * sim.grid.y) / TICK);
    const cap = (STROKE_MAX_SPEED * long) / Math.max(sim.drag.length(), 1e-6);
    if (cap < 1) sim.drag.multiplyScalar(cap);
    uniforms.dragActive.value = 1;
    sim.dyePass.uniforms.ink.value = 0.0008 * smoothstep(-0.5, 0.5, Math.hypot(dx, dy));

    // One colour per splat, from where the pointer is: the hue runs along the diagonal, the same
    // per screen distance either way (cells are square), and drifts with sim time, so it keeps
    // pace at any frame rate and holds while paused
    const across = ((p.bx - 0.5) * sim.grid.x + (p.by - 0.5) * sim.grid.y) / long;
    const turn = across * Math.SQRT1_2 * HUE_FREQUENCY + (sim.ticks * TICK) / HUE_DRIFT_SECONDS;
    hueColor(turn, sim.dyePass.uniforms.inkColor.value);
  };

  /** Runs a velocity-grid pass from the current velocity and pressure into a fresh target */
  const step = (material: THREE.ShaderMaterial, into: Pair) => {
    sim.velocityField.value = sim.velocity![0].texture;
    sim.pressureField.value = sim.pressure![0].texture;
    draw(material, into[1]);
    into.reverse();
  };

  const tick = () => {
    const velocity = sim.velocity!;
    const pressure = sim.pressure!;
    const dye = sim.dye!;
    sim.ticks++;
    updateStroke();

    // Projection (divergence, pressure warm started from the last tick's, the gradient taken off),
    // then advection and forces: the stroke and vorticity confinement
    step(sim.divergencePass, pressure);
    for (let i = 0; i < PRESSURE_PASSES; i++) step(sim.pressurePass, pressure);
    step(sim.velocityPass, velocity);

    sim.velocityField.value = velocity[0].texture;
    sim.dyePass.uniforms.dyeField.value = dye[0].texture;
    sim.dyePass.uniforms.seed.value = (sim.ticks % 1000) + 0.5;
    draw(sim.dyePass, dye[1]);
    dye.reverse();
  };

  // Priority 1: this callback renders the frame itself, so R3F skips its own scene render
  useFrame(() => {
    const [gx, gy] = wantedGrid;
    const [dx, dy] = wantedDyeGrid;
    if (gx !== sim.grid.x || gy !== sim.grid.y || dx !== sim.dyeGrid.x || dy !== sim.dyeGrid.y) rebuild(gx, gy, dx, dy);

    if (running) {
      const now = frameTime();
      sim.accumulator += sim.lastTime === null ? 0 : Math.max(0, now - sim.lastTime) / 1000;
      sim.lastTime = now;
      let ticks = 0;
      while (sim.accumulator >= TICK && ticks < MAX_TICKS_PER_FRAME) {
        tick();
        sim.accumulator -= TICK;
        ticks++;
      }
      if (sim.accumulator >= TICK) sim.accumulator %= TICK;
    }

    // The frame shows the fluid a tick behind, at the frame's own time between the last two ticks
    sim.velocityField.value = sim.velocity![0].texture;
    sim.displayPass.uniforms.dyeField.value = sim.dye![0].texture;
    sim.displayPass.uniforms.previousDye.value = sim.dye![1].texture;
    sim.displayPass.uniforms.blend.value = sim.accumulator / TICK;
    draw(sim.displayPass, null);
  }, 1);

  return null;
};

const reducedMotionQuery = '(prefers-reduced-motion: reduce)';

const subscribeReducedMotion = (onChange: () => void) => {
  const query = window.matchMedia(reducedMotionQuery);
  query.addEventListener('change', onChange);
  return () => query.removeEventListener('change', onChange);
};

const useReducedMotion = () =>
  useSyncExternalStore(subscribeReducedMotion, () => window.matchMedia(reducedMotionQuery).matches, () => false);

/**
 * Whether the fluid should be moving: the tab is visible, the canvas is on screen, and someone
 * is using the window (focus, or a mouse or pen over it). Touch screens count as attended,
 * since they may misreport focus and have no hover to wake them.
 */
const useAnimating = (host: React.RefObject<HTMLElement>, enabled: boolean) => {
  const [animating, setAnimating] = useState(false);

  useEffect(() => {
    const element = host.current;
    if (!enabled || !element) {
      setAnimating(false);
      return;
    }

    const touch = window.matchMedia('(pointer: coarse)').matches;
    let onScreen = true;
    let focused = touch || document.hasFocus();
    let hovered = false;
    let attended = focused;
    let idleTimer = 0;

    const update = () => setAnimating(onScreen && attended && document.visibilityState === 'visible');

    // Waking is instant; holding still waits out the grace period
    const updateAttention = () => {
      window.clearTimeout(idleTimer);
      if (focused || hovered) {
        attended = true;
        update();
      } else if (attended) {
        idleTimer = window.setTimeout(() => {
          attended = false;
          update();
        }, IDLE_GRACE_MS);
      }
    };

    const onFocus = () => {
      focused = true;
      updateAttention();
    };
    const onBlur = () => {
      focused = false;
      updateAttention();
    };
    const onPointerOver = (e: PointerEvent) => {
      if (hovered || e.pointerType === 'touch') return;
      hovered = true;
      updateAttention();
    };
    // No relatedTarget: the pointer left the window
    const onPointerOut = (e: PointerEvent) => {
      if (!hovered || e.relatedTarget || e.pointerType === 'touch') return;
      hovered = false;
      updateAttention();
    };
    const onPointerDown = (e: PointerEvent) => {
      if (e.pointerType === 'touch' && !focused) onFocus();
    };

    const visibility = new IntersectionObserver((entries) => {
      onScreen = entries.some((entry) => entry.isIntersecting);
      update();
    });
    visibility.observe(element);

    window.addEventListener('focus', onFocus);
    window.addEventListener('blur', onBlur);
    // A move counts as hovering too, as in a window opened under a resting pointer
    window.addEventListener('pointermove', onPointerOver, { passive: true });
    window.addEventListener('pointerover', onPointerOver, { passive: true });
    window.addEventListener('pointerout', onPointerOut, { passive: true });
    window.addEventListener('pointerdown', onPointerDown, { passive: true });
    document.addEventListener('visibilitychange', update);
    update();

    return () => {
      window.clearTimeout(idleTimer);
      visibility.disconnect();
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('pointermove', onPointerOver);
      window.removeEventListener('pointerover', onPointerOver);
      window.removeEventListener('pointerout', onPointerOut);
      window.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('visibilitychange', update);
    };
  }, [host, enabled]);

  return animating;
};

const FluidSimulation: React.FC = () => {
  const host = useRef<HTMLDivElement>(null);
  const reducedMotion = useReducedMotion();
  const animating = useAnimating(host, !reducedMotion);

  return (
    <div ref={host} className="absolute inset-0">
      <Canvas
        // Reduced motion, a hidden tab or an unattended window keeps a still frame, redrawn only on resize
        frameloop={animating ? 'always' : 'demand'}
        dpr={PIXEL_RATIO}
        gl={{ antialias: false, alpha: false, depth: false, stencil: false, powerPreference: 'high-performance' }}
        style={{ background: '#000000' }}
      >
        <FluidSimulationScene running={animating} interactive={!reducedMotion} />
      </Canvas>
    </div>
  );
};

export default FluidSimulation;
