import type { ColorTransform } from "vosc-triode-compiler";
import { transforms } from "vosc-triode-transforms";

export const HYDRA_SOURCE_LIMIT = 128 * 1024;
export const HYDRA_EXCHANGE_LIMIT = 64 * 1024;
export const HYDRA_EMITTER_VERSION = 2;
export const HYDRA_TSL_EMITTER_VERSION = 3;
export const HYDRA_DEPTH_LIMIT = 32;
export const HYDRA_OPERATION_LIMIT = 128;
export const HYDRA_PARAMETER_LIMIT = 16;
export const HYDRA_COLOR_BODY_LIMIT = 16 * 1024;

export class UnsupportedHydraOperation extends Error {}

export type HydraLocation = { line: number; column: number };
export function hydraNumber(value: unknown, label: string, minimum = -10000, maximum = 10000) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < minimum || value > maximum ||
      (value !== 0 && Math.fround(value) === 0)) {
    throw new Error(`${label} requires a finite GLSL float between ${minimum} and ${maximum}.`);
  }
  return value;
}

export function hydraTransformNumber(transform: string, input: string, value: unknown) {
  const label = `${transform} ${input}`;
  if (transform === "osc" && input === "frequency") {
    const frequency = hydraNumber(value, label, 0);
    if (frequency === 0) throw new Error("osc frequency must be positive.");
    return frequency;
  }
  return transform === "blend" ? hydraNumber(value, label, 0, 1) : hydraNumber(value, label);
}

export function hydraParameterId(value: unknown) {
  if (typeof value !== "string" || !/^[a-z][a-z0-9_]{0,31}$/.test(value)) {
    throw new Error("param ID must start with a lowercase letter and use up to 32 lowercase letters, digits or underscores.");
  }
  return value;
}

export function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function fields(value: Record<string, unknown>, expected: readonly string[]) {
  return Object.keys(value).length === expected.length && expected.every(key => Object.hasOwn(value, key));
}

export function validHydraLocation(value: unknown, source: readonly string[]): value is HydraLocation {
  if (!value || typeof value !== "object") return false;
  const { line, column } = value as HydraLocation;
  return Number.isInteger(line) && line >= 1 && line <= source.length &&
    Number.isInteger(column) && column >= 1 && column <= source[line - 1].length + 1;
}

export function parseHydraWorkerError(reply: unknown, source: string) {
  if (!record(reply) || !Object.hasOwn(reply, "error")) return null;
  const error = reply.error;
  if (!fields(reply, ["error"]) || !record(error) || !fields(error, ["code", "message", "location"])) {
    throw new Error("Invalid Hydra worker error.");
  }
  const { code, message, location } = error;
  if ((code !== "hydra_syntax" && code !== "hydra_unsupported" && code !== "hydra_evaluation") ||
      typeof message !== "string" || message.length > 2048) throw new Error("Invalid Hydra worker error.");
  if (location === null) return { code, message };
  if (!record(location) || !fields(location, ["line", "column"]) ||
      !validHydraLocation(location, source.split(/\r\n|[\n\r\u2028\u2029]/))) {
    throw new Error("Invalid Hydra worker error location.");
  }
  return { code, message, location: { line: location.line, column: location.column } };
}

export function hydraTransform(name: string | symbol) {
  return typeof name === "string" && Object.hasOwn(transforms, name) ? transforms[name] : undefined;
}

const previousFrameName = "voscPrevious";
const previousFrameSampler = "u_vosc_previous";
const customName = /^[A-Za-z][A-Za-z_0-9]{0,63}$/;
const glslTypes = new Set(["bool", "int", "uint", "float", ...["b", "i", "u", ""].flatMap(prefix =>
  [2, 3, 4].map(size => `${prefix}vec${size}`)), "mat2", "mat3", "mat4"]);
const intrinsics = new Set([
  "radians", "degrees", "sin", "cos", "tan", "asin", "acos", "atan", "pow", "exp", "log", "exp2", "log2", "sqrt",
  "inversesqrt", "abs", "sign", "floor", "trunc", "round", "ceil", "fract", "mod", "min", "max", "clamp", "mix",
  "step", "smoothstep", "length", "distance", "dot", "cross", "normalize", "reflect", "refract",
  "lessThan", "lessThanEqual", "greaterThan", "greaterThanEqual", "equal", "notEqual", "any", "all", "not",
]);
// Desktop GLSL 3.30, section 3.6, including words reserved for future use.
const glslKeywords = `
  attribute const uniform varying layout centroid flat smooth noperspective
  break continue do for while switch case default if else in out inout
  float int void bool true false invariant discard return
  mat2 mat3 mat4 mat2x2 mat2x3 mat2x4 mat3x2 mat3x3 mat3x4 mat4x2 mat4x3 mat4x4
  vec2 vec3 vec4 ivec2 ivec3 ivec4 bvec2 bvec3 bvec4 uint uvec2 uvec3 uvec4
  lowp mediump highp precision
  sampler1D sampler2D sampler3D samplerCube sampler1DShadow sampler2DShadow samplerCubeShadow
  sampler1DArray sampler2DArray sampler1DArrayShadow sampler2DArrayShadow
  isampler1D isampler2D isampler3D isamplerCube isampler1DArray isampler2DArray
  usampler1D usampler2D usampler3D usamplerCube usampler1DArray usampler2DArray
  sampler2DRect sampler2DRectShadow isampler2DRect usampler2DRect
  samplerBuffer isamplerBuffer usamplerBuffer
  sampler2DMS isampler2DMS usampler2DMS sampler2DMSArray isampler2DMSArray usampler2DMSArray
  struct
  common partition active asm class union enum typedef template this packed goto
  inline noinline volatile public static extern external interface
  long short double half fixed unsigned superp input output
  hvec2 hvec3 hvec4 dvec2 dvec3 dvec4 fvec2 fvec3 fvec4 sampler3DRect filter
  image1D image2D image3D imageCube iimage1D iimage2D iimage3D iimageCube
  uimage1D uimage2D uimage3D uimageCube image1DArray image2DArray
  iimage1DArray iimage2DArray uimage1DArray uimage2DArray
  image1DShadow image2DShadow image1DArrayShadow image2DArrayShadow
  imageBuffer iimageBuffer uimageBuffer sizeof cast namespace using row_major
`.trim().split(/\s+/);
const reserved = new Set([
  ...Object.keys(transforms), ...glslKeywords, ...intrinsics, ...Object.getOwnPropertyNames(Object.prototype),
  "setFunction", "param", "parameter", "then", "main", "time", "resolution", "st", "hydraColor",
  "out", "src", "prev", "noise", "shape", "gradient", "solid", "render", "camera", "s0", "o0",
  previousFrameName, previousFrameSampler,
]);

export function validCustomName(name: unknown): name is string {
  return typeof name === "string" && customName.test(name) && !reserved.has(name) &&
    !name.startsWith("u_hydra_") && !name.startsWith("gl_") && !name.includes("__");
}

export function tokens(source: string) {
  const scanner = /\s+|\/\/[^\n\r]*|\/\*[\s\S]*?\*\/|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?[uU]?|[A-Za-z_]\w*|[{}(),;.+*\/%!?:<>=&|\-]/gy;
  const result: string[] = [];
  for (let index = 0; index < source.length;) {
    scanner.lastIndex = index;
    const match = scanner.exec(source);
    if (!match) throw new Error("Custom color transforms require renderer-independent GLSL.");
    index = scanner.lastIndex;
    if (!/^\s|^\/[/\*]/.test(match[0])) result.push(match[0]);
  }
  return result;
}

export function validateColorBody(source: string, inputs: readonly string[]) {
  if (new TextEncoder().encode(source).length > HYDRA_COLOR_BODY_LIMIT) {
    throw new Error("Custom color transform body exceeds 16 KiB.");
  }
  const parts = tokens(source);
  const locals = new Set(inputs);
  const protectedNames = new Set(inputs);
  for (let index = 0; index + 1 < parts.length; index++) {
    if (glslTypes.has(parts[index]) && validCustomName(parts[index + 1]) && !protectedNames.has(parts[index + 1])) {
      locals.add(parts[index + 1]);
    }
  }
  const delimiters: string[] = [];
  parts.forEach((part, index) => {
    if (part === "(" || part === "{") delimiters.push(part);
    if ((part === ")" && delimiters.pop() !== "(") || (part === "}" && delimiters.pop() !== "{")) {
      throw new Error("Custom color transform has unbalanced delimiters.");
    }
    if (!/^[A-Za-z_]/.test(part)) return;
    const isSwizzle = parts[index - 1] === "." && /^(?:[rgba]{1,4}|[xyzw]{1,4}|[stpq]{1,4})$/.test(part);
    if (isSwizzle || locals.has(part) || glslTypes.has(part) || intrinsics.has(part) ||
        ["_c0", "time", "resolution", "const", "return", "if", "else", "true", "false"].includes(part)) return;
    throw new Error(`Unsupported custom color dependency "${part}".`);
  });
  if (delimiters.length) throw new Error("Custom color transform has unbalanced delimiters.");
}

export type HydraNode = {
  name: string;
  args: (number | string)[];
  input: number | null;
  other: number | null;
  location: HydraLocation | null;
};

type CustomColor = { definition: ColorTransform; location: HydraLocation | null };
export type HydraGraph = {
  version: 1;
  nodes: HydraNode[];
  root: number;
  display: number | null;
  parameters: [string, number][];
  custom: CustomColor[];
};

// Treat the worker's entire JSON reply as input. Edges address earlier nodes,
// and the limits count replayed operations as well as serialized nodes.
export function parseHydraGraph(graph: unknown, source: string): HydraGraph {
  const invalid = (detail: string): never => { throw new Error(`Invalid Hydra graph: ${detail}.`); };
  const sourceLines = source.split(/\r\n|[\n\r\u2028\u2029]/);
  function location(value: unknown): HydraLocation | null {
    if (value === null) return null;
    if (!record(value) || !fields(value, ["line", "column"]) || !validHydraLocation(value, sourceLines)) {
      return invalid("invalid source location");
    }
    return { line: value.line, column: value.column };
  }
  function index(value: unknown, bound: number) {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value >= bound) {
      return invalid("invalid operation reference");
    }
    return value;
  }
  if (!record(graph) || !fields(graph, ["version", "nodes", "root", "display", "parameters", "custom"]) ||
      graph.version !== 1 || !Array.isArray(graph.nodes) || !Array.isArray(graph.custom) ||
      !Array.isArray(graph.parameters) || graph.parameters.length > HYDRA_PARAMETER_LIMIT ||
      graph.nodes.length + graph.custom.length > HYDRA_OPERATION_LIMIT) {
    return invalid("unexpected graph structure or limits");
  }
  const parameters = new Map<string, number>();
  for (const entry of graph.parameters) {
    if (!Array.isArray(entry) || entry.length !== 2) return invalid("invalid parameter declaration");
    const id = hydraParameterId(entry[0]);
    if (parameters.has(id)) return invalid("duplicate parameter ID");
    parameters.set(id, hydraNumber(entry[1], "param default", 0, 1));
  }

  const custom = new Map<string, CustomColor>();
  const bytes = new TextEncoder();
  let bodyBytes = 0;
  for (const item of graph.custom) {
    if (!record(item) || !fields(item, ["definition", "location"])) return invalid("invalid custom transform");
    const value = item.definition;
    if (!record(value) || !fields(value, ["name", "type", "inputs", "glsl"]) || value.type !== "color" ||
        !validCustomName(value.name) || custom.has(value.name) || !Array.isArray(value.inputs) ||
        value.inputs.length > 16 || typeof value.glsl !== "string") return invalid("invalid custom color definition");
    bodyBytes += bytes.encode(value.glsl).length;
    if (bodyBytes > HYDRA_EXCHANGE_LIMIT) return invalid("custom color bodies exceed 64 KiB");
    const names = new Set<string>();
    const inputs = value.inputs.map((input: unknown) => {
      if (!record(input) || !fields(input, ["name", "type", "default"]) || input.type !== "float" ||
          !validCustomName(input.name) || names.has(input.name)) return invalid("invalid custom color input");
      names.add(input.name);
      return { name: input.name, type: "float" as const, default: hydraNumber(input.default, "custom color default") };
    });
    validateColorBody(value.glsl, [...names]);
    custom.set(value.name, { definition: { name: value.name, type: "color", inputs, glsl: value.glsl },
      location: location(item.location) });
  }

  const sizes: { depth: number; expanded: number }[] = [];
  const nodes = graph.nodes.map((item: unknown, position): HydraNode => {
    if (!record(item) || !fields(item, ["name", "args", "input", "other", "location"]) ||
        typeof item.name !== "string" || !Array.isArray(item.args)) return invalid("invalid operation");
    const { name, args } = item;
    const builtin = hydraTransform(name);
    const isSource = builtin?.type === "src" || name === "src";
    const isCombine = builtin?.type === "combine" || builtin?.type === "combineCoord";
    const input = isSource ? null : index(item.input, position);
    const other = isCombine ? index(item.other, position) : null;
    if ((isSource && item.input !== null) || (!isCombine && item.other !== null)) return invalid("unexpected operation link");
    let normalized: (number | string)[];
    if (name === "src" && args.length === 0) {
      normalized = [];
    } else if (builtin && args.length === builtin.inputs.length) {
      normalized = builtin.inputs.map(({ name: input }, i) => {
        const value = args[i];
        return name === "blend" && typeof value === "string" && parameters.has(value)
          ? value : hydraTransformNumber(name, input, value);
      });
    } else {
      const transform = custom.get(name)?.definition;
      if (!transform || args.length !== transform.inputs.length) return invalid("unsupported operation or arity");
      normalized = args.map((value, i) => hydraNumber(value, `${name} ${transform.inputs[i].name}`));
    }
    const previous = input === null ? undefined : sizes[input];
    const branch = other === null ? undefined : sizes[other];
    const depth = 1 + Math.max(previous?.depth ?? 0, branch?.depth ?? 0);
    const expanded = 1 + (previous?.expanded ?? 0) + (branch?.expanded ?? 0);
    if (expanded > HYDRA_OPERATION_LIMIT || depth > HYDRA_DEPTH_LIMIT) return invalid("operation count or depth exceeds limits");
    sizes.push({ depth, expanded });
    return { name, args: normalized, input, other, location: location(item.location) };
  });
  const root = index(graph.root, nodes.length);
  const display = graph.display === null ? null : index(graph.display, nodes.length);
  if (display !== null && sizes[root].expanded + sizes[display].expanded > HYDRA_OPERATION_LIMIT) {
    return invalid("two-output graph exceeds 128 expanded operations");
  }
  return { version: 1, nodes, root, display, parameters: [...parameters], custom: [...custom.values()] };
}
