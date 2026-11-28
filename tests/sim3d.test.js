// Headless checks for the 3D wind tunnel: voxeliser + CPU reference solver (js/lbm3d.js).
// Run: node tests/sim3d.test.js  (about a minute; small grids, so these are sanity and
// direction checks, not accuracy checks). The GPU solver is compared with this one in
// tests/gpu3d-check.html, which needs a browser with a graphics card.
'use strict';
const LBM3D = require('../js/lbm3d.js');
const G = require('../js/geometry.js');
const V = require('../js/voxel.js');
const { PART } = G;

let failures = 0;
const check = (ok, msg) => { console.log((ok ? 'PASS ' : 'FAIL ') + msg); if (!ok) failures++; };

function setup(id, params = {}, cellsPerCar = 24) {
  const tpl = G.TEMPLATES[id];
  const sc = V.scene3D(id, tpl, { ...tpl.defaults, ...params });
  const g = V.gridFor(sc.pos, sc.span, cellsPerCar);
  const cells = V.voxelize(sc.pos, sc.part, g);
  return { g, cells, box: V.measure(cells, g) };
}
function run(id, { params = {}, cells = 24, steps = 500, yaw = 0, speed = 0.1 } = {}) {
  const { g, cells: vox, box } = setup(id, params, cells);
  const sim = new LBM3D(g.nx, g.ny, g.nz);
  sim.setCells(vox);
  sim.setInlet(speed, yaw * Math.PI / 180, 0);
  sim.reset();
  sim.step(Math.round(steps * 0.6));
  sim.readForces();
  sim.step(Math.round(steps * 0.4));
  const F = sim.readForces();
  let fx = 0, fy = 0, fz = 0;
  for (let k = 2; k < PART.LEADER; k++) { fx += F.fx[k]; fy += F.fy[k]; fz += F.fz[k]; }
  const q = 0.5 * speed * speed * box.area;
  return { cd: fx / q, cl: fy / q, cs: fz / q, F, q, sim, ok: !sim.unstable };
}

// 1. voxeliser: every built-in template produces a closed, measurable car above the road
for (const id of Object.keys(G.TEMPLATES)) {
  const { g, cells, box } = setup(id);
  let road = true, gap = true, solid = 0;
  for (let k = 0; k < g.nz; k++) for (let i = 0; i < g.nx; i++) {
    if (cells[i + g.nx * (0 + g.ny * k)] !== 1) road = false;
    if (cells[i + g.nx * (1 + g.ny * k)] >= 2) gap = false;
  }
  for (const c of cells) if (c >= 2) solid++;
  check(road && gap && solid > 0 && box.area > 0 && box.x1 > box.x0, `${id}: voxelised (${g.nx}×${g.ny}×${g.nz}, ${solid} solid cells, frontal area ${box.area} cells), road layer and gap in place`);
}

// 2. forces on touching parts: two blocks pressed together in still air feel nothing
{
  const nx = 24, ny = 16, nz = 16, N = nx * ny * nz, cells = new Uint8Array(N);
  for (let k = 5; k < 11; k++) for (let j = 4; j < 10; j++) for (let i = 6; i < 16; i++) cells[i + nx * (j + ny * k)] = i < 11 ? PART.BODY : PART.RWING;
  const sim = new LBM3D(nx, ny, nz);
  sim.setCells(cells);
  sim.setInlet(0, 0, 0);
  sim.movingGround = false;
  sim.reset();
  sim.step(40);
  const F = sim.readForces();
  const worst = Math.max(...[PART.BODY, PART.RWING].flatMap((k) => [Math.abs(F.fx[k]), Math.abs(F.fy[k]), Math.abs(F.fz[k])]));
  check(worst < 1e-4, `touching parts in still air: largest per-part force ${worst.toExponential(1)} (gauge pressure, no contact-face artefact)`);
}

// 3. road car: stable, drags, symmetric without crosswind
const base = run('road');
console.log(`  road, no crosswind: Cd ${base.cd.toFixed(2)}  Cl(up) ${base.cl.toFixed(2)}  Cs ${base.cs.toFixed(3)}`);
check(base.ok && base.cd > 0, 'road car: stable, positive drag');
check(Math.abs(base.cs) < 0.05 * base.cd, 'road car: no side force without crosswind (the car is symmetric)');
{
  // no odd-even ripple along the moving road (bounce-back + moving-wall term made one at low viscosity)
  const { sim } = base, { nx, ny } = sim, k = 3;
  let ripple = 0;
  for (const j of [1, 2]) for (let i = 2; i < nx * 0.25; i++) {
    const u = (x) => sim.ux[x + nx * (j + ny * k)];
    ripple = Math.max(ripple, Math.abs(u(i) - (u(i - 1) + u(i + 1)) / 2));
  }
  check(ripple < 0.005, `moving road: smooth flow along the road (largest cell-to-cell ripple ${ripple.toExponential(1)})`);
}

// 4. crosswind from the right (+yaw) pushes the car towards its left (+z), and harder with more yaw
const y8 = run('road', { yaw: 8 }), y16 = run('road', { yaw: 16 });
console.log(`  road, yaw 8°: Cs ${y8.cs.toFixed(3)} · yaw 16°: Cs ${y16.cs.toFixed(3)}`);
check(y8.ok && y16.ok && y8.cs > 0 && y16.cs > y8.cs, 'crosswind: side force has the right sign and grows with yaw');
const y8m = run('road', { yaw: -8 });
check(Math.abs(y8m.cs + y8.cs) < 0.1 * Math.abs(y8.cs), `crosswind: mirror image (−8° gives ${y8m.cs.toFixed(3)} vs +8° ${y8.cs.toFixed(3)})`);

// 5. drag grows with frontal size: a bigger cylinder drags more (in force, not coefficient)
const small = run('cylinder', { params: { diameter: G.TEMPLATES.cylinder.controls.find((c) => c.key === 'diameter').min } });
const big = run('cylinder', { params: { diameter: G.TEMPLATES.cylinder.controls.find((c) => c.key === 'diameter').max } });
const drag = (r) => r.cd * r.q;
check(small.ok && big.ok && drag(big) > drag(small), `cylinder: bigger diameter, more drag force (${drag(small).toExponential(2)} → ${drag(big).toExponential(2)})`);

// 6. F1 runs, every part present, stable
{
  const r = run('f1', { cells: 24, steps: 400 });
  const parts = [PART.BODY, PART.WHEEL, PART.FWING, PART.RWING].filter((k) => r.F.fx[k] !== 0);
  console.log(`  f1: Cd ${r.cd.toFixed(2)}  Cl(up) ${r.cl.toFixed(2)}`);
  check(r.ok && parts.length === 4, 'f1: stable, all four part groups feel the air');
}

console.log(failures ? `\n${failures} check(s) failed` : '\nall 3D checks passed');
process.exit(failures ? 1 : 0);
