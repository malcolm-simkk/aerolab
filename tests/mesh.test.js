// Checks for 3D-model import (phase 4). Run: node tests/mesh.test.js
'use strict';
const G = require('../js/geometry.js');
const Mesh = require('../js/mesh.js');
const LBM = require('../js/lbm.js');

let failures = 0;
const check = (ok, msg) => { console.log((ok ? 'PASS ' : 'FAIL ') + msg); if (!ok) failures++; };

// --- a box 4 × 1.8 × 1.2 m, written three ways ---
const B = [[0, -0.9, 0.2], [4, -0.9, 0.2], [4, 0.9, 0.2], [0, 0.9, 0.2], [0, -0.9, 1.4], [4, -0.9, 1.4], [4, 0.9, 1.4], [0, 0.9, 1.4]];
const F = [[0, 1, 2], [0, 2, 3], [4, 6, 5], [4, 7, 6], [0, 4, 5], [0, 5, 1], [1, 5, 6], [1, 6, 2], [2, 6, 7], [2, 7, 3], [3, 7, 4], [3, 4, 0]];
const flat = F.flatMap((f) => f.flatMap((i) => B[i]));

function binarySTL(tris) {
  const n = tris.length / 9, buf = Buffer.alloc(84 + n * 50);
  buf.writeUInt32LE(n, 80);
  for (let t = 0; t < n; t++) for (let k = 0; k < 9; k++) buf.writeFloatLE(tris[t * 9 + k], 84 + t * 50 + 12 + k * 4);
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length);
}
const asciiSTL = 'solid box\n' + F.map((f) => 'facet normal 0 0 0\nouter loop\n' + f.map((i) => `vertex ${B[i].join(' ')}`).join('\n') + '\nendloop\nendfacet').join('\n') + '\nendsolid';
const obj = B.map((v) => `v ${v.join(' ')}`).join('\n') + '\n' + F.map((f) => `f ${f.map((i) => i + 1).join(' ')}`).join('\n');
function glb() {
  // positions + uint16 indices, one node translated by +1 m along z
  const pos = Buffer.alloc(B.length * 12); B.forEach((v, i) => v.forEach((c, k) => pos.writeFloatLE(c, i * 12 + k * 4)));
  const idx = Buffer.alloc(F.length * 6); F.flat().forEach((v, i) => idx.writeUInt16LE(v, i * 2));
  const bin = Buffer.concat([pos, idx]);
  const json = Buffer.from(JSON.stringify({
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0, translation: [0, 0, 1] }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    buffers: [{ byteLength: bin.length }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: pos.length }, { buffer: 0, byteOffset: pos.length, byteLength: idx.length }],
    accessors: [{ bufferView: 0, componentType: 5126, count: B.length, type: 'VEC3' }, { bufferView: 1, componentType: 5123, count: F.length * 3, type: 'SCALAR' }],
  }));
  const pad = (b, c) => Buffer.concat([b, Buffer.alloc((4 - (b.length % 4)) % 4, c)]);
  const j = pad(json, 0x20), bn = pad(bin, 0);
  const head = Buffer.alloc(12); head.writeUInt32LE(0x46546c67, 0); head.writeUInt32LE(2, 4); head.writeUInt32LE(12 + 8 + j.length + 8 + bn.length, 8);
  const ch = (len, type) => { const h = Buffer.alloc(8); h.writeUInt32LE(len, 0); h.writeUInt32LE(type, 4); return h; };
  const all = Buffer.concat([head, ch(j.length, 0x4e4f534a), j, ch(bn.length, 0x004e4942), bn]);
  return all.buffer.slice(all.byteOffset, all.byteOffset + all.length);
}

const close = (a, b) => Math.abs(a - b) < 1e-5;
const s1 = Mesh.parseFile('box.stl', binarySTL(flat));
check(s1.tris.length === 108 && close(s1.tris[3], B[F[0][1]][0]), 'binary STL: 12 triangles read');
const s2 = Mesh.parseFile('box.stl', new TextEncoder().encode(asciiSTL).buffer);
check(s2.tris.length === 108, 'ASCII STL: 12 triangles read');
const s3 = Mesh.parseFile('box.obj', new TextEncoder().encode(obj).buffer);
check(s3.tris.length === 108, 'OBJ: 12 triangles read');
const s4 = Mesh.parseFile('box.glb', glb());
const i4 = Mesh.analyse(s4.tris);
check(s4.tris.length === 108 && close(i4.min[2], 1.2) && close(i4.max[2], 2.4), 'GLB: triangles read and node translation applied');

const info = Mesh.analyse(s1.tris);
check(info.lengthAxis === 'x' && info.upAxis === 'z' && close(info.lengthM, 4), 'axes detected: length along x, up along z, 4 m long');
const mm = Mesh.analyse(s1.tris.map((v) => v * 1000));
check(close(mm.lengthM, 4), 'millimetre models are recognised (4000 → 4 m)');

// --- profiles of the box: slice and outline should both be the 4 × 1.2 rectangle ---
const tpl = Mesh.makeTemplate(Mesh.prepare({ name: 'Box', tris: s1.tris }));
for (const prof of ['slice', 'silhouette']) {
  const p = { ...tpl.defaults, profile: prof };
  const { pl, prims } = G.scene(tpl, p, 320, 120);
  const { cells, bbox } = G.rasterize(prims, pl);
  const w = (bbox.x1 - bbox.x0 + 1) * pl.s, h = (bbox.y1 - bbox.y0 + 1) * pl.s;
  let n = 0; for (const c of cells) if (c === 2) n++;
  const fill = n / ((bbox.x1 - bbox.x0 + 1) * (bbox.y1 - bbox.y0 + 1));
  check(Math.abs(w - 4) < 0.1 && Math.abs(h - 1.2) < 0.1 && fill > 0.97, `${prof}: box profile is a solid 4 × 1.2 m rectangle (${w.toFixed(2)} × ${h.toFixed(2)}, ${(fill * 100).toFixed(0)}% filled)`);
}

// --- the generated sample car: the outline includes wheels, the centre slice does not ---
const outline = G.TEMPLATES.road.build({ ...G.TEMPLATES.road.defaults, wheels: false }).find((pr) => pr.kind === 'poly').pts;
const car = Mesh.prepare(Mesh.sampleCar(outline));
const ct = Mesh.makeTemplate(car);
const area = (prof) => { const { pl, prims } = G.scene(ct, { ...ct.defaults, profile: prof }, 320, 120); let n = 0; for (const c of G.rasterize(prims, pl).cells) if (c === 2) n++; return n; };
const aSlice = area('slice'), aOut = area('silhouette');
check(car.info.lengthAxis === 'x' && car.info.upAxis === 'z', 'sample car orientation detected');
check(aOut > aSlice * 1.01, `sample car: full outline (${aOut} cells) is larger than the centre slice (${aSlice}) because of the wheels`);
const flipped = G.scene(ct, { ...ct.defaults, flip: true }, 320, 120);
check(G.rasterize(flipped.prims, flipped.pl).bbox !== null, 'flip front/back still gives a shape');

// --- the sample car runs in the tunnel ---
{
  const { pl, prims } = G.scene(ct, ct.defaults, 320, 120);
  const { cells, bbox } = G.rasterize(prims, pl);
  const sim = new LBM(pl.nx, 120);
  sim.setCells(cells); sim.setInlet(0.1, 0); sim.reset();
  sim.step(1500); sim.readForces(); sim.step(1500);
  const F = sim.readForces(), cd = F.fx[2] / (0.005 * (bbox.y1 - bbox.y0 + 1));
  console.log(`  sample car (centre slice) Cd ${cd.toFixed(3)}`);
  check(!sim.unstable && sim.clamped === 0 && cd > 0, 'sample car runs stably with positive drag');
}

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
