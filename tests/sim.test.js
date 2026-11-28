// Headless checks for the solver + geometry. Run: node tests/sim.test.js
// (takes a few minutes on a laptop CPU). The trend checks need the default 320-wide grid:
// wings are too few cells wide at NX=240, so a smaller grid is only good for stability smoke tests.
'use strict';
const LBM = require('../js/lbm.js');
const G = require('../js/geometry.js');

const NX = +(process.env.NX || 320), NY = Math.round(NX * 0.375);
let failures = 0;
const check = (ok, msg) => { console.log((ok ? 'PASS ' : 'FAIL ') + msg); if (!ok) failures++; };

/** Run a template and return time-averaged coefficients over the second half of the run. */
function run(tplId, params, steps = 5000, speed = 0.1) {
  const tpl = G.TEMPLATES[tplId];
  const p = Object.assign({}, tpl.defaults, params);
  const { pl, prims } = G.scene(tpl, p, NX, NY); // longer grid when there is a car ahead
  const { cells, bbox } = G.rasterize(prims, pl);
  const sim = new LBM(pl.nx, NY);
  sim.setCells(cells);
  sim.setInlet(speed, 0);
  sim.reset();
  const t = Date.now();
  sim.step(Math.round(steps / 2));
  sim.readForces();
  sim.step(Math.round(steps / 2));
  const msPerStep = (Date.now() - t) / steps;
  const F = sim.readForces();
  let fx = 0, fy = 0;
  for (let k = 2; k < G.PART.LEADER; k++) { fx += F.fx[k]; fy += F.fy[k]; } // the car ahead is not counted
  const H = bbox.y1 - bbox.y0 + 1, L = bbox.x1 - bbox.x0 + 1, q = 0.5 * speed * speed;
  return { cd: fx / (q * H), cdown: fy / (q * L), F, ok: !sim.unstable && sim.clamped === 0, clamped: sim.clamped, msPerStep };
}
const fmt = (r) => `Cd ${r.cd.toFixed(3)}  Cdown ${r.cdown.toFixed(3)}`;

// 1. every template runs cleanly with its defaults
for (const id of Object.keys(G.TEMPLATES)) {
  const r = run(id, {}, 4000);
  console.log(`  ${id.padEnd(9)} ${fmt(r)}  ${r.msPerStep.toFixed(2)} ms/step`);
  check(r.ok && r.cd > 0, `${id}: stable, positive drag`);
}

// 2. physics trends the UI promises
const cyl = run('cylinder', {}, 5000);
check(cyl.cd > 0.8 && cyl.cd < 2.2 && Math.abs(cyl.cdown) < 0.3, `cylinder Cd in the 2D textbook range (${cyl.cd.toFixed(2)})`);
const af = run('airfoil', { aoa: 8 }, 4000), af0 = run('airfoil', { aoa: -2 }, 4000);
check(af.cdown < af0.cdown, 'airfoil: more angle of attack, more lift');
const rw0 = run('f1', { rearWing: 0 }), rw30 = run('f1', { rearWing: 30 });
console.log(`  F1 rear wing 0°: ${fmt(rw0)} | 30°: ${fmt(rw30)}`);
check(rw30.cdown > rw0.cdown && rw30.cd > rw0.cd, 'F1: steeper rear wing = more downforce and more drag');
const drs = run('f1', { drs: true }), base = run('f1', {});
console.log(`  F1 DRS closed: ${fmt(base)} | open: ${fmt(drs)}`);
check(drs.cd < base.cd && drs.cdown < base.cdown, 'F1: DRS cuts drag and downforce');
const sc0 = run('supercar', { wing: false }), sc25 = run('supercar', { rearWing: 25 });
check(sc25.cdown > sc0.cdown && sc25.cd > sc0.cd, 'supercar: wing adds downforce and drag');
const monaco = G.TEMPLATES.f1.presets['Monaco · max downforce'];
const solo = run('f1', monaco, 7000), follow = run('f1', { ...monaco, carAhead: true, gap: 0.5 }, 7000);
const wings = (r) => r.F.fy[G.PART.FWING] + r.F.fy[G.PART.RWING];
console.log(`  F1 Monaco alone: ${fmt(solo)} | 0.5 lengths behind a car: ${fmt(follow)}`);
check(follow.cd < solo.cd, 'dirty air: following a car cuts drag (slipstream)');
check(wings(follow) < wings(solo), 'dirty air: the wings lose downforce in the wake');
const fb = run('road', { shape: 'fastback' }), est = run('road', { shape: 'estate' });
console.log(`  road fastback: ${fmt(fb)} | estate: ${fmt(est)}`);
check(est.cd > fb.cd, 'road car: a square estate back has more drag than a fastback');

// 3. extreme settings at top speed stay stable
for (const [id, p] of [['f1', { rideHeight: 20, frontWing: 20, rearWing: 30 }], ['f1', { rideHeight: 200 }],
  ['supercar', { rideHeight: 60, rearWing: 25 }], ['road', { rideHeight: 80, spoiler: 30 }],
  ['ahmed', { rideHeight: 20, slant: 40 }], ['airfoil', { aoa: 20 }],
  // part-builder extremes (phase 2.3)
  ['f1', { beamWing: true, diffuser: 20, rearFlap: 35 }], ['f1', { noseHeight: 80, frontWing: 20, frontFlap: 24 }],
  ['f1', { noseHeight: -60, diffuser: 0 }], ['supercar', { splitter: 150, diffuser: 25, wingHeight: 150, rearWing: 25 }],
  ['supercar', { diffuser: 0, wingHeight: 450 }], ['road', { shape: 'notchback', spoiler: 30 }],
  ['road', { shape: 'estate', spoiler: 30, rideHeight: 80 }],
  // dirty air (phase 3)
  ['f1', { carAhead: true, gap: 0.25 }], ['road', { carAhead: true, gap: 0.9, shape: 'estate' }]]) {
  const r = run(id, p, 4000, 0.12);
  check(r.ok, `${id} ${JSON.stringify(p)} stable at top speed (safety valve used ${r.clamped}×)`);
}

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
