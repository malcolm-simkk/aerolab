/*
 * AeroLab — 3D geometry for the 3D view and the 3D solver.
 *
 * extrude(): built-in 2D templates → 3D triangle soups (realistic widths per part,
 *            body shaping), each triangle tagged with its part id.
 * voxelize(): triangle soups → the 3D solver's cell grid (fluid 0, road 1, parts ≥ 2).
 * Grid layout everywhere: index = x + nx * (y + ny * z), y = 0 is the road layer.
 * Works in the browser (window.Voxel) and in Node (module.exports) for tests.
 */
(function (root) {
  'use strict';

  const Geometry = root.Geometry || (typeof require !== 'undefined' ? require('./geometry.js') : null);
  const Mesh = root.Mesh || (typeof require !== 'undefined' ? require('./mesh.js') : null);
  const { PART } = Geometry;

  // Widths in metres for extruding built-in templates. wheelOuter = outer face of the tyres.
  const WIDTHS = {
    f1: { body: 0.9, fwing: 1.9, rwing: 1.0, wheelOuter: 1.0, tyre: 0.37 },
    supercar: { body: 1.95, fwing: 1.6, rwing: 1.5, wheelOuter: 0.99, tyre: 0.3 },
    road: { body: 1.82, fwing: 1.6, rwing: 1.4, wheelOuter: 0.93, tyre: 0.24 },
    ahmed: { body: 0.389 },
    cylinder: { body: 1.6 },
    airfoil: { body: 2.4 },
  };
  // Body shaping so extruded cars read as cars, not slabs: `plan(x)` narrows the nose and tail
  // seen from above, `tumble` narrows the cabin towards the roof (fraction kept at the top).
  const smooth = (a, b, x) => { const t = Math.max(0, Math.min(1, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
  const SHAPE = {
    f1: { plan: (x) => (0.32 + 0.68 * smooth(0.5, 1.9, x)) * (1 - 0.5 * smooth(4.2, 5.15, x)) },
    supercar: { plan: (x) => (0.8 + 0.2 * smooth(0, 0.9, x)) * (1 - 0.12 * smooth(4.0, 4.6, x)), tumble: 0.62, belt: 0.62 },
    road: { plan: (x) => (0.84 + 0.16 * smooth(0, 0.8, x)) * (1 - 0.1 * smooth(4.2, 4.7, x)), tumble: 0.72, belt: 0.78 },
  };
  const COLORS = {
    body: [0.83, 0.85, 0.88], wing: [0.95, 0.96, 0.97], wheel: [0.07, 0.08, 0.09], rim: [0.55, 0.58, 0.62], drawn: [1, 0.36, 0.27],
  };

  // ---------- geometry builders (triangle soups: position, normal, colour) ----------
  class Soup {
    constructor() { this.p = []; this.c = []; this.k = []; this.part = 2; }
    tri(a, b, c, col) { this.p.push(...a, ...b, ...c); this.c.push(...col, ...col, ...col); this.k.push(this.part); }
    quad(a, b, c, d, col) { this.tri(a, b, c, col); this.tri(a, c, d, col); }
    /** A 2D outline (metres, x/y) extruded between z0 and z1. */
    prism(pts, z0, z1, col) {
      if (pts.length < 3) return;
      for (const [a, b, c] of Mesh.triangulate(pts)) {
        this.tri([pts[a][0], pts[a][1], z0], [pts[b][0], pts[b][1], z0], [pts[c][0], pts[c][1], z0], col);
        this.tri([pts[a][0], pts[a][1], z1], [pts[c][0], pts[c][1], z1], [pts[b][0], pts[b][1], z1], col);
      }
      for (let i = 0; i < pts.length; i++) {
        const p = pts[i], q = pts[(i + 1) % pts.length];
        this.quad([p[0], p[1], z0], [q[0], q[1], z0], [q[0], q[1], z1], [p[0], p[1], z1], col);
      }
    }
    /** A wheel or cylinder: axis along z. */
    cylinder(cx, cy, r, z0, z1, col, capCol = col, seg = 32) {
      for (let k = 0; k < seg; k++) {
        const a0 = 2 * Math.PI * k / seg, a1 = 2 * Math.PI * (k + 1) / seg;
        const p0 = [cx + r * Math.cos(a0), cy + r * Math.sin(a0)], p1 = [cx + r * Math.cos(a1), cy + r * Math.sin(a1)];
        this.quad([p0[0], p0[1], z0], [p1[0], p1[1], z0], [p1[0], p1[1], z1], [p0[0], p0[1], z1], col);
        this.tri([cx, cy, z0], [p1[0], p1[1], z0], [p0[0], p0[1], z0], capCol);
        this.tri([cx, cy, z1], [p0[0], p0[1], z1], [p1[0], p1[1], z1], capCol);
      }
    }
    /** A thick line (pylon, spoiler) as a thin box. */
    beam(a, b, w, z0, z1, col) {
      const dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy) || 1, hw = Math.max(w, 0.03) / 2;
      const nx = -dy / l * hw, ny = dx / l * hw;
      this.prism([[a[0] + nx, a[1] + ny], [b[0] + nx, b[1] + ny], [b[0] - nx, b[1] - ny], [a[0] - nx, a[1] - ny]], z0, z1, col);
    }
  }

  /** 3D version of a built-in template's primitives. */
  function extrude(tplId, prims) {
    const W = WIDTHS[tplId] || { body: 1.8 };
    const s = new Soup();
    for (const pr of prims) {
      const kind = pr.orig ?? pr.part, lead = pr.part === PART.LEADER;
      s.part = pr.part; // every triangle remembers which part it belongs to (for the 3D solver)
      const dim = (col) => (lead ? col.map((v) => v * 0.7) : col);
      if (pr.kind === 'poly') {
        const w = kind === PART.FWING ? W.fwing : kind === PART.RWING ? W.rwing : W.body;
        const start = s.p.length;
        s.prism(pr.pts, -w / 2, w / 2, dim(kind === PART.BODY ? COLORS.body : COLORS.wing));
        const sh = SHAPE[tplId];
        if (sh && kind === PART.BODY) {
          const shift = lead ? -(pr.pts[0][0] - (prims.find((q) => q.part !== PART.LEADER && q.kind === 'poly' && (q.orig ?? q.part) === PART.BODY) || pr).pts[0][0]) : 0;
          let top = 0, bottom = Infinity;
          for (const [, y] of pr.pts) { top = Math.max(top, y); bottom = Math.min(bottom, y); }
          for (let i = start; i < s.p.length; i += 3) {
            const x = s.p[i] + shift, y = s.p[i + 1];
            let f = sh.plan(x);
            if (sh.tumble) f *= 1 - (1 - sh.tumble) * smooth(bottom + (top - bottom) * sh.belt, top, y);
            s.p[i + 2] *= f;
          }
        }
      } else if (pr.kind === 'circle') {
        if (kind === PART.WHEEL) {
          const zc = W.wheelOuter - W.tyre / 2;
          for (const side of [-1, 1]) {
            s.cylinder(pr.cx, pr.cy, pr.r, side * zc - W.tyre / 2, side * zc + W.tyre / 2, dim(COLORS.wheel), dim(COLORS.wheel));
            const face = side * (zc + W.tyre / 2 + 0.002);
            s.cylinder(pr.cx, pr.cy, pr.r * 0.6, face, face + side * 0.004, dim(COLORS.rim), dim(COLORS.rim), 24);
          }
        } else s.cylinder(pr.cx, pr.cy, pr.r, -W.body / 2, W.body / 2, dim(COLORS.body));
      } else if (pr.kind === 'stroke' && pr.w > 0) {
        if (pr.visualOnly) { // wing pylons: two thin plates
          const z = (W.rwing || 1) * 0.28;
          for (const side of [-1, 1]) s.beam(pr.pts[0], pr.pts[pr.pts.length - 1], pr.w, side * z - 0.012, side * z + 0.012, dim(COLORS.wing));
        } else {
          const w = (kind === PART.BODY ? W.body * 0.8 : W.rwing || W.body);
          for (let i = 0; i + 1 < pr.pts.length; i++) s.beam(pr.pts[i], pr.pts[i + 1], pr.w, -w / 2, w / 2, dim(COLORS.wing));
        }
      }
    }
    return { pos: Float32Array.from(s.p), col: Float32Array.from(s.c), part: Uint8Array.from(s.k), sliceZ: 0 };
  }

  /** Flat normals for a triangle soup. */
  function normals(pos) {
    const n = new Float32Array(pos.length);
    for (let i = 0; i < pos.length; i += 9) {
      const ux = pos[i + 3] - pos[i], uy = pos[i + 4] - pos[i + 1], uz = pos[i + 5] - pos[i + 2];
      const vx = pos[i + 6] - pos[i], vy = pos[i + 7] - pos[i + 1], vz = pos[i + 8] - pos[i + 2];
      let x = uy * vz - uz * vy, y = uz * vx - ux * vz, z = ux * vy - uy * vx;
      const l = Math.hypot(x, y, z) || 1; x /= l; y /= l; z /= l;
      for (let k = 0; k < 9; k += 3) { n[i + k] = x; n[i + k + 1] = y; n[i + k + 2] = z; }
    }
    return n;
  }


  // ---------- 3D grid sizing ----------
  /**
   * Choose a grid around a model. `span` = length of the measured car (m), `cells` = how
   * many cells that length gets. Room: 0.6 car lengths ahead of everything, 1.4 behind,
   * at least 0.7 lengths (or 3× the car's height) above the road, and at least 0.9 lengths
   * (or 3.2× its width) across.
   */
  function gridFor(pos, span, cells) {
    let minX = Infinity, maxX = -Infinity, maxY = 0, maxZ = 0;
    for (let i = 0; i < pos.length; i += 3) {
      minX = Math.min(minX, pos[i]); maxX = Math.max(maxX, pos[i]);
      maxY = Math.max(maxY, pos[i + 1]); maxZ = Math.max(maxZ, Math.abs(pos[i + 2]));
    }
    const s = span / cells;
    const nx = Math.ceil((0.6 * span + (maxX - minX) + 1.4 * span) / s);
    const ny = Math.ceil(Math.max(0.7 * span, 3 * maxY) / s) + 1;
    const nz = 2 * Math.ceil(Math.max(0.45 * span, 3.2 * maxZ) / s);
    const x0 = minX - 0.6 * span;
    return {
      nx, ny, nz, s, x0, N: nx * ny * nz,
      // cell centre → metres (road surface at y = 0 is the top of layer 0)
      toMetres: (i, j, k) => [x0 + (i + 0.5) * s, (j - 0.5) * s, (k + 0.5 - nz / 2) * s],
      toCell: (x, y, z) => [(x - x0) / s, y / s + 1, z / s + nz / 2],
    };
  }

  /**
   * Fill a grid from tagged triangles. Each part is filled separately: rays along x
   * through every (y, z) cell centre collect crossings and fill between pairs (even-odd),
   * then every triangle is sampled at half-cell spacing so thin parts (wings, plates)
   * never break up. Parts listed earlier in `order` win shared cells.
   */
  function voxelize(pos, part, g, order = [PART.FWING, PART.RWING, PART.WHEEL, PART.BODY, PART.LEADER]) {
    const { nx, ny, nz } = g;
    const cells = new Uint8Array(nx * ny * nz);
    const idx = (i, j, k) => i + nx * (j + ny * k);
    const parts = [...new Set(part)].sort((a, b) => {
      const ia = order.indexOf(a), ib = order.indexOf(b);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });
    for (const pid of parts) {
      const cols = new Map();
      for (let t = 0; t < part.length; t++) {
        if (part[t] !== pid) continue;
        const o = t * 9;
        const P = [0, 1, 2].map((v) => g.toCell(pos[o + v * 3], pos[o + v * 3 + 1], pos[o + v * 3 + 2]));
        // rays along x: test (y, z) cell centres inside the triangle's yz projection
        const ya = Math.min(P[0][1], P[1][1], P[2][1]), yb = Math.max(P[0][1], P[1][1], P[2][1]);
        const za = Math.min(P[0][2], P[1][2], P[2][2]), zb = Math.max(P[0][2], P[1][2], P[2][2]);
        const d = (P[1][1] - P[0][1]) * (P[2][2] - P[0][2]) - (P[2][1] - P[0][1]) * (P[1][2] - P[0][2]);
        if (Math.abs(d) > 1e-12) {
          for (let j = Math.max(0, Math.ceil(ya - 0.5)); j <= Math.min(ny - 1, Math.floor(yb - 0.5)); j++) {
            const py = j + 0.5;
            for (let k = Math.max(0, Math.ceil(za - 0.5)); k <= Math.min(nz - 1, Math.floor(zb - 0.5)); k++) {
              const pz = k + 0.5;
              const l1 = ((P[1][1] - py) * (P[2][2] - pz) - (P[2][1] - py) * (P[1][2] - pz)) / d;
              const l2 = ((P[2][1] - py) * (P[0][2] - pz) - (P[0][1] - py) * (P[2][2] - pz)) / d;
              const l3 = 1 - l1 - l2;
              if (l1 < 0 || l2 < 0 || l3 < 0) continue;
              const x = l1 * P[0][0] + l2 * P[1][0] + l3 * P[2][0];
              const key = j + ny * k;
              const list = cols.get(key);
              if (list) list.push(x); else cols.set(key, [x]);
            }
          }
        }
        // surface samples so thin parts survive
        const e1 = Math.hypot(P[1][0] - P[0][0], P[1][1] - P[0][1], P[1][2] - P[0][2]);
        const e2 = Math.hypot(P[2][0] - P[0][0], P[2][1] - P[0][1], P[2][2] - P[0][2]);
        const n = Math.min(200, Math.ceil(Math.max(e1, e2) * 2) + 1);
        for (let a = 0; a <= n; a++) for (let b = 0; a + b <= n; b++) {
          const u = a / n, v = b / n, w = 1 - u - v;
          const x = Math.floor(w * P[0][0] + u * P[1][0] + v * P[2][0]);
          const y = Math.floor(w * P[0][1] + u * P[1][1] + v * P[2][1]);
          const z = Math.floor(w * P[0][2] + u * P[1][2] + v * P[2][2]);
          if (x < 0 || y < 1 || z < 0 || x >= nx || y >= ny || z >= nz) continue;
          const c = idx(x, y, z);
          if (!cells[c]) cells[c] = pid;
        }
      }
      for (const [key, xs] of cols) {
        if (xs.length < 2) continue;
        xs.sort((a, b) => a - b);
        const j = key % ny, k = (key - j) / ny;
        if (j < 1) continue;
        for (let m = 0; m + 1 < xs.length; m += 2) {
          for (let i = Math.max(0, Math.ceil(xs[m] - 0.5)); i <= Math.min(nx - 1, Math.floor(xs[m + 1] - 0.5)); i++) {
            const c = idx(i, j, k);
            if (!cells[c]) cells[c] = pid;
          }
        }
      }
    }
    finish(cells, g);
    return cells;
  }

  /**
   * Road layer, a one-cell gap above the road (contact patches and slots thinner than a
   * cell pinch the flow into jets the grid can't resolve), and sealed pockets filled.
   */
  function finish(cells, g) {
    const { nx, ny, nz } = g;
    for (let k = 0; k < nz; k++) for (let i = 0; i < nx; i++) {
      cells[i + nx * (0 + ny * k)] = 1;
      const c1 = i + nx * (1 + ny * k);
      if (cells[c1] >= 2) cells[c1] = 0;
    }
    // flood fill from the inlet face (6-connected); unreachable air becomes body
    const N = nx * ny * nz, seen = new Uint8Array(N), stack = new Int32Array(N);
    let sp = 0;
    for (let k = 0; k < nz; k++) for (let j = 1; j < ny; j++) { const c = nx * (j + ny * k); if (!cells[c]) { seen[c] = 1; stack[sp++] = c; } }
    const sy = nx, sz = nx * ny;
    while (sp) {
      const c = stack[--sp], i = c % nx, j = ((c - i) / nx) % ny, k = (c - i - nx * j) / sz;
      const nb = [i > 0 ? c - 1 : -1, i < nx - 1 ? c + 1 : -1, j > 0 ? c - sy : -1, j < ny - 1 ? c + sy : -1, k > 0 ? c - sz : -1, k < nz - 1 ? c + sz : -1];
      for (const q of nb) if (q >= 0 && !seen[q] && !cells[q]) { seen[q] = 1; stack[sp++] = q; }
    }
    for (let c = 0; c < N; c++) if (!cells[c] && !seen[c]) cells[c] = PART.BODY;
  }

  /** Frontal area (cells, projected on the y-z plane) and bounding box of the measured car. */
  function measure(cells, g) {
    const { nx, ny, nz } = g;
    const front = new Uint8Array(ny * nz);
    let x0 = Infinity, x1 = -1, y1 = -1, z0 = Infinity, z1 = -1, area = 0;
    for (let k = 0; k < nz; k++) for (let j = 1; j < ny; j++) for (let i = 0; i < nx; i++) {
      const c = cells[i + nx * (j + ny * k)];
      if (c < 2 || c === PART.LEADER) continue;
      x0 = Math.min(x0, i); x1 = Math.max(x1, i); y1 = Math.max(y1, j); z0 = Math.min(z0, k); z1 = Math.max(z1, k);
      if (!front[j + ny * k]) { front[j + ny * k] = 1; area++; }
    }
    return { area, length: x1 - x0 + 1, height: y1, x0, x1, y1, z0, z1 };
  }

  /** 3D triangles for the current setup: built-in templates are extruded, imported models used as they are. */
  function scene3D(tplId, tpl, params) {
    if (tpl.imported) {
      const t = Mesh.transform3D(tpl.mesh, params);
      return { pos: t.pos, part: new Uint8Array(t.pos.length / 9).fill(PART.BODY), col: null, span: params.length };
    }
    const sc = Geometry.scene(tpl, params, 320, 120);
    const ex = extrude(tplId, sc.prims);
    return { pos: ex.pos, part: ex.part, col: ex.col, span: sc.pl.span };
  }


  const Voxel = { WIDTHS, COLORS, Soup, extrude, normals, gridFor, voxelize, finish, measure, scene3D };
  if (typeof module !== 'undefined' && module.exports) module.exports = Voxel;
  else root.Voxel = Voxel;
})(typeof window !== 'undefined' ? window : globalThis);
