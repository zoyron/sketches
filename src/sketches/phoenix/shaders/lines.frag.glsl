precision highp float;

uniform float uHalfWidth;

in float vAcross;
in vec3 vColor;

out vec4 fragColor;

void main() {
  // Coverage: 1 inside the line, falling to 0 across the one-pixel border (anti-aliasing
  // without MSAA)
  float cover = clamp(uHalfWidth + 0.5 - abs(vAcross), 0.0, 1.0);
  fragColor = vec4(vColor * cover, 1.0);
}
