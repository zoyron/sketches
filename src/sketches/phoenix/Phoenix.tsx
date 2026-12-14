/* PHOENIX: a GPGPU particle emitter, worn by a phoenix.

   The technique (particle state in float textures, spawning by drawing points into them,
   emitters riding an animated creature and handing their velocity to the sparks) was learned
   by studying Michal Zalobny's "Particles in flight" demo. No code, shaders or assets were
   copied from it; the creature, its drawing, its motion and its colour are original.

   The whole effect is one idea applied carefully:

       Keep every particle's state in TEXTURES, not in JavaScript arrays.
       One texel = one particle.  RGBA of texture 0 = position.xyz + life,
                                  RGBA of texture 1 = velocity.xyz + a spare channel.

   Each frame runs three GPU passes over those textures:

     (A) UPDATE  a full-screen triangle; the fragment shader runs once per texel, i.e. once
                 per particle, reads the old state and writes the new state.
     (B) SPAWN   a handful of 1-pixel POINTS drawn *into the state textures*, each one
                 overwriting a single texel with a freshly born particle.
     (C) DRAW    one instanced quad per texel; the vertex shader looks its particle up in the
                 state texture and places the quad there.

   JavaScript never touches a living particle. It only poses the phoenix (bird.ts) and says
   "N particles are born here, with this velocity", so the CPU's work scales with births per
   frame (a few hundred), not with how many particles are alive (tens of thousands).

   The only gesture is press-and-hold (or holding Space) to ignite, and igniting changes
   colour and light only: never the beat, the glide, how many sparks there are or how fast
   they leave. Nothing steers the phoenix and the camera never moves. */

import React from "react";
import * as THREE from "three";
import { EffectComposer } from "three/examples/jsm/postprocessing/EffectComposer.js";
import { RenderPass } from "three/examples/jsm/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/examples/jsm/postprocessing/UnrealBloomPass.js";
import { OutputPass } from "three/examples/jsm/postprocessing/OutputPass.js";
import { ShaderPass } from "three/examples/jsm/postprocessing/ShaderPass.js";
import { getDeviceCapabilities } from "../../lib/deviceLOD";
import { isTouchDevice } from "../../lib/isTouchDevice";
import { useThreeCanvas } from "../../lib/useThreeCanvas";
import { createPhoenix } from "./bird";
import simVertexShader from "./shaders/sim.vert.glsl";
import updateFragmentShader from "./shaders/update.frag.glsl";
import spawnVertexShader from "./shaders/spawn.vert.glsl";
import spawnFragmentShader from "./shaders/spawn.frag.glsl";
import linesVertexShader from "./shaders/lines.vert.glsl";
import linesFragmentShader from "./shaders/lines.frag.glsl";
import sparksVertexShader from "./shaders/sparks.vert.glsl";
import sparksFragmentShader from "./shaders/sparks.frag.glsl";
import gradeVertexShader from "./shaders/grade.vert.glsl";
import gradeFragmentShader from "./shaders/grade.frag.glsl";

const { lerp, smoothstep, damp, clamp, degToRad } = THREE.MathUtils;

// The particle budget is the side length of a square state texture, per device tier. Touch
// devices get the smallest: their GPUs fill fewer pixels per millisecond and every particle
// is an additive (overdrawing) sprite.
const SIDE_BY_TIER = { high: 320, mid: 288, low: 224 }; // 102,400 · 82,944 · 50,176 particles
const SIDE_TOUCH = 224;

const SIM = {
  lifeMax: 3.6, // seconds the longest-lived particle survives
  drag: 1.25, // 1/s: how quickly a spark forgets how it was thrown and falls in with the wind
  gravity: 0.3, // units/s² downward
  turbulence: 0.45, // strength of the curl-noise flow field
  noiseScale: 0.62, // spatial frequency of that field (bigger = smaller swirls)
  noiseDrift: 0.16, // how fast the field itself evolves
  inherit: 0.42, // fraction of the emitter's velocity a newborn particle keeps
  spread: 0.12, // random velocity added in every direction (units/s)
  shed: 0.9, // speed at which a spark leaves ALONG its feather or ribbon (units/s)
  flameLife: 0.3, // a flame (as opposed to an ember) lives this fraction as long
  fill: 0.62, // share of the ring buffer the emission rate uses, so a live spark is never overwritten
};

const FLIGHT = {
  beat: 0.33, // wing-beats per second: one full stroke takes about three seconds
  power: 0.2, // how unevenly a beat's time is split: 0 = down and up take equally long, 0.2 = the downstroke takes ~55%
  dwell: 0.04, // how much the wing lingers at the top and bottom of the stroke (0 = a plain sine)
  amplitude: 1.2, // radians the wingtip swings either side of level, about 70° each way (the shoulder swings half as far)
  lag: 1.7, // radians of phase by which the wingtip trails the shoulder
  airspeed: 1.15, // units/s the air streams past (the phoenix flies in place)
  tilt: 0.55, // radians it banks its back toward us, so the far wing is seen too, not edge-on
};

const LOOK = {
  particleSize: 0.033, // world-space diameter of a sprite
  shutter: 0.034, // seconds of motion smeared into each streak
  gain: 0.8, // overall sprite brightness
  lineGain: 1.15, // brightness of the drawn lines
  bloomStrength: 0.55, // how much of the blurred highlights is added back
  bloomRadius: 0.72, // 0 = tight halo, 1 = wide haze
  bloomThreshold: 0.5, // luminance a pixel needs before it blooms at all
  exposure: 1.0, // overall brightness going into the tone mapper
  background: 0x0b090f,
  // The colour of a rebirth flare: hotter than white-hot, so blue-white. While the phoenix is
  // ignited its extremities burn toward this and new sparks are born in it, then cool back
  // down through the palette. (Colours are linear HDR triples: values above 1 are allowed,
  // and are what makes bloom bite.)
  flare: [1.05, 1.45, 2.5],
};

/* THE PALETTE. Every point on the phoenix carries a `tone` from 0 (its heart: body, wing
   roots, base of the tail) to 1 (its extremities: leading edges, fingertips, tail tips), and
   the palette is the five-stop ramp that number is looked up on. `shade` is the cool tint the
   far side of the bird drifts toward, which lets depth read without any line drawn heavier.
   Ember: crimson heart → ember → amber → gold → pale gold-white, with violet in the distance. */
const PALETTE = {
  ramp: [[0.5, 0.025, 0.06], [1.0, 0.12, 0.05], [1.3, 0.44, 0.06], [1.42, 0.86, 0.26], [1.55, 1.34, 0.92]],
  shade: [0.55, 0.45, 1.0],
};

// Ignite eases in quickly and lets go slowly (rates in 1/s)
const CHARGE_ATTACK = 5.0;
const CHARGE_RELEASE = 1.8;
const MAX_DT = 1 / 30; // after a stall the simulation slows down rather than teleporting
const REDUCED_MOTION_WARM = 5; // simulated seconds run before the still frame, so it shows the finished effect

// Which way the phoenix flies, in world axes (+x screen-right, +y up, +z toward the viewer):
// across the screen to the right, a little toward us, nosing slightly down. It is the ONLY
// orientation here: fitCamera() turns it into the yaw and pitch that carry the bird's own
// frame (+Z forward) onto it, and the wind, the tail and the wake all follow from that. A
// tall screen has no room for a wake that runs off sideways, so there the bird turns further
// toward us (HEADING_TALL) and its wake recedes into the distance behind it instead.
const HEADING = new THREE.Vector3(1, -0.3, 0.8).normalize();
const HEADING_TALL = new THREE.Vector3(0.45, -0.3, 1).normalize();

const reducedMotionQuery = "(prefers-reduced-motion: reduce)";

const isTyping = (target: EventTarget | null) =>
  target instanceof HTMLInputElement ||
  target instanceof HTMLTextAreaElement ||
  target instanceof HTMLSelectElement ||
  (target instanceof HTMLElement && target.isContentEditable);

const Phoenix: React.FC = () => {
  const mountRef = useThreeCanvas((renderer) => {
    const canvas = renderer.domElement;
    const { tier } = getDeviceCapabilities();
    const SIZE = isTouchDevice() ? SIDE_TOUCH : SIDE_BY_TIER[tier];
    const COUNT = SIZE * SIZE;

    // GPGPU needs to *render into* floating-point textures: positions are arbitrary world
    // coordinates. Full 32-bit float is ideal; some mobile GPUs only allow 16-bit "half"
    // floats as render targets, which still works because the whole scene lives within a few
    // units of the origin, where half floats resolve ~0.002 units.
    const simType = renderer.extensions.has("EXT_color_buffer_float")
      ? THREE.FloatType
      : renderer.extensions.has("EXT_color_buffer_half_float")
        ? THREE.HalfFloatType
        : null;
    if (simType === null) throw new Error("This GPU cannot render to floating-point textures, which the simulation needs.");

    // Tone mapping squeezes HDR into what a screen can show. ACES rolls bright values off
    // toward white the way film does, so a dense knot of orange sparks turns white-hot at its
    // core instead of clipping to flat orange. OutputPass applies it.
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = LOOK.exposure;

    // Every touch gesture belongs to the hold, not to page scroll, zoom or the long-press menu
    canvas.style.touchAction = "none";
    canvas.style.userSelect = "none";
    canvas.style.setProperty("-webkit-user-select", "none");
    canvas.style.setProperty("-webkit-touch-callout", "none");
    canvas.style.setProperty("-webkit-tap-highlight-color", "transparent");
    canvas.setAttribute("role", "img");
    canvas.setAttribute("aria-label", "A phoenix drawn in fine glowing lines, beating its wings and shedding tens of thousands of embers from its feathers and tail");

    /* ─── scene & camera ─────────────────────────────────────────────────────────────── */

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(LOOK.background);

    const camera = new THREE.PerspectiveCamera(38, 1, 0.1, 60);
    const view = { dist: 7.5, halfW: 4, halfH: 2.6, yaw: 0.9, pitch: -0.23, scale: 1, homeX: 0, homeY: 0.7, wake: 1 }; // filled in by fitCamera()

    // Instead of a fixed camera distance, back the camera off until a box of the size that
    // matters is visible: in landscape the height is the limiting side, in portrait the width.
    // The composition changes with the shape of the screen too. The phoenix always flies level
    // across the screen toward the right, with its tail and wake trailing away to the left,
    // and it is made as large as the screen allows: on a wide screen what limits it is the
    // height of the wing-beat, on a tall one the wingspan across the width. Embers may drift
    // off the edges; the wings, head and tail never do. Returns whether the staging changed.
    const fitCamera = (aspect: number) => {
      const was = [view.yaw, view.pitch, view.scale, view.homeX, view.homeY];
      const t = Math.tan(degToRad(camera.fov / 2));
      const NEED_HALF_H = 2.6, NEED_HALF_W = 1.85;
      view.dist = Math.max(NEED_HALF_H / t, NEED_HALF_W / (t * aspect));
      view.halfH = view.dist * t;
      view.halfW = view.halfH * aspect;
      camera.aspect = aspect;
      camera.position.set(0, 0.15, view.dist);
      camera.lookAt(0, 0.15, 0);
      camera.updateProjectionMatrix();
      camera.updateMatrixWorld(); // also refreshes matrixWorldInverse, which fly() reads before the first render

      const wide = smoothstep(aspect, 0.75, 1.5);
      const heading = new THREE.Vector3().lerpVectors(HEADING_TALL, HEADING, wide).normalize();
      view.yaw = Math.atan2(heading.x, heading.z); // heading, about the vertical: positive = toward screen-right
      view.pitch = Math.asin(heading.y); // nose-up angle: negative = nosing down
      view.wake = lerp(0.75, 1, wide); // a tall screen gets a shorter wake, as well as a turned one
      view.scale = lerp(0.68, 1.02, wide); // as large as fits: see above
      view.homeX = lerp(0.04, 0.14, wide) * view.halfW; // right of centre on a wide screen: the tail and the wake trail off to the left
      view.homeY = lerp(0.09, 0.046, wide) * view.halfH; // the wings beat as far below the body as above it, so it sits mid-screen

      return [view.yaw, view.pitch, view.scale, view.homeX, view.homeY].some((value, i) => Math.abs(value - was[i]) > 1e-3);
    };

    /* ─── the phoenix and its drawing ────────────────────────────────────────────────── */

    const phoenix = createPhoenix(FLIGHT);
    const { cur, prev, tone, facing, lines, emitters } = phoenix;
    const bird = phoenix.transform;

    /* GL's own line primitive is one device pixel wide and aliased, so each segment is a
       thin instanced QUAD, sized in pixels in the vertex shader. Every line has the same
       weight; what varies is light: COLOUR from the palette by tone, DEPTH dimming and
       cooling the far side, and FACING, which keeps a wing from summing to a white smear
       when it turns edge-on (each line is scaled by how squarely its surface faces us). */
    const lineEndA = new Float32Array(lines.count * 3), lineEndB = new Float32Array(lines.count * 3);
    const lineLit = new Float32Array(lines.count * 2); // facing at A, facing at B: rewritten every frame
    const lineGeometry = new THREE.InstancedBufferGeometry();
    lineGeometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array([0, -1, 0, 1, -1, 0, 1, 1, 0, 0, 1, 0]), 3));
    lineGeometry.setIndex([0, 1, 2, 0, 2, 3]);
    lineGeometry.setAttribute("aEndA", new THREE.InstancedBufferAttribute(lineEndA, 3).setUsage(THREE.DynamicDrawUsage));
    lineGeometry.setAttribute("aEndB", new THREE.InstancedBufferAttribute(lineEndB, 3).setUsage(THREE.DynamicDrawUsage));
    lineGeometry.setAttribute("aPaint", new THREE.InstancedBufferAttribute(lines.paint, 4));
    lineGeometry.setAttribute("aLit", new THREE.InstancedBufferAttribute(lineLit, 2).setUsage(THREE.DynamicDrawUsage));
    lineGeometry.instanceCount = lines.count;

    const toVectors = (stops: number[][]) => stops.map(([r, g, b]) => new THREE.Vector3(r, g, b));
    const flare = new THREE.Vector3(...LOOK.flare);

    // Additive, like the sparks: light on light. Nothing in this scene is opaque, so there is
    // no depth to test against or write to at all.
    const additive = {
      transparent: true,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneFactor,
      depthTest: false,
      depthWrite: false,
    } as const;

    const lineMaterial = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: linesVertexShader,
      fragmentShader: linesFragmentShader,
      uniforms: {
        uRamp: { value: toVectors(PALETTE.ramp) },
        uFlare: { value: flare },
        uTime: { value: 0 },
        uShade: { value: new THREE.Vector3(...PALETTE.shade) },
        uCharge: { value: 0 },
        uGain: { value: LOOK.lineGain },
        uFocus: { value: new THREE.Vector2(-8, 1) }, // view-space depth of the bird's centre, and its depth "radius"
        uHalfWidth: { value: 1 }, // device pixels; set on resize
        uViewport: { value: new THREE.Vector2(1, 1) }, // device pixels; set on resize
      },
      ...additive,
    });
    const drawing = new THREE.Mesh(lineGeometry, lineMaterial);
    drawing.frustumCulled = false; // its real vertices live in instance attributes
    scene.add(drawing);

    const uploadLines = () => {
      for (let l = 0; l < lines.count; l++) {
        const a = lines.pointA[l] * 3, b = lines.pointB[l] * 3, o = l * 3;
        lineEndA[o] = cur[a];
        lineEndA[o + 1] = cur[a + 1];
        lineEndA[o + 2] = cur[a + 2];
        lineEndB[o] = cur[b];
        lineEndB[o + 1] = cur[b + 1];
        lineEndB[o + 2] = cur[b + 2];
        lineLit[l * 2] = facing[lines.pointA[l]];
        lineLit[l * 2 + 1] = facing[lines.pointB[l]];
      }
      lineGeometry.attributes.aEndA.needsUpdate = true;
      lineGeometry.attributes.aEndB.needsUpdate = true;
      lineGeometry.attributes.aLit.needsUpdate = true;
    };

    /* ─── particle state: float textures, ping-pong, MRT ─────────────────────────────── */

    /* A shader cannot read from the texture it is writing to, so the state lives in TWO
       identical render targets that swap roles every step ("ping-pong"). Each has two colour
       attachments (MRT) so one pass writes position and velocity together:
           textures[0] = position.xyz, life   (1 at birth → 0 at death; 0 means "free slot")
           textures[1] = velocity.xyz, kind   (birth facts packed into one whole number)
       NearestFilter matters: a texel is one particle, and linear filtering would blend a
       particle with its unrelated neighbour in the grid. */
    const makeState = () =>
      new THREE.WebGLRenderTarget(SIZE, SIZE, {
        count: 2,
        type: simType,
        format: THREE.RGBAFormat,
        minFilter: THREE.NearestFilter,
        magFilter: THREE.NearestFilter,
        generateMipmaps: false,
        depthBuffer: false,
        stencilBuffer: false,
      });
    let stateRead = makeState();
    let stateWrite = makeState();

    // Every texel = 0 → life 0 → every slot is free
    for (const target of [stateRead, stateWrite]) {
      renderer.setRenderTarget(target);
      renderer.setClearColor(0x000000, 0);
      renderer.clear(true, false, false);
    }
    renderer.setRenderTarget(null);
    renderer.setClearColor(0x000000, 1);

    // The simulation passes place their vertices directly in clip space
    const simCamera = new THREE.Camera();

    /* ─── (A) update pass ────────────────────────────────────────────────────────────── */

    const fullscreenTriangle = new THREE.BufferGeometry();
    fullscreenTriangle.setAttribute("position", new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));

    const wind = new THREE.Vector3(); // velocity of the air, world space
    const advect = new THREE.Vector3(); // how far the air has travelled in total

    const updateMaterial = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: simVertexShader,
      fragmentShader: updateFragmentShader,
      // The alpha channel holds LIFE, not opacity: blending would corrupt the simulation
      blending: THREE.NoBlending,
      depthTest: false,
      depthWrite: false,
      uniforms: {
        uPos: { value: null },
        uVel: { value: null },
        uDt: { value: 0 },
        uTime: { value: 0 },
        uLifeMax: { value: SIM.lifeMax },
        uFlameLife: { value: SIM.flameLife },
        uDrag: { value: SIM.drag },
        uGravity: { value: SIM.gravity },
        uTurbulence: { value: SIM.turbulence },
        uNoiseScale: { value: SIM.noiseScale },
        uNoiseDrift: { value: SIM.noiseDrift },
        uWind: { value: wind },
        uAdvect: { value: advect },
      },
    });
    const updateQuad = new THREE.Mesh(fullscreenTriangle, updateMaterial);
    updateQuad.frustumCulled = false;

    /* ─── (B) spawn pass: writing newborns straight into the textures ────────────────── */

    /* Each newborn is a 1-pixel point drawn into the state target, aimed at one texel. Which
       texel? A RING BUFFER: a cursor that walks 0 … COUNT-1 and wraps. Nobody searches for a
       dead particle; as long as  emission rate × longest lifetime ≤ COUNT  the slot the cursor
       reaches has already died. All of a frame's births go into one small dynamic vertex
       buffer and are written with a single draw call. */
    const MAX_SPAWN = Math.ceil((COUNT / SIM.lifeMax) * MAX_DT * 1.25); // most births one (longest) frame can need
    const spawnPos = new Float32Array(MAX_SPAWN * 3); // where it is born (world space)
    const spawnVel = new Float32Array(MAX_SPAWN * 4); // velocity.xyz + packed birth facts
    const spawnSlot = new Float32Array(MAX_SPAWN); // which texel (0 … COUNT-1) it is written to

    const spawnGeometry = new THREE.BufferGeometry();
    spawnGeometry.setAttribute("position", new THREE.BufferAttribute(spawnPos, 3).setUsage(THREE.DynamicDrawUsage));
    spawnGeometry.setAttribute("aVel", new THREE.BufferAttribute(spawnVel, 4).setUsage(THREE.DynamicDrawUsage));
    spawnGeometry.setAttribute("aSlot", new THREE.BufferAttribute(spawnSlot, 1).setUsage(THREE.DynamicDrawUsage));

    const spawnMaterial = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: spawnVertexShader,
      fragmentShader: spawnFragmentShader,
      blending: THREE.NoBlending,
      depthTest: false,
      depthWrite: false,
      uniforms: { uSize: { value: SIZE } },
    });
    const spawnPoints = new THREE.Points(spawnGeometry, spawnMaterial);
    spawnPoints.frustumCulled = false;

    let slotCursor = 0; // ring-buffer write head
    let spawnDebt = 0; // fractional births carried between frames

    /** Decide this frame's births on the CPU. Returns how many were queued. */
    const queueSpawns = (dt: number, charge: number) => {
      // Emission is a RATE, not "N per frame", so the stream has the same density at any
      // refresh rate; the fractional remainder is carried over. It is sized to the ring
      // buffer, and it is the same whether or not the phoenix is ignited.
      const rate = (COUNT / SIM.lifeMax) * SIM.fill;
      spawnDebt += rate * dt;
      const n = Math.min(Math.floor(spawnDebt), MAX_SPAWN);
      spawnDebt = Math.min(spawnDebt - n, 1);
      const invDt = 1 / dt;

      for (let i = 0; i < n; i++) {
        // Pick an emitter by weight. An emitter is a SEGMENT between a point and its mate;
        // `g` picks where along it, so sparks come off whole feathers and edges.
        const e = emitters.table[(Math.random() * emitters.table.length) | 0];
        const a = emitters.point[e] * 3, b = emitters.mate[e] * 3, g = Math.random() ** 3; // cubed: crowd toward the point itself
        const nowX = cur[a] + (cur[b] - cur[a]) * g, nowY = cur[a + 1] + (cur[b + 1] - cur[a + 1]) * g, nowZ = cur[a + 2] + (cur[b + 2] - cur[a + 2]) * g;
        const oldX = prev[a] + (prev[b] - prev[a]) * g, oldY = prev[a + 1] + (prev[b + 1] - prev[a + 1]) * g, oldZ = prev[a + 2] + (prev[b + 2] - prev[a + 2]) * g;

        // SUB-FRAME INTERPOLATION: pretend each particle was born at a random instant f
        // within the frame, so a fast wingtip leaves a smooth arc instead of a dotted one
        const f = Math.random();
        let x = oldX + (nowX - oldX) * f, y = oldY + (nowY - oldY) * f, z = oldZ + (nowZ - oldZ) * f;

        // VELOCITY INHERITANCE: a newborn keeps a share of how far its emitter moved this
        // frame, so a down-beating wing flings its sparks in an arc, plus a random puff.
        const u = Math.random() * 2 - 1, phi = Math.random() * Math.PI * 2, s = Math.sqrt(1 - u * u);
        const keep = SIM.inherit * (0.7 + 0.3 * Math.random()) * invDt;
        const puff = SIM.spread * Math.random(); // in a uniformly random direction
        // One more push ALONG the emitter, off the end of the feather or ribbon it sits on, so
        // the fire continues the shape it came from
        const lx = cur[a] - cur[b], ly = cur[a + 1] - cur[b + 1], lz = cur[a + 2] - cur[b + 2];
        const shed = (SIM.shed * (0.5 + 0.5 * Math.random())) / (Math.hypot(lx, ly, lz) || 1);
        const vx = (nowX - oldX) * keep + s * Math.cos(phi) * puff + lx * shed;
        const vy = (nowY - oldY) * keep + s * Math.sin(phi) * puff + ly * shed;
        const vz = (nowZ - oldZ) * keep + u * puff + lz * shed;

        // …and since it was born (1-f) of a frame ago, it has already flown for that long
        const head = (1 - f) * dt;
        x += vx * head;
        y += vy * head;
        z += vz * head;

        spawnPos[i * 3] = x;
        spawnPos[i * 3 + 1] = y;
        spawnPos[i * 3 + 2] = z;
        spawnVel[i * 4] = vx;
        spawnVel[i * 4 + 1] = vy;
        spawnVel[i * 4 + 2] = vz;
        // The spare channel packs three birth facts into one whole number:
        //     bit 10       (× 1024)  is it a flame?
        //     bits 4 – 9   (× 16)    the TONE of the spot it left, in 64 steps: its colour for life
        //     bits 0 – 3             how charged the phoenix was, in 16 steps
        // Whole numbers up to 2048 survive even a 16-bit float texture unchanged.
        const born = tone[emitters.point[e]] + (tone[emitters.mate[e]] - tone[emitters.point[e]]) * g;
        spawnVel[i * 4 + 3] = (Math.random() < emitters.brief[e] ? 1024 : 0) + Math.round(born * 63) * 16 + Math.round(charge * 15);
        spawnSlot[i] = (slotCursor + i) % COUNT; // wrap per particle: the batch may straddle the end
      }
      slotCursor = (slotCursor + n) % COUNT;

      if (n > 0) {
        spawnGeometry.attributes.position.needsUpdate = true;
        spawnGeometry.attributes.aVel.needsUpdate = true;
        spawnGeometry.attributes.aSlot.needsUpdate = true;
        spawnGeometry.setDrawRange(0, n); // only the first n vertices are real this frame
      }
      return n;
    };

    /** Run passes (A) and (B), then swap the ping-pong targets. */
    const simulate = (dt: number, time: number, spawnCount: number) => {
      const previousTarget = renderer.getRenderTarget();
      const previousAutoClear = renderer.autoClear;
      // autoClear must be off: the spawn pass draws ON TOP of what the update pass just wrote
      renderer.autoClear = false;
      renderer.setRenderTarget(stateWrite);

      updateMaterial.uniforms.uPos.value = stateRead.textures[0];
      updateMaterial.uniforms.uVel.value = stateRead.textures[1];
      updateMaterial.uniforms.uDt.value = dt;
      updateMaterial.uniforms.uTime.value = time;
      renderer.render(updateQuad, simCamera);

      if (spawnCount > 0) renderer.render(spawnPoints, simCamera);

      renderer.setRenderTarget(previousTarget);
      renderer.autoClear = previousAutoClear;
      [stateRead, stateWrite] = [stateWrite, stateRead];
    };

    /* ─── (C) draw pass: instanced, camera-facing, velocity-stretched sprites ────────── */

    /* Instanced quads rather than gl.POINTS: points have a driver-dependent maximum size, pop
       when their centre leaves the screen and can't be stretched into streaks. */
    const drawGeometry = new THREE.InstancedBufferGeometry();
    drawGeometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array([-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0]), 3));
    drawGeometry.setIndex([0, 1, 2, 0, 2, 3]);
    {
      const refs = new Float32Array(COUNT * 2);
      const seeds = new Float32Array(COUNT * 3);
      for (let i = 0; i < COUNT; i++) {
        refs[i * 2] = i % SIZE;
        refs[i * 2 + 1] = Math.floor(i / SIZE);
        seeds[i * 3] = Math.random();
        seeds[i * 3 + 1] = Math.random();
        seeds[i * 3 + 2] = Math.random();
      }
      drawGeometry.setAttribute("aRef", new THREE.InstancedBufferAttribute(refs, 2));
      drawGeometry.setAttribute("aSeed", new THREE.InstancedBufferAttribute(seeds, 3));
      drawGeometry.instanceCount = COUNT;
    }

    // Additive blending is what glowing things do (dense regions burn toward white on their
    // own), and it is order-independent: particles that only exist on the GPU can't be sorted.
    const drawMaterial = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: sparksVertexShader,
      fragmentShader: sparksFragmentShader,
      uniforms: {
        uPos: { value: null },
        uVel: { value: null },
        uTime: { value: 0 },
        uSize: { value: LOOK.particleSize },
        uShutter: { value: LOOK.shutter },
        uGain: { value: LOOK.gain },
        uPixelsPerUnit: { value: 1 }, // set on resize: screen pixels per world unit at distance 1
        uRamp: { value: toVectors(PALETTE.ramp) },
        uFlare: { value: flare },
      },
      ...additive,
    });
    const particles = new THREE.Mesh(drawGeometry, drawMaterial);
    // three.js culls by the `position` attribute, which is one tiny quad at the origin; the
    // real positions are in a texture it cannot see
    particles.frustumCulled = false;
    scene.add(particles);

    /* ─── post: HDR, bloom, tone mapping, vignette + dither ──────────────────────────── */

    // scene → 16-bit HDR target → bloom (with a real threshold) → ACES + sRGB → grade → canvas.
    // No MSAA: the sprites are soft by construction and the lines anti-alias themselves.
    const composer = new EffectComposer(renderer);
    composer.setPixelRatio(1); // it is handed real device-pixel sizes (see resize)
    const renderPass = new RenderPass(scene, camera);
    const bloomPass = new UnrealBloomPass(new THREE.Vector2(1, 1), LOOK.bloomStrength, LOOK.bloomRadius, LOOK.bloomThreshold);
    const outputPass = new OutputPass();
    const gradePass = new ShaderPass({
      uniforms: { tDiffuse: { value: null } },
      vertexShader: gradeVertexShader,
      fragmentShader: gradeFragmentShader,
    });
    composer.addPass(renderPass);
    composer.addPass(bloomPass);
    composer.addPass(outputPass);
    composer.addPass(gradePass);

    /* ─── input: hold to ignite ──────────────────────────────────────────────────────── */

    // The handlers only RECORD that something is held; the frame loop eases that into the
    // `charge` value, which changes colour and light and nothing else.
    const pointer = { id: null as number | null, down: false }; // the pointer doing the holding (extra fingers are ignored)
    let keyHeld = false;

    const handlePointerDown = (e: PointerEvent) => {
      if (pointer.id !== null || (e.pointerType === "mouse" && e.button !== 0)) return;
      pointer.id = e.pointerId;
      pointer.down = true;
      // Capture: keep this pointer's events even if it slides off the canvas, so a hold is
      // never left stuck
      canvas.setPointerCapture(e.pointerId);
    };
    const handlePointerUp = (e: PointerEvent) => {
      if (e.pointerId !== pointer.id) return;
      pointer.id = null;
      pointer.down = false;
    };
    const handleContextMenu = (e: Event) => e.preventDefault(); // a long press is a hold, not a menu

    // Space is the keyboard's press-and-hold. A browser's own meaning for Space is "click the
    // focused button" (and a button keeps focus after a mouse click), so it is cancelled on
    // keydown AND keyup: browsers differ on which one fires the click.
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.code !== "Space" || e.metaKey || e.ctrlKey || e.altKey || isTyping(e.target)) return;
      e.preventDefault();
      keyHeld = true;
    };
    const handleKeyUp = (e: KeyboardEvent) => {
      if (e.code !== "Space") return;
      keyHeld = false;
      if (!isTyping(e.target)) e.preventDefault();
    };
    const handleBlur = () => {
      keyHeld = false;
    };

    canvas.addEventListener("pointerdown", handlePointerDown);
    canvas.addEventListener("pointerup", handlePointerUp);
    canvas.addEventListener("pointercancel", handlePointerUp); // e.g. the OS takes over the touch
    canvas.addEventListener("contextmenu", handleContextMenu);
    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("keyup", handleKeyUp);
    window.addEventListener("blur", handleBlur);

    /* ─── step ───────────────────────────────────────────────────────────────────────── */

    let simTime = 0; // seconds of SIMULATED time
    let charge = 0; // 0 → 1, eased "ignited" amount: it drives colour only, never motion
    let primed = false; // false until every point has a valid previous position (reset when the layout changes)

    // `phase` is ACCUMULATED (phase += speed·dt) rather than speed·time, so the tempo can
    // change mid-stroke (the glide) without the wings jumping
    const flight = { phase: 0.6, x: 0, y: 0, vx: 0, vy: 0, bank: 0, climb: 0 };
    const focus = new THREE.Vector3();

    /** Move and pose the phoenix. Safe with dt = 0, to re-pose it without advancing time. */
    const fly = (dt: number) => {
      // Tempo and depth of the wing-beat. Every so often the bird stops beating and soars for
      // a few seconds (`glide`). `charge` is deliberately absent: igniting changes nothing
      // about how it moves.
      const glide = smoothstep(Math.sin(simTime * 0.21 + 4.0), 0.6, 0.95);
      flight.phase += Math.PI * 2 * FLIGHT.beat * (1 - 0.5 * glide) * dt;
      const depth = 1 - 0.88 * glide; // 1 = a normal beat; nearly 0 = wings held out

      // Its own flight path: a slow drift around a home spot, on a Lissajous-like curve. The
      // drift is as wide as the spare room on screen: generous sideways on a wide screen,
      // slight vertically, because the wing-beat already uses nearly the full height.
      const ax = clamp(view.halfW - 2.3, 0.06, 0.8), ay = clamp(view.halfH - 2.52, 0.06, 0.35);
      const wantX = view.homeX + ax * (0.75 * Math.sin(simTime * 0.37) + 0.25 * Math.sin(simTime * 0.91 + 1.7));
      const wantY = view.homeY + ay * (0.7 * Math.sin(simTime * 0.47 + 0.6) + 0.3 * Math.sin(simTime * 0.83));
      if (!primed) {
        flight.x = wantX;
        flight.y = wantY;
      }
      const beforeX = flight.x, beforeY = flight.y;
      flight.x = damp(flight.x, wantX, 3.0, dt);
      flight.y = damp(flight.y, wantY, 3.0, dt);
      if (dt > 0) {
        flight.vx = damp(flight.vx, (flight.x - beforeX) / dt, 6, dt);
        flight.vy = damp(flight.vy, (flight.y - beforeY) / dt, 6, dt);
      }

      // Attitude follows its own motion: it rolls a little into sideways drift, pitches with
      // climb, and rocks slowly on the air
      flight.bank = damp(flight.bank, clamp(-flight.vx * 0.9, -0.3, 0.3) + 0.07 * Math.sin(simTime * 0.47) + 0.03 * Math.sin(simTime * 1.13 + 2.0), 4, dt);
      flight.climb = damp(flight.climb, clamp(flight.vy * 0.5, -0.2, 0.2), 3, dt);

      // The body reacts to its own wings: it rises as they push down and nods a little
      bird.position.set(flight.x, flight.y - 0.05 * depth * Math.sin(flight.phase - 1.0), 0);
      bird.rotation.set(
        -(view.pitch + flight.climb + 0.03 * depth * Math.sin(flight.phase - 0.4)), // pitch: positive view.pitch = nose up
        view.yaw + 0.06 * Math.sin(simTime * 0.29 + 1.0), // heading, wavering slightly
        FLIGHT.tilt + flight.bank, // roll: the standing tilt, plus a little more into its drift
        "YXZ",
      );
      bird.scale.setScalar(view.scale);
      bird.updateMatrix();

      // The phoenix flies in place; what moves is the AIR, streaming back along its heading.
      // That wind carries embers away into a wake, and the tail ribbons trail in it.
      const cosPitch = Math.cos(view.pitch);
      wind.set(-Math.sin(view.yaw) * cosPitch, -Math.sin(view.pitch), -Math.cos(view.yaw) * cosPitch).multiplyScalar(FLIGHT.airspeed * view.wake);
      advect.addScaledVector(wind, dt);

      // Pose every surface, remembering where every point was
      prev.set(cur);
      phoenix.pose(dt, flight.phase, FLIGHT.amplitude * depth, glide, simTime, !primed, view.scale, wind, camera.position);
      if (!primed) prev.set(cur); // no usable history (first frame, or the layout just changed): no velocity
      primed = true;
      uploadLines();

      // Where "the middle of the bird" is in depth, for the lines' depth cue
      focus.copy(bird.position).applyMatrix4(camera.matrixWorldInverse);
      lineMaterial.uniforms.uFocus.value.set(focus.z, 2.0 * view.scale);

      // Ignited: the drawing's extremities burn toward the flare colour and the glow opens up
      lineMaterial.uniforms.uCharge.value = charge;
      lineMaterial.uniforms.uTime.value = simTime;
      bloomPass.strength = LOOK.bloomStrength * (1 + 0.3 * charge);
    };

    /** Advance the whole world by dt seconds. */
    const step = (dt: number) => {
      simTime += dt;
      const pressing = pointer.down || keyHeld;
      charge = damp(charge, pressing ? 1 : 0, pressing ? CHARGE_ATTACK : CHARGE_RELEASE, dt);
      fly(dt);
      simulate(dt, simTime, queueSpawns(dt, charge));
    };

    /* ─── resize ─────────────────────────────────────────────────────────────────────── */

    const bufferSize = new THREE.Vector2();
    const resize = (width: number, height: number) => {
      const w = Math.max(width, 1), h = Math.max(height, 1);
      const dpr = renderer.getPixelRatio();
      renderer.getDrawingBufferSize(bufferSize);
      composer.setSize(bufferSize.x, bufferSize.y);

      // If the screen's shape changed the staging, the phoenix has in effect been teleported:
      // new size, new heading, new home. Left alone, that jump would be read as an enormous
      // velocity (sparks flung across the screen) and would knot the tail's lagging joints.
      // Dropping `primed` makes the next pose start from a clean slate.
      if (fitCamera(w / h)) primed = false;
      // Pixels per world unit at distance 1, for the sprites' minimum-size clamp
      drawMaterial.uniforms.uPixelsPerUnit.value = bufferSize.y / (2 * Math.tan(degToRad(camera.fov / 2)));
      // A phone shows the same world through a much smaller window, where full-size sprites
      // read as coarse blobs: shrink them gently with the viewport's short side
      const fine = clamp(Math.sqrt(Math.min(w, h) / 900), 0.7, 1.1);
      drawMaterial.uniforms.uSize.value = LOOK.particleSize * fine;
      // The lines are sized in device pixels for the same reason: one hairline weight everywhere
      lineMaterial.uniforms.uViewport.value.set(bufferSize.x, bufferSize.y);
      lineMaterial.uniforms.uHalfWidth.value = 0.55 * dpr * fine;
    };
    resize(window.innerWidth, window.innerHeight);

    /* ─── reduced motion ─────────────────────────────────────────────────────────────── */

    // As with the other sketches, prefers-reduced-motion keeps a still frame, redrawn only
    // on resize. It is fast-forwarded first, so the still shows the finished effect.
    const reducedMotion = window.matchMedia(reducedMotionQuery);
    let still = reducedMotion.matches;
    let stillDrawn = false;
    let lastFrame: number | null = null;
    const handleReducedMotion = (e: MediaQueryListEvent) => {
      still = e.matches;
      stillDrawn = false;
      lastFrame = null; // forget the gap, so resuming doesn't produce a jump
    };
    reducedMotion.addEventListener("change", handleReducedMotion);
    if (still) for (let i = 0; i < REDUCED_MOTION_WARM * 60; i++) step(1 / 60);

    return {
      update(now) {
        if (still) {
          if (!primed) fly(0); // re-pose in place after a layout change
          return;
        }
        // Real elapsed time, clamped, so a stall slows the simulation instead of teleporting it
        const dt = lastFrame === null ? 0 : Math.min(Math.max((now - lastFrame) / 1000, 0), MAX_DT);
        lastFrame = now;
        if (dt > 0) step(dt);
      },
      render() {
        // An undrawn frame keeps the canvas as it was, so a still costs nothing until resized
        if (still && stillDrawn) return;
        drawMaterial.uniforms.uPos.value = stateRead.textures[0];
        drawMaterial.uniforms.uVel.value = stateRead.textures[1];
        drawMaterial.uniforms.uTime.value = simTime;
        composer.render();
        stillDrawn = still;
      },
      resize(width, height) {
        resize(width, height);
        stillDrawn = false; // resizing clears the canvas
      },
      dispose() {
        canvas.removeEventListener("pointerdown", handlePointerDown);
        canvas.removeEventListener("pointerup", handlePointerUp);
        canvas.removeEventListener("pointercancel", handlePointerUp);
        canvas.removeEventListener("contextmenu", handleContextMenu);
        window.removeEventListener("keydown", handleKeyDown);
        window.removeEventListener("keyup", handleKeyUp);
        window.removeEventListener("blur", handleBlur);
        reducedMotion.removeEventListener("change", handleReducedMotion);

        stateRead.dispose();
        stateWrite.dispose();
        [renderPass, bloomPass, outputPass, gradePass].forEach((pass) => pass.dispose());
        composer.dispose();
        [lineMaterial, updateMaterial, spawnMaterial, drawMaterial].forEach((material) => material.dispose());
        [lineGeometry, fullscreenTriangle, spawnGeometry, drawGeometry].forEach((geometry) => geometry.dispose());
        scene.clear();
      },
    };
  }, { antialias: false, depth: false, stencil: false, powerPreference: "high-performance" });

  return <div ref={mountRef} className="absolute inset-0" />;
};

export default Phoenix;
