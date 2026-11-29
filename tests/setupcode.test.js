// Share-code checks: node tests/setupcode.test.js (also included in npm test).
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { TEMPLATES } = require('../js/geometry.js');
const { encodeSetup, decodeSetup } = require('../js/setupcode.js');
const setup = (tpl, A = TEMPLATES[tpl].defaults, extra = {}) => ({
  tpl, speed: 250, angle: 0, moving: true, A: { ...A }, B: null, wind: false, yaw: 0, ...extra,
});
function roundTrip(s) {
  const before = JSON.stringify(s);
  const code = encodeSetup(s);
  assert.match(code, /^[a-zA-Z0-9-]+$/);
  assert.deepEqual(decodeSetup(code), s, code);
  assert.equal(JSON.stringify(s), before, 'encoding must not mutate input');
  return code;
}
for (const [id, tpl] of Object.entries(TEMPLATES)) {
  roundTrip(setup(id));
  // Every control at each endpoint exercises both toggle values and numeric limits.
  for (const high of [false, true]) {
    const A = { ...tpl.defaults };
    for (const c of tpl.controls) A[c.key] = c.type === 'toggle' ? high
      : c.type === 'choice' ? c.options[high ? c.options.length - 1 : 0][0]
      : high ? c.max : c.min;
    roundTrip(setup(id, A, { speed: high ? 340 : 60, angle: high ? 10 : -10, moving: high }));
    const compare = setup(id, tpl.defaults, { B: A });
    assert.ok(roundTrip(compare).includes('-b-'));
  }
  for (const c of tpl.controls.filter(c => c.type === 'choice')) {
    for (const [value] of c.options) roundTrip(setup(id, { ...tpl.defaults, [c.key]: value }));
  }
  for (const yaw of [-20, -7, 0, 13, 20]) {
    assert.ok(roundTrip(setup(id, tpl.defaults, { wind: true, yaw })).endsWith(`-w-${yaw < 0 ? 'n' + -yaw : yaw}`));
  }
  console.log(`PASS ${id}: defaults, controls, Compare A/B and 3D wind`);
}
const fractional = setup('f1', { ...TEMPLATES.f1.defaults, noseHeight: -30, gap: 0.35, carAhead: true }, { angle: -4 });
assert.ok(roundTrip(fractional).includes('-n30-'));
const code = encodeSetup(setup('f1'));
assert.deepEqual(decodeSetup(`  #${code}  `), setup('f1'));
// Fixed pre-extraction code protects the published wire format, not just encoder/decoder agreement.
const legacy = 'f1-250-n4-1-a-50-n30-10-12-14-22-0-0-17-1-1-35';
assert.equal(encodeSetup(fractional), legacy);
assert.deepEqual(decodeSetup(legacy), fractional);
const windWithB = encodeSetup(setup('f1', undefined, { wind: true, yaw: -5, B: TEMPLATES.f1.defaults }));
assert.ok(!windWithB.includes('-b-'));
assert.equal(decodeSetup(windWithB).B, null);
// Keep the established clamping/rounding of syntactically valid numeric values.
const clamped = decodeSetup(code.replace('-250-0-', '-999-n99-'));
assert.equal(clamped.speed, 340);
assert.equal(clamped.angle, -10);
assert.equal(decodeSetup(code + '-w-99').yaw, 20);
assert.equal(decodeSetup(code.replace('-250-', '-254-')).speed, 250);
const tokens = code.split('-');
const change = (index, value) => tokens.map((t, i) => i === index ? value : t).join('-');
const bad = [null, undefined, 123, {}, [], '', '#', 'unknown-250-0-1-a-1',
  '__proto__-250-0-1-a-1', 'constructor-250-0-1-a-1',
  code.slice(0, code.lastIndexOf('-')), code + '-junk', code + '-', code + '-b',
  code + '-w', code + '-w-nope', code + '-w-0-extra', code + '-w-0-w-1',
  encodeSetup(setup('f1', undefined, { B: TEMPLATES.f1.defaults })) + '-w-0',
  change(1, 'Infinity'), change(1, '9'.repeat(400)), change(1, '250.5'), change(1, 'n'),
  change(2, 'NaN'), change(3, '2'), change(3, ''), change(4, 'z'), change(5, ''),
  change(11, '2'), change(11, 'true'),
  'road-250-0-1-a-99-150-8-1-0-50',
  { toString() { throw new Error('untrusted input'); } },
];
for (const value of bad) {
  assert.doesNotThrow(() => assert.equal(decodeSetup(value), null));
}
console.log('PASS legacy format, negative/fractional values, clamping and malformed codes');
// Exercise classic-script loading without Node globals, in the same order as index.html.
const context = vm.createContext({});
for (const file of ['geometry.js', 'setupcode.js']) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../js', file), 'utf8'), context);
}
assert.equal(context.SetupCode.encodeSetup(fractional), legacy);
assert.equal(JSON.stringify(context.SetupCode.decodeSetup(legacy)), JSON.stringify(fractional));
const html = fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8');
assert.ok(html.indexOf('js/geometry.js?') < html.indexOf('js/setupcode.js?'));
assert.ok(html.indexOf('js/setupcode.js?') < html.indexOf('js/app.js?'));
console.log('PASS browser global and script loading order');
