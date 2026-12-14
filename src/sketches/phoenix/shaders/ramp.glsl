// Shared by the lines and the sparks: look a tone up on a five-stop palette ramp
vec3 ramp5(vec3 stops[5], float tone) {
  float x = clamp(tone, 0.0, 1.0) * 4.0;
  int i = int(min(floor(x), 3.0));
  return mix(stops[i], stops[i + 1], x - float(i));
}
