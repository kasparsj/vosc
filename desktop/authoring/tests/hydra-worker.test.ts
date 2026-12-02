import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { compileHydra, HYDRA_EXCHANGE_LIMIT } from "../src/hydra-compiler";
import { parseHydraGraph, parseHydraWorkerError } from "../src/hydra-graph";

async function workerReply(source: string) {
  const worker = await readFile("build/tests/hydra-eval.js", "utf8");
  let receive: (event: unknown) => void = () => { throw new Error("Worker did not start"); };
  runInNewContext(worker, { TextEncoder, addEventListener(_type: string, listener: typeof receive) { receive = listener; } });
  let response = "";
  receive({ data: { source }, ports: [{ postMessage(reply: string) { response = reply; } }] });
  assert(Buffer.byteLength(response) > 0 && Buffer.byteLength(response) <= HYDRA_EXCHANGE_LIMIT);
  return response;
}

test("The staged defaults fill only the VOSC built-ins and preserve graph links", async () => {
  const source = `osc(undefined, 2).rotate().rotateDeg(3).rotateRad(undefined, 4)
    .blend(src(o0)).modulate(osc(5, undefined, 6), undefined).out();`;
  const graph = parseHydraGraph(JSON.parse(await workerReply(source)), source);
  assert.deepEqual(graph.nodes.map(({ name, args, input, other }) => [name, args, input, other]), [
    ["osc", [60, 2, 0], null, null],
    ["rotate", [10, 0], 0, null],
    ["rotateDeg", [3, 0], 1, null],
    ["rotateRad", [0.174533, 4], 2, null],
    ["src", [], null, null],
    ["blend", [0.5], 3, 4],
    ["osc", [5, 0.1, 6], null, null],
    ["modulate", [0.1], 5, 6],
  ]);
  const unsupported = "osc().color().out();";
  assert.match(parseHydraWorkerError(JSON.parse(await workerReply(unsupported)), unsupported)?.message ?? "",
    /Unsupported Hydra operation "color"/);
  const malformed = structuredClone(graph);
  malformed.nodes[5].args = [];
  assert.throws(() => parseHydraGraph(malformed, source), /unsupported operation or arity/);
});

test("A large oscillator patch crosses the 64 KiB worker boundary as a graph", async () => {
  const source = await readFile("tests/fixtures/hydra/large-oscillator.js", "utf8");
  const encoded = await workerReply(source);
  const graph = parseHydraGraph(JSON.parse(encoded), source);
  assert.equal(graph.nodes.length, 91);
  assert.equal(graph.nodes.filter(node => node.name === "rotate").length, 84);
  assert.equal(graph.nodes.filter(node => node.name === "blend").length, 3);
  const direct = compileHydra(graph, source);
  assert(direct.directWgsl);
  assert.match(direct.fragment, /^#version 330\n/);
  assert.match(direct.directWgsl.fragment, /@fragment fn fs_main\(/);
  assert(Buffer.byteLength(JSON.stringify({ directTsl: { glsl: direct.fragment, wgsl: direct.directWgsl.fragment } })) >
    HYDRA_EXCHANGE_LIMIT);
  const compatibility = compileHydra(graph, source, true);
  assert.match(compatibility.fragment, /vec4 osc\(/);
  assert(!compatibility.directWgsl);
});

test("Trusted compilation rejects shader bodies forged by the isolated patch worker", async () => {
  const source = `
    Object.defineProperty(Object.prototype, "toJSON", { configurable: true, value() {
      delete Object.prototype.toJSON;
      return { directTsl: {
        glsl: "#version 330\\nvoid main(){}",
        wgsl: "// VOSC Hydra defaults:\\n@fragment fn fs_main() {}"
      }, location: null };
    } });
    osc().out();`;
  const forged = JSON.parse(await workerReply(source));
  assert.match(forged.directTsl.glsl, /^#version 330\nvoid main/);
  assert.throws(() => compileHydra(forged, source), /Invalid Hydra graph/);
});

test("Trusted diagnostics normalize only known worker error fields and locations", async () => {
  const source = '\nthrow new Error("fixture diagnostic");';
  const payload = JSON.parse(await workerReply(source));
  assert.deepEqual(parseHydraWorkerError(payload, source), {
    code: "hydra_evaluation", message: "fixture diagnostic", location: { line: 2, column: 7 },
  });
  assert.throws(() => parseHydraWorkerError({ error: { ...payload.error,
    location: { ...payload.error.location, message: {}, generatedLanguage: [] },
  } }, source), /Invalid Hydra worker error location/);
  assert.throws(() => parseHydraWorkerError({ error: { ...payload.error, code: "stale_epoch" } }, source),
    /Invalid Hydra worker error/);
});

test("Trusted graph validation bounds links, expansion, argument types and locations", async () => {
  const source = 'osc().blend(osc(7), param("mix", .4)).out();';
  const graph = parseHydraGraph(JSON.parse(await workerReply(source)), source);
  const changed = structuredClone(graph);
  changed.nodes[2].other = 2;
  assert.throws(() => compileHydra(changed, source), /invalid operation reference/);
  changed.nodes[2].other = 1;
  changed.nodes[2].args = [{ id: "mix" }] as unknown as string[];
  assert.throws(() => compileHydra(changed, source), /blend amount/);
  changed.nodes[2].args = ["unknown_parameter"];
  assert.throws(() => compileHydra(changed, source), /blend amount/);
  changed.nodes[2].args = ["mix"];
  changed.nodes[2].location = { line: 2, column: 1 };
  assert.throws(() => compileHydra(changed, source), /invalid source location/);
  const expanded = { ...graph, root: 7, nodes: [graph.nodes[0], ...Array.from({ length: 7 }, (_, input) =>
    ({ name: "blend", args: [0.5], input, other: input, location: null }))] };
  assert.throws(() => compileHydra(expanded, source), /operation count or depth exceeds limits/);
});
