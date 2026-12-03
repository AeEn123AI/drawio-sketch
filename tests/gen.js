/**
 * Synthetic "hand-drawn" strokes for testing the recogniser.
 *
 * Each generator takes an ideal outline and messes it up the way a hand does:
 *   - random start point and direction on closed shapes
 *   - rounded corners (moving-average smoothing)
 *   - slow wobble across the path plus per-point jitter
 *   - overshoot past the start, or stopping short of it
 *   - uneven speed (points bunch up where the pen slows down)
 *   - small rotation, random size and aspect ratio
 *
 * Shared by tests/recognizer.test.js (Node) and tests/browser.test.mjs (pointer events).
 */
'use strict';

/** Small seeded PRNG (mulberry32) so runs are repeatable. */
function rng(seed)
{
	return function ()
	{
		seed |= 0; seed = seed + 0x6D2B79F5 | 0;
		var t = Math.imul(seed ^ seed >>> 15, 1 | seed);
		t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
		return ((t ^ t >>> 14) >>> 0) / 4294967296;
	};
}

function gauss(r) { return Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r()); }
function lerp(a, b, t) { return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t }; }
function dist(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }

/** Dense points along a polyline. */
function densify(poly, step)
{
	var out = [];
	for (var i = 0; i < poly.length - 1; i++)
	{
		var n = Math.max(1, Math.ceil(dist(poly[i], poly[i + 1]) / step));
		for (var k = 0; k < n; k++) out.push(lerp(poly[i], poly[i + 1], k / n));
	}
	out.push(poly[poly.length - 1]);
	return out;
}

function pathLength(p) { var l = 0; for (var i = 1; i < p.length; i++) l += dist(p[i - 1], p[i]); return l; }

/** Point at arc length s along a dense polyline. */
function at(p, s, cum)
{
	var lo = 0, hi = cum.length - 1;
	while (lo < hi - 1) { var m = (lo + hi) >> 1; if (cum[m] <= s) lo = m; else hi = m; }
	var seg = cum[hi] - cum[lo];
	return lerp(p[lo], p[hi], seg > 0 ? (s - cum[lo]) / seg : 0);
}

function cumulative(p) { var c = [0]; for (var i = 1; i < p.length; i++) c.push(c[i - 1] + dist(p[i - 1], p[i])); return c; }

function outline(type, b, dir)
{
	var x0 = b.x, y0 = b.y, x1 = b.x + b.w, y1 = b.y + b.h, mx = (x0 + x1) / 2, my = (y0 + y1) / 2;
	var c = function (pts) { return pts.concat([pts[0]]).map(function (q) { return { x: q[0], y: q[1] }; }); };
	switch (type)
	{
		case 'rectangle': return c([[x0, y0], [x1, y0], [x1, y1], [x0, y1]]);
		case 'diamond': return c([[mx, y0], [x1, my], [mx, y1], [x0, my]]);
		case 'triangle':
			if (dir === 'north') return c([[mx, y0], [x1, y1], [x0, y1]]);
			if (dir === 'south') return c([[x0, y0], [x1, y0], [mx, y1]]);
			if (dir === 'east') return c([[x0, y0], [x1, my], [x0, y1]]);
			return c([[x1, y0], [x1, y1], [x0, my]]);
		case 'rounded':
		{
			var r = 0.25 * Math.min(b.w, b.h), out = [];
			var cs = [[x1 - r, y0 + r, -Math.PI / 2], [x1 - r, y1 - r, 0], [x0 + r, y1 - r, Math.PI / 2], [x0 + r, y0 + r, Math.PI]];
			cs.forEach(function (k) { for (var i = 0; i <= 8; i++) { var a = k[2] + Math.PI / 2 * i / 8; out.push({ x: k[0] + r * Math.cos(a), y: k[1] + r * Math.sin(a) }); } });
			out.push(out[0]);
			return out;
		}
		case 'ellipse':
		{
			var e = [];
			for (var i = 0; i <= 72; i++) { var a = 2 * Math.PI * i / 72; e.push({ x: mx + b.w / 2 * Math.cos(a), y: my + b.h / 2 * Math.sin(a) }); }
			return e;
		}
	}
	throw new Error('unknown ' + type);
}

/**
 * Turns an ideal path into a hand-drawn one.
 * o.closed: start at a random point, maybe reverse, add overshoot/gap
 */
function humanise(path, r, o)
{
	o = o || {};
	var size = Math.max(10, Math.min(o.size || 100, 1e9));
	var dense = densify(path, 1);
	if (o.closed)
	{
		dense.pop();   // last == first
		var k = Math.floor(r() * dense.length);
		dense = dense.slice(k).concat(dense.slice(0, k));
		if (r() < 0.5) dense.reverse();
		var L = pathLength(dense);
		var extra = (r() < 0.6 ? 1 : -0.5) * r() * (o.overshoot != null ? o.overshoot : 0.12) * L;   // overshoot or stop short
		if (extra >= 0) dense = dense.concat(densify(dense.slice(0, Math.ceil(extra) + 2), 1).slice(1, Math.ceil(extra)));
		else dense = dense.slice(0, Math.max(4, dense.length + Math.floor(extra)));
	}

	// Rounded corners: moving average over a window of a few percent of the size
	var win = Math.round(r() * 0.05 * size);
	if (win > 1)
	{
		var sm = [];
		for (var i = 0; i < dense.length; i++)
		{
			var sx = 0, sy = 0, n = 0;
			for (var j = Math.max(0, i - win); j <= Math.min(dense.length - 1, i + win); j++) { sx += dense[j].x; sy += dense[j].y; n++; }
			sm.push({ x: sx / n, y: sy / n });
		}
		// keep the true end points of open strokes
		if (!o.closed) { sm[0] = dense[0]; sm[sm.length - 1] = dense[dense.length - 1]; }
		dense = sm;
	}

	// Uneven speed: walk the path with a step that changes smoothly
	var cum = cumulative(dense), total = cum[cum.length - 1];
	var out = [], s = 0, ph = r() * 6.28, f = 1 + r() * 3, base = (o.step || 4) * (0.6 + r() * 0.8);
	while (s < total) { out.push(at(dense, s, cum)); s += base * (1 + 0.7 * Math.sin(ph + f * 6.28 * s / total)); }
	out.push(dense[dense.length - 1]);

	// Wobble across the path and per-point jitter, then a small rotation
	var wob = (o.wobble != null ? o.wobble : 0.02) * size * r(), jit = (o.jitter != null ? o.jitter : 0.006) * size;
	var wf = 1 + r() * 4, wp = r() * 6.28, cx = 0, cy = 0;
	out.forEach(function (p) { cx += p.x; cy += p.y; }); cx /= out.length; cy /= out.length;
	var rot = (r() - 0.5) * 2 * (o.rotate != null ? o.rotate : 4) * Math.PI / 180, cr = Math.cos(rot), sr = Math.sin(rot);
	var t0 = 0;
	return out.map(function (p, i)
	{
		var prev = out[Math.max(0, i - 1)], next = out[Math.min(out.length - 1, i + 1)];
		var tx = next.x - prev.x, ty = next.y - prev.y, tl = Math.hypot(tx, ty) || 1;
		var w = wob * Math.sin(wp + wf * 6.28 * i / out.length);
		var x = p.x - ty / tl * w + gauss(r) * jit, y = p.y + tx / tl * w + gauss(r) * jit;
		var dx = x - cx, dy = y - cy;
		t0 += 8 + r() * 8;
		return { x: cx + dx * cr - dy * sr, y: cy + dx * sr + dy * cr, t: Math.round(t0) };
	});
}

function randomBox(r, square)
{
	var w = 50 + r() * 300, h = square ? w * (0.95 + r() * 0.1) : w * (0.35 + r() * 1.6);
	return { x: 50 + r() * 300, y: 50 + r() * 300, w: w, h: h };
}

var DIRS = ['north', 'south', 'east', 'west'];

/**
 * One random sample of a class. Returns {label, strokes: [[{x,y,t}]], expect}
 * label is what the recogniser should say (type, plus :dir for triangles).
 */
function sample(kind, r, o)
{
	o = o || {};
	var b, path;
	switch (kind)
	{
		case 'rectangle': case 'diamond': case 'ellipse': case 'rounded':
			b = randomBox(r);
			if (kind === 'diamond') { b.h = b.w * (0.5 + r() * 1.0); }
			if (kind === 'rounded') { b.h = b.w * (0.4 + r() * 0.8); }
			return { label: kind === 'rounded' ? 'rectangle:rounded' : kind, strokes: [humanise(outline(kind, b), r, Object.assign({ closed: true, size: Math.min(b.w, b.h) }, o))] };
		case 'circle':
			b = randomBox(r, true);
			return { label: 'ellipse', strokes: [humanise(outline('ellipse', b), r, Object.assign({ closed: true, size: b.w }, o))] };
		case 'triangle':
		{
			var d = DIRS[Math.floor(r() * 4)];
			b = randomBox(r);
			b.h = b.w * (0.6 + r() * 0.8);
			return { label: 'triangle:' + d, strokes: [humanise(outline('triangle', b, d), r, Object.assign({ closed: true, size: Math.min(b.w, b.h) }, o))] };
		}
		case 'line':
		{
			var a = { x: 50 + r() * 300, y: 50 + r() * 300 }, ang = r() * 6.28, len = 60 + r() * 300;
			var e = { x: a.x + Math.cos(ang) * len, y: a.y + Math.sin(ang) * len };
			var bow = (r() - 0.5) * 0.06 * len, m = lerp(a, e, 0.5);
			m = { x: m.x - Math.sin(ang) * bow, y: m.y + Math.cos(ang) * bow };
			return { label: 'line', strokes: [humanise([a, m, e], r, Object.assign({ size: len, wobble: 0.01 }, o))] };
		}
		case 'arrow':
		{
			// One stroke: shaft, then a hook back (one barb, or barb-tip-barb)
			var a2 = { x: 50 + r() * 300, y: 50 + r() * 300 }, ang2 = r() * 6.28, len2 = 80 + r() * 300;
			var tip = { x: a2.x + Math.cos(ang2) * len2, y: a2.y + Math.sin(ang2) * len2 };
			var hl = len2 * (0.12 + r() * 0.15), ha = (25 + r() * 20) * Math.PI / 180, side = r() < 0.5 ? 1 : -1;
			var barb = function (s) { return { x: tip.x - Math.cos(ang2 + s * ha) * hl, y: tip.y - Math.sin(ang2 + s * ha) * hl }; };
			var p = r() < 0.5 ? [a2, tip, barb(side)] : [a2, tip, barb(side), tip, barb(-side)];
			var headFirst = r() < 0.3;
			if (headFirst) p = p.slice().reverse();
			return { label: 'arrow', strokes: [humanise(p, r, Object.assign({ size: len2, wobble: 0.008, jitter: 0.004 }, o))], tip: tip, tail: a2 };
		}
		case 'arrow2':
		{
			// Two strokes: shaft, then a separate "V" head at the end
			var a3 = { x: 50 + r() * 300, y: 50 + r() * 300 }, ang3 = r() * 6.28, len3 = 80 + r() * 300;
			var tip3 = { x: a3.x + Math.cos(ang3) * len3, y: a3.y + Math.sin(ang3) * len3 };
			var hl3 = len3 * (0.12 + r() * 0.15), ha3 = (25 + r() * 20) * Math.PI / 180;
			var b1 = { x: tip3.x - Math.cos(ang3 + ha3) * hl3, y: tip3.y - Math.sin(ang3 + ha3) * hl3 };
			var b2 = { x: tip3.x - Math.cos(ang3 - ha3) * hl3, y: tip3.y - Math.sin(ang3 - ha3) * hl3 };
			return { label: 'arrow', strokes: [
				humanise([a3, tip3], r, Object.assign({ size: len3, wobble: 0.008 }, o)),
				humanise([b1, tip3, b2], r, Object.assign({ size: hl3, wobble: 0.01, jitter: 0.01 }, o))], tip: tip3, tail: a3 };
		}
		case 'scribble':
		{
			b = randomBox(r);
			var zz = [], n = 5 + Math.floor(r() * 6);
			for (var i = 0; i <= n; i++) zz.push({ x: b.x + (i % 2 ? b.w : 0) + (r() - 0.5) * 0.1 * b.w, y: b.y + b.h * i / n });
			return { label: 'scribble', strokes: [humanise(zz, r, Object.assign({ size: Math.min(b.w, b.h), wobble: 0.01 }, o))] };
		}
		case 'twohalves':
		{
			// An ellipse drawn as two arcs (left half, right half)
			b = randomBox(r);
			var e2 = outline('ellipse', b), half = Math.floor(e2.length / 2);
			return { label: 'ellipse', strokes: [
				humanise(e2.slice(0, half + 2), r, Object.assign({ size: Math.min(b.w, b.h) }, o)),
				humanise(e2.slice(half), r, Object.assign({ size: Math.min(b.w, b.h) }, o))] };
		}
		// Things that are NOT shapes; the recogniser should leave them alone
		case 'star':
		{
			b = randomBox(r, true);
			var st = [], cx = b.x + b.w / 2, cy = b.y + b.h / 2;
			for (var k = 0; k <= 10; k++) { var a4 = -Math.PI / 2 + Math.PI * k / 5, rr = k % 2 ? b.w * 0.2 : b.w / 2; st.push({ x: cx + rr * Math.cos(a4), y: cy + rr * Math.sin(a4) }); }
			return { label: 'none', strokes: [humanise(st, r, Object.assign({ closed: true, size: b.w }, o))] };
		}
		case 'arc':
		{
			b = randomBox(r, true);
			var arc = [], span = (150 + r() * 120) * Math.PI / 180, a0 = r() * 6.28;
			for (var k2 = 0; k2 <= 40; k2++) { var a5 = a0 + span * k2 / 40; arc.push({ x: b.x + b.w / 2 * (1 + Math.cos(a5)), y: b.y + b.w / 2 * (1 + Math.sin(a5)) }); }
			return { label: 'none', strokes: [humanise(arc, r, Object.assign({ size: b.w }, o))] };
		}
		case 'scurve':
		{
			b = randomBox(r);
			var sc = [];
			for (var k3 = 0; k3 <= 40; k3++) sc.push({ x: b.x + b.w * k3 / 40, y: b.y + b.h / 2 * (1 + Math.sin(2 * Math.PI * k3 / 40)) });
			return { label: 'none', strokes: [humanise(sc, r, Object.assign({ size: Math.min(b.w, b.h) }, o))] };
		}
		case 'spiral':
		{
			b = randomBox(r, true);
			var sp = [], turns = 1.5 + r() * 1.5;
			for (var k4 = 0; k4 <= 80; k4++) { var t4 = k4 / 80, a6 = t4 * turns * 2 * Math.PI; sp.push({ x: b.x + b.w / 2 + Math.cos(a6) * b.w / 2 * (0.15 + 0.85 * t4), y: b.y + b.w / 2 + Math.sin(a6) * b.w / 2 * (0.15 + 0.85 * t4) }); }
			return { label: 'none', strokes: [humanise(sp, r, Object.assign({ size: b.w }, o))] };
		}
	}
	throw new Error('unknown kind ' + kind);
}

/** Recogniser result -> comparable label. */
function labelOf(res)
{
	// "none" = the plugin would keep it as freehand (or drop it), not make a shape/line
	if (res.type === 'curve' || res.type === 'dot' || (res.closed && res.conf < 0.5)) return 'none';
	if (res.type === 'triangle') return 'triangle:' + res.dir;
	if (res.type === 'rectangle' && res.rounded) return 'rectangle:rounded';
	return res.type;
}

module.exports = { rng: rng, sample: sample, labelOf: labelOf, outline: outline, humanise: humanise };
