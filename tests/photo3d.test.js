// Checks for building a 3D car from pictures (js/photo3d.js). Run: node tests/photo3d.test.js
// A known car shape is drawn from six sides; the carved model must come back at the right
// size and shape, import like any mesh, and voxelise for the 3D tunnel.
'use strict';
const Photo3D = require('../js/photo3d.js');
const Mesh = require('../js/mesh.js');
const G = require('../js/geometry.js');
const V = require('../js/voxel.js');

let failures = 0;
const check = (ok, msg) => { console.log((ok ? 'PASS ' : 'FAIL ') + msg); if (!ok) failures++; };

// the "real" car: x from the nose 0..4.5, y up, z across (+z = its left); a bump sticks out
// of the right flank only (seen from the top and front), so mirror mistakes show
const L = 4.5, W = 1.8, H = 1.4;
function inCar(x, y, z) {
  if (x < 0 || x > L || y < 0 || y > H || Math.abs(z) > W / 2) return false;
  if (y >= 0.25 && y <= 0.85 && Math.abs(z) <= 0.8) return true;                        // body
  const t = (x - 1.3) / 2.0;                                                              // cabin, sloping screen
  if (t >= 0 && t <= 1 && y > 0.85 && y <= 0.85 + 0.55 * Math.min(1, t * 2.5) && Math.abs(z) <= 0.7) return true;
  for (const cx of [0.9, 3.6]) if ((x - cx) ** 2 + (y - 0.33) ** 2 <= 0.33 ** 2 && Math.abs(z) >= 0.6 && Math.abs(z) <= 0.9) return true;
  if (x >= 2.0 && x <= 2.4 && y >= 0.5 && y <= 0.7 && z <= -0.8) return true;          // bump, right flank only
  return false;
}
// draw a view as a mask; u, v follow Photo3D's conventions for each view
function render(view, pxLong = 360) {
  const span = { left: [L, H], right: [L, H], front: [W, H], rear: [W, H], top: [L, W], bottom: [L, W] }[view];
  const pad = 20, w = Math.round(pxLong * span[0] / L) + 2 * pad, h = Math.round(pxLong * span[1] / L) + 2 * pad;
  const m = { w, h, a: new Uint8Array(w * h) };
  for (let py = 0; py < h; py++) for (let px = 0; px < w; px++) {
    const u = (px - pad + 0.5) / (w - 2 * pad), v = (py - pad + 0.5) / (h - 2 * pad);
    if (u < 0 || u > 1 || v < 0 || v > 1) continue;
    let hit = false;
    for (let d = 0; d < 80 && !hit; d++) {
      const t = (d + 0.5) / 80;
      let x, y, z;
      if (view === 'left') { x = u * L; y = (1 - v) * H; z = (t - 0.5) * W; }
      else if (view === 'right') { x = (1 - u) * L; y = (1 - v) * H; z = (t - 0.5) * W; }
      else if (view === 'front') { x = t * L; y = (1 - v) * H; z = (u - 0.5) * W; }
      else if (view === 'rear') { x = t * L; y = (1 - v) * H; z = (0.5 - u) * W; }
      else if (view === 'top') { x = u * L; y = t * H; z = (v - 0.5) * W; }
      else { x = u * L; y = t * H; z = (0.5 - v) * W; }
      hit = inCar(x, y, z);
    }
    m.a[py * w + px] = hit ? 1 : 0;
  }
  return m;
}

const views = {};
for (const k of Photo3D.VIEWS) views[k] = { mask: render(k) };

// 1. six views: size and shape
const out = Photo3D.build(views, L, { cells: 120 });
const { dims, grid } = out;
check(Math.abs(dims.H - H) / H < 0.04 && Math.abs(dims.W - W) / W < 0.04, `size from proportions: ${dims.L} × ${dims.W.toFixed(2)} × ${dims.H.toFixed(2)} m (true 4.5 × 1.8 × 1.4)`);
function score(g) {
  let tp = 0, fp = 0, fn = 0;
  for (let k = 0; k < g.nz; k++) for (let j = 0; j < g.ny; j++) for (let i = 0; i < g.nx; i++) {
    const x = (i + 0.5) * g.s, y = (j + 0.5) * g.s, z = (k + 0.5 - g.nz / 2) * g.s;
    const truth = inCar(x * L / (g.nx * g.s), y * H / (g.ny * g.s), z * W / (g.nz * g.s));
    const got = g.occ[i + g.nx * (j + g.ny * k)] === 1;
    if (got && truth) tp++; else if (got) fp++; else if (truth) fn++;
  }
  return { recall: tp / (tp + fn), precision: tp / (tp + fp) };
}
const sc = score(grid);
check(sc.recall > 0.97 && sc.precision > 0.85, `carved shape: ${(sc.recall * 100).toFixed(1)}% of the car kept, ${(sc.precision * 100).toFixed(1)}% of the model is car`);
// the bump is on the right flank only: the carved model must have it there
{
  const g = grid, i = Math.floor(2.2 / L * g.nx), j = Math.floor(0.6 / H * g.ny);
  const kR = Math.floor((-0.88 / W + 0.5) * g.nz), kL = Math.floor((0.88 / W + 0.5) * g.nz);  // outside the 1% slack round the body
  check(g.occ[i + g.nx * (j + g.ny * kR)] === 1 && g.occ[i + g.nx * (j + g.ny * kL)] === 0, 'left and right are not mirrored (the bump stays on the right flank)');
}

// 2. fewer pictures still work: side + front + top
{
  const o = Photo3D.build({ left: views.left, front: views.front, top: views.top }, L, { cells: 100 });
  const s3 = score(o.grid);
  check(s3.recall > 0.97 && s3.precision > 0.8, `side + front + top only: ${(s3.recall * 100).toFixed(1)}% kept, ${(s3.precision * 100).toFixed(1)}% car`);
}
// a side photo taken the other way round, fixed with flip
{
  const m = views.left.mask, f = { w: m.w, h: m.h, a: new Uint8Array(m.a.length) };
  for (let y = 0; y < m.h; y++) for (let x = 0; x < m.w; x++) f.a[y * m.w + x] = m.a[y * m.w + (m.w - 1 - x)];
  const o = Photo3D.build({ left: { mask: f, flip: true }, front: views.front, top: views.top }, L, { cells: 100 });
  check(score(o.grid).recall > 0.97, 'a side picture with the nose on the right works once flipped');
}
check((() => { try { Photo3D.build({ front: views.front }, L); return false; } catch { return true; } })(), 'one picture alone is refused with a message');

// 3. the mesh imports like an STL and voxelises for the 3D tunnel
{
  const mesh = Mesh.prepare({ name: out.name, tris: out.tris });
  const i = mesh.info;
  check(i.lengthAxis === 'x' && i.upAxis === 'y' && Math.abs(i.lengthM - L) < 0.1, `mesh: ${i.count} triangles, ${i.lengthM.toFixed(2)} m long, length along ${i.lengthAxis}, up along ${i.upAxis}`);
  const tpl = Mesh.makeTemplate(mesh);
  G.TEMPLATES.custom = tpl;
  const sc3 = V.scene3D('custom', tpl, { ...tpl.defaults });
  const g = V.gridFor(sc3.pos, sc3.span, 40);
  const cells = V.voxelize(sc3.pos, sc3.part, g);
  const box = V.measure(cells, g);
  const frontal = box.area * g.s * g.s;
  check(frontal > 1.6 && frontal < 2.6, `voxelised for 3D wind: frontal area ${frontal.toFixed(2)} m² (true shape ≈ 2.1 m²)`);
  const prims = tpl.build(tpl.defaults);
  check(Array.isArray(prims) && prims.length > 0, '2D side profile builds from the photo model');
}

// 4. plain-background cutout: off-white paper, sensor noise, a thin grid line, a dark car
{
  const w = 320, h = 140, data = new Uint8ClampedArray(w * h * 4), truth = new Uint8Array(w * h);
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const p = (y * w + x) * 4, n = (rnd() - 0.5) * 12;
    const car = (x > 40 && x < 280 && y > 60 && y < 110) || (x > 110 && x < 220 && y > 35 && y <= 60) || ((x - 90) ** 2 + (y - 110) ** 2 < 300) || ((x - 235) ** 2 + (y - 110) ** 2 < 300);
    truth[y * w + x] = car ? 1 : 0;
    const c = car ? [60 + n, 64 + n, 70 + n] : x === 20 || y === 20 ? [200, 200, 205] : [236 + n, 236 + n, 240 + n];
    data.set([c[0], c[1], c[2], 255], p);
  }
  const { mask, plainness } = Photo3D.plainCutout({ width: w, height: h, data });
  let inter = 0, uni = 0;
  for (let i = 0; i < w * h; i++) { if (mask.a[i] && truth[i]) inter++; if (mask.a[i] || truth[i]) uni++; }
  check(inter / uni > 0.95 && plainness > 0.9, `plain cutout: ${(inter / uni * 100).toFixed(1)}% overlap with the true outline, edge plainness ${(plainness * 100).toFixed(0)}%`);
}

// Multiple views on one blueprint: count large components before keeping one.
{
  const width = 200, height = 100;
  const image = (rects) => {
    const data = new Uint8ClampedArray(width * height * 4).fill(255);
    for (const [x0, y0, w, h] of rects) for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) {
      const i = (y * width + x) * 4;
      data[i] = data[i + 1] = data[i + 2] = 30;
    }
    return { width, height, data };
  };
  const big = [10, 10, 40, 25], medium = [70, 10, 20, 20], small = [110, 10, 10, 10];
  const result = Photo3D.plainCutout(image([big, medium, small]));
  check(result.largeBlobCount === 2, 'blueprint counts both large shapes, ignoring a component below 15%');
  const box = Photo3D.bbox(result.mask);
  check(box.x0 === 10 && box.x1 === 49 && box.y0 === 10 && box.y1 === 34,
    'multi-shape cutout still keeps only the largest silhouette');
  check(Photo3D.plainCutout(image([big])).largeBlobCount === 1, 'single-view cutout reports one large blob');
  check(Photo3D.plainCutout(image([])).largeBlobCount === 0, 'empty picture reports no large blobs');
  // Opening removes four corner pixels per rectangle: 996 for the largest,
  // 146 just below 15%, and 156 just above it.
  check(Photo3D.plainCutout(image([big, [70, 10, 10, 15]])).largeBlobCount === 1 &&
    Photo3D.plainCutout(image([big, [70, 10, 10, 16]])).largeBlobCount === 2,
    'large-blob threshold distinguishes shapes just below and above 15%');
}

// 5. binary STL export: round-trip the actual reconstructed model without changing
// coordinates, scale, triangle order or winding; also inspect fields the parser skips.
{
  const buffer = Photo3D.toSTL(out.tris), dv = new DataView(buffer);
  const back = Mesh.parseSTL(buffer), count = out.tris.length / 9;
  check(buffer instanceof ArrayBuffer && buffer.byteLength === 84 + count * 50 && dv.getUint32(80, true) === count,
    'binary STL has an 80-byte header, little-endian triangle count and 50-byte records');
  check(back.length === out.tris.length && back.every((v, i) => v === out.tris[i]),
    'STL round-trip preserves every model coordinate, triangle and winding in metres');
  const info = Mesh.prepare({ name: 'Round-trip STL', tris: back }).info;
  check(info.upAxis === 'y' && Math.abs(info.lengthM - L) < 0.1, 'exported STL imports at the original size and orientation');
  let normalsOK = true, attributesOK = true;
  for (let t = 0; t < count; t++) {
    const offset = 84 + t * 50;
    const n = [0, 4, 8].map(k => dv.getFloat32(offset + k, true));
    const length = Math.hypot(...n);
    if (!n.every(Number.isFinite) || !(length === 0 || Math.abs(length - 1) < 1e-6)) normalsOK = false;
    if (dv.getUint16(offset + 48, true) !== 0) attributesOK = false;
  }
  check(normalsOK && attributesOK, 'STL normals are finite unit vectors (or zero for degenerates), with no attributes');
  const triangle = new Float32Array([0, 0, 0, 2, 0, 0, 0, 3, 0]);
  const normal = new DataView(Photo3D.toSTL(triangle));
  check(normal.getFloat32(84, true) === 0 && normal.getFloat32(88, true) === 0 && normal.getFloat32(92, true) === 1,
    'STL normal follows the triangle winding');
  const degenerate = new DataView(Photo3D.toSTL(new Float32Array(9)));
  check([84, 88, 92].every(i => degenerate.getFloat32(i, true) === 0), 'degenerate STL triangle has a zero normal');
  const invalid = [[], [1, 2, 3], [NaN, ...Array(8).fill(0)], [Infinity, ...Array(8).fill(0)], [1e40, ...Array(8).fill(0)]];
  check(invalid.every(tris => { try { Photo3D.toSTL(tris); return false; } catch { return true; } }),
    'STL export rejects incomplete triangles and non-finite or overflowing coordinates');
}

console.log(failures ? `\n${failures} check(s) failed` : '\nall photo-to-3D checks passed');
process.exit(failures ? 1 : 0);
