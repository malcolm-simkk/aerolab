'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const { TEMPLATES } = require('../js/geometry.js');
const P = require('../js/drag-predictor.js');
const T = require('../tools/train-model.js');
const bundle = require('../data/model-2d.json');
const root = path.resolve(__dirname, '..');
const rows = fs.readFileSync(path.join(root, 'data/dataset-2d.jsonl'), 'utf8').trim().split(/\r?\n/).map(JSON.parse);

// Features: all physical controls, booleans, speed, categorical one-hot and inactive gap.
for (const car of ['f1', 'supercar', 'road']) {
  const schema = P.features(TEMPLATES[car].controls), params = { ...TEMPLATES[car].defaults, carAhead: false };
  assert.deepEqual(schema.filter(f => f.key !== 'speed').map(f => f.key), TEMPLATES[car].controls.filter(c => c.key !== 'wheels').map(c => c.key));
  assert.deepEqual(P.encode(schema, params, 250), P.encode(schema, { ...params, gap: 0.9, wheels: !params.wheels }, 250));
  assert.notDeepEqual(P.encode(schema, params, 250), P.encode(schema, { ...params, carAhead: true }, 250));
  assert.notDeepEqual(P.encode(schema, params, 250), P.encode(schema, params, 200));
  assert.equal(P.encode(schema, params, NaN), null);
  assert.equal(P.predict(bundle, car, params, 60), null);
  assert.equal(P.predict(bundle, car, { ...params, rideHeight: -999 }, 250), null);
  assert.equal(P.predict(bundle, car, { ...params, carAhead: 'false' }, 250), null);
  const e = P.predict(bundle, car, params, 250);
  assert.ok(e && Number.isFinite(e.cd) && Number.isFinite(e.cdown));
  assert.deepEqual([e.error.cd, e.error.cdown], bundle.models[car].validation.mae);
}
const roadSchema = P.features(TEMPLATES.road.controls);
for (const shape of ['fastback', 'notchback', 'estate']) {
  const x = P.encode(roadSchema, { ...TEMPLATES.road.defaults, shape }, 250);
  assert.deepEqual(x.slice(0, 3), ['fastback', 'notchback', 'estate'].map(s => +(s === shape)));
}
assert.equal(P.predict(bundle, 'road', { ...TEMPLATES.road.defaults, shape: 'unknown' }, 250), null);
for (const car of ['ahmed', 'cylinder', 'airfoil', 'custom', '__proto__']) assert.equal(P.predict(bundle, car, {}, 250), null);
assert.equal(P.predict(null, 'f1', {}, 250), null);
assert.equal(P.predict({ schema: 1, models: { f1: {} } }, 'f1', {}, 250), null);

// Both learners recover a known relation, including negative targets and constant features.
const X = Array.from({ length: 40 }, (_, i) => [(i - 20) / 10, 1]);
const Y = X.map(([x]) => [2 * x + 3, -x - 2]);
for (const kind of ['ridge', 'network']) {
  const m = T.fit(X, Y, kind), prediction = P.evaluate(m, [0.7, 1]);
  assert.ok(Math.abs(prediction[0] - 4.4) < 0.15, `${kind} learns Cd`);
  assert.ok(Math.abs(prediction[1] + 2.7) < 0.15, `${kind} learns negative Cdown`);
}
const split = T.folds(40);
assert.deepEqual(split, T.folds(40));
assert.equal(new Set(split.flat()).size, 40);
assert.deepEqual(split.map(f => f.length), [8, 8, 8, 8, 8]);
// An extreme held-out label cannot change the predictions for its own fold.
const cv = T.crossValidate(X, Y, 'ridge', split), changed = Y.map(y => [...y]);
changed[split[0][0]][0] = 1e6;
const altered = T.crossValidate(X, changed, 'ridge', split);
for (const i of split[0]) assert.deepEqual(cv.predictions[i], altered.predictions[i]);
const manualMAE = [0, 1].map(t => cv.predictions.reduce((s, p, i) => s + Math.abs(p[t] - Y[i][t]), 0) / Y.length);
assert.deepEqual(cv.mae, manualMAE);
assert.throws(() => T.train(rows.slice(0, 3)), /at least 10/);
assert.throws(() => T.train(rows.map((r, i) => i ? r : { ...r, clamped: 1 })), /invalid/);
assert.throws(() => T.train(rows.map((r, i) => i ? r : { ...r, grid: '80x30' })), /invalid/);
assert.throws(() => T.train([...rows, rows[0]]), /duplicate/);

// CLI output matches the checked-in artifacts, is deterministic, and is a classic script.
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'aerolab-model-'));
try {
  const output = path.join(temp, 'model.json');
  const run = spawnSync(process.execPath, ['tools/train-model.js', '--output', output], { cwd: root, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const generated = JSON.parse(fs.readFileSync(output, 'utf8'));
  // Retraining must reproduce the checked-in model. Allow rounding-level differences only:
  // Math.tanh/exp may differ in the last bits between Node versions and CPUs (seen: 2.5e-15).
  const near = (a, b, where = 'model') => {
    if (typeof a === 'number' && typeof b === 'number') {
      assert.ok(Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b)), `${where}: ${a} vs ${b}`);
    } else if (a && typeof a === 'object') {
      assert.deepEqual(Object.keys(a).sort(), Object.keys(b || {}).sort(), where);
      for (const k of Object.keys(a)) near(a[k], b[k], `${where}.${k}`);
    } else assert.equal(a, b, where);
  };
  near(generated, bundle);
  const load = (file) => { const c = vm.createContext({}); vm.runInContext(fs.readFileSync(file, 'utf8'), c); return JSON.parse(JSON.stringify(c.DragModelData)); };
  // the browser copy (data/model-2d.js) holds exactly the checked-in JSON, and the tool writes both
  assert.deepEqual(load(path.join(root, 'data/model-2d.js')), bundle);
  near(load(path.join(temp, 'model.js')), bundle, 'model.js');
  const browser = vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(root, 'data/model-2d.js'), 'utf8'), browser);
  vm.runInContext(fs.readFileSync(path.join(root, 'js/drag-predictor.js'), 'utf8'), browser);
  assert.deepEqual(JSON.parse(JSON.stringify(browser.DragModelData)), bundle);
  for (const r of rows) {
    assert.deepEqual(JSON.parse(JSON.stringify(browser.DragPredictor.predict(browser.DragModelData, r.template, r.params, r.speed))), P.predict(bundle, r.template, r.params, r.speed));
  }
  for (const m of Object.values(bundle.models)) {
    const candidates = m.validation.candidates;
    assert.ok(candidates[m.kind].score <= candidates[m.kind === 'ridge' ? 'network' : 'ridge'].score);
    assert.equal(m.samples, 40);
  }
  const bad = spawnSync(process.execPath, ['tools/train-model.js', '--bad'], { cwd: root, encoding: 'utf8' });
  assert.notEqual(bad.status, 0);
  const help = spawnSync(process.execPath, ['tools/train-model.js', '--help'], { cwd: root, encoding: 'utf8' });
  assert.equal(help.status, 0);
} finally {
  for (const filename of fs.readdirSync(temp)) fs.unlinkSync(path.join(temp, filename));
  fs.rmdirSync(temp);
}

// Exercise the actual results-panel update without opening a browser or running the solver.
const app = fs.readFileSync(path.join(root, 'js/app.js'), 'utf8');
const panel = { hidden: true, textContent: '' };
const rig = { key: 'A', sim: {}, is3D: false, draw: new Uint8Array(4), since: 0, needsRebuild: false };
const rigB = { ...rig, key: 'B', since: 200 };
const state = { tpl: 'f1', speed: 250, angle: 0, moving: true, wind3d: false, compare: false };
let params = { ...TEMPLATES.f1.defaults };
let measured = { ready: true, cd: 1.23 };
const context = vm.createContext({ $: () => panel, S: state, active: () => state.compare ? [rig, rigB] : [rig], P: () => params,
  DragPredictor: P, DragModelData: bundle, settleSteps: () => 100, metrics: () => measured });
const fn = app.slice(app.indexOf('  function updateInstantEstimate()'), app.indexOf('  function updateResults()'));
vm.runInContext(fn, context);
const update = () => context.updateInstantEstimate();
update(); assert.equal(panel.hidden, false);
const expected = P.predict(bundle, 'f1', params, 250);
assert.equal(panel.textContent, `AI estimate (from 120 AeroLab runs): Cd ≈ ${expected.cd.toFixed(2)}, Cdown ≈ ${expected.cdown.toFixed(2)}, usually within ±${expected.error.cd.toFixed(2)} for Cd and ±${expected.error.cdown.toFixed(2)} for Cdown`);
assert.doesNotMatch(panel.textContent, /surrogate|held-out|confidence|grid/);
const first = panel.textContent;
rig.since = 100; update();
assert.equal(panel.textContent, `AI estimate was Cd ${expected.cd.toFixed(2)} · simulator: 1.23`);
measured.cd = 1.45; update(); assert.match(panel.textContent, /simulator: 1.45$/);
measured.ready = false; update(); assert.match(panel.textContent, /AI estimate \(from/);
measured.ready = true;
params.frontWing = 0; rig.needsRebuild = true; rig.since = 200; update();
assert.equal(panel.hidden, false); assert.notEqual(panel.textContent, first);
assert.match(panel.textContent, /AI estimate \(from/); // New setup must not compare against old forces.
rig.needsRebuild = false; update(); assert.match(panel.textContent, /AI estimate was Cd/);
for (const speed of [60, 79.9, 320.1, 340]) {
  state.speed = speed;
  for (const since of [0, 200]) {
    rig.since = since; update();
    assert.equal(panel.hidden, false); assert.equal(panel.textContent, 'AI estimate covers 80–320 km/h');
  }
}
rig.since = 0;
for (const speed of [80, 320, 250]) {
  state.speed = speed; update(); assert.match(panel.textContent, /AI estimate \(from/);
}
for (const speed of [250, 60]) {
  state.speed = speed;
  for (const [key, value] of [['wind3d', true], ['angle', 5], ['moving', false], ['tpl', 'custom'], ['tpl', 'ahmed']]) {
    const previous = state[key]; state[key] = value; update(); assert.equal(panel.hidden, true, key); assert.equal(panel.textContent, ''); state[key] = previous;
  }
  rig.draw[0] = 1; update(); assert.equal(panel.hidden, true); rig.draw[0] = 0;
}
state.speed = 250; state.compare = true; update();
assert.match(panel.textContent, /^A · AI estimate \(from/);
assert.match(panel.textContent, /\| B · AI estimate was Cd .*simulator: 1.45$/);
state.speed = 340; update();
assert.equal(panel.textContent, 'A · AI estimate covers 80–320 km/h | B · AI estimate covers 80–320 km/h');
// Predictor retains estimates after settling and never extrapolates for the coverage notice.
const request = { template: 'f1', params, speed: 250, angle: 0, moving: true, settling: false };
assert.ok(P.estimate(bundle, request).cd);
assert.deepEqual(P.estimate(bundle, { ...request, speed: 340 }), { message: 'AI estimate covers 80–320 km/h' });
assert.equal(P.estimate(bundle, { ...request, speed: NaN }), null);
assert.equal(P.estimate(null, { ...request, speed: 340 }), null);
assert.equal(P.estimate(bundle, { ...request, speed: 340, params: {} }), null);
// Input handlers request a fresh estimate even when animation/flow is paused.
assert.match(app, /function paramChanged\(\)[^\n]+updateInstantEstimate\(\)/);
assert.match(app, /const windChanged[^\n]+updateInstantEstimate\(\)/);
console.log('Prediction tests passed: features, learners, held-out validation, reproducible CLI, browser parity and panel lifecycle.');
