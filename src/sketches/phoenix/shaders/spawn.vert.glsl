// The spawn pass: one 1-pixel point per newborn, aimed at its ring-buffer texel
precision highp float;

uniform float uSize;

in vec3 position;
in vec4 aVel;
in float aSlot;

out vec3 vPos;
out vec4 vVel;

void main() {
  // slot → (column, row) → the CENTRE of that texel → clip space. Aiming at the exact centre
  // is what guarantees a 1px point covers that texel and no other.
  vec2 cell = vec2(mod(aSlot, uSize), floor(aSlot / uSize));
  gl_Position = vec4((cell + 0.5) / uSize * 2.0 - 1.0, 0.0, 1.0);
  gl_PointSize = 1.0;
  vPos = position;
  vVel = aVel;
}
