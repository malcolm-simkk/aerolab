/* Shared feature encoding and inference; no DOM or training dependencies. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.DragPredictor = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  function features(controls) {
    return controls.filter(c => c.key !== 'wheels').map(c => ({
      key: c.key, type: c.type,
      ...(c.type === 'choice' ? { values: c.options.map(o => o[0]) } :
        c.type === 'toggle' ? {} : { min: c.min, max: c.max }),
    })).concat({ key: 'speed', type: 'range', min: 80, max: 320 });
  }
  function encode(schema, params, speed) {
    if (!params || !Array.isArray(schema)) return null;
    const x = [];
    for (const f of schema) {
      let v = f.key === 'speed' ? speed : params[f.key];
      if (f.key === 'gap' && params.carAhead === false) { x.push(0); continue; }
      if (f.type === 'choice') {
        if (!f.values.includes(v)) return null;
        x.push(...f.values.map(value => +(value === v)));
      } else if (f.type === 'toggle') {
        if (typeof v !== 'boolean') return null;
        x.push(+v);
      } else {
        if (typeof v !== 'number' || !Number.isFinite(v) || v < f.min || v > f.max) return null;
        x.push(v);
      }
    }
    return x;
  }
  const dot = (a, b) => a.reduce((s, v, i) => s + v * b[i], 0);
  function evaluate(model, raw) {
    const x = raw.map((v, i) => (v - model.xMean[i]) / model.xScale[i]);
    const h = model.kind === 'ridge' ? x : model.w1.map((w, j) => Math.tanh(dot(w, x) + model.b1[j]));
    return model.w2.map((w, j) => (dot(w, h) + model.b2[j]) * model.yScale[j] + model.yMean[j]);
  }
  function predict(bundle, template, params, speed) {
    try {
      const model = bundle && bundle.schema === 1 && Object.prototype.hasOwnProperty.call(bundle.models, template) && bundle.models[template];
      if (!model) return null;
      const raw = encode(model.features, params, speed);
      if (!raw) return null;
      const y = evaluate(model, raw), error = model.validation.mae;
      if (!y.every(Number.isFinite) || !error.every(v => Number.isFinite(v) && v >= 0)) return null;
      return { cd: y[0], cdown: y[1], error: { cd: error[0], cdown: error[1] } };
    } catch { return null; }
  }
  // The dataset is a 2D, zero-angle, moving-road run without user-drawn geometry.
  function estimate(bundle, state) {
    if (state.is3D || state.angle !== 0 || !state.moving || state.drawn || !Number.isFinite(state.speed)) return null;
    // Validate the model/setup before offering speed guidance, including after settling.
    const speed = Math.max(80, Math.min(320, state.speed));
    const result = predict(bundle, state.template, state.params, speed);
    if (!result) return null;
    if (speed !== state.speed) return { message: 'AI estimate covers 80–320 km/h' };
    return { ...result, runs: Object.values(bundle.models).reduce((sum, model) => sum + model.samples, 0) };
  }
  return { features, encode, evaluate, predict, estimate };
});
