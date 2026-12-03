import { SketchMeta } from "../../types/Sketch";
import thumbnail from "./thumbnail.png";

const meta: SketchMeta = {
  order: 100,
  title: "Fluid",
  thumbnailURL: thumbnail,
  load: () => import("./FluidSimulation"),
  description: "An interactive fluid dynamics simulation with realistic physics and colors that follow where you draw.",
  technologies: ["Three.js", "GLSL", "React Three Fiber", "FBO"],
};

export default meta;
