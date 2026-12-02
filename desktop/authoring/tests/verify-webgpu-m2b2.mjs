import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createSocket } from "node:dgram";
import { createWriteStream } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs, promisify } from "node:util";
import { verifyFeedbackEcho } from "./verify-webgpu-feedback-echo.mjs";
import { verifySelfFeedback } from "./verify-webgpu-self-feedback.mjs";

const options = parseArgs({ options: {
  host: { type: "string" },
  output: { type: "string" },
  electron: { type: "string" },
  editor: { type: "string" },
  conversion: { type: "boolean" },
  echo: { type: "boolean" },
  "echo-normal": { type: "boolean" },
  "echo-older-opengl": { type: "boolean" },
  "echo-direct": { type: "boolean" },
  "echo-direct-held": { type: "boolean" },
  "echo-opengl": { type: "boolean" },
  "echo-opengl-held": { type: "boolean" },
  feedback: { type: "boolean" },
  "feedback-normal": { type: "boolean" },
  "feedback-live": { type: "boolean" },
  "hydra-large": { type: "boolean" },
} }).values;
const echoMode = options.echo ? "held" : options["echo-direct"] ? "direct" : options["echo-direct-held"] ? "direct-held" :
  options["echo-normal"] ? "normal" : options["echo-older-opengl"] ? "older-opengl" :
  options["echo-opengl"] ? "opengl" : options["echo-opengl-held"] ? "opengl-held" : null;
if (!options.host || !options.output ||
    [options.conversion, options.feedback, options["feedback-normal"], options["feedback-live"], options["hydra-large"],
      options.echo, options["echo-normal"], options["echo-older-opengl"], options["echo-direct"], options["echo-direct-held"],
      options["echo-opengl"], options["echo-opengl-held"]].filter(Boolean).length > 1) {
  throw new Error("Usage: node verify-webgpu-m2b2.mjs --host <host launcher> --output <new evidence directory> [--conversion | --feedback | --feedback-normal | --feedback-live | --hydra-large | --echo | --echo-normal | --echo-older-opengl | --echo-direct | --echo-direct-held | --echo-opengl | --echo-opengl-held]");
}

const exec = promisify(execFile);
const linux = process.platform === "linux";
const hostCommand = resolve(options.host);
const output = resolve(options.output);
const authoring = fileURLToPath(new URL("../", import.meta.url));
const electron = resolve(options.electron ?? resolve(authoring, "node_modules/.bin/electron"));
const editorApp = resolve(options.editor ?? resolve(authoring, "build/app"));
const expectedBackend = linux ? "Vulkan" : "Metal";
const records = { backend: expectedBackend, previews: [], draws: {}, failures: {} };
const profile = resolve(output, "editor-profile");
const dialogFile = resolve(output, "dialog.json");
const dialogLog = resolve(output, "dialogs.jsonl");
const childLog = resolve(output, "editor.log");
const hostLog = resolve(output, "host.log");
const testTime = "0.25";
const controlName = "u_hydra_mix";
const fixed = 0.43;
const scalar = value => [[value, 0.23, 0.57, 1]];

const glsl = (declaration = "uniform float " + controlName + " = 0.37;", red = controlName) =>
  "#version 330\n" + declaration + "\nout vec4 frag;\n" +
  "void main() { frag = vec4(" + red + ", 0.23, 0.57, 1.0); }\n";
const wgsl = "@group(0) @binding(1) var<uniform> controls: Controls;\n" +
  "struct Controls { @align(16) " + controlName + ": f32, }\n" +
  "@fragment fn fs_main() -> @location(0) vec4f {\n" +
  "  return vec4f(controls." + controlName + ", 0.23, 0.57, 1.0);\n}\n";
const hydra = 'setFunction({name:"proofDark",type:"color",inputs:[],glsl:"return vec4(0.0, 0.23, 0.57, 1.0);"});\n' +
  'setFunction({name:"proofLight",type:"color",inputs:[],glsl:"return vec4(1.0, 0.23, 0.57, 1.0);"});\n' +
  'osc().proofDark().blend(osc().proofLight(), param("mix", 0.37)).out();\n';
const fixtures = [
  { language: "glsl", button: "GLSL fragment", source: glsl(), initial: 0.37, low: 0.16, high: 0.79 },
  { language: "wgsl", button: "WGSL fragment", source: wgsl, initial: 0, low: 0.27, high: 0.88 },
  { language: "hydra-js", button: "Hydra patch", source: hydra, initial: 0.37, low: 0.38, high: 0.94 },
].map(fixture => ({ ...fixture, path: resolve(output, fixture.language + ".vosc-draft") }));

function log(label) {
  process.stdout.write(label + "\n");
}

async function until(description, inspect, milliseconds = 15000) {
  const deadline = Date.now() + milliseconds;
  let last;
  while (Date.now() < deadline) {
    try {
      const found = await inspect();
      if (found) return found;
    } catch (error) { last = error; }
    await delay(60);
  }
  throw new Error("Timed out waiting for " + description, { cause: last });
}

async function availablePort() {
  const server = createServer();
  await new Promise((done, reject) => server.once("error", reject).listen(0, "127.0.0.1", done));
  const port = server.address().port;
  await new Promise(done => server.close(done));
  return port;
}

function rpc(path, method, params = {}, id = randomUUID()) {
  return new Promise((done, reject) => {
    const connection = createConnection(path);
    connection.setTimeout(5000, () => connection.destroy(new Error("Native reply timed out")));
    connection.on("error", reject);
    connection.on("connect", () => connection.write(JSON.stringify({ id, method, params }) + "\n"));
    let text = "";
    connection.setEncoding("utf8").on("data", chunk => {
      text += chunk;
      const end = text.indexOf("\n");
      if (end < 0) return;
      connection.destroy();
      try { done(JSON.parse(text.slice(0, end))); }
      catch (error) { reject(error); }
    });
  });
}

async function startHost() {
  const ports = linux ? [await availablePort(), await availablePort()] : [];
  const state = linux ? await mkdtemp("/tmp/vosc-m2b2-host-") : null;
  const args = linux ? ["serve", "--state-dir", state, "--bind", "127.0.0.1",
    "--bootstrap-port", String(ports[0]), "--rpc-port", String(ports[1]), "--no-discovery"] : [];
  const env = { ...process.env };
  delete env.VOSC_DRAFT_WEBGPU_TEST_HOLD;
  delete env.VOSC_DRAFT_WEBGPU_TEST_TIME;
  if (!options["feedback-normal"] && !options["echo-normal"] && !options["echo-direct"]) env.VOSC_DRAFT_WEBGPU_TEST_TIME = testTime;
  if (options.feedback || options.echo || options["echo-direct-held"] || options["echo-opengl-held"]) env.VOSC_DRAFT_WEBGPU_TEST_HOLD = "1";
  const proc = spawn(hostCommand, args, { env,
    stdio: ["pipe", "pipe", "pipe"] });
  proc.on("error", error => { records.hostError = String(error); });
  if (state) proc.once("close", () => void rm(state, { recursive: true, force: true }));
  proc.stderr.pipe(createWriteStream(hostLog));
  let endpoint;
  const lines = createInterface({ input: proc.stdout });
  lines.on("line", line => {
    const row = JSON.parse(line);
    if (row.event === "ready") endpoint = row;
  });
  const info = await until("host readiness", () => endpoint).catch(error => {
    proc.kill();
    throw error;
  });
  return { proc, info, async approve(request, fingerprint) {
    if (linux) {
      const { stdout } = await exec(hostCommand, ["pair", "approve", request, fingerprint, "--state-dir", state], { timeout: 5000 });
      assert.equal(JSON.parse(stdout).fingerprint, fingerprint);
    } else {
      proc.stdin.write("approve " + request + " " + fingerprint + "\n");
    }
  } };
}

class Editor {
  constructor(socket, proc) {
    this.socket = socket;
    this.proc = proc;
    this.pending = new Map();
    this.id = 0;
    socket.addEventListener("message", ({ data }) => {
      const row = JSON.parse(data);
      if (row.id) this.pending.get(row.id)?.(row);
    });
  }

  async command(method, params = {}) {
    const id = ++this.id;
    const result = await new Promise((done, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(method + " timed out")); }, 20000);
      this.pending.set(id, row => {
        clearTimeout(timer);
        this.pending.delete(id);
        if (row.error) reject(new Error(row.error.message));
        else done(row.result);
      });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
    return result;
  }

  async evaluate(expression) {
    const result = await this.command("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  }

  api(method, ...args) {
    return this.evaluate("window.voscAuthoring[" + JSON.stringify(method) + "](..." + JSON.stringify(args) + ")");
  }

  view() { return this.api("workspace"); }

  async click(label, selector = "button") {
    await until("enabled Editor button " + label, () => this.evaluate(
      "(() => { const button = Array.from(document.querySelectorAll(" + JSON.stringify(selector) +
      ")).find(item => item.textContent.trim() === " + JSON.stringify(label) +
      " && item.getClientRects().length && !item.disabled); if (!button) return false; button.click(); return true; })()"));
  }

  async field(id, value) {
    await until("Editor field " + id, () => this.evaluate(
      "(() => { const input = document.getElementById(" + JSON.stringify(id) +
      "); if (!input || input.disabled) return false;" +
      " const proto = input instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;" +
      " Object.getOwnPropertyDescriptor(proto, 'value').set.call(input, " + JSON.stringify(String(value)) + ");" +
      " input.dispatchEvent(new Event(input instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true })); return true; })()"));
  }

  async edit(source) {
    await until("CodeMirror source editor", () => this.evaluate(
      "(() => { const editor = document.querySelector('.cm-content'); if (!editor) return false;" +
      " editor.focus(); return document.activeElement === editor; })()"));
    await this.command("Page.bringToFront");
    const selectAll = { key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: linux ? 2 : 4 };
    await this.command("Input.dispatchKeyEvent", { type: "rawKeyDown", ...selectAll });
    await this.command("Input.dispatchKeyEvent", { type: "keyUp", ...selectAll });
    await this.command("Input.insertText", { text: source });
    return until("edited source", async () => {
      const view = await this.view();
      return view.document?.source.text === source ? view : null;
    });
  }

  async screenshot(name) {
    const result = await this.command("Page.captureScreenshot", { format: "png", fromSurface: true });
    await writeFile(resolve(output, name + ".png"), Buffer.from(result.data, "base64"));
  }

  async close() {
    const done = new Promise(resolveExit => this.proc.once("exit", resolveExit));
    try {
      await this.api("closeDraftWindow", true).catch(() => {});
      await Promise.race([done, delay(3000, null, { ref: false })]);
    } finally {
      this.socket.close();
      if (this.proc.exitCode === null) this.proc.kill();
    }
  }
}

async function startEditor() {
  const port = await availablePort();
  const shim = resolve(output, "editor-dialogs.cjs");
  // Drive the actual Editor app, including its real CodeMirror, preload, IPC, and
  // HostClient. Native dialogs receive scripted responses.
  await writeFile(shim, [
    'const { dialog } = require("electron");',
    'const { appendFileSync, readFileSync } = require("node:fs");',
    'const file = ' + JSON.stringify(dialogFile) + ';',
    'const log = ' + JSON.stringify(dialogLog) + ';',
    'const settings = () => JSON.parse(readFileSync(file, "utf8"));',
    'const record = event => appendFileSync(log, JSON.stringify(event) + "\\n");',
    'dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [settings().path] });',
    'dialog.showSaveDialog = async () => {',
    '  const { path, cancelSave = false } = settings();',
    '  record({ picker: true, canceled: cancelSave });',
    '  return { canceled: cancelSave, filePath: cancelSave ? undefined : path };',
    '};',
    'const showMessageBox = dialog.showMessageBox.bind(dialog);',
    'dialog.showMessageBox = async (window, options) => {',
    '  if (options.message !== "Save changes to this draft?") return showMessageBox(window, options);',
    '  const { buttons } = options;',
    '  const choice = buttons.includes("Discard") ? "Discard" : settings().choice ?? "Cancel";',
    '  record({ buttons, choice });',
    '  const response = buttons.indexOf(choice);',
    '  return { response: response >= 0 ? response : options.cancelId };',
    '};',
    'require(' + JSON.stringify(resolve(editorApp, "main.cjs")) + ');',
  ].join("\n"));
  const flags = ["--user-data-dir=" + profile, "--remote-debugging-address=127.0.0.1",
    "--remote-debugging-port=" + port];
  const proc = spawn(electron, [...flags, shim], { stdio: ["ignore", "pipe", "pipe"] });
  proc.on("error", error => { records.editorError = String(error); });
  const logs = createWriteStream(childLog, { flags: "a" });
  proc.stdout.pipe(logs, { end: false });
  proc.stderr.pipe(logs, { end: false });
  proc.once("exit", () => logs.end());
  try {
    const app = await until("Electron Debug Protocol", async () => {
      if (proc.exitCode !== null) throw new Error("Editor exited with " + proc.exitCode);
      const response = await fetch("http://127.0.0.1:" + port + "/json/list");
      return (await response.json()).find(row => row.url === "vosc-authoring://app/");
    });
    const socket = new WebSocket(app.webSocketDebuggerUrl);
    await new Promise((done, reject) => {
      socket.addEventListener("open", done, { once: true });
      socket.addEventListener("error", reject, { once: true });
    });
    const editor = new Editor(socket, proc);
    await until("Editor preload", () => editor.evaluate("!!window.voscAuthoring"));
    return editor;
  } catch (error) {
    proc.kill();
    throw error;
  }
}

async function pair(editor, host, remembered = false) {
  const { info } = host;
  const inspection = await editor.api("inspectHost", { host: "127.0.0.1", port: info.bootstrapPort }, info.target);
  assert.equal(inspection.fingerprint, info.fingerprint);
  if (remembered) {
    await editor.api("connectPaired", inspection.fingerprint);
  } else {
    const pending = await editor.api("pairHost", inspection.fingerprint, "M2b.2 qualification Editor");
    await host.approve(pending.request, pending.fingerprint);
    await until("approved paired Editor", async () => (await editor.api("checkPairing")).state === "approved");
    records.pairing = { target: info.target, hostFingerprint: info.fingerprint, controllerFingerprint: pending.fingerprint };
  }
  await until("paired workspace", async () => (await editor.view()).peer?.target === info.target);
  // The view normally adopts peer changes from HostPane. Reopen the app's workspace
  // via a normal New command below, which also refreshes the visible React view.
}

async function connectNative(host, editor, active = "webgpu") {
  const status = await until("the paired host's own native renderer", async () => {
    const { stdout } = await exec("/bin/ps", ["-axo", "pid=,ppid=,command="]);
    for (const row of stdout.split("\n")) {
      const child = row.trim().match(/^(\d+)\s+(\d+)\s+.*--draft-data-root (\/tmp\/vosc-draft-[A-Za-z0-9-]+)\/data\b.*--draft-preview\b/);
      if (!child || Number(child[2]) !== host.proc.pid) continue;
      const path = resolve(child[3], "control.sock");
      const info = await lstat(path);
      assert.ok(info.isSocket() && info.uid === process.getuid() && (info.mode & 0o777) === 0o600);
      const native = await rpc(path, "draft_m1_status");
      if (!native.ok && active === "opengl") {
        const [capabilities, scene] = await Promise.all([
          rpc(path, "get_capabilities"), rpc(path, "get_scene"),
        ]);
        const renderer = capabilities.result?.draft_renderer;
        if (renderer?.backend !== "opengl" || scene.result?.backend !== "opengl" ||
            !scene.result.draft_activation?.first_frame) continue;
        assert.ok(renderer.adapter && renderer.version);
        return { socket: path, pid: Number(child[1]), active, backend: "OpenGL",
          adapter: renderer.adapter, version: renderer.version };
      }
      if (!native.ok || native.result.active !== active) continue;
      assert.equal(native.result.pid, Number(child[1]));
      return { socket: path, ...native.result };
    }
    return null;
  });
  assert.match(status.backend, new RegExp(active === "webgpu" ? expectedBackend : "OpenGL", "i"));
  if (active === "webgpu") assert.ok(status.webgpu_context > 0 && status.webgpu_visible);
  else if (status.webgpu_visible !== undefined) assert.ok(status.opengl_visible && !status.webgpu_visible);
  records.previews.push({ pid: status.pid, adapter: status.adapter, backend: status.backend, context: status.webgpu_context });
  assert.equal((await editor.view()).reflected.backend, active);
  return status;
}

function sendSample(port, slot, value) {
  const oscString = item => {
    const bytes = Buffer.from(item);
    const padded = Buffer.alloc(Math.ceil((bytes.length + 1) / 4) * 4);
    bytes.copy(padded);
    return padded;
  };
  const sample = Buffer.alloc(4);
  sample.writeFloatBE(value);
  const bytes = Buffer.concat([oscString("/input/data"), oscString(",sf"), oscString(slot), sample]);
  return new Promise((done, reject) => {
    const udp = createSocket("udp4");
    udp.send(bytes, port, "127.0.0.1", error => {
      udp.close();
      if (error) reject(error);
      else done();
    });
  });
}

function expectedPixel(expected, { x, y }, width, height) {
  const index = expected.length === 1 ? 0 : (x >= width / 2 ? 1 : 0) + (y >= height / 2 ? 2 : 0);
  return expected[index].map(channel => Math.round(channel * 255));
}

function closePixel(actual, expected, label) {
  assert.equal(actual.length, 4);
  for (let i = 0; i < actual.length; ++i) {
    assert.ok(Math.abs(actual[i] - expected[i]) <= (i === 3 ? 0 : 2),
      label + ": RGBA " + actual.join(",") + " differs from " + expected.join(","));
  }
}

async function capture(label, native, view, expected, { receipt = view.drawnReceipt, sequence } = {}) {
  const { socket } = native;
  assert.equal(view.reflected.backend, "webgpu");
  assert.ok(view.previewReady && receipt?.id);
  assert.equal(receipt.status, "rendered");
  assert.equal(receipt.revision, view.reflected.revision);
  assert.equal(receipt.frame, receipt.result.scene.frame);
  assert.equal(receipt.revision, receipt.result.scene.rendered_revision);
  const status = (await rpc(socket, "draft_m1_status")).result;
  assert.equal(status.pid, native.pid);
  assert.equal(status.webgpu_context, native.webgpu_context);
  const { result, error } = await rpc(socket, "draft_webgpu_test_frame", {
    revision: receipt.revision, ...(sequence === undefined ? {} : { sample_sequence: sequence }),
  });
  assert.ok(result, JSON.stringify(error));
  assert.equal(result.revision, receipt.revision);
  assert.ok(result.frame >= receipt.frame);
  if (sequence !== undefined) {
    assert.equal(receipt.result.sequence, sequence);
    assert.equal(result.sample_sequence, sequence);
  }
  const pixels = receipt.result.pixels;
  assert.equal(pixels.length, 4);
  const expectedPixels = pixels.map(pixel => expectedPixel(expected, pixel, result.width, result.height));
  pixels.forEach((pixel, i) => closePixel(pixel.rgba, expectedPixels[i], label));
  const path = resolve(output, label + ".png");
  const png = Buffer.from(result.data_base64, "base64");
  await writeFile(path, png);
  const { stdout } = await exec("python3", ["-B", "-c", [
    "import json,sys",
    "from pathlib import Path",
    "sys.path.insert(0, sys.argv[1])",
    "from test_engine_api import png_pixels",
    "w,h,image=png_pixels(Path(sys.argv[2]).read_bytes(),include_alpha=True)",
    "assert [w,h] == json.loads(sys.argv[3])",
    "print(json.dumps([image[y*w+x] for x,y in json.loads(sys.argv[4])]))",
  ].join("\n"), resolve(authoring, "../../scripts"), path, JSON.stringify([result.width, result.height]),
  JSON.stringify(pixels.map(({ x, y }) => [x, y]))]);
  const pngPixels = JSON.parse(stdout);
  pngPixels.forEach((rgba, i) => closePixel(rgba, expectedPixels[i], label + " PNG"));
  records.draws[label] = {
    receipt, sequence: result.sample_sequence, revision: result.revision, capturedFrame: result.frame,
    width: result.width, height: result.height,
    values: view.reflected.uniforms, samples: view.reflected.samples, expectedPixels, pngPixels, png: label + ".png",
    pngSha256: createHash("sha256").update(png).digest("hex"),
  };
  return records.draws[label];
}

async function after(editor, label, predicate) {
  return until(label, async () => {
    const view = await editor.view();
    return predicate(view) ? view : null;
  });
}

function isBusy(message) {
  return /operation is already in flight|private renderer is busy/i.test(message ?? "");
}

async function commitControl(editor, label, selector, description, predicate) {
  for (let attempt = 0; attempt < 5; ++attempt) {
    const alreadyDone = await editor.view();
    if (predicate(alreadyDone)) return alreadyDone;
    await editor.click(label, selector);
    await delay(100);
    const outcome = await until(description, async () => {
      const view = await editor.view();
      if (predicate(view)) return { view };
      const error = await editor.evaluate("document.querySelector('[aria-labelledby=draft-heading] [role=alert]')?.textContent");
      return error ? { error } : null;
    });
    if (outcome.view) return outcome.view;
    if (!isBusy(outcome.error)) throw new Error(description + ": " + outcome.error);
    await delay(150);
  }
  throw new Error(description + ": renderer stayed busy");
}

async function run(editor, phase = "drawn") {
  for (let attempt = 0; attempt < 5; ++attempt) {
    const before = await editor.view();
    await until("enabled Run button", () => editor.evaluate(
      "(() => { const button = document.querySelector('.run-command'); if (!button || button.disabled) return false; button.click(); return true; })()"));
    const next = await after(editor, "Run outcome " + phase, view =>
      (view.run.phase === phase || view.run.phase === "failed") &&
      view.run.attempt?.runSequence !== before.run.attempt?.runSequence);
    if (next.run.phase === phase && !isBusy(next.run.message)) return next;
    if (!isBusy(next.run.message)) throw new Error("Run failed: " + next.run.message);
    await delay(150);
  }
  throw new Error("Run: renderer stayed busy");
}

async function finishReview(editor, accept, phase, firstReview) {
  await editor.click(accept ? "Apply candidate" : "Cancel candidate");
  const result = await after(editor, "mapping review " + phase, view =>
    view.run.phase === phase && view.run.review?.token !== firstReview.run.review.token);
  return result;
}

async function newDraft(editor, fixture) {
  const before = await editor.view();
  await editor.click("New");
  await editor.click(fixture.button);
  await after(editor, "new " + fixture.language + " draft", view =>
    view.document?.id && view.document.id !== before.document?.id && view.document.language === fixture.language);
  await editor.edit(fixture.source);
}

function valueIs(view, name, component, value) {
  const observed = view.reflected?.uniforms.find(uniform => uniform.name === name)?.values[component];
  return Number.isFinite(observed) && Math.abs(observed - Math.fround(value)) < 1e-6;
}

async function applyFixed(editor, name, component, value) {
  const key = "binding-" + name + "-" + component;
  const before = (await editor.view()).reflected.revision;
  await editor.field(key + "-value", value);
  return commitControl(editor, "Apply", "form:has(#" + key + "-mode) button", "drawn fixed control " + name, view =>
    view.drawnReceipt?.revision > before && valueIs(view, name, component, value));
}

async function map(editor, name, component, label, low, high) {
  await editor.evaluate("document.querySelector('#slot-name')?.closest('details:not([open])')?.querySelector('summary')?.click()");
  await editor.field("slot-name", label);
  const configured = await commitControl(editor, "Add slot", "button", "OSC slot " + label,
    view => view.project?.slots.some(slot => slot.label === label));
  const slot = configured.project.slots.find(slot => slot.label === label).id;
  const key = "binding-" + name + "-" + component;
  await editor.field(key + "-mode", "range");
  await editor.field(key + "-slot", slot);
  await editor.field(key + "-low", low);
  await editor.field(key + "-high", high);
  await commitControl(editor, "Apply", "form:has(#" + key + "-mode) button", "drawn mapping " + name,
    view => view.project?.bindings.some(binding =>
    binding.name === name && binding.component === component && binding.binding.mode === "range" &&
    binding.binding.slot === slot && binding.binding.low === low && binding.binding.high === high));
  await editor.click("Enable OSC input");
  await after(editor, "open Editor UDP port", view => view.samplePort);
  return slot;
}

async function sample(editor, fixture, amplitude, value, name = controlName, component = 0) {
  const before = await editor.view();
  for (let attempt = 0; attempt < 5; ++attempt) {
    await delay(40);
    await sendSample(before.samplePort, fixture.slot, amplitude);
    // The Editor can drop a UDP packet during reflection. Allow the draw to
    // settle before sending another packet and require a new native receipt.
    const deadline = Date.now() + 700;
    while (Date.now() < deadline) {
      const view = await editor.view();
      assert.equal(view.samplePort, before.samplePort);
      assert.equal(view.reflected.revision, before.reflected.revision);
      if (view.drawnReceipt?.id !== before.drawnReceipt?.id && view.drawnReceipt?.result?.sequence > 0 &&
          view.reflected.samples?.[fixture.slot] === amplitude && valueIs(view, name, component, value)) {
        return view;
      }
      await delay(60);
    }
  }
  throw new Error("No drawn OSC receipt at amplitude " + amplitude);
}

async function save(editor, path) {
  const { id, source, acceptedArtifact } = (await editor.view()).document;
  await writeFile(dialogFile, JSON.stringify({ path }));
  await editor.click("Save draft…");
  return until("saved draft " + path, async () => {
    const document = JSON.parse(await readFile(path, "utf8"));
    const current = (await editor.view()).document;
    if (current?.id !== id || current.dirty || document.id !== id || document.source.digest !== source.digest) return null;
    if (!acceptedArtifact) return document.accepted === null ? document : null;
    return current.acceptedArtifact?.saved && document.accepted?.id === acceptedArtifact.id &&
      document.accepted.project.source.digest === acceptedArtifact.sourceDigest ? document : null;
  });
}

async function openDraft(editor, fixture) {
  const generation = (await editor.view()).document?.generation;
  await writeFile(dialogFile, JSON.stringify({ path: fixture.path }));
  await editor.click("Open…");
  return after(editor, "opened " + fixture.language + " draft", view =>
    view.document?.language === fixture.language && view.document?.generation !== generation &&
    Buffer.from(fixture.saved.source.base64, "base64").toString("utf8") === view.document?.source.text);
}

async function restore(editor, fixture) {
  await editor.click("Restore preview");
  return after(editor, "restored " + fixture.language + " preview", view =>
    view.run.phase === "drawn" && view.reflected?.sourceDigest === fixture.saved.accepted.project.source.digest);
}

async function scalarProof(editor, host) {
  let native;
  for (const fixture of fixtures) {
    log("Scalar controls and OSC in " + fixture.language);
    await newDraft(editor, fixture);
    const initial = await run(editor);
    native ??= await connectNative(host, editor);
    const initialControl = initial.reflected.uniforms.find(uniform => uniform.name === controlName);
    assert.ok(initialControl.writable && valueIs(initial, controlName, 0, fixture.initial));
    assert.equal(initial.reflected.slots.length, 0);
    await capture(fixture.language + "-default", native, initial, scalar(fixture.initial));
    const fixedDraw = await applyFixed(editor, controlName, 0, fixed);
    await capture(fixture.language + "-fixed", native, fixedDraw, scalar(fixed));
    fixture.slot = await map(editor, controlName, 0, fixture.language + " mix OSC", fixture.low, fixture.high);
    for (const [amplitude, value] of [[0, fixture.low], [1, fixture.high]]) {
      const drawn = await sample(editor, fixture, amplitude, value);
      await capture(fixture.language + "-osc-" + amplitude, native, drawn, scalar(value),
        { sequence: drawn.drawnReceipt.result.sequence });
    }
    const previous = fixtures.find(item => item !== fixture && item.slot);
    if (previous) {
      const prior = await editor.view();
      await sendSample(prior.samplePort, previous.slot, 0);
      await delay(150);
      const retained = await editor.view();
      assert.equal(retained.drawnReceipt.id, prior.drawnReceipt.id);
      assert.deepEqual(Object.keys(retained.reflected.samples), [fixture.slot]);
      await capture(fixture.language + "-ignores-other-draft", native, retained, scalar(fixture.high),
        { sequence: retained.drawnReceipt.result.sequence });
    }
    await editor.screenshot(fixture.language + "-inspector");
    await editor.edit(fixture.source + "\n// Compatible edit\n");
    const compatible = await run(editor);
    assert.equal(compatible.reflected.samples[fixture.slot], 1);
    assert.deepEqual(compatible.project.bindings[0].binding,
      { mode: "range", slot: fixture.slot, low: fixture.low, high: fixture.high });
    await capture(fixture.language + "-compatible-first-draw", native, compatible, scalar(fixture.high));

    await editor.edit(fixture.source + "\nINVALID_QUALIFICATION_SOURCE\n");
    const broken = await run(editor, "failed");
    assert.equal(broken.reflected.revision, compatible.reflected.revision);
    assert.equal(broken.drawnReceipt.id, compatible.drawnReceipt.id);
    await capture(fixture.language + "-broken-retained", native, broken, scalar(fixture.high));
    fixture.saved = await save(editor, fixture.path);
    assert.notEqual(fixture.saved.source.digest, fixture.saved.accepted.project.source.digest);
    assert.equal(fixture.saved.accepted.rendering.backend, "webgpu");
    assert.deepEqual(fixture.saved.accepted.project.slots.map(({ id }) => id), [fixture.slot]);
  }
  assert.equal(new Set(fixtures.map(({ slot }) => slot)).size, 3);
  return native;
}

async function restoreProof(editor, host) {
  let native;
  for (const fixture of fixtures) {
    log("Cold restore in " + fixture.language);
    const opened = await openDraft(editor, fixture);
    assert.equal(opened.previewReady, false);
    const restored = await restore(editor, fixture);
    native ??= await connectNative(host, editor);
    const { rendering, project } = fixture.saved.accepted;
    assert.equal(restored.reflected.artifactDigest, rendering.artifactDigest);
    assert.equal(restored.reflected.compilerIdentity, rendering.compilerIdentity);
    assert.deepEqual(restored.project.slots, project.slots);
    assert.deepEqual(restored.project.bindings, project.bindings);
    assert.deepEqual(restored.reflected.samples, { [fixture.slot]: 0 });
    await capture(fixture.language + "-cold-restored", native, restored, scalar(fixture.low));
    await editor.click("Enable OSC input");
    await after(editor, "restored OSC port", view => view.samplePort);
    const drawn = await sample(editor, fixture, 1, fixture.high);
    await capture(fixture.language + "-restored-osc", native, drawn, scalar(fixture.high),
      { sequence: drawn.drawnReceipt.result.sequence });
    if (fixture.language === "hydra-js") {
      assert.deepEqual(restored.document.acceptedArtifact.generated.source,
        Buffer.from(project.source.base64, "base64").toString("utf8"));
    }
    await editor.edit(fixture.source + "\n// Corrected edit after restore\n");
    const corrected = await run(editor);
    assert.deepEqual(corrected.project.bindings, project.bindings);
    await capture(fixture.language + "-corrected", native, corrected, scalar(fixture.high));
  }
  return native;
}

async function mappingProof(editor, native) {
  log("Mapping review, cancellation, and forced first-draw rollback");
  const [fixture] = fixtures;
  await openDraft(editor, fixture);
  await restore(editor, fixture);
  await editor.click("Enable OSC input");
  await after(editor, "mapping review OSC port", view => view.samplePort);
  const retained = await sample(editor, fixture, 1, fixture.high);
  const retainedSequence = retained.drawnReceipt.result.sequence;
  for (const [label, source] of [
    ["unused", glsl("uniform float " + controlName + " = 0.37;", "0.31")],
    ["removed", glsl("", "0.31")],
  ]) {
    await editor.edit(source);
    const review = await run(editor, "mapping_review");
    assert.deepEqual(review.run.review.conflicts.map(({ name, reason }) => ({ name, reason })),
      [{ name: controlName, reason: "inactive" }]);
    records.failures[label] = review.run.review;
    const cancelled = await finishReview(editor, false, "idle", review);
    assert.equal(cancelled.drawnReceipt.id, retained.drawnReceipt.id);
    assert.deepEqual(cancelled.project.bindings, retained.project.bindings);
    await capture(label + "-cancelled", native, cancelled, scalar(fixture.high), { sequence: retainedSequence });
  }
  const retyped = glsl("uniform vec2 " + controlName + " = vec2(0.32, 0.41);\n" +
    "uniform float replacement = 0.09;", "replacement + " + controlName + ".x * 0.25");
  await editor.edit(retyped);
  const review = await run(editor, "mapping_review");
  assert.equal(review.run.review.conflicts[0].reason, "retyped");
  const injection = await rpc(native.socket, "draft_webgpu_test_reject_next");
  assert.ok(injection.ok, JSON.stringify(injection.error));
  const failed = await finishReview(editor, true, "failed", review);
  assert.match(failed.run.message, /Injected WebGPU first-frame failure/);
  assert.equal(failed.drawnReceipt.id, retained.drawnReceipt.id);
  assert.deepEqual(failed.project.bindings, retained.project.bindings);
  await capture("retyped-rollback", native, failed, scalar(fixture.high), { sequence: retainedSequence });
  records.failures.retyped = failed.run;
  const stillMapped = await sample(editor, fixture, 0, fixture.low);
  await capture("retyped-rollback-osc", native, stillMapped, scalar(fixture.low),
    { sequence: stillMapped.drawnReceipt.result.sequence });
  const reviewed = await run(editor, "mapping_review");
  const accepted = await finishReview(editor, true, "drawn", reviewed);
  assert.equal(accepted.document.pendingMappings[0].reason, "retyped");
  assert.ok(valueIs(accepted, controlName, 0, 0.32) && valueIs(accepted, controlName, 1, 0.41));
  await capture("retyped-accepted-fallback", native, accepted, scalar(0.17));
  await until("compatible mapping target", () => editor.evaluate(
    "(() => { const select = document.querySelector('.retained-mapping select'); if (!select) return false;" +
    " select.value = 'replacement'; select.dispatchEvent(new Event('change', { bubbles: true })); return true; })()"));
  await editor.click("Stage remap");
  await after(editor, "staged mapping", view => view.document?.pendingMappings.length === 0);
  const remapped = await run(editor);
  assert.deepEqual(remapped.project.bindings.find(binding => binding.name === "replacement").binding,
    { mode: "range", slot: fixture.slot, low: fixture.low, high: fixture.high });
  await capture("remapped-first-frame", native, remapped, scalar(fixture.low + 0.08));
}

const vectorNames = language => ["sentinel", "pairValue", language === "wgsl" ? "tint" : "tripleValue", "quadValue"];
const vectorDefaults = [[0.13], [0.24, 0.36], [0.46, 0.58, 0.69], [0.71, 0.82, 0.93, 0.97]];
function vectorSource(language) {
  const isGlsl = language === "glsl";
  const names = vectorNames(language);
  const references = names.map(name => (isGlsl ? "" : "controls.") + name);
  const [one, two, three, four] = references;
  const color = isGlsl ? "vec4" : "vec4f";
  const returns = isGlsl ? "frag = " : "return ";
  const lines = [
    "if (uv.y < 0.5 && uv.x < 0.5) { " + returns + color + "(" + one + ", " + two + ", 1.0); }",
    "else if (uv.y < 0.5) { " + returns + color + "(" + three + ", 1.0); }",
    "else if (uv.x < 0.5) { " + returns + color + "(" + four + ".rgb, 1.0); }",
    "else { " + returns + color + "(" + four + ".a, " + two + ".y, " + three + ".z, 1.0); }",
  ];
  if (isGlsl) {
    const types = ["float", "vec2", "vec3", "vec4"];
    return "#version 330\nuniform vec2 resolution;\n" + types.map((type, i) => {
      const value = vectorDefaults[i].join(", ");
      return "uniform " + type + " " + names[i] + " = " +
        (i === 0 ? value : type + "(" + value + ")") + ";";
    }).join("\n") + "\nout vec4 frag;\nvoid main() {\n" +
      "vec2 uv = vec2(gl_FragCoord.x, resolution.y - gl_FragCoord.y) / resolution;\n" +
      lines.join("\n") + "\n}\n";
  }
  const types = ["f32", "vec2f", "vec3f", "vec4f"];
  return "@group(0) @binding(1) var<uniform> controls: Controls;\nstruct Controls {\n" +
    types.map((type, i) => "@align(16) " + names[i] + ": " + type + ",").join("\n") + "\n}\n" +
    "@fragment fn fs_main(@location(0) uv: vec2f) -> @location(0) vec4f {\n" + lines.join("\n") + "\n}\n";
}

function vectorsAsPixels([one, two, three, four]) {
  return [[...one, ...two, 1], [...three, 1], [...four.slice(0, 3), 1], [four[3], two[1], three[2], 1]];
}

async function vectorProof(editor, native) {
  for (const { language, button } of fixtures.slice(0, 2)) {
    log("Mixed vector layout in " + language);
    await newDraft(editor, { language, button, source: vectorSource(language) });
    const initial = await run(editor);
    const defaults = language === "glsl" ? vectorDefaults : vectorDefaults.map(lane => lane.map(() => 0));
    await capture(language + "-vectors-default", native, initial, vectorsAsPixels(defaults));
    assert.deepEqual(initial.reflected.uniforms.filter(item => !item.writable).map(item => item.name), ["resolution", "time"]);
    const assigned = vectorDefaults.map(lane => lane.map(value => Number((0.99 - value).toFixed(2))));
    let latest;
    for (const [index, name] of vectorNames(language).entries()) {
      for (const [component, value] of assigned[index].entries()) {
        latest = await applyFixed(editor, name, component, value);
      }
    }
    await capture(language + "-vectors-live", native, latest, vectorsAsPixels(assigned));
    await editor.edit(vectorSource(language) + "\n// Recalculate lane values on the first frame\n");
    await capture(language + "-vectors-first-frame", native, await run(editor), vectorsAsPixels(assigned));
    const fixture = { language, path: resolve(output, language + "-vectors.vosc-draft") };
    fixture.saved = await save(editor, fixture.path);
    await openDraft(editor, fixture);
    const restored = await restore(editor, fixture);
    const ordered = bindings => [...bindings].sort((a, b) => a.name.localeCompare(b.name) || a.component - b.component);
    assert.deepEqual(ordered(restored.project.bindings), ordered(fixture.saved.accepted.project.bindings));
    await capture(language + "-vectors-restored", native, restored, vectorsAsPixels(assigned));
  }
  await newDraft(editor, { ...fixtures[1],
    source: "@fragment fn fs_main() -> @location(0) vec4f { return vec4f(0.63, 0.23, 0.57, 1.0); }\n" });
  const noControls = await run(editor);
  assert.ok(noControls.reflected.uniforms.every(item => !item.writable));
  await capture("wgsl-no-control-block", native, noControls, scalar(0.63));
}

const sha256 = input => createHash("sha256").update(input).digest("hex");

async function generatedPanel(editor) {
  return editor.evaluate("(() => { const code = document.querySelector('dialog[open] .generated-source code');" +
    " if (!code) return null; const dialog = code.closest('dialog');" +
    " return { source: code.textContent, title: dialog.querySelector('h2').textContent, body: dialog.textContent }; })()");
}

async function inspectGenerated(editor, generated, patchDigest, label) {
  await editor.click("Generated GLSL");
  const panel = await until("Generated GLSL dialog", () => generatedPanel(editor));
  assert.equal(panel.source, generated.source);
  assert.ok(panel.source.endsWith("\n"), "Generated GLSL includes the final newline");
  assert.ok(panel.title.includes(label), panel.title);
  assert.ok(panel.body.includes("Hydra patch SHA-256 " + patchDigest), panel.body);
  assert.ok(panel.body.includes("GLSL SHA-256 " + generated.digest), panel.body);
  assert.equal(sha256(panel.source), generated.digest);
  return panel;
}

async function closeGenerated(editor) {
  await until("close Generated GLSL", () => editor.evaluate(
    "(() => { const close = document.querySelector('dialog[open] button[aria-label^=\"Close Generated GLSL\"]');" +
    " if (!close) return false; close.click(); return true; })()"));
  await until("Generated GLSL dialog closed", async () => !await generatedPanel(editor));
}

async function dialogEvents() {
  const contents = await readFile(dialogLog, "utf8").catch(error => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  return contents.trimEnd().split("\n").filter(Boolean).map(line => JSON.parse(line));
}

async function openAsGlsl(editor, settings = {}, expectedDialogs = []) {
  const before = await editor.view();
  const eventCount = (await dialogEvents()).length;
  await writeFile(dialogFile, JSON.stringify(settings));
  await editor.click("Open as GLSL draft", "dialog[open] button");
  let result;
  if (settings.choice === "Cancel" || settings.cancelSave) {
    await until("conversion cancelled", async () =>
      (await dialogEvents()).length >= eventCount + expectedDialogs.length &&
      await editor.evaluate("Array.from(document.querySelectorAll('dialog[open] button')).some(button =>" +
        " button.textContent.trim() === 'Open as GLSL draft' && !button.disabled)"));
    result = await editor.view();
    assert.deepEqual(result.document, before.document);
    assert.equal(result.drawnReceipt?.id, before.drawnReceipt?.id);
  } else {
    result = await after(editor, "converted GLSL draft", view =>
      view.document?.id !== before.document.id && view.document?.language === "glsl");
    await until("focus the new GLSL editor", () => editor.evaluate(
      "!document.querySelector('dialog[open]') && document.activeElement?.matches('.cm-content')"));
    assert.equal(result.document.dirty, true);
    assert.equal(result.document.acceptedArtifact, null);
    assert.equal(result.document.destination, null);
    assert.equal(result.drawnReceipt, null);
    assert.equal(result.previewReady, false);
    assert.equal(result.run.manualReady, false);
    assert.equal(result.run.attempt, null);
    assert.equal(result.samplePort, null);
    assert.equal(await editor.evaluate("document.querySelector('.auto-control')?.getAttribute('aria-pressed')"), "false");
  }
  assert.deepEqual((await dialogEvents()).slice(eventCount), expectedDialogs);
  return result;
}

async function drawing(native) {
  const { result: scene, error } = await rpc(native.socket, "get_scene");
  assert.ok(scene, JSON.stringify(error));
  const { result: status } = await rpc(native.socket, "draft_m1_status");
  assert.equal(status.pid, native.pid);
  assert.equal(status.webgpu_context, native.webgpu_context);
  assert.match(status.backend, new RegExp(expectedBackend, "i"));
  assert.equal(status.webgpu_visible, true);
  return { revision: scene.rendered_revision, activation: scene.draft_activation, frame: scene.frame,
    pid: native.pid, socket: native.socket, context: native.webgpu_context };
}

async function retainedDrawing(label, native, prior) {
  const current = await until("advancing native frames " + label, async () => {
    const state = await drawing(native);
    assert.equal(state.revision, prior.revision);
    assert.deepEqual(state.activation, prior.activation);
    const { result, error } = await rpc(native.socket, "draft_webgpu_test_frame", { revision: state.revision });
    assert.ok(result, JSON.stringify(error));
    return result.frame > prior.frame ? { ...state, frame: result.frame } : null;
  });
  records.conversion.continuity[label] = current;
  return current;
}

function assertConvertedFile(saved, generated, patchDigest) {
  assert.equal(saved.language, "glsl");
  assert.equal(saved.source.digest, generated.digest);
  assert.deepEqual(Buffer.from(saved.source.base64, "base64"), Buffer.from(generated.source, "utf8"));
  assert.ok(saved.source.origin.includes(patchDigest));
  assert.deepEqual(saved.source.provenance, {
    provider: "hydra", originalDigest: patchDigest, convertedDigest: generated.digest,
  });
  assert.deepEqual(saved.controls, { slots: [], bindings: [], signatures: [] });
  assert.equal(saved.destination, null);
  assert.equal(saved.accepted, null);
}

async function conversionProof(editor, host) {
  const fixture = { ...fixtures[2], path: resolve(output, "hydra-source.vosc-draft"), low: 0.37, high: 0.84 };
  const failedDraft = { language: "glsl", path: resolve(output, "glsl-from-attempt.vosc-draft") };
  const acceptedPath = resolve(output, "glsl-from-accepted.vosc-draft");
  const noEmission = "const =\n";
  const sourceB = fixture.source.replace('param("mix", 0.37)', 'param("mix", 0.61)');
  const sourceC = fixture.source.replace('param("mix", 0.37)', 'param("mix", 0.52)');
  const [digestA, digestB, digestC] = [fixture.source, sourceB, sourceC].map(sha256);
  assert.equal(new Set([digestA, digestB, digestC]).size, 3);
  records.conversion = { patches: { A: digestA, B: digestB, C: digestC }, continuity: {} };
  const prompt = choice => ({ buttons: ["Save", "Cancel"], choice });
  const noGeneratedButton = () => editor.evaluate(
    "!Array.from(document.querySelectorAll('button')).some(button => button.textContent.trim() === 'Generated GLSL')");

  log("Hydra conversion availability and retained native draw");
  await newDraft(editor, { ...fixture, source: noEmission });
  assert.ok(await noGeneratedButton());
  const first = await run(editor, "failed");
  assert.equal(first.run.attempt.generated, undefined);
  assert.equal(first.document.acceptedArtifact, null);
  assert.ok(await noGeneratedButton());
  await editor.edit(fixture.source);
  await run(editor);
  const native = await connectNative(host, editor);
  fixture.slot = await map(editor, controlName, 0, "Hydra source mix", fixture.low, fixture.high);
  const prior = await sample(editor, fixture, 0, fixture.low);
  const drawnA = await capture("hydra-A", native, prior, scalar(fixture.low));
  const generatedA = prior.document.acceptedArtifact.generated;
  const previousDrawing = await drawing(native);
  assert.equal(previousDrawing.activation.source_digest, generatedA.digest);
  records.conversion.continuity.beforeConversion = previousDrawing;

  await editor.edit(noEmission);
  const beforeEmission = await run(editor, "failed");
  assert.equal(beforeEmission.run.attempt.generated, undefined);
  await inspectGenerated(editor, generatedA, digestA, "Accepted");
  await closeGenerated(editor);
  await editor.edit(sourceB);
  const rejection = await rpc(native.socket, "draft_webgpu_test_reject_next");
  assert.ok(rejection.ok, JSON.stringify(rejection.error));
  const failed = await run(editor, "failed");
  assert.match(failed.run.message, /Injected WebGPU first-frame failure/);
  assert.equal(failed.drawnReceipt.id, prior.drawnReceipt.id);
  assert.equal(failed.document.acceptedArtifact.id, prior.document.acceptedArtifact.id);
  const generatedB = failed.run.attempt.generated;
  assert.notEqual(generatedB.digest, generatedA.digest);
  records.failures.hydraConversion = failed.run;

  log("Convert the failed Run snapshot, with Save and both cancellation paths");
  await editor.edit(sourceC);
  const panelB = await inspectGenerated(editor, generatedB, digestB, "Run " + failed.run.attempt.runSequence);
  await openAsGlsl(editor, { choice: "Cancel" }, [prompt("Cancel")]);
  assert.deepEqual(await generatedPanel(editor), panelB);
  let retained = await retainedDrawing("cancel prompt", native, previousDrawing);
  await openAsGlsl(editor, { choice: "Save", cancelSave: true }, [prompt("Save"), { picker: true, canceled: true }]);
  assert.deepEqual(await generatedPanel(editor), panelB);
  retained = await retainedDrawing("cancel picker", native, retained);
  const openedB = await openAsGlsl(editor, { choice: "Save", path: fixture.path },
    [prompt("Save"), { picker: true, canceled: false }]);
  assert.equal(openedB.document.source.text, panelB.source);
  assert.equal(openedB.document.source.digest, generatedB.digest);
  fixture.saved = JSON.parse(await readFile(fixture.path, "utf8"));
  assert.equal(fixture.saved.id, prior.document.id);
  assert.equal(fixture.saved.source.digest, digestC);
  assert.equal(fixture.saved.accepted.id, prior.document.acceptedArtifact.id);
  assert.equal(fixture.saved.accepted.hydra.patch.digest, digestA);
  assert.equal(fixture.saved.accepted.project.source.digest, generatedA.digest);
  for (const controls of [fixture.saved.controls, fixture.saved.accepted.project]) {
    assert.deepEqual(controls.slots, prior.project.slots);
    assert.deepEqual(controls.bindings, prior.project.bindings);
    assert.deepEqual(controls.bindings[0].binding, {
      mode: "range", slot: fixture.slot, low: fixture.low, high: fixture.high,
    });
  }
  retained = await retainedDrawing("opened failed output", native, retained);
  const untouchedB = await save(editor, failedDraft.path);
  assertConvertedFile(untouchedB, { source: panelB.source, digest: generatedB.digest }, digestB);

  const declaration = new RegExp("uniform float " + controlName + " = [^;]+;");
  assert.match(panelB.source, declaration);
  const editedSource = panelB.source.replace(declaration, "uniform float " + controlName + " = 0.76;");
  const editedDigest = sha256(editedSource);
  assert.notEqual(editedDigest, generatedB.digest);
  await editor.edit(editedSource);
  failedDraft.saved = await save(editor, failedDraft.path);
  const reopenedB = await openDraft(editor, failedDraft);
  assert.equal(reopenedB.document.id, openedB.document.id);
  assert.equal(reopenedB.document.acceptedArtifact, null);
  assert.equal(failedDraft.saved.source.digest, editedDigest);
  assert.deepEqual(failedDraft.saved.source.provenance, untouchedB.source.provenance);
  retained = await retainedDrawing("saved and reopened failed output", native, retained);
  const editedDraw = await run(editor);
  assert.equal(editedDraw.reflected.sourceDigest, editedDigest);
  assert.ok(editedDraw.drawnReceipt.revision > retained.revision);
  assert.notEqual(editedDraw.reflected.commitID, retained.activation.commit_id);
  await capture("converted-B-edited", native, editedDraw, scalar(0.76));
  failedDraft.saved = await save(editor, failedDraft.path);
  assert.equal(failedDraft.saved.source.digest, editedDigest);
  assert.equal(failedDraft.saved.accepted.project.source.digest, editedDigest);
  assert.deepEqual(failedDraft.saved.source.provenance, untouchedB.source.provenance);
  assert.deepEqual(failedDraft.saved.controls, { slots: [], bindings: [], signatures: [] });

  const reopenedHydra = await openDraft(editor, fixture);
  assert.equal(reopenedHydra.document.source.digest, digestC);
  assert.equal(reopenedHydra.document.acceptedArtifact.id, fixture.saved.accepted.id);
  assert.deepEqual(reopenedHydra.project.slots, prior.project.slots);
  assert.deepEqual(reopenedHydra.project.bindings, prior.project.bindings);
  assert.deepEqual(JSON.parse(await readFile(fixture.path, "utf8")), fixture.saved);
  const reopenedEdited = await openDraft(editor, failedDraft);
  assert.equal(reopenedEdited.document.id, openedB.document.id);
  assert.equal(reopenedEdited.document.source.digest, editedDigest);
  assert.equal(reopenedEdited.document.acceptedArtifact.id, failedDraft.saved.accepted.id);
  assert.equal(reopenedEdited.document.acceptedArtifact.sourceDigest, editedDigest);

  log("Convert the exact accepted GLSL and compare the new draw with Hydra");
  const fromDisk = await openDraft(editor, fixture);
  assert.equal(fromDisk.run.phase, "idle");
  assert.equal(fromDisk.document.source.digest, digestC);
  const panelA = await inspectGenerated(editor, generatedA, digestA, "Accepted");
  assert.deepEqual(Buffer.from(panelA.source, "utf8"), Buffer.from(fixture.saved.accepted.project.source.base64, "base64"));
  const beforeA = await drawing(native);
  const openedA = await openAsGlsl(editor);
  assert.equal(openedA.document.source.digest, generatedA.digest);
  assert.equal(openedA.document.source.text, panelA.source);
  assertConvertedFile(await save(editor, acceptedPath), { source: panelA.source, digest: generatedA.digest }, digestA);
  const retainedA = await retainedDrawing("saved accepted output", native, beforeA);
  const convertedDraw = await run(editor);
  assert.equal(convertedDraw.reflected.sourceDigest, generatedA.digest);
  assert.ok(convertedDraw.drawnReceipt.revision > retainedA.revision);
  assert.ok(valueIs(convertedDraw, controlName, 0, fixture.low));
  const drawnConversion = await capture("converted-A-untouched", native, convertedDraw, scalar(fixture.low));
  assert.deepEqual([drawnConversion.width, drawnConversion.height], [drawnA.width, drawnA.height]);
  drawnConversion.pngPixels.forEach((pixel, i) => closePixel(pixel, drawnA.pngPixels[i], "Hydra and converted GLSL"));
  assert.deepEqual(JSON.parse(await readFile(fixture.path, "utf8")), fixture.saved);

  log("Protect a first failed Run and an unsaved accepted artifact");
  const previousId = (await editor.view()).document.id;
  await editor.click("New");
  await editor.click("Hydra patch");
  const template = await after(editor, "new Hydra template", view =>
    view.document?.id !== previousId && view.document?.language === "hydra-js");
  const rejectFirst = await rpc(native.socket, "draft_webgpu_test_reject_next");
  assert.ok(rejectFirst.ok, JSON.stringify(rejectFirst.error));
  const firstGeneratedFailure = await run(editor, "failed");
  assert.match(firstGeneratedFailure.run.message, /Injected WebGPU first-frame failure/);
  assert.equal(firstGeneratedFailure.document.dirty, false);
  assert.equal(firstGeneratedFailure.document.acceptedArtifact, null);
  await inspectGenerated(editor, firstGeneratedFailure.run.attempt.generated, template.document.source.digest, "Run ");
  await openAsGlsl(editor, { choice: "Cancel" }, [prompt("Cancel")]);
  await closeGenerated(editor);
  await run(editor);
  const templatePath = resolve(output, "hydra-template.vosc-draft");
  const templateSaved = await save(editor, templatePath);
  const acceptedOnly = await run(editor);
  assert.equal(acceptedOnly.document.dirty, false);
  assert.equal(acceptedOnly.document.acceptedArtifact.saved, false);
  assert.notEqual(acceptedOnly.document.acceptedArtifact.id, templateSaved.accepted.id);
  await inspectGenerated(editor, acceptedOnly.run.attempt.generated, template.document.source.digest, "Run ");
  await openAsGlsl(editor, { choice: "Cancel" }, [prompt("Cancel")]);
  await closeGenerated(editor);

  log("Save an edited source to its known path before converting");
  const knownSource = template.document.source.text + "// Save to known path\n";
  await editor.edit(knownSource);
  await inspectGenerated(editor, acceptedOnly.run.attempt.generated, template.document.source.digest, "Run ");
  await openAsGlsl(editor, { choice: "Save" }, [prompt("Save")]);
  const knownFile = JSON.parse(await readFile(templatePath, "utf8"));
  assert.equal(knownFile.source.digest, sha256(knownSource));
  assert.equal(knownFile.accepted.id, acceptedOnly.document.acceptedArtifact.id);
  assert.equal(knownFile.accepted.hydra.patch.digest, template.document.source.digest);
  records.conversion.generated = { A: generatedA.digest, B: generatedB.digest, editedB: editedDigest };
}

async function main() {
  await mkdir(output, { mode: 0o700 });
  const host = await startHost();
  let editor;
  try {
    editor = await startEditor();
    await pair(editor, host);
    if (options["hydra-large"]) {
      const source = await readFile(resolve(authoring, "tests/fixtures/hydra/large-oscillator.js"), "utf8");
      await newDraft(editor, { language: "hydra-js", button: "Hydra patch", source });
      const drawn = await run(editor);
      const native = await connectNative(host, editor);
      const saved = await save(editor, resolve(output, "large-oscillator.vosc-draft"));
      assert.equal(saved.accepted.hydra.version, 3);
      assert.equal(saved.accepted.project.source.digest, drawn.drawnReceipt.result.scene.draft_activation.source_digest);
      const glsl = Buffer.from(saved.accepted.hydra.glslCompanion.base64, "base64").toString();
      const wgsl = Buffer.from(saved.accepted.project.source.base64, "base64").toString();
      assert.match(glsl, /^#version 330\n/);
      assert.match(wgsl, /@fragment fn fs_main\(/);
      const formerReplyBytes = Buffer.byteLength(JSON.stringify({ directTsl: { glsl, wgsl }, location: null }));
      assert.ok(formerReplyBytes > 64 * 1024);
      records.largeHydra = { native, receipt: drawn.drawnReceipt, formerReplyBytes,
        glslBytes: Buffer.byteLength(glsl), wgslBytes: Buffer.byteLength(wgsl) };

      // The eval worker can change its own JSON serialization. The trusted
      // compiler must reject a shader-shaped reply before it reaches the host.
      await editor.edit(`Object.defineProperty(Object.prototype, "toJSON", { value() {
        delete Object.prototype.toJSON;
        return { directTsl: { glsl: "#version 330\\nvoid main(){}",
          wgsl: "// VOSC Hydra defaults:\\n@fragment fn fs_main() {}" }, location: null };
      }, configurable: true });
      osc().out();`);
      const rejected = await run(editor, "failed");
      assert.match(rejected.run.message, /Invalid Hydra graph/i);
      assert.equal(rejected.drawnReceipt.id, drawn.drawnReceipt.id);
      assert.deepEqual((await drawing(native)).activation, drawn.drawnReceipt.result.scene.draft_activation);
      records.largeHydra.forgedReply = { rejected: rejected.run.message, retained: rejected.drawnReceipt.id };

      await editor.edit(`Object.defineProperty(Object.prototype, "toJSON", { value() {
        delete Object.prototype.toJSON;
        return { error: { code: "hydra_evaluation", message: "forged error", location: {
          line: 1, column: 1, generatedLanguage: [], message: {} } } };
      }, configurable: true });
      osc().out();`);
      const badError = await run(editor, "failed");
      assert.match(badError.run.message, /Invalid Hydra worker error location/);
      assert.ok(badError.run.problems.every(problem => problem.line === undefined && problem.generatedLanguage === undefined));
      assert.equal(badError.drawnReceipt.id, drawn.drawnReceipt.id);
      records.largeHydra.forgedError = { rejected: badError.run.message, retained: badError.drawnReceipt.id };

      await editor.edit(`Object.defineProperty(Object.prototype, "toJSON", { value() {
        delete Object.prototype.toJSON;
        return { error: { code: "hydra_evaluation", message: "ERROR: 0:2:1: worker error", location: null } };
      }, configurable: true });
      osc().out();`);
      const noLocation = await run(editor, "failed");
      assert.deepEqual(noLocation.run.problems, [{ code: "hydra_evaluation", message: "ERROR: 0:2:1: worker error" }]);
      assert.equal(noLocation.drawnReceipt.id, drawn.drawnReceipt.id);
      records.largeHydra.workerError = { problems: noLocation.run.problems, retained: noLocation.drawnReceipt.id };
      log("PASS large Hydra patch and forged worker reply on " + native.backend + " " + native.adapter);
      return;
    }
    if (echoMode || options.feedback || options["feedback-normal"] || options["feedback-live"]) {
      const verify = echoMode ? verifyFeedbackEcho : verifySelfFeedback;
      await verify(editor, host, {
        authoring, output, records, expectedBackend, log, rpc, until, connectNative, run,
        newDraft, save, openDraft, restore, applyFixed, map, sample, sendSample, after,
        async restartEditor() {
          await editor.close();
          editor = null;
          editor = await startEditor();
          await pair(editor, host, true);
          return editor;
        },
      }, echoMode ?? (options["feedback-normal"] ? "normal" : options["feedback-live"] ? "live" : "held"));
      return;
    }
    if (options.conversion) {
      await conversionProof(editor, host);
      log("PASS " + expectedBackend + " paired Editor Hydra to GLSL (" + Object.keys(records.draws).length + " captured draws)");
      return;
    }
    await scalarProof(editor, host);
    await editor.close();
    editor = null;
    editor = await startEditor();
    await pair(editor, host, true);
    const native = await restoreProof(editor, host);
    await mappingProof(editor, native);
    await vectorProof(editor, native);
    log("PASS " + expectedBackend + " paired Editor controls (" + Object.keys(records.draws).length + " drawn frames)");
  } catch (error) {
    if (editor) {
      records.lastWorkspace = await editor.view().catch(() => null);
      await editor.screenshot("last-editor").catch(() => {});
    }
    throw error;
  } finally {
    if (editor) await editor.close();
    if (linux) host.proc.kill();
    else host.proc.stdin.end("stop\n");
    await writeFile(resolve(output, "evidence.json"), JSON.stringify(records, null, 2) + "\n");
  }
}

await main();
