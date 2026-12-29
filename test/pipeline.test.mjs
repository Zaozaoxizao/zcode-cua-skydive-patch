// Mock-bridge tests for the action→observation pipeline extensions:
//   - client waitForChange (OpenSkydive-style screen_changed wait, hash-gated, cross-cell baseline)
//   - emitted result happens once (not once per poll capture)
// Run: node test/pipeline.test.mjs
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const clientPath = process.env.CUA_CLIENT_PATH
  ? path.resolve(process.env.CUA_CLIENT_PATH)
  : path.join(
      os.homedir(),
      ".zcode/cli/plugins/cache/zcode-plugins-official/computer-use/0.6.6/scripts/computer-use-client.mjs",
);
const cachePath = path.join(os.tmpdir(), `zcode-cua-client-${process.pid}.json`);

let importSeq = 0;
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
};

function makeMock() {
  const calls = [];
  const emittedText = [];
  const emittedStructured = [];
  const queue = [];
  let stateCounter = 10;
  const bridge = {
    documentationRoot: root,
    assertAvailable() {},
    async call(method, args) {
      calls.push({ method, args: JSON.parse(JSON.stringify(args)) });
      if (method === "left_click") {
        return {
          content: [{ type: "text", text: '{"action_sent":true,"dispatch_status":"accepted"}' }],
          structuredContent: { action_sent: true, dispatch_status: "accepted" },
        };
      }
      if (method === "get_app_state") {
        const next = queue.length > 0 ? queue.shift() : null;
        const frame = next ?? "frame-default";
        const id = `s-${stateCounter++}`;
        return {
          content: [
            { type: "text", text: `tree ${id}` },
            { type: "image", data: Buffer.from(String(frame)).toString("base64") },
          ],
          structuredContent: {
            state_id: id,
            snapshot_mode: "full",
            app: { pid: process.pid, bundle_id: "C:\\Demo\\demo.exe", name: "Demo" },
            window: { window_id: 100, title: "Demo" },
            elements: [{ index: 0, role: "button", title: "Alpha", actions: ["press"] }],
            text: `tree ${id}`,
          },
        };
      }
      return { content: [{ type: "text", text: "{}" }], structuredContent: {} };
    },
  };
  return {
    bridge,
    calls,
    emittedText,
    emittedStructured,
    queue,
    pushFrames(...frames) {
      queue.push(...frames);
    },
  };
}

let mock = makeMock();
globalThis[Symbol.for("zcode.node-repl.computer-use-bridge")] = mock.bridge;
globalThis.nodeRepl = {
  write(text) {
    mock.emittedText.push(text);
  },
  emitStructuredResult(result) {
    mock.emittedStructured.push(result);
  },
};

function resetScenario() {
  try { fs.rmSync(cachePath); } catch {}
  mock = makeMock();
  globalThis[Symbol.for("zcode.node-repl.computer-use-bridge")] = mock.bridge;
}

async function freshCell() {
  importSeq += 1;
  const mod = await import(pathToFileURL(clientPath).href + `?cell=${importSeq}`);
  await mod.setupComputerUseRuntime({ globals: globalThis });
  return globalThis.agent.computerUse;
}

async function bindApp(cua) {
  const app = await cua.getApp("Demo");
  mock.calls.length = 0;
  mock.emittedText.length = 0;
  mock.emittedStructured.length = 0;
  return app;
}

const stateCalls = () => mock.calls.filter((c) => c.method === "get_app_state");
const imageEmits = () =>
  mock.emittedStructured.filter(
    (r) => Array.isArray(r?.content) && r.content.some((b) => b.type === "image"),
  ).length;

// 1. Baseline digest persists across cells; waitForChange returns changed on first capture.
{
  resetScenario();
  let cua = await freshCell();
  let app = await bindApp(cua);
  mock.pushFrames("frame-A");
  const shot = await app.getScreenshot({ emit: false });
  check("getScreenshot returns baseline bytes", shot.length === Buffer.from("frame-A").length, shot.length);
  const cache = JSON.parse(fs.readFileSync(cachePath, "utf8"));
  const entry = Object.values(cache.bindings)[0];
  check("baseline digest persisted in client cache", typeof entry?.lastScreenshotDigest === "string" && entry.lastScreenshotDigest.length > 0, JSON.stringify(Object.keys(entry ?? {})));

  cua = await freshCell();
  app = await bindApp(cua);
  mock.pushFrames("frame-B");
  const out = await app.click(0, { observeAfter: { waitForChange: true }, emit: false });
  const calls = stateCalls();
  check(
    "waitForChange fast path: one capture, changed, pixelOnly args",
    calls.length === 1 &&
      calls[0].args.disable_diffing === true &&
      calls[0].args.include_screenshot === true &&
      calls[0].args.tree_shown_to_model === false &&
      typeof out?.state === "string" &&
      out.state.includes("pixel_only") &&
      out.state.includes("pixels: changed after") &&
      out.state.includes("(1 capture)") &&
      Buffer.from(out.screenshot ?? []).toString() === "frame-B",
    `calls=${calls.length} state=${String(out?.state).split("\n").slice(-1)[0]}`,
  );
  check("emit:false suppresses observation text/image output", mock.emittedText.length === 0 && imageEmits() === 0, `text=${mock.emittedText.length} images=${imageEmits()}`);
}

// 2. Unchanged → changed: polls until the frame changes, emits only the final frame.
{
  resetScenario();
  let cua = await freshCell();
  let app = await bindApp(cua);
  mock.pushFrames("frame-A");
  await app.getScreenshot({ emit: false });
  cua = await freshCell();
  app = await bindApp(cua);
  mock.pushFrames("frame-A", "frame-A", "frame-B");
  const out = await app.click(0, { observeAfter: { waitForChange: { timeoutMs: 400, pollMs: 5 } } });
  const calls = stateCalls();
  check(
    "polls unchanged frames then returns on change (3 captures)",
    calls.length === 3 &&
      out?.state?.includes("pixels: changed after") &&
      out.state.includes("(3 captures)") &&
      Buffer.from(out?.screenshot ?? []).toString() === "frame-B",
    `calls=${calls.length} tail=${out?.state?.split("\n").slice(-1)[0]}`,
  );
  check(
    "emits exactly once (text + one image result) after polling",
    mock.emittedText.length === 1 &&
      mock.emittedText[0].includes("pixel_only") &&
      imageEmits() === 1,
    `text=${mock.emittedText.length} imageEmits=${imageEmits()} totalStructured=${mock.emittedStructured.length}`,
  );
}

// 3. Timeout while unchanged: returns latest frame with unchanged note.
{
  resetScenario();
  let cua = await freshCell();
  let app = await bindApp(cua);
  mock.pushFrames("frame-A");
  await app.getScreenshot({ emit: false });
  cua = await freshCell();
  app = await bindApp(cua);
  mock.pushFrames("frame-A", "frame-A", "frame-A", "frame-A", "frame-A");
  const t0 = Date.now();
  const out = await app.click(0, { observeAfter: { waitForChange: { timeoutMs: 60, pollMs: 25 } }, emit: false });
  const elapsed = Date.now() - t0;
  check(
    "waitForChange timeout returns unchanged note and bounds loop",
    out?.state?.includes("pixels: unchanged after") &&
      out.state.includes("capture") &&
      Buffer.from(out?.screenshot ?? []).toString() === "frame-A" &&
      elapsed >= 55 && elapsed < 400,
    `elapsed=${elapsed} tail=${out?.state?.split("\n").slice(-1)[0]}`,
  );
}

// 4. No previous frame baseline: one capture, captured note.
{
  resetScenario();
  const cua = await freshCell();
  const app = await bindApp(cua);
  mock.pushFrames("frame-only");
  const out = await app.click(0, { observeAfter: { waitForChange: true }, emit: false });
  check(
    "no baseline: single capture with captured note",
    stateCalls().length === 1 &&
      out?.state?.includes("pixels: captured") &&
      out.state.includes("no previous frame baseline") &&
      Buffer.from(out?.screenshot ?? []).toString() === "frame-only",
    out?.state?.split("\n").slice(-1)[0],
  );
}

// 5. timeoutMs=0 stops after first unchanged capture.
{
  resetScenario();
  let cua = await freshCell();
  let app = await bindApp(cua);
  mock.pushFrames("frame-A");
  await app.getScreenshot({ emit: false });
  cua = await freshCell();
  app = await bindApp(cua);
  mock.pushFrames("frame-A", "frame-A", "frame-A");
  const out = await app.click(0, { observeAfter: { waitForChange: { timeoutMs: 0 } }, emit: false });
  check(
    "timeoutMs=0: exactly one capture",
    stateCalls().length === 1 && out?.state?.includes("pixels: unchanged after") && out.state.includes("(1 capture)"),
    `calls=${stateCalls().length} tail=${out?.state?.split("\n").slice(-1)[0]}`,
  );
}

// 6. waitForChange implies pixelOnly even when screenshot:true is also passed; AX tree is not fetched.
{
  resetScenario();
  let cua = await freshCell();
  let app = await bindApp(cua);
  mock.pushFrames("frame-A");
  await app.getScreenshot({ emit: false });
  cua = await freshCell();
  app = await bindApp(cua);
  mock.pushFrames("frame-B");
  const out = await app.click(0, { observeAfter: { screenshot: true, waitForChange: true }, emit: false });
  const calls = stateCalls();
  check(
    "waitForChange implies pixelOnly (tree_shown_to_model=false, force full pixel path)",
    calls.length === 1 &&
      calls[0].args.disable_diffing === true &&
      calls[0].args.include_screenshot === true &&
      calls[0].args.tree_shown_to_model === false &&
      out?.state?.startsWith("pixel_only:"),
    JSON.stringify(calls[0]?.args),
  );
}

// 7. Default click stays behavior-identical (no observation, no loop).
{
  resetScenario();
  const cua = await freshCell();
  const app = await bindApp(cua);
  const out = await app.click(0, { emit: false });
  check("default click unchanged", out === undefined && mock.calls.length === 1 && mock.calls[0].method === "left_click", JSON.stringify(mock.calls.map((c) => c.method)));
}

// 8. waitForChange on getScreenshot-only binding without prior tree observation (elements not fetched).
//    Also verifies baseline updates after the waited frame: a second waitForChange compares against the new frame.
{
  resetScenario();
  let cua = await freshCell();
  let app = await bindApp(cua);
  mock.pushFrames("frame-A");
  await app.getScreenshot({ emit: false });
  cua = await freshCell();
  app = await bindApp(cua);
  mock.pushFrames("frame-B");
  await app.click(0, { observeAfter: { waitForChange: true }, emit: false });
  cua = await freshCell();
  app = await bindApp(cua);
  mock.pushFrames("frame-B", "frame-C");
  const out = await app.click(0, { observeAfter: { waitForChange: { timeoutMs: 300, pollMs: 5 } }, emit: false });
  check(
    "baseline is updated after waited frame (next wait detects change on 2nd capture)",
    stateCalls().length === 2 &&
      out?.state?.includes("pixels: changed after") &&
      out.state.includes("(2 captures)") &&
      Buffer.from(out?.screenshot ?? []).toString() === "frame-C",
    `calls=${stateCalls().length} tail=${out?.state?.split("\n").slice(-1)[0]}`,
  );
}

try { fs.rmSync(cachePath); } catch {}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
