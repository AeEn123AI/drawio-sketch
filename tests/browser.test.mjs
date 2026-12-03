// End-to-end test of sketch.js inside a real draw.io webapp in headless Firefox.
//
//   node tests/browser.test.mjs /path/to/drawio/webapp [--video]
//
// What it does:
//   1. Copies sketch.js into <webapp>/plugins/, turns on ALLOW_CUSTOM_PLUGINS in
//      <webapp>/js/PreConfig.js and serves the webapp with python -m http.server.
//   2. Installs the plugin the way a user would: Extras > Plugins > Custom...
//      "plugins/sketch.js" > Apply, then reloads.
//   3. Turns on sketch mode with Alt+Shift+S and draws hand-made (jittery,
//      overshooting, uneven speed) strokes with synthetic pen and mouse pointer
//      events, then checks the graph model: cells, styles, edge source/target,
//      undo, label editing, deletion by scribble, settings.
//   4. Saves screenshots to screenshots/ and, with --video, pipes frames
//      straight into ffmpeg for screenshots/demo.mp4 + demo.gif.
import { spawn, execFileSync } from "node:child_process";
import { copyFileSync, readFileSync, appendFileSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { firefox, sleep } from "./ff.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const G = createRequire(import.meta.url)("./gen.js");
const webapp = process.argv[2];
const video = process.argv.includes("--video");
if (!webapp || !existsSync(resolve(webapp, "index.html"))) { console.error("usage: node tests/browser.test.mjs <drawio webapp dir> [--video]"); process.exit(2); }

// --- 1. prepare + serve -----------------------------------------------------
copyFileSync(resolve(root, "sketch.js"), resolve(webapp, "plugins/sketch.js"));
const pre = resolve(webapp, "js/PreConfig.js");
if (!/ALLOW_CUSTOM_PLUGINS\s*=\s*true/.test(readFileSync(pre, "utf8"))) appendFileSync(pre, "\nwindow.ALLOW_CUSTOM_PLUGINS = true;\n");
const PORT = 8770;
const server = spawn("python3", ["-m", "http.server", String(PORT), "--bind", "127.0.0.1"], { cwd: webapp, stdio: "ignore" });
const F = await firefox({ base: `http://127.0.0.1:${PORT}/`, out: resolve(root, "screenshots") });
const errors = await F.consoleErrors();
let ffmpeg = null;
const done = (code) => { try { ffmpeg && ffmpeg.stdin.end(); } catch (e) {} F.stop(); server.kill(); setTimeout(() => process.exit(code), 2500); };

const r = G.rng(2024);
let c;

// Page helpers: graph (model) coords <-> viewport coords, and a model dump
const HELPERS = `(() => {
  const g = SketchPlugin.graph;
  window.__toClient = (x, y) => { const rc = g.container.getBoundingClientRect(), s = g.view.scale, t = g.view.translate;
    return { x: rc.left + (x + t.x) * s - g.container.scrollLeft, y: rc.top + (y + t.y) * s - g.container.scrollTop }; };
  window.__dump = () => { const m = g.getModel(); return Object.values(m.cells).filter(c => c.vertex || c.edge).map(c => ({
    id: c.id, vertex: !!c.vertex, edge: !!c.edge, style: c.style, value: typeof c.value === 'string' ? c.value : '',
    geo: c.geometry && { x: c.geometry.x, y: c.geometry.y, w: c.geometry.width, h: c.geometry.height },
    source: c.source && c.source.id, target: c.target && c.target.id })); };
  window.__pen = async (type, pts) => { for (const p of pts) {
    const target = document.elementFromPoint(p.x, p.y) || document.body;
    target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, composed: true, pointerId: 7, pointerType: 'pen', isPrimary: true,
      clientX: p.x, clientY: p.y, button: type === 'pointermove' ? -1 : 0, buttons: type === 'pointerup' ? 0 : 1, pressure: type === 'pointerup' ? 0 : 0.6 }));
    if (type === 'pointermove') await new Promise(r => setTimeout(r, 4)); } return 1; };
  window.__ptypes = []; addEventListener('pointerdown', (e) => __ptypes.push(e.pointerType + ':' + e.pressure.toFixed(2)), true);
  window.__ev = []; ['pointerdown', 'pointerup', 'pointermove'].forEach(n => addEventListener(n, (e) => { __ev.push(n.slice(7) + '@' + Math.round(performance.now()) + ':' + e.clientX + ',' + e.clientY); if (__ev.length > 40) __ev.shift(); }, true));
  return 1; })()`;

/** Viewport coords for a list of graph points (one round trip). */
const toClient = (pts) => F.js(c, `${JSON.stringify(pts)}.map(p => __toClient(p.x, p.y))`);

/**
 * Draws one stroke (graph coords) and optionally records video frames along the way.
 * "mouse" uses real WebDriver input. Firefox's WebDriver has no pen input yet
 * ("Unimplemented pointerMove for pointerType pen"), so "pen" dispatches
 * PointerEvents with pointerType 'pen' and pressure from inside the page instead.
 */
let inkChecked = false;
async function stroke(pts, type = "pen", frames = 0) {
  const cp = (await toClient(pts)).map((p) => ({ x: Math.round(p.x), y: Math.round(p.y) }));
  const chunk = frames > 0 ? Math.ceil(cp.length / frames) : cp.length;
  if (type === "pen") {
    await F.js(c, `__pen('pointerdown', ${JSON.stringify([cp[0]])})`);
    for (let i = 1; i < cp.length; i += chunk) {
      await F.js(c, `__pen('pointermove', ${JSON.stringify(cp.slice(i, i + chunk))})`);
      if (!inkChecked) {
        inkChecked = true;
        const ink = await F.js(c, `(() => { const s = document.querySelector('.sketch-ink svg'), r = s.getBoundingClientRect(), p = s.querySelector('polyline');
          return { x: r.x, y: r.y, w: r.width, n: p ? p.getAttribute('points').split(' ').length : 0, el: document.elementsFromPoint(${cp[i].x}, ${cp[i].y})[0].nodeName }; })()`);
        F.check(ink.x === 0 && ink.y === 0 && ink.w > 0 && ink.n > 3 && /svg|polyline/i.test(ink.el), "ink is drawn on screen while the pen moves", JSON.stringify(ink));
      }
      if (frames > 0) await frame();
    }
    await F.js(c, `__pen('pointerup', ${JSON.stringify([cp[cp.length - 1]])})`);
    return;
  }
  await F.pointer(c, type, [{ type: "pointerMove", x: cp[0].x, y: cp[0].y, duration: 0 }, { type: "pointerDown", button: 0 }]);
  for (let i = 1; i < cp.length; i += chunk) {
    await F.pointer(c, type, cp.slice(i, i + chunk).map((p) => ({ type: "pointerMove", x: p.x, y: p.y, duration: 8 })));
    if (frames > 0) await frame();
  }
  await F.pointer(c, type, [{ type: "pointerUp", button: 0 }]);
}

/** A double tap as one input sequence (two separate calls can drift apart on a busy machine). */
async function doubleTap(x, y, type = "mouse") {
  const [p] = await toClient([{ x, y }]);
  const one = [{ type: "pointerDown", button: 0 }, { type: "pause", duration: 40 }, { type: "pointerUp", button: 0 }];
  await F.pointer(c, type, [{ type: "pointerMove", x: Math.round(p.x), y: Math.round(p.y), duration: 0 }, ...one, { type: "pause", duration: 120 }, ...one]);
}

/** Waits for the stroke group timer, recording a few frames meanwhile. */
async function settle(n = 1) { for (let i = 0; i < n; i++) { await sleep(600); await frame(); } }

async function frame() { if (ffmpeg) ffmpeg.stdin.write(await F.png(c)); }

const dump = () => F.js(c, "__dump()");
const shape = (kind, box, o = {}) => G.humanise(G.outline(kind, box, o.dir), r, { closed: true, size: Math.min(box.w, box.h), overshoot: 0.08, ...o });
const poly = (pts, size, o = {}) => G.humanise(pts.map(([x, y]) => ({ x, y })), r, { size, wobble: 0.006, jitter: 0.003, ...o });

try {
  // --- 2. install through the Plugins dialog ---------------------------------
  c = await F.page("index.html?splash=0&lang=en");
  F.check(await F.until(() => F.js(c, "typeof Draw !== 'undefined' && !!document.querySelector('.geDiagramContainer')")), "draw.io loaded");
  await sleep(1500);
  // Route 0: paste sketch.js into the DevTools console of a running draw.io (no install at all)
  await F.js(c, `(() => { (0, eval)(${JSON.stringify(readFileSync(resolve(root, "sketch.js"), "utf8"))}); return 1; })()`);
  F.check(await F.js(c, "typeof SketchPlugin !== 'undefined' && !!document.querySelector('.sketch-toggle')"), "pasting sketch.js into the console of a running draw.io loads it");
  await F.reload(c);
  await F.until(() => F.js(c, "typeof Draw !== 'undefined' && !!document.querySelector('.geDiagramContainer')"));
  await sleep(1500);

  // Route 1: Extras > Plugins > Custom...
  await F.js(c, "new Promise(res => Draw.loadPlugin(u => { window.__ui = u; res(1); }))");
  await F.js(c, "__ui.actions.get('plugins').funct()");
  await sleep(500);
  await F.js(c, "[...document.querySelectorAll('.geDialog button')].find(b => b.textContent.startsWith('Custom')).click()");
  await sleep(500);
  await F.js(c, `(() => { const dlgs = document.querySelectorAll('.geDialog'); const d = dlgs[dlgs.length - 1];
    const i = d.querySelector('input'); i.value = 'plugins/sketch.js';
    [...d.querySelectorAll('button')].find(b => b.textContent === 'Add').click(); return 1; })()`);
  await sleep(500);
  await F.shot(c, "01-plugins-dialog");
  await F.js(c, "[...document.querySelectorAll('.geDialog button')].find(b => b.textContent === 'Apply').click()");
  await sleep(800);
  const saved = await F.js(c, "JSON.parse(localStorage.getItem('.drawio-config') || '{}').plugins");
  F.check(Array.isArray(saved) && saved.includes("plugins/sketch.js"), "Plugins dialog saved plugins/sketch.js", JSON.stringify(saved));

  await F.reload(c);
  F.check(await F.until(() => F.js(c, "typeof SketchPlugin !== 'undefined'")), "plugin loaded after reload");
  await sleep(1500);
  await F.js(c, HELPERS);
  await F.js(c, "(SketchPlugin.graph.view.scale = 1, document.querySelectorAll('.geDialog').length)");
  const requests = await F.requests();

  if (video) {
    ffmpeg = spawn("ffmpeg", ["-loglevel", "error", "-y", "-f", "image2pipe", "-framerate", "6", "-i", "-",
      "-vf", "crop=1170:820:230:65,scale=900:-2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "30", resolve(root, "screenshots/demo.mp4")], { stdio: ["pipe", "inherit", "inherit"] });
  }
  await frame();

  // --- 3. sketch mode on with the shortcut -----------------------------------
  await F.combo(c, ["", ""], "S");   // Alt + Shift + S
  F.check(await F.js(c, "SketchPlugin.isActive()"), "Alt+Shift+S turns sketch mode on");
  await frame();

  // Rectangle (pen)
  await stroke(shape("rectangle", { x: 60, y: 60, w: 180, h: 100 }), "pen", video ? 6 : 0);
  await settle(2);
  let cells = await dump();
  let v = cells.filter((x) => x.vertex);
  F.check(v.length === 1 && /^rounded=0;whiteSpace=wrap;html=1;/.test(v[0].style), "pen stroke -> rectangle with draw.io's style", v[0] && v[0].style);
  F.check(v[0] && Math.abs(v[0].geo.x - 60) <= 12 && Math.abs(v[0].geo.w - 180) <= 20 && v[0].geo.x % 10 === 0 && v[0].geo.w % 10 === 0,
    "rectangle sits on the stroke's box, snapped to the 10px grid", JSON.stringify(v[0] && v[0].geo));
  const ptypes = await F.js(c, "__ptypes");
  F.check(ptypes.some((p) => p.startsWith("pen")), "browser delivered pen pointer events", ptypes.slice(0, 2).join(","));
  const rectId = v[0] && v[0].id;

  // Typing straight after drawing edits the label (draw.io's own behaviour on a selected shape)
  F.check(await F.js(c, "SketchPlugin.graph.getSelectionCell() && SketchPlugin.graph.getSelectionCell().id") === rectId, "new shape is selected");
  await F.type(c, "Start");
  await sleep(300);
  F.check(await F.js(c, "SketchPlugin.graph.isEditing()"), "typing starts label editing");
  await frame();
  await F.js(c, "(SketchPlugin.graph.stopEditing(false), 1)");
  cells = await dump();
  F.check(cells.find((x) => x.id === rectId).value.includes("Start"), "label saved", cells.find((x) => x.id === rectId).value);

  // Ellipse (mouse), diamond, triangle, circle
  await stroke(shape("ellipse", { x: 420, y: 50, w: 180, h: 120 }), "mouse", video ? 6 : 0);
  await settle();
  await stroke(shape("diamond", { x: 60, y: 300, w: 180, h: 140 }), "pen", video ? 6 : 0);
  await settle();
  await stroke(shape("triangle", { x: 430, y: 300, w: 150, h: 130 }, { dir: "north" }), "pen", video ? 5 : 0);
  await settle();
  await stroke(shape("ellipse", { x: 700, y: 330, w: 90, h: 90 }), "pen", video ? 4 : 0);
  await settle();
  cells = await dump();
  const byStyle = (re) => cells.filter((x) => x.vertex && re.test(x.style));
  F.check(byStyle(/^ellipse;/).length === 2, "mouse stroke -> ellipse", byStyle(/^ellipse;/).map((x) => x.style).join(" | "));
  F.check(byStyle(/aspect=fixed/).length === 1, "round stroke -> circle (aspect=fixed, w = h)", JSON.stringify(byStyle(/aspect=fixed/).map((x) => x.geo)));
  F.check(byStyle(/^rhombus;/).length === 1, "diamond -> rhombus");
  F.check(byStyle(/^triangle;.*direction=north/).length === 1, "triangle -> triangle;direction=north", byStyle(/^triangle/).map((x) => x.style).join());
  const ellId = byStyle(/^ellipse;whiteSpace=wrap;html=1;$/)[0]?.id, diaId = byStyle(/^rhombus;/)[0]?.id, triId = byStyle(/^triangle;/)[0]?.id;
  await F.shot(c, "02-shapes");

  // Arrow with a flick from the rectangle to the ellipse -> connector
  await stroke(poly([[150, 115], [510, 112], [490, 98], [510, 112], [492, 126]], 360), "pen", video ? 6 : 0);
  await settle(2);
  cells = await dump();
  let e = cells.filter((x) => x.edge);
  F.check(e.length === 1 && e[0].source === rectId && e[0].target === ellId, "arrow stroke rect -> ellipse becomes a connector", JSON.stringify(e[0] && { s: e[0].source, t: e[0].target }));
  F.check(e[0] && /endArrow=classic/.test(e[0].style), "connector has an arrowhead", e[0] && e[0].style);

  // Line from the diamond into empty space -> dangling edge with only a source
  await stroke(poly([[150, 370], [152, 470], [150, 580]], 210), "pen", video ? 4 : 0);
  await settle();
  cells = await dump();
  e = cells.filter((x) => x.edge && x.source === diaId);
  F.check(e.length === 1 && !e[0].target, "line from diamond to empty space -> dangling edge (source only)");

  // Two-stroke arrow in empty space: shaft, then a separate V head
  await stroke(poly([[300, 620], [520, 622]], 220), "pen", video ? 3 : 0);
  await stroke(poly([[495, 605], [522, 622], [495, 640]], 40), "pen", video ? 2 : 0);
  await settle();
  cells = await dump();
  e = cells.filter((x) => x.edge && !x.source && !x.target);
  F.check(e.length === 1 && /endArrow=classic/.test(e[0].style), "shaft + separate head -> one free arrow", e.map((x) => x.style).join(" | "));

  // A squiggle that's no shape -> kept as a draw.io freehand shape
  const squiggle = []; for (let i = 0; i <= 40; i++) squiggle.push([640 + i * 4, 560 + 25 * Math.sin(i / 3)]);
  await stroke(poly(squiggle, 160), "pen", video ? 4 : 0);
  await settle();
  cells = await dump();
  F.check(cells.some((x) => x.vertex && /^shape=stencil\(/.test(x.style)), "unrecognised squiggle -> freehand stencil shape");
  await F.shot(c, "03-connectors-freehand");

  // Scribble over the triangle -> deleted; Ctrl+Z brings it back in one step
  const zz = []; for (let i = 0; i <= 8; i++) zz.push([i % 2 ? 560 : 450, 320 + i * 12]);
  await stroke(poly(zz, 110, { wobble: 0.01 }), "pen", video ? 5 : 0);
  await settle(2);
  cells = await dump();
  F.check(!cells.some((x) => x.id === triId), "scribble over the triangle deletes it");
  await F.combo(c, [""], "z");
  await sleep(400);
  cells = await dump();
  F.check(cells.some((x) => x.id === triId), "Ctrl+Z restores it (one undo step)");
  await F.combo(c, [""], "z");
  await sleep(400);
  cells = await dump();
  F.check(!cells.some((x) => x.vertex && /^shape=stencil\(/.test(x.style)) && cells.some((x) => x.edge && !x.source && !x.target),
    "second Ctrl+Z removes only the freehand shape");
  await frame();

  // Double tap on the ellipse edits its label
  await doubleTap(510, 110);
  await sleep(300);
  const dbl = await F.js(c, "SketchPlugin.graph.isEditing() && SketchPlugin.graph.cellEditor.getEditingCell().id") === ellId;
  F.check(dbl, "double tap edits the label", dbl ? "" : (await F.js(c, "__ev.slice(-8).join(' ')")));
  // Headless Firefox puts no caret in draw.io's contentEditable label editor (draw.io's own
  // double click + typing behaves the same there), so place it before typing.
  if (!dbl) await F.js(c, `(SketchPlugin.graph.startEditingAtCell(SketchPlugin.graph.model.getCell('${ellId}')), 1)`);   // keep going
  await F.js(c, "(() => { const t = SketchPlugin.graph.cellEditor.textarea, r = document.createRange(); r.selectNodeContents(t); getSelection().removeAllRanges(); getSelection().addRange(r); return 1; })()");
  await F.type(c, "Decide");
  await frame();
  const editorInfo = await F.js(c, "[document.activeElement && document.activeElement.className, SketchPlugin.graph.cellEditor.textarea && SketchPlugin.graph.cellEditor.textarea.innerHTML]");
  await F.js(c, "(SketchPlugin.graph.stopEditing(false), 1)");
  cells = await dump();
  F.check(cells.find((x) => x.id === ellId).value.includes("Decide"), "typed label lands in the double-tapped shape", JSON.stringify(editorInfo));

  // Settings: orthogonal connector, arrowhead only when drawn
  await F.js(c, "(SketchPlugin.settings.connectorStyle = 'orthogonal', SketchPlugin.settings.connectorArrow = 'drawn', SketchPlugin.saveSettings(), 1)");
  await stroke(poly([[240, 370], [340, 372], [500, 375]], 260), "pen", video ? 4 : 0);
  await settle(2);
  cells = await dump();
  e = cells.filter((x) => x.edge && x.source === diaId && x.target === triId);
  F.check(e.length === 1 && /edgeStyle=orthogonalEdgeStyle/.test(e[0].style) && /endArrow=none/.test(e[0].style),
    "orthogonal setting + plain line between shapes -> orthogonal connector without arrowhead", e[0] && e[0].style);
  F.check(await F.js(c, "JSON.parse(localStorage.getItem('drawio-sketch-plugin')).connectorStyle") === "orthogonal", "settings persist in localStorage");
  // A box drawn around the circle goes behind it (a frame, not a cover)
  await stroke(shape("rectangle", { x: 670, y: 300, w: 150, h: 150 }), "pen", video ? 4 : 0);
  await settle(2);
  const order = await F.js(c, `(() => { const g = SketchPlugin.graph, m = g.getModel(), kids = m.getChildVertices(g.getDefaultParent());
    const circle = kids.find(k => /aspect=fixed/.test(k.style)), frame = kids[kids.length - 1] === circle ? kids.find(k => /^rounded=/.test(k.style) && k.geometry.width >= 140) : null;
    return frame ? [kids.indexOf(frame), kids.indexOf(circle)] : null; })()`);
  F.check(order && order[0] < order[1], "a box drawn around a shape is sent behind it", JSON.stringify(order));
  await F.shot(c, "04-flowchart");
  await frame(); await frame();

  // Settings dialog renders
  await F.js(c, "(SketchPlugin.ui.actions.get('sketchSettings').funct(), 1)");
  await sleep(500);
  F.check(await F.js(c, "!!document.querySelector('.sketch-settings input[name=threshold]')"), "settings dialog opens");
  await F.shot(c, "05-settings");
  await F.js(c, "(SketchPlugin.ui.hideDialog(), 1)");

  // Extras menu has the items
  await F.js(c, "(document.querySelectorAll('.geMenubar a').forEach(a => { if (a.textContent === 'Extras') a.click(); }), 1)");
  await sleep(400);
  F.check(await F.js(c, "[...document.querySelectorAll('.mxPopupMenu td')].some(td => td.textContent.includes('Sketch mode'))"), "Extras menu lists Sketch mode");
  await F.shot(c, "06-extras-menu");
  await F.js(c, "(SketchPlugin.graph.popupMenuHandler.hideMenu(), SketchPlugin.ui.menubar && SketchPlugin.ui.menubar.hideMenu && SketchPlugin.ui.menubar.hideMenu(), document.body.click(), 1)");
  await F.combo(c, [""], "").catch(() => {});

  // Sketch mode off: a drag is a normal rubber-band selection again, nothing new is created
  await F.combo(c, ["", ""], "S");
  F.check(!(await F.js(c, "SketchPlugin.isActive()")), "Alt+Shift+S turns sketch mode off");
  const before = (await dump()).length;
  await stroke([{ x: 20, y: 20 }, { x: 120, y: 30 }, { x: 260, y: 200 }], "mouse");
  await sleep(700);
  const sel = await F.js(c, "SketchPlugin.graph.getSelectionCount()");
  F.check((await dump()).length === before && sel >= 1, "with sketch mode off, dragging selects (normal editing)", "selected " + sel);
  await frame();

  const external = requests.filter((u) => !u.startsWith(`http://127.0.0.1:${PORT}/`) && !u.startsWith("data:") && !u.startsWith("blob:"));
  F.check(external.length === 0, "no requests outside localhost while sketching", external.slice(0, 3).join(" "));
  const own = errors.filter((t) => /sketch/i.test(t));
  F.check(own.length === 0, "no console errors from the plugin", own.slice(0, 2).join(" | "));
  if (errors.length) console.log("  (other console errors: " + errors.length + ", e.g. " + errors.slice(0, 2).join(" | ").slice(0, 200) + ")");
} catch (err) {
  console.log("  FAIL  crashed: " + (err && err.stack || err));
  F.failed++;
}

console.log(`\n${F.passed} passed, ${F.failed} failed`);
if (ffmpeg) {
  ffmpeg.stdin.end();
  await new Promise((ok) => ffmpeg.on("close", ok));
  execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-i", resolve(root, "screenshots/demo.mp4"), "-vf", "fps=6,scale=640:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=64[p];[b][p]paletteuse=dither=bayer",
    resolve(root, "screenshots/demo.gif")]);
  console.log("  saved screenshots/demo.mp4 and demo.gif");
}
done(F.failed ? 1 : 0);
