import { SketchMeta } from "../../types/Sketch";
import thumbnail from "./thumbnail.png";

const meta: SketchMeta = {
  order: 120,
  title: "Phoenix",
  thumbnailURL: thumbnail,
  load: () => import("./Phoenix"),
  description: "A phoenix of a hundred thousand particles, drawn as smooth surfaces ruled with hairlines of light. Every wing-beat throws embers that inherit its motion and take the colour of the feathers they leave. Hold to ignite.",
  technologies: ["Three.js", "GLSL", "GPGPU", "Particles"],
};

export default meta;
