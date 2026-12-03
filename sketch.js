/**
 * Sketch to Shapes: a draw.io plugin.
 *
 * Draw freehand with a pen or mouse while "Sketch mode" is on and each stroke
 * is turned into a normal draw.io shape:
 *
 *   closed strokes  -> rectangle, rounded rectangle, ellipse/circle, diamond, triangle
 *   open strokes    -> line or arrow (dangling), or a connector when the stroke
 *                      starts and/or ends on an existing shape
 *   zigzag scribble -> deletes the shapes it covers
 *   pen eraser end  -> deletes the shapes it touches
 *   tap / double tap-> select / edit label
 *
 * Everything is in this one file, with no dependencies and no network access.
 * The file has two halves:
 *
 *   1. SketchRecognizer: pure maths on arrays of {x, y} points. No DOM, no
 *      draw.io. It also runs under Node for the unit tests (tests/recognizer.test.js).
 *   2. The draw.io glue (only runs inside draw.io via Draw.loadPlugin): pointer
 *      capture, ink overlay, turning results into cells, menu, shortcut, settings.
 *
 * How the recogniser works (all geometry, no training data):
 *   - Strokes are resampled to evenly spaced points, so drawing speed does not matter.
 *   - "Closed" = the end comes back near the start. Overshoot past the start is
 *     trimmed off first.
 *   - A closed stroke is compared against ideal outlines (rectangle, rounded
 *     rectangle, ellipse, diamond, 4 triangle directions) fitted to the stroke's
 *     bounding box. The score is a two-way average distance (stroke to outline
 *     and outline to stroke) divided by the box diagonal. Lowest score wins.
 *   - Confidence combines "how good is the best fit" with "how clearly does it
 *     beat the runner-up of a different kind".
 *   - Open strokes: many sharp back-and-forth turns = scribble; otherwise a
 *     straight-ish stroke is a line, and a short hook back at either end is an
 *     arrowhead ("flick").
 *
 * License: Apache-2.0 (same as draw.io).
 */
(function (root)
{
	'use strict';

	// ---------------------------------------------------------------------
	// 1. Recogniser (pure functions)
	// ---------------------------------------------------------------------

	var R = {};

	/** Tunables. Distances are fractions of the stroke's bounding-box diagonal unless noted. */
	R.defaults = {
		resampleN: 64,          // points per stroke after resampling
		closedGap: 0.22,        // end within this of start (after overshoot trim) => closed
		lineStraightness: 0.85, // chord / path length above this => line (after smoothing)
		scribbleTurns: 4,       // turns back along x or y at least this often => scribble
		scribbleRatio: 2.5,     // ...and path length / diagonal above this
		lineDeviation: 0.12,    // a line may bow away from its chord by this fraction of its length
		goodFit: 0.085,         // a fit error of this or worse => zero confidence
		clearMargin: 0.30,      // runner-up this much worse (relative) => full margin confidence
		allowRounded: true,
		allowCircle: true
	};

	function dist(a, b) { var dx = a.x - b.x, dy = a.y - b.y; return Math.sqrt(dx * dx + dy * dy); }
	function clamp01(v) { return v < 0 ? 0 : (v > 1 ? 1 : v); }

	R.pathLength = function (pts)
	{
		var len = 0;
		for (var i = 1; i < pts.length; i++) len += dist(pts[i - 1], pts[i]);
		return len;
	};

	R.bbox = function (pts)
	{
		var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
		for (var i = 0; i < pts.length; i++)
		{
			var p = pts[i];
			if (p.x < minX) minX = p.x; if (p.y < minY) minY = p.y;
			if (p.x > maxX) maxX = p.x; if (p.y > maxY) maxY = p.y;
		}
		return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
	};

	function diagOf(b) { return Math.max(1e-6, Math.sqrt(b.width * b.width + b.height * b.height)); }

	/** Resamples a polyline to n points spaced evenly along its length (the classic $1 step). */
	R.resample = function (pts, n)
	{
		if (pts.length < 2) return pts.slice();
		var step = R.pathLength(pts) / (n - 1), acc = 0;
		var out = [{ x: pts[0].x, y: pts[0].y }], prev = pts[0];

		for (var i = 1; i < pts.length; i++)
		{
			var cur = pts[i], d = dist(prev, cur);

			if (step > 0 && acc + d >= step)
			{
				var t = (step - acc) / d;
				var q = { x: prev.x + t * (cur.x - prev.x), y: prev.y + t * (cur.y - prev.y) };
				out.push(q);
				prev = q; acc = 0; i--;   // keep walking the same segment from q
			}
			else
			{
				acc += d; prev = cur;
			}
		}

		while (out.length < n) out.push({ x: pts[pts.length - 1].x, y: pts[pts.length - 1].y });
		out.length = n;
		return out;
	};

	/**
	 * Finds where the stroke closes. Looks for the closest pair (i in the first
	 * quarter, j in the last quarter). With overshoot, that pair is where the end
	 * crosses the start, and the bit outside [i, j] is the overshoot.
	 */
	R.closure = function (pts)
	{
		var n = pts.length, q = Math.max(1, Math.floor(n / 4));
		var best = { gap: Infinity, i: 0, j: n - 1 };

		for (var i = 0; i <= q; i++)
		{
			for (var j = n - 1 - q; j < n; j++)
			{
				var d = dist(pts[i], pts[j]);
				if (d < best.gap) best = { gap: d, i: i, j: j };
			}
		}

		return best;
	};

	/** Turning angles (radians, 0 = straight on) along a resampled stroke, using a stride to ignore jitter. */
	R.turnAngles = function (pts, stride)
	{
		var out = [];
		for (var i = stride; i < pts.length - stride; i++)
		{
			var a = pts[i - stride], b = pts[i], c = pts[i + stride];
			var ux = b.x - a.x, uy = b.y - a.y, vx = c.x - b.x, vy = c.y - b.y;
			var lu = Math.sqrt(ux * ux + uy * uy), lv = Math.sqrt(vx * vx + vy * vy);
			if (lu < 1e-9 || lv < 1e-9) { out.push(0); continue; }
			out.push(Math.acos(Math.max(-1, Math.min(1, (ux * vx + uy * vy) / (lu * lv)))));
		}
		return out;
	};

	/**
	 * Light smoothing ([1 2 1] kernel, a few passes) to take out pen jitter and
	 * mouse stair-steps. End points stay where they are.
	 */
	R.smooth = function (pts, passes)
	{
		var cur = pts;
		for (var k = 0; k < passes; k++)
		{
			var out = [cur[0]];
			for (var i = 1; i < cur.length - 1; i++)
			{
				out.push({ x: (cur[i - 1].x + 2 * cur[i].x + cur[i + 1].x) / 4, y: (cur[i - 1].y + 2 * cur[i].y + cur[i + 1].y) / 4 });
			}
			out.push(cur[cur.length - 1]);
			cur = out;
		}
		return cur;
	};

	/**
	 * Zigzag count: how many times the stroke turns back along x or along y,
	 * ignoring wiggles smaller than a quarter of the stroke's extent on that
	 * axis. A rectangle or circle turns back 2-3 times, a scribble many times.
	 */
	R.countReversals = function (pts)
	{
		var box = R.bbox(pts);
		function along(key, extent)
		{
			var hyst = 0.25 * extent, count = 0, dir = 0, lo = pts[0][key], hi = pts[0][key];
			for (var i = 1; i < pts.length; i++)
			{
				var v = pts[i][key];
				if (v > hi) hi = v;
				if (v < lo) lo = v;
				if (dir >= 0 && hi - v > hyst) { if (dir > 0) count++; dir = -1; lo = hi = v; }
				else if (dir <= 0 && v - lo > hyst) { if (dir < 0) count++; dir = 1; lo = hi = v; }
			}
			return count;
		}
		return Math.max(along('x', box.width), along('y', box.height));
	};

	/**
	 * Total turning along the path in radians: [signed, absolute]. A zigzag turns
	 * left, right, left... so its signed total stays small; a spiral or a loop
	 * keeps turning one way.
	 */
	R.turning = function (pts)
	{
		var signed = 0, abs = 0;
		for (var i = 1; i < pts.length - 1; i++)
		{
			var a1 = Math.atan2(pts[i].y - pts[i - 1].y, pts[i].x - pts[i - 1].x);
			var a2 = Math.atan2(pts[i + 1].y - pts[i].y, pts[i + 1].x - pts[i].x);
			var d = a2 - a1;
			while (d > Math.PI) d -= 2 * Math.PI;
			while (d < -Math.PI) d += 2 * Math.PI;
			signed += d; abs += Math.abs(d);
		}
		return [signed, abs];
	};

	/** Scribble = turns back and forth often, alternating sides (not a spiral). */
	R.isScribble = function (pts, opts)
	{
		var box = R.bbox(pts), len = R.pathLength(pts), t = R.turning(pts);
		return R.countReversals(pts) >= opts.scribbleTurns && len / diagOf(box) > opts.scribbleRatio &&
			Math.abs(t[0]) < 0.4 * t[1];
	};

	/** Area of a polygon (shoelace formula). */
	function area(poly)
	{
		var a = 0;
		for (var i = 0; i < poly.length; i++)
		{
			var p = poly[i], q = poly[(i + 1) % poly.length];
			a += p.x * q.y - q.x * p.y;
		}
		return Math.abs(a) / 2;
	}

	/** Convex hull (Andrew's monotone chain). */
	function hull(pts)
	{
		var p = pts.slice().sort(function (a, b) { return a.x - b.x || a.y - b.y; });
		var cross = function (o, a, b) { return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x); };
		var lower = [], upper = [], i;
		for (i = 0; i < p.length; i++)
		{
			while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p[i]) <= 0) lower.pop();
			lower.push(p[i]);
		}
		for (i = p.length - 1; i >= 0; i--)
		{
			while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p[i]) <= 0) upper.pop();
			upper.push(p[i]);
		}
		return lower.slice(0, -1).concat(upper.slice(0, -1));
	}

	/** Solidity = stroke area / convex hull area: ~1 for the shapes we know, low for stars and other concave doodles. */
	R.solidity = function (pts)
	{
		var h = area(hull(pts));
		return h > 0 ? area(pts) / h : 0;
	};

	// --- Ideal outlines, each a closed polygon fitted to a box -------------

	function ellipsePoly(b, n)
	{
		var out = [], cx = b.x + b.width / 2, cy = b.y + b.height / 2;
		for (var i = 0; i < n; i++)
		{
			var a = 2 * Math.PI * i / n;
			out.push({ x: cx + Math.cos(a) * b.width / 2, y: cy + Math.sin(a) * b.height / 2 });
		}
		return out;
	}

	function roundedRectPoly(b, r)
	{
		// Corners are quarter circles of radius r, 6 points each
		var out = [], c = [
			[b.x + b.width - r, b.y + r, -Math.PI / 2], [b.x + b.width - r, b.y + b.height - r, 0],
			[b.x + r, b.y + b.height - r, Math.PI / 2], [b.x + r, b.y + r, Math.PI]];
		for (var k = 0; k < 4; k++)
		{
			for (var i = 0; i <= 5; i++)
			{
				var a = c[k][2] + (Math.PI / 2) * i / 5;
				out.push({ x: c[k][0] + Math.cos(a) * r, y: c[k][1] + Math.sin(a) * r });
			}
		}
		return out;
	}

	/** The candidate shapes. "family" groups variants so they don't count as each other's runner-up. */
	R.templates = function (b, opts)
	{
		var x0 = b.x, y0 = b.y, x1 = b.x + b.width, y1 = b.y + b.height;
		var mx = (x0 + x1) / 2, my = (y0 + y1) / 2;
		var list = [
			{ type: 'rectangle', family: 'rect', poly: [{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }] },
			{ type: 'ellipse', family: 'ellipse', poly: ellipsePoly(b, 48) },
			{ type: 'diamond', family: 'diamond', poly: [{ x: mx, y: y0 }, { x: x1, y: my }, { x: mx, y: y1 }, { x: x0, y: my }] },
			{ type: 'triangle', dir: 'north', family: 'triangle', poly: [{ x: mx, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }] },
			{ type: 'triangle', dir: 'south', family: 'triangle', poly: [{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: mx, y: y1 }] },
			{ type: 'triangle', dir: 'east', family: 'triangle', poly: [{ x: x0, y: y0 }, { x: x1, y: my }, { x: x0, y: y1 }] },
			{ type: 'triangle', dir: 'west', family: 'triangle', poly: [{ x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: my }] }
		];

		if (opts.allowRounded)
		{
			list.push({ type: 'rectangle', rounded: true, family: 'rect',
				poly: roundedRectPoly(b, 0.22 * Math.min(b.width, b.height)) });
		}

		return list;
	};

	function distToSegment(p, a, b)
	{
		var dx = b.x - a.x, dy = b.y - a.y, l2 = dx * dx + dy * dy;
		var t = l2 > 0 ? ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2 : 0;
		t = t < 0 ? 0 : (t > 1 ? 1 : t);
		var qx = a.x + t * dx - p.x, qy = a.y + t * dy - p.y;
		return Math.sqrt(qx * qx + qy * qy);
	}

	function distToPolygon(p, poly)
	{
		var best = Infinity;
		for (var i = 0; i < poly.length; i++)
		{
			var d = distToSegment(p, poly[i], poly[(i + 1) % poly.length]);
			if (d < best) best = d;
		}
		return best;
	}

	/**
	 * Two-way fit error between a closed stroke and an outline: average distance
	 * from stroke to outline, plus average distance from outline to stroke (so a
	 * half-drawn shape does not match a whole one). Divided by the diagonal.
	 */
	R.fitError = function (pts, poly, diag)
	{
		var a = 0, i;
		for (i = 0; i < pts.length; i++) a += distToPolygon(pts[i], poly);
		a /= pts.length;

		var outline = R.resample(poly.concat([poly[0]]), 48), b = 0;
		for (i = 0; i < outline.length; i++) b += distToPolygon(outline[i], pts);
		b /= outline.length;

		return (a + b) / 2 / diag;
	};

	/** Recognises one closed stroke (already resampled and overshoot-trimmed). */
	R.recognizeClosed = function (pts, opts)
	{
		var box = R.bbox(pts), diag = diagOf(box);

		// A very flat "closed" stroke is really a line drawn there and back
		if (Math.min(box.width, box.height) < 0.08 * diag) return null;

		// Our shapes go round exactly once; a spiral or a double loop goes round more
		// (smoothed first: a tiny back-step where two strokes join would count as half a turn)
		var loops = Math.abs(R.turning(R.smooth(pts, 2))[0]) / (2 * Math.PI);
		if (loops > 1.4) return null;

		var cands = R.templates(box, opts);
		for (var i = 0; i < cands.length; i++) cands[i].err = R.fitError(pts, cands[i].poly, diag);

		// Rectangle vs ellipse tie-break: a box's corners fill its bounding box
		// (convex hull ~90% of the box), an ellipse fills ~78%. This holds up
		// better than the outline fit when the hand wobbles.
		var fill = area(hull(pts)) / Math.max(1e-9, box.width * box.height);
		var boxy = fill >= 0.84 ? 0.8 : (fill <= 0.8 ? 1.25 : 1);
		for (i = 0; i < cands.length; i++)
		{
			if (cands[i].family === 'rect') cands[i].err *= boxy;
			if (cands[i].family === 'ellipse') cands[i].err /= boxy;
		}

		cands.sort(function (a, b) { return a.err - b.err; });

		var best = cands[0];

		// Hand-drawn sharp rectangles tend to look a bit rounded: only call it
		// rounded when it clearly fits the rounded outline better
		if (best.type === 'rectangle' && best.rounded)
		{
			for (i = 1; i < cands.length; i++)
			{
				if (cands[i].type === 'rectangle' && !cands[i].rounded)
				{
					if (cands[i].err < best.err * 1.3) best = cands[i];
					break;
				}
			}
		}

		var runnerUp = null;
		for (i = 0; i < cands.length; i++)
		{
			if (cands[i].family !== best.family) { runnerUp = cands[i]; break; }
		}

		var fit = clamp01(1 - best.err / opts.goodFit);
		var margin = runnerUp ? clamp01((runnerUp.err - best.err) / Math.max(1e-9, runnerUp.err) / opts.clearMargin) : 1;
		// All our shapes are convex: a concave doodle (star, heart, "8") loses confidence
		var solid = clamp01((R.solidity(pts) - 0.72) / 0.15);
		var conf = Math.sqrt(fit * margin) * solid;

		var res = { type: best.type, conf: conf, box: box, closed: true, err: best.err,
			runnerUp: runnerUp ? runnerUp.type + (runnerUp.dir ? ':' + runnerUp.dir : '') : null };
		if (best.dir) res.dir = best.dir;
		if (best.rounded) res.rounded = true;

		if (best.type === 'ellipse' && opts.allowCircle &&
			Math.abs(box.width - box.height) < 0.14 * Math.max(box.width, box.height))
		{
			res.circle = true;
		}

		return res;
	};

	/**
	 * Looks for an arrowhead "flick" at the END of an open stroke: the stroke runs
	 * out to a tip (the point farthest from the start), then hooks back a short
	 * way, off to the side of the shaft. Returns the tip index or -1.
	 */
	R.findEndFlick = function (pts)
	{
		// The tip is the first point (nearly) as far from the start as the stroke
		// gets: with a barb-tip-barb head the pen visits the tip twice.
		var n = pts.length, tip = 0, far = -1, i;
		for (i = 0; i < n; i++) far = Math.max(far, dist(pts[0], pts[i]));
		for (i = 0; i < n; i++) if (dist(pts[0], pts[i]) >= 0.97 * far) { tip = i; break; }
		while (tip < n - 1 && dist(pts[0], pts[tip + 1]) > dist(pts[0], pts[tip])) tip++;   // walk on to the actual tip
		far = dist(pts[0], pts[tip]);

		if (tip >= n - 2 || far <= 0) return -1;

		var shaft = pts.slice(0, tip + 1), tail = pts.slice(tip);
		var shaftLen = R.pathLength(shaft), tailLen = R.pathLength(tail);

		if (dist(shaft[0], shaft[shaft.length - 1]) / Math.max(1e-9, shaftLen) < 0.75) return -1; // shaft too bendy
		if (tailLen < 0.07 * shaftLen || tailLen > 1.4 * shaftLen) return -1;

		// The tail must stay near the tip, and stick out sideways from the shaft line
		var a = pts[0], t = pts[tip], side = 0;
		var ux = (t.x - a.x) / far, uy = (t.y - a.y) / far;
		for (i = 0; i < tail.length; i++)
		{
			if (dist(tail[i], t) > 0.6 * shaftLen) return -1;
			var off = Math.abs((tail[i].x - a.x) * uy - (tail[i].y - a.y) * ux);
			if (off > side) side = off;
		}

		if (side <= 0.03 * shaftLen) return -1;

		// And the pen must turn back sharply at the tip: the tail heads back
		// against the shaft direction (an arc only bends gently)
		var k = Math.min(4, n - 1 - tip), b2 = pts[tip + k];
		var vx = b2.x - t.x, vy = b2.y - t.y, vl = Math.sqrt(vx * vx + vy * vy);
		return vl > 0 && (vx * ux + vy * uy) / vl < -0.35 ? tip : -1;
	};

	/** Recognises one open stroke. Returns line/arrow/scribble/curve. */
	R.recognizeOpen = function (pts, raw, opts)
	{
		var box = R.bbox(pts), diag = diagOf(box), len = R.pathLength(pts);

		if (R.isScribble(pts, opts))
		{
			return { type: 'scribble', conf: 1, box: box, closed: false };
		}

		var start = raw[0], end = raw[raw.length - 1];

		// Arrowhead flick at the end, or at the start (drawn head first)
		var tip = R.findEndFlick(pts);
		if (tip >= 0)
		{
			return { type: 'arrow', conf: 1, box: box, closed: false, from: start, to: pts[tip], head: 'end' };
		}

		var rev = pts.slice().reverse();
		tip = R.findEndFlick(rev);
		if (tip >= 0)
		{
			return { type: 'arrow', conf: 1, box: box, closed: false, from: end, to: rev[tip], head: 'start' };
		}

		// Line: the stroke stays close to the straight chord between its ends
		var a = pts[0], b = pts[pts.length - 1], chord = dist(a, b), dev = 0;
		for (var i = 0; i < pts.length && chord > 0; i++)
		{
			dev = Math.max(dev, Math.abs((pts[i].x - a.x) * (b.y - a.y) - (pts[i].y - a.y) * (b.x - a.x)) / chord);
		}
		var straight = chord / Math.max(1e-9, len);
		if (chord > 0 && straight >= opts.lineStraightness && dev <= opts.lineDeviation * chord)
		{
			return { type: 'line', conf: clamp01(1 - dev / (opts.lineDeviation * chord)), box: box, closed: false, from: start, to: end };
		}

		// Anything else: a curve. Still useful as a connector between shapes.
		return { type: 'curve', conf: 0, box: box, closed: false, from: start, to: end };
	};

	/**
	 * Recognises a single stroke.
	 * @param raw  array of {x, y} in any units (draw.io graph units in the plugin)
	 * @param opts optional overrides of R.defaults
	 * @returns {type, conf, box, closed, ...}; type is one of
	 *   rectangle, ellipse, diamond, triangle, line, arrow, scribble, curve, dot
	 */
	R.recognize = function (raw, opts)
	{
		opts = R.options(opts);

		var box = R.bbox(raw);
		if (raw.length < 3 || diagOf(box) < 4) return { type: 'dot', conf: 1, box: box, closed: false };

		// Closed shapes are fitted on the plain resampled points (smoothing would
		// round off corners); open-stroke tests use a smoothed copy.
		var even = R.resample(raw, opts.resampleN);
		var pts = R.smooth(even, 2);
		var diag = diagOf(box), c = R.closure(even);

		// Closed if the ends meet (after cutting off any overshoot). Scribbles are
		// checked first since a zigzag can end where it started.
		var len = R.pathLength(pts);
		var scribble = R.isScribble(pts, opts);

		if (!scribble && c.gap < opts.closedGap * diag && len > 2 * diag * 0.9)
		{
			var trimmed = R.resample(even.slice(c.i, c.j + 1), opts.resampleN);

			// Real overshoot retraces the shape; bits that wander off (a spiral's
			// inner turns, a tail) mean this is not a simple closed shape
			var cut = even.slice(0, c.i).concat(even.slice(c.j + 1)), wander = 0;
			for (var k = 0; k < cut.length; k++) wander = Math.max(wander, distToPolygon(cut[k], trimmed));

			if (wander < 0.1 * diag)
			{
				var res = R.recognizeClosed(trimmed, opts);
				if (res) return res;
			}
		}

		return R.recognizeOpen(pts, raw, opts);
	};

	/**
	 * Recognises a short burst of strokes (drawn within the grouping delay).
	 * Tries, in order:
	 *   - line + small second stroke near one end => arrow (head drawn separately)
	 *   - all strokes joined end to end => one closed shape (e.g. two half circles)
	 *   - otherwise each stroke on its own
	 * @returns an array of results, one per output item; each has .strokes (indices)
	 */
	R.recognizeGroup = function (strokes, opts)
	{
		opts = R.options(opts);
		var singles = strokes.map(function (s) { return R.recognize(s, opts); });
		if (strokes.length < 2) return singles.map(function (r, i) { r.strokes = [i]; return r; });

		// Two strokes: a line/arrow plus a small mark at one end = arrowhead
		if (strokes.length === 2)
		{
			for (var k = 0; k < 2; k++)
			{
				var shaft = singles[k], head = strokes[1 - k], hb = R.bbox(head);
				if (shaft.type !== 'line' && shaft.type !== 'arrow') continue;
				if (singles[1 - k].closed && singles[1 - k].conf >= opts.threshold) continue;   // a small shape, not a head
				var L = dist(shaft.from, shaft.to);
				if (diagOf(hb) > 0.6 * L) continue;
				var ends = [shaft.from, shaft.to];
				for (var e = 0; e < 2; e++)
				{
					var near = head.every(function (p) { return dist(p, ends[e]) < 0.45 * L; });
					if (near)
					{
						return [{ type: 'arrow', conf: 1, box: R.bbox(strokes[0].concat(strokes[1])), closed: false,
							from: ends[1 - e], to: ends[e], head: 'separate', strokes: [0, 1] }];
					}
				}
			}
		}

		// Join the strokes into one path, flipping each to continue from the nearest end
		var joined = strokes[0].slice();
		for (var i = 1; i < strokes.length; i++)
		{
			var s = strokes[i], last = joined[joined.length - 1];
			joined = joined.concat(dist(last, s[0]) <= dist(last, s[s.length - 1]) ? s : s.slice().reverse());
		}
		// Only merge when no stroke is a good closed shape on its own
		var all = R.recognize(joined, opts);
		var anyGoodSingle = singles.some(function (r) { return r.closed && r.conf >= opts.threshold; });
		if (!anyGoodSingle && all.closed && all.conf >= opts.threshold)
		{
			all.strokes = strokes.map(function (s, i) { return i; });
			return [all];
		}

		return singles.map(function (r, i) { r.strokes = [i]; return r; });
	};

	R.options = function (opts)
	{
		var o = {}, k;
		for (k in R.defaults) o[k] = R.defaults[k];
		o.threshold = 0.5;
		if (opts) for (k in opts) if (opts[k] !== undefined) o[k] = opts[k];
		return o;
	};

	// Node (unit tests) gets the recogniser; draw.io gets it as window.SketchRecognizer
	if (typeof module !== 'undefined' && module.exports) module.exports = R;
	root.SketchRecognizer = R;

	// ---------------------------------------------------------------------
	// 2. draw.io plugin
	// ---------------------------------------------------------------------

	if (typeof root.Draw === 'undefined' || typeof root.Draw.loadPlugin !== 'function') return;

	root.Draw.loadPlugin(function (ui)
	{
		if (root.SketchPlugin) return;   // already loaded (e.g. installed and also pasted into the console)

		var graph = ui.editor.graph;
		var model = graph.getModel();
		var container = graph.container;
		var STORE = 'drawio-sketch-plugin';

		// --- Settings (saved in this browser's localStorage) --------------

		var settings = {
			threshold: 0.5,             // below this confidence a closed stroke is "unrecognised"
			unrecognised: 'freehand',   // 'freehand' keeps the ink as a draw.io freehand shape, 'drop' discards it
			connectorStyle: 'straight', // 'straight' or 'orthogonal'
			connectorArrow: 'always',   // 'always' or 'drawn' (only when an arrowhead flick was drawn)
			groupMs: 450,               // strokes closer together than this are recognised together
			hitTolerance: 16,           // screen px around a shape that still counts as "on" it
			allowTouch: false,          // finger input draws too (off = palm rejection for pen users)
			allowRounded: true,
			allowCircle: true
		};

		try
		{
			var saved = JSON.parse(localStorage.getItem(STORE) || '{}');
			for (var k in saved) if (k in settings) settings[k] = saved[k];
		}
		catch (e) { /* ignore broken storage */ }

		function saveSettings()
		{
			try { localStorage.setItem(STORE, JSON.stringify(settings)); } catch (e) { /* ignore */ }
		}

		// --- Sketch mode on/off ------------------------------------------

		var active = false;
		var toggleButton = null;

		function setActive(on)
		{
			active = !!on;
			container.style.touchAction = active ? 'none' : '';   // stop the browser panning on pen/touch
			container.style.cursor = active ? 'crosshair' : '';
			if (toggleButton) toggleButton.classList.toggle('sketch-on', active);
			if (!active) cancelStrokes();
			ui.fireEvent(new mxEventObject('sketchModeChanged', 'active', active));
		}

		// --- Coordinates and hit testing ---------------------------------

		/** Client (screen) coordinates -> view coordinates inside the graph container. */
		function toView(evt)
		{
			var p = mxUtils.convertPoint(container, evt.clientX, evt.clientY);
			return { x: p.x, y: p.y };
		}

		/** View coordinates -> model (graph) coordinates, the units of mxGeometry. */
		function toGraph(p)
		{
			var s = graph.view.scale, t = graph.view.translate;
			return { x: p.x / s - t.x, y: p.y / s - t.y };
		}

		/** The innermost visible vertex at a view point (with tolerance), or null. */
		function vertexAt(p, tol)
		{
			var best = null, bestArea = Infinity;
			var cells = model.filterDescendants(function (c)
			{
				return model.isVertex(c) && graph.isCellVisible(c);
			});

			for (var i = 0; i < cells.length; i++)
			{
				var st = graph.view.getState(cells[i]);
				if (st == null) continue;
				if (p.x >= st.x - tol && p.x <= st.x + st.width + tol && p.y >= st.y - tol && p.y <= st.y + st.height + tol)
				{
					var area = st.width * st.height;
					if (area < bestArea) { best = cells[i]; bestArea = area; }
				}
			}
			return best;
		}

		/** Cells (vertices and edges) covered by a view-space box: centre inside, or mostly overlapped. */
		function cellsCoveredBy(b)
		{
			var out = [];
			var cells = model.filterDescendants(function (c)
			{
				return (model.isVertex(c) || model.isEdge(c)) && graph.isCellVisible(c);
			});

			for (var i = 0; i < cells.length; i++)
			{
				var st = graph.view.getState(cells[i]);
				if (st == null) continue;
				var cx = st.getCenterX(), cy = st.getCenterY();
				var ix = Math.max(0, Math.min(b.x + b.width, st.x + st.width) - Math.max(b.x, st.x));
				var iy = Math.max(0, Math.min(b.y + b.height, st.y + st.height) - Math.max(b.y, st.y));
				var centreIn = cx >= b.x && cx <= b.x + b.width && cy >= b.y && cy <= b.y + b.height;
				if (centreIn || ix * iy > 0.5 * Math.max(1, st.width * st.height)) out.push(cells[i]);
			}
			return out;
		}

		// --- Ink overlay (what you see while drawing) --------------------

		var SVGNS = 'http://www.w3.org/2000/svg';
		// The SVG sits in a fixed full-window div: draw.io's CSS moves any bare
		// "body > svg" off-screen. pointer-events:none so it never steals input.
		var inkLayer = document.createElement('div');
		inkLayer.className = 'sketch-ink';
		inkLayer.style.cssText = 'position:fixed;left:0;top:0;width:100vw;height:100vh;pointer-events:none;z-index:4;';
		var ink = document.createElementNS(SVGNS, 'svg');
		ink.setAttribute('width', '100%');
		ink.setAttribute('height', '100%');
		ink.style.overflow = 'visible';
		inkLayer.appendChild(ink);
		document.body.appendChild(inkLayer);

		function inkPath(color, pressure)
		{
			var path = document.createElementNS(SVGNS, 'polyline');
			path.setAttribute('fill', 'none');
			path.setAttribute('stroke', color);
			// Thicker for a firmer pen (mouse reports 0.5 while a button is down)
			path.setAttribute('stroke-width', String(1.5 + 2.5 * (pressure > 0 ? pressure : 0.5)));
			path.setAttribute('stroke-linecap', 'round');
			path.setAttribute('stroke-linejoin', 'round');
			ink.appendChild(path);
			return path;
		}

		// --- Stroke capture ----------------------------------------------

		var current = null;   // the stroke being drawn
		var pending = [];     // finished strokes waiting for the group timer
		var groupTimer = null;
		var lastTap = null;   // for double tap

		function wantsPointer(evt)
		{
			if (!active || !container.contains(evt.target)) return false;
			if (evt.target.closest && evt.target.closest('.geToolbarContainer, .geMenubar, .sketch-toggle')) return false;
			if (evt.pointerType === 'touch' && !settings.allowTouch) return false;
			if (graph.isEditing()) return false;
			// Left button / pen tip (1) or pen eraser (32). Middle and right drag stay normal (pan, context menu).
			return evt.button === 0 || evt.button === 5 || (evt.buttons & 32) !== 0;
		}

		function onDown(evt)
		{
			if (!wantsPointer(evt)) return;
			evt.preventDefault();
			evt.stopPropagation();
			try { container.setPointerCapture(evt.pointerId); } catch (e) { /* ignore */ }

			if (groupTimer) { clearTimeout(groupTimer); groupTimer = null; }

			var eraser = (evt.buttons & 32) !== 0 || evt.button === 5;
			current = { id: evt.pointerId, view: [], client: [], t0: Date.now(), eraser: eraser,
				path: inkPath(eraser ? '#e05050' : '#1a73e8', evt.pressure) };
			addPoint(evt);
		}

		function addPoint(evt)
		{
			var list = evt.getCoalescedEvents ? evt.getCoalescedEvents() : [];
			if (!list || list.length === 0) list = [evt];
			for (var i = 0; i < list.length; i++)
			{
				current.view.push(toView(list[i]));
				current.client.push(list[i].clientX + ',' + list[i].clientY);
			}
			current.path.setAttribute('points', current.client.join(' '));
		}

		function onMove(evt)
		{
			if (current == null || evt.pointerId !== current.id) return;
			evt.preventDefault();
			evt.stopPropagation();
			addPoint(evt);
		}

		function onUp(evt)
		{
			if (current == null || evt.pointerId !== current.id) return;
			evt.preventDefault();
			evt.stopPropagation();
			addPoint(evt);
			var s = current;
			current = null;

			var len = SketchRecognizer.pathLength(s.view);
			if (len < 6 && Date.now() - s.t0 < 400)
			{
				s.path.remove();
				handleTap(s.view[0]);
				return;
			}

			if (s.eraser)
			{
				s.path.remove();
				eraseAlong(s.view);
				return;
			}

			pending.push(s);
			if (settings.groupMs > 0) groupTimer = setTimeout(flush, settings.groupMs);
			else flush();
		}

		function cancelStrokes()
		{
			if (groupTimer) { clearTimeout(groupTimer); groupTimer = null; }
			if (current) current.path.remove();
			current = null;
			pending.forEach(function (s) { s.path.remove(); });
			pending = [];
		}

		/** Tap selects, double tap edits the label (like double click). */
		function handleTap(p)
		{
			var cell = graph.getCellAt(p.x, p.y);
			var now = Date.now();

			if (lastTap && now - lastTap.t < 500 && dist(lastTap.p, p) < 12 && cell != null && cell === lastTap.cell)
			{
				lastTap = null;
				graph.setSelectionCell(cell);
				// Deferred so the rest of this tap's events (click) are over before the editor takes focus
				setTimeout(function () { graph.startEditingAtCell(cell); }, 0);
				return;
			}

			lastTap = { t: now, p: p, cell: cell };
			if (cell != null) graph.setSelectionCell(cell); else graph.clearSelection();
		}

		/** Pen eraser end: delete every cell the eraser passed over. */
		function eraseAlong(points)
		{
			var hit = [];
			for (var i = 0; i < points.length; i++)
			{
				var c = graph.getCellAt(points[i].x, points[i].y);
				if (c != null && hit.indexOf(c) < 0) hit.push(c);
			}
			if (hit.length > 0) graph.removeCells(hit, true);
		}

		// Capture phase on window, so we see the events before mxGraph's own handlers on the container
		window.addEventListener('pointerdown', onDown, true);
		window.addEventListener('pointermove', onMove, true);
		window.addEventListener('pointerup', onUp, true);
		window.addEventListener('pointercancel', function (evt)
		{
			if (current && evt.pointerId === current.id) { current.path.remove(); current = null; }
		}, true);

		// mxGraph also listens to click/dblclick (double click on blank canvas opens the
		// shape picker). In sketch mode taps are handled above, so swallow these.
		['click', 'dblclick', 'contextmenu'].forEach(function (name)
		{
			window.addEventListener(name, function (evt)
			{
				if (active && container.contains(evt.target) && (name !== 'contextmenu' || current != null))
				{
					evt.stopPropagation();
					evt.preventDefault();
				}
			}, true);
		});

		// --- Turning results into cells ----------------------------------

		function flush()
		{
			groupTimer = null;
			var group = pending;
			pending = [];
			if (group.length === 0) return;

			var strokes = group.map(function (s) { return s.view.map(toGraph); });
			var opts = { threshold: settings.threshold, allowRounded: settings.allowRounded, allowCircle: settings.allowCircle };
			var results;

			try
			{
				results = SketchRecognizer.recognizeGroup(strokes, opts);
			}
			catch (e)
			{
				if (window.console) console.error('Sketch plugin: recogniser failed', e);
				results = [];
			}

			var created = [];
			for (var i = 0; i < results.length; i++)
			{
				var r = results[i];
				var pts = [];
				r.strokes.forEach(function (j) { pts = pts.concat(strokes[j]); });
				var viewPts = [];
				r.strokes.forEach(function (j) { viewPts = viewPts.concat(group[j].view); });

				// One undo step per recognised item
				model.beginUpdate();
				try
				{
					var cell = applyResult(r, pts, viewPts, r.strokes.map(function (j) { return strokes[j]; }));
					if (cell) created.push(cell);
				}
				catch (e)
				{
					if (window.console) console.error('Sketch plugin: could not insert shape', e);
				}
				finally
				{
					model.endUpdate();
				}
			}

			group.forEach(function (s) { s.path.remove(); });

			// Select what was made so typing starts the label (draw.io's normal behaviour)
			if (created.length > 0) graph.setSelectionCells(created);
			lastResults = results;
		}

		var lastResults = null;

		function snapBox(b)
		{
			var x = b.x, y = b.y, w = b.width, h = b.height;
			if (graph.isGridEnabled())
			{
				var x2 = graph.snap(x + w), y2 = graph.snap(y + h);
				x = graph.snap(x); y = graph.snap(y);
				w = Math.max(graph.gridSize, x2 - x);
				h = Math.max(graph.gridSize, y2 - y);
			}
			return new mxRectangle(x, y, Math.max(1, w), Math.max(1, h));
		}

		/** draw.io's own style strings, as the sidebar shapes use them. */
		function vertexStyle(r)
		{
			switch (r.type)
			{
				case 'rectangle': return 'rounded=' + (r.rounded ? 1 : 0) + ';whiteSpace=wrap;html=1;';
				case 'ellipse': return 'ellipse;whiteSpace=wrap;html=1;' + (r.circle ? 'aspect=fixed;' : '');
				case 'diamond': return 'rhombus;whiteSpace=wrap;html=1;';
				case 'triangle': return 'triangle;whiteSpace=wrap;html=1;' + (r.dir !== 'east' ? 'direction=' + r.dir + ';' : '');
			}
			return null;
		}

		function edgeStyle(arrow)
		{
			var s = settings.connectorStyle === 'orthogonal' ?
				'edgeStyle=orthogonalEdgeStyle;rounded=0;orthogonalLoop=1;jettySize=auto;html=1;' :
				'rounded=0;html=1;';
			return s + (arrow ? 'endArrow=classic;' : 'endArrow=none;');
		}

		function applyResult(r, pts, viewPts, strokeList)
		{
			var parent = graph.getDefaultParent();
			var style = vertexStyle(r);

			// Closed shape
			if (style != null && r.conf >= settings.threshold)
			{
				var b = snapBox(r.box);
				if (r.circle) { var d = Math.max(b.width, b.height); b.width = d; b.height = d; }
				var v = graph.insertVertex(parent, null, '', b.x, b.y, b.width, b.height, style);

				// A box drawn around existing shapes (a frame / grouping box) goes behind
				// them instead of hiding them under its white fill
				var inside = model.getChildVertices(parent).some(function (c)
				{
					var g = c !== v ? model.getGeometry(c) : null;
					return g != null && g.x >= b.x && g.y >= b.y && g.x + g.width <= b.x + b.width && g.y + g.height <= b.y + b.height;
				});
				if (inside) graph.orderCells(true, [v]);

				return v;
			}

			// Scribble: delete what it covers
			if (r.type === 'scribble')
			{
				var vb = SketchRecognizer.bbox(viewPts);
				var hit = cellsCoveredBy(vb);
				if (hit.length > 0) graph.removeCells(hit, true);
				return null;
			}

			// Open strokes: line, arrow, or any curve that starts/ends on a shape
			if (!r.closed && r.type !== 'dot')
			{
				var s = graph.view.scale, t = graph.view.translate;
				var toV = function (p) { return { x: (p.x + t.x) * s, y: (p.y + t.y) * s }; };
				var from = r.from || pts[0], to = r.to || pts[pts.length - 1];
				var src = vertexAt(toV(from), settings.hitTolerance);
				var trg = vertexAt(toV(to), settings.hitTolerance);
				if (src != null && src === trg) { src = null; trg = null; }   // drawn inside one shape: just a line

				var connector = src != null || trg != null;
				if (connector || r.type === 'line' || r.type === 'arrow')
				{
					var arrow = r.type === 'arrow' || (connector && settings.connectorArrow === 'always');
					var edge = graph.insertEdge(parent, null, '', src, trg, edgeStyle(arrow));
					var geo = model.getGeometry(edge).clone();
					var snap = function (p) { return graph.isGridEnabled() ? new mxPoint(graph.snap(p.x), graph.snap(p.y)) : new mxPoint(p.x, p.y); };
					if (src == null) geo.setTerminalPoint(snap(from), true);
					if (trg == null) geo.setTerminalPoint(snap(to), false);
					geo.relative = true;
					model.setGeometry(edge, geo);
					return edge;
				}
			}

			// Unrecognised: keep as a freehand drawing, or drop it
			if (settings.unrecognised === 'freehand' && r.type !== 'dot')
			{
				return insertFreehand(parent, strokeList);
			}

			return null;
		}

		/** Same kind of cell draw.io's own Freehand tool makes: a stencil scaled to the stroke box. */
		function insertFreehand(parent, strokeList)
		{
			var all = [];
			strokeList.forEach(function (s) { all = all.concat(s); });
			var b = SketchRecognizer.bbox(all);
			var w = Math.max(1, b.width), h = Math.max(1, b.height);
			var xml = '<shape strokewidth="inherit"><foreground>';

			strokeList.forEach(function (s)
			{
				xml += '<path>';
				for (var i = 0; i < s.length; i++)
				{
					var x = ((s[i].x - b.x) * 100 / w).toFixed(2), y = ((s[i].y - b.y) * 100 / h).toFixed(2);
					xml += (i === 0 ? '<move' : '<line') + ' x="' + x + '" y="' + y + '"/>';
				}
				xml += '</path><stroke/>';
			});

			xml += '</foreground></shape>';
			var style = 'shape=stencil(' + Graph.compress(xml) + ');fillColor=none;strokeColor=default;';
			return graph.insertVertex(parent, null, '', b.x, b.y, w, h, style);
		}

		// --- Menu, shortcut, toggle button, settings ---------------------

		mxResources.parse('sketchMode=Sketch mode');
		mxResources.parse('sketchSettings=Sketch settings...');

		var action = ui.actions.addAction('sketchMode', function () { setActive(!active); }, null, null, 'Alt+Shift+S');
		action.setToggleAction(true);
		action.setSelectedCallback(function () { return active; });
		ui.actions.addAction('sketchSettings', function () { showSettings(); });

		var menu = ui.menus.get('extras');
		if (menu != null)
		{
			var oldFunct = menu.funct;
			menu.funct = function (menu, parent)
			{
				oldFunct.apply(this, arguments);
				ui.menus.addMenuItems(menu, ['-', 'sketchMode', 'sketchSettings'], parent);
			};
		}

		// Alt+Shift+S (not used by draw.io). Ignored while typing a label or in a text box.
		document.addEventListener('keydown', function (evt)
		{
			if (evt.altKey && evt.shiftKey && !evt.ctrlKey && !evt.metaKey && evt.code === 'KeyS')
			{
				var t = evt.target;
				if (graph.isEditing() || (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.nodeName)))) return;
				evt.preventDefault();
				evt.stopPropagation();
				setActive(!active);
			}
			else if (evt.key === 'Escape' && active && !graph.isEditing())
			{
				cancelStrokes();
			}
		}, true);

		// A small floating pen button in the corner of the canvas: works in every
		// draw.io UI theme (some have no toolbar) and is easy to hit with a pen.
		var css = document.createElement('style');
		css.textContent =
			'.sketch-toggle{position:absolute;z-index:3;width:40px;height:40px;border-radius:20px;' +
			'border:1px solid #bbb;background:#fff;color:#333;font:bold 18px sans-serif;cursor:pointer;box-shadow:0 1px 4px rgba(0,0,0,.25)}' +
			'.sketch-toggle.sketch-on{background:#1a73e8;color:#fff;border-color:#1a73e8}' +
			'.sketch-settings label{display:block;margin:8px 0}.sketch-settings select,.sketch-settings input{margin-left:6px}';
		document.head.appendChild(css);

		toggleButton = document.createElement('button');
		toggleButton.className = 'sketch-toggle';
		toggleButton.title = 'Sketch mode (Alt+Shift+S)';
		toggleButton.textContent = '✎';   // pencil glyph
		toggleButton.addEventListener('click', function (evt) { evt.stopPropagation(); setActive(!active); });
		(container.parentNode || document.body).appendChild(toggleButton);

		// Keep the button in the bottom-left corner of the canvas as panels open and close
		function placeButton()
		{
			toggleButton.style.left = (container.offsetLeft + 16) + 'px';
			toggleButton.style.top = (container.offsetTop + container.clientHeight - 56) + 'px';
		}
		placeButton();
		if (typeof ResizeObserver !== 'undefined') new ResizeObserver(placeButton).observe(container);

		function showSettings()
		{
			var div = document.createElement('div');
			div.className = 'sketch-settings';
			div.innerHTML =
				'<h3 style="margin-top:0">Sketch to shapes</h3>' +
				'<label>Confidence threshold <span></span><br><input type="range" min="0" max="0.95" step="0.05" name="threshold" style="width:100%;margin:4px 0 0 0"></label>' +
				'<label>Unrecognised strokes <select name="unrecognised"><option value="freehand">keep as freehand</option><option value="drop">drop</option></select></label>' +
				'<label>Connector style <select name="connectorStyle"><option value="straight">straight</option><option value="orthogonal">orthogonal</option></select></label>' +
				'<label>Connector arrowhead <select name="connectorArrow"><option value="always">always</option><option value="drawn">only when drawn</option></select></label>' +
				'<label>Group strokes within <input type="number" min="0" max="2000" step="50" name="groupMs" style="width:70px"> ms</label>' +
				'<label><input type="checkbox" name="allowRounded"> recognise rounded rectangles</label>' +
				'<label><input type="checkbox" name="allowCircle"> snap near-round ellipses to circles</label>' +
				'<label><input type="checkbox" name="allowTouch"> draw with finger touch too</label>';

			var fields = div.querySelectorAll('[name]');
			var label = div.querySelector('label span');
			fields.forEach(function (f)
			{
				var key = f.name;
				if (f.type === 'checkbox') f.checked = !!settings[key]; else f.value = settings[key];
				var update = function ()
				{
					settings[key] = f.type === 'checkbox' ? f.checked : (f.type === 'range' || f.type === 'number' ? Number(f.value) : f.value);
					if (key === 'threshold') label.textContent = Number(f.value).toFixed(2);
					saveSettings();
				};
				f.addEventListener('input', update);
				f.addEventListener('change', update);
			});
			label.textContent = Number(settings.threshold).toFixed(2);

			var buttons = document.createElement('div');
			buttons.style.cssText = 'text-align:right;margin-top:14px';
			var close = mxUtils.button(mxResources.get('close'), function () { ui.hideDialog(); });
			close.className = 'geBtn gePrimaryBtn';
			buttons.appendChild(close);
			div.appendChild(buttons);

			ui.showDialog(div, 360, 345, true, true);
		}

		// Small hook for scripting and the automated tests
		root.SketchPlugin = {
			ui: ui,
			graph: graph,
			setActive: setActive,
			isActive: function () { return active; },
			settings: settings,
			saveSettings: saveSettings,
			flush: flush,
			lastResults: function () { return lastResults; }
		};
	});

})(typeof window !== 'undefined' ? window : globalThis);
