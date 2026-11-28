/*
 * AeroLab — importing 3D models (phase 4).
 *
 * parseFile() reads .stl (binary or ASCII), .obj and .glb into one flat list of
 * triangles (Float32Array, 9 numbers per triangle). makeTemplate() turns that into a
 * tunnel template whose side profile is either
 *   - a centre slice: where a vertical plane along the car cuts the surface (default;
 *     closest to what a 2D simulation means, and wheels at the sides drop out), or
 *   - the full side silhouette: everything you would see from the side.
 * Works in the browser (window.Mesh) and in Node (module.exports) for tests.
 */
(function (root) {
  'use strict';

  const AXES = ['x', 'y', 'z'];
  const MAX_TRIS = 3e6;

  // ---------- parsers ----------
  function parseSTL(buf) {
    const dv = new DataView(buf);
    if (buf.byteLength >= 84) {
      const n = dv.getUint32(80, true);
      if (84 + n * 50 === buf.byteLength) {
        if (n > MAX_TRIS) throw new Error(`The model has ${n.toLocaleString('en')} triangles; the limit is ${MAX_TRIS.toLocaleString('en')}.`);
        const out = new Float32Array(n * 9);
        for (let t = 0; t < n; t++) {
          const o = 84 + t * 50 + 12; // skip the normal
          for (let k = 0; k < 9; k++) out[t * 9 + k] = dv.getFloat32(o + k * 4, true);
        }
        return out;
      }
    }
    // ASCII: every "vertex x y z" line, three per facet
    const text = new TextDecoder().decode(buf);
    const nums = [];
    const re = /vertex\s+([-+\d.eE]+)\s+([-+\d.eE]+)\s+([-+\d.eE]+)/g;
    let m;
    while ((m = re.exec(text))) nums.push(+m[1], +m[2], +m[3]);
    if (!nums.length) throw new Error('This STL file has no triangles.');
    return Float32Array.from(nums.slice(0, nums.length - (nums.length % 9)));
  }

  function parseOBJ(text) {
    const v = [], out = [];
    for (const raw of text.split('\n')) {
      const line = raw.trim();
      if (line.startsWith('v ')) {
        const p = line.split(/\s+/);
        v.push([+p[1], +p[2], +p[3]]);
      } else if (line.startsWith('f ')) {
        const idx = line.split(/\s+/).slice(1).map((s) => {
          const i = parseInt(s.split('/')[0], 10);
          return i < 0 ? v.length + i : i - 1;
        });
        for (let k = 1; k + 1 < idx.length; k++) {
          for (const i of [idx[0], idx[k], idx[k + 1]]) {
            const p = v[i];
            if (!p) throw new Error('The OBJ file points at a vertex that does not exist.');
            out.push(p[0], p[1], p[2]);
          }
        }
      }
    }
    if (!out.length) throw new Error('This OBJ file has no faces.');
    return Float32Array.from(out);
  }

  // 4×4 column-major matrices, as glTF stores them
  const ident = () => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  function mul(a, b) {
    const o = new Array(16).fill(0);
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
    return o;
  }
  function trs(n) {
    if (n.matrix) return n.matrix.slice();
    const [tx, ty, tz] = n.translation || [0, 0, 0];
    const [x, y, z, w] = n.rotation || [0, 0, 0, 1];
    const [sx, sy, sz] = n.scale || [1, 1, 1];
    return [
      (1 - 2 * (y * y + z * z)) * sx, 2 * (x * y + z * w) * sx, 2 * (x * z - y * w) * sx, 0,
      2 * (x * y - z * w) * sy, (1 - 2 * (x * x + z * z)) * sy, 2 * (y * z + x * w) * sy, 0,
      2 * (x * z + y * w) * sz, 2 * (y * z - x * w) * sz, (1 - 2 * (x * x + y * y)) * sz, 0,
      tx, ty, tz, 1,
    ];
  }

  function parseGLB(buf) {
    const dv = new DataView(buf);
    if (dv.getUint32(0, true) !== 0x46546c67) throw new Error('Not a GLB file.');
    let off = 12, json = null, bin = null;
    while (off + 8 <= buf.byteLength) {
      const len = dv.getUint32(off, true), type = dv.getUint32(off + 4, true);
      if (type === 0x4e4f534a) json = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, off + 8, len)));
      else if (type === 0x004e4942) bin = { offset: off + 8, length: len };
      off += 8 + len;
    }
    if (!json) throw new Error('The GLB file has no scene description.');
    const req = json.extensionsRequired || [];
    if (req.some((e) => /draco|meshopt/i.test(e))) throw new Error('This GLB is compressed (Draco/meshopt). Export it uncompressed, or as STL/OBJ.');
    const read = (accIndex) => {
      const acc = json.accessors[accIndex];
      const view = json.bufferViews[acc.bufferView];
      if (!bin || view.buffer !== 0) throw new Error('The GLB refers to an external file; export it as a single .glb.');
      const comps = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 }[acc.type];
      const size = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 }[acc.componentType];
      const stride = view.byteStride || comps * size;
      const base = bin.offset + (view.byteOffset || 0) + (acc.byteOffset || 0);
      const get = {
        5120: (o) => dv.getInt8(o), 5121: (o) => dv.getUint8(o), 5122: (o) => dv.getInt16(o, true),
        5123: (o) => dv.getUint16(o, true), 5125: (o) => dv.getUint32(o, true), 5126: (o) => dv.getFloat32(o, true),
      }[acc.componentType];
      const out = new Float64Array(acc.count * comps);
      for (let i = 0; i < acc.count; i++) for (let c = 0; c < comps; c++) out[i * comps + c] = get(base + i * stride + c * size);
      return out;
    };
    const out = [];
    const visit = (ni, parent) => {
      const node = json.nodes[ni];
      const M = mul(parent, trs(node));
      if (node.mesh != null) {
        for (const prim of json.meshes[node.mesh].primitives) {
          if (prim.mode != null && prim.mode !== 4) continue; // triangles only
          const pos = read(prim.attributes.POSITION);
          const n = pos.length / 3;
          const idx = prim.indices != null ? read(prim.indices) : Float64Array.from({ length: n }, (_, i) => i);
          for (let k = 0; k + 2 < idx.length; k += 3) {
            for (let j = 0; j < 3; j++) {
              const i = idx[k + j] * 3, x = pos[i], y = pos[i + 1], z = pos[i + 2];
              out.push(M[0] * x + M[4] * y + M[8] * z + M[12], M[1] * x + M[5] * y + M[9] * z + M[13], M[2] * x + M[6] * y + M[10] * z + M[14]);
            }
          }
          if (out.length / 9 > MAX_TRIS) throw new Error('The model has too many triangles.');
        }
      }
      for (const c of node.children || []) visit(c, M);
    };
    const scene = json.scenes ? json.scenes[json.scene || 0] : { nodes: json.nodes.map((_, i) => i) };
    for (const ni of scene.nodes) visit(ni, ident());
    if (!out.length) throw new Error('The GLB has no triangle meshes.');
    return Float32Array.from(out);
  }

  /** @returns {{name:string, tris:Float32Array}} */
  function parseFile(name, buf) {
    const ext = String(name).toLowerCase().split('.').pop();
    let tris;
    if (ext === 'stl') tris = parseSTL(buf);
    else if (ext === 'obj') tris = parseOBJ(new TextDecoder().decode(buf));
    else if (ext === 'glb') tris = parseGLB(buf);
    else throw new Error('Use an .stl, .obj or .glb file.');
    for (let i = 0; i < tris.length; i++) if (!Number.isFinite(tris[i])) throw new Error('The model contains invalid coordinates.');
    return { name: String(name).replace(/\.[^.]+$/, '').slice(0, 40) || 'Your model', tris };
  }

  // ---------- analysis ----------
  function analyse(tris) {
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < tris.length; i += 3) for (let a = 0; a < 3; a++) { const v = tris[i + a]; if (v < min[a]) min[a] = v; if (v > max[a]) max[a] = v; }
    const ext = [0, 1, 2].map((a) => max[a] - min[a]);
    const order = [0, 1, 2].sort((a, b) => ext[b] - ext[a]);
    const L = order[0], U = order[2]; // longest = length, shortest = height (true for nearly every car)
    const unit = ext[L] > 50 ? 0.001 : ext[L] > 15 ? 0.01 : 1; // mm, cm or m
    return { min, max, ext, count: tris.length / 9, lengthAxis: AXES[L], upAxis: AXES[U], lengthM: ext[L] * unit };
  }

  // ---------- profile extraction ----------
  /** Join slice segments into closed loops (endpoints matched within a small tolerance). */
  function loopsFrom(segs, tol) {
    const key = (x, y) => `${Math.round(x / tol)},${Math.round(y / tol)}`;
    const ends = new Map();
    const add = (k, i) => { const l = ends.get(k); if (l) l.push(i); else ends.set(k, [i]); };
    const n = segs.length / 4;
    for (let i = 0; i < n; i++) { add(key(segs[i * 4], segs[i * 4 + 1]), i); add(key(segs[i * 4 + 2], segs[i * 4 + 3]), i); }
    const used = new Uint8Array(n), loops = [];
    for (let s = 0; s < n; s++) {
      if (used[s]) continue;
      used[s] = 1;
      const pts = [[segs[s * 4], segs[s * 4 + 1]], [segs[s * 4 + 2], segs[s * 4 + 3]]];
      for (let guard = 0; guard < n; guard++) {
        const [x, y] = pts[pts.length - 1];
        const next = (ends.get(key(x, y)) || []).find((i) => !used[i]);
        if (next == null) break;
        used[next] = 1;
        const a = [segs[next * 4], segs[next * 4 + 1]], b = [segs[next * 4 + 2], segs[next * 4 + 3]];
        pts.push(key(a[0], a[1]) === key(x, y) ? b : a);
      }
      if (pts.length >= 4) loops.push(pts);
    }
    return loops;
  }

  /**
   * The side profile in metres (x back from the nose, y up from the lowest point).
   * Returns primitives for geometry.js: kind 'loops' (slice) or 'tris' (silhouette).
   */
  function profile(mesh, p, part) {
    const { tris } = mesh, info = mesh.info;
    const L = AXES.indexOf(p.lengthAxis);
    let U = AXES.indexOf(p.upAxis);
    if (U === L) U = (L + 2) % 3;
    const Wd = 3 - L - U;
    const k = p.length / info.ext[L];
    const rh = p.rideHeight / 1000;
    const toX = (v) => (p.flip ? info.max[L] - v : v - info.min[L]) * k;
    const toY = (v) => (p.upsideDown ? info.max[U] - v : v - info.min[U]) * k + rh;
    if (p.profile === 'silhouette') {
      const out = new Float32Array((tris.length / 9) * 6);
      for (let t = 0, o = 0; t < tris.length; t += 9) {
        for (let j = 0; j < 3; j++) { out[o++] = toX(tris[t + j * 3 + L]); out[o++] = toY(tris[t + j * 3 + U]); }
      }
      return [{ part, kind: 'tris', data: out }];
    }
    const w0 = (info.min[Wd] + info.max[Wd]) / 2 + (p.slicePos / 100) * info.ext[Wd] / 2;
    const segs = [];
    for (let t = 0; t < tris.length; t += 9) {
      const d = [0, 1, 2].map((j) => tris[t + j * 3 + Wd] - w0);
      if ((d[0] > 0 && d[1] > 0 && d[2] > 0) || (d[0] < 0 && d[1] < 0 && d[2] < 0)) continue;
      const hit = [];
      for (const [a, b] of [[0, 1], [1, 2], [2, 0]]) {
        if ((d[a] > 0) === (d[b] > 0) || d[a] === d[b]) continue;
        const f = d[a] / (d[a] - d[b]);
        hit.push([
          toX(tris[t + a * 3 + L] + f * (tris[t + b * 3 + L] - tris[t + a * 3 + L])),
          toY(tris[t + a * 3 + U] + f * (tris[t + b * 3 + U] - tris[t + a * 3 + U])),
        ]);
      }
      if (hit.length === 2) segs.push(hit[0][0], hit[0][1], hit[1][0], hit[1][1]);
    }
    const loops = loopsFrom(segs, p.length * 2e-5);
    return loops.length ? [{ part, kind: 'loops', loops }] : [];
  }

  /**
   * The whole model in tunnel metres for the 3D view: x back from the nose, y up,
   * z across (centred). Uses exactly the same mapping as profile(), so the 3D model
   * lines up with the simulated slice. Returns positions (9 per triangle) and the
   * z of the slice plane.
   */
  function transform3D(mesh, p) {
    const { tris } = mesh, info = mesh.info;
    const L = AXES.indexOf(p.lengthAxis);
    let U = AXES.indexOf(p.upAxis);
    if (U === L) U = (L + 2) % 3;
    const Wd = 3 - L - U;
    const k = p.length / info.ext[L], rh = p.rideHeight / 1000;
    const wc = (info.min[Wd] + info.max[Wd]) / 2;
    const pos = new Float32Array(tris.length);
    for (let i = 0; i < tris.length; i += 3) {
      pos[i] = (p.flip ? info.max[L] - tris[i + L] : tris[i + L] - info.min[L]) * k;
      pos[i + 1] = (p.upsideDown ? info.max[U] - tris[i + U] : tris[i + U] - info.min[U]) * k + rh;
      pos[i + 2] = (tris[i + Wd] - wc) * k;
    }
    const sliceZ = p.profile === 'slice' ? (p.slicePos / 100) * info.ext[Wd] / 2 * k : 0;
    return { pos, sliceZ };
  }

  /** A tunnel template for an imported mesh. */
  function makeTemplate(mesh) {
    const info = mesh.info;
    const axisOpts = [['x', 'X'], ['y', 'Y'], ['z', 'Z']];
    const widthAxis = 3 - AXES.indexOf(info.lengthAxis) - AXES.indexOf(info.upAxis);
    const widthRatio = info.ext[widthAxis] / info.ext[AXES.indexOf(info.lengthAxis)];
    const len = Math.min(8, Math.max(0.5, Math.round(info.lengthM * 20) / 20));
    return {
      name: mesh.name, group: 'Your model', imported: true, mesh, partNames: { 2: mesh.name },
      span: len, width: Math.round(len * widthRatio * 100) / 100,
      spanOf: (p) => p.length,
      widthOf: (p) => Math.max(0.2, p.length * widthRatio),
      controls: [
        { key: 'profile', label: 'Side profile', type: 'choice', options: [['slice', 'Centre slice'], ['silhouette', 'Full outline']], hint: 'Centre slice cuts the car down the middle (best for 2D). Full outline includes wheels and mirrors.' },
        { key: 'slicePos', label: 'Slice position across the width', type: 'range', min: -80, max: 80, step: 5, unit: '%' },
        { key: 'length', label: 'Real length', type: 'range', min: 0.5, max: 8, step: 0.05, unit: 'm' },
        { key: 'rideHeight', label: 'Raise model', type: 'range', min: 0, max: 300, step: 5, unit: 'mm' },
        { key: 'lengthAxis', label: 'Length runs along', type: 'choice', options: axisOpts },
        { key: 'upAxis', label: 'Up is', type: 'choice', options: axisOpts },
        { key: 'flip', label: 'Flip front and back', type: 'toggle' },
        { key: 'upsideDown', label: 'Flip upside down', type: 'toggle' },
        { key: 'refCd', label: 'Published 3D Cd (optional)', type: 'number', min: 0, max: 3, step: 0.001, hint: 'From the car maker or DrivAerNet++. Shown beside AeroLab\'s 2D value in reports; compare rankings across cars, not the numbers themselves.' },
      ],
      defaults: { profile: 'slice', slicePos: 0, length: len, rideHeight: 0, lengthAxis: info.lengthAxis, upAxis: info.upAxis, flip: false, upsideDown: false, refCd: 0 },
      build: (p) => profile(mesh, p, 2),
    };
  }

  // ---------- generated sample ----------
  /** Ear-clipping triangulation of a simple polygon ([[x,y]…]). */
  function triangulate(pts) {
    const idx = pts.map((_, i) => i);
    let area = 0;
    for (let i = 0; i < pts.length; i++) { const a = pts[i], b = pts[(i + 1) % pts.length]; area += a[0] * b[1] - b[0] * a[1]; }
    if (area < 0) idx.reverse();
    const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
    const inTri = (p, a, b, c) => cross(a, b, p) >= 0 && cross(b, c, p) >= 0 && cross(c, a, p) >= 0;
    const out = [];
    for (let guard = 0; idx.length > 3 && guard < 5000; guard++) {
      let clipped = false;
      for (let i = 0; i < idx.length; i++) {
        const ia = idx[(i + idx.length - 1) % idx.length], ib = idx[i], ic = idx[(i + 1) % idx.length];
        const a = pts[ia], b = pts[ib], c = pts[ic];
        if (cross(a, b, c) <= 0) continue;
        if (idx.some((j) => j !== ia && j !== ib && j !== ic && inTri(pts[j], a, b, c))) continue;
        out.push([ia, ib, ic]); idx.splice(i, 1); clipped = true; break;
      }
      if (!clipped) break;
    }
    if (idx.length === 3) out.push(idx.slice());
    return out;
  }

  /**
   * A closed sample sedan mesh (x = length, y = width, z = up, metres): the road-car
   * outline extruded across the width plus four wheels at the sides. Its centre slice
   * has no wheels; its full outline does, which shows the difference between the modes.
   */
  function sampleCar(outline) {
    const t = [];
    const tri = (a, b, c) => t.push(...a, ...b, ...c);
    const hw = 0.82;
    const faces = triangulate(outline);
    for (const [a, b, c] of faces) {
      tri([outline[a][0], -hw, outline[a][1]], [outline[b][0], -hw, outline[b][1]], [outline[c][0], -hw, outline[c][1]]);
      tri([outline[a][0], hw, outline[a][1]], [outline[c][0], hw, outline[c][1]], [outline[b][0], hw, outline[b][1]]);
    }
    for (let i = 0; i < outline.length; i++) {
      const p = outline[i], q = outline[(i + 1) % outline.length];
      tri([p[0], -hw, p[1]], [q[0], -hw, q[1]], [q[0], hw, q[1]]);
      tri([p[0], -hw, p[1]], [q[0], hw, q[1]], [p[0], hw, p[1]]);
    }
    const seg = 20, r = 0.33;
    for (const cx of [1.0, 3.75]) for (const side of [-1, 1]) {
      const y0 = side * 0.70, y1 = side * 0.93;
      for (let k = 0; k < seg; k++) {
        const a0 = 2 * Math.PI * k / seg, a1 = 2 * Math.PI * (k + 1) / seg;
        const p0 = [cx + r * Math.cos(a0), r + r * Math.sin(a0)], p1 = [cx + r * Math.cos(a1), r + r * Math.sin(a1)];
        tri([cx, y0, r], [p1[0], y0, p1[1]], [p0[0], y0, p0[1]]);
        tri([cx, y1, r], [p0[0], y1, p0[1]], [p1[0], y1, p1[1]]);
        tri([p0[0], y0, p0[1]], [p1[0], y0, p1[1]], [p1[0], y1, p1[1]]);
        tri([p0[0], y0, p0[1]], [p1[0], y1, p1[1]], [p0[0], y1, p0[1]]);
      }
    }
    return { name: 'Sample sedan', tris: Float32Array.from(t) };
  }

  /** Attach analysis so the mesh is ready for makeTemplate(). */
  function prepare(mesh) { mesh.info = analyse(mesh.tris); return mesh; }

  const Mesh = { parseFile, parseSTL, parseOBJ, parseGLB, analyse, prepare, profile, transform3D, makeTemplate, sampleCar, triangulate, loopsFrom };
  if (typeof module !== 'undefined' && module.exports) module.exports = Mesh;
  else root.Mesh = Mesh;
})(typeof window !== 'undefined' ? window : globalThis);
