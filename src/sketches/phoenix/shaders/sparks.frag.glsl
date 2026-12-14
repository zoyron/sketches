precision highp float;

in vec2 vCorner;
in vec3 vColor;

out vec4 fragColor;

void main() {
  // A procedural sprite: distance from the quad centre, shaped into a tight core plus a soft
  // skirt. vCorner is in the quad's own (stretched) space, so a streak becomes a capsule.
  float r = length(vCorner) * 2.0; // 0 centre → 1 edge
  float skirt = max(1.0 - r, 0.0);
  float shape = skirt * skirt * (0.35 + 0.65 * smoothstep(0.55, 0.0, r));

  // With (ONE, ONE) blending rgb is added to the frame as-is; alpha is unused
  fragColor = vec4(vColor * shape, 1.0);
}
