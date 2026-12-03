/**
 * Unit test for the recogniser on generated noisy strokes.
 *   node tests/recognizer.test.js [samplesPerClass] [seed] [--messy]
 * Prints accuracy per class, a confusion list, and exits non-zero if overall
 * accuracy drops below the floor in MIN_ACCURACY.
 */
'use strict';
var path = require('path');
var R = require(path.join(__dirname, '..', 'sketch.js'));
var G = require('./gen.js');

var args = process.argv.slice(2).filter(function (a) { return a[0] !== '-'; });
var N = Number(args[0]) || 300;
var SEED = Number(args[1]) || 12345;
// --messy: twice the jitter and wobble, more overshoot, more rotation
var MESSY = process.argv.indexOf('--messy') >= 0 ? { jitter: 0.012, wobble: 0.04, overshoot: 0.2, rotate: 8 } : undefined;
var THRESHOLD = 0.5;          // the plugin's default confidence threshold
var MIN_ACCURACY = process.argv.indexOf('--messy') >= 0 ? 0.8 : 0.95;

var r = G.rng(SEED);
var kinds = ['rectangle', 'rounded', 'ellipse', 'circle', 'diamond', 'triangle', 'line', 'arrow', 'arrow2', 'scribble', 'twohalves',
	// non-shapes: success = left unrecognised (kept as freehand)
	'star', 'arc', 'scurve', 'spiral'];
var total = 0, correct = 0, rows = [], confusion = {};

// --- Small direct checks first -------------------------------------------
var failures = 0;
function check(ok, what) { console.log((ok ? '  ok    ' : '  FAIL  ') + what); if (!ok) failures++; }

check(R.recognize([{ x: 0, y: 0 }, { x: 1, y: 1 }]).type === 'dot', 'two points is a dot');
var sq = G.outline('rectangle', { x: 0, y: 0, w: 100, h: 60 });
check(R.recognize(sq).type === 'rectangle' && R.recognize(sq).conf > 0.9, 'perfect rectangle, high confidence');
var res = R.recognize(G.outline('ellipse', { x: 0, y: 0, w: 100, h: 100 }));
check(res.type === 'ellipse' && res.circle === true, 'perfect circle is an ellipse flagged circle');
check(R.recognize(G.outline('ellipse', { x: 0, y: 0, w: 100, h: 100 }), { allowCircle: false }).circle !== true, 'allowCircle:false');
check(R.recognize([{ x: 0, y: 0 }, { x: 50, y: 0 }, { x: 100, y: 0 }]).type === 'line', 'straight 3 points is a line');
var bb = R.recognize(sq).box;
check(Math.abs(bb.width - 100) < 1e-6 && Math.abs(bb.height - 60) < 1e-6, 'box is the stroke bounding box');
var half = G.outline('ellipse', { x: 0, y: 0, w: 100, h: 100 }).slice(0, 40);
check(!R.recognize(half).closed, 'a half circle is not closed');

// --- Noisy samples ---------------------------------------------------------
kinds.forEach(function (kind)
{
	var ok = 0, low = 0;
	for (var i = 0; i < N; i++)
	{
		var s = G.sample(kind, r, MESSY);
		var out = R.recognizeGroup(s.strokes, { threshold: THRESHOLD });
		var got;
		if (out.length !== 1) got = 'split(' + out.map(G.labelOf).join('+') + ')';
		else
		{
			got = G.labelOf(out[0]);
			// closed shapes under the threshold count as misses (they'd become freehand)
			if (out[0].closed && out[0].conf < THRESHOLD) { low++; if (s.label !== 'none') got = 'low:' + out[0].type; }
		}
		// arrows must also point the right way
		if (got === 'arrow' && s.tip)
		{
			var d = Math.hypot(out[0].to.x - s.tip.x, out[0].to.y - s.tip.y);
			if (d > 0.25 * Math.hypot(s.tip.x - s.tail.x, s.tip.y - s.tail.y)) got = 'arrow(wrong way)';
		}
		var want = s.label;
		// a circle labelled ellipse is right; rounded vs plain rectangle is a soft error, counted wrong here
		if (got === want) ok++;
		else { var key = kind + ' -> ' + got; confusion[key] = (confusion[key] || 0) + 1; }
	}
	total += N; correct += ok;
	rows.push([kind, (100 * ok / N).toFixed(1) + '%', low]);
});

console.log('\nAccuracy on ' + N + (MESSY ? ' MESSY' : '') + ' noisy samples per class (seed ' + SEED + ', threshold ' + THRESHOLD + '):');
rows.forEach(function (row) { console.log('  ' + row[0].padEnd(10) + ' ' + row[1].padStart(6) + (row[2] ? '   (' + row[2] + ' below threshold)' : '')); });
console.log('  ' + 'overall'.padEnd(10) + ' ' + (100 * correct / total).toFixed(1).padStart(5) + '%');

var keys = Object.keys(confusion).sort(function (a, b) { return confusion[b] - confusion[a]; });
if (keys.length) console.log('\nMistakes:'); keys.slice(0, 20).forEach(function (k) { console.log('  ' + String(confusion[k]).padStart(4) + '  ' + k); });

var acc = correct / total;
if (acc < MIN_ACCURACY) { console.log('\nFAIL overall accuracy ' + acc.toFixed(3) + ' < ' + MIN_ACCURACY); failures++; }
process.exit(failures ? 1 : 0);
