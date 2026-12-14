// There is no random() in GLSL; you hash something that differs per call. WebGL2 has real
// integer maths, so an integer bit-mixer gives far better noise than the classic
// fract(sin(x)*43758.5) float trick (which bands and differs between GPUs).
// Mixer constants: Chris Wellons' "lowbias32" (public domain).
uint scramble(uint x) {
  x ^= x >> 16; x *= 0x7feb352dU;
  x ^= x >> 15; x *= 0x846ca68bU;
  x ^= x >> 16;
  return x;
}

float unit(uint h) { return float(h >> 8) * (1.0 / 16777216.0); } // top 24 bits → [0,1)
