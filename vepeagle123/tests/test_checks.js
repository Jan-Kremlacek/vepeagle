// Unit tests for vep_checks.js on synthetic logs.
// Run: node tests/test_checks.js     (exit status 1 on any failure)
'use strict';
const path = require('path');
require(path.join(__dirname, '..', 'vep_checks.js'));
const C = globalThis.VEPChecks;

let fails = 0;
function check(cond, msg) {
  console.log((cond ? 'PASS ' : 'FAIL ') + msg);
  if (!cond) fails++;
}

/* Seeded generator, so a failure can be reproduced. */
function rng(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const quant = (x, q) => Math.round(x / q) * q;

/* Frame timestamps of a browser.
   locked   — every display frame, on the display's grid
   drops    — on the grid, but each delivered frame advances 1–3 display frames
   unlocked — a timer of its own (period P, noisy), not on any grid */
function frames(kind, n, opt) {
  const r = rng(opt.seed || 1), T = 1000 / opt.hz, q = opt.clock || 0.1;
  const t = []; let x = 1000, k = 0;
  for (let i = 0; i < n; i++) {
    if (kind === 'locked') x = 1000 + k++ * T + 0.05 * (r() - 0.5);
    else if (kind === 'drops') { k += [1, 1, 2, 3][Math.floor(r() * 4)]; x = 1000 + k * T; }
    else { x += opt.P + 0.8 * (r() - 0.5) * 2; }
    t.push(quant(x, q));
  }
  return t;
}
const diffs = t => t.slice(1).map((x, i) => +(x - t[i]).toFixed(3));

/* A reversal log: half-period hp delivered frames, scheduled at usedHz. */
function reversalLog(kind, opt) {
  const usedHz = opt.usedHz, hp = Math.round(500 / (1000 / usedHz));
  const meas = frames(kind, 122, Object.assign({}, opt, { seed: 7 }));
  const run = frames(kind, hp * 40 + 1, opt);
  const trials = [];
  for (let i = 0; i <= 40; i++) trials.push({ trial: i + 1, half_period_frames: hp, perf_now_ms: run[i * hp] });
  return {
    stimulus: 'reversal',
    params: { halfPeriodFrames: hp, measuredFPS: Math.round(usedHz * 10) / 10,
      display_refresh_hz: opt.declared || null, pause_count: 0,
      frame_rate_estimate: { hz: usedHz, source: 'nominal', raw_hz: usedHz, intervals_ms: diffs(meas) } },
    trials,
  };
}
const byLabel = (r, s) => r.checks.find(c => c.label.indexOf(s) >= 0);

// 1. Frames locked to a 120 Hz display
let r = C.evaluate(reversalLog('locked', { hz: 120, usedHz: 120 }));
check(r.applicable === 6 && r.met === 6, `locked 120 Hz: ${r.met}/${r.applicable} met`);
check(r.basis.source === 'frame intervals' && Math.abs(1000 / r.basis.T_ms - 120) < 0.05,
  `locked 120 Hz: display period from the intervals (${(1000 / r.basis.T_ms).toFixed(3)} Hz)`);

// 2. Same, declared 120 Hz
r = C.evaluate(reversalLog('locked', { hz: 120, usedHz: 120, declared: 120 }));
check(r.met === 6 && r.basis.source === 'declared', `locked 120 Hz, declared: ${r.met}/${r.applicable}, ${r.basis.source}`);

// 3. Browser skipping frames: about 69 frames/s on a 120 Hz display, scheduled at 70 Hz
r = C.evaluate(reversalLog('drops', { hz: 120, usedHz: 70 }));
check(byLabel(r, 'lasting one display frame').status === 'not met', 'frame drops: one-frame share not met (' + byLabel(r, 'lasting one').value + ')');
check(byLabel(r, 'locked to the display').status === 'met', 'frame drops: frames still on the display grid');
check(byLabel(r, 'Scheduling rate equals').status === 'not met', 'frame drops: 70 Hz schedule vs 120 Hz display not met (' + byLabel(r, 'Scheduling rate').value + ')');
check(byLabel(r, 'events on schedule').status === 'not met', 'frame drops: events off schedule');

// 4. Frames not synchronized with the display (a timer of 8.45 ms)
r = C.evaluate(reversalLog('unlocked', { hz: 120, usedHz: 119.88, P: 8.45, clock: 0.02 }));
check(byLabel(r, 'locked to the display').status === 'not met', 'unsynchronized frames: grid check not met (' + byLabel(r, 'locked to').value + ')');

// 5. 60 Hz display, 1 ms clock (Firefox-like): the clock's rounding is not irregularity
r = C.evaluate(reversalLog('locked', { hz: 60, usedHz: 60, clock: 1 }));
check(r.met === r.applicable, `locked 60 Hz with a 1 ms clock: ${r.met}/${r.applicable} met (${byLabel(r, 'locked to').value})`);

// 6. A log without frame intervals (written before 1.2.2)
const old = { stimulus: 'reversal', params: { halfPeriodFrames: 30, measuredFPS: 60 },
  trials: Array.from({ length: 20 }, (_, i) => ({ trial: i + 1, half_period_frames: 30, time_ms: quant(i * 500 + 0.3, 0.1) })) };
r = C.evaluate(old);
check(r.applicable === 3 && r.met === 3 && r.checks.some(c => c.status === 'na'),
  `pre-1.2.2 log: timing checks only (${r.met}/${r.applicable}, frame delivery n/a)`);

// 7. A pause is not a stall; a stall is
const lp = reversalLog('locked', { hz: 120, usedHz: 120 });
const withPause = JSON.parse(JSON.stringify(lp));
withPause.trials.forEach((t, i) => { if (i >= 20) t.perf_now_ms += 3000; });
withPause.trials.splice(20, 0, { event: 'pause' }, { event: 'resume', pause_duration_ms: 3000 });
r = C.evaluate(withPause);
check(byLabel(r, 'Largest single').status === 'met' && r.met === 6, 'pause between events: no stall reported');
const stalled = JSON.parse(JSON.stringify(lp));
stalled.trials.forEach((t, i) => { if (i >= 20) t.perf_now_ms += 400; });
r = C.evaluate(stalled);
check(byLabel(r, 'Largest single').status === 'not met', 'stall of 400 ms: largest deviation not met (' + byLabel(r, 'Largest single').value + ')');

// 8. Oddball: OFF scheduled per trial (jitter)
function oddballLog(perturb) {
  const T = 1000 / 60, trials = []; let t = 5000;
  for (let i = 0; i < 30; i++) {
    const offF = 9 + (i * 7) % 4;
    const on = t, off = on + 6 * T;
    trials.push({ trial: i + 1, stimulus: i % 5 === 0 ? 2 : 1, onset_perf_ms: +on.toFixed(1), offset_perf_ms: +off.toFixed(1),
      on_duration_real_ms: +(off - on).toFixed(1), off_duration_target_frames: offF });
    t = off + offF * T + (perturb && i === 12 ? 3 * T : 0);
  }
  return { stimulus: 'oddball', params: { onDurationFrames: 6, onDuration: 100, measuredFPS: 60, offJitter: 50 }, trials };
}
r = C.evaluate(oddballLog(false));
check(r.met === r.applicable && r.applicable === 5, `oddball per-trial OFF targets: ${r.met}/${r.applicable} met`);
r = C.evaluate(oddballLog(true));
check(byLabel(r, 'Largest single').status === 'not met', 'oddball OFF three frames late: largest deviation not met');

// 9. Declared 60 Hz on a 120 Hz display
r = C.evaluate(reversalLog('locked', { hz: 120, usedHz: 120, declared: 60 }));
check(r.met < r.applicable, `wrong declared rate (60 on 120 Hz): ${r.met}/${r.applicable} met`);

// 10. Criteria carried with the result
check(r.criteria.scheduleMinShare === 0.95 && r.criteria.gridMaxResidual === 0.05, 'criteria returned with the result');

console.log('\nFAILURES: ' + fails);
process.exitCode = fails ? 1 : 0;
