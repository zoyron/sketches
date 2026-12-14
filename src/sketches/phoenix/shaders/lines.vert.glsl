// Screen-space hairlines. Each segment is an instanced quad: both ends are projected to the
// screen, and the corners are pushed sideways by a fixed number of PIXELS.
precision highp float;

uniform mat4 modelViewMatrix, projectionMatrix;
uniform vec3 uRamp[5];
uniform vec3 uShade, uFlare;
uniform vec2 uViewport, uFocus;
uniform float uHalfWidth, uCharge, uGain, uTime;

in vec3 position; // x: 0 = end A, 1 = end B · y: −1 / +1 = which side of the centre line
in vec3 aEndA, aEndB;
in vec4 aPaint; // toneA, glowA, toneB, glowB
in vec2 aLit; // facing at A, facing at B

out float vAcross;
out vec3 vColor;

#include ramp.glsl;

void main() {
  vec4 viewA = modelViewMatrix * vec4(aEndA, 1.0), viewB = modelViewMatrix * vec4(aEndB, 1.0);
  vec4 a = projectionMatrix * viewA, b = projectionMatrix * viewB;
  // Divide by w to get where each end lands on screen, in pixels (so "sideways" is measured
  // on the screen, not in the squashed -1…1 clip square)
  vec2 along = (b.xy / b.w - a.xy / a.w) * uViewport;
  float len = length(along);
  along = len > 1e-4 ? along / len : vec2(1.0, 0.0);
  vec2 sideways = vec2(-along.y, along.x);

  // One extra pixel each side leaves room for the soft edge. Multiplying by w undoes the
  // perspective divide the GPU is about to apply, so the offset stays in pixels.
  float reach = position.y * (uHalfWidth + 1.0);
  vec4 p = mix(a, b, position.x);
  p.xy += sideways * reach * 2.0 / uViewport * p.w;
  gl_Position = p;
  vAcross = reach;

  // Colour: the palette at this end's tone. Ignited, the extremities (high tone) burn up
  // toward the flare colour while the heart keeps its own hue, so the bird looks hotter,
  // not repainted.
  vec2 paint = mix(aPaint.xy, aPaint.zw, position.x); // tone, glow
  vec3 color = ramp5(uRamp, paint.x);
  color = mix(color, mix(color * 1.15, uFlare * 0.8, smoothstep(0.2, 1.0, paint.x)), uCharge);
  // A slow pulse of light runs outward from the heart to the tips, a few percent strong
  color *= 1.0 + 0.14 * sin(paint.x * 7.0 - uTime * 1.6);

  // Depth cue: 1 on the side of the bird nearest the camera, 0 on the far side. View space
  // looks down −Z, so a larger z is nearer. Far lines take the palette's shade (dimmer,
  // cooler), the way distance greys things in air.
  float nearness = clamp(0.5 + 0.5 * (mix(viewA.z, viewB.z, position.x) - uFocus.x) / uFocus.y, 0.0, 1.0);
  vec3 distant = mix(color, uShade * dot(color, vec3(0.30, 0.55, 0.15)) * 1.4, 0.32) * 0.55;
  // Facing keeps a surface from flaring white when it turns edge-on (see bird.ts)
  vColor = mix(distant, color, smoothstep(0.0, 1.0, nearness)) * paint.y * mix(aLit.x, aLit.y, position.x) * uGain;
}
