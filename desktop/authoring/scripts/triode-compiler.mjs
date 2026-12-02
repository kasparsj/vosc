// The runtime consumes exact staged bytes. It never resolves a Triode checkout.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { version } from "esbuild";

export const editor = new URL("../", import.meta.url);
export const pinPath = new URL("triode-compiler-pin.json", editor);
export const stagePath = new URL("build/triode/", editor);
export const entry = "src/vosc-single-pass.js";
export const adapterSource = "compiler/vosc-single-pass.js";
export const legacyShaderRevision = "2c60e1eeed824ae88390605d5f466d06167c13c1";
export const legacyShaderInputs = ["src/generate-glsl.js", "src/glsl/single-pass-transforms.js", "src/types.js"];
export const triodeInputs = [
  "src/graph/definitions.js", "src/graph/index.js", "src/graph/signal.js",
  "src/lib/array-utils.js", "src/lib/easing-functions.js", "src/tsl/export-signal.js",
  "src/tsl/pattern-noise.js", "src/tsl/signal-node.js", "src/tsl/transforms.js",
];
export const compilerTypeFiles = ["src/graph/index.d.ts", "src/tsl/export-signal.d.ts"];
export const threeInputs = ["core", "module", "tsl", "webgpu"].map(name => `node_modules/three/build/three.${name}.js`);
export const threeMetadataFiles = ["node_modules/three/LICENSE", "node_modules/three/package.json"];
export const compilerInputs = [...threeInputs, ...triodeInputs, ...legacyShaderInputs, entry, "src/vosc-tsl.js"].sort();
export const metadataFiles = ["LICENSE", "NOTICE", "package.json", "package-lock.json"];
export const disposition = "private-qualification-only";
export const reviewedRevision = "fdd9421dab4b119131c8bec54fe88965949b179f";
export const reviewedProofSha256 = "4de6fb6eb84fe472515a1d70bcd8d85aeb2d5acfd90d84c32c48d3d557795260";
export const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

const digestPattern = /^[0-9a-f]{64}$/;
const revisionPattern = /^[0-9a-f]{40}$/;
const definitionPath = "src/graph/definitions.js";
const hydraOperations = {
  osc: "src", rotate: "coord", rotateDeg: "coord", rotateRad: "coord",
  blend: "combine", modulate: "combineCoord",
};

async function projectHydraTransforms(source) {
  // The staged catalogue is a self-contained module. Only its data enters the Editor bundles.
  const { transformDefinitions } = await import(`data:text/javascript;base64,${source.toString("base64")}`);
  return Object.fromEntries(Object.entries(hydraOperations).map(([name, type]) => {
    const definition = transformDefinitions.find(item => item.name === name);
    if (definition?.type !== type) throw new Error(`Unexpected staged Triode transform: ${name}.`);
    const combines = type === "combine" || type === "combineCoord";
    if (combines && (definition.inputs[0]?.type !== "vec4" || definition.inputs[0]?.name !== "color")) {
      throw new Error(`Unexpected staged Triode operand: ${name}.`);
    }
    const inputs = definition.inputs.slice(Number(combines)).map(input => {
      if (input.type !== "float" || !/^[A-Za-z_]\w*$/.test(input.name) || !Number.isFinite(input.default)) {
        throw new Error(`Unexpected staged Triode scalar input: ${name}.`);
      }
      return { name: input.name, default: input.default };
    });
    return [name, { type, inputs }];
  }));
}

export async function readPin() {
  let pin;
  try {
    pin = JSON.parse(await readFile(pinPath, "utf8"));
  } catch (error) {
    throw new Error("Cannot read the Triode compiler pin (triode-compiler-pin.json).", { cause: error });
  }
  if (!pin || pin.schemaVersion !== 3 || pin.entry !== entry || pin.adapterSource !== adapterSource ||
      pin.legacyShaderRevision !== legacyShaderRevision ||
      pin.esbuild !== version ||
      pin.baseRevision !== reviewedRevision || pin.distribution !== disposition ||
      !revisionPattern.test(pin.compilerRevision) || pin.proofSha256 !== reviewedProofSha256 ||
      pin.externalDistribution !== "pending-disposition" || !digestPattern.test(pin.bundleSha256) ||
      JSON.stringify(pin.compilerInputs) !== JSON.stringify(compilerInputs) ||
      !pin.sourceSha256 || typeof pin.sourceSha256 !== "object" ||
      JSON.stringify(Object.keys(pin.sourceSha256).sort()) !==
        JSON.stringify([...metadataFiles, ...threeMetadataFiles, ...compilerInputs, ...compilerTypeFiles].sort()) ||
      !Object.values(pin.sourceSha256).every((hash) => typeof hash === "string" && digestPattern.test(hash))) {
    throw new Error("Invalid Triode compiler pin or mismatched esbuild version.");
  }
  return pin;
}

export async function readStagedCompiler() {
  const pin = await readPin();
  async function verified(relative, sha256) {
    let bytes;
    try {
      bytes = await readFile(new URL(relative, stagePath));
    } catch (error) {
      throw new Error(`Missing Triode compiler input build/triode/${relative}. Run node scripts/stage-triode.mjs <triode-checkout> or stage the verified compiler artifact.`, { cause: error });
    }
    if (digest(bytes) !== sha256) throw new Error(`Triode compiler input SHA-256 mismatch: build/triode/${relative}.`);
    return bytes;
  }
  const [bundle, definitionSource] = await Promise.all([
    verified("compiler.mjs", pin.bundleSha256),
    verified(`source/${definitionPath}`, pin.sourceSha256[definitionPath]),
    ...Object.entries(pin.sourceSha256).filter(([path]) => path !== definitionPath)
      .map(([path, sha256]) => verified(`source/${path}`, sha256)),
  ]);
  return { pin, bundle: bundle.toString("utf8"), transforms: await projectHydraTransforms(definitionSource) };
}

export function compilerPlugin({ pin, bundle, transforms }, { includeCompiler = true } = {}) {
  const modules = {
    "vosc-triode-compiler": bundle,
    "vosc-triode-identity": `export const TRIODE_COMPILER_ID = ${JSON.stringify(pin.bundleSha256)};\n`,
    "vosc-triode-transforms": `export const transforms = ${JSON.stringify(transforms)};\n`,
  };
  return {
    name: "vosc-triode",
    setup(build) {
      build.onResolve({ filter: /^vosc-triode-(compiler|identity|transforms)$/ }, ({ path }) => {
        if (!includeCompiler && path === "vosc-triode-compiler") {
          return { errors: [{ text: "Triode compilation belongs in the trusted Editor main process." }] };
        }
        return { path, namespace: "vosc-triode" };
      });
      build.onLoad({ filter: /.*/, namespace: "vosc-triode" }, ({ path }) => ({
        contents: modules[path],
        resolveDir: fileURLToPath(stagePath),
      }));
    },
  };
}
