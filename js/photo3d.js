/*
 * AeroLab — build a 3D car from pictures (shape from silhouettes).
 *
 *   1. cut the car out of each picture (a mask: 1 = car):
 *        plainCutout()  — plain backgrounds, blueprints, a toy car on paper: flood-fills the
 *                         background colour in from the picture's edges;
 *        aiCutout()     — busy backgrounds: Google's MediaPipe DeepLab-v3 segmenter (≈3 MB,
 *                         downloaded on first use) finds the pixels it labels "car";
 *   2. size the views against each other (the side view gives length × height, the front
 *      width × height, the top length × width) — sizes();
 *   3. carve: a block of cells is kept only where every picture sees car — carve();
 *   4. smooth the block and wrap it in triangles (surface nets) — the result is a normal
 *      mesh {name, tris} for Mesh.prepare()/makeTemplate(), like an imported STL.
 *
 * Car axes in the result: x = length (nose at x = 0), y = up (tyres on y = 0),
 * z = across (+z = the car's left). Each view's picture is read as follows (u →, v ↓):
 *   left   — seen from its left side, nose on the left of the picture
 *   right  — seen from its right side, nose on the right (as a photo naturally comes out)
 *   front  — seen from ahead;   rear — seen from behind
 *   top    — seen from above, nose on the left;   bottom — from below, nose on the left
 * Any picture can be mirrored with its flip flag if it was taken the other way round.
 *
 * The core (no DOM) runs in Node for the tests; aiCutout() needs a browser.
 */
(function (root, factory) {
  const api = factory();
  api.factorySource = factory.toString();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Photo3D = api;
})(typeof window !== 'undefined' ? window : globalThis, function photo3DFactory() {
  'use strict';
  // Keep this factory self-contained: the Blob worker copies its source.


  const VIEWS = ['left', 'right', 'front', 'rear', 'top', 'bottom'];
  const VIEW_NAMES = { left: 'Left side', right: 'Right side', front: 'Front', rear: 'Rear', top: 'Top', bottom: 'Bottom' };

  // ---------- masks ----------
  const makeMask = (w, h) => ({ w, h, a: new Uint8Array(w * h) });

  /** Keep the largest 4-connected blob of 1s (drops specks and other objects). */
  function largestBlob(m, stats = null) {
    const { w, h, a } = m, label = new Int32Array(w * h), q = new Int32Array(w * h);
    let best = 0, bestId = 0, id = 0;
    const sizes = [];
    for (let s = 0; s < w * h; s++) {
      if (!a[s] || label[s]) continue;
      id++;
      let head = 0, tail = 0, n = 0;
      q[tail++] = s; label[s] = id;
      while (head < tail) {
        const p = q[head++]; n++;
        const x = p % w, y = (p / w) | 0;
        if (x > 0 && a[p - 1] && !label[p - 1]) { label[p - 1] = id; q[tail++] = p - 1; }
        if (x < w - 1 && a[p + 1] && !label[p + 1]) { label[p + 1] = id; q[tail++] = p + 1; }
        if (y > 0 && a[p - w] && !label[p - w]) { label[p - w] = id; q[tail++] = p - w; }
        if (y < h - 1 && a[p + w] && !label[p + w]) { label[p + w] = id; q[tail++] = p + w; }
      }
      sizes.push(n);
      if (n > best) { best = n; bestId = id; }
    }
    for (let s = 0; s < w * h; s++) a[s] = label[s] === bestId && bestId ? 1 : 0;
    if (stats) stats.largeBlobCount = sizes.filter(n => n > best * 0.15).length;
    return m;
  }

  /** Fill holes: background that can't be reached from the picture's edge becomes car. */
  function fillHoles(m) {
    const { w, h, a } = m, out = new Uint8Array(w * h), q = new Int32Array(w * h);
    let tail = 0;
    const push = (p) => { if (!a[p] && !out[p]) { out[p] = 1; q[tail++] = p; } };
    for (let x = 0; x < w; x++) { push(x); push((h - 1) * w + x); }
    for (let y = 0; y < h; y++) { push(y * w); push(y * w + w - 1); }
    for (let head = 0; head < tail; head++) {
      const p = q[head], x = p % w, y = (p / w) | 0;
      if (x > 0) push(p - 1); if (x < w - 1) push(p + 1); if (y > 0) push(p - w); if (y < h - 1) push(p + w);
    }
    for (let s = 0; s < w * h; s++) a[s] = out[s] ? 0 : 1;
    return m;
  }

  /**
   * Cutout for plain backgrounds. img = {width, height, data: RGBA}. tol = colour distance
   * (0–1) still counted as background. Returns {mask, plainness, largeBlobCount}: plainness is the share of
   * the picture's edge that matches the background colour (low = a busy photo; use AI).
   * largeBlobCount counts components over 15% of the largest after noise removal,
   * before keeping only the largest (0 for an empty mask).
   */
  function plainCutout(img, tol = 0.14) {
    const { width: w, height: h, data: d } = img;
    const border = [];
    const add = (x, y) => border.push((y * w + x) * 4);
    for (let x = 0; x < w; x += Math.max(1, (w / 200) | 0)) { add(x, 0); add(x, h - 1); }
    for (let y = 0; y < h; y += Math.max(1, (h / 200) | 0)) { add(0, y); add(w - 1, y); }
    const opaque = border.filter((i) => d[i + 3] > 20);
    const median = (c) => { const v = opaque.map((i) => d[i + c]).sort((a, b) => a - b); return v.length ? v[v.length >> 1] : 255; };
    const bg = [median(0), median(1), median(2)];
    const T = tol * 255;
    const isBg = (i) => d[i + 3] < 20 || (Math.abs(d[i] - bg[0]) < T && Math.abs(d[i + 1] - bg[1]) < T && Math.abs(d[i + 2] - bg[2]) < T);
    const plainness = border.filter(isBg).length / Math.max(1, border.length);
    // flood the background in from the edges
    const seen = new Uint8Array(w * h), q = new Int32Array(w * h);
    let tail = 0;
    const push = (p) => { if (!seen[p] && isBg(p * 4)) { seen[p] = 1; q[tail++] = p; } };
    for (let x = 0; x < w; x++) { push(x); push((h - 1) * w + x); }
    for (let y = 0; y < h; y++) { push(y * w); push(y * w + w - 1); }
    for (let head = 0; head < tail; head++) {
      const p = q[head], x = p % w, y = (p / w) | 0;
      if (x > 0) push(p - 1); if (x < w - 1) push(p + 1); if (y > 0) push(p - w); if (y < h - 1) push(p + w);
    }
    const m = makeMask(w, h);
    for (let s = 0; s < w * h; s++) m.a[s] = seen[s] ? 0 : 1;
    // thin lines (blueprint grids, dimension arrows) and specks go: open by one pixel, then keep the main blob
    erode(m); dilate(m);
    const stats = {};
    largestBlob(m, stats); fillHoles(m);
    return { mask: m, plainness, background: bg, largeBlobCount: stats.largeBlobCount };
  }

  function erode(m) {
    const { w, h, a } = m, b = Uint8Array.from(a);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const p = y * w + x;
      if (b[p] && (x === 0 || y === 0 || x === w - 1 || y === h - 1 || !b[p - 1] || !b[p + 1] || !b[p - w] || !b[p + w])) a[p] = 0;
    }
    return m;
  }
  function dilate(m) {
    const { w, h, a } = m, b = Uint8Array.from(a);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const p = y * w + x;
      if (!b[p] && ((x > 0 && b[p - 1]) || (x < w - 1 && b[p + 1]) || (y > 0 && b[p - w]) || (y < h - 1 && b[p + w]))) a[p] = 1;
    }
    return m;
  }

  /** Bounding box of the car in a mask, or null if empty. */
  function bbox(m) {
    let x0 = m.w, x1 = -1, y0 = m.h, y1 = -1;
    for (let y = 0; y < m.h; y++) for (let x = 0; x < m.w; x++) if (m.a[y * m.w + x]) {
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
    return x1 < 0 ? null : { x0, y0, x1, y1, w: x1 - x0 + 1, h: y1 - y0 + 1 };
  }

  /** The mask cropped to the car. */
  function crop(m) {
    const b = bbox(m);
    if (!b) return null;
    const c = makeMask(b.w, b.h);
    for (let y = 0; y < b.h; y++) c.a.set(m.a.subarray((b.y0 + y) * m.w + b.x0, (b.y0 + y) * m.w + b.x0 + b.w), y * b.w);
    return c;
  }

  // ---------- sizing and carving ----------
  /**
   * Car size from the pictures' proportions and the length the user gives (metres).
   * views: {left?, right?, front?, ...} cropped masks. Needs a side or a top view for the length.
   */
  function sizes(views, length) {
    const side = views.left || views.right, top = views.top || views.bottom, end = views.front || views.rear;
    if (!side && !top) throw new Error('Add a side or a top picture: AeroLab needs one to know the car\'s length.');
    let H = side ? length * side.h / side.w : null;
    let W = top ? length * top.h / top.w : null;
    if (H === null) H = end ? W * end.h / end.w : length * 0.3;
    if (W === null) W = end ? H * end.w / end.h : length * 0.42;
    return { L: length, W, H };
  }

  /** Where a car point (fractions 0..1 of length, height, width) lands in each picture: [u, v]. */
  const PROJECT = {
    left: (x, y) => [x, 1 - y],
    right: (x, y) => [1 - x, 1 - y],
    front: (x, y, z) => [z, 1 - y],
    rear: (x, y, z) => [1 - z, 1 - y],
    top: (x, y, z) => [x, z],
    bottom: (x, y, z) => [x, 1 - z],
  };

  /**
   * Carve the car. views: {name: {mask (cropped), flip}}. Returns the occupancy grid
   * {nx, ny, nz, s, occ}. Cells are kept where every picture sees car; each mask is grown by
   * `slack` (share of its size) so a slightly mismatched photo doesn't shave thin parts off.
   */
  function carve(views, dims, cellsLong = 140, slack = 0.012) {
    const names = Object.keys(views).filter((k) => views[k] && views[k].mask);
    if (names.length < 2) throw new Error('Add at least two pictures, for example the side and the front.');
    const s = dims.L / cellsLong;
    const nx = cellsLong, ny = Math.max(4, Math.ceil(dims.H / s)), nz = Math.max(4, Math.ceil(dims.W / s));
    const grown = {};
    for (const k of names) {
      const m = { ...views[k].mask, a: Uint8Array.from(views[k].mask.a) };
      const r = Math.round(slack * Math.max(m.w, m.h));
      for (let i = 0; i < r; i++) dilate(m);
      grown[k] = m;
    }
    const occ = new Uint8Array(nx * ny * nz);
    for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const fx = (i + 0.5) / nx, fy = (j + 0.5) / ny, fz = (k + 0.5) / nz;
      let inside = true;
      for (const name of names) {
        const m = grown[name];
        let [u, v] = PROJECT[name](fx, fy, fz);
        if (views[name].flip) u = 1 - u;
        const px = Math.min(m.w - 1, Math.floor(u * m.w)), py = Math.min(m.h - 1, Math.floor(v * m.h));
        if (!m.a[py * m.w + px]) { inside = false; break; }
      }
      if (inside) occ[i + nx * (j + ny * k)] = 1;
    }
    return { nx, ny, nz, s, occ };
  }

  // ---------- surface ----------
  /**
   * Smooth the carved block a little and wrap it in triangles (naive surface nets).
   * Returns a Float32Array of triangles in metres (x from the nose, y up, z across, centred).
   */
  function surface(grid, smooth = 1) {
    const { nx, ny, nz, s, occ } = grid;
    // sample grid with one empty cell of padding all round
    const X = nx + 2, Y = ny + 2, Z = nz + 2;
    let f = new Float32Array(X * Y * Z);
    for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) f[(i + 1) + X * ((j + 1) + Y * (k + 1))] = occ[i + nx * (j + ny * k)];
    for (let pass = 0; pass < smooth; pass++) {
      for (const [dx, dy, dz] of [[1, 0, 0], [0, 1, 0], [0, 0, 1]]) {   // separable 1-2-1 blur
        const g = new Float32Array(f.length), st = dx + X * (dy + Y * dz);
        for (let k = 1; k < Z - 1; k++) for (let j = 1; j < Y - 1; j++) for (let i = 1; i < X - 1; i++) {
          const p = i + X * (j + Y * k);
          g[p] = 0.25 * f[p - st] + 0.5 * f[p] + 0.25 * f[p + st];
        }
        f = g;
      }
    }
    const iso = 0.5, idx = new Int32Array(X * Y * Z).fill(-1), verts = [];
    const at = (i, j, k) => f[i + X * (j + Y * k)];
    const EDGES = [[0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]];
    const corner = (c) => [c & 1, (c >> 1) & 1, (c >> 2) & 1];
    for (let k = 0; k < Z - 1; k++) for (let j = 0; j < Y - 1; j++) for (let i = 0; i < X - 1; i++) {
      const v = [];
      let mask = 0;
      for (let c = 0; c < 8; c++) { const [a, b, e] = corner(c); v[c] = at(i + a, j + b, k + e); if (v[c] > iso) mask |= 1 << c; }
      if (mask === 0 || mask === 255) continue;
      let sx = 0, sy = 0, sz = 0, n = 0;
      for (const [a, b] of EDGES) {
        if ((v[a] > iso) === (v[b] > iso)) continue;
        const t = (iso - v[a]) / (v[b] - v[a]), A = corner(a), B = corner(b);
        sx += A[0] + t * (B[0] - A[0]); sy += A[1] + t * (B[1] - A[1]); sz += A[2] + t * (B[2] - A[2]); n++;
      }
      idx[i + X * (j + Y * k)] = verts.length / 3;
      // sample (i, j, k) sits at the centre of carved cell (i-1, j-1, k-1)
      verts.push((i + sx / n - 0.5) * s, (j + sy / n - 0.5) * s, (k + sz / n - 0.5 - nz / 2) * s);
    }
    const tris = [];
    const quad = (a, b, c, d, flipped) => {
      if (a < 0 || b < 0 || c < 0 || d < 0) return;
      const P = (q) => [verts[q * 3], verts[q * 3 + 1], verts[q * 3 + 2]];
      if (flipped) tris.push(...P(a), ...P(c), ...P(b), ...P(a), ...P(d), ...P(c));
      else tris.push(...P(a), ...P(b), ...P(c), ...P(a), ...P(c), ...P(d));
    };
    const V = (i, j, k) => idx[i + X * (j + Y * k)];
    for (let k = 1; k < Z - 1; k++) for (let j = 1; j < Y - 1; j++) for (let i = 0; i < X - 1; i++) {
      // edge along x from (i,j,k) to (i+1,j,k): the four cubes around it
      const a = at(i, j, k) > iso, b = at(i + 1, j, k) > iso;
      if (a !== b) quad(V(i, j - 1, k - 1), V(i, j, k - 1), V(i, j, k), V(i, j - 1, k), a);
    }
    for (let k = 1; k < Z - 1; k++) for (let j = 0; j < Y - 1; j++) for (let i = 1; i < X - 1; i++) {
      const a = at(i, j, k) > iso, b = at(i, j + 1, k) > iso;
      if (a !== b) quad(V(i - 1, j, k - 1), V(i - 1, j, k), V(i, j, k), V(i, j, k - 1), a);
    }
    for (let k = 0; k < Z - 1; k++) for (let j = 1; j < Y - 1; j++) for (let i = 1; i < X - 1; i++) {
      const a = at(i, j, k) > iso, b = at(i, j, k + 1) > iso;
      if (a !== b) quad(V(i - 1, j - 1, k), V(i, j - 1, k), V(i, j, k), V(i - 1, j, k), a);
    }
    return Float32Array.from(tris);
  }

  /**
   * Everything after the cutouts: views = {name: {mask, flip}} (masks need not be cropped),
   * length in metres. Returns {name, tris, dims, grid} ready for Mesh.prepare().
   */
  function build(views, length, opts = {}, onProgress = () => {}) {
    onProgress({ stage: 'Preparing silhouettes', value: 0 });
    const cropped = {};
    for (const k of VIEWS) if (views[k] && views[k].mask) {
      const c = crop(views[k].mask);
      if (c) cropped[k] = { mask: c, flip: !!views[k].flip };
    }
    const byName = Object.fromEntries(Object.entries(cropped).map(([k, v]) => [k, v.mask]));
    const dims = sizes(byName, length);
    onProgress({ stage: 'Carving the model', value: 1 });
    const grid = carve(cropped, dims, opts.cells || 140);
    let filled = 0;
    for (const c of grid.occ) filled += c;
    if (filled < 50) throw new Error('The pictures don\'t agree on a shape. Check that each picture is in the right slot, and try Flip on the side views.');
    onProgress({ stage: 'Smoothing and meshing', value: 2 });
    const tris = surface(grid, opts.smooth ?? 1);
    onProgress({ stage: 'Model ready', value: 3 });
    return { name: opts.name || 'Photo model', tris, dims, grid, filled };
  }

  /** Binary STL ArrayBuffer. Coordinates and winding are preserved, in metres.
   * STL has no standard unit field; import this file using metres.
   */
  function toSTL(tris) {
    if (!tris || !tris.length || tris.length % 9 !== 0) throw new Error('STL needs complete triangles.');
    const count = tris.length / 9;
    if (count > 0xffffffff) throw new Error('Too many triangles for STL.');
    for (const value of tris) if (!Number.isFinite(value) || !Number.isFinite(Math.fround(value))) {
      throw new Error('STL coordinates must be finite float32 values.');
    }
    const buffer = new ArrayBuffer(84 + count * 50), dv = new DataView(buffer);
    const header = 'AeroLab photo model; coordinates in metres; y up';
    for (let i = 0; i < header.length; i++) dv.setUint8(i, header.charCodeAt(i));
    dv.setUint32(80, count, true);
    for (let t = 0; t < count; t++) {
      const i = t * 9, offset = 84 + t * 50;
      const ax = tris[i + 3] - tris[i], ay = tris[i + 4] - tris[i + 1], az = tris[i + 5] - tris[i + 2];
      const bx = tris[i + 6] - tris[i], by = tris[i + 7] - tris[i + 1], bz = tris[i + 8] - tris[i + 2];
      const nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
      const length = Math.hypot(nx, ny, nz);
      dv.setFloat32(offset, length ? nx / length : 0, true);
      dv.setFloat32(offset + 4, length ? ny / length : 0, true);
      dv.setFloat32(offset + 8, length ? nz / length : 0, true);
      for (let k = 0; k < 9; k++) dv.setFloat32(offset + 12 + k * 4, tris[i + k], true);
      dv.setUint16(offset + 48, 0, true); // no per-facet attributes
    }
    return buffer;
  }

  // ---------- asynchronous build (browser) ----------
  function buildWorkerMain(P) {
    self.onmessage = ({ data }) => {
      try {
        const result = P.build(data.views, data.length, data.opts, progress => {
          self.postMessage({ type: 'progress', progress });
        });
        self.postMessage({ type: 'result', result }, [result.tris.buffer, result.grid.occ.buffer]);
      } catch (err) {
        self.postMessage({ type: 'error', message: err.message || 'Could not build the model.' });
      }
    };
  }

  // No importScripts, fetch, or extra worker asset: also usable on GitHub Pages.
  function workerSource() {
    return `const P = (${photo3DFactory.toString()})();(${buildWorkerMain.toString()})(P);`;
  }

  /** Build in a fresh worker. Input masks are cloned, never detached from previews.
   * The returned result has the same shape as build(). Stage progress is 0..3.
   * Rejects on worker failure; never falls back to blocking the main thread.
   */
  function buildAsync(views, length, opts = {}, { onProgress = () => {}, signal } = {}) {
    return new Promise((resolve, reject) => {
      let worker = null, url = null, settled = false;
      const finish = (error, result) => {
        if (settled) return;
        settled = true;
        if (worker) worker.terminate();
        if (url) URL.revokeObjectURL(url);
        signal?.removeEventListener('abort', cancel);
        if (error) reject(error); else resolve(result);
      };
      const cancel = () => { const err = new Error('Build cancelled.'); err.name = 'AbortError'; finish(err); };
      if (signal?.aborted) { cancel(); return; }
      try {
        if (typeof Worker === 'undefined') throw new Error('This browser cannot build models in a Web Worker.');
        url = URL.createObjectURL(new Blob([workerSource()], { type: 'text/javascript' }));
        worker = new Worker(url);
        worker.onmessage = ({ data }) => {
          if (settled) return;
          if (data.type === 'progress') {
            try { onProgress(data.progress); } catch (err) { finish(err); }
          } else if (data.type === 'result') finish(null, data.result);
          else if (data.type === 'error') finish(new Error(data.message));
        };
        worker.onerror = (event) => { event.preventDefault?.(); finish(new Error(event.message || 'The model worker failed. Please try again.')); };
        worker.onmessageerror = () => finish(new Error('Could not receive the built model. Please try again.'));
        signal?.addEventListener('abort', cancel, { once: true });
        worker.postMessage({ views, length, opts });
      } catch (err) { finish(err); }
    });
  }

  // ---------- AI cutout (browser) ----------
  const MP_VERSION = '0.10.14';
  const MP_CDN = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MP_VERSION}`;
  const MP_MODEL = 'https://storage.googleapis.com/mediapipe-assets/deeplabv3.tflite?generation=1661875711618421';
  let segmenter = null;

  /** Loads the segmenter once (≈3 MB model + the MediaPipe runtime from a CDN). */
  function loadAI() {
    if (!segmenter) segmenter = (async () => {
      const mp = await import(`${MP_CDN}/vision_bundle.mjs`);
      const vision = await mp.FilesetResolver.forVisionTasks(`${MP_CDN}/wasm`);
      return mp.ImageSegmenter.createFromOptions(vision, {
        baseOptions: { modelAssetPath: MP_MODEL },
        runningMode: 'IMAGE', outputCategoryMask: true, outputConfidenceMasks: false,
      });
    })().catch((err) => { segmenter = null; throw err; });
    return segmenter;
  }

  /**
   * AI cutout: the pixels DeepLab-v3 labels as a vehicle (car, bus, or failing those any
   * non-background object), main blob only. source = a canvas or image element.
   */
  async function aiCutout(source) {
    const seg = await loadAI();
    let labels = [];
    try { labels = (seg.getLabels && seg.getLabels()) || []; } catch { labels = []; }
    const find = (name, fallback) => { const i = labels.findIndex((l) => String(l).toLowerCase() === name); return i >= 0 ? i : fallback; };
    const want = new Set([find('car', 7), find('bus', 6)]);
    let out = null;
    seg.segment(source, (res) => {
      const cm = res.categoryMask;
      const a = cm.getAsUint8Array(), w = cm.width, h = cm.height;
      const m = makeMask(w, h), any = makeMask(w, h);
      let n = 0;
      for (let i = 0; i < w * h; i++) { if (want.has(a[i])) { m.a[i] = 1; n++; } if (a[i] !== 0) any.a[i] = 1; }
      out = n > w * h * 0.01 ? m : any;
      cm.close && cm.close();
    });
    if (!out) throw new Error('The AI cutout returned nothing.');
    largestBlob(out); fillHoles(out);
    return { mask: out };
  }

  const api = { VIEWS, VIEW_NAMES, plainCutout, aiCutout, loadAI, largestBlob, fillHoles, bbox, crop, sizes, carve, surface, build, buildAsync, workerSource, toSTL, PROJECT };
  return api;
});
