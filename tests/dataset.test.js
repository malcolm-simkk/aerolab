// Checks for the training-data generator (tools/make-dataset.js). Run: node tests/dataset.test.js
'use strict';
const fs = require('fs'), os = require('os'), path = require('path');
const { execFileSync } = require('child_process');
const G = require('../js/geometry.js');
const D = require('../tools/make-dataset.js');

let failures = 0;
const check = (ok, msg) => { console.log((ok ? 'PASS ' : 'FAIL ') + msg); if (!ok) failures++; };

// setups: deterministic, inside every control's range and step, all three cars
{
  const a = D.caseFor(5, 1, D.CARS), b = D.caseFor(5, 1, D.CARS), c = D.caseFor(5, 2, D.CARS);
  check(JSON.stringify(a) === JSON.stringify(b) && JSON.stringify(a) !== JSON.stringify(c), 'case i is the same every time for a seed, different for another seed');
  let inside = true, ahead = 0;
  const cars = new Set();
  for (let i = 0; i < 300; i++) {
    const cs = D.caseFor(i, 1, D.CARS);
    cars.add(cs.template);
    if (cs.params.carAhead) ahead++;
    if (cs.speed < 80 || cs.speed > 320) inside = false;
    for (const ctl of G.TEMPLATES[cs.template].controls) {
      const v = cs.params[ctl.key];
      if (ctl.type === 'range') {
        const k = (v - ctl.min) / ctl.step;
        if (v < ctl.min || v > ctl.max || Math.abs(k - Math.round(k)) > 1e-6) inside = false;
      } else if (ctl.type === 'choice' && !ctl.options.some((o) => o[0] === v)) inside = false;
    }
  }
  check(inside && cars.size === 3, 'every sampled value lies within its control\'s range and step, all three cars used');
  check(ahead > 40 && ahead < 110, `a car ahead in about a quarter of the cases (${ahead} of 300)`);
}

// a quick end-to-end run writes valid rows and resumes without repeating cases
{
  const out = path.join(os.tmpdir(), `aerolab-dataset-${process.pid}.jsonl`);
  const run = () => execFileSync(process.execPath, [path.join(__dirname, '..', 'tools', 'make-dataset.js'), '--quick', '--out', out], { encoding: 'utf8' });
  try {
    run();
    const rows = fs.readFileSync(out, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    check(rows.length === 3 && rows.every((r) => r.ok && Number.isFinite(r.cd) && Number.isFinite(r.cdown) && r.cd > 0), `quick run: ${rows.length} rows with finite, positive Cd`);
    const again = run();
    const rows2 = fs.readFileSync(out, 'utf8').trim().split('\n');
    check(rows2.length === 3 && /0 case\(s\) to run/.test(again), 'running again skips the cases already in the file');
  } finally { fs.rmSync(out, { force: true }); }
}

console.log(failures ? `\n${failures} check(s) failed` : '\nall dataset checks passed');
process.exit(failures ? 1 : 0);
