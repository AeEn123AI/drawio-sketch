// Tiny WebDriver BiDi driver for a headless Firefox. No npm packages: Node 22 + Firefox.
// Adapted from Alfie's ~/kahoot/tools/ff.mjs (trimmed, headless, pen support added).
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { tmpdir } from "node:os";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function firefox({ base, out, port = 9361, width = 1400, height = 900 }) {
  if (!/^http:\/\/(127\.0\.0\.1|localhost)[:\/]/.test(base)) throw new Error("only runs against a local server");
  const profile = resolve(tmpdir(), "drawio-sketch-ff-" + port);
  rmSync(profile, { recursive: true, force: true });
  mkdirSync(out, { recursive: true }); mkdirSync(profile, { recursive: true });
  writeFileSync(resolve(profile, "user.js"), [
    'user_pref("browser.shell.checkDefaultBrowser", false);', 'user_pref("datareporting.policy.dataSubmissionEnabled", false);',
    'user_pref("toolkit.telemetry.reportingpolicy.firstRun", false);', 'user_pref("browser.aboutwelcome.enabled", false);',
    'user_pref("app.update.enabled", false);', 'user_pref("browser.sessionstore.resume_from_crash", false);',
  ].join("\n"));
  const ff = spawn("firefox", ["--headless", "--no-remote", "--profile", profile, "--remote-debugging-port", String(port),
    "--width", String(width), "--height", String(height)], { stdio: "ignore", detached: true });
  const stop = () => { try { process.kill(-ff.pid); } catch (e) {} setTimeout(() => rmSync(profile, { recursive: true, force: true }), 1500); };
  let ws;
  for (let i = 0; i < 60 && !ws; i++) {
    await sleep(500);
    ws = await new Promise((r) => { const w = new WebSocket(`ws://127.0.0.1:${port}/session`); w.onopen = () => r(w); w.onerror = () => r(null); });
  }
  if (!ws) { stop(); throw new Error("Firefox didn't open its remote port"); }
  let seq = 0; const wait = new Map(); const evs = [];
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.type === "event") { for (const f of evs) f(d); return; } const p = wait.get(d.id); if (!p) return; wait.delete(d.id); d.type === "error" ? p[1](new Error(d.error + ": " + d.message)) : p[0](d.result); };
  const cmd = (method, params = {}) => new Promise((ok, bad) => { const id = ++seq; wait.set(id, [ok, bad]); ws.send(JSON.stringify({ id, method, params })); });
  await cmd("session.new", { capabilities: {} });
  const F = { cmd, stop, failed: 0, passed: 0 };
  /** Console errors from every page. */
  F.consoleErrors = async () => {
    const list = [];
    evs.push((d) => { if (d.method === "log.entryAdded" && d.params.level === "error") list.push(d.params.text || ""); });
    await cmd("session.subscribe", { events: ["log.entryAdded"] });
    return list;
  };
  /** Every request any page makes from now on. */
  F.requests = async () => {
    const list = [];
    evs.push((d) => { if (d.method === "network.beforeRequestSent") list.push(d.params.request.url); });
    await cmd("session.subscribe", { events: ["network.beforeRequestSent"] });
    return list;
  };
  F.page = async (path) => {
    const { contexts } = await cmd("browsingContext.getTree", {});
    const context = contexts[0].context;
    await cmd("browsingContext.setViewport", { context, viewport: { width, height } });
    await cmd("browsingContext.navigate", { context, url: base + path, wait: "complete" });
    return context;
  };
  F.reload = (context) => cmd("browsingContext.reload", { context, wait: "complete" });
  F.js = async (context, expression) => {
    const r = await cmd("script.evaluate", { expression: `(async () => JSON.stringify(await (${expression})))()`, target: { context }, awaitPromise: true });
    if (r.type !== "success") throw new Error("page script failed: " + JSON.stringify(r.exceptionDetails && r.exceptionDetails.text) + "\n  in: " + expression.slice(0, 200));
    return r.result.value === undefined ? undefined : JSON.parse(r.result.value);
  };
  F.png = async (context) => Buffer.from((await cmd("browsingContext.captureScreenshot", { context, origin: "viewport" })).data, "base64");
  F.shot = async (context, name) => { writeFileSync(resolve(out, name + ".png"), await F.png(context)); console.log("  saved screenshots/" + name + ".png"); };
  /** Raw pointer actions for one input source (state persists between calls until releaseActions). */
  F.pointer = (context, type, actions) => cmd("input.performActions", { context, actions: [{ type: "pointer", id: "p-" + type, parameters: { pointerType: type }, actions }] });
  F.keys = (context, actions) => cmd("input.performActions", { context, actions: [{ type: "key", id: "kbd", actions }] });
  F.combo = (context, mods, key) => F.keys(context, [...mods.map((m) => ({ type: "keyDown", value: m })), { type: "keyDown", value: key }, { type: "keyUp", value: key }, ...mods.reverse().map((m) => ({ type: "keyUp", value: m }))]);
  F.type = (context, text) => F.keys(context, [...text].flatMap((c) => [{ type: "keyDown", value: c }, { type: "keyUp", value: c }]));
  F.check = (ok, what, detail = "") => { console.log((ok ? "  ok    " : "  FAIL  ") + what + (detail ? "  (" + detail + ")" : "")); ok ? F.passed++ : F.failed++; };
  F.until = async (f, ms = 15000) => { for (const t0 = Date.now(); Date.now() - t0 < ms; ) { try { if (await f()) return true; } catch (e) {} await sleep(250); } return false; };
  return F;
}
