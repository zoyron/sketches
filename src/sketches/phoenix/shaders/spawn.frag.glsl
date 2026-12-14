precision highp float;

in vec3 vPos;
in vec4 vVel;

layout(location = 0) out vec4 outPos;
layout(location = 1) out vec4 outVel;

void main() {
  outPos = vec4(vPos, 1.0); // life = 1: just born
  outVel = vVel;
}
