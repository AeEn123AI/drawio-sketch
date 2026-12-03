# Sketch to Shapes, a draw.io plugin

Draw freehand with a pen tablet (or a mouse) and your strokes turn into normal draw.io shapes and connectors. It's made for concept maps and flowcharts.

![demo](screenshots/demo.gif)

Everything is in one file, [`sketch.js`](sketch.js), with no dependencies and no network calls. The top half is the recogniser (plain geometry, runs in Node too). The bottom half is the draw.io glue. It's written to be read and audited.

## What you can draw

Turn on **Sketch mode** with the pen button in the bottom-left corner of the canvas, **Extras > Sketch mode**, or **Alt+Shift+S**. Then draw:

| You draw | You get |
|---|---|
| a closed box | rectangle (`rounded=0;whiteSpace=wrap;html=1;`), or a rounded rectangle if the corners are clearly round |
| a closed oval / circle | ellipse (`ellipse;…`); near-round ones snap to a circle (`aspect=fixed`) |
| a closed diamond | flowchart decision (`rhombus;…`) |
| a closed triangle | triangle pointing up / down / left / right (`triangle;direction=…`) |
| a straight stroke | a line (edge with no arrowhead) |
| a stroke with a little hook back at one end, or a line plus a separate small "V" | an arrow, pointing at the hook |
| any stroke that starts on one shape and ends on another | a **connector** between them (source/target set, so it follows the shapes when you move them) |
| a stroke from a shape into empty space | a dangling connector attached at the shape end |
| a zigzag scribble over shapes | deletes them |
| the pen's **eraser end** over shapes | deletes what it touches |
| tap / double tap (within 0.5 s) | select / edit the label |
| anything else | kept as a draw.io freehand shape (or dropped, see settings) |

Details:

- The new shape takes the stroke's bounding box, snapped to the grid when the grid is on.
- A shape made of 2 strokes (say two halves of a circle) works if the second stroke starts within the grouping delay (450 ms by default).
- After a shape appears it is selected, so you can **just start typing** to give it a label, like any draw.io shape. Double tap or double click also edits.
- **One Ctrl+Z per recognised item.** Each shape or connector is a single undo step.
- Shapes are standard draw.io cells with draw.io's own style strings, so they look and behave like shapes from the sidebar.
- With Sketch mode off, nothing changes: normal selecting, dragging and editing. The middle and right mouse buttons still pan and open the context menu while it's on.
- A box drawn *around* existing shapes is sent behind them, so it works as a frame and doesn't cover them.
- Esc throws away strokes that haven't been recognised yet.

## Settings

**Extras > Sketch settings...** (saved in the browser's localStorage under `drawio-sketch-plugin`):

| Setting | Default | Meaning |
|---|---|---|
| Confidence threshold | 0.50 | closed strokes below this become freehand (or get dropped) |
| Unrecognised strokes | keep as freehand | or *drop* |
| Connector style | straight | or *orthogonal* (`edgeStyle=orthogonalEdgeStyle`) |
| Connector arrowhead | always | or *only when drawn* (needs the hook/V at the end) |
| Group strokes within | 450 ms | 0 = recognise every stroke on its own, straight away |
| Rounded rectangles | on | off = every box is a sharp rectangle |
| Snap to circles | on | off = ellipses keep their exact box |
| Finger touch draws | off | off means only pen and mouse draw (palm rejection) |

## Install

draw.io only loads custom plugins when two things are true. `window.ALLOW_CUSTOM_PLUGINS` must be `true`; it defaults to `false` (`js/diagramly/Init.js`). And the plugin URL must be on the **same origin** as the editor (`App.isSameDomain` in `js/diagramly/App.js`). The `?p=` URL parameter only takes the built-in plugin IDs from `App.pluginRegistry`, so a custom file can't be loaded that way. Because of this, the hosted app.diagrams.net can't load the plugin. You need your own copy of draw.io:

### (b) Local static copy + `python -m http.server` (easiest, tested)

```sh
mkdir ~/drawio && cd ~/drawio
curl -LO https://github.com/jgraph/drawio/releases/latest/download/draw.war   # ~55 MB
mkdir webapp && cd webapp && unzip -q ../draw.war && rm ../draw.war          # ~150 MB unpacked
cp /path/to/sketch.js plugins/sketch.js
echo 'window.ALLOW_CUSTOM_PLUGINS = true;' >> js/PreConfig.js
python3 -m http.server 8080 --bind 127.0.0.1
```

Open <http://127.0.0.1:8080/>, go to **Extras > Plugins > Custom...**, type `plugins/sketch.js`, press **Add**, then **Apply**, and reload the page. The plugin list is stored in the browser (localStorage `.drawio-config`), so it loads on every visit to that address after this. For a desktop-app feel on CachyOS, install the page as an app from your browser (Chromium: menu > *Install page as app*). Then it gets its own window and launcher.

Don't add `?offline=1` to the URL, because it turns plugins off.

### (a) Self-hosted Docker (`jgraph/drawio`)

The image's entrypoint rewrites `js/PreConfig.js` on every start. It has no `PLUGINS` variable, and none of its `DRAWIO_*` variables sets `ALLOW_CUSTOM_PLUGINS`. The entrypoint ends with `exec "$@"`, though, so you can override the command to append the flag after PreConfig.js is written. Then mount the plugin into the webapp:

```yaml
services:
  drawio:
    image: jgraph/drawio
    ports: ["8080:8080"]
    volumes:
      - ./sketch.js:/usr/local/tomcat/webapps/draw/plugins/sketch.js:ro
    command: ["sh", "-c", "echo 'window.ALLOW_CUSTOM_PLUGINS = true;' >> /usr/local/tomcat/webapps/draw/js/PreConfig.js && exec catalina.sh run"]
```

Then follow the same steps as above: **Extras > Plugins > Custom...** `plugins/sketch.js` > Add > Apply > reload.

*Not tested here.* There was no Docker on the test machine. The paths and entrypoint behaviour come from reading `jgraph/docker-drawio` (`Dockerfile`, `docker-entrypoint.sh`), and the webapp side is the same one tested in (b).

### (c) draw.io Desktop

**Not possible in current versions.** drawio-desktop removed external plugins in **v31.1.5** (2026-07-30, release note: "Removes plugin system #2499"). `--enable-plugins` is gone, the Electron side now answers `isPluginsEnabled` with `false`, and `ElectronApp.js` only loads `./plugins/` files shipped inside the app. Older versions had `--enable-plugins`, but it was flaky (drawio-desktop #1508) and those versions no longer get security fixes, so I wouldn't use them. Use (b) in a browser instead. `.drawio` files are the same either way.

### Quick try without installing

On any draw.io you host yourself (or the local copy), you can paste the whole of `sketch.js` into the browser's DevTools console. It loads straight away. Reloading the page removes it. (This route is covered by the browser test.)

## Tests

```sh
node tests/recognizer.test.js            # recogniser on generated noisy strokes (no browser)
node tests/recognizer.test.js 300 --messy
node tests/browser.test.mjs /path/to/drawio/webapp [--video]   # real draw.io in headless Firefox
```

**Recogniser unit test.** Synthetic strokes (`tests/gen.js`) start at a random point and direction, with rounded corners, wobble, jitter, overshoot or a gap at the end, uneven speed and a small rotation. Results with 300 samples per class (seed 12345, default threshold 0.5):

| class | normal | messy (2× jitter + wobble, more overshoot, ±8°) |
|---|---|---|
| rectangle | 99% | 73% |
| rounded rectangle (vs sharp) | 91% | 58% |
| ellipse / circle | 100% / 100% | 100% / 100% |
| diamond | 98% | 87% |
| triangle (with direction) | 100% | 95% |
| line | 100% | 90% |
| arrow, 1 stroke / 2 strokes | 100% / 100% | 95% / 92% |
| scribble | 97% | 90% |
| circle drawn as 2 halves | 100% | 98% |
| *non-shapes left alone*: star, arc, S-curve, spiral | 100% each | 100% each |
| **overall** | **99.0%** | **91.8%** |

On messy input most misses are safe ones: the stroke stays as freehand instead of turning into the wrong shape. The weakest spot is telling a rounded rectangle from a sharp one, which is why sharp wins when it's close.

**Browser test.** This uses the real draw.io v32.8.0 webapp from the release `draw.war`, in headless Firefox. Mouse strokes are real WebDriver input. Firefox's WebDriver has no pen input yet, so pen strokes are dispatched as `PointerEvent`s with `pointerType: 'pen'` and pressure. Every check reads the graph model directly. It checks 35 things:

- install via the Plugins dialog, and via a console paste
- Alt+Shift+S on and off, and ink visible while drawing
- rectangle on the stroke box and snapped to the grid
- typing a label straight after drawing
- ellipse (mouse), circle, diamond, triangle direction
- arrow from rectangle to ellipse: an edge with source and target set, plus an arrowhead
- line from a shape into empty space: an edge with only a source
- two-stroke arrow, and a squiggle kept as a freehand stencil
- scribble deletes the triangle, Ctrl+Z restores it in one step
- double tap edits the label
- orthogonal / no-arrowhead settings, which persist
- a box drawn around the circle goes behind it
- settings dialog and Extras menu
- with Sketch mode off, dragging selects as normal
- no requests to anything but localhost while sketching, and no console errors from the plugin

Screenshots are in `screenshots/`.

## Limitations

- Shapes are axis-aligned only: a tilted square comes out as a diamond or a rectangle, never a rotated box.
- Only the shapes listed above. Cylinders, parallelograms, clouds, stars, text recognition and the like are out of scope.
- An arrowhead at the *start* of a stroke is understood (drawn head first). A double-headed arrow isn't.
- New shapes always go on the current layer's top level, not inside containers or groups.
- A rectangle drawn twice round can count as a scribble (it turns back on itself 4 times) and delete what's under it. Ctrl+Z fixes it.
- Pen pressure only changes the ink width on screen, not the shapes.
- The pen eraser end needs a tablet driver that reports it as the eraser button (`buttons & 32`). Most Wacom/Huion drivers on Linux do, but I couldn't test it here.
- The touch/pen behaviour on a real tablet hasn't been tried. The tests use synthetic pointer events.
- Headless Firefox puts no caret in draw.io's label editor until one is placed (draw.io's own double click behaves the same there), so the test places it. In a normal browser this isn't needed.
