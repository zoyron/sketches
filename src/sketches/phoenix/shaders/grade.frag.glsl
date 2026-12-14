// Final grade, in display space. Dark, smooth gradients are exactly where 8-bit output shows
// banding. Adding ±½ LSB of noise before the quantisation trades those steps for
// imperceptible grain. The vignette pulls the eye inward.
uniform sampler2D tDiffuse;

varying vec2 vUv;

#include lowbias32.glsl;

void main() {
  vec3 color = texture2D(tDiffuse, vUv).rgb;

  // Distance from the screen centre in uv space, so the vignette is an ellipse that follows
  // the screen's own proportions (0 at the centre, ~1.41 in the corners)
  float d = length((vUv - 0.5) * 2.0);
  color *= mix(0.58, 1.0, smoothstep(1.35, 0.4, d));

  uvec2 px = uvec2(gl_FragCoord.xy);
  color += (unit(scramble(px.x + scramble(px.y))) - 0.5) / 255.0;

  gl_FragColor = vec4(color, 1.0);
}
