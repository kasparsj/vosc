import assert from "node:assert/strict";

// Independent RGBA8 recurrence for the two feedback-echo Hydra sources.
export const echoTime = 0.25;
export const echoSize = [640, 480];
export const rgbTolerance = 1;
export const spatialTolerance = 2;

export function arithmeticPixel(step, controls = [], seedAlpha = 0, green = 31) {
  let pixel = [0, 0, 0, seedAlpha];
  for (let index = 0; index < step; index++) {
    const amount = controls[index] ?? 0;
    const a = (pixel[0] + 17) % 255;
    const b = (pixel[0] + 37) % 255;
    pixel = [Math.round(a * (1 - amount) + b * amount), (pixel[1] + green) % 255,
      (pixel[2] + 47) % 255, Math.min(pixel[3] + 13, 255)];
  }
  return pixel;
}

function mix(a, b, amount) {
  return (1 - amount) * a + amount * b;
}

function address(pixel, limit, wrap) {
  return wrap ? (pixel % limit + limit) % limit : Math.max(0, Math.min(limit - 1, pixel));
}

export function spatialFrame(step, mutation, controls = []) {
  const [width, height] = echoSize;
  const angle = 13 * Math.PI / 180;
  const sin = Math.sin(angle);
  const cos = Math.cos(angle);
  const scanline = Array.from({ length: width }, (_, x) => {
    const phase = 80 * ((x + 0.5) / width + Math.fround(0.17) * echoTime);
    return [-1, 0, 1].map(channel => (0.5 + 0.5 * Math.sin(phase + channel * Math.fround(1.7))) * 255)
      .concat(255);
  });
  let previous = new Uint8Array(width * height * 4);
  for (let frame = 0; frame < step; frame++) {
    const amount = Math.fround(controls[frame] ?? 0.55);
    const next = new Uint8Array(previous.length);
    for (let y = 0; y < height; y++) {
      const v = 0.5 - (y + 0.5) / height;
      for (let x = 0; x < width; x++) {
        const u = (x + 0.5) / width - 0.5;
        const sourceX = (0.5 + cos * u + sin * v) * width - 0.5;
        const sourceY = (0.5 + sin * u - cos * v) * height - 0.5;
        const sampleY = mutation === "inverted-y" ? height - 1 - sourceY : sourceY;
        const left = Math.floor(sourceX);
        const top = Math.floor(sampleY);
        const fracX = sourceX - left;
        const fracY = sampleY - top;
        const wrap = mutation === "repeat-wrap";
        const pixel = (xx, yy) => 4 * (address(yy, height, wrap) * width + address(xx, width, wrap));
        const a = pixel(left, top);
        const b = pixel(left + 1, top);
        const c = pixel(left, top + 1);
        const d = pixel(left + 1, top + 1);
        const nearest = pixel(Math.round(sourceX), Math.round(sampleY));
        const index = 4 * (y * width + x);
        for (let ch = 0; ch < 4; ch++) {
          const old = mutation === "nearest" ? previous[nearest + ch] :
            mix(mix(previous[a + ch], previous[b + ch], fracX),
              mix(previous[c + ch], previous[d + ch], fracX), fracY);
          next[index + ch] = Math.round(mix(scanline[x][ch], old, amount));
        }
      }
    }
    previous = next;
  }
  return previous;
}

export function echoPoints() {
  const [width, height] = echoSize;
  return [0, 7, 57, 120, 199, 311, 360, height - 1].flatMap(y =>
    [0, 5, 29, 98, 160, 273, 432, 480, 561, width - 1].map(x => ({ x, y })));
}

export function spatialPixel(frame, { x, y }) {
  const start = (y * echoSize[0] + x) * 4;
  return [...frame.subarray(start, start + 4)];
}

export function oracleSelfTest() {
  const checks = {};
  const step = 3;
  const correct = arithmeticPixel(step);
  assert.deepEqual(correct, [51, 93, 141, 39]);
  for (const [name, wrong] of Object.entries({
    frozen: arithmeticPixel(1),
    lag: arithmeticPixel(step - 1),
    "double-advance": arithmeticPixel(2 * step - 1),
    "opaque-seed": arithmeticPixel(step, [], 255),
  })) {
    const errors = correct.map((value, index) => Math.abs(value - wrong[index]));
    assert.ok(errors.some((error, index) => error > (index === 3 ? 0 : rgbTolerance)), name);
    checks[name] = { correct, wrong, errors };
  }
  const spatial = spatialFrame(step);
  for (const mutation of ["inverted-y", "nearest", "repeat-wrap"]) {
    const wrong = spatialFrame(step, mutation);
    const point = echoPoints().find(point => {
      const actual = spatialPixel(wrong, point);
      return spatialPixel(spatial, point).some((value, index) => Math.abs(value - actual[index]) > spatialTolerance);
    });
    assert.ok(point, mutation);
    checks[mutation] = { point, correct: spatialPixel(spatial, point), wrong: spatialPixel(wrong, point) };
  }
  return checks;
}
