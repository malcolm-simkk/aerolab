/* AeroLab — shareable setup codes. No DOM or app-state dependencies.
 * encodeSetup({tpl, speed, angle, moving, A, B?, wind?, yaw?})
 * decodeSetup(code) returns that data (B is null when absent), or null for bad codes.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./geometry.js'));
  else root.SetupCode = factory(root.Geometry);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (Geometry) {
  'use strict';
  const { TEMPLATES } = Geometry;

  // Format (letters, digits and hyphens only, so it fits in a #link):
  //   <model>-<speed>-<angle>-<road 0/1>-a-<setup A values…>[-b-<setup B values…>][-w-<crosswind°>]
  // A trailing "w" means the 3D wind tunnel (never together with B: no Compare A/B in 3D).
  // Values follow the template's control order; toggles 0/1, choices by index,
  // fractional sliders ×100, negative numbers with an "n" prefix.
  const num = (v) => (v < 0 ? `n${-v}` : String(v));
  const unnum = (x) => {
    if (!/^n?\d+$/.test(x || '')) throw new Error('bad');
    const v = x[0] === 'n' ? -Number(x.slice(1)) : Number(x);
    if (!Number.isSafeInteger(v)) throw new Error('bad');
    return v;
  };
  function encodeSetup(setup) {
    const tpl = TEMPLATES[setup.tpl];
    const vals = (key) => tpl.controls.map((c) => {
      const v = setup[key][c.key];
      if (c.type === 'toggle') return v ? 1 : 0;
      if (c.type === 'choice') return Math.max(0, c.options.findIndex((o) => o[0] === v));
      return num(Math.round(c.step < 1 ? v * 100 : v));
    }).join('-');
    return [setup.tpl, num(setup.speed), num(setup.angle), setup.moving ? 1 : 0, 'a', vals('A')].concat((setup.B && !setup.wind) ? ['b', vals('B')] : [], setup.wind ? ['w', num(setup.yaw)] : []).join('-');
  }
  function decodeSetup(code) {
    try {
      const t = String(code).trim().replace(/^#/, '').split('-');
      const id = t[0];
      if (!Object.prototype.hasOwnProperty.call(TEMPLATES, id) || t[4] !== 'a' || !['0', '1'].includes(t[3])) return null;
      const tpl = TEMPLATES[id];
      const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
      let i = 5;
      const read = () => {
        const out = { ...tpl.defaults };
        for (const c of tpl.controls) {
          const x = t[i++];
          if (c.type === 'toggle') { if (x !== '0' && x !== '1') throw new Error('bad'); out[c.key] = x === '1'; }
          else if (c.type === 'choice') { const o = c.options[unnum(x)]; if (!o) throw new Error('bad'); out[c.key] = o[0]; }
          else { const v = unnum(x); out[c.key] = clamp(c.step < 1 ? v / 100 : v, c.min, c.max); }
        }
        return out;
      };
      const A = read();
      let B = null;
      if (t[i] === 'b') { i++; B = read(); }
      let wind = false, yaw = 0;
      if (t[i] === 'w') { if (B) return null; wind = true; yaw = clamp(unnum(t[i + 1]), -20, 20); i += 2; }
      if (i !== t.length) return null;
      return { tpl: id, speed: clamp(Math.round(unnum(t[1]) / 10) * 10, 60, 340), angle: clamp(unnum(t[2]), -10, 10), moving: t[3] === '1', A, B: wind ? null : B, wind, yaw };
    } catch { return null; }
  }
  return { encodeSetup, decodeSetup };
});
