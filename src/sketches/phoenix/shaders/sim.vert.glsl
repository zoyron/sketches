// A single triangle that over-covers the viewport ((-1,-1) (3,-1) (-1,3)). It rasterises
// exactly one fragment per texel of the state texture, without the diagonal seam a
// two-triangle quad has.
in vec3 position;

void main() {
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
