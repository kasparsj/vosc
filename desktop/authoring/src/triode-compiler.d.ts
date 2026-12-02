declare module "vosc-triode-compiler" {
  export interface Chain {
    [operation: string]: (...args: unknown[]) => Chain;
  }
  export interface ColorTransform {
    name: string;
    type: "color";
    inputs: { name: string; type: "float"; default: number }[];
    glsl: string;
  }
  export interface SinglePassApi {
    osc(...args: number[]): Chain;
    previousFrame(): Chain;
    setFunction(definition: ColorTransform): void;
    parameter(id: string, value: number): object;
  }
  export function compileSinglePass(build: (api: SinglePassApi) => void): {
    colorExpression: string;
    readsPreviousFrame: boolean;
    functions: { name: string; source: string }[];
    uniforms: { name: string; type: "float"; value: number }[];
  };
  export type VoscSignalGraph =
    Parameters<typeof import("../build/triode/source/src/tsl/export-signal.js").emitSignalFunction<"o0", string>>[0];
  export function compileVoscTsl(graph: VoscSignalGraph, defaults: ReadonlyMap<string, number>): { glsl: string; wgsl: string };
}

declare module "vosc-triode-identity" {
  export const TRIODE_COMPILER_ID: string;
}

declare module "vosc-triode-transforms" {
  export type TransformInput = { readonly name: string; readonly default: number };
  export type Transform = {
    readonly type: "src" | "coord" | "combine" | "combineCoord";
    readonly inputs: readonly TransformInput[];
  };
  export const transforms: Readonly<Record<string, Transform>>;
}
