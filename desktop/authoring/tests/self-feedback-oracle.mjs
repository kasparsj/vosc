const neutralControl = "fn control_delta() -> vec3u {\n    return vec3u(0u);\n}";

export function withFeedbackControls(source) {
  if (!source.includes(neutralControl)) {
    throw new Error("Expected the self-feedback fixture's neutral control function");
  }
  return source.replace(neutralControl, `struct Controls {
    @align(16) u_gain: f32,
    @align(16) u_offset: vec2f,
}

@group(0) @binding(1) var<uniform> controls: Controls;

fn control_delta() -> vec3u {
    let values = clamp(vec3f(controls.u_gain, controls.u_offset), vec3f(0.0), vec3f(1.0));
    return vec3u(floor(values * 64.0 + 0.5));
}`);
}

function controlByte(value) {
  const normalized = Math.fround(Math.max(0, Math.min(1, value)));
  return Math.floor(Math.fround(normalized * 64 + 0.5));
}

// Each entry supplies the controls used to accept that frame. Index 0 is step 1.
// Supply the held value again for each subsequent frame that uses it.
export function feedbackPixel({ x, y, width, height, step, controlsByStep = [] }) {
  if (step === 0) return [0, 0, 0, 0];
  const quadrant = Number(x * 2 >= width) + 2 * Number(y * 2 >= height);
  const cycleStep = step % 256;
  let red = cycleStep * (17 + quadrant * 6);
  let green = cycleStep * (29 + quadrant * 8);
  let blue = cycleStep * (43 + quadrant * 12) + (quadrant === 3 ? 79 : 0);
  for (let i = 0; i < Math.min(step, controlsByStep.length); ++i) {
    const { gain = 0, offset = [0, 0] } = controlsByStep[i] ?? {};
    red += controlByte(gain);
    green += controlByte(offset[0]);
    blue += controlByte(offset[1]);
  }
  return [red % 256, green % 256, blue % 256, 255];
}
