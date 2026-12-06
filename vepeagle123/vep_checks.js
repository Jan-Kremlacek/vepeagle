/*
  VEPeagle — session checks
  =========================
  Author : Jan Kremlacek
  Version: 1.2.3
  License: MIT

  Evaluates a stimulus log against explicit timing criteria and returns a list
  of checks, each met, not met, or not applicable. No DOM access: the log
  analyzer renders the result, and a stimulus page can call the same function
  on the log it has just built.

  What the checks can and cannot tell
  -----------------------------------
  The log holds the times at which the browser handed frames to the display
  (performance.now() after each changed frame), not the times light left the
  screen. The checks therefore assess frame delivery and the realized stimulus
  durations as the browser saw them; the photodiode on the sync dot remains the
  reference for the time of each event. The criteria are conventions of this
  suite, stated with every result; they are not ISCEV requirements.

  Display frame period
  --------------------
  Tolerances are expressed in frames of the display, which the log does not
  record directly. In order of preference the period is taken from:
    1. the rate entered under Display refresh (Hz) — "declared";
    2. the frame intervals measured before the session: the shortest regular
       interval, refined by a least-squares fit of the frame timestamps against
       whole frame numbers — "frame intervals";
    3. the rate the session was scheduled at — "scheduling rate" (logs written
       before 1.2.2, which carry no intervals).
*/
(function (root) {
  'use strict';

  const CRITERIA = {
    scheduleTolFrames  : 0.5,   // an event is on schedule within ±0.5 display frame
    scheduleMinShare   : 0.95,  // …and at least 95% of events must be
    meanTolFrames      : 0.5,   // mean offset from the schedule within ±0.5 frame
    stallMaxFrames     : 2,     // no event off its schedule by more than 2 frames
    singleFrameMinShare: 0.95,  // ≥95% of measured intervals last one display frame
    gridMaxResidual    : 0.05,  // frame timestamps within 5% of a period (SD) of the display's grid
    rateMatchMax       : 0.01,  // scheduling rate within 1% of the display rate
  };

  const fin = x => typeof x === 'number' && isFinite(x);
  const mean = a => a.reduce((s, x) => s + x, 0) / a.length;
  function median(a) {
    const s = a.slice().sort((x, y) => x - y), n = s.length;
    return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
  }
  function quantile(a, q) {
    const s = a.slice().sort((x, y) => x - y);
    const i = (s.length - 1) * q, lo = Math.floor(i), hi = Math.ceil(i);
    return s[lo] + (i - lo) * (s[hi] - s[lo]);
  }
  const pct = x => (100 * x).toFixed(x >= 0.995 || x === 0 ? 0 : 1) + '%';
  const sgn = x => (x >= 0 ? '+' : '−') + Math.abs(x).toFixed(1);

  /* Least-squares fit of frame timestamps against whole frame numbers, with T
     as the first guess of the period. Intervals longer than 6 T (an idle gap)
     split the run into segments fitted together. Returns the fitted period,
     the residual SD with the clock's rounding removed, the clock step, and the
     share of intervals lasting one frame. */
  function gridFit(iv, T) {
    const segs = []; let cur = [0];
    for (const d of iv) {
      if (d > 6 * T) { if (cur.length > 1) segs.push(cur); cur = [0]; continue; }
      cur.push(cur[cur.length - 1] + d);
    }
    if (cur.length > 1) segs.push(cur);
    if (!segs.length) return null;
    /* The fit grows from the first 16 frames of each segment, doubling, so a
       first guess a few percent off (17 ms for 16.67 ms with a 1 ms clock)
       cannot misnumber frames far from the start. */
    let P = T, ss = 0, n = 0;
    const longest = Math.max.apply(null, segs.map(t => t.length));
    for (let L = 16; ; L *= 2) {
      const last = L + 1 >= longest;
      for (let pass = 0; pass < (last ? 2 : 1); pass++) {
        let sxy = 0, sxx = 0;
        const fits = segs.map(t0 => {
          const t = t0.slice(0, L + 1);
          const k = t.map(x => Math.round(x / P));
          const mk = mean(k), mt = mean(t);
          k.forEach((kk, i) => { sxy += (kk - mk) * (t[i] - mt); sxx += (kk - mk) * (kk - mk); });
          return { t, k, mk, mt };
        });
        if (sxx > 0) P = sxy / sxx;
        ss = 0; n = 0;
        fits.forEach(f => f.t.forEach((x, i) => {
          const r = (x - f.mt) - P * (f.k[i] - f.mk); ss += r * r; n++;
        }));
      }
      if (last) break;
    }
    const u = [...new Set(iv.map(x => Math.round(x * 1000) / 1000))].sort((a, b) => a - b);
    let q = Infinity;
    for (let i = 1; i < u.length; i++) if (u[i] - u[i - 1] > 0) q = Math.min(q, u[i] - u[i - 1]);
    if (!isFinite(q) || q > 1) q = 1;
    const sd = Math.sqrt(ss / Math.max(1, n - segs.length - 1));
    const sdClock = Math.sqrt(Math.max(0, sd * sd - q * q / 12));
    const single = iv.filter(d => Math.round(d / P) === 1).length / iv.length;
    return { period: P, residualSd: sdClock, clockStep: q, singleShare: single };
  }

  /* The display frame period and where it came from. */
  function displayBasis(log) {
    const p = log.params || {};
    const e = p.frame_rate_estimate || null;
    const usedHz = e && fin(e.hz) && e.hz > 0 ? e.hz : (fin(p.measuredFPS) && p.measuredFPS > 0 ? p.measuredFPS : null);
    const declared = fin(+p.display_refresh_hz) && +p.display_refresh_hz > 0 ? +p.display_refresh_hz : null;
    const iv = e && Array.isArray(e.intervals_ms) ? e.intervals_ms.filter(x => fin(x) && x > 0) : [];
    const out = { usedHz, declared, rawHz: e && fin(e.raw_hz) ? e.raw_hz : null,
                  estimateSource: e ? e.source : null, intervals: iv, fit: null };
    if (iv.length >= 10) {
      let T0;
      if (declared) T0 = 1000 / declared;
      else {
        const p10 = quantile(iv, 0.1);
        T0 = median(iv.filter(d => d <= 1.3 * p10));
      }
      out.fit = gridFit(iv, T0);
    }
    if (declared) { out.T = 1000 / declared; out.source = 'declared'; }
    else if (out.fit) { out.T = out.fit.period; out.source = 'frame intervals'; }
    else if (usedHz) { out.T = 1000 / usedHz; out.source = 'scheduling rate'; }
    else { out.T = null; out.source = 'unknown'; }
    out.Tused = usedHz ? 1000 / usedHz : out.T;
    return out;
  }

  /* Realized and scheduled durations, per series, in milliseconds. A pause,
     a resume or a context loss between two events breaks the pair. */
  function eventSeries(log, stim, Tused) {
    const p = log.params || {};
    const recs = log.trials || log.flashes || [];
    const items = []; let brk = false;
    for (const r of recs) {
      if (!r || typeof r !== 'object') continue;
      if (r.event) { brk = true; continue; }
      items.push({ r, brk }); brk = false;
    }
    const v = (r, a, b) => fin(r[a]) ? r[a] : (b && fin(r[b]) ? r[b] : null);
    const fr = (frames, ms) => fin(frames) && Tused ? frames * Tused
      : (fin(ms) && Tused ? Math.max(1, Math.round(ms / Tused)) * Tused : (fin(ms) ? ms : null));
    const S = [];
    const add = (id, label) => { const s = { id, label, real: [], sched: [] }; S.push(s); return s; };
    const push = (s, real, sched) => { if (fin(real) && fin(sched)) { s.real.push(real); s.sched.push(sched); } };
    if (stim === 'reversal') {
      const s = add('interval', 'Inter-reversal interval');
      for (let i = 1; i < items.length; i++) {
        if (items[i].brk) continue;
        const a = items[i - 1].r, b = items[i].r;
        const ta = v(a, 'perf_now_ms', 'time_ms'), tb = v(b, 'perf_now_ms', 'time_ms');
        const hp = fin(a.half_period_frames) ? a.half_period_frames : p.halfPeriodFrames;
        push(s, ta != null && tb != null ? tb - ta : null, fr(hp, fin(a.half_period_ms) ? a.half_period_ms : null));
      }
    } else if (stim === 'onset' || stim === 'oddball' || stim === 'motion') {
      const mot = stim === 'motion';
      const sOn = add('on', mot ? 'MOVE duration' : 'ON duration');
      const sOff = add('off', mot ? 'HOLD duration' : 'OFF duration');
      const onF = mot ? p.moveDurationFrames : p.onDurationFrames;
      const onMs = mot ? +p.moveDuration : +p.onDuration;
      const offF = mot ? p.holdDurationFrames : p.offDurationFrames;
      const offMs = mot ? +p.holdDuration : +p.offDuration;
      items.forEach((it, i) => {
        const r = it.r;
        if (stim === 'oddball' && !fin(r.stimulus)) return;
        let on = mot ? v(r, 'move_duration_ms') : v(r, 'on_duration_real_ms');
        if (on == null && fin(r.onset_ms) && fin(r.offset_ms)) on = r.offset_ms - r.onset_ms;
        push(sOn, on, fr(onF, onMs));
        const nx = items[i + 1];
        if (!nx || nx.brk) return;
        const off = (fin(r.offset_perf_ms) && fin(nx.r.onset_perf_ms)) ? nx.r.onset_perf_ms - r.offset_perf_ms
          : (fin(r.offset_ms) && fin(nx.r.onset_ms) ? nx.r.onset_ms - r.offset_ms : null);
        const sched = stim === 'oddball'
          ? fr(r.off_duration_target_frames, fin(r.off_duration_target_ms) ? r.off_duration_target_ms : null)
          : fr(offF, offMs);
        push(sOff, off, sched);
      });
    } else if (stim === 'flash') {
      const sI = add('interval', 'Inter-flash interval');
      const sD = add('duration', 'Flash duration');
      const cyc = fin(p.cycleLenFrames) ? p.cycleLenFrames
        : (fin(p.flashFreq) && Tused ? Math.round(1000 / Tused / p.flashFreq) : null);
      items.forEach((it, i) => {
        const r = it.r;
        push(sD, v(r, 'flash_duration_real_ms'), fr(p.flashFrames, null));
        if (i === 0 || it.brk) return;
        const a = items[i - 1].r;
        const ta = v(a, 'perf_now_ms', 'time_ms'), tb = v(r, 'perf_now_ms', 'time_ms');
        push(sI, ta != null && tb != null ? tb - ta : null, fr(cyc, null));
      });
    }
    return S.filter(s => s.real.length >= 2);
  }

  function evaluate(log, stim) {
    const C = CRITERIA;
    stim = stim || (log && log.stimulus);
    const B = displayBasis(log || {});
    const T = B.T;
    const checks = [];
    const add = (group, label, criterion, value, ok, note) =>
      checks.push({ group, label, criterion, value, status: ok === null ? 'na' : (ok ? 'met' : 'not met'), note: note || '' });

    /* ── Realized durations against the schedule ─────────────────────────── */
    const series = T ? eventSeries(log, stim, B.Tused) : [];
    let worst = null;
    for (const s of series) {
      const dev = s.real.map((x, i) => x - s.sched[i]);
      const onSch = dev.filter(d => Math.abs(d) <= C.scheduleTolFrames * T).length;
      const share = onSch / dev.length;
      add('Stimulus timing', `${s.label}: events on schedule`,
        `≥ ${C.scheduleMinShare * 100}% within ±${C.scheduleTolFrames} frame`,
        `${onSch}/${dev.length} (${pct(share)})`, share >= C.scheduleMinShare,
        share < C.scheduleMinShare ? 'Frames were delivered late or missed during the session.' : '');
      const m = mean(dev);
      add('Stimulus timing', `${s.label}: mean offset from schedule`,
        `within ±${C.meanTolFrames} frame`,
        `${sgn(m)} ms (${sgn(m / T)} frames; scheduled ${median(s.sched).toFixed(1)} ms)`,
        Math.abs(m) <= C.meanTolFrames * T,
        Math.abs(m) > C.meanTolFrames * T ? 'A systematic offset changes the stimulus rate or duration.' : '');
      for (let i = 0; i < dev.length; i++)
        if (!worst || Math.abs(dev[i]) > Math.abs(worst.d)) worst = { d: dev[i], label: s.label, i };
    }
    if (worst) {
      add('Stimulus timing', 'Largest single deviation', `≤ ${C.stallMaxFrames} frames`,
        `${sgn(worst.d)} ms (${(Math.abs(worst.d) / T).toFixed(1)} frames, ${worst.label}, event ${worst.i + 2})`,
        Math.abs(worst.d) <= C.stallMaxFrames * T,
        Math.abs(worst.d) > C.stallMaxFrames * T ? 'A stall: the browser held a frame for several display periods.' : '');
    } else {
      add('Stimulus timing', 'Realized durations', 'events on schedule', 'no timed events in the log', null);
    }

    /* ── Frame delivery, from the intervals measured before the session ──── */
    const F = B.fit;
    if (F) {
      add('Frame delivery', 'Measured intervals lasting one display frame',
        `≥ ${C.singleFrameMinShare * 100}%`, `${pct(F.singleShare)} of ${B.intervals.length}`,
        F.singleShare >= C.singleFrameMinShare,
        F.singleShare < C.singleFrameMinShare ? 'The browser skipped display frames already before the session.' : '');
      add('Frame delivery', 'Frames locked to the display refresh',
        `residual SD ≤ ${C.gridMaxResidual * 100}% of a frame`,
        `${(100 * F.residualSd / F.period).toFixed(1)}% (${F.residualSd.toFixed(2)} ms; clock step ${F.clockStep.toFixed(2)} ms)`,
        F.residualSd / F.period <= C.gridMaxResidual,
        F.residualSd / F.period > C.gridMaxResidual
          ? (B.declared ? 'Frames do not follow the declared refresh rate: either it is wrong, or the browser is not synchronized to the display (possible tearing; the sync dot and the screen center may change in different refreshes).'
                        : 'Frames are not synchronized to the display (possible tearing; the sync dot and the screen center may change in different refreshes).')
          : '');
      const dispHz = 1000 / (B.declared ? 1000 / B.declared : F.period);
      const rel = B.usedHz ? (B.usedHz - dispHz) / dispHz : null;
      add('Frame delivery', 'Scheduling rate equals the display rate',
        `within ±${C.rateMatchMax * 100}%`,
        rel === null ? '—' : `${B.usedHz.toFixed(2)} vs ${dispHz.toFixed(2)} Hz (${sgn(100 * rel)}%)`,
        rel === null ? null : Math.abs(rel) <= C.rateMatchMax,
        rel !== null && Math.abs(rel) > C.rateMatchMax
          ? 'Durations were counted in frames of a different rate than the display ran at; the browser was not delivering every frame.' : '');
    } else {
      add('Frame delivery', 'Measured frame intervals', 'intervals in the log',
        'not in this log (written before 1.2.2)', null);
    }

    /* ── Session setup: information, not counted ─────────────────────────── */
    const p = (log && log.params) || {};
    const info = [];
    info.push(['Display frame period', T ? `${T.toFixed(3)} ms (${(1000 / T).toFixed(2)} Hz), from ${B.source}` : 'unknown']);
    info.push(['Display refresh (Hz) entered', B.declared ? `${B.declared} Hz`
      : 'no — entering it makes the tolerances and the rate check exact']);
    if (B.usedHz) info.push(['Scheduling rate', `${B.usedHz.toFixed(2)} Hz` + (B.estimateSource ? ` (${B.estimateSource}` + (B.rawHz ? `, measured ${B.rawHz.toFixed(2)} Hz)` : ')') : '')]);
    if (fin(p.pause_count)) info.push(['Pauses', String(p.pause_count)]);
    const cal = (log && log.calibration) || {};
    if (typeof cal.fullscreen === 'boolean') info.push(['Full screen', cal.fullscreen ? 'yes' : 'no']);
    if (p.webgl_parity && typeof p.webgl_parity.passed === 'boolean')
      info.push(['WebGL / Canvas 2D parity', p.webgl_parity.passed ? 'passed' : 'FAILED']);
    const g = (log && log.gamma) || {};
    if (g.model) info.push(['Luminance', g.model === 'srgb_assumed' ? 'not measured (sRGB assumed)' : `calibrated (${g.model})`]);

    const met = checks.filter(c => c.status === 'met').length;
    const notMet = checks.filter(c => c.status === 'not met').length;
    return { version: '1.2.3', criteria: Object.assign({}, C), basis: { T_ms: T, source: B.source,
             declared_hz: B.declared, used_hz: B.usedHz }, checks, info, met, notMet,
             applicable: met + notMet };
  }

  root.VEPChecks = { CRITERIA, evaluate, displayBasis, eventSeries, gridFit };
})(typeof window !== 'undefined' ? window : globalThis);
