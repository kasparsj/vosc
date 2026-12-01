import assert from "node:assert/strict";
import { test } from "node:test";
import { compileSinglePass } from "vosc-triode-compiler";
import { compileHydra } from "../src/hydra-compiler";
import { evaluateHydraPatch } from "../src/hydra-patch";

test("compiles nested coordinate and color transforms in fresh registries", () => {
  const build: Parameters<typeof compileSinglePass>[0] = ({ osc, setFunction }) => {
    setFunction({
      name: "proofTint",
      type: "color",
      inputs: [{ name: "amount", type: "float", default: 0.65 }],
      glsl: "return vec4(_c0.r, _c0.g * amount, _c0.b * 0.6 + 0.15, _c0.a);",
    });
    osc(12, 0.21, 0.6)
      .rotate(23, 0.13)
      .modulate(osc(7, -0.08, 0.31).rotateRad(-34 * Math.PI / 180), 0.15)
      .proofTint()
      .out();
  };
  const shader = compileSinglePass(build);
  assert.deepEqual(shader, compileSinglePass(build));
  assert.deepEqual(shader.functions.map(({ name }) => name), ["osc", "rotate", "modulate", "proofTint", "rotateRad"]);
  assert.match(shader.colorExpression, /^proofTint\(osc\(rotate\(modulate\(st, osc\(rotateRad\(/);
  assert.deepEqual(shader.uniforms, []);
  assert.throws(() => compileSinglePass(({ osc }) => osc().proofTint().out()));
});

test("wraps a custom body with a signature inside a comment", () => {
  const glsl = "// A comment with vec4 tint(vec4 _c0, float amount)\nreturn _c0 * amount;";
  const shader = compileSinglePass(({ osc, setFunction }) => {
    setFunction({ name: "tint", type: "color", inputs: [{ name: "amount", type: "float", default: 0.5 }], glsl });
    osc().tint().out();
  });
  assert.equal(shader.functions.find(({ name }) => name === "tint")?.source,
    "\n  vec4 tint(vec4 _c0, float amount) {\n      " + glsl + "\n  }\n");
});

test("preserves a VOSC color transform named like a shared signal method", () => {
  const shader = compileSinglePass(({ osc, setFunction }) => {
    setFunction({ name: "clear", type: "color", inputs: [], glsl: "return _c0;" });
    osc().clear().out();
  });
  assert.match(shader.colorExpression, /^clear\(osc\(/);
  assert.deepEqual(shader.functions.map(({ name }) => name), ["osc", "clear"]);
});

test("snapshots branches and emits one clamped uniform per used parameter", () => {
  const shader = compileSinglePass(({ osc, parameter }) => {
    const base = osc(1e-38, 0, -10);
    const mix = parameter("mix", 0.5);
    parameter("unused", 1);
    const first = osc(10).blend(base, mix);
    base.rotateDeg(90);
    first.blend(base, parameter("mix", 0.5)).out();
  });
  assert.deepEqual(shader.uniforms, [{ name: "u_hydra_mix", type: "float", value: 0.5 }]);
  assert.equal(shader.colorExpression.match(/clamp\(u_hydra_mix, 0\.0, 1\.0\)/g)?.length, 2);
  assert.equal(shader.colorExpression.match(/rotateDeg\(/g)?.length, 1);
  assert.equal(shader.colorExpression.match(/9\.999999350456404e-39/g)?.length, 2);
  const osc = shader.functions.find(({ name }) => name === "osc")!.source;
  assert.match(osc, /\(_st\.x \+ time \* sync\) \* frequency/);
  assert.doesNotMatch(osc, /offset\s*\/\s*frequency/);
});

test("binds repeated parameter IDs to the same ordered GLSL and WGSL controls", () => {
  const source = `
    const trail = param("trail", 0.55);
    param("unused", 1);
    const base = osc(8).rotateDeg(13).modulate(osc(6).rotateRad(-0.15), 0.12);
    base.blend(src(o0), trail)
      .blend(osc(11), param("alpha", 0.125))
      .blend(src(o0), param("trail", 0.55)).out();
  `;
  const graph = evaluateHydraPatch(source);
  const result = compileHydra(graph, source);
  assert.deepEqual(result, compileHydra(graph, source));
  assert.ok(result.directWgsl);
  const shaders = { glsl: result.fragment, wgsl: result.directWgsl.fragment };
  const names = ["u_hydra_alpha", "u_hydra_trail"];
  assert.deepEqual([...shaders.glsl.matchAll(/^uniform float (u_hydra_\w+) = /gm)].map(match => match[1]), names);
  assert.deepEqual([...shaders.wgsl.matchAll(/^    @align\(16\) (u_hydra_\w+): f32,/gm)].map(match => match[1]), names);
  assert.match(shaders.wgsl, /^\/\/ VOSC Hydra defaults: u_hydra_alpha=0\.125,u_hydra_trail=0\.550000011920929/);
  for (const shader of Object.values(shaders)) {
    assert.doesNotMatch(shader, /u_hydra_unused/);
    assert.equal(shader.match(/clamp\( u_hydra_trail,/g)?.length, 2);
  }
});

test("bounds expression growth before nested modulations duplicate coordinates", () => {
  assert.throws(() => compileSinglePass(({ osc }) => {
    const patch = osc();
    for (let i = 0; i < 18; i++) patch.modulate(osc(), 0.2);
    patch.out();
  }), /expression exceeds 64 KiB/);
});

test("rejects oversized branch snapshots before building a signal graph", () => {
  assert.throws(() => compileSinglePass(({ osc }) => {
    const patch = osc(Infinity);
    for (let i = 0; i < 16; i++) patch.blend(patch, 0.5);
    patch.out();
  }), /expression exceeds 64 KiB/);
});

test("rejects missing, repeated and targeted outputs and unsupported operands", () => {
  assert.throws(() => compileSinglePass(({ osc }) => { osc(); }), /exactly one/);
  assert.throws(() => compileSinglePass(({ osc }) => {
    osc().out();
    try { osc().out(); } catch {}
  }), /exactly one/);
  assert.throws(() => compileSinglePass(({ osc }) => {
    try { osc().out(0); } catch {}
    osc().out();
  }), /exactly one/);
  assert.throws(() => compileSinglePass(({ osc }) => {
    try { osc(Infinity).out(); } catch {}
    osc().out();
  }), /exactly one/);
  assert.throws(() => compileSinglePass(({ osc }) => Reflect.apply(osc, undefined, [() => 0]).out()), /finite float32/);
  assert.throws(() => compileSinglePass(({ osc }) => Reflect.apply(osc, undefined, [[1, 2]]).out()), /finite float32/);
  assert.throws(() => compileSinglePass(({ osc }) => osc(Infinity).out()), /finite float32/);
  assert.throws(() => compileSinglePass(({ osc, parameter }) =>
    Reflect.apply(osc, undefined, [parameter("mix", 0.5)]).out()), /finite float32/);
  assert.throws(() => compileSinglePass(({ osc }) => osc(1e-50).out()), /finite float32/);
});
