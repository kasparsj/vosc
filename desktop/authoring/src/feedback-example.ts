import type { LibraryItem } from "./contracts";
import { sourceWithText } from "./draft-project";

export const feedbackExample = {
  id: "example:self-feedback",
  path: "Feedback Echo",
  origin: "Built-in Hydra example",
  example: true,
} satisfies LibraryItem;

export function feedbackExampleSource() {
  return sourceWithText({
    name: feedbackExample.path, origin: feedbackExample.origin, digest: "", base64: "",
  }, `// Run to seed the echo from transparent black.
// More trail keeps more of the previous output.
const trail = param("trail", 0.91);

osc(18, 0.22, 2.1)
  .blend(src(o0).rotate(3), trail)
  .out(o0);
`);
}

export const feedbackRelayExample = {
  id: "example:feedback-relay",
  path: "Feedback Relay (OpenGL)",
  origin: "Built-in Hydra example",
  example: true,
} satisfies LibraryItem;

export function feedbackRelayExampleSource() {
  return sourceWithText({
    name: feedbackRelayExample.path, origin: feedbackRelayExample.origin, digest: "", base64: "",
  }, `// o0 blends an oscillator with its own previous frame.
// o1 colors the new o0 frame and is the displayed output.
const trail = param("trail", 0.82);

setFunction({
  name: "relayPalette",
  type: "color",
  inputs: [],
  glsl: \`
    float glow = smoothstep(0.02, 0.55, _c0.r);
    float blue = smoothstep(0.08, 0.70, _c0.b);
    vec3 color = mix(vec3(0.025, 0.015, 0.09), vec3(1.0, 0.34, 0.12), glow);
    return vec4(color + blue * vec3(0.0, 0.32, 0.55), 1.0);
  \`,
});

osc(15, 0.16, 1.8)
  .rotate(17)
  .blend(src(o0).rotate(4), trail)
  .out(o0);

src(o0).relayPalette().out(o1);
`);
}

export const builtInHydraExamples = [
  { item: feedbackExample, source: feedbackExampleSource },
  { item: feedbackRelayExample, source: feedbackRelayExampleSource },
];
