import { compileSinglePass, compileVoscTsl, type Chain, type SinglePassApi, type VoscSignalGraph } from "vosc-triode-compiler";
import {
  HYDRA_SOURCE_LIMIT, HYDRA_EXCHANGE_LIMIT, HYDRA_PARAMETER_LIMIT, HYDRA_OPERATION_LIMIT,
  hydraNumber, hydraTransform, parseHydraGraph, record, tokens, UnsupportedHydraOperation,
  validCustomName, validateColorBody, validHydraLocation,
  type HydraGraph, type HydraLocation,
} from "./hydra-graph";

export { HYDRA_SOURCE_LIMIT, HYDRA_EXCHANGE_LIMIT, HYDRA_EMITTER_VERSION, HYDRA_TSL_EMITTER_VERSION,
  HYDRA_PARAMETER_LIMIT, HYDRA_OPERATION_LIMIT, validHydraLocation } from "./hydra-graph";

export type HydraSpan = { firstLine: number; lastLine: number; location: HydraLocation | null };
export type HydraFragment = { fragment: string; spans: HydraSpan[] };
export type HydraCompilation = HydraFragment & { directWgsl?: HydraFragment; legacyArtifact?: () => HydraFragment };

function glsl(value: number) {
  const number = String(Math.fround(value));
  return /[.e]/.test(number) ? number : `${number}.0`;
}

const legacyFunctionArgs = {
  src: "vec2 _st",
  coord: "vec2 _st",
  combine: "vec4 _c0, vec4 _c1",
  combineCoord: "vec2 _st, vec4 _c0",
};
const previousFrameName = "voscPrevious";
const previousFrameSampler = "u_vosc_previous";
const feedbackGuard = ["#ifndef VOSC_SELF_FEEDBACK",
  "#error VOSC self-feedback requires a matching renderer", "#endif"];

export function hasSingleOutputHistory(fragment: string) {
  return fragment.startsWith(["#version 330", ...feedbackGuard, `uniform sampler2D ${previousFrameSampler};`, ""].join("\n"));
}

const currentFrameSampler = "u_vosc_current";
const firstPassMarker = "// VOSC pass o0";
const secondPassMarker = "// VOSC pass o1";
const twoOutputHeader = [
  "#version 330",
  "#ifndef VOSC_HYDRA_TWO_OUTPUT",
  "#error VOSC two-output Hydra requires a matching renderer",
  "#endif",
  firstPassMarker,
];
function emitHydraPass(program: unknown, sourceLines: string[], graphSampler?: string) {
  if (!record(program) || !Array.isArray(program.functions) ||
      !Array.isArray(program.uniforms) ||
      program.uniforms.length > HYDRA_PARAMETER_LIMIT || typeof program.colorExpression !== "string") {
    throw new Error("Invalid Triode single-pass compiler result.");
  }
  const feedback = program.feedback;
  const sampler = graphSampler ?? previousFrameSampler;
  if ((graphSampler && feedback === null) ||
      (feedback !== null && (!record(feedback) || Object.keys(feedback).length !== 1 ||
      (feedback.location !== null && !validHydraLocation(feedback.location, sourceLines))))) {
    throw new Error("Invalid Triode previous-frame source.");
  }
  const functionCount = program.functions.length + Number(feedback !== null);
  if (!functionCount || functionCount > HYDRA_OPERATION_LIMIT) {
    throw new Error("Invalid Triode single-pass compiler result.");
  }
  const lines = ["#version 330"];
  if (feedback) {
    lines.push(...feedbackGuard, `uniform sampler2D ${sampler};`);
  }
  lines.push("uniform float time;", "uniform vec2 resolution;");
  const allowed = new Set(["st", "clamp"]);
  const defaults = new Map<string, number>();
  let previous = "";
  for (const uniform of program.uniforms) {
    if (!record(uniform) || typeof uniform.name !== "string" || !/^u_hydra_[a-z][a-z0-9_]{0,31}$/.test(uniform.name) ||
        uniform.name <= previous || uniform.type !== "float") throw new Error("Invalid Triode scalar parameter.");
    previous = uniform.name;
    allowed.add(uniform.name);
    const value = hydraNumber(uniform.value, "param default", 0, 1);
    defaults.set(uniform.name, value);
    lines.push(`uniform float ${uniform.name} = ${glsl(value)};`);
  }
  lines.push("out vec4 hydraColor;", "");
  const spans: HydraSpan[] = [];
  if (feedback) {
    allowed.add(previousFrameName);
    const firstLine = lines.length + 1;
    lines.push(`vec4 ${previousFrameName}(vec2 st) {`, `    return texture(${sampler}, st);`, "}");
    spans.push({ firstLine, lastLine: lines.length, location: feedback.location as HydraLocation | null });
    lines.push("");
  }
  for (const fn of program.functions) {
    if (!record(fn) || typeof fn.name !== "string" || allowed.has(fn.name) || fn.name === graphSampler || typeof fn.source !== "string" ||
        (fn.location !== null && !validHydraLocation(fn.location, sourceLines))) {
      throw new Error("Invalid Triode shader function or location.");
    }
    const builtin = hydraTransform(fn.name);
    if (!builtin && !validCustomName(fn.name)) throw new Error("Invalid Triode shader function or location.");
    const returnType = builtin?.type === "coord" || builtin?.type === "combineCoord" ? "vec2" : "vec4";
    const signature = /^\s*(vec[24]) ([A-Za-z]\w*)\(([^()]*)\)\s*\{([\s\S]*)\}\s*$/.exec(fn.source);
    if (!signature || signature[2] !== fn.name || signature[1] !== returnType) {
      throw new Error("Invalid Triode shader function declaration.");
    }
    const args = signature[3].split(", ");
    const builtinArgs = builtin && [legacyFunctionArgs[builtin.type], ...builtin.inputs.map(input => `float ${input.name}`)].join(", ");
    const inputNames = args.map(arg => /^(?:float|vec[24]) ([A-Za-z_]\w*)$/.exec(arg)?.[1]);
    if (inputNames.some(name => !name) || (builtinArgs ? signature[3] !== builtinArgs :
      args[0] !== "vec4 _c0" || args.length > 17 || args.slice(1).some((arg, index) =>
        !arg.startsWith("float ") || !validCustomName(inputNames[index + 1])) ||
      new Set(inputNames).size !== inputNames.length)) {
      throw new Error("Invalid Triode shader function inputs.");
    }
    // Triode adds whitespace while wrapping the body. Keep generated lines intact.
    validateColorBody(signature[4].trim(), inputNames as string[]);
    allowed.add(fn.name);
    const firstLine = lines.length + 1;
    lines.push(...fn.source.trim().split(/\r\n|[\n\r]/));
    spans.push({ firstLine, lastLine: lines.length, location: fn.location });
    lines.push("");
  }
  const expression = program.colorExpression;
  if (!expression || !/^[\w.(),+\- ]+$/.test(expression)) throw new Error("Invalid Triode shader expression.");
  const expressionTokens = tokens(expression);
  if (expressionTokens.some(token => /^[A-Za-z_]/.test(token) && !allowed.has(token)) ||
      expressionTokens.includes(previousFrameName) !== (feedback !== null)) {
    throw new Error("Invalid Triode shader expression.");
  }
  if (program.location !== null && !validHydraLocation(program.location, sourceLines)) {
    throw new Error("Invalid Triode expression location.");
  }
  lines.push("void main() {", "    vec2 st = gl_FragCoord.xy / resolution;");
  const expressionLine = lines.length + 1;
  lines.push(`    hydraColor = ${expression};`, "}", "");
  if (program.location) spans.push({ firstLine: expressionLine, lastLine: expressionLine, location: program.location });
  return { lines, spans, defaults };
}

function replayLegacyPass(graph: HydraGraph, root: number, locations: Map<string, HydraLocation | null>) {
  const parameters = new Map(graph.parameters);
  return (api: SinglePassApi) => {
    for (const { definition } of graph.custom) api.setFunction(definition);
    function replay(index: number): Chain {
      const node = graph.nodes[index];
      const prior = locations.get(node.name);
      if (!locations.has(node.name)) locations.set(node.name, node.location);
      else if (prior?.line !== node.location?.line || prior?.column !== node.location?.column) locations.set(node.name, null);
      if (node.input === null) return node.name === "src" ? api.previousFrame() : api.osc(...node.args as number[]);
      const chain = replay(node.input);
      const args = node.args.map(value => typeof value === "string" ? api.parameter(value, parameters.get(value)!) : value);
      return node.other === null ? chain[node.name](...args) : chain[node.name](replay(node.other), ...args);
    }
    replay(root).out();
  };
}

function toTriodeGraph(graph: HydraGraph): VoscSignalGraph {
  const built = new Map<number, VoscSignalGraph>();
  const translate = (index: number): VoscSignalGraph => {
    const cached = built.get(index);
    if (cached) return cached;
    const node = graph.nodes[index];
    let operation: VoscSignalGraph["operations"][number];
    if (node.name === "src") {
      operation = { name: "src", type: "src", inputs: [
        { name: "tex", type: "sampler2D", value: { kind: "texture", reference: "o0" } },
      ] };
    } else {
      const definition = hydraTransform(node.name);
      if (!definition) throw new Error("Unsupported Triode signal operation.");
      const inputs: typeof operation.inputs = definition.inputs.map(({ name }, i) => {
        const argument = node.args[i];
        return { name, type: "float", value: {
          kind: "constant", value: typeof argument === "string" ? { binding: argument } : argument,
        } };
      });
      if (node.other !== null) {
        inputs.unshift({ name: "color", type: "vec4", value: { kind: "signal", graph: translate(node.other) } });
      }
      operation = { name: node.name, type: definition.type, inputs };
    }
    const prior = node.input === null ? [] : translate(node.input).operations;
    const result: VoscSignalGraph = { version: 1, swizzle: null, operations: [...prior, operation] };
    built.set(index, result);
    return result;
  };
  return translate(graph.root);
}

// The pinned compiler runs only in the trusted Editor context. No patch code
// or shader output from the evaluator is accepted here.
export function compileHydra(value: unknown, source: string, legacy = false): HydraCompilation {
  const graph = parseHydraGraph(value, source);
  if (!legacy && graph.display === null && graph.custom.length === 0) {
    const { glsl, wgsl } = compileVoscTsl(toTriodeGraph(graph), new Map(graph.parameters));
    // Triode TSL's generated wrappers and lowered expressions have no source map.
    return { ...checkedArtifact(glsl, []), directWgsl: checkedArtifact(wgsl, []) };
  }
  function compilePass(root: number) {
    const locations = new Map<string, HydraLocation | null>();
    const { readsPreviousFrame, ...shader } = compileSinglePass(replayLegacyPass(graph, root, locations));
    const customLocations = new Map(graph.custom.map(({ definition, location }) => [definition.name, location]));
    const node = graph.nodes[root];
    return { ...shader, feedback: readsPreviousFrame ? { location: locations.get("src") ?? null } : null,
      functions: shader.functions.map(fn => ({
        ...fn, location: customLocations.get(fn.name) ?? locations.get(fn.name) ?? null,
      })), location: node.input === null ? node.location : null };
  }
  const first = compilePass(graph.root);
  if (graph.display === null) return emitHydra(first, source);
  const second = compilePass(graph.display);
  if (!first.feedback || !second.feedback) {
    throw new UnsupportedHydraOperation("A two-output Hydra patch must sample src(o0) in both passes.");
  }
  return emitHydra({ passes: [first, second] }, source);
}

function emitHydra(program: unknown, source: string): HydraFragment {
  const sourceLines = source.split(/\r\n|[\n\r\u2028\u2029]/);
  if (!record(program) || !("passes" in program)) {
    const { lines, spans } = emitHydraPass(program, sourceLines);
    return checkedArtifact(lines.join("\n"), spans);
  }
  if (Object.keys(program).length !== 1 || !Array.isArray(program.passes) || program.passes.length !== 2) {
    throw new Error("Invalid Triode two-output compiler result.");
  }

  const previous = emitHydraPass(program.passes[0], sourceLines, previousFrameSampler);
  const current = emitHydraPass(program.passes[1], sourceLines, currentFrameSampler);
  if ([previous, current].some(pass =>
    pass.lines.includes(firstPassMarker) || pass.lines.includes(secondPassMarker))) {
    throw new Error("Invalid Triode two-output pass framing.");
  }
  for (const [name, value] of current.defaults) {
    if (previous.defaults.has(name) && previous.defaults.get(name) !== value) {
      throw new Error(`Conflicting defaults for shared Hydra uniform "${name}".`);
    }
  }
  if (new Set([...previous.defaults.keys(), ...current.defaults.keys()]).size > HYDRA_PARAMETER_LIMIT) {
    throw new Error("Hydra supports at most 16 parameters across both passes.");
  }

  const previousLines = previous.lines.slice(0, -1); // The last entry represents the fragment's final newline.
  const beforeCurrent = twoOutputHeader.length + previousLines.length + 1;
  const shiftSpans = (spans: HydraSpan[], offset: number) => spans.map(span => ({
    ...span, firstLine: span.firstLine + offset, lastLine: span.lastLine + offset,
  }));
  const spans = [...shiftSpans(previous.spans, twoOutputHeader.length), ...shiftSpans(current.spans, beforeCurrent)];
  if (spans.length > HYDRA_OPERATION_LIMIT) {
    throw new Error("Generated two-output Hydra shader exceeds its source map limit.");
  }
  const fragment = [...twoOutputHeader, ...previousLines, secondPassMarker, ...current.lines].join("\n");
  return checkedArtifact(fragment, spans);
}

function checkedArtifact(fragment: string, spans: HydraSpan[]) {
  const bytes = new TextEncoder();
  if (bytes.encode(fragment).length > HYDRA_SOURCE_LIMIT ||
      bytes.encode(JSON.stringify(spans)).length > HYDRA_EXCHANGE_LIMIT) {
    throw new Error("Generated Hydra shader exceeds its size limit.");
  }
  return { fragment, spans };
}
