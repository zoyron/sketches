import * as THREE from "three";

/* THE PHOENIX: smooth surfaces, sampled by lines.

   Particles need somewhere to come from, and an emitter is just "a point that something
   moves": difference its position against last frame and you have its velocity. Here nothing
   is loaded. The creature is a handful of smooth parametric SURFACES (two wings, a body, a few
   tail ribbons), and each surface is only ever SAMPLED: a grid of points whose positions come
   from formulas each frame. The same points do three jobs:
     · neighbours along a surface are joined into hair-thin LINES, the way an engraver or a
       technical drawing shows a form by ruling evenly spaced lines across it,
     · pairs of them are EMITTERS (a spark is born somewhere on the segment between the two),
     · this frame's and last frame's positions give every emitter its VELOCITY.

   Why it reads as clean rather than hand-drawn: every line is an iso-line of one smooth
   function, so neighbouring lines can never disagree; they are evenly spaced; they all have
   the same hairline weight; and nothing is drawn that is not part of a surface. Depth and
   colour (not thickness) carry the form.

   The bird is modelled in its own space: +X is its right wing, +Y its back, +Z the way it is
   flying. One matrix (`transform.matrix`) then places it in the world. */

const { lerp, smoothstep, clamp } = THREE.MathUtils;

const WING = { joints: 40, chord: 6, length: 1.9, fan: 1.3, blades: 5 };
const BODY = { rings: 30, meridians: 12 };
const CREST = { joints: 12, length: 0.38 };
const TAIL = {
  joints: 36,
  // splay: radians off the centre line · width: half-width at its broadest · lines: flow
  // lines ruled across it · twist: how far it turns about its own length, root to tip
  ribbons: [
    { splay: 0.0, length: 2.9, width: 0.15, lines: 5, twist: 1.1, phase: 0.0 },
    { splay: 0.36, length: 2.4, width: 0.115, lines: 5, twist: -0.9, phase: 1.9 },
    { splay: -0.36, length: 2.4, width: 0.115, lines: 5, twist: 0.9, phase: 3.7 },
    { splay: 0.74, length: 1.5, width: 0.05, lines: 3, twist: 0.7, phase: 5.2 },
    { splay: -0.74, length: 1.5, width: 0.05, lines: 3, twist: -0.7, phase: 0.8 },
  ],
};

// u = 0 at the base of the tail … 1 at the tip of the beak
const BODY_RADIUS: [number, number][] = [
  [0, 0.026], [0.14, 0.084], [0.36, 0.15], [0.52, 0.152], [0.66, 0.108],
  [0.765, 0.074], [0.85, 0.079], [0.91, 0.058], [1, 0],
];

// Size of the table that picks an emitter by weight in one array read
const EMIT_TABLE_SIZE = 4096;

/** What the wing-beat needs from the flight constants. */
export interface StrokeParams {
  amplitude: number; // radians the wingtip swings either side of level
  lag: number; // radians of phase by which the wingtip trails the shoulder
  power: number; // how unevenly a beat's time is split between down and up
  dwell: number; // how much the wing lingers at the top and bottom of the stroke
}

interface Wing {
  side: number;
  spine: number;
  feather: number;
  firstBlade: number;
  at: (i: number, k: number) => number;
}

interface Ribbon {
  splay: number;
  length: number;
  width: number;
  lines: number;
  twist: number;
  phase: number;
  centre: number;
  sides: number;
  at: (i: number, j: number) => number;
}

// Body, neck, head and beak are ONE surface of revolution: a gently arched centre line and a
// radius that swells for the chest, eases through the neck with barely a waist, and runs out
// in a straight taper to the beak (a wedge). The radius is a spline through a few knots,
// which is what keeps the silhouette a single sleek curve instead of a string of bumps.
function spline(knots: [number, number][], u: number) {
  // 1D Catmull-Rom through [u, value] knots
  let i = 0;
  while (i < knots.length - 2 && u > knots[i + 1][0]) i++;
  const [u1, v1] = knots[i], [u2, v2] = knots[i + 1];
  const [u0, v0] = knots[Math.max(i - 1, 0)], [u3, v3] = knots[Math.min(i + 2, knots.length - 1)];
  const t = clamp((u - u1) / (u2 - u1), 0, 1), span = u2 - u1;
  const m1 = i > 0 ? ((v2 - v0) / (u2 - u0)) * span : v2 - v1;
  const m2 = i < knots.length - 2 ? ((v3 - v1) / (u3 - u1)) * span : v2 - v1;
  const t2 = t * t, t3 = t2 * t;
  return (2 * t3 - 3 * t2 + 1) * v1 + (t3 - 2 * t2 + t) * m1 + (3 * t2 - 2 * t3) * v2 + (t3 - t2) * m2;
}
const bodyRadius = (u: number) => Math.max(spline(BODY_RADIUS, u), 0);
const bodyAxisY = (u: number) => 0.03 * Math.sin(Math.PI * u) + 0.04 * smoothstep(u, 0.6, 0.86) - 0.035 * smoothstep(u, 0.88, 1);
const bodyAxisZ = (u: number) => lerp(-0.46, 0.74, u);

/* COLOUR IS A COORDINATE. Rather than one flat colour, every point carries a single number,
   its `tone`: 0 at the heart of the bird (body, wing roots, base of the tail) rising to 1 at
   its extremities (leading edges, fingertips, tail tips). The palette is a ramp indexed by
   that number, so the whole creature shades from deep to pale along its own anatomy, and
   swapping palettes recolours it without touching any geometry. Sparks inherit the tone of
   the spot they were shed from, which is why the fire matches the feathers it came off. */
const wingTone = (s: number, c: number) => clamp(0.08 + 0.72 * s ** 1.15 + 0.4 * (1 - c) ** 2.5 * (1 - 0.5 * s), 0, 0.94);

// 0 at both ends of a tail ribbon, 1 at its broadest
const ribbonWidth = (a: number) => Math.sin(Math.PI * a ** 0.6) ** 1.1;

// How squarely a surface faces the camera: 1 = face-on … 0.06 = edge-on
const facingOf = (dot: number, distance: number) => lerp(0.06, 1, smoothstep(Math.abs(dot) / (distance || 1), 0, 0.7));

const put = (array: Float32Array, index: number, x: number, y: number, z: number) => {
  array[index * 3] = x;
  array[index * 3 + 1] = y;
  array[index * 3 + 2] = z;
};

export type Phoenix = ReturnType<typeof createPhoenix>;

/** Builds the phoenix's points, lines and emitters once; `pose()` then moves it every frame. */
export function createPhoenix(stroke: StrokeParams) {
  const transform = new THREE.Object3D(); // carries the bird's matrix only; nothing is parented to it

  // ── topology: decide WHICH points exist and how they pair up (positions come later) ─────
  let pointCount = 0;
  const toneList: number[] = []; // per point: where it sits on the palette, 0 = deepest … 1 = palest
  const takePoints = (n: number) => {
    const first = pointCount;
    pointCount += n;
    for (let i = 0; i < n; i++) toneList.push(0);
    return first;
  };
  const lineList: number[] = []; // flat list of: pointA, pointB, glowA, glowB
  const emitterList: number[] = []; // flat list of: point, mate, weight, brief
  const line = (a: number, b: number, glowA: number, glowB = glowA) => lineList.push(a, b, glowA, glowB);
  // `brief` (0…1) is the chance that a spark from this emitter is a short-lived FLAME rather
  // than a long-lived EMBER. See "two kinds of spark" below.
  const emitter = (point: number, mate: number, weight: number, brief = 0) => emitterList.push(point, mate, weight, brief);

  const body = { first: takePoints((BODY.rings + 1) * BODY.meridians) };
  for (let r = 0; r <= BODY.rings; r++) {
    const u = r / BODY.rings;
    // Lines ruled along a surface of revolution crowd together where it narrows. Dimming
    // each by the local radius keeps the beak and the tail root from burning out.
    const glow = (v: number) => 0.4 * clamp(bodyRadius(v) / 0.075, 0.12, 1);
    for (let m = 0; m < BODY.meridians; m++) {
      const a = body.first + r * BODY.meridians + m;
      toneList[a] = 0.1 - 0.07 * smoothstep(u, 0, 0.45) + 0.62 * smoothstep(u, 0.7, 1) ** 1.6; // deepest at the chest, gilded beak
      if (r < BODY.rings) {
        line(a, a + BODY.meridians, glow(u), glow(u + 1 / BODY.rings));
        emitter(a, a + BODY.meridians, 6.5 / (BODY.rings * BODY.meridians), 1); // a faint smoulder over the whole body
      }
    }
  }

  // One crest: a single line swept back from the crown.
  const crest = takePoints(CREST.joints + 1);
  for (let k = 0; k <= CREST.joints; k++) {
    const t = k / CREST.joints;
    toneList[crest + k] = lerp(0.5, 1, t);
    if (k > 0) line(crest + k - 1, crest + k, lerp(0.75, 0.12, (k - 1) / CREST.joints), lerp(0.75, 0.12, t));
  }
  emitter(crest + CREST.joints, crest + CREST.joints - 1, 0.3, 1);

  /* A WING IS A SURFACE with two coordinates: s along the span (0 shoulder … 1 tip) and c
     along the chord (0 leading edge … 1 trailing edge). It is sampled at `joints` × `chord`
     points and ruled with
       · the leading edge (c = 0): the brightest line on the bird,
       · one flow line per joint running back along the chord, which is the feather direction,
       · two span-wise lines (mid-chord and trailing edge) that tie the flow lines together
         into a surface. They stop where the hand begins…
       · …because the outermost feathers are not a surface: they are separate PRIMARIES. The
         last `blades` × 3 flow lines are grouped in threes, each three drawn as one slender
         blade (a shaft and its two edges, meeting at the tip), with open slots between.
     Emission is weighted by s², so the wingtips, which move fastest and throw sparks
     furthest, shed most. */
  function wingTopology(side: number): Wing {
    const n = WING.joints, nc = WING.chord, firstBlade = n - WING.blades * 3;
    const spine = takePoints(n + 1), feather = takePoints(n * nc);
    // the point at joint i (1…n), chord step k (0 = on the leading edge … nc = trailing end)
    const at = (i: number, k: number) => (k === 0 ? spine + i : feather + (i - 1) * nc + (k - 1));
    const wing = { side, spine, feather, firstBlade, at };
    toneList[spine] = wingTone(0, 0);

    for (let i = 1; i <= n; i++) {
      const s = i / n;
      const inBlade = i > firstBlade, within = inBlade ? ((i - firstBlade - 1) % 3) - 1 : 0; // −1, 0, +1 inside a blade
      const centre = i - within, sBlade = centre / n; // a blade takes its place on the wing from its shaft
      toneList[spine + i] = wingTone(s, 0);
      line(spine + i - 1, spine + i, 0.74); // leading edge

      for (let k = 1; k <= nc; k++) {
        const c = k / nc, c0 = (k - 1) / nc;
        toneList[at(i, k)] = wingTone(inBlade ? sBlade : s, c);
        // A flow line starts on the leading edge. A blade's two edges start at its shaft's root.
        const from = k === 1 ? spine + centre : at(i, k - 1);
        // Brightness runs down along the chord. A blade's edges also start faint, because at
        // its root three lines and the leading edge all pass through the same few pixels.
        const glow = (v: number) =>
          within === 0 ? lerp(inBlade ? 0.5 : 0.58, 0.2, v ** 0.8) : lerp(0.36, 0.16, v) * smoothstep(v, -0.1, 0.3);
        line(from, at(i, k), glow(c0), glow(c));
      }
      if (i > 1 && i <= firstBlade) {
        // span-wise lines, inner wing only, dissolving as the surface gives way to separate feathers
        const fade = (v: number) => 1 - smoothstep(v, 0.3, firstBlade / n);
        line(at(i - 1, nc / 2), at(i, nc / 2), 0.2 * fade(s - 1 / n), 0.2 * fade(s));
        line(at(i - 1, nc), at(i, nc), 0.3 * fade(s - 1 / n), 0.3 * fade(s));
      }

      // Two kinds of spark. Over most of the wing they are FLAMES: short-lived, so they
      // lick off the feathers as a burning fringe and are gone. Only toward the fingertips
      // (and all along the tail) are they EMBERS that live long enough to trail far behind.
      // If every spark were long-lived, the whole trailing edge would pour out one unbroken
      // sheet and the wing would disappear behind a curtain of its own embers.
      const brief = 1 - smoothstep(s, 0.8, 1), share = 24 / n; // `share` keeps the wing's total output independent of how finely it is ruled
      emitter(spine + i, spine + i - 1, (0.05 + 0.7 * s * s) * share, brief); // along the leading edge
      emitter(at(i, nc), at(i, nc / 2), (0.25 + 2.1 * s * s) * share, brief); // along the outer half of each flow line
    }
    return wing;
  }
  const wings = [wingTopology(1), wingTopology(-1)];

  // Everything up to here is posed in the bird's own space and carried by its matrix.
  // The tail is different: it is simulated directly in world space so it can LAG (see below).
  const rigidCount = pointCount;

  /* A TAIL RIBBON is a surface too: a centre line (a chain of joints) and a width that opens
     from nothing at the root, is broadest about a third of the way along, and closes to a fine
     point. It is ruled with `lines` flow lines spread evenly across that width. */
  const tail: Ribbon[] = TAIL.ribbons.map((def) => {
    const n = TAIL.joints, mid = (def.lines - 1) / 2;
    const centre = takePoints(n + 1), sides = takePoints(n * (def.lines - 1));
    // the point on flow line j (0 … lines−1) at joint i (1…n); the middle line is the chain itself
    const at = (i: number, j: number) => (j === mid ? centre + i : sides + (i - 1) * (def.lines - 1) + (j < mid ? j : j - 1));
    toneList[centre] = 0.08;
    for (let i = 1; i <= n; i++) {
      const a = i / n, a0 = (i - 1) / n;
      for (let j = 0; j < def.lines; j++) {
        const edge = Math.abs(j - mid) / mid; // 0 on the centre line … 1 on an edge
        toneList[at(i, j)] = clamp(0.08 + 0.95 * a ** 1.15 + 0.06 * edge, 0, 1);
        // Off-centre lines fade in as the ribbon opens and out as it closes, so the root and
        // the tip (where all the lines run together) are no brighter than the middle.
        const glow = (v: number) =>
          edge === 0 ? lerp(0.78, 0.5, v) : lerp(0.34, 0.46, edge) * smoothstep(ribbonWidth(v), 0.04, 0.5);
        line(i === 1 ? centre : at(i - 1, j), at(i, j), glow(a0), glow(a));
      }
      emitter(centre + i, centre + i - 1, (0.05 + 0.7 * a * a) * (def.length / 2.9));
      if (def.lines >= 5 && a > 0.4) {
        // the broad ribbons shed from their edges too
        emitter(at(i, 0), centre + i, 0.3 * a * a);
        emitter(at(i, def.lines - 1), centre + i, 0.3 * a * a);
      }
    }
    return { ...def, centre, sides, at };
  });

  const local = new Float32Array(rigidCount * 3); // bird-space positions of the rigid points
  const cur = new Float32Array(pointCount * 3); // world positions, this frame
  const prev = new Float32Array(pointCount * 3); // world positions, last frame
  const tone = Float32Array.from(toneList);
  // How squarely each point's surface faces the camera this frame: 1 = face-on … 0 = edge-on.
  // (Why this matters is explained where the lines are drawn.)
  const facing = new Float32Array(pointCount).fill(1);
  const eye = new THREE.Vector3(); // the camera, in the bird's own space

  // ── emitters: weighted choice in O(1) ──────────────────────────────────────────────────
  // Every birth has to pick an emitter in proportion to its weight. Rather than walk a
  // cumulative sum hundreds of times per frame, lay the emitters out once along a 4096-slot
  // table, each taking a share of slots equal to its share of the total weight. Picking one
  // is then a single random array read.
  const emitterCount = emitterList.length / 4;
  const emitPoint = new Uint16Array(emitterCount);
  const emitMate = new Uint16Array(emitterCount);
  const emitBrief = new Float32Array(emitterCount);
  const emitTable = new Uint16Array(EMIT_TABLE_SIZE);
  {
    let total = 0;
    for (let e = 0; e < emitterCount; e++) {
      emitPoint[e] = emitterList[e * 4];
      emitMate[e] = emitterList[e * 4 + 1];
      emitBrief[e] = emitterList[e * 4 + 3];
      total += emitterList[e * 4 + 2];
    }
    let e = 0, upTo = emitterList[2];
    for (let k = 0; k < emitTable.length; k++) {
      const mark = ((k + 0.5) / emitTable.length) * total;
      while (upTo < mark && e < emitterCount - 1) upTo += emitterList[++e * 4 + 2];
      emitTable[k] = e;
    }
  }

  // ── lines: which points each segment joins, and how it is painted ──────────────────────
  const lineCount = lineList.length / 4;
  const linePointA = new Uint16Array(lineCount), linePointB = new Uint16Array(lineCount);
  const linePaint = new Float32Array(lineCount * 4); // toneA, glowA, toneB, glowB
  for (let l = 0; l < lineCount; l++) {
    linePointA[l] = lineList[l * 4];
    linePointB[l] = lineList[l * 4 + 1];
    linePaint[l * 4] = tone[linePointA[l]];
    linePaint[l * 4 + 1] = lineList[l * 4 + 2];
    linePaint[l * 4 + 2] = tone[linePointB[l]];
    linePaint[l * 4 + 3] = lineList[l * 4 + 3];
  }

  // ── posing ─────────────────────────────────────────────────────────────────────────────

  // The body never changes shape, so it is posed once. Its centre line lies in the bird's
  // mirror plane (x = 0), so a frame around it is easy: one axis is +X, the other is the
  // tangent turned a quarter-turn within that plane.
  for (let r = 0; r <= BODY.rings; r++) {
    const u = r / BODY.rings, e = 1e-3;
    const y = bodyAxisY(u), z = bodyAxisZ(u), rad = bodyRadius(u);
    let ty = bodyAxisY(u + e) - bodyAxisY(u - e), tz = bodyAxisZ(u + e) - bodyAxisZ(u - e);
    const tl = Math.hypot(ty, tz);
    ty /= tl;
    tz /= tl;
    for (let m = 0; m < BODY.meridians; m++) {
      const a = ((m + 0.5) / BODY.meridians) * Math.PI * 2;
      const across = rad * Math.cos(a), upward = rad * 0.9 * Math.sin(a); // a slightly flattened oval
      put(local, body.first + r * BODY.meridians + m, across, y + upward * tz, z - upward * ty);
    }
  }

  // The crest: one arc from the crown, rising a little and then sweeping back along the neck.
  // It nods with the wing-beat, a moment late.
  function poseCrest(phase: number) {
    const u = 0.85, stepLen = CREST.length / CREST.joints;
    let y = bodyAxisY(u) + bodyRadius(u) * 0.9, z = bodyAxisZ(u) - 0.01;
    put(local, crest, 0, y, z);
    for (let k = 1; k <= CREST.joints; k++) {
      const t = k / CREST.joints;
      const angle = 1.0 - 1.45 * t + 0.1 * t * Math.sin(phase - 0.9 - 1.2 * t);
      y += Math.sin(angle) * stepLen;
      z -= Math.cos(angle) * stepLen;
      put(local, crest + k, 0, y, z);
    }
  }

  /* THE WING-BEAT. A stiff wing rotating about the shoulder looks like a paddle. A real wing
     is flexible: the shoulder leads and the motion TRAVELS outward, so the tip is always a
     little behind. That one idea, a phase delay that grows along the span, is what makes a
     flap look alive, and it is one line of maths:

         angle(s, t) = mean(s) + amplitude(s) · sin(phase − lag · s)        s = 0 shoulder … 1 tip

     The spine is then built by walking outward joint by joint, each step taken in the
     direction its own angle says. Because every joint adds its own slightly-late angle, the
     wing bends into an S whenever the stroke reverses: the root has already started down
     while the tip is still finishing the upstroke. It is also why the beat never seems to
     stop at the top or bottom: when the shoulder is momentarily still, the hand is at full
     speed, whipping through.

     Second ingredient: the two strokes are not mirror images, and the model for the
     difference is how big birds (eagles, herons, cranes) actually recover. The wing does NOT
     collapse. It stays a wing, and three small things change while a part of it is
     travelling upward (`recover` = 1):
       · the ARM leads and the joints flex a little: the forearm reaches further forward, so
         the wrist becomes the high, leading point, and the hand angles back from it. The
         leading edge turns from a shallow bow into a soft "M", and the wing draws in by a
         few percent as a side effect of the bend — no part of it is shortened or let droop;
       · the PRIMARIES (the long outer feathers) are turned edge-on to let air through. In a
         line drawing that shows as the blades splaying apart, opening the slots between them;
       · the tips stop curling up under load and relax.
     The feather fan never closes, so the leading edge always reads as an arc with the
     feathers trailing from it.

     Third: soaring. With `soar` = 1 the wings stop beating and settle into a glide: spread
     wide, nearly flat with a slight upward dihedral, fingertips slotted and curled up. */

  /* THE TIMING OF A STROKE. sin(phase) spends as long going up as coming down and treats
     the top and the bottom alike, which is how a pendulum moves, not a bird. A large bird
     presses down slowly and with weight, lifts the wing back more lightly and quickly, and
     seems to hang for an instant at the extremes. All of that is timing, not shape, so
     it is done by warping the phase before it reaches the sine and leaving the angles alone:

         phase' = phase + power · sin(phase) + dwell · sin(2 · phase)

     The first term makes phase' run slow through the downstroke and fast through the
     upstroke; the second slows it at both turnarounds. Both are smooth, so the wing's speed
     never jumps, and as long as power + 2·dwell < 1 the phase never runs backwards. */
  const strokeTiming = (phase: number) => phase + stroke.power * Math.sin(phase) + stroke.dwell * Math.sin(2 * phase);

  const wingFrame = new Float32Array((WING.joints + 1) * 10); // per joint: feather direction, surface normal, in-surface sideways, length
  function poseWing(wing: Wing, phase: number, amplitude: number, soar: number) {
    const n = WING.joints, nc = WING.chord, side = wing.side, stepLen = WING.length / n;
    const effort = clamp(amplitude / stroke.amplitude, 0, 1); // 0 = wings held still … 1 = a full beat
    let x = side * 0.125, y = 0.055, z = 0.12; // the shoulder
    put(local, wing.spine, x, y, z);

    // Pass 1: walk the spine outward, and note the feather frame at every joint.
    for (let i = 1; i <= n; i++) {
      const s = i / n;
      // ↓ the phase delay along the span. It grows faster toward the tip (s·(½ + ½s) rather
      // than plain s), because the hand is the most flexible part of a wing: the arm follows
      // the shoulder closely and the fingertips come through last, like the end of a whip.
      const localPhase = strokeTiming(phase - stroke.lag * s * (0.5 + 0.5 * s));
      const recover = effort * smoothstep(Math.cos(localPhase), -0.2, 0.8); // cos > 0: this part is moving upward
      const hand = smoothstep(s, 0.3, 0.55); // 0 along the arm, 1 beyond the wrist
      const finger = smoothstep(s, 0.68, 1); // 0 … 1 across the outermost primaries

      // Direction of the spine at this joint.
      // Elevation: angle above the bird's own horizontal. Beating, the wing swings about a
      // resting arc that is all but level, and the swing grows along the span, so the stroke
      // is as deep below the body as it is high above it: a tall V over the back at the top,
      // the wingtips some 70° down and nearly under the body at the bottom.
      // Soaring, it is held out with a slight dihedral, the tips a touch higher.
      const rest = lerp(0.05 - 0.05 * s * s, 0.1 + 0.08 * s, soar);
      const elevation = rest + amplitude * (0.5 + 0.5 * s) * Math.sin(localPhase);
      // Sweep: negative = reaching forward (shoulder → wrist), positive = raked back (the
      // hand). Recovery flexes both joints a little further in their own directions.
      const sweep = lerp(-0.3 - 0.16 * recover, lerp(0.12, 0.05, soar) + 0.22 * recover, hand);
      const dx = side * Math.cos(elevation) * Math.cos(sweep), dy = Math.sin(elevation) * Math.cos(sweep), dz = -Math.sin(sweep);
      x += dx * stepLen;
      y += dy * stepLen;
      z += dz * stepLen;
      put(local, wing.spine + i, x, y, z);

      // A frame riding on the spine: d along the span, b straight back within the wing's
      // surface, up = their cross product (the surface normal, on the bird's back side).
      let bx = dx * dz, by = dy * dz, bz = dz * dz - 1;
      const bl = Math.hypot(bx, by, bz) || 1;
      bx /= bl;
      by /= bl;
      bz /= bl;
      const ux = side * (dy * bz - dz * by), uy = side * (dz * bx - dx * bz), uz = side * (dx * by - dy * bx);

      // Flow lines near the body run straight back; toward the tip they fan round until the
      // outermost lie along the span. `slots` then splays the primaries further apart, like
      // spread fingers: a little always, fully when recovering or soaring.
      const slots = lerp(0.3, 1, Math.max(recover, soar));
      const fan = WING.fan * smoothstep(s, 0.25, 1) ** 1.2 + 0.32 * slots * finger;
      // Under load (downstroke, glide) the fingertips bend upward; on recovery they relax.
      const tilt = 0.05 - 0.16 * finger * (1 - recover);
      const cf = Math.cos(fan), sf = Math.sin(fan), ct = Math.cos(tilt), st = Math.sin(tilt);
      const fx = (bx * cf + dx * sf) * ct - ux * st;
      const fy = (by * cf + dy * sf) * ct - uy * st;
      const fz = (bz * cf + dz * sf) * ct - uz * st;

      const o = i * 10;
      wingFrame[o] = fx;
      wingFrame[o + 1] = fy;
      wingFrame[o + 2] = fz;
      wingFrame[o + 3] = ux;
      wingFrame[o + 4] = uy;
      wingFrame[o + 5] = uz;
      // sideways within the surface, square to the feather: what a blade's width is measured along
      wingFrame[o + 6] = uy * fz - uz * fy;
      wingFrame[o + 7] = uz * fx - ux * fz;
      wingFrame[o + 8] = ux * fy - uy * fx;
      wingFrame[o + 9] = lerp(0.46, 0.98, smoothstep(s, 0, 0.7)) * lerp(1, 0.7, smoothstep(s, 0.82, 1));
    }

    // Pass 2: rule the flow lines. Inside the hand, three neighbouring lines are drawn as one
    // blade: all three follow the middle one's feather, and the outer two bow apart from it
    // and close again at the tip.
    for (let i = 1; i <= n; i++) {
      const within = i > wing.firstBlade ? ((i - wing.firstBlade - 1) % 3) - 1 : 0;
      const root = (wing.spine + i - within) * 3, o = (i - within) * 10;
      const fx = wingFrame[o], fy = wingFrame[o + 1], fz = wingFrame[o + 2];
      const ux = wingFrame[o + 3], uy = wingFrame[o + 4], uz = wingFrame[o + 5];
      const wx = wingFrame[o + 6], wy = wingFrame[o + 7], wz = wingFrame[o + 8];
      const length = wingFrame[o + 9], bow = 0.035 * length;
      // surface normal · direction to the camera, at this flow line's root
      const ex = eye.x - local[root], ey = eye.y - local[root + 1], ez = eye.z - local[root + 2];
      const lit = facingOf(ux * ex + uy * ey + uz * ez, Math.hypot(ex, ey, ez));
      // The leading edge is one line, not a crowd, so it is dimmed only part of the way.
      if (within === 0) facing[wing.spine + i] = Math.sqrt(lit);
      for (let k = 1; k <= nc; k++) {
        facing[wing.at(i, k)] = lit;
        const c = k / nc;
        const lift = bow * c * (5.6 - 7.2 * c); // each feather arches up, then its tip dips
        const apart = within * 0.042 * Math.sin(Math.PI * (0.1 + 0.9 * c) ** 0.8) ** 0.9; // a blade's half-width along its length
        put(local, wing.at(i, k),
          local[root] + fx * length * c + ux * lift + side * wx * apart,
          local[root + 1] + fy * length * c + uy * lift + side * wy * apart,
          local[root + 2] + fz * length * c + uz * lift + side * wz * apart);
      }
    }
  }

  /* THE TAIL: a delayed sine chain, in world space.
     Each ribbon's centre line is a chain of joints. Joint i wants to sit one segment-length
     beyond joint i−1, in a direction that is mostly "behind the bird and downwind" plus a
     slow sine sway whose phase is delayed by distance along the ribbon (the same
     travelling-wave trick as the wing). The sway is long-waved on purpose: a ribbon should
     describe one or two sweeping arcs, not wriggle.
     Two things make it feel like something being dragged rather than something animated:
       · each joint only EASES toward where it wants to be, and eases more lazily the further
         down the ribbon it is, so when the bird turns the tail arrives late and swings through;
       · after easing, the joint is pulled back to exactly one segment-length from its parent,
         so the ribbon can whip but never stretch.
     The ribbon's surface is then hung on that centre line: at each joint its width is laid
     out square to the chain, starting flat in the bird's own horizontal plane and turning
     slowly about the chain toward the tip, the way a streamer rolls in the air. */
  function poseTail(dt: number, phase: number, time: number, snap: boolean, scale: number, wind: THREE.Vector3, cameraPosition: THREE.Vector3) {
    const m = transform.matrix.elements;
    const k = 1 / scale; // the matrix columns carry the bird's scale; divide it out
    const rx = m[0] * k, ry = m[1] * k, rz = m[2] * k; // the bird's right, up and forward axes, in world space
    const ux = m[4] * k, uy = m[5] * k, uz = m[6] * k;
    const fx = m[8] * k, fy = m[9] * k, fz = m[10] * k;
    const windLen = wind.length() || 1;
    const n = TAIL.joints;

    for (const ribbon of tail) {
      const cs = Math.cos(ribbon.splay), ss = Math.sin(ribbon.splay);
      const bx = (-fx * cs + rx * ss) * 0.6 + (wind.x / windLen) * 0.4;
      const by = (-fy * cs + ry * ss) * 0.6 + (wind.y / windLen) * 0.4;
      const bz = (-fz * cs + rz * ss) * 0.6 + (wind.z / windLen) * 0.4;
      const segment = (ribbon.length * scale) / n, mid = (ribbon.lines - 1) / 2;
      // each ribbon leaves the base of the body a little to its own side
      const lx = ribbon.splay * 0.07, lz = -0.45;
      let px = m[0] * lx + m[8] * lz + m[12], py = m[1] * lx + m[9] * lz + m[13], pz = m[2] * lx + m[10] * lz + m[14];
      put(cur, ribbon.centre, px, py, pz);

      for (let i = 1; i <= n; i++) {
        const a = i / n, at = (ribbon.centre + i) * 3;
        const sway = a * (0.34 * Math.sin(phase - 2.6 * a + ribbon.phase) + 0.2 * Math.sin(time * 0.55 - 1.7 * a + ribbon.phase * 1.7));
        const heave = a * (0.22 * Math.sin(time * 0.43 - 2.1 * a + ribbon.phase) - 0.16);
        const dx = bx + rx * sway + ux * heave, dy = by + ry * sway + uy * heave, dz = bz + rz * sway + uz * heave;
        const dl = Math.hypot(dx, dy, dz) || 1;
        const wantX = px + (dx / dl) * segment, wantY = py + (dy / dl) * segment, wantZ = pz + (dz / dl) * segment;

        const ease = snap ? 1 : 1 - Math.exp(-dt * lerp(24, 5, a)); // lazier toward the tip
        let x = cur[at] + (wantX - cur[at]) * ease, y = cur[at + 1] + (wantY - cur[at + 1]) * ease, z = cur[at + 2] + (wantZ - cur[at + 2]) * ease;
        let sx = x - px, sy = y - py, sz = z - pz;
        const sl = Math.hypot(sx, sy, sz) || 1;
        sx /= sl;
        sy /= sl;
        sz /= sl;
        x = px + sx * segment; // keep the segment's length
        y = py + sy * segment;
        z = pz + sz * segment;
        cur[at] = x;
        cur[at + 1] = y;
        cur[at + 2] = z;

        // Across the ribbon: `flat` lies in the bird's horizontal plane, square to the chain;
        // `edge-on` is square to both. Turning between them by `roll` twists the surface.
        let ax = sy * uz - sz * uy, ay = sz * ux - sx * uz, az = sx * uy - sy * ux;
        const al = Math.hypot(ax, ay, az) || 1;
        ax /= al;
        ay /= al;
        az /= al;
        const ex = sy * az - sz * ay, ey = sz * ax - sx * az, ez = sx * ay - sy * ax;
        const roll = ribbon.twist * a + 0.4 * Math.sin(time * 0.37 - 2.0 * a + ribbon.phase);
        const cr = Math.cos(roll), sr = Math.sin(roll);
        const half = scale * ribbon.width * ribbonWidth(a);
        const ox = ax * cr + ex * sr, oy = ay * cr + ey * sr, oz = az * cr + ez * sr; // unit vector across the ribbon
        const wx = ox * half, wy = oy * half, wz = oz * half;
        // the ribbon's normal (chain × across) · direction to the camera
        const cx = cameraPosition.x - x, cy = cameraPosition.y - y, cz = cameraPosition.z - z;
        const lit = facingOf((sy * oz - sz * oy) * cx + (sz * ox - sx * oz) * cy + (sx * oy - sy * ox) * cz, Math.hypot(cx, cy, cz));
        for (let j = 0; j < ribbon.lines; j++) {
          if (j === mid) continue;
          const across = (j - mid) / mid; // −1 … +1 from edge to edge
          put(cur, ribbon.at(i, j), x + wx * across, y + wy * across, z + wz * across);
          facing[ribbon.at(i, j)] = lit;
        }
        px = x;
        py = y;
        pz = z;
      }
    }
  }

  const inverse = new THREE.Matrix4();

  /**
   * Pose every point for this frame; `cur` ends up holding world positions. Set `transform`
   * first. `snap` means there is no usable history, so the tail is laid out at rest.
   */
  function pose(
    dt: number, phase: number, amplitude: number, soar: number, time: number, snap: boolean,
    scale: number, wind: THREE.Vector3, cameraPosition: THREE.Vector3,
  ) {
    eye.copy(cameraPosition).applyMatrix4(inverse.copy(transform.matrix).invert());
    poseCrest(phase);
    poseWing(wings[0], phase, amplitude, soar);
    poseWing(wings[1], phase, amplitude, soar);

    // bird space → world space, for everything rigidly attached to the bird
    const m = transform.matrix.elements;
    for (let i = 0; i < rigidCount * 3; i += 3) {
      const x = local[i], y = local[i + 1], z = local[i + 2];
      cur[i] = m[0] * x + m[4] * y + m[8] * z + m[12];
      cur[i + 1] = m[1] * x + m[5] * y + m[9] * z + m[13];
      cur[i + 2] = m[2] * x + m[6] * y + m[10] * z + m[14];
    }
    poseTail(dt, phase, time, snap, scale, wind, cameraPosition);
  }

  return {
    transform,
    cur,
    prev,
    tone,
    facing,
    lines: { count: lineCount, pointA: linePointA, pointB: linePointB, paint: linePaint },
    emitters: { point: emitPoint, mate: emitMate, brief: emitBrief, table: emitTable },
    pose,
  };
}
