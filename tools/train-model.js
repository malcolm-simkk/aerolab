#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { TEMPLATES } = require('../js/geometry.js');
const Predictor = require('../js/drag-predictor.js');
const CARS = ['f1', 'supercar', 'road'];
const CANDIDATES = ['ridge', 'network'];
function random(seed) {
  return () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
}
function folds(n, seed = 42) {
  const indices = Array.from({ length: n }, (_, i) => i), rng = random(seed);
  for (let i = n - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [indices[i], indices[j]] = [indices[j], indices[i]]; }
  return Array.from({ length: 5 }, (_, f) => indices.filter((_, i) => i % 5 === f));
}
function stats(rows) {
  const mean = rows[0].map((_, j) => rows.reduce((s, x) => s + x[j], 0) / rows.length);
  const scale = mean.map((m, j) => Math.sqrt(rows.reduce((s, x) => s + (x[j] - m) ** 2, 0) / rows.length) || 1);
  return { mean, scale };
}
function solve(a, b) {
  const m = a.map((row, i) => [...row, b[i]]), n = b.length;
  for (let k = 0; k < n; k++) {
    let p = k;
    for (let i = k + 1; i < n; i++) if (Math.abs(m[i][k]) > Math.abs(m[p][k])) p = i;
    [m[p], m[k]] = [m[k], m[p]];
    if (Math.abs(m[k][k]) < 1e-12) throw Error('Singular ridge system');
    const d = m[k][k];
    for (let j = k; j <= n; j++) m[k][j] /= d;
    for (let i = 0; i < n; i++) if (i !== k) {
      const v = m[i][k]; for (let j = k; j <= n; j++) m[i][j] -= v * m[k][j];
    }
  }
  return m.map(row => row[n]);
}
function fit(X, Y, kind) {
  const xs = stats(X), ys = stats(Y);
  const x = X.map(row => row.map((v, j) => (v - xs.mean[j]) / xs.scale[j]));
  const y = Y.map(row => row.map((v, j) => (v - ys.mean[j]) / ys.scale[j]));
  const d = x[0].length, n = x.length;
  const model = { kind, xMean: xs.mean, xScale: xs.scale, yMean: ys.mean, yScale: ys.scale };
  if (kind === 'ridge') {
    // Centred inputs/targets leave the intercept unpenalised. Fixed lambda = 1.
    const a = Array.from({ length: d }, (_, j) => Array.from({ length: d }, (_, k) =>
      x.reduce((s, row) => s + row[j] * row[k], 0) + (j === k ? 1 : 0)));
    model.w2 = [0, 1].map(t => solve(a, Array.from({ length: d }, (_, j) => x.reduce((s, row, i) => s + row[j] * y[i][t], 0))));
    model.b2 = [0, 0];
    return model;
  }
  if (kind !== 'network') throw Error('Unknown model kind');
  // Eight tanh hidden units, linear outputs, full-batch Adam; fixed settings, no validation tuning.
  const h = 8, rng = random(17);
  model.w1 = Array.from({ length: h }, () => Array.from({ length: d }, () => (rng() * 2 - 1) / Math.sqrt(d)));
  model.b1 = Array(h).fill(0);
  model.w2 = Array.from({ length: 2 }, () => Array.from({ length: h }, () => (rng() * 2 - 1) / Math.sqrt(h)));
  model.b2 = [0, 0];
  const arrays = [...model.w1, model.b1, ...model.w2, model.b2];
  const m = arrays.map(a => a.map(() => 0)), v = arrays.map(a => a.map(() => 0));
  for (let epoch = 1; epoch <= 600; epoch++) {
    const g = arrays.map(a => a.map(() => 0));
    for (let i = 0; i < n; i++) {
      const z = model.w1.map((w, j) => Math.tanh(w.reduce((s, a, k) => s + a * x[i][k], model.b1[j])));
      const err = model.w2.map((w, t) => (w.reduce((s, a, j) => s + a * z[j], model.b2[t]) - y[i][t]) / n);
      for (let t = 0; t < 2; t++) {
        g[h + 3][t] += err[t];
        for (let j = 0; j < h; j++) g[h + 1 + t][j] += err[t] * z[j];
      }
      for (let j = 0; j < h; j++) {
        const dz = (err[0] * model.w2[0][j] + err[1] * model.w2[1][j]) * (1 - z[j] ** 2);
        g[h][j] += dz;
        for (let k = 0; k < d; k++) g[j][k] += dz * x[i][k];
      }
    }
    arrays.forEach((a, j) => a.forEach((w, k) => {
      const grad = g[j][k] + (j === h || j === h + 3 ? 0 : 0.01 * w);
      m[j][k] = 0.9 * m[j][k] + 0.1 * grad; v[j][k] = 0.999 * v[j][k] + 0.001 * grad ** 2;
      a[k] -= 0.01 * (m[j][k] / (1 - 0.9 ** epoch)) / (Math.sqrt(v[j][k] / (1 - 0.999 ** epoch)) + 1e-8);
    }));
  }
  return model;
}
function crossValidate(X, Y, kind, split = folds(X.length)) {
  const predictions = Array(X.length), normalizedErrors = [0, 0];
  for (const held of split) {
    const train = X.map((_, i) => i).filter(i => !held.includes(i));
    const model = fit(train.map(i => X[i]), train.map(i => Y[i]), kind);
    for (const i of held) {
      predictions[i] = Predictor.evaluate(model, X[i]);
      for (let t = 0; t < 2; t++) normalizedErrors[t] += Math.abs(predictions[i][t] - Y[i][t]) / model.yScale[t];
    }
  }
  const mae = [0, 1].map(t => predictions.reduce((s, p, i) => s + Math.abs(p[t] - Y[i][t]), 0) / X.length);
  const rmse = [0, 1].map(t => Math.sqrt(predictions.reduce((s, p, i) => s + (p[t] - Y[i][t]) ** 2, 0) / X.length));
  return { mae, rmse, score: (normalizedErrors[0] + normalizedErrors[1]) / (2 * X.length), predictions };
}
function train(rows) {
  const models = {};
  for (const car of CARS) {
    const schema = Predictor.features(TEMPLATES[car].controls);
    const data = rows.filter(r => r.template === car);
    if (data.length < 10) throw Error(`${car}: need at least 10 valid cases for five folds`);
    const X = [], Y = [], seen = new Set();
    for (const r of data) {
      const x = Predictor.encode(schema, r.params, r.speed);
      if (!x || r.ok !== true || r.clamped !== 0 || ![r.cd, r.cdown].every(Number.isFinite) || (!/^\d+x120$/.test(r.grid) || parseInt(r.grid, 10) < 320)) throw Error(`${car}: invalid or incompatible training row`);
      const key = JSON.stringify(x);
      if (seen.has(key)) throw Error(`${car}: duplicate features would leak between folds`);
      seen.add(key); X.push(x); Y.push([r.cd, r.cdown]);
    }
    const split = folds(X.length);
    const scores = Object.fromEntries(CANDIDATES.map(kind => [kind, crossValidate(X, Y, kind, split)]));
    const winner = scores.ridge.score <= scores.network.score ? 'ridge' : 'network';
    const { predictions, ...validation } = scores[winner];
    models[car] = { ...fit(X, Y, winner), features: schema, samples: X.length, validation: {
      ...validation, folds: split, method: '5-fold out-of-fold; also used for model selection',
      candidates: Object.fromEntries(CANDIDATES.map(k => [k, { mae: scores[k].mae, rmse: scores[k].rmse, score: scores[k].score }])),
    } };
  }
  return { schema: 1, targets: ['cd', 'cdown'], conditions: { grid: 320, angle: 0, movingRoad: true, speed: [80, 320] }, models };
}
function main(args) {
  let input = path.join(__dirname, '../data/dataset-2d.jsonl'), output = path.join(__dirname, '../data/model-2d.json');
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--help') { console.log('node tools/train-model.js [--input FILE.jsonl] [--output FILE.json]\nAlso writes a .js companion for offline browser use.'); return; }
    if (!['--input', '--output'].includes(args[i]) || !args[i + 1] || args[i + 1].startsWith('--')) throw Error('Expected --input FILE or --output FILE');
    const flag = args[i++]; if (flag === '--input') input = path.resolve(args[i]); else output = path.resolve(args[i]);
  }
  if (!output.endsWith('.json')) throw Error('Output must end in .json');
  const source = fs.readFileSync(input, 'utf8');
  const rows = source.trim().split(/\r?\n/).map((line, i) => { try { return JSON.parse(line); } catch { throw Error(`Invalid JSON on line ${i + 1}`); } });
  const bundle = train(rows);
  bundle.datasetSHA256 = crypto.createHash('sha256').update(source.replace(/\r\n/g, '\n')).digest('hex');
  const json = JSON.stringify(bundle, null, 2);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, json + '\n');
  fs.writeFileSync(output.replace(/\.json$/, '.js'), '// Generated by tools/train-model.js; do not edit.\nglobalThis.DragModelData = ' + json + ';\n');
  for (const [car, m] of Object.entries(bundle.models)) console.log(`${car}: ${m.kind}, ${m.samples} cases, held-out MAE Cd ${m.validation.mae[0].toFixed(4)}, Cdown ${m.validation.mae[1].toFixed(4)}`);
}
if (require.main === module) { try { main(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exitCode = 1; } }
module.exports = { folds, fit, crossValidate, train, main };

