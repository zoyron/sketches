// The update pass: runs once per texel, i.e. once per particle, reads the old state and
// writes the new state. Blending is off: the alpha channel holds LIFE, not opacity.
precision highp float;
precision highp sampler2D;

uniform sampler2D uPos, uVel;
uniform float uDt, uTime, uLifeMax, uFlameLife, uDrag, uGravity, uTurbulence, uNoiseScale, uNoiseDrift;
uniform vec3 uWind; // velocity of the air
uniform vec3 uAdvect; // how far the air has travelled so far

// Two outputs = the two attachments of the state target
layout(location = 0) out vec4 outPos;
layout(location = 1) out vec4 outVel;

#include lowbias32.glsl;

// A fixed pseudo-random vector in [-1,1]³ for every integer lattice point
vec3 latticeVec(ivec3 c) {
  uint h = scramble(uint(c.x) ^ scramble(uint(c.y) ^ scramble(uint(c.z))));
  uint h2 = scramble(h ^ 0xa511e9b3U);
  uint h3 = scramble(h2 ^ 0x63d83595U);
  return vec3(unit(h), unit(h2), unit(h3)) * 2.0 - 1.0;
}

// Smooth vector-valued "value noise": blend the 8 lattice vectors around p. The quintic fade
// has zero 1st AND 2nd derivative at lattice points, which matters here because the field is
// differentiated below; a cubic fade would leave creases.
vec3 potential(vec3 p) {
  vec3 cell = floor(p);
  vec3 f = p - cell;
  vec3 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  ivec3 c = ivec3(cell);
  return mix(
    mix(mix(latticeVec(c),                  latticeVec(c + ivec3(1, 0, 0)), u.x),
        mix(latticeVec(c + ivec3(0, 1, 0)), latticeVec(c + ivec3(1, 1, 0)), u.x), u.y),
    mix(mix(latticeVec(c + ivec3(0, 0, 1)), latticeVec(c + ivec3(1, 0, 1)), u.x),
        mix(latticeVec(c + ivec3(0, 1, 1)), latticeVec(c + ivec3(1, 1, 1)), u.x), u.y),
    u.z);
}

// Curl noise. Pushing particles around with raw noise makes them pile up in some places and
// leave holes in others, because a random vector field has sources and sinks. The CURL of
// any vector field is divergence-free: only swirls, like an incompressible fluid. So the
// noise is treated as a potential, its curl taken numerically (six extra samples, central
// differences), and THAT is the wind.
vec3 curl(vec3 p) {
  const float e = 0.11;
  vec3 dx = potential(p + vec3(e, 0.0, 0.0)) - potential(p - vec3(e, 0.0, 0.0));
  vec3 dy = potential(p + vec3(0.0, e, 0.0)) - potential(p - vec3(0.0, e, 0.0));
  vec3 dz = potential(p + vec3(0.0, 0.0, e)) - potential(p - vec3(0.0, 0.0, e));
  return vec3(dy.z - dz.y, dz.x - dx.z, dx.y - dy.x) / (2.0 * e);
}

void main() {
  // texelFetch reads an exact texel by integer coordinate: no UV arithmetic, no half-texel
  // offsets, no filtering. gl_FragCoord.xy is already "which texel am I".
  ivec2 texel = ivec2(gl_FragCoord.xy);
  vec4 P = texelFetch(uPos, texel, 0);
  vec4 V = texelFetch(uVel, texel, 0);
  float life = P.w;

  // Dead slot: copy through and skip the expensive noise. (The texel must still be WRITTEN:
  // after the ping-pong swap this target becomes the truth for every particle.)
  if (life <= 0.0) { outPos = vec4(P.xyz, 0.0); outVel = V; return; }

  // A per-slot random number, stable for the slot's whole existence
  float rnd = unit(scramble(uint(texel.x) + scramble(uint(texel.y))));

  vec3 pos = P.xyz;
  vec3 vel = V.xyz;
  float age = 1.0 - life;

  // A newborn spark is ballistic: it flies where it was thrown. As it ages the air takes
  // over, so turbulence ramps in with age. The eddies belong to the AIR, so the noise is
  // sampled in the air's own moving frame (pos − distance the air has travelled). Sampled in
  // world space instead, sparks would be blown through a stationary pattern and every trail
  // would kink in the same fixed places.
  vec3 flow = curl((pos - uAdvect) * uNoiseScale + vec3(0.0, 0.0, uTime * uNoiseDrift));
  vec3 accel = flow * uTurbulence * smoothstep(0.02, 0.5, age) * mix(0.7, 1.3, rnd);
  accel.y -= uGravity;

  // Drag acts on velocity RELATIVE TO THE AIR: a spark doesn't slow to a stop, it slows until
  // it is moving with the wind. exp(-k·dt) rather than (1 - k·dt) because it is the exact
  // solution of dv/dt = -k·v and can never overshoot on a long frame.
  vel += accel * uDt;
  vel = uWind + (vel - uWind) * exp(-uDrag * uDt);
  pos += vel * uDt;

  // Lifetimes are staggered per slot, so a burst doesn't vanish on one frame. The spare
  // channel is a packed whole number (see queueSpawns); its top bit, worth 1024, marks a
  // flame, which burns through its life several times faster than an ember.
  float flame = step(1023.5, V.w);
  life -= uDt / (uLifeMax * mix(0.5, 1.0, rnd) * mix(1.0, uFlameLife, flame));

  outPos = vec4(pos, max(life, 0.0));
  outVel = vec4(vel, V.w);
}
