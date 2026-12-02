import type { ColorTransform } from "vosc-triode-compiler";
import { transforms, type TransformInput } from "vosc-triode-transforms";
import {
  HYDRA_DEPTH_LIMIT, HYDRA_OPERATION_LIMIT, HYDRA_PARAMETER_LIMIT, HYDRA_EXCHANGE_LIMIT, HYDRA_COLOR_BODY_LIMIT,
  hydraNumber, hydraParameterId, hydraTransform, hydraTransformNumber, record,
  UnsupportedHydraOperation, validCustomName, validateColorBody, validHydraLocation,
  type HydraGraph, type HydraLocation,
} from "./hydra-graph";

export { UnsupportedHydraOperation } from "./hydra-graph";

type PatchNode = {
  index: number;
  depth: number;
  expanded: number;
};

const sourceURL = "vosc-hydra-patch.js";
export function patchErrorLocation(error: Error, source: string) {
  // The Function constructor contributes two lines, plus our strict directive.
  const match = error.stack?.match(/\bvosc-hydra-patch\.js:(\d+):(\d+)/);
  if (!match) return null;
  const location = { line: Number(match[1]) - 3, column: Number(match[2]) };
  return validHydraLocation(location, source.split(/\r\n|[\n\r\u2028\u2029]/)) ? location : null;
}

export function evaluateHydraPatch(source: string): HydraGraph {
  const nodes: HydraGraph["nodes"] = [];
  const graphs = new WeakMap<object, PatchNode>();
  const handles = new WeakMap<object, string>();
  const parameters = new Map<string, number>();
  const custom = new Map<string, { definition: ColorTransform; location: HydraLocation | null }>();
  const outputs = new Map<object, PatchNode>();
  let outputError = false;
  const o0: object = Object.freeze(Object.create(null));
  const o1: object = Object.freeze(Object.create(null));
  let operations = 0;
  let customBytes = 0;
  const bytes = new TextEncoder();
  const location = () => patchErrorLocation(new Error(), source);

  function arity(name: string, actual: number, min: number, max = min) {
    if (actual < min || actual > max) {
      throw new Error(`${name} expects ${min === max ? min : `${min}–${max}`} arguments.`);
    }
  }

  function constant(value: unknown, label: string) {
    if (typeof value === "function" || Array.isArray(value)) {
      throw new UnsupportedHydraOperation(`${label} requires a constant scalar. Frame callbacks and array sequences are unsupported.`);
    }
    return value;
  }

  function scalar(value: unknown, label: string, minimum?: number, maximum?: number) {
    return hydraNumber(constant(value, label), label, minimum, maximum);
  }

  function builtinArgs(name: string, inputs: readonly TransformInput[], args: unknown[], first = 0) {
    const values: (number | string)[] = [];
    for (let i = 0; i < inputs.length; i++) {
      const input = inputs[i];
      const given = args[first + i];
      const value = given === undefined ? input.default : given;
      const handle = name === "blend" && value && typeof value === "object" ? handles.get(value) : undefined;
      values.push(handle ?? hydraTransformNumber(name, input.name, constant(value, `${name} ${input.name}`)));
    }
    return values;
  }

  function wrap(name: string, args: (number | string)[], input?: PatchNode, other?: PatchNode) {
    const depth = 1 + Math.max(input?.depth ?? 0, other?.depth ?? 0);
    const expanded = 1 + (input?.expanded ?? 0) + (other?.expanded ?? 0);
    if (++operations > HYDRA_OPERATION_LIMIT || expanded > HYDRA_OPERATION_LIMIT || depth > HYDRA_DEPTH_LIMIT) {
      throw new Error("Hydra graph exceeds 128 operations or depth 32.");
    }
    const node = { index: nodes.length, depth, expanded };
    nodes.push({ name, args, input: input?.index ?? null, other: other?.index ?? null, location: location() });
    const surface = Object.freeze({
      out(...args: unknown[]) {
        const target = args.length === 0 ? o0 : args[0];
        if (args.length > 1 || (target !== o0 && target !== o1) || outputs.has(target)) {
          outputError = true;
          throw new UnsupportedHydraOperation(
            "Use exactly one output for each target. Use out() or out(o0) for o0 and out(o1) for the optional second output.");
        }
        outputs.set(target, node);
      },
    });
    const graph = new Proxy(surface, {
      get(target, key) {
        if (key === "out") return target.out;
        const builtin = hydraTransform(key);
        if (typeof key === "string" && builtin && builtin.type !== "src") {
          const combines = builtin.type === "combine" || builtin.type === "combineCoord";
          const first = Number(combines);
          return (...args: unknown[]) => {
            arity(key, args.length, first, first + builtin.inputs.length);
            const other = combines ? args[0] : undefined;
            const branch = other && typeof other === "object" ? graphs.get(other) : undefined;
            if (combines && !branch) throw new UnsupportedHydraOperation(`${key} requires another single-pass chain.`);
            return wrap(key, builtinArgs(key, builtin.inputs, args, first), node, branch);
          };
        }
        const entry = typeof key === "string" ? custom.get(key) : undefined;
        if (entry) {
          return (...args: unknown[]) => {
            const { name, inputs } = entry.definition;
            arity(name, args.length, 0, inputs.length);
            return wrap(name, inputs.map((input, index) =>
              scalar(args[index] === undefined ? input.default : args[index], `${name} ${input.name}`)), node);
          };
        }
        throw new UnsupportedHydraOperation(`Unsupported Hydra operation "${String(key)}".`);
      },
    });
    graphs.set(graph, node);
    return graph;
  }

  function osc(...args: unknown[]) {
    const { inputs } = transforms.osc;
    arity("osc", args.length, 0, inputs.length);
    return wrap("osc", builtinArgs("osc", inputs, args));
  }

  function src(...args: unknown[]) {
    if (args.length !== 1 || args[0] !== o0) {
      throw new UnsupportedHydraOperation("Hydra supports only src(o0) for sampling between frames or passes.");
    }
    return wrap("src", []);
  }

  function param(...args: unknown[]) {
    arity("param", args.length, 2);
    const id = hydraParameterId(args[0]);
    const value = scalar(args[1], "param default", 0, 1);
    if (parameters.has(id) && parameters.get(id) !== value) throw new Error(`Conflicting defaults for param "${id}".`);
    parameters.set(id, value);
    if (parameters.size > HYDRA_PARAMETER_LIMIT) throw new Error("Hydra supports at most 16 parameters.");
    const handle = Object.freeze(Object.create(null));
    handles.set(handle, id);
    return handle;
  }

  function setFunction(...args: unknown[]) {
    arity("setFunction", args.length, 1);
    const definition = args[0];
    if (!record(definition) || definition.type !== "color" || !validCustomName(definition.name) ||
        custom.has(definition.name) || !Array.isArray(definition.inputs) || definition.inputs.length > 16 ||
        typeof definition.glsl !== "string" || Object.keys(definition).some(key =>
          !["name", "type", "inputs", "glsl"].includes(key))) {
      throw new UnsupportedHydraOperation("Expected one uniquely named single-pass color transform with float inputs.");
    }
    const bodyBytes = bytes.encode(definition.glsl).length;
    if (bodyBytes > HYDRA_COLOR_BODY_LIMIT || customBytes + bodyBytes > HYDRA_EXCHANGE_LIMIT) {
      throw new UnsupportedHydraOperation("Custom color transforms are limited to 16 KiB each and 64 KiB total.");
    }
    const names = new Set<string>();
    const inputs = definition.inputs.map((input: unknown) => {
      if (!record(input) || !validCustomName(input.name) || names.has(input.name) || input.type !== "float" ||
          Object.keys(input).some(key => !["name", "type", "default"].includes(key))) {
        throw new UnsupportedHydraOperation("Expected unique named float inputs for the custom color transform.");
      }
      names.add(input.name);
      return { name: input.name, type: input.type, default: scalar(input.default, `${input.name} default`) } as const;
    });
    try {
      validateColorBody(definition.glsl, [...names]);
    } catch (error) {
      throw new UnsupportedHydraOperation(error instanceof Error ? error.message : "Unsupported custom color body.");
    }
    if (++operations > HYDRA_OPERATION_LIMIT) throw new Error("Hydra supports at most 128 operations.");
    customBytes += bodyBytes;
    custom.set(definition.name,
      { definition: { name: definition.name, type: "color", inputs, glsl: definition.glsl }, location: location() });
  }

  // Keep patch declarations in their own scope without shifting diagnostic lines.
  const patch = new Function("osc", "param", "setFunction", "src", "o0", "o1",
    `"use strict"; {\n${source}\n}\n//# sourceURL=${sourceURL}`);
  if (patch(osc, param, setFunction, src, o0, o1) !== undefined) throw new Error("Hydra patch must finish synchronously with out().");
  const root = outputs.get(o0);
  const display = outputs.get(o1);
  if (!root || outputError) throw new UnsupportedHydraOperation("Hydra requires exactly one output targeting o0 using out() or out(o0).");
  if (display && root.expanded + display.expanded > HYDRA_OPERATION_LIMIT) {
    throw new Error("The two-output Hydra graph exceeds 128 expanded operations.");
  }

  return { version: 1, nodes, root: root.index, display: display?.index ?? null,
    parameters: [...parameters], custom: [...custom.values()] };
}
