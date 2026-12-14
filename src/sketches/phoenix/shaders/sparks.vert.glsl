// The draw pass: one camera-facing, velocity-stretched quad per texel of the state textures
precision highp float;
precision highp sampler2D;

uniform mat4 modelViewMatrix, projectionMatrix;
uniform sampler2D uPos, uVel;
uniform float uTime, uSize, uShutter, uGain, uPixelsPerUnit;
uniform vec3 uRamp[5];
uniform vec3 uFlare;

in vec3 position; // quad corner, x and y in [-0.5, 0.5]
in vec2 aRef; // this instance's texel in the state textures
in vec3 aSeed; // three random numbers in [0,1), fixed per instance

out vec2 vCorner;
out vec3 vColor;

#include ramp.glsl;

void main() {
  // The vertex shader READS A TEXTURE to find out where it is: position never round-trips
  // through JavaScript
  vec4 P = texelFetch(uPos, ivec2(aRef), 0);
  vec4 V = texelFetch(uVel, ivec2(aRef), 0);
  float life = P.w;

  // Free slot: collapse the quad to a point outside the clip volume, discarded before
  // rasterising, so dead particles cost almost nothing
  if (life <= 0.0) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  float age = 1.0 - life;

  // Billboarding in VIEW space: the camera looks down -Z, so the screen's right/up are simply
  // +X/+Y. Offsetting the centre along those makes a quad that always faces the camera.
  vec4 centre = modelViewMatrix * vec4(P.xyz, 1.0);
  vec2 v = (modelViewMatrix * vec4(V.xyz, 0.0)).xy; // velocity as seen on screen
  float speed = length(v);
  vec2 along = speed > 1e-4 ? v / speed : vec2(1.0, 0.0);
  vec2 across = vec2(-along.y, along.x);

  // Size over life: start fine and swell quickly, then shrink slowly toward death. (Starting
  // small keeps the pile-up of newborns at each emitter from becoming a fat white blob.)
  // Squaring the seed gives many small sparks and a few big ones.
  float size = uSize * mix(0.5, 1.5, aSeed.x * aSeed.x)
             * mix(0.4, 1.0, smoothstep(0.0, 0.1, age))
             * mix(0.3, 1.0, smoothstep(0.0, 0.6, life));

  // Never let a sprite get thinner than ~1.5 pixels: sub-pixel geometry flickers as it crosses
  // pixel centres. Clamp the size and dim it by the same factor instead, so it fades out
  // rather than shimmering.
  float minSize = 1.5 * -centre.z / uPixelsPerUnit;
  float gain = uGain * min(size / minSize, 1.0);
  size = max(size, minSize);

  // Motion streak: lengthen the quad along its on-screen velocity by the distance it travels
  // during a virtual camera shutter, and dim it (partially) since the same light is spread
  // over a longer sprite. A fast spark also gets slimmer, a needle rather than a grain of rice.
  float streak = min(speed * uShutter, size * 9.0);
  float width = max(size * mix(1.0, 0.6, smoothstep(0.0, 4.0, streak / size)), minSize);
  gain *= pow(size / (size + streak), 0.6);

  centre.xy += along * position.x * (size + streak) + across * position.y * width;
  gl_Position = projectionMatrix * centre;

  float twinkle = 0.72 + 0.28 * sin(uTime * (5.0 + aSeed.y * 16.0) + aSeed.z * 6.2832);
  gain *= twinkle * smoothstep(0.0, 0.28, life); // and fade out at the end of life

  // Unpack the birth facts (see queueSpawns): flame flag, tone, charge
  float kind = floor(V.w + 0.5);
  kind -= 1024.0 * step(1023.5, kind); // drop the flame flag
  float toneStep = floor(kind / 16.0);
  float tone = toneStep / 63.0, charge = (kind - toneStep * 16.0) / 15.0;

  // Colour over life. A spark starts as a hotter, paler version of the feather it left,
  // settles to that feather's own colour, and dies into the palette's deepest tone. One born
  // ignited starts in the flare's blue-white, cools through the palette's gold and dies the
  // same way. (Sparks use only the lower part of the ramp: fire that is all pale reads as
  // white once thousands of sprites add up.)
  vec3 own = ramp5(uRamp, tone * 0.62);
  vec3 hot = mix(own, uRamp[4], 0.4) * 1.7, deep = mix(uRamp[0], own, 0.3) * 1.2;
  vec3 ember = mix(mix(hot, own * 1.45, smoothstep(0.0, 0.2, age)), deep, smoothstep(0.16, 0.8, age));
  vec3 flare = mix(mix(uFlare * 0.85, uRamp[3] * 1.15, smoothstep(0.0, 0.3, age)), deep, smoothstep(0.25, 0.85, age));

  vCorner = position.xy;
  vColor = mix(ember, flare, charge) * gain;
}
