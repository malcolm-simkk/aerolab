#!/usr/bin/env node
/*
 * AeroLab — training data for the AI drag prediction (roadmap: "AI drag prediction").
 *
 * Runs the 2D CPU solver (js/lbm.js + js/geometry.js) on random setups of the three cars
 * and records the drag and downforce coefficients, exactly as the app computes them:
 *   Cd = Fx / (½u0² · frontal height),  Cdown = Fy / (½u0² · car length)   (2D, lattice units)
 * The car ahead (dirty air) is shown but not counted, as in the app.
 *
 * Each case: every setup control drawn uniformly within its min/max (on its step), toggles
 * and choices at random, "wheels" left on (drawn only), a car ahead in about a quarter of
 * cases, and a speed of 80–320 km/h (the app's lattice speed mapping). The run settles for
 * 2.2 car lengths of air travel (the app's rule), then averages over windows; the spread of
 * the window means is saved too, so unsteady cases can be weighted or dropped later.
 *
 * Output: one JSON object per line (JSON Lines), appended, so a run can be stopped and
 * resumed and several runs can share a file. Case i always gets the same setup for a given
 * seed, and cases already in the file are skipped.
 *
 *   node tools/make-dataset.js --cases 300                 # all cars, ~45 s per case per core
 *   node tools/make-dataset.js --cases 300 --workers 4     # use 4 CPU cores
 *   node tools/make-dataset.js --cases 300 --minutes 9     # stop starting new cases after 9 min
 *   node tools/make-dataset.js --quick --out /tmp/q.jsonl  # a few tiny cases (tests)
 *
 * Options: --cases N (default 30) --start K (first case index, default 0) --cars f1,supercar,road
 *          --seed S (default 1) --workers W (default: CPU cores) --minutes M --nx 320 --out file
 *          --quick (nx 160, 3 cases, short runs: only checks that the pipeline works)
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const LBM = require('../js/lbm.js');
const G = require('../js/geometry.js');

const SETTLE_TIME = 2.2;                                      // same as app.js
const latticeSpeed = (kmh) => 0.05 + (kmh - 60) / 280 * 0.07; // same as app.js
const CARS = ['f1', 'supercar', 'road'];
const SKIP = new Set(['wheels']);                             // drawn only, no effect on the flow

// small, fast, seedable random numbers (mulberry32)
function rng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/** The setup for case i: which car, its controls, the speed. Same i + seed → same case. */
function caseFor(i, seed, cars) {
  const r = rng(seed * 1000003 + i * 7919 + 17);
  const id = cars[i % cars.length];
  const tpl = G.TEMPLATES[id];
  const params = { ...tpl.defaults };
  for (const c of tpl.controls) {
    if (SKIP.has(c.key)) continue;
    if (c.type === 'range') {
      const n = Math.round((c.max - c.min) / c.step);
      params[c.key] = +(c.min + Math.floor(r() * (n + 1)) * c.step).toFixed(4);
    } else if (c.type === 'toggle') {
      params[c.key] = c.key === 'carAhead' ? r() < 0.25 : r() < 0.5;
    } else if (c.type === 'choice') {
      params[c.key] = c.options[Math.floor(r() * c.options.length)][0];
    }
  }
  const speed = 80 + Math.floor(r() * 25) * 10;   // 80–320 km/h
  return { i, seed, template: id, speed, params };
}

/** Run one case to a settled average. */
function runCase(cs, opts) {
  const t0 = Date.now();
  const NX = opts.nx, NY = Math.round(NX * 0.375);
  const tpl = G.TEMPLATES[cs.template];
  const { pl, prims } = G.scene(tpl, cs.params, NX, NY);
  const { cells, bbox } = G.rasterize(prims, pl);
  const sim = new LBM(pl.nx, NY);
  sim.setCells(cells);
  const u0 = latticeSpeed(cs.speed);
  sim.setInlet(u0, 0);
  sim.reset();
  const H = bbox.y1 - bbox.y0 + 1, L = bbox.x1 - bbox.x0 + 1, q = 0.5 * u0 * u0;
  // with a car ahead, its wake must reach and pass this car too (app.js settleSteps)
  const len = bbox.x1 - (pl.lead != null ? NX * 0.05 : bbox.x0) + 1;   // app.js uses its base grid width here
  const settle = Math.round(SETTLE_TIME * len / u0 * opts.settleScale);
  if (!(settle > 0)) throw new Error('settling time came out as ' + settle);
  const win = Math.max(200, Math.round(0.25 * L / u0 * opts.settleScale)); // a quarter car length of air per window
  const nWin = opts.windows;
  sim.step(settle);
  sim.readForces();
  const cds = [], cdowns = [];
  for (let w = 0; w < nWin && !sim.unstable; w++) {
    sim.step(win);
    const F = sim.readForces();
    let fx = 0, fy = 0;
    for (let k = 2; k < G.PART.LEADER; k++) { fx += F.fx[k]; fy += F.fy[k]; }
    cds.push(fx / (q * H)); cdowns.push(fy / (q * L));
  }
  const mean = (a) => a.reduce((s, v) => s + v, 0) / Math.max(1, a.length);
  const sd = (a) => { const m = mean(a); return Math.sqrt(mean(a.map((v) => (v - m) ** 2))); };
  const ok = !sim.unstable && cds.length === nWin && cds.every(Number.isFinite);
  return {
    ...cs,
    cd: ok ? +mean(cds).toFixed(5) : null,
    cdown: ok ? +mean(cdowns).toFixed(5) : null,
    cdSpread: ok ? +sd(cds).toFixed(5) : null,       // spread of the window means: unsteadiness
    cdownSpread: ok ? +sd(cdowns).toFixed(5) : null,
    ok, clamped: sim.clamped, steps: settle + win * cds.length,
    grid: `${pl.nx}x${NY}`, seconds: +((Date.now() - t0) / 1000).toFixed(1),
  };
}

// ---------- worker ----------
if (!isMainThread) {
  parentPort.on('message', (cs) => {
    try { parentPort.postMessage({ row: runCase(cs, workerData) }); }
    catch (err) { parentPort.postMessage({ row: { ...cs, ok: false, error: String(err && err.message || err) } }); }
  });
  return;
}

// ---------- main ----------
function parseArgs(argv) {
  const a = { cases: 30, start: 0, seed: 1, cars: CARS, workers: Math.max(1, os.cpus().length), minutes: Infinity, nx: 320, quick: false, out: path.join(__dirname, '..', 'data', 'dataset-2d.jsonl') };
  for (let k = 0; k < argv.length; k++) {
    const v = argv[k + 1];
    switch (argv[k]) {
      case '--cases': a.cases = +v; k++; break;
      case '--start': a.start = +v; k++; break;
      case '--seed': a.seed = +v; k++; break;
      case '--cars': a.cars = v.split(','); k++; break;
      case '--workers': a.workers = Math.max(1, +v); k++; break;
      case '--minutes': a.minutes = +v; k++; break;
      case '--nx': a.nx = +v; k++; break;
      case '--out': a.out = v; k++; break;
      case '--quick': a.quick = true; break;
      case '--help': case '-h': console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0]); process.exit(0); break;
      default: throw new Error(`Unknown option ${argv[k]} (try --help)`);
    }
  }
  for (const c of a.cars) if (!CARS.includes(c)) throw new Error(`Unknown car ${c}: use ${CARS.join(', ')}`);
  if (a.quick) Object.assign(a, { nx: 160, cases: Math.min(a.cases, 3), workers: Math.min(a.workers, 2) });
  return a;
}

function main() {
  const a = parseArgs(process.argv.slice(2));
  const opts = { nx: a.nx, settleScale: a.quick ? 0.35 : 1, windows: a.quick ? 3 : 8 };
  fs.mkdirSync(path.dirname(a.out), { recursive: true });
  const done = new Set();
  if (fs.existsSync(a.out)) for (const line of fs.readFileSync(a.out, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { const r = JSON.parse(line); if (r.seed === a.seed && r.nx === a.nx) done.add(r.i); } catch { /* skip a torn line */ }
  }
  const todo = [];
  for (let i = a.start; i < a.start + a.cases; i++) if (!done.has(i)) todo.push(caseFor(i, a.seed, a.cars));
  console.log(`${todo.length} case(s) to run (${a.cases - todo.length} already in ${path.relative(process.cwd(), a.out)}), ${a.workers} worker(s), grid ${a.nx} wide${a.quick ? ', quick mode' : ''}`);
  if (!todo.length) return;
  const deadline = Date.now() + a.minutes * 60000, t0 = Date.now();
  let next = 0, running = 0, finished = 0, bad = 0;
  const pool = Array.from({ length: Math.min(a.workers, todo.length) }, () => new Worker(__filename, { workerData: opts }));
  const feed = (w) => {
    if (next >= todo.length || Date.now() > deadline) { w.terminate(); return; }
    running++; w.postMessage(todo[next++]);
  };
  for (const w of pool) {
    w.on('message', ({ row }) => {
      running--; finished++;
      row.nx = a.nx;
      fs.appendFileSync(a.out, JSON.stringify(row) + '\n');
      if (!row.ok) bad++;
      const p = row.params;
      console.log(`#${row.i} ${row.template.padEnd(8)} ${String(row.speed).padStart(3)} km/h  ${row.ok ? `Cd ${row.cd.toFixed(3)} ±${row.cdSpread.toFixed(3)}  Cdown ${row.cdown.toFixed(3)}` : `FAILED${row.error ? ': ' + row.error : ''}`}  ${row.seconds}s${p.carAhead ? '  (car ahead)' : ''}`);
      feed(w);
    });
    w.on('error', (err) => { console.error(err); process.exitCode = 1; });
    feed(w);
  }
  process.on('exit', () => {
    const min = (Date.now() - t0) / 60000;
    console.log(`\n${finished} case(s) in ${min.toFixed(1)} min (${bad} failed)${next < todo.length ? `; stopped at the time limit, ${todo.length - next} left: run the same command again to continue` : ''}`);
  });
}

if (require.main === module) main();
module.exports = { caseFor, runCase, latticeSpeed, rng, CARS };
